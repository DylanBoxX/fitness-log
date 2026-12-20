import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const PREVIEW_ROOT = path.join(REPO_ROOT, 'preview');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;
const DEFAULT_MAX_BACKUPS = 20;
const MAX_STATE_BODY_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_FEEDBACK_BODY_BYTES = 1 * 1024 * 1024; // 1 MB
const WEBHOOK_TIMEOUT_MS = 8000;
const FEEDBACK_LIST_LIMIT = 20;

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
});

const NO_CACHE_EXTS = new Set(['.html', '.webmanifest']);
const NO_CACHE_BASENAMES = new Set(['sw.js']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDisplayPath(absPath) {
  const rel = path.relative(REPO_ROOT, absPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  return absPath;
}

function parseEnvContent(rawText) {
  const result = {};
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const normalized = trimmed.startsWith('export ')
      ? trimmed.slice(7).trimStart()
      : trimmed;
    const eqIdx = normalized.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = normalized.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    let val = normalized.slice(eqIdx + 1).trim();
    if (val.length >= 2) {
      const first = val[0];
      const last = val[val.length - 1];
      if (first === '"' && last === '"') {
        val = val
          .slice(1, -1)
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      } else if (first === "'" && last === "'") {
        val = val.slice(1, -1);
      }
    }
    result[key] = val;
  }
  return result;
}

async function atomicWriteText(targetPath, content) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmpPath, content, { encoding: 'utf8' });
    const maxAttempts = 8;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await fsp.rename(tmpPath, targetPath);
        return;
      } catch (err) {
        const retryable =
          err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
        if (!retryable || attempt === maxAttempts) {
          throw err;
        }
        await sleep(20 * attempt);
      }
    }
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function buildUpdatedEnvText(existingText, generatedKey) {
  if (existingText === null) {
    return [
      '# Local self-hosted sync server runtime config (auto-initialized; DO NOT COMMIT)',
      `SYNC_ACCESS_KEY=${generatedKey}`,
      '# ORCA_WEBHOOK_URL=',
      '# HOST=127.0.0.1',
      '# PORT=8787',
      '# CORS_ORIGIN=',
      '# MAX_BACKUPS=20',
      '',
    ].join('\n');
  }

  const cleanText = existingText.charCodeAt(0) === 0xfeff ? existingText.slice(1) : existingText;
  const lines = cleanText.split(/\r?\n/);
  let replaced = false;
  const updatedLines = lines.map((line) => {
    if (!replaced && /^\s*(?:export\s+)?SYNC_ACCESS_KEY\s*=/.test(line)) {
      replaced = true;
      return `SYNC_ACCESS_KEY=${generatedKey}`;
    }
    return line;
  });

  if (!replaced) {
    while (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] === '') {
      updatedLines.pop();
    }
    updatedLines.push(`SYNC_ACCESS_KEY=${generatedKey}`);
  }

  let output = updatedLines.join('\n');
  if (!output.endsWith('\n')) {
    output += '\n';
  }
  return output;
}

function validateWebhookUrl(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function parseCorsOrigins(raw) {
  const allowed = new Set();
  if (typeof raw !== 'string' || !raw.trim()) {
    return allowed;
  }
  for (const part of raw.split(',')) {
    const origin = part.trim();
    if (!origin || origin === '*') {
      continue;
    }
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        allowed.add(parsed.origin);
      }
    } catch {
      // ignore invalid origin entries
    }
  }
  return allowed;
}

async function loadRuntimeConfig() {
  const dataDir = process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.join(REPO_ROOT, '.tools', 'private');

  const envFile = process.env.ENV_FILE
    ? path.resolve(process.env.ENV_FILE)
    : path.join(dataDir, 'server.env');

  let existingText = null;
  let fileEnv = {};
  try {
    existingText = await fsp.readFile(envFile, 'utf8');
    fileEnv = parseEnvContent(existingText);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }

  let envGenerated = false;
  if (!fileEnv.SYNC_ACCESS_KEY || !fileEnv.SYNC_ACCESS_KEY.trim()) {
    const generatedKey = crypto.randomBytes(32).toString('base64url');
    const updatedText = buildUpdatedEnvText(existingText, generatedKey);
    await atomicWriteText(envFile, updatedText);
    fileEnv.SYNC_ACCESS_KEY = generatedKey;
    envGenerated = true;
    console.log(`[sync-server] 已生成并写入 ${formatDisplayPath(envFile)}`);
  }

  const accessKey = (process.env.SYNC_ACCESS_KEY || fileEnv.SYNC_ACCESS_KEY || '').trim();
  if (!accessKey) {
    throw new Error('SYNC_ACCESS_KEY is empty after initialization.');
  }

  const host = (process.env.HOST || fileEnv.HOST || DEFAULT_HOST).trim() || DEFAULT_HOST;
  const rawPort = process.env.PORT ?? fileEnv.PORT ?? String(DEFAULT_PORT);
  const port = Number.parseInt(String(rawPort).trim(), 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT configuration: ${rawPort}`);
  }

  const rawMaxBackups = process.env.MAX_BACKUPS ?? fileEnv.MAX_BACKUPS ?? String(DEFAULT_MAX_BACKUPS);
  const parsedMaxBackups = Number.parseInt(String(rawMaxBackups).trim(), 10);
  const maxBackups =
    Number.isInteger(parsedMaxBackups) && parsedMaxBackups >= 1
      ? parsedMaxBackups
      : DEFAULT_MAX_BACKUPS;

  const webhookRaw = process.env.ORCA_WEBHOOK_URL ?? fileEnv.ORCA_WEBHOOK_URL ?? '';
  const webhookUrl = validateWebhookUrl(webhookRaw);

  const corsRaw = process.env.CORS_ORIGIN ?? fileEnv.CORS_ORIGIN ?? '';
  const corsOrigins = parseCorsOrigins(corsRaw);

  const accessKeyDigest = crypto.createHash('sha256').update(accessKey, 'utf8').digest();

  return {
    dataDir,
    envFile,
    envGenerated,
    host,
    port,
    maxBackups,
    webhookUrl,
    corsOrigins,
    accessKeyDigest,
    stateFile: path.join(dataDir, 'sync-state.json'),
    backupsDir: path.join(dataDir, 'sync-backups'),
    feedbackFile: path.join(dataDir, 'feedback.jsonl'),
  };
}

function baseSecurityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
}

function applyCorsHeaders(req, headers, corsOrigins) {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && corsOrigins.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] =
      'Content-Type, X-Access-Key, Authorization, Idempotency-Key, X-Idempotency-Key';
    headers['Access-Control-Max-Age'] = '600';
    return true;
  }
  return false;
}

function sendJson(req, res, statusCode, payload, corsOrigins, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  const headers = {
    ...baseSecurityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    ...extraHeaders,
  };
  applyCorsHeaders(req, headers, corsOrigins);
  res.writeHead(statusCode, headers);
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
}

function extractAccessKey(req) {
  const headerKey = req.headers['x-access-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }
  if (Array.isArray(headerKey) && headerKey.length > 0 && headerKey[0].trim()) {
    return headerKey[0].trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim()) {
      return match[1].trim();
    }
  }
  return null;
}

function isAuthorized(req, expectedDigest) {
  const provided = extractAccessKey(req);
  if (!provided) {
    return false;
  }
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

async function readRequestBodyUtf8(req, maxBytes) {
  const contentLengthHeader = req.headers['content-length'];
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      const err = new Error('Payload Too Large');
      err.statusCode = 413;
      req.resume();
      throw err;
    }
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (statusCode, message) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.statusCode = statusCode;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.pause();
        req.resume();
        fail(413, 'Payload Too Large');
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', () => {
      fail(400, 'Request stream error');
    });

    req.on('aborted', () => {
      fail(400, 'Request aborted');
    });
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readStateRecord(stateFile) {
  try {
    const raw = await fsp.readFile(stateFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return null;
    }
    return parsed;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function readHealthUpdatedAt(stateFile) {
  try {
    const record = await readStateRecord(stateFile);
    return record && typeof record.updatedAt === 'string' ? record.updatedAt : null;
  } catch {
    return null;
  }
}

function extractRevisionFromBackupName(name) {
  const match = name.match(/-rev(\d+)\.json$/);
  return match ? Number.parseInt(match[1], 10) : -1;
}

async function pruneOldBackups(backupsDir, maxBackups) {
  const entries = await fsp.readdir(backupsDir, { withFileTypes: true });
  const backupNames = entries
    .filter((entry) => entry.isFile() && /^sync-state-.*\.json$/.test(entry.name))
    .map((entry) => entry.name);

  if (backupNames.length <= maxBackups) {
    return;
  }

  backupNames.sort((a, b) => {
    const revA = extractRevisionFromBackupName(a);
    const revB = extractRevisionFromBackupName(b);
    if (revA !== revB) {
      return revA - revB;
    }
    return a.localeCompare(b);
  });

  const toDelete = backupNames.slice(0, backupNames.length - maxBackups);
  for (const name of toDelete) {
    await fsp.unlink(path.join(backupsDir, name)).catch(() => {});
  }
}

function summarizeFeedbackPayload(payload) {
  if (!isPlainObject(payload)) {
    return '';
  }
  const candidates = [
    payload.summary,
    payload.message,
    payload.content,
    payload.text,
    payload.feedback,
    payload.note,
    payload.title,
  ];
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim()) {
      const clean = item.trim().replace(/\s+/g, ' ');
      return clean.length > 200 ? `${clean.slice(0, 200)}...` : clean;
    }
  }
  const keys = Object.keys(payload);
  return keys.length > 0 ? `keys: ${keys.slice(0, 6).join(', ')}` : '';
}

async function forwardFeedbackToWebhook(webhookUrl, record) {
  if (!webhookUrl) {
    return { forwarded: false, reason: 'not_configured' };
  }
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'fitness-sync-server/1.0',
      },
      body: JSON.stringify(record),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (response.ok) {
      return { forwarded: true, status: response.status };
    }
    return { forwarded: false, status: response.status, reason: `http_${response.status}` };
  } catch (err) {
    const isTimeout =
      err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      forwarded: false,
      reason: isTimeout ? 'timeout' : 'network_error',
    };
  }
}

function splitRawUrl(rawUrl) {
  const input = typeof rawUrl === 'string' ? rawUrl : '/';
  const hashIdx = input.indexOf('#');
  const withoutHash = hashIdx >= 0 ? input.slice(0, hashIdx) : input;
  const queryIdx = withoutHash.indexOf('?');
  if (queryIdx >= 0) {
    return {
      rawPath: withoutHash.slice(0, queryIdx) || '/',
      rawQuery: withoutHash.slice(queryIdx),
    };
  }
  return { rawPath: withoutHash || '/', rawQuery: '' };
}

function hasUnsafeRawPath(rawPath) {
  if (!rawPath || rawPath.includes('\0')) return true;
  if (/%00/i.test(rawPath)) return true;
  if (rawPath.includes('\\') || /%5c/i.test(rawPath)) return true;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(rawPath)) return true;
  if (/%2e%2e/i.test(rawPath)) return true;
  return false;
}

async function resolveStaticPreviewFile(rawPath, realPreviewRoot) {
  if (hasUnsafeRawPath(rawPath)) {
    return { status: 404 };
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return { status: 400 };
  }

  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    return { status: 404 };
  }

  if (decodedPath === '/preview/') {
    const indexPath = path.join(PREVIEW_ROOT, 'index.html');
    return verifyStaticFilePath(indexPath, realPreviewRoot);
  }

  if (!decodedPath.startsWith('/preview/')) {
    return { status: 404 };
  }

  const relativeUrlPath = decodedPath.slice('/preview/'.length);
  if (!relativeUrlPath) {
    const indexPath = path.join(PREVIEW_ROOT, 'index.html');
    return verifyStaticFilePath(indexPath, realPreviewRoot);
  }

  const segments = relativeUrlPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
      return { status: 404 };
    }
    if (seg === '测试证据') {
      return { status: 404 };
    }
  }

  const candidatePath = path.resolve(PREVIEW_ROOT, ...segments);
  const relToPreview = path.relative(PREVIEW_ROOT, candidatePath);
  if (!relToPreview || relToPreview.startsWith('..') || path.isAbsolute(relToPreview)) {
    return { status: 404 };
  }

  return verifyStaticFilePath(candidatePath, realPreviewRoot);
}

async function verifyStaticFilePath(candidatePath, realPreviewRoot) {
  let stat;
  try {
    stat = await fsp.stat(candidatePath);
  } catch {
    return { status: 404 };
  }
  if (!stat.isFile()) {
    return { status: 404 };
  }

  let realTarget;
  try {
    realTarget = await fsp.realpath(candidatePath);
  } catch {
    return { status: 404 };
  }

  const relReal = path.relative(realPreviewRoot, realTarget);
  if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) {
    return { status: 404 };
  }

  // Extra defense: ensure no real path segment is hidden or 测试证据
  for (const seg of relReal.split(path.sep)) {
    if (!seg || seg.startsWith('.') || seg === '测试证据') {
      return { status: 404 };
    }
  }

  return { status: 200, filePath: realTarget, size: stat.size };
}

function sendRedirect(req, res, location) {
  const headers = {
    ...baseSecurityHeaders(),
    Location: location,
    'Cache-Control': 'no-cache',
    'Content-Length': 0,
  };
  res.writeHead(302, headers);
  res.end();
}

function sendStaticNotFound(req, res) {
  const body = 'Not Found';
  res.writeHead(404, {
    ...baseSecurityHeaders(),
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
}

const SELFHOST_FLAG_SCRIPT = '<script>window.__FITNESS_SELFHOST_ONLY__=true;</script>';

function injectSelfHostOnlyFlag(html) {
  if (html.includes(SELFHOST_FLAG_SCRIPT)) {
    return html;
  }
  if (/<meta\s+charset=["']?utf-8["']?\s*\/?>/i.test(html)) {
    return html.replace(/<meta\s+charset=["']?utf-8["']?\s*\/?>/i, `$&\n${SELFHOST_FLAG_SCRIPT}`);
  }
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, `$&\n${SELFHOST_FLAG_SCRIPT}`);
  }
  return `${SELFHOST_FLAG_SCRIPT}\n${html}`;
}

async function serveStaticFile(req, res, filePath, size, realPreviewRoot) {
  const ext = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl =
    NO_CACHE_EXTS.has(ext) || NO_CACHE_BASENAMES.has(baseName)
      ? 'no-cache'
      : 'public, max-age=300';

  const isPreviewIndex =
    Boolean(realPreviewRoot) &&
    path.relative(realPreviewRoot, filePath).split(path.sep).join('/').toLowerCase() === 'index.html';

  if (isPreviewIndex) {
    const rawHtml = await fsp.readFile(filePath, 'utf8');
    const injectedHtml = injectSelfHostOnlyFlag(rawHtml);
    const bodyBuf = Buffer.from(injectedHtml, 'utf8');
    const headers = {
      ...baseSecurityHeaders(),
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      'Content-Length': bodyBuf.length,
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(bodyBuf);
    }
    return;
  }

  const headers = {
    ...baseSecurityHeaders(),
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'Content-Length': size,
  };

  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    res.on('finish', resolve);
    res.on('close', resolve);
    stream.pipe(res);
  });
}

async function startServer() {
  const config = await loadRuntimeConfig();
  const realPreviewRoot = await fsp.realpath(PREVIEW_ROOT);

  let stateWriteQueue = Promise.resolve();
  let feedbackWriteQueue = Promise.resolve();

  function runStateWrite(taskFn) {
    const run = stateWriteQueue.then(taskFn, taskFn);
    stateWriteQueue = run.catch(() => {});
    return run;
  }

  function runFeedbackWrite(taskFn) {
    const run = feedbackWriteQueue.then(taskFn, taskFn);
    feedbackWriteQueue = run.catch(() => {});
    return run;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const { rawPath, rawQuery } = splitRawUrl(req.url);

      // Handle API routes (compatible with both /api/... and /preview/api/...)
      const apiPath =
        rawPath === '/api' || rawPath.startsWith('/api/')
          ? rawPath
          : rawPath === '/preview/api' || rawPath.startsWith('/preview/api/')
            ? rawPath.slice('/preview'.length)
            : null;

      if (apiPath) {
        if (method === 'OPTIONS') {
          const headers = {
            ...baseSecurityHeaders(),
            'Cache-Control': 'no-store',
            'Content-Length': 0,
          };
          const allowed = applyCorsHeaders(req, headers, config.corsOrigins);
          if (allowed) {
            res.writeHead(204, headers);
            res.end();
          } else {
            sendJson(req, res, 403, { ok: false, error: 'CORS origin not allowed' }, config.corsOrigins);
          }
          return;
        }

        if (apiPath === '/api/health') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(
              req,
              res,
              405,
              { ok: false, error: 'Method Not Allowed' },
              config.corsOrigins,
              { Allow: 'GET, HEAD, OPTIONS' }
            );
            return;
          }
          const updatedAt = await readHealthUpdatedAt(config.stateFile);
          sendJson(
            req,
            res,
            200,
            {
              ok: true,
              hasWebhook: Boolean(config.webhookUrl),
              authRequired: true,
              selfHostOnly: true,
              updatedAt,
            },
            config.corsOrigins
          );
          return;
        }

        if (apiPath === '/api/state') {
          if (!isAuthorized(req, config.accessKeyDigest)) {
            sendJson(req, res, 401, { ok: false, error: 'Unauthorized' }, config.corsOrigins);
            return;
          }

          if (method === 'GET' || method === 'HEAD') {
            const record = await readStateRecord(config.stateFile);
            if (!record) {
              sendJson(
                req,
                res,
                200,
                {
                  ok: true,
                  exists: false,
                  state: null,
                  updatedAt: null,
                  revision: 0,
                },
                config.corsOrigins
              );
              return;
            }
            sendJson(
              req,
              res,
              200,
              {
                ok: true,
                exists: true,
                state: record.state ?? null,
                updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
                revision: typeof record.revision === 'number' ? record.revision : 0,
                clientId: record.clientId ?? null,
                mutationId: record.mutationId ?? null,
                schemaVersion: record.schemaVersion ?? null,
              },
              config.corsOrigins
            );
            return;
          }

          if (method === 'POST') {
            let rawBody;
            try {
              rawBody = await readRequestBodyUtf8(req, MAX_STATE_BODY_BYTES);
            } catch (err) {
              const code = err && err.statusCode ? err.statusCode : 400;
              sendJson(
                req,
                res,
                code,
                { ok: false, error: err && err.message ? err.message : 'Bad Request' },
                config.corsOrigins
              );
              return;
            }

            let parsed;
            try {
              parsed = JSON.parse(rawBody);
            } catch {
              sendJson(req, res, 400, { ok: false, error: 'Invalid JSON' }, config.corsOrigins);
              return;
            }

            if (!isPlainObject(parsed)) {
              sendJson(
                req,
                res,
                400,
                { ok: false, error: 'State payload must be a JSON object' },
                config.corsOrigins
              );
              return;
            }

            let statePayload;
            let clientId = null;
            let schemaVersion = null;

            if (Object.prototype.hasOwnProperty.call(parsed, 'state')) {
              if (!isPlainObject(parsed.state)) {
                sendJson(
                  req,
                  res,
                  400,
                  { ok: false, error: 'Field "state" must be a JSON object' },
                  config.corsOrigins
                );
                return;
              }
              statePayload = parsed.state;
              clientId = typeof parsed.clientId === 'string' ? parsed.clientId : null;
              schemaVersion = parsed.schemaVersion ?? null;
            } else {
              statePayload = parsed;
              clientId = typeof parsed.clientId === 'string' ? parsed.clientId : null;
              schemaVersion = parsed.schemaVersion ?? null;
            }

            const baseRevision = parsed.baseRevision;
            if (baseRevision !== undefined && (!Number.isSafeInteger(baseRevision) || baseRevision < 0)) {
              sendJson(req, res, 400, { ok: false, error: 'Invalid base revision' }, config.corsOrigins);
              return;
            }
            const mutationId = typeof parsed.mutationId === 'string' ? parsed.mutationId : null;
            const saved = await runStateWrite(async () => {
              const existing = await readStateRecord(config.stateFile);
              const prevRevision =
                existing && Number.isInteger(existing.revision) && existing.revision >= 0
                  ? existing.revision
                  : 0;
              if (mutationId && existing && existing.mutationId === mutationId) {
                return existing;
              }
              if (baseRevision !== undefined && baseRevision !== prevRevision) return null;
              const revision = prevRevision + 1;
              const updatedAt = new Date().toISOString();

              const record = {
                revision,
                updatedAt,
                clientId,
                mutationId,
                schemaVersion,
                state: statePayload,
              };
              const serialized = `${JSON.stringify(record, null, 2)}\n`;

              const safeTs = updatedAt.replace(/[:.]/g, '-');
              const backupName = `sync-state-${safeTs}-rev${String(revision).padStart(6, '0')}.json`;
              const backupPath = path.join(config.backupsDir, backupName);
              await atomicWriteText(backupPath, serialized);
              await atomicWriteText(config.stateFile, serialized);
              await pruneOldBackups(config.backupsDir, config.maxBackups).catch((err) => {
                console.error('[sync-server] Could not prune state backups:', err.code || 'unknown error');
              });

              return record;
            });

            if (!saved) {
              sendJson(req, res, 409, { ok: false, error: 'State revision changed' }, config.corsOrigins);
              return;
            }

            sendJson(
              req,
              res,
              200,
              {
                ok: true,
                exists: true,
                updatedAt: saved.updatedAt,
                revision: saved.revision,
                clientId: saved.clientId,
                mutationId: saved.mutationId,
                schemaVersion: saved.schemaVersion,
              },
              config.corsOrigins
            );
            return;
          }

          sendJson(
            req,
            res,
            405,
            { ok: false, error: 'Method Not Allowed' },
            config.corsOrigins,
            { Allow: 'GET, HEAD, POST, OPTIONS' }
          );
          return;
        }

        if (apiPath === '/api/feedback') {
          if (!isAuthorized(req, config.accessKeyDigest)) {
            sendJson(req, res, 401, { ok: false, error: 'Unauthorized' }, config.corsOrigins);
            return;
          }

          if (method === 'GET' || method === 'HEAD') {
            let rawLines = '';
            try {
              rawLines = await fsp.readFile(config.feedbackFile, 'utf8');
            } catch (err) {
              if (!err || err.code !== 'ENOENT') {
                throw err;
              }
            }

            const records = [];
            if (rawLines) {
              for (const line of rawLines.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                try {
                  const parsed = JSON.parse(trimmed);
                  if (isPlainObject(parsed)) {
                    records.push(parsed);
                  }
                } catch {
                  // skip malformed lines
                }
              }
            }

            const total = records.length;
            const latest = records
              .slice(-FEEDBACK_LIST_LIMIT)
              .reverse()
              .map((entry) => {
                const payload = isPlainObject(entry.payload) ? entry.payload : {};
                return {
                  id: entry.id ?? null,
                  receivedAt: entry.receivedAt ?? null,
                  summary: summarizeFeedbackPayload(payload),
                  category: typeof payload.category === 'string' ? payload.category : null,
                  page: typeof payload.page === 'string' ? payload.page : null,
                  payload,
                };
              });

            sendJson(
              req,
              res,
              200,
              {
                ok: true,
                total,
                items: latest,
              },
              config.corsOrigins
            );
            return;
          }

          if (method === 'POST') {
            let rawBody;
            try {
              rawBody = await readRequestBodyUtf8(req, MAX_FEEDBACK_BODY_BYTES);
            } catch (err) {
              const code = err && err.statusCode ? err.statusCode : 400;
              sendJson(
                req,
                res,
                code,
                { ok: false, error: err && err.message ? err.message : 'Bad Request' },
                config.corsOrigins
              );
              return;
            }

            let payload;
            try {
              payload = JSON.parse(rawBody);
            } catch {
              sendJson(req, res, 400, { ok: false, error: 'Invalid JSON' }, config.corsOrigins);
              return;
            }

            if (!isPlainObject(payload)) {
              sendJson(
                req,
                res,
                400,
                { ok: false, error: 'Feedback payload must be a JSON object' },
                config.corsOrigins
              );
              return;
            }

            const rawIdempotencyHeader = req.headers['idempotency-key'] ?? req.headers['x-idempotency-key'];
            const idempotencyHeader = Array.isArray(rawIdempotencyHeader)
              ? rawIdempotencyHeader[0]
              : rawIdempotencyHeader;
            const idempotencyKey =
              typeof idempotencyHeader === 'string' && idempotencyHeader.trim()
                ? idempotencyHeader.trim().slice(0, 200)
                : null;

            const writeResult = await runFeedbackWrite(async () => {
              if (idempotencyKey) {
                let existingRaw = '';
                try {
                  existingRaw = await fsp.readFile(config.feedbackFile, 'utf8');
                } catch (err) {
                  if (!err || err.code !== 'ENOENT') {
                    throw err;
                  }
                }
                if (existingRaw) {
                  for (const line of existingRaw.split(/\r?\n/)) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    try {
                      const entry = JSON.parse(trimmed);
                      if (
                        isPlainObject(entry) &&
                        (entry.mutationId === idempotencyKey ||
                          entry.idempotencyKey === idempotencyKey)
                      ) {
                        return { record: entry, duplicate: true };
                      }
                    } catch {
                      // skip malformed lines
                    }
                  }
                }
              }
              const record = {
                id: `fb_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`,
                receivedAt: new Date().toISOString(),
                ...(idempotencyKey ? { mutationId: idempotencyKey } : {}),
                payload,
              };
              await fsp.mkdir(config.dataDir, { recursive: true });
              await fsp.appendFile(config.feedbackFile, `${JSON.stringify(record)}\n`, {
                encoding: 'utf8',
              });
              return { record, duplicate: false };
            });

            if (writeResult.duplicate) {
              sendJson(
                req,
                res,
                200,
                {
                  ok: true,
                  id: writeResult.record.id,
                  receivedAt: writeResult.record.receivedAt,
                  duplicate: true,
                  forwarded: false,
                  reason: 'duplicate',
                  webhook: { forwarded: false, reason: 'duplicate' },
                },
                config.corsOrigins
              );
              return;
            }

            const record = writeResult.record;
            const forwardResult = await forwardFeedbackToWebhook(config.webhookUrl, record);

            sendJson(
              req,
              res,
              200,
              {
                ok: true,
                id: record.id,
                receivedAt: record.receivedAt,
                ...forwardResult,
                webhook: forwardResult,
              },
              config.corsOrigins
            );
            return;
          }

          sendJson(
            req,
            res,
            405,
            { ok: false, error: 'Method Not Allowed' },
            config.corsOrigins,
            { Allow: 'GET, HEAD, POST, OPTIONS' }
          );
          return;
        }

        sendJson(req, res, 404, { ok: false, error: 'Not Found' }, config.corsOrigins);
        return;
      }

      // Static routes (read-only preview/)
      if (rawPath === '/') {
        if (method !== 'GET' && method !== 'HEAD') {
          res.writeHead(405, {
            ...baseSecurityHeaders(),
            Allow: 'GET, HEAD',
            'Content-Length': 0,
          });
          res.end();
          return;
        }
        sendRedirect(req, res, `/preview/index.html${rawQuery}`);
        return;
      }

      if (rawPath === '/preview') {
        if (method !== 'GET' && method !== 'HEAD') {
          res.writeHead(405, {
            ...baseSecurityHeaders(),
            Allow: 'GET, HEAD',
            'Content-Length': 0,
          });
          res.end();
          return;
        }
        sendRedirect(req, res, `/preview/${rawQuery}`);
        return;
      }

      if (rawPath.startsWith('/preview/')) {
        if (method !== 'GET' && method !== 'HEAD') {
          res.writeHead(405, {
            ...baseSecurityHeaders(),
            Allow: 'GET, HEAD',
            'Content-Length': 0,
          });
          res.end();
          return;
        }
        const resolved = await resolveStaticPreviewFile(rawPath, realPreviewRoot);
        if (resolved.status === 400) {
          res.writeHead(400, {
            ...baseSecurityHeaders(),
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end('Bad Request');
          return;
        }
        if (resolved.status !== 200) {
          sendStaticNotFound(req, res);
          return;
        }
        await serveStaticFile(req, res, resolved.filePath, resolved.size, realPreviewRoot);
        return;
      }

      sendStaticNotFound(req, res);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(
          req,
          res,
          500,
          { ok: false, error: 'Internal Server Error' },
          config.corsOrigins
        );
      } else {
        res.end();
      }
      console.error(`[sync-server] Request error: ${err && err.code ? err.code : 'INTERNAL'}`);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
  const displayHost = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;

  console.log(`[sync-server] Listening: http://${config.host}:${actualPort}`);
  console.log(`[sync-server] Preview UI: http://${displayHost}:${actualPort}/preview/index.html`);
  console.log(
    `[sync-server] Auth: enabled (authRequired=true) | Webhook: ${config.webhookUrl ? 'enabled (hasWebhook=true)' : 'disabled (hasWebhook=false)'}`
  );
  console.log(
    `[sync-server] EnvFile: ${formatDisplayPath(config.envFile)} | DataDir: ${formatDisplayPath(config.dataDir)} | MaxBackups: ${config.maxBackups}`
  );

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[sync-server] Received ${signal}, shutting down...`);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error(`[sync-server] Failed to start: ${err && err.message ? err.message : String(err)}`);
  process.exit(1);
});

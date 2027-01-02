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
const DEFAULT_MAX_MEDIA_BYTES = 200 * 1024 * 1024; // 200 MB
const WEBHOOK_TIMEOUT_MS = 8000;
const FEEDBACK_LIST_LIMIT = 20;
const WORKOUT_WEBHOOK_SENT_LIMIT = 200;
const WORKOUT_BACKFILL_BURST_THRESHOLD = 3;
const WORKOUT_SPLIT_NAMES = Object.freeze({
  0: '推日',
  1: '拉日',
  2: '腿日',
  3: '休息日',
});
const ALLOWED_MEDIA_MIMES = Object.freeze({
  'video/mp4': Object.freeze({ kind: 'video', ext: '.mp4' }),
  'video/webm': Object.freeze({ kind: 'video', ext: '.webm' }),
  'video/quicktime': Object.freeze({ kind: 'video', ext: '.mov' }),
  'video/3gpp': Object.freeze({ kind: 'video', ext: '.3gp' }),
  'image/jpeg': Object.freeze({ kind: 'image', ext: '.jpg' }),
  'image/png': Object.freeze({ kind: 'image', ext: '.png' }),
  'image/webp': Object.freeze({ kind: 'image', ext: '.webp' }),
  'image/heic': Object.freeze({ kind: 'image', ext: '.heic' }),
  'image/heif': Object.freeze({ kind: 'image', ext: '.heif' }),
});
const ALLOWED_MEDIA_MIME_ALIASES = Object.freeze({
  'video/x-m4v': 'video/mp4',
  'video/m4v': 'video/mp4',
  'image/jpg': 'image/jpeg',
});
const MEDIA_ID_RE = /^[A-Za-z0-9_-]{6,80}$/;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SERVER_APP_VERSION = 'pwa-2026-12-21-action-name.1';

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
  '.gif': 'image/gif',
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

  const rawMaxMediaBytes =
    process.env.MAX_MEDIA_BYTES ?? fileEnv.MAX_MEDIA_BYTES ?? String(DEFAULT_MAX_MEDIA_BYTES);
  const parsedMaxMediaBytes = Number.parseInt(String(rawMaxMediaBytes).trim(), 10);
  const maxMediaBytes =
    Number.isInteger(parsedMaxMediaBytes) && parsedMaxMediaBytes >= 1024
      ? parsedMaxMediaBytes
      : DEFAULT_MAX_MEDIA_BYTES;

  const webhookRaw = process.env.ORCA_WEBHOOK_URL ?? fileEnv.ORCA_WEBHOOK_URL ?? '';
  const webhookUrl = validateWebhookUrl(webhookRaw);
  const workoutDoneWebhookRaw =
    process.env.WORKOUT_DONE_WEBHOOK_URL ?? fileEnv.WORKOUT_DONE_WEBHOOK_URL ?? '';
  const workoutDoneWebhookUrl = validateWebhookUrl(workoutDoneWebhookRaw);

  const corsRaw = process.env.CORS_ORIGIN ?? fileEnv.CORS_ORIGIN ?? '';
  const corsOrigins = parseCorsOrigins(corsRaw);

  const accessKeyDigest = crypto.createHash('sha256').update(accessKey, 'utf8').digest();

  // Desktop sandbox uses a separate storage directory, token and endpoints.
  // The production state file is only ever opened read-only as snapshot source.
  const sandboxDir = process.env.DESKTOP_SANDBOX_DIR
    ? path.resolve(process.env.DESKTOP_SANDBOX_DIR)
    : path.join(dataDir, 'desktop-sandbox');
  const snapshotSourceFile = process.env.SNAPSHOT_SOURCE_FILE
    ? path.resolve(process.env.SNAPSHOT_SOURCE_FILE)
    : path.join(dataDir, 'sync-state.json');
  const desktopDevMode = process.env.DESKTOP_DEV_MODE === '1';

  return {
    dataDir,
    envFile,
    envGenerated,
    host,
    port,
    maxBackups,
    maxMediaBytes,
    webhookUrl,
    workoutDoneWebhookUrl,
    corsOrigins,
    accessKeyDigest,
    stateFile: path.join(dataDir, 'sync-state.json'),
    backupsDir: path.join(dataDir, 'sync-backups'),
    feedbackFile: path.join(dataDir, 'feedback.jsonl'),
    workoutWebhookSentFile: path.join(dataDir, 'workout-webhook-sent.json'),
    mediaDir: path.join(dataDir, 'media'),
    mediaIndexFile: path.join(dataDir, 'media', 'media-index.json'),
    sandboxDir,
    snapshotSourceFile,
    snapshotFile: path.join(sandboxDir, 'real-snapshot.json'),
    sandboxStateFile: path.join(sandboxDir, 'state.json'),
    sandboxBackupsDir: path.join(sandboxDir, 'state-backups'),
    sandboxFeedbackFile: path.join(sandboxDir, 'feedback.jsonl'),
    desktopTokenFile: path.join(sandboxDir, 'desktop-token.json'),
    desktopDevMode,
  };
}

async function ensurePrivateDir(dirPath) {
  await fsp.mkdir(dirPath, { recursive: true, mode: 0o700 });
  try {
    await fsp.chmod(dirPath, 0o700);
  } catch {
    // Best effort on platforms without POSIX permission bits.
  }
}

async function writePrivateFile(targetPath, content, mode = 0o600) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fsp.writeFile(tmpPath, content, { encoding: 'utf8', mode });
  try {
    for (let attempt = 1; attempt <= 8; attempt++) {
      try {
        await fsp.rename(tmpPath, targetPath);
        break;
      } catch (err) {
        const retryable = err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
        if (!retryable || attempt === 8) throw err;
        await sleep(20 * attempt);
      }
    }
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
  try {
    await fsp.chmod(targetPath, mode);
  } catch {
    // Best effort.
  }
}

async function writeReadOnlySnapshot(targetPath, content) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  try {
    await fsp.chmod(targetPath, 0o600);
  } catch {
    // Missing file or unsupported chmod.
  }
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fsp.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o400 });
  try {
    try {
      await fsp.rename(tmpPath, targetPath);
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EEXIST')) {
        await fsp.unlink(targetPath).catch(() => {});
        await fsp.rename(tmpPath, targetPath);
      } else {
        throw err;
      }
    }
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
  try {
    await fsp.chmod(targetPath, 0o444); // read-only boundary for the real snapshot
  } catch {
    // Best effort on Windows/other filesystems.
  }
}

async function readJsonFileSafe(targetPath) {
  try {
    const raw = await fsp.readFile(targetPath, 'utf8');
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

async function loadOrCreateDesktopToken(config) {
  await ensurePrivateDir(config.sandboxDir);
  const existing = await readJsonFileSafe(config.desktopTokenFile);
  if (existing && typeof existing.token === 'string' && existing.token.length >= 32) {
    return existing.token;
  }
  const token = crypto.randomBytes(32).toString('base64url');
  await writePrivateFile(
    config.desktopTokenFile,
    `${JSON.stringify({ token, createdAt: new Date().toISOString() }, null, 2)}\n`,
    0o600
  );
  return token;
}

function extractDesktopToken(req) {
  const raw = req.headers['x-desktop-token'];
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === 'string' && raw[0].trim()) {
    return raw[0].trim();
  }
  return null;
}

function isDesktopAuthorized(req, expectedDigest) {
  const provided = extractDesktopToken(req);
  if (!provided) return false;
  const digest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, digest);
}

function snapshotStateHash(state) {
  return crypto.createHash('sha256').update(JSON.stringify(state ?? null), 'utf8').digest('hex');
}

function snapshotResponseFromRecord(snapshot) {
  return {
    ok: true,
    sandboxSnapshot: true,
    readOnly: true,
    exists: snapshot.exists === true && snapshot.state != null,
    capturedAt: snapshot.capturedAt ?? null,
    sourceUpdatedAt: snapshot.sourceUpdatedAt ?? null,
    sourceRevision: Number.isInteger(snapshot.sourceRevision) ? snapshot.sourceRevision : 0,
    sourceHash: snapshot.sourceHash ?? null,
    state: snapshot.state ?? null,
  };
}

async function captureRealSnapshot(config) {
  // Read-only boundary: the production state file is only read, never written here.
  const record = await readStateRecord(config.snapshotSourceFile);
  const capturedAt = new Date().toISOString();
  let snapshot;
  if (!record || !isPlainObject(record.state)) {
    snapshot = {
      schemaVersion: 1,
      sandboxSnapshot: true,
      readOnly: true,
      exists: false,
      capturedAt,
      sourceUpdatedAt: null,
      sourceRevision: 0,
      sourceHash: null,
      state: null,
    };
  } else {
    snapshot = {
      schemaVersion: 1,
      sandboxSnapshot: true,
      readOnly: true,
      exists: true,
      capturedAt,
      sourceUpdatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
      sourceRevision: Number.isInteger(record.revision) && record.revision >= 0 ? record.revision : 0,
      sourceHash: snapshotStateHash(record.state),
      state: record.state,
    };
  }
  await ensurePrivateDir(config.sandboxDir);
  await writeReadOnlySnapshot(config.snapshotFile, `${JSON.stringify(snapshot, null, 2)}\n`);
  return snapshot;
}

async function readOrCaptureSnapshot(config) {
  const existing = await readJsonFileSafe(config.snapshotFile);
  if (existing && existing.sandboxSnapshot === true) return existing;
  return captureRealSnapshot(config);
}

async function readSandboxState(config) {
  const record = await readJsonFileSafe(config.sandboxStateFile);
  if (!record || !isPlainObject(record.state)) {
    return { exists: false, state: null, updatedAt: null, revision: 0 };
  }
  return {
    exists: true,
    state: record.state,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
    revision: Number.isInteger(record.revision) && record.revision >= 0 ? record.revision : 0,
  };
}

async function readSandboxFeedback(config) {
  let raw = '';
  try {
    raw = await fsp.readFile(config.sandboxFeedbackFile, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const records = [];
  if (raw) {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (isPlainObject(parsed)) records.push(parsed);
      } catch {
        // ignore malformed line
      }
    }
  }
  return records;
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
    headers['Access-Control-Allow-Methods'] = 'GET, POST, DELETE, OPTIONS';
    headers['Access-Control-Allow-Headers'] =
      'Content-Type, X-Access-Key, Authorization, Idempotency-Key, X-Idempotency-Key, Range, X-Media-Day-Key, X-Media-Session-Id, X-Media-Exercise-Id, X-Media-Exercise-Name, X-Media-Set-Index, X-Media-Note, X-Media-Filename';
    headers['Access-Control-Expose-Headers'] =
      'Content-Range, Accept-Ranges, Content-Length';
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

// Keep this JSON shape guard identical in preview and server. Unknown fields are allowed.
function validJournal(state){
 const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
 const list=(xs,test)=>Array.isArray(xs)&&xs.every(test);
 const positive=n=>Number.isFinite(n)&&n>0;
 const rows=xs=>list(xs,row=>Array.isArray(row)&&typeof row[0]==='string'&&row[0].trim()!==''&&
  typeof row[1]==='string'&&positive(row[2])&&positive(row[3]));
 const sets=xs=>list(xs,s=>obj(s)&&(s.w==null||Number.isFinite(s.w))&&(s.r==null||Number.isFinite(s.r))&&
  (s.name===undefined||typeof s.name==='string')&&(s.id===undefined||typeof s.id==='string'));
 const mediaItem=m=>obj(m)&&typeof m.id==='string'&&m.id.trim()!==''&&
  (m.kind==='video'||m.kind==='image')&&
  typeof m.mime==='string'&&m.mime.trim()!==''&&
  (m.size===undefined||(Number.isFinite(m.size)&&m.size>=0))&&
  (m.dayKey===undefined||typeof m.dayKey==='string')&&
  (m.exerciseId===undefined||typeof m.exerciseId==='string')&&
  (m.exerciseName===undefined||typeof m.exerciseName==='string')&&
  (m.setIndex==null||(Number.isInteger(m.setIndex)&&m.setIndex>=1))&&
  (m.note===undefined||typeof m.note==='string')&&
  (m.relativePath===undefined||typeof m.relativePath==='string')&&
  (m.createdAt===undefined||typeof m.createdAt==='string')&&
  m.dataUrl===undefined&&m.base64===undefined&&m.bytes===undefined;
 const mediaList=xs=>list(xs,mediaItem);
 const draft=d=>obj(d)&&rows(d.ex)&&(!d.archived||rows(d.archived))&&
  (obj(d.entries)||Array.isArray(d.entries))&&Object.values(d.entries).every(sets)&&
  (obj(d.inputs)||Array.isArray(d.inputs))&&
  (d.setRows==null||(obj(d.setRows)&&Object.values(d.setRows).every(sets)))&&
  (d.media===undefined||mediaList(d.media));
 const session=s=>obj(s)&&(s.sets===undefined||sets(s.sets))&&
  (s.media===undefined||mediaList(s.media));
 const day=d=>obj(d)&&(d.sessions===undefined||list(d.sessions,session))&&
  (d.photos===undefined||Array.isArray(d.photos));
 const tombstones=xs=>list(xs,t=>typeof t==='string'||(obj(t)&&typeof t.id==='string'));
 const space=s=>obj(s)&&(s.days===undefined||(obj(s.days)&&Object.values(s.days).every(day)))&&
  (s.plans===undefined||list(s.plans,rows))&&(s.custom===undefined||list(s.custom,obj))&&
  (s.draft==null||draft(s.draft))&&(s.draftConflicts===undefined||list(s.draftConflicts,draft))&&
  (s.deletedMediaIds===undefined||tombstones(s.deletedMediaIds));
 return space(state)&&(state.blank===undefined||space(state.blank))&&(state.demo==null||space(state.demo));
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

function isValidWorkoutSet(set) {
  return (
    isPlainObject(set) &&
    typeof set.exerciseId === 'string' &&
    set.exerciseId.trim() !== '' &&
    Number.isFinite(set.w) &&
    set.w >= 0 &&
    set.w <= 1000 &&
    Number.isInteger(set.r) &&
    set.r > 0 &&
    set.r <= 999
  );
}

function effectiveWorkoutSetKg(set) {
  if (isPlainObject(set.pin) && Number.isFinite(set.pin.kg)) {
    return set.pin.kg;
  }
  return Number.isFinite(set.w) ? set.w : 0;
}

function isWorkoutSessionCompleted(session) {
  if (!isPlainObject(session)) return false;
  if (session.completed === false || session.draft) return false;
  if (session.status && !['done', 'completed', 'finished'].includes(session.status)) {
    return false;
  }
  if (session.completedAt !== undefined && session.completedAt !== null) {
    const completedAt = Number(session.completedAt);
    if (Number.isFinite(completedAt) && completedAt > Date.now()) {
      return false;
    }
  }
  return true;
}

function workoutSessionSortTime(session, dayKey) {
  for (const value of [session.completedAt, session.startedAt]) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  const parsedDay = Date.parse(`${dayKey}T00:00:00Z`);
  return Number.isFinite(parsedDay) ? parsedDay : 0;
}

function collectWorkoutCandidates(state) {
  if (!isPlainObject(state)) return [];
  let space = null;
  if (isPlainObject(state.blank)) {
    space = state.blank;
  } else if (isPlainObject(state.days) && state.mode !== 'demo') {
    space = state;
  }
  if (!space || !isPlainObject(space.days)) return [];

  const candidates = [];
  for (const [dayKey, day] of Object.entries(space.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey) || !isPlainObject(day)) continue;
    const sessions = Array.isArray(day.sessions) ? day.sessions : [];
    for (const session of sessions) {
      if (!isPlainObject(session)) continue;
      if (session.id === undefined || session.id === null) continue;
      const sessionId = String(session.id).trim();
      if (!sessionId) continue;
      if (!Number.isInteger(session.kind) || session.kind < 0 || session.kind > 3) continue;
      if (session.kind === 3) continue;
      if (!isWorkoutSessionCompleted(session)) continue;
      const rawSets = Array.isArray(session.sets) ? session.sets : [];
      const hasFormalSet = rawSets.some(
        (set) => isValidWorkoutSet(set) && !set.warmup
      );
      if (!hasFormalSet) continue;
      candidates.push({
        sessionId,
        dayKey,
        session,
        space,
        sortTime: workoutSessionSortTime(session, dayKey),
      });
    }
  }
  return candidates;
}

function workoutPlateScope(set) {
  if (typeof set.plateScope === 'string' && set.plateScope.trim()) {
    return set.plateScope.trim();
  }
  if (set.side === 'total') return 'total';
  if (set.side === 'both') return 'perSide';
  if (typeof set.side === 'string' && set.side.trim()) {
    return set.side.trim();
  }
  return null;
}

function workoutCompletedAtIso(session) {
  const raw = session.completedAt;
  let date = null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    date = new Date(raw);
  } else if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) date = new Date(parsed);
  }
  if (!date || !Number.isFinite(date.getTime())) return null;
  return date.toISOString();
}

function workoutDurationSeconds(session) {
  const stored = Number(session.durationSeconds);
  if (Number.isFinite(stored) && stored > 0) return Math.round(stored);
  const parseMs = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  };
  const started = parseMs(session.startedAt);
  const completed = parseMs(session.completedAt);
  if (started !== null && completed !== null && completed > started) {
    return Math.max(1, Math.round((completed - started) / 1000));
  }
  return 0;
}

function parseMediaMime(rawContentType) {
  if (typeof rawContentType !== 'string' || !rawContentType.trim()) {
    return null;
  }
  const primary = rawContentType
    .split(';')[0]
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase();
  if (!primary || primary.includes(',') || /\s/.test(primary)) {
    return null;
  }
  const baseMime = ALLOWED_MEDIA_MIME_ALIASES[primary] || primary;
  const spec = ALLOWED_MEDIA_MIMES[baseMime];
  if (!spec) return null;
  return { mime: baseMime, kind: spec.kind, ext: spec.ext };
}

function getHeaderSingle(req, name) {
  const val = req.headers[name];
  if (typeof val === 'string') return val;
  if (Array.isArray(val) && val.length > 0 && typeof val[0] === 'string') return val[0];
  return '';
}

function safeDecodeMeta(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';
  try {
    text = decodeURIComponent(text);
  } catch {
    // Keep original trimmed string if not valid URI encoding
  }
  text = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function readMediaMetaFromRequest(req, rawQuery) {
  const params = new URLSearchParams(rawQuery && rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery || '');
  const pick = (headerName, queryName) => {
    const h = getHeaderSingle(req, headerName);
    if (h && h.trim()) return h;
    const q = params.get(queryName);
    return typeof q === 'string' ? q : '';
  };

  const rawDayKey = safeDecodeMeta(pick('x-media-day-key', 'dayKey'), 32);
  let dayKey = rawDayKey;
  if (!dayKey) {
    dayKey = new Date().toISOString().slice(0, 10);
  } else if (!DAY_KEY_RE.test(dayKey)) {
    return { error: 'Invalid dayKey format (expected YYYY-MM-DD)' };
  }

  const sessionIdRaw = safeDecodeMeta(pick('x-media-session-id', 'sessionId'), 120);
  const sessionId = sessionIdRaw || null;
  const exerciseId = safeDecodeMeta(pick('x-media-exercise-id', 'exerciseId'), 120);
  const exerciseName = safeDecodeMeta(pick('x-media-exercise-name', 'exerciseName'), 120);
  const rawSetIndex = safeDecodeMeta(pick('x-media-set-index', 'setIndex'), 16);
  let setIndex = null;
  if (rawSetIndex !== '') {
    const parsedSet = Number.parseInt(rawSetIndex, 10);
    if (Number.isInteger(parsedSet) && parsedSet >= 1 && parsedSet <= 999) {
      setIndex = parsedSet;
    }
  }
  const note = safeDecodeMeta(pick('x-media-note', 'note'), 500);
  const filename = safeDecodeMeta(pick('x-media-filename', 'filename'), 160);

  return {
    dayKey,
    sessionId,
    exerciseId,
    exerciseName,
    setIndex,
    note,
    filename,
  };
}

async function readMediaIndex(indexFile) {
  const parsed = await readJsonFileSafe(indexFile);
  if (!parsed || !Array.isArray(parsed.items)) return [];
  return parsed.items.filter((item) => isPlainObject(item) && typeof item.id === 'string' && MEDIA_ID_RE.test(item.id));
}

async function writeMediaIndex(indexFile, items) {
  await ensurePrivateDir(path.dirname(indexFile));
  await writePrivateFile(
    indexFile,
    `${JSON.stringify({ version: 1, items }, null, 2)}\n`,
    0o600
  );
}

function sanitizeMediaResponseRecord(item) {
  return {
    id: item.id,
    kind: item.kind,
    mime: item.mime,
    ext: item.ext,
    size: item.size,
    dayKey: item.dayKey,
    sessionId: item.sessionId ?? null,
    exerciseId: item.exerciseId || '',
    exerciseName: item.exerciseName || '',
    setIndex: Number.isInteger(item.setIndex) && item.setIndex >= 1 ? item.setIndex : null,
    note: item.note || '',
    relativePath: item.relativePath,
    createdAt: item.createdAt,
  };
}

function sanitizeWebhookMediaItem(item) {
  return {
    id: item.id,
    kind: item.kind,
    mime: item.mime,
    size: item.size,
    exerciseId: item.exerciseId || '',
    exerciseName: item.exerciseName || '',
    setIndex: Number.isInteger(item.setIndex) && item.setIndex >= 1 ? item.setIndex : null,
    note: item.note || '',
    relativePath: item.relativePath,
    createdAt: item.createdAt,
  };
}

async function resolveSafeMediaFilePath(mediaDir, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\0') || relativePath.includes('\\')) {
    return null;
  }
  const segments = relativePath.split('/');
  if (segments.length !== 2) return null;
  const [daySeg, fileSeg] = segments;
  if (!DAY_KEY_RE.test(daySeg)) return null;
  if (!fileSeg || fileSeg.startsWith('.') || fileSeg.includes('..') || !/^[A-Za-z0-9_.-]+$/.test(fileSeg)) {
    return null;
  }
  const candidatePath = path.resolve(mediaDir, daySeg, fileSeg);
  const rel = path.relative(mediaDir, candidatePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;

  let stat;
  try {
    stat = await fsp.stat(candidatePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  let realRoot;
  let realTarget;
  try {
    realRoot = await fsp.realpath(mediaDir);
    realTarget = await fsp.realpath(candidatePath);
  } catch {
    return null;
  }
  const realRel = path.relative(realRoot, realTarget);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
  return { filePath: realTarget, size: stat.size };
}

async function streamUploadToFile(req, dayDir, mediaId, ext, maxBytes) {
  const contentLengthHeader = req.headers['content-length'];
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      const err = new Error('Media file exceeds size limit');
      err.statusCode = 413;
      throw err;
    }
  }

  await ensurePrivateDir(dayDir);
  const finalPath = path.join(dayDir, `${mediaId}${ext}`);
  const tmpPath = path.join(dayDir, `.${mediaId}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);

  let totalBytes = 0;
  let writeStream = null;

  try {
    await new Promise((resolve, reject) => {
      writeStream = fs.createWriteStream(tmpPath, { mode: 0o600 });
      let settled = false;
      let draining = false;

      const fail = (statusCode, message) => {
        if (settled) return;
        settled = true;
        const err = new Error(message);
        err.statusCode = statusCode;
        try {
          req.unpipe?.(writeStream);
        } catch {}
        if (writeStream) {
          writeStream.destroy();
        }
        reject(err);
      };

      writeStream.on('error', () => {
        fail(500, 'Failed to write media file');
      });

      writeStream.on('finish', () => {
        if (settled) return;
        settled = true;
        resolve();
      });

      req.on('data', (chunk) => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          req.pause();
          req.resume();
          fail(413, 'Media file exceeds size limit');
          return;
        }
        const ok = writeStream.write(chunk);
        if (!ok && !draining) {
          draining = true;
          req.pause();
          writeStream.once('drain', () => {
            draining = false;
            if (!settled) req.resume();
          });
        }
      });

      req.on('end', () => {
        if (settled) return;
        writeStream.end();
      });

      req.on('error', () => {
        fail(400, 'Upload stream error');
      });

      req.on('aborted', () => {
        fail(400, 'Upload aborted');
      });
    });

    if (totalBytes <= 0) {
      await fsp.unlink(tmpPath).catch(() => {});
      const err = new Error('Empty media upload');
      err.statusCode = 400;
      throw err;
    }

    const maxAttempts = 8;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await fsp.rename(tmpPath, finalPath);
        break;
      } catch (err) {
        const retryable =
          err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
        if (!retryable || attempt === maxAttempts) {
          throw err;
        }
        await sleep(20 * attempt);
      }
    }
    try {
      await fsp.chmod(finalPath, 0o600);
    } catch {
      // Best effort on Windows.
    }

    return { finalPath, size: totalBytes };
  } catch (err) {
    if (writeStream && !writeStream.destroyed) {
      writeStream.destroy();
    }
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function parseHttpByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== 'string' || !rangeHeader.trim()) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return { invalid: true };
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { invalid: true };
  if (totalSize <= 0) return { invalid: true };

  let start;
  let end;
  if (startStr === '') {
    const suffixLen = Number.parseInt(endStr, 10);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr === '' ? totalSize - 1 : Number.parseInt(endStr, 10);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize) {
      return { invalid: true };
    }
    if (end >= totalSize) end = totalSize - 1;
    if (end < start) return { invalid: true };
  }
  return { start, end, invalid: false };
}

async function resolveSessionMediaItems(config, session, sessionId) {
  const indexItems = await readMediaIndex(config.mediaIndexFile).catch(() => []);
  if (!indexItems.length) return [];
  const indexById = new Map(indexItems.map((item) => [item.id, item]));
  const orderedIds = [];
  const sessionMetaById = new Map();

  if (Array.isArray(session.media)) {
    for (const ref of session.media) {
      if (!isPlainObject(ref) || typeof ref.id !== 'string' || !MEDIA_ID_RE.test(ref.id)) continue;
      if (!sessionMetaById.has(ref.id)) {
        sessionMetaById.set(ref.id, ref);
        orderedIds.push(ref.id);
      }
    }
  }
  for (const item of indexItems) {
    if (item.sessionId && String(item.sessionId) === String(sessionId) && !sessionMetaById.has(item.id)) {
      sessionMetaById.set(item.id, null);
      orderedIds.push(item.id);
    }
  }

  const verified = [];
  for (const id of orderedIds) {
    const idxItem = indexById.get(id);
    if (!idxItem) continue;
    const resolved = await resolveSafeMediaFilePath(config.mediaDir, idxItem.relativePath);
    if (!resolved) continue;
    const ref = sessionMetaById.get(id);
    const merged = {
      id: idxItem.id,
      kind: idxItem.kind,
      mime: idxItem.mime,
      size: resolved.size,
      exerciseId:
        (ref && typeof ref.exerciseId === 'string' && ref.exerciseId.trim()) ||
        idxItem.exerciseId ||
        '',
      exerciseName:
        (ref && typeof ref.exerciseName === 'string' && ref.exerciseName.trim()) ||
        idxItem.exerciseName ||
        '',
      setIndex:
        ref && Number.isInteger(ref.setIndex) && ref.setIndex >= 1
          ? ref.setIndex
          : Number.isInteger(idxItem.setIndex) && idxItem.setIndex >= 1
            ? idxItem.setIndex
            : null,
      note:
        ref && typeof ref.note === 'string' && ref.note.trim()
          ? ref.note.trim().slice(0, 500)
          : idxItem.note || '',
      relativePath: idxItem.relativePath,
      createdAt: idxItem.createdAt,
    };
    verified.push(sanitizeWebhookMediaItem(merged));
  }

  verified.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return verified;
}

function buildWorkoutCompletedPayload(candidate, triggeredAt, forceBackfill, mediaItems = []) {
  const { session, dayKey, space, sessionId } = candidate;
  const rawSets = Array.isArray(session.sets) ? session.sets : [];
  const validSets = rawSets.filter(isValidWorkoutSet);
  const formalSets = validSets.filter((set) => !set.warmup);
  const warmupSets = validSets.filter((set) => !!set.warmup);
  if (formalSets.length === 0) return null;

  const displayNames = isPlainObject(space.displayNames) ? space.displayNames : null;
  const exerciseMap = new Map();
  let volumeRaw = 0;
  const prKeys = new Set();

  for (const set of formalSets) {
    const exerciseId = set.exerciseId;
    const okName =
      typeof set.name === 'string' && set.name.trim() ? set.name.trim() : exerciseId;
    const displayName =
      displayNames &&
      typeof displayNames[exerciseId] === 'string' &&
      displayNames[exerciseId].trim()
        ? displayNames[exerciseId].trim()
        : null;
    let entry = exerciseMap.get(exerciseId);
    if (!entry) {
      entry = {
        name: displayName || okName,
        sets: 0,
        maxWeight: 0,
        repsList: [],
        feels: [],
        unit: 'kg',
        plateScope: null,
      };
      exerciseMap.set(exerciseId, entry);
    }
    const weight = effectiveWorkoutSetKg(set);
    volumeRaw += weight * set.r;
    entry.sets += 1;
    if (entry.sets === 1 || weight > entry.maxWeight) {
      entry.maxWeight = Math.round(weight * 100) / 100;
    }
    entry.repsList.push(set.r);
    entry.feels.push(typeof set.feel === 'string' ? set.feel : '');
    if (entry.plateScope === null) {
      entry.plateScope = workoutPlateScope(set);
    }
    if (set.pr === 'weight' || set.pr === 'reps') {
      prKeys.add(`${exerciseId}|${set.pr}`);
    }
  }

  const safeMediaItems = Array.isArray(mediaItems) ? mediaItems.map(sanitizeWebhookMediaItem) : [];

  return {
    event: 'workout_completed',
    source: 'fitness-log-selfhost',
    triggeredAt,
    dayKey,
    sessionId,
    kind: session.kind,
    splitName: WORKOUT_SPLIT_NAMES[session.kind] || '训练日',
    isBackfill: Boolean(session.backfill) || Boolean(forceBackfill),
    completedAt: workoutCompletedAtIso(session),
    formalSetsCount: formalSets.length,
    warmupSetsCount: warmupSets.length,
    volume: Math.round(volumeRaw * 10) / 10,
    durationSeconds: workoutDurationSeconds(session),
    prCount: prKeys.size,
    exercises: Array.from(exerciseMap.values()),
    mediaCount: safeMediaItems.length,
    mediaItems: safeMediaItems,
  };
}

async function readWorkoutWebhookSentIds(sentFile) {
  const record = await readJsonFileSafe(sentFile);
  if (!record || !Array.isArray(record.sessionIds)) return [];
  return record.sessionIds
    .filter((id) => typeof id === 'string' && id.trim())
    .slice(-WORKOUT_WEBHOOK_SENT_LIMIT);
}

async function rememberWorkoutWebhookSentId(sentFile, sessionId) {
  const existing = await readWorkoutWebhookSentIds(sentFile);
  const next = existing.filter((id) => id !== sessionId);
  next.push(sessionId);
  const trimmed = next.slice(-WORKOUT_WEBHOOK_SENT_LIMIT);
  await writePrivateFile(
    sentFile,
    `${JSON.stringify({ version: 1, sessionIds: trimmed }, null, 2)}\n`,
    0o600
  );
}

async function sendWorkoutDoneWebhook(webhookUrl, payload) {
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'fitness-sync-server/1.0',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    try {
      await response.arrayBuffer();
    } catch {
      // Ignore response body errors; delivery result is determined by status.
    }
    if (response.ok) {
      return { forwarded: true, status: response.status };
    }
    return { forwarded: false, status: response.status, reason: `http_${response.status}` };
  } catch (err) {
    const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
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
const DESKTOP_SANDBOX_FLAG_SCRIPT = '<script>window.__FITNESS_DESKTOP_SANDBOX__=true;</script>';

function isDesktopQuery(rawQuery) {
  return /(?:^|[?&])desktop=(?:1|sandbox|desktop|true)(?:&|$)/i.test(String(rawQuery || ''));
}

function injectPreviewFlags(html, { desktopSandbox = false, devMode = false } = {}) {
  const scripts = [SELFHOST_FLAG_SCRIPT];
  if (desktopSandbox) {
    scripts.push(DESKTOP_SANDBOX_FLAG_SCRIPT);
    if (devMode) {
      scripts.push('<script>window.__FITNESS_DESKTOP_DEV_MODE__=true;</script>');
    }
  }
  const needed = scripts.filter((snippet) => !html.includes(snippet));
  if (needed.length === 0) return html;
  const block = needed.join('\n');
  if (/<meta\s+charset=["']?utf-8["']?\s*\/?>/i.test(html)) {
    return html.replace(/<meta\s+charset=["']?utf-8["']?\s*\/?>/i, `$&\n${block}`);
  }
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, `$&\n${block}`);
  }
  return `${block}\n${html}`;
}

function injectSelfHostOnlyFlag(html) {
  return injectPreviewFlags(html);
}

async function serveStaticFile(req, res, filePath, size, realPreviewRoot, options = {}) {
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
    const injectedHtml = injectPreviewFlags(rawHtml, options);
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
  const desktopToken = await loadOrCreateDesktopToken(config);
  const desktopTokenDigest = crypto.createHash('sha256').update(desktopToken, 'utf8').digest();

  let stateWriteQueue = Promise.resolve();
  let feedbackWriteQueue = Promise.resolve();
  let mediaIndexWriteQueue = Promise.resolve();
  let sandboxWriteQueue = Promise.resolve();
  let sandboxFeedbackWriteQueue = Promise.resolve();
  let workoutWebhookQueue = Promise.resolve();

  function runMediaIndexWrite(taskFn) {
    const run = mediaIndexWriteQueue.then(taskFn, taskFn);
    mediaIndexWriteQueue = run.catch(() => {});
    return run;
  }

  function runStateWrite(taskFn) {
    const run = stateWriteQueue.then(taskFn, taskFn);
    stateWriteQueue = run.catch(() => {});
    return run;
  }

  function runWorkoutWebhookTask(taskFn) {
    const run = workoutWebhookQueue.then(taskFn, taskFn);
    workoutWebhookQueue = run.catch(() => {});
    return run;
  }

  function scheduleWorkoutCompletionNotifications({ previousState, nextState }) {
    if (!config.workoutDoneWebhookUrl) return;
    const previousIds = new Set(
      collectWorkoutCandidates(previousState).map((candidate) => candidate.sessionId)
    );
    const freshCandidates = collectWorkoutCandidates(nextState).filter(
      (candidate) => !previousIds.has(candidate.sessionId)
    );
    if (freshCandidates.length === 0) return;

    let selected = freshCandidates;
    let burstProtected = false;
    if (freshCandidates.length > WORKOUT_BACKFILL_BURST_THRESHOLD) {
      const newest = freshCandidates.slice().sort((a, b) => {
        if (b.sortTime !== a.sortTime) return b.sortTime - a.sortTime;
        if (b.dayKey !== a.dayKey) return b.dayKey.localeCompare(a.dayKey);
        return b.sessionId.localeCompare(a.sessionId);
      })[0];
      selected = newest ? [newest] : [];
      burstProtected = true;
    } else {
      selected = freshCandidates.slice().sort((a, b) => {
        if (a.sortTime !== b.sortTime) return a.sortTime - b.sortTime;
        return a.sessionId.localeCompare(b.sessionId);
      });
    }
    if (selected.length === 0) return;

    void runWorkoutWebhookTask(async () => {
      for (const candidate of selected) {
        try {
          const sentIds = await readWorkoutWebhookSentIds(config.workoutWebhookSentFile);
          if (sentIds.includes(candidate.sessionId)) continue;
          const mediaItems = await resolveSessionMediaItems(
            config,
            candidate.session,
            candidate.sessionId
          );
          const payload = buildWorkoutCompletedPayload(
            candidate,
            new Date().toISOString(),
            burstProtected,
            mediaItems
          );
          if (!payload) continue;
          const result = await sendWorkoutDoneWebhook(config.workoutDoneWebhookUrl, payload);
          if (result.forwarded) {
            await rememberWorkoutWebhookSentId(
              config.workoutWebhookSentFile,
              candidate.sessionId
            );
          } else {
            console.error(
              `[sync-server] Workout webhook delivery failed: ${result.reason || 'unknown'}`
            );
          }
        } catch (err) {
          console.error(
            `[sync-server] Workout webhook error: ${err && err.code ? err.code : 'INTERNAL'}`
          );
        }
      }
    });
  }

  function runFeedbackWrite(taskFn) {
    const run = feedbackWriteQueue.then(taskFn, taskFn);
    feedbackWriteQueue = run.catch(() => {});
    return run;
  }

  function runSandboxWrite(taskFn) {
    const run = sandboxWriteQueue.then(taskFn, taskFn);
    sandboxWriteQueue = run.catch(() => {});
    return run;
  }

  function runSandboxFeedbackWrite(taskFn) {
    const run = sandboxFeedbackWriteQueue.then(taskFn, taskFn);
    sandboxFeedbackWriteQueue = run.catch(() => {});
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

        // ------------------------------------------------------------------
        // DESKTOP SANDBOX API
        // Separate token, storage and read-only snapshot boundary. None of
        // these handlers can write the production state/feedback files.
        // ------------------------------------------------------------------
        if (apiPath === '/api/desktop/pair') {
          if (method !== 'POST') {
            req.resume();
            sendJson(
              req,
              res,
              405,
              { ok: false, error: 'Method Not Allowed' },
              config.corsOrigins,
              { Allow: 'POST' }
            );
            return;
          }
          if (!isAuthorized(req, config.accessKeyDigest)) {
            req.resume();
            sendJson(req, res, 401, { ok: false, error: 'Unauthorized' }, config.corsOrigins);
            return;
          }
          req.resume();
          sendJson(
            req,
            res,
            200,
            { ok: true, sandbox: true, token: desktopToken, devMode: config.desktopDevMode },
            config.corsOrigins
          );
          return;
        }

        if (apiPath === '/api/desktop' || apiPath.startsWith('/api/desktop/')) {
          if (!isDesktopAuthorized(req, desktopTokenDigest)) {
            req.resume();
            sendJson(req, res, 401, { ok: false, error: 'Unauthorized' }, config.corsOrigins);
            return;
          }

          if (apiPath === '/api/desktop/snapshot') {
            if (method !== 'GET' && method !== 'HEAD') {
              req.resume();
              sendJson(
                req,
                res,
                405,
                { ok: false, error: 'Method Not Allowed' },
                config.corsOrigins,
                { Allow: 'GET, HEAD' }
              );
              return;
            }
            const snapshot = await readOrCaptureSnapshot(config);
            sendJson(req, res, 200, snapshotResponseFromRecord(snapshot), config.corsOrigins);
            return;
          }

          if (apiPath === '/api/desktop/snapshot/refresh') {
            if (method !== 'POST') {
              req.resume();
              sendJson(
                req,
                res,
                405,
                { ok: false, error: 'Method Not Allowed' },
                config.corsOrigins,
                { Allow: 'POST' }
              );
              return;
            }
            req.resume();
            const snapshot = await captureRealSnapshot(config);
            sendJson(req, res, 200, snapshotResponseFromRecord(snapshot), config.corsOrigins);
            return;
          }

          if (apiPath === '/api/desktop/state') {
            if (method === 'GET' || method === 'HEAD') {
              const current = await readSandboxState(config);
              sendJson(
                req,
                res,
                200,
                {
                  ok: true,
                  sandbox: true,
                  exists: current.exists,
                  state: current.state,
                  updatedAt: current.updatedAt,
                  revision: current.revision,
                },
                config.corsOrigins
              );
              return;
            }
            if (method !== 'POST') {
              req.resume();
              sendJson(
                req,
                res,
                405,
                { ok: false, error: 'Method Not Allowed' },
                config.corsOrigins,
                { Allow: 'GET, HEAD, POST' }
              );
              return;
            }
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
            if (!isPlainObject(parsed) || !validJournal(parsed.state)) {
              sendJson(
                req,
                res,
                400,
                { ok: false, error: 'Field "state" must be a JSON object' },
                config.corsOrigins
              );
              return;
            }
            const saved = await runSandboxWrite(async () => {
              const prev = await readSandboxState(config);
              const revision = prev.revision + 1;
              const updatedAt = new Date().toISOString();
              const record = {
                schemaVersion: 1,
                sandbox: true,
                revision,
                updatedAt,
                clientId: typeof parsed.clientId === 'string' ? parsed.clientId : null,
                mutationId: typeof parsed.mutationId === 'string' ? parsed.mutationId : null,
                state: parsed.state,
              };
              await ensurePrivateDir(config.sandboxDir);
              await writePrivateFile(
                config.sandboxStateFile,
                `${JSON.stringify(record, null, 2)}\n`,
                0o600
              );
              return record;
            });
            sendJson(
              req,
              res,
              200,
              {
                ok: true,
                sandbox: true,
                exists: true,
                updatedAt: saved.updatedAt,
                revision: saved.revision,
              },
              config.corsOrigins
            );
            return;
          }

          if (apiPath === '/api/desktop/feedback') {
            if (method === 'GET' || method === 'HEAD') {
              const records = await readSandboxFeedback(config);
              const latest = records
                .slice(-FEEDBACK_LIST_LIMIT)
                .reverse()
                .map((entry) => ({
                  id: entry.id ?? null,
                  receivedAt: entry.receivedAt ?? null,
                  sandbox: true,
                  summary: summarizeFeedbackPayload(isPlainObject(entry.payload) ? entry.payload : {}),
                }));
              sendJson(
                req,
                res,
                200,
                { ok: true, sandbox: true, total: records.length, items: latest },
                config.corsOrigins
              );
              return;
            }
            if (method !== 'POST') {
              req.resume();
              sendJson(
                req,
                res,
                405,
                { ok: false, error: 'Method Not Allowed' },
                config.corsOrigins,
                { Allow: 'GET, HEAD, POST' }
              );
              return;
            }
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
            const writeResult = await runSandboxFeedbackWrite(async () => {
              if (idempotencyKey) {
                const existing = await readSandboxFeedback(config);
                const hit = existing.find(
                  (entry) => entry.mutationId === idempotencyKey || entry.idempotencyKey === idempotencyKey
                );
                if (hit) return { record: hit, duplicate: true };
              }
              const record = {
                id: `sandbox_fb_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`,
                receivedAt: new Date().toISOString(),
                sandbox: true,
                ...(idempotencyKey ? { mutationId: idempotencyKey } : {}),
                payload: { ...payload, testSpace: true },
              };
              await ensurePrivateDir(config.sandboxDir);
              await fsp.appendFile(config.sandboxFeedbackFile, `${JSON.stringify(record)}\n`, {
                encoding: 'utf8',
                mode: 0o600,
              });
              return { record, duplicate: false };
            });
            sendJson(
              req,
              res,
              200,
              {
                ok: true,
                sandbox: true,
                id: writeResult.record.id,
                receivedAt: writeResult.record.receivedAt,
                duplicate: writeResult.duplicate,
                forwarded: false,
                webhook: { forwarded: false, reason: 'desktop-sandbox' },
              },
              config.corsOrigins
            );
            return;
          }

          if (apiPath === '/api/desktop/info') {
            if (method !== 'GET' && method !== 'HEAD') {
              req.resume();
              sendJson(
                req,
                res,
                405,
                { ok: false, error: 'Method Not Allowed' },
                config.corsOrigins,
                { Allow: 'GET, HEAD' }
              );
              return;
            }
            sendJson(
              req,
              res,
              200,
              {
                ok: true,
                sandbox: true,
                devMode: config.desktopDevMode,
                version: SERVER_APP_VERSION,
              },
              config.corsOrigins
            );
            return;
          }

          req.resume();
          sendJson(req, res, 404, { ok: false, error: 'Not Found' }, config.corsOrigins);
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
              hasWorkoutWebhook: Boolean(config.workoutDoneWebhookUrl),
              hasMediaStorage: true,
              authRequired: true,
              selfHostOnly: true,
              updatedAt,
            },
            config.corsOrigins
          );
          return;
        }

        if (apiPath === '/api/media') {
          if (!isAuthorized(req, config.accessKeyDigest)) {
            req.resume();
            sendJson(req, res, 401, { ok: false, error: 'Unauthorized' }, config.corsOrigins);
            return;
          }

          if (method !== 'POST') {
            req.resume();
            sendJson(
              req,
              res,
              405,
              { ok: false, error: 'Method Not Allowed' },
              config.corsOrigins,
              { Allow: 'POST, OPTIONS' }
            );
            return;
          }

          const mimeInfo = parseMediaMime(getHeaderSingle(req, 'content-type'));
          if (!mimeInfo) {
            req.resume();
            sendJson(
              req,
              res,
              415,
              { ok: false, error: 'Unsupported media MIME type' },
              config.corsOrigins
            );
            return;
          }

          const meta = readMediaMetaFromRequest(req, rawQuery);
          if (meta.error) {
            req.resume();
            sendJson(req, res, 400, { ok: false, error: meta.error }, config.corsOrigins);
            return;
          }

          const mediaId = `med_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
          const dayDir = path.join(config.mediaDir, meta.dayKey);
          const relDayCheck = path.relative(config.mediaDir, dayDir);
          if (!relDayCheck || relDayCheck.startsWith('..') || path.isAbsolute(relDayCheck)) {
            req.resume();
            sendJson(req, res, 400, { ok: false, error: 'Invalid media target path' }, config.corsOrigins);
            return;
          }

          let uploaded;
          try {
            uploaded = await streamUploadToFile(
              req,
              dayDir,
              mediaId,
              mimeInfo.ext,
              config.maxMediaBytes
            );
          } catch (err) {
            const code = err && err.statusCode ? err.statusCode : 400;
            sendJson(
              req,
              res,
              code,
              { ok: false, error: err && err.message ? err.message : 'Upload failed' },
              config.corsOrigins
            );
            return;
          }

          const record = {
            id: mediaId,
            kind: mimeInfo.kind,
            mime: mimeInfo.mime,
            ext: mimeInfo.ext,
            size: uploaded.size,
            dayKey: meta.dayKey,
            sessionId: meta.sessionId,
            exerciseId: meta.exerciseId,
            exerciseName: meta.exerciseName,
            setIndex: meta.setIndex,
            note: meta.note,
            relativePath: `${meta.dayKey}/${mediaId}${mimeInfo.ext}`,
            createdAt: new Date().toISOString(),
          };

          await runMediaIndexWrite(async () => {
            const items = await readMediaIndex(config.mediaIndexFile);
            items.push(record);
            await writeMediaIndex(config.mediaIndexFile, items);
          });

          sendJson(
            req,
            res,
            201,
            { ok: true, media: sanitizeMediaResponseRecord(record) },
            config.corsOrigins
          );
          return;
        }

        if (apiPath.startsWith('/api/media/')) {
          if (!isAuthorized(req, config.accessKeyDigest)) {
            req.resume();
            sendJson(req, res, 401, { ok: false, error: 'Unauthorized' }, config.corsOrigins);
            return;
          }

          const rawId = apiPath.slice('/api/media/'.length);
          let mediaId;
          try {
            mediaId = decodeURIComponent(rawId);
          } catch {
            req.resume();
            sendJson(req, res, 400, { ok: false, error: 'Invalid media id' }, config.corsOrigins);
            return;
          }

          if (!MEDIA_ID_RE.test(mediaId)) {
            req.resume();
            sendJson(req, res, 400, { ok: false, error: 'Invalid media id' }, config.corsOrigins);
            return;
          }

          if (method === 'GET' || method === 'HEAD') {
            const items = await readMediaIndex(config.mediaIndexFile);
            const record = items.find((item) => item.id === mediaId);
            if (!record) {
              sendJson(req, res, 404, { ok: false, error: 'Media not found' }, config.corsOrigins);
              return;
            }
            const resolved = await resolveSafeMediaFilePath(config.mediaDir, record.relativePath);
            if (!resolved) {
              sendJson(req, res, 404, { ok: false, error: 'Media file not found' }, config.corsOrigins);
              return;
            }

            const rangeHeader = getHeaderSingle(req, 'range');
            const headers = {
              ...baseSecurityHeaders(),
              'Content-Type': record.mime || 'application/octet-stream',
              'Cache-Control': 'private, no-store',
              'Accept-Ranges': 'bytes',
            };
            applyCorsHeaders(req, headers, config.corsOrigins);

            if (rangeHeader) {
              const parsedRange = parseHttpByteRange(rangeHeader, resolved.size);
              if (!parsedRange || parsedRange.invalid) {
                headers['Content-Range'] = `bytes */${resolved.size}`;
                headers['Content-Length'] = 0;
                res.writeHead(416, headers);
                res.end();
                return;
              }
              const { start, end } = parsedRange;
              headers['Content-Range'] = `bytes ${start}-${end}/${resolved.size}`;
              headers['Content-Length'] = end - start + 1;
              res.writeHead(206, headers);
              if (method === 'HEAD') {
                res.end();
                return;
              }
              await new Promise((resolve, reject) => {
                const stream = fs.createReadStream(resolved.filePath, { start, end });
                stream.on('error', reject);
                res.on('finish', resolve);
                res.on('close', () => {
                  stream.destroy();
                  resolve();
                });
                stream.pipe(res);
              });
              return;
            }

            headers['Content-Length'] = resolved.size;
            res.writeHead(200, headers);
            if (method === 'HEAD') {
              res.end();
              return;
            }
            await new Promise((resolve, reject) => {
              const stream = fs.createReadStream(resolved.filePath);
              stream.on('error', reject);
              res.on('finish', resolve);
              res.on('close', () => {
                stream.destroy();
                resolve();
              });
              stream.pipe(res);
            });
            return;
          }

          if (method === 'DELETE') {
            req.resume();
            const result = await runMediaIndexWrite(async () => {
              const items = await readMediaIndex(config.mediaIndexFile);
              const idx = items.findIndex((item) => item.id === mediaId);
              if (idx < 0) {
                return { deleted: false };
              }
              const [removed] = items.splice(idx, 1);
              const resolved = await resolveSafeMediaFilePath(config.mediaDir, removed.relativePath);
              if (resolved) {
                await fsp.unlink(resolved.filePath).catch(() => {});
              }
              await writeMediaIndex(config.mediaIndexFile, items);
              return { deleted: true };
            });

            sendJson(
              req,
              res,
              200,
              { ok: true, id: mediaId, deleted: result.deleted },
              config.corsOrigins
            );
            return;
          }

          req.resume();
          sendJson(
            req,
            res,
            405,
            { ok: false, error: 'Method Not Allowed' },
            config.corsOrigins,
            { Allow: 'GET, HEAD, DELETE, OPTIONS' }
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

            if (!validJournal(statePayload)) {
              sendJson(req, res, 400, { ok: false, error: 'Invalid journal structure' }, config.corsOrigins);
              return;
            }
            const baseRevision = parsed.baseRevision;
            if (baseRevision !== undefined && (!Number.isSafeInteger(baseRevision) || baseRevision < 0)) {
              sendJson(req, res, 400, { ok: false, error: 'Invalid base revision' }, config.corsOrigins);
              return;
            }
            const mutationId = typeof parsed.mutationId === 'string' ? parsed.mutationId : null;
            const saveResult = await runStateWrite(async () => {
              const existing = await readStateRecord(config.stateFile);
              const prevRevision =
                existing && Number.isInteger(existing.revision) && existing.revision >= 0
                  ? existing.revision
                  : 0;
              if (mutationId && existing && existing.mutationId === mutationId) {
                return { record: existing, previousState: null, created: false };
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

              return {
                record,
                previousState: existing && isPlainObject(existing.state) ? existing.state : null,
                created: true,
              };
            });

            if (!saveResult) {
              sendJson(req, res, 409, { ok: false, error: 'State revision changed' }, config.corsOrigins);
              return;
            }
            const saved = saveResult.record;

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
            if (saveResult.created) {
              scheduleWorkoutCompletionNotifications({
                previousState: saveResult.previousState,
                nextState: saved.state,
              });
            }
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

      // Stable desktop-sandbox entry. Redirects to the shared PWA HTML with
      // the sandbox flag injected by the server; it never exposes production credentials.
      if (rawPath === '/desktop' || rawPath === '/desktop/') {
        if (method !== 'GET' && method !== 'HEAD') {
          res.writeHead(405, {
            ...baseSecurityHeaders(),
            Allow: 'GET, HEAD',
            'Content-Length': 0,
          });
          res.end();
          return;
        }
        sendRedirect(req, res, '/preview/index.html?desktop=1');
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
        await serveStaticFile(req, res, resolved.filePath, resolved.size, realPreviewRoot, {
          desktopSandbox: isDesktopQuery(rawQuery),
          devMode: config.desktopDevMode,
        });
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
  console.log(`[sync-server] Desktop test entry: http://${displayHost}:${actualPort}/desktop (isolated storage)`);
  console.log(`[sync-server] Desktop sandbox dir: ${formatDisplayPath(config.sandboxDir)} | Snapshot source: ${formatDisplayPath(config.snapshotSourceFile)} (read-only)`);
  console.log(
    `[sync-server] Auth: enabled (authRequired=true) | Webhook: ${config.webhookUrl ? 'enabled (hasWebhook=true)' : 'disabled (hasWebhook=false)'} | Workout webhook: ${config.workoutDoneWebhookUrl ? 'enabled (hasWorkoutWebhook=true)' : 'disabled (hasWorkoutWebhook=false)'}`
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

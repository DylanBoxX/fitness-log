import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, label, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

function readEnvKey(envFile) {
  const text = fs.readFileSync(envFile, 'utf8');
  const line = text.split(/\r?\n/).find((l) => /^\s*SYNC_ACCESS_KEY\s*=/.test(l));
  assert.ok(line, 'SYNC_ACCESS_KEY missing from temp server env');
  return line.slice(line.indexOf('=') + 1).trim();
}

async function jsonFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, headers: res.headers, data };
}

async function startMockWebhook() {
  const requests = [];
  const secretToken = crypto.randomBytes(10).toString('hex');
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {}
    requests.push({ method: req.method, url: req.url, headers: req.headers, raw, body });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/hook/${secretToken}`,
    secretToken,
    requests,
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
}

async function startServer({ dataDir, webhookUrl = '', maxMediaBytes = '' }) {
  await fsp.mkdir(dataDir, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const envFile = path.join(dataDir, 'server.env');
  const child = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ORCA_WEBHOOK_URL: '',
      WORKOUT_DONE_WEBHOOK_URL: webhookUrl,
      MAX_MEDIA_BYTES: maxMediaBytes ? String(maxMediaBytes) : '',
      SYNC_ACCESS_KEY: '',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      ENV_FILE: envFile,
      SNAPSHOT_SOURCE_FILE: path.join(dataDir, 'sync-state.json'),
      DESKTOP_SANDBOX_DIR: path.join(dataDir, 'desktop-sandbox'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let logs = '';
  child.stdout.on('data', (c) => (logs += c.toString('utf8')));
  child.stderr.on('data', (c) => (logs += c.toString('utf8')));

  await waitFor(async () => {
    if (child.exitCode !== null) {
      throw new Error(`server exited early (${child.exitCode}): ${logs}`);
    }
    try {
      const res = await fetch(`${base}/api/health`);
      return res.ok;
    } catch {
      return false;
    }
  }, 'isolated server health', 15000);

  return {
    base,
    dataDir,
    mediaDir: path.join(dataDir, 'media'),
    mediaIndexFile: path.join(dataDir, 'media', 'media-index.json'),
    key: readEnvKey(envFile),
    getLogs: () => logs,
    async stop() {
      if (child.exitCode !== null) return;
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await Promise.race([exited, sleep(2000)]);
    },
  };
}

function createFrontendVm() {
  const html = fs.readFileSync(path.join(repoRoot, 'preview', 'index.html'), 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'preview/index.html main script found');
  const storage = new Map();
  const makeEl = () => ({
    innerHTML: '',
    textContent: '',
    value: '',
    hidden: false,
    open: false,
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    setAttribute() {},
    removeAttribute() {},
    getAttribute() { return ''; },
    contains() { return false; },
    closest() { return null; },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    append() {},
    appendChild() {},
    remove() {},
    focus() {},
    click() {},
    close() { this.open = false; },
    showModal() { this.open = true; },
    scrollIntoView() {},
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
  });
  const doc = {
    body: makeEl(),
    documentElement: makeEl(),
    hidden: false,
    visibilityState: 'visible',
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
    getElementById: () => makeEl(),
    createElement: () => makeEl(),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    document: doc,
    location: { href: 'http://127.0.0.1:8787/preview/index.html', origin: 'http://127.0.0.1:8787', pathname: '/preview/index.html', protocol: 'http:', hostname: '127.0.0.1', search: '' },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
      clear: () => storage.clear(),
    },
    sessionStorage: {
      getItem: () => null,
      setItem() {},
      removeItem() {},
    },
    navigator: { userAgent: 'node-vm', onLine: true, locks: null },
    URL,
    URLSearchParams,
    Blob,
    Event: class {},
    CustomEvent: class {},
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    scrollTo() {},
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    structuredClone,
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Promise,
    encodeURIComponent,
    decodeURIComponent,
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;
  const ctx = vm.createContext(win);
  vm.runInContext(scriptMatch[1], ctx);
  return { ctx, html };
}

const tmpRoots = [];
async function makeDataDir(prefix = 'fitness-movement-media-qa-') {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpRoots.push(tmpRoot);
  return path.join(tmpRoot, 'private');
}

let passed = 0;
function pass(label) {
  passed += 1;
  console.log(`PASS ${label}`);
}

let mock = null;
try {
  // 1. Static checks: validJournal parity & SW v26 no-cache for /api/media/*
  {
    const html = fs.readFileSync(path.join(repoRoot, 'preview', 'index.html'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(repoRoot, 'server', 'server.mjs'), 'utf8');
    const swSrc = fs.readFileSync(path.join(repoRoot, 'preview', 'sw.js'), 'utf8');

    const vjHtml = html.match(/function validJournal\(state\)\{[\s\S]*?\n\}/)?.[0];
    const vjServer = serverSrc.match(/function validJournal\(state\)\{[\s\S]*?\n\}/)?.[0];
    assert.ok(vjHtml && vjServer, 'validJournal exists in both preview and server');
    assert.equal(vjHtml, vjServer, 'validJournal must remain identical in preview and server');

    assert.match(swSrc, /const CACHE_NAME = 'fitness-log-v26';/);
    const feiAssets = swSrc.match(/\.\/assets\/fei\/[^'"]+\.(?:webp|gif)/g) || [];
    assert.equal(feiAssets.length, 10, 'SW precaches all 10 Fei assets');
    const installBlock = swSrc.match(/addEventListener\('install'[\s\S]*?\}\);/)?.[0] || '';
    assert.ok(!/skipWaiting\s*\(/.test(installBlock), 'SW install must not skipWaiting');
    assert.ok(swSrc.includes('/api/media') && swSrc.includes('/\\/api(?:\\/|$)/'), 'SW bypasses /api and /api/media/*');
    pass('1. static parity: validJournal identical & SW v26 skips /api/media/*');
  }

  // 2. Main isolated server: health, auth, desktop 401, MIME whitelist, traversal, Range 206, delete, webhook linkage
  mock = await startMockWebhook();
  const dataDir = await makeDataDir();
  const srv = await startServer({ dataDir, webhookUrl: mock.url });
  try {
    // 2a. Health
    const healthRes = await fetch(`${srv.base}/api/health`);
    const healthText = await healthRes.text();
    assert.equal(healthRes.status, 200);
    const health = JSON.parse(healthText);
    assert.equal(health.ok, true);
    assert.equal(health.hasMediaStorage, true);
    assert.ok(!healthText.includes(srv.dataDir), 'health must not leak dataDir');
    assert.ok(!healthText.includes(srv.mediaDir), 'health must not leak mediaDir');
    pass('2a. /api/health reports hasMediaStorage=true without leaking paths');

    // 2b. Unauthorized & desktop sandbox token rejection (401)
    const pair = await jsonFetch(`${srv.base}/api/desktop/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Access-Key': srv.key },
      body: '{}',
    });
    assert.equal(pair.status, 200);
    const desktopToken = pair.data.token;

    const noKeyPost = await jsonFetch(`${srv.base}/api/media`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.from([137, 80, 78, 71]),
    });
    assert.equal(noKeyPost.status, 401);

    const desktopHeaderPost = await jsonFetch(`${srv.base}/api/media`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-Desktop-Token': desktopToken },
      body: Buffer.from([137, 80, 78, 71]),
    });
    assert.equal(desktopHeaderPost.status, 401);

    const desktopAsKeyPost = await jsonFetch(`${srv.base}/api/media`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-Access-Key': desktopToken },
      body: Buffer.from([137, 80, 78, 71]),
    });
    assert.equal(desktopAsKeyPost.status, 401);
    pass('2b. POST /api/media rejects missing key and desktop token with 401');

    // 2c. MIME whitelist & traversal rejection
    for (const badMime of ['application/javascript', 'text/html', 'image/svg+xml', 'application/octet-stream']) {
      const badRes = await jsonFetch(`${srv.base}/api/media`, {
        method: 'POST',
        headers: { 'X-Access-Key': srv.key, 'Content-Type': badMime },
        body: Buffer.from('hello'),
      });
      assert.equal(badRes.status, 415, `expected 415 for ${badMime}`);
    }
    const badDay = await jsonFetch(`${srv.base}/api/media?dayKey=..%2Fescape`, {
      method: 'POST',
      headers: { 'X-Access-Key': srv.key, 'Content-Type': 'image/jpeg' },
      body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    });
    assert.equal(badDay.status, 400, 'path traversal dayKey must be rejected with 400');

    const badIdGet = await jsonFetch(`${srv.base}/api/media/..%2Fserver.env`, {
      headers: { 'X-Access-Key': srv.key },
    });
    assert.equal(badIdGet.status, 400, 'path traversal media id must be rejected with 400');

    const emptyUpload = await jsonFetch(`${srv.base}/api/media`, {
      method: 'POST',
      headers: { 'X-Access-Key': srv.key, 'Content-Type': 'video/mp4' },
      body: Buffer.alloc(0),
    });
    assert.equal(emptyUpload.status, 400, 'empty upload must be rejected with 400');
    pass('2c. MIME whitelist (415), traversal guards (400), and empty upload guard (400)');

    // 2d. Valid uploads across MIME types + metadata + no absolute disk path in JSON
    const sampleVideoBytes = Buffer.from('00000018ftypmp4200000000mp42isom_movement_video_payload_0123456789ABCDEF', 'utf8');
    const upVid = await jsonFetch(`${srv.base}/api/media`, {
      method: 'POST',
      headers: {
        'X-Access-Key': srv.key,
        'Content-Type': 'video/mp4; codecs=avc1',
        'X-Media-Day-Key': '2027-01-02',
        'X-Media-Session-Id': 'qa-media-sess-1',
        'X-Media-Exercise-Id': 'barbell_bench_press',
        'X-Media-Exercise-Name': encodeURIComponent('杠铃卧推'),
        'X-Media-Set-Index': '2',
        'X-Media-Note': encodeURIComponent('底部略微晃动，注意肩胛收紧'),
        'X-Media-Filename': encodeURIComponent('bench_set2.mp4'),
      },
      body: sampleVideoBytes,
    });
    assert.equal(upVid.status, 201);
    assert.equal(upVid.data.ok, true);
    const vid = upVid.data.media;
    assert.equal(vid.kind, 'video');
    assert.equal(vid.mime, 'video/mp4');
    assert.equal(vid.ext, '.mp4');
    assert.equal(vid.size, sampleVideoBytes.length);
    assert.equal(vid.dayKey, '2027-01-02');
    assert.equal(vid.sessionId, 'qa-media-sess-1');
    assert.equal(vid.exerciseId, 'barbell_bench_press');
    assert.equal(vid.exerciseName, '杠铃卧推');
    assert.equal(vid.setIndex, 2);
    assert.equal(vid.note, '底部略微晃动，注意肩胛收紧');
    assert.equal(vid.relativePath, `2027-01-02/${vid.id}.mp4`);
    assert.ok(!JSON.stringify(upVid.data).includes(srv.dataDir), 'response must not leak absolute disk path');
    const diskVidPath = path.join(srv.mediaDir, '2027-01-02', `${vid.id}.mp4`);
    assert.ok(fs.existsSync(diskVidPath), 'video saved on disk');
    assert.deepEqual(fs.readFileSync(diskVidPath), sampleVideoBytes);

    // Also test Bearer auth + image/png + query metadata
    const samplePngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
    const upImg = await jsonFetch(
      `${srv.base}/api/media?dayKey=2027-01-02&sessionId=qa-media-sess-1&exerciseId=incline_dumbbell_press&exerciseName=${encodeURIComponent('上斜哑铃卧推')}&setIndex=1&note=${encodeURIComponent('肘部角度参考')}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${srv.key}`,
          'Content-Type': 'image/png',
        },
        body: samplePngBytes,
      }
    );
    assert.equal(upImg.status, 201);
    const img = upImg.data.media;
    assert.equal(img.kind, 'image');
    assert.equal(img.ext, '.png');
    assert.equal(img.relativePath, `2027-01-02/${img.id}.png`);

    // Verify all other whitelisted MIME types are accepted
    for (const [mime, ext] of [
      ['video/webm', '.webm'],
      ['video/quicktime', '.mov'],
      ['video/3gpp', '.3gp'],
      ['image/jpeg', '.jpg'],
      ['image/webp', '.webp'],
      ['image/heic', '.heic'],
      ['image/heif', '.heif'],
    ]) {
      const r = await jsonFetch(`${srv.base}/api/media`, {
        method: 'POST',
        headers: { 'X-Access-Key': srv.key, 'Content-Type': mime, 'X-Media-Day-Key': '2027-01-02' },
        body: Buffer.from(`sample-${mime}`),
      });
      assert.equal(r.status, 201, `whitelisted ${mime} should succeed`);
      assert.equal(r.data.media.ext, ext);
      // Clean up extra MIME test files via DELETE
      const del = await jsonFetch(`${srv.base}/api/media/${r.data.media.id}`, {
        method: 'DELETE',
        headers: { 'X-Access-Key': srv.key },
      });
      assert.equal(del.status, 200);
      assert.equal(del.data.deleted, true);
    }
    pass('2d. streaming upload supports all 9 whitelisted MIME types with safe storage & metadata');

    // 2e. GET /api/media/:id auth, desktop 401, full 200, Range 206, invalid Range 416
    assert.equal((await fetch(`${srv.base}/api/media/${vid.id}`)).status, 401);
    assert.equal(
      (await fetch(`${srv.base}/api/media/${vid.id}`, { headers: { 'X-Desktop-Token': desktopToken } })).status,
      401
    );

    const fullGet = await fetch(`${srv.base}/api/media/${vid.id}`, {
      headers: { 'X-Access-Key': srv.key },
    });
    assert.equal(fullGet.status, 200);
    assert.equal(fullGet.headers.get('accept-ranges'), 'bytes');
    assert.equal(fullGet.headers.get('content-type'), 'video/mp4');
    assert.deepEqual(Buffer.from(await fullGet.arrayBuffer()), sampleVideoBytes);

    const range1 = await fetch(`${srv.base}/api/media/${vid.id}`, {
      headers: { 'X-Access-Key': srv.key, Range: 'bytes=0-15' },
    });
    assert.equal(range1.status, 206);
    assert.equal(range1.headers.get('content-range'), `bytes 0-15/${sampleVideoBytes.length}`);
    assert.deepEqual(Buffer.from(await range1.arrayBuffer()), sampleVideoBytes.subarray(0, 16));

    const rangeSuffix = await fetch(`${srv.base}/api/media/${vid.id}`, {
      headers: { 'X-Access-Key': srv.key, Range: 'bytes=-10' },
    });
    assert.equal(rangeSuffix.status, 206);
    assert.deepEqual(
      Buffer.from(await rangeSuffix.arrayBuffer()),
      sampleVideoBytes.subarray(sampleVideoBytes.length - 10)
    );

    const rangeBad = await fetch(`${srv.base}/api/media/${vid.id}`, {
      headers: { 'X-Access-Key': srv.key, Range: 'bytes=99999-100000' },
    });
    assert.equal(rangeBad.status, 416);
    pass('2e. GET /api/media/:id auth, 200 stream, 206 Range partial content, and 416 guard');

    // 2f. Webhook linkage cross-checks session.media & media-index.json against real files on disk
    const ghostUp = await jsonFetch(`${srv.base}/api/media`, {
      method: 'POST',
      headers: { 'X-Access-Key': srv.key, 'Content-Type': 'image/jpeg', 'X-Media-Day-Key': '2027-01-02' },
      body: Buffer.from('ghost-file'),
    });
    assert.equal(ghostUp.status, 201);
    const ghost = ghostUp.data.media;
    // Remove ghost file manually from disk to verify cross-check drops missing files
    await fsp.unlink(path.join(srv.mediaDir, '2027-01-02', `${ghost.id}.jpg`));

    const statePayload = {
      schemaVersion: 2,
      mode: 'blank',
      guided: true,
      realStarted: true,
      blank: {
        version: 4,
        plans: [[], [], [], []],
        order: [0, 1, 2, 3],
        pos: 0,
        override: null,
        days: {
          '2027-01-02': {
            photos: [],
            sessions: [
              {
                id: 'qa-media-sess-1',
                kind: 0,
                backfill: false,
                startedAt: Date.now() - 2460000,
                completedAt: Date.now() - 60000,
                durationSeconds: 2400,
                sets: [
                  {
                    id: 'set-m1',
                    exerciseId: 'barbell_bench_press',
                    name: '杠铃卧推',
                    muscle: '胸',
                    mode: 'raw',
                    w: 65,
                    r: 8,
                    feel: 'just',
                    warmup: false,
                    loggedAt: Date.now() - 1200000,
                  },
                ],
                notes: {},
                samplePhotoId: '',
                media: [
                  {
                    id: vid.id,
                    kind: vid.kind,
                    mime: vid.mime,
                    size: vid.size,
                    dayKey: vid.dayKey,
                    exerciseId: vid.exerciseId,
                    exerciseName: vid.exerciseName,
                    setIndex: vid.setIndex,
                    note: vid.note,
                    relativePath: vid.relativePath,
                    createdAt: vid.createdAt,
                  },
                  {
                    id: img.id,
                    kind: img.kind,
                    mime: img.mime,
                    size: img.size,
                    dayKey: img.dayKey,
                    exerciseId: img.exerciseId,
                    exerciseName: img.exerciseName,
                    setIndex: img.setIndex,
                    note: img.note,
                    relativePath: img.relativePath,
                    createdAt: img.createdAt,
                  },
                  {
                    id: ghost.id,
                    kind: ghost.kind,
                    mime: ghost.mime,
                    size: ghost.size,
                    dayKey: ghost.dayKey,
                    exerciseId: 'barbell_bench_press',
                    exerciseName: '杠铃卧推',
                    setIndex: null,
                    note: 'missing file should be excluded',
                    relativePath: ghost.relativePath,
                    createdAt: ghost.createdAt,
                  },
                ],
              },
            ],
          },
        },
        draft: null,
        custom: [],
        displayNames: {},
        preferences: {},
        settings: {},
        todayPlans: {},
      },
      demo: null,
    };

    const saveRes = await jsonFetch(`${srv.base}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Access-Key': srv.key },
      body: JSON.stringify({ state: statePayload, mutationId: 'qa-media-webhook-1' }),
    });
    assert.equal(saveRes.status, 200);
    await waitFor(() => mock.requests.length >= 1, 'workout_completed webhook with mediaItems');
    const hookBody = mock.requests[0].body;
    assert.equal(hookBody.event, 'workout_completed');
    assert.equal(hookBody.sessionId, 'qa-media-sess-1');
    assert.equal(hookBody.mediaCount, 2, 'only the 2 existing files on disk should be included');
    assert.equal(hookBody.mediaItems.length, 2);
    const idsInHook = hookBody.mediaItems.map((m) => m.id);
    assert.ok(idsInHook.includes(vid.id) && idsInHook.includes(img.id) && !idsInHook.includes(ghost.id));
    const hookVid = hookBody.mediaItems.find((m) => m.id === vid.id);
    assert.deepEqual(Object.keys(hookVid).sort(), [
      'createdAt',
      'exerciseId',
      'exerciseName',
      'id',
      'kind',
      'mime',
      'note',
      'relativePath',
      'setIndex',
      'size',
    ]);
    assert.equal(hookVid.note, '底部略微晃动，注意肩胛收紧');
    assert.equal(hookVid.setIndex, 2);
    const hookRaw = JSON.stringify(hookBody);
    assert.ok(!hookRaw.includes(srv.dataDir), 'webhook must not contain absolute disk paths');
    assert.ok(!hookRaw.includes(srv.key), 'webhook must not contain access key');
    assert.ok(!hookRaw.includes('data:image'), 'webhook must not contain binary/base64');
    pass('2f. workout_completed webhook carries verified mediaCount & mediaItems without secrets or missing files');

    // 2g. DELETE /api/media/:id auth, desktop 401, file/index cleanup, idempotency
    assert.equal((await fetch(`${srv.base}/api/media/${vid.id}`, { method: 'DELETE' })).status, 401);
    assert.equal(
      (await fetch(`${srv.base}/api/media/${vid.id}`, { method: 'DELETE', headers: { 'X-Desktop-Token': desktopToken } })).status,
      401
    );
    const del1 = await jsonFetch(`${srv.base}/api/media/${vid.id}`, {
      method: 'DELETE',
      headers: { 'X-Access-Key': srv.key },
    });
    assert.equal(del1.status, 200);
    assert.equal(del1.data.ok, true);
    assert.equal(del1.data.deleted, true);
    assert.equal(fs.existsSync(diskVidPath), false, 'video file deleted from disk');
    const getAfterDel = await fetch(`${srv.base}/api/media/${vid.id}`, {
      headers: { 'X-Access-Key': srv.key },
    });
    assert.equal(getAfterDel.status, 404);
    const del2 = await jsonFetch(`${srv.base}/api/media/${vid.id}`, {
      method: 'DELETE',
      headers: { 'X-Access-Key': srv.key },
    });
    assert.equal(del2.status, 200);
    assert.equal(del2.data.deleted, false, 'repeat DELETE is idempotent');
    pass('2g. DELETE /api/media/:id removes disk file & index and is idempotent');
  } finally {
    await srv.stop();
  }

  // 3. Size limit (413) & partial temp file cleanup
  {
    const limitDir = await makeDataDir('fitness-media-limit-qa-');
    const limitSrv = await startServer({ dataDir: limitDir, maxMediaBytes: 4096 });
    try {
      const overBuf = Buffer.alloc(6000, 0x41);
      const res413 = await jsonFetch(`${limitSrv.base}/api/media`, {
        method: 'POST',
        headers: {
          'X-Access-Key': limitSrv.key,
          'Content-Type': 'video/mp4',
          'X-Media-Day-Key': '2027-01-02',
        },
        body: overBuf,
      });
      assert.equal(res413.status, 413);

      // Also test chunked streaming upload without Content-Length exceeding limit
      const chunkedStatus = await new Promise((resolve, reject) => {
        const u = new URL(`${limitSrv.base}/api/media`);
        const req = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname,
            method: 'POST',
            headers: {
              'X-Access-Key': limitSrv.key,
              'Content-Type': 'video/mp4',
              'X-Media-Day-Key': '2027-01-02',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        req.on('error', () => resolve(413));
        req.write(Buffer.alloc(2048, 0x42));
        req.write(Buffer.alloc(3000, 0x43));
        req.end();
      });
      assert.equal(chunkedStatus, 413, 'streaming overflow without Content-Length must return 413');
      await sleep(100);
      const dayDir = path.join(limitSrv.mediaDir, '2027-01-02');
      const leftover = fs.existsSync(dayDir) ? fs.readdirSync(dayDir) : [];
      assert.equal(leftover.length, 0, `no leftover temp/partial files after 413 (found: ${leftover.join(', ')})`);
      pass('3. 413 size limit enforced for Content-Length & chunked stream with zero leftover temp files');
    } finally {
      await limitSrv.stop();
    }
  }

  // 4. Frontend validJournal, complete(), mergeRealSpaces, deletedMediaIds tombstones & absorbFinishedDraft
  {
    const { ctx } = createFrontendVm();
    const vmRes = JSON.parse(vm.runInContext(`JSON.stringify((() => {
      db.mode = 'blank'; db.guided = true; db.realStarted = true;
      db.blank = normalizeSpace(null, false);

      // 4a. validJournal accepts lightweight media metadata & rejects embedded base64/dataUrl/bytes
      const goodItem = {
        id: 'med_1001_abcdef123456',
        kind: 'video',
        mime: 'video/mp4',
        size: 123456,
        dayKey: '2027-01-02',
        exerciseId: 'barbell_bench_press',
        exerciseName: '杠铃卧推',
        setIndex: 2,
        note: '底部稳',
        relativePath: '2027-01-02/med_1001_abcdef123456.mp4',
        createdAt: '2027-01-02T03:00:00.000Z'
      };
      const baseValid = {
        schemaVersion: 2,
        mode: 'blank',
        blank: {
          days: { '2027-01-02': { sessions: [{ id: 's1', kind: 0, sets: [], media: [goodItem] }], photos: [] } },
          deletedMediaIds: [{ id: 'med_deleted_1', deletedAt: 1798860000000 }]
        }
      };
      const okValid = validJournal(baseValid);
      const badDataUrl = validJournal({
        ...baseValid,
        blank: { days: { '2027-01-02': { sessions: [{ id: 's1', kind: 0, sets: [], media: [{ ...goodItem, dataUrl: 'data:image/png;base64,AAA' }] }], photos: [] } } }
      });
      const badBase64 = validJournal({
        ...baseValid,
        blank: { days: { '2027-01-02': { sessions: [{ id: 's1', kind: 0, sets: [], media: [{ ...goodItem, base64: 'AAA' }] }], photos: [] } } }
      });
      const badKind = validJournal({
        ...baseValid,
        blank: { days: { '2027-01-02': { sessions: [{ id: 's1', kind: 0, sets: [], media: [{ ...goodItem, kind: 'audio' }] }], photos: [] } } }
      });

      // 4b. complete() archives draft.media into session.media
      newDraft(0, '2027-01-02', false);
      const d = S().draft;
      d.media = [goodItem];
      const firstRow = d.ex[0];
      const loggedSet = { id: 'set-c1', exerciseId: firstRow[4], name: firstRow[0], muscle: firstRow[1], mode: 'raw', w: 60, r: 8, feel: 'just', warmup: false, loggedAt: Date.now() };
      d.entries[firstRow[5]] = [loggedSet];
      complete(0, [loggedSet], '2027-01-02', false);
      const archivedSess = S().days['2027-01-02'].sessions[0];
      const archivedMediaCount = archivedSess?.media?.length || 0;
      const archivedMediaId = archivedSess?.media?.[0]?.id || '';

      // 4c. mergeRealSpaces unions session.media by id & enforces deletedMediaIds tombstones
      const item2 = { ...goodItem, id: 'med_1002_fedcba654321', kind: 'image', mime: 'image/png', relativePath: '2027-01-02/med_1002_fedcba654321.png', createdAt: '2027-01-02T03:05:00.000Z' };
      const item3 = { ...goodItem, id: 'med_1003_112233445566', kind: 'image', mime: 'image/webp', relativePath: '2027-01-02/med_1003_112233445566.webp', createdAt: '2027-01-02T03:06:00.000Z' };
      const localSp = structuredClone(S());
      const remoteSp = structuredClone(S());
      localSp.days['2027-01-02'].sessions[0].media = [goodItem, item2];
      remoteSp.days['2027-01-02'].sessions[0].media = [goodItem, item3];
      // Remote deleted item2 with tombstone
      markMediaDeleted(remoteSp, item2.id, Date.parse('2027-01-02T04:00:00.000Z'));
      const mergedSp = mergeRealSpaces(localSp, remoteSp, { localTs: 1000, remoteTs: 900 });
      const mergedIds = (mergedSp.days['2027-01-02'].sessions[0].media || []).map(x => x.id);
      const mergedHasTombstone = (mergedSp.deletedMediaIds || []).some(x => x.id === item2.id);

      // 4d. absorbFinishedDraft merges media from a stale tab's draft into already-finished session
      const staleTabSp = normalizeSpace(null, false);
      const finishedSp = normalizeSpace(null, false);
      const draftStart = 1798860000000;
      const staleItem = { ...goodItem, id: 'med_stale_998877665544', createdAt: '2027-01-02T03:10:00.000Z' };
      staleTabSp.draft = {
        k: 0, date: '2027-01-02', backfill: false, startedAt: draftStart, updatedAt: draftStart + 5000,
        ex: [['杠铃卧推', '胸', 3, 8, 'barbell_bench_press', 'slot-1']],
        currentSlot: 'slot-1',
        entries: { 'slot-1': [loggedSet] },
        inputs: { 'slot-1': { w: 60, r: 8 } },
        setRows: { 'slot-1': [{ id: 'r1', w: 60, r: 8, done: true, loggedSetId: loggedSet.id }] },
        media: [staleItem]
      };
      finishedSp.days['2027-01-02'] = {
        photos: [],
        sessions: [{ id: draftSessionId(staleTabSp.draft), draftStartedAt: draftStart, kind: 0, startedAt: draftStart, completedAt: draftStart + 4000, sets: [loggedSet], media: [goodItem] }]
      };
      const absorbed = mergeRealSpaces(staleTabSp, finishedSp, { localTs: 2000, remoteTs: 1500 });
      const absorbedMediaIds = (absorbed.days['2027-01-02'].sessions[0].media || []).map(x => x.id);

      return {
        okValid, badDataUrl, badBase64, badKind,
        archivedMediaCount, archivedMediaId,
        mergedIds, mergedHasTombstone,
        absorbedDraftNull: absorbed.draft === null,
        absorbedMediaIds
      };
    })())`, ctx));

    assert.equal(vmRes.okValid, true);
    assert.equal(vmRes.badDataUrl, false);
    assert.equal(vmRes.badBase64, false);
    assert.equal(vmRes.badKind, false);
    assert.equal(vmRes.archivedMediaCount, 1);
    assert.equal(vmRes.archivedMediaId, 'med_1001_abcdef123456');
    assert.deepEqual(vmRes.mergedIds, ['med_1001_abcdef123456', 'med_1003_112233445566']);
    assert.equal(vmRes.mergedHasTombstone, true);
    assert.equal(vmRes.absorbedDraftNull, true);
    assert.deepEqual(vmRes.absorbedMediaIds, ['med_1001_abcdef123456', 'med_stale_998877665544']);
    pass('4. frontend validJournal, complete(), mergeRealSpaces tombstones, and absorbFinishedDraft');
  }

  console.log(`ALL PASS (${passed} movement-media node suites)`);
} finally {
  if (mock) await mock.close().catch(() => {});
  for (const root of tmpRoots) {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

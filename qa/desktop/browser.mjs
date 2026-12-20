import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const edgeCandidates = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const browserPath = edgeCandidates.find((p) => fs.existsSync(p));
assert.ok(browserPath, 'No Chromium browser (Edge/Chrome) found; set EDGE_PATH');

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

async function waitFor(fn, label, timeoutMs = 15000) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await sleep(100);
  }
  throw new Error('Timed out waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''));
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const fn of this.handlers.get(msg.method) || []) fn(msg.params);
      }
    });
    ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('CDP socket closed'));
      this.pending.clear();
    });
  }
  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new CDP(ws)), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP websocket error')), { once: true });
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchBrowser(profileDir, { mobile = false } = {}) {
  const debugPort = await freePort();
  const proc = spawn(browserPath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--remote-debugging-port=' + debugPort,
    '--user-data-dir=' + profileDir,
    'about:blank',
  ], { stdio: 'ignore' });
  const version = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    return res.ok ? res.json() : null;
  }, 'browser debug endpoint', 20000);
  assert.ok(version.webSocketDebuggerUrl);
  const target = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const pages = await res.json();
    return pages.find((p) => p.type === 'page');
  }, 'browser page target', 10000);
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  const network = [];
  const pageErrors = [];
  cdp.on('Network.requestWillBeSent', (p) => {
    let pathname = '';
    try { pathname = new URL(p.request.url).pathname; } catch {}
    network.push({ method: p.request.method, url: p.request.url, pathname });
  });
  cdp.on('Runtime.exceptionThrown', (p) => {
    pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'error');
  });
  const evalJS = async (expression) => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed';
      throw new Error(desc + '\n' + expression.slice(0, 300));
    }
    return res.result.value;
  };
  const navigate = async (url, waitExpr, label) => {
    await cdp.send('Page.navigate', { url });
    if (waitExpr) {
      await waitFor(async () => {
        try { return await evalJS(waitExpr); } catch { return false; }
      }, label || ('navigate ' + url), 15000);
    }
  };
  const setOffline = async (offline) => {
    await cdp.send('Network.emulateNetworkConditions', {
      offline,
      latency: 0,
      downloadThroughput: offline ? 0 : -1,
      uploadThroughput: offline ? 0 : -1,
    });
  };
  if (mobile) {
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true, screenWidth: 390, screenHeight: 844,
    });
  } else {
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      platform: 'Win32',
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false, screenWidth: 1280, screenHeight: 900,
    });
  }
  return {
    proc, cdp, evalJS, navigate, network, pageErrors, setOffline,
    close: async () => {
      cdp.close();
      try { proc.kill(); } catch {}
      await sleep(250);
    },
  };
}

function readEnvKey(envFile) {
  const text = fs.readFileSync(envFile, 'utf8');
  const line = text.split(/\r?\n/).find((l) => /^\s*SYNC_ACCESS_KEY\s*=/.test(l));
  assert.ok(line);
  return line.slice(line.indexOf('=') + 1).trim();
}

async function sha256File(file) {
  try {
    return crypto.createHash('sha256').update(await fsp.readFile(file)).digest('hex');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function makeDevState(marker) {
  return {
    schemaVersion: 2,
    mode: 'blank',
    guided: true,
    realStarted: true,
    blank: {
      version: 4,
      plans: [
        [['杠铃卧推', '胸', 4, 8]],
        [['插销高位下拉', '背', 4, 10]],
        [['杠铃深蹲', '腿', 4, 8]],
        [],
      ],
      order: [0, 1, 2, 3],
      pos: 0,
      override: null,
      days: {
        '2026-12-20': {
          sessions: [
            {
              id: 'real-mobile-1',
              kind: 0,
              startedAt: 1797700000000,
              completedAt: 1797703600000,
              durationSeconds: 3600,
              sets: [
                { id: 'real-mobile-1-set', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, feel: 'just', loggedAt: 1797701000000 },
              ],
              notes: { barbell_bench_press: marker },
              samplePhotoId: '',
            },
          ],
          photos: [],
          kg: 72.3,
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
}

async function jsonFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-desktop-browser-qa-'));
const dataDir = path.join(tmpRoot, 'private');
const envFile = path.join(dataDir, 'server.env');
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
let server = null;
let desktopBrowser = null;
let mobileBrowser = null;

try {
  await fsp.mkdir(dataDir, { recursive: true });
  server = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      ENV_FILE: envFile,
      SNAPSHOT_SOURCE_FILE: path.join(dataDir, 'sync-state.json'),
      DESKTOP_SANDBOX_DIR: path.join(dataDir, 'desktop-sandbox'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => (serverLog += d.toString('utf8')));
  server.stderr.on('data', (d) => (serverLog += d.toString('utf8')));
  await waitFor(async () => {
    try {
      const r = await fetch(`${base}/api/health`);
      return r.ok;
    } catch { return false; }
  }, 'server health', 15000);

  const prodKey = readEnvKey(envFile);
  const prodStateFile = path.join(dataDir, 'sync-state.json');
  const prodFeedbackFile = path.join(dataDir, 'feedback.jsonl');
  const sandboxDir = path.join(dataDir, 'desktop-sandbox');
  const sandboxStateFile = path.join(sandboxDir, 'state.json');
  const sandboxFeedbackFile = path.join(sandboxDir, 'feedback.jsonl');

  // Seed synthetic "real" production state using the existing mobile write API.
  const real1 = makeDevState('REAL_MOBILE_MARKER_1');
  const put1 = await jsonFetch(`${base}/api/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Access-Key': prodKey },
    body: JSON.stringify({ state: real1, baseRevision: 0, mutationId: 'qa-real-1' }),
  });
  assert.equal(put1.status, 200);
  const prodHashAfterSeed = await sha256File(prodStateFile);

  // ---------------- Desktop old-bookmark / local HTML test flow ----------------
  const desktopProfile = path.join(tmpRoot, 'edge-desktop');
  desktopBrowser = await launchBrowser(desktopProfile);
  const d = desktopBrowser;
  await d.navigate(`${base}/api/health`);
  const oldJournal = JSON.stringify({
    schemaVersion: 2,
    mode: 'blank',
    guided: true,
    realStarted: true,
    blank: { version: 4, days: { '2026-12-19': { sessions: [{ id: 'OLD_DESKTOP_REAL_SHOULD_NOT_BE_READ', kind: 0, sets: [] }], photos: [] } } },
    demo: null,
    oldDesktopMarker: 'OLD_DESKTOP_MARKER_DO_NOT_TOUCH',
  });
  const oldMeta = JSON.stringify({ pendingPush: true, mutationId: 'mut_old_desktop', localUpdatedAt: '2026-12-19T00:00:00.000Z', lastSyncedRev: 0 });
  const oldFeedbackQueue = JSON.stringify([
    {
      id: 'old-desktop-pending-fb',
      payload: {
        source: 'fitness-log-app', category: '未分类', content: 'OLD_DESKTOP_PENDING_FEEDBACK_DO_NOT_SEND',
        pageContext: '旧桌面', viewport: '1280x900', dataMode: '示例空间', createdAt: '2026-12-19T00:00:00.000Z',
      },
      status: 'pending', method: null, syncedAt: null,
    },
  ]);
  await d.evalJS(`(() => {
    localStorage.setItem('training.journal.v1', ${JSON.stringify(oldJournal)});
    localStorage.setItem('training.selfhost.key.v1', ${JSON.stringify(prodKey)});
    localStorage.setItem('training.selfhost.meta.v1', ${JSON.stringify(oldMeta)});
    localStorage.setItem('training.feedback.queue.v1', ${JSON.stringify(oldFeedbackQueue)});
    localStorage.setItem('training.feedback.webhook.v1', 'http://127.0.0.1:9/old-desktop-webhook-must-not-be-called');
    return true;
  })()`);
  const oldSnapshotBefore = await d.evalJS(`JSON.stringify({
    journal: localStorage.getItem('training.journal.v1'),
    key: localStorage.getItem('training.selfhost.key.v1'),
    meta: localStorage.getItem('training.selfhost.meta.v1'),
    queue: localStorage.getItem('training.feedback.queue.v1'),
    webhook: localStorage.getItem('training.feedback.webhook.v1')
  })`);

  const prodWritesBefore = [];
  const prodWrites = () => d.network.filter((r) => r.method === 'POST' && /^\/api\/(state|feedback)$/.test(r.pathname)).concat(prodWritesBefore);

  // Old desktop bookmark /preview/index.html must route to desktop test space with no old state writes.
  await d.navigate(`${base}/preview/index.html`, `document.readyState==='complete' && typeof isDesktopSandbox==='function' && isDesktopSandbox()===true && !!document.querySelector('#desktopTestBar') && !document.querySelector('#desktopTestBar').hidden`, 'desktop old bookmark redirect');
  const afterRedirect = await d.evalJS(`JSON.stringify({
    url: location.href,
    desktop: isDesktopSandbox(),
    banner: document.querySelector('#desktopTestBar').innerText,
    bodyClass: document.body.classList.contains('desktopTestMode'),
    oldJournal: localStorage.getItem('training.journal.v1'),
    oldKey: localStorage.getItem('training.selfhost.key.v1'),
    oldMeta: localStorage.getItem('training.selfhost.meta.v1'),
    oldQueue: localStorage.getItem('training.feedback.queue.v1'),
    oldWebhook: localStorage.getItem('training.feedback.webhook.v1'),
  })`);
  const ar = JSON.parse(afterRedirect);
  assert.ok(ar.url.includes('/preview/index.html?desktop=1'), 'should land on desktop entry: ' + ar.url);
  assert.equal(ar.desktop, true);
  assert.equal(ar.bodyClass, true);
  assert.ok(ar.banner.includes('桌面测试空间') && ar.banner.includes('不写真实记录'));
  assert.equal(JSON.stringify({ journal: ar.oldJournal, key: ar.oldKey, meta: ar.oldMeta, queue: ar.oldQueue, webhook: ar.oldWebhook }), oldSnapshotBefore, 'old desktop localStorage must remain untouched');
  assert.equal(prodWrites().length, 0, 'old desktop bookmark must not POST production state/feedback');

  // Pair with the existing access password via UI; only sandbox token is stored.
  await d.evalJS(`(() => {
    const input = document.querySelector('#unlockSyncKeyInput');
    input.value = ${JSON.stringify(prodKey)};
    document.querySelector('#unlockSyncForm').requestSubmit();
    return true;
  })()`);
  await waitFor(async () => {
    try {
      return await d.evalJS(`!!localStorage.getItem('training.desktopSandbox.v1.token') && document.querySelector('#desktopTestBar').innerText.includes('真实快照') && typeof db==='object' && JSON.stringify(db.blank).includes('REAL_MOBILE_MARKER_1')`);
    } catch { return false; }
  }, 'desktop pair and snapshot seed', 15000);
  const paired = JSON.parse(await d.evalJS(`JSON.stringify({
    desktopTokenSaved: !!localStorage.getItem('training.desktopSandbox.v1.token'),
    prodKeyReplaced: localStorage.getItem('training.selfhost.key.v1') === ${JSON.stringify(prodKey)},
    desktopKeyHasProdKey: localStorage.getItem('training.desktopSandbox.v1.token') === ${JSON.stringify(prodKey)},
    oldJournal: localStorage.getItem('training.journal.v1'),
    oldQueue: localStorage.getItem('training.feedback.queue.v1'),
    desktopJournalHasReal: localStorage.getItem('training.desktopSandbox.v1.journal') ? localStorage.getItem('training.desktopSandbox.v1.journal').includes('REAL_MOBILE_MARKER_1') : false,
    oldMarkerInDb: JSON.stringify(typeof db==='object'?db.blank:{}).includes('OLD_DESKTOP_REAL_SHOULD_NOT_BE_READ'),
    banner: document.querySelector('#desktopTestBar').innerText,
  })`));
  assert.equal(paired.desktopTokenSaved, true);
  assert.equal(paired.prodKeyReplaced, true);
  assert.equal(paired.desktopKeyHasProdKey, false, 'desktop must not store production key as sandbox token');
  assert.equal(paired.oldJournal, oldJournal);
  assert.equal(paired.oldQueue, oldFeedbackQueue);
  assert.equal(paired.desktopJournalHasReal, true);
  assert.equal(paired.oldMarkerInDb, false);
  assert.equal(prodWrites().length, 0);
  const desktopToken = await d.evalJS(`localStorage.getItem('training.desktopSandbox.v1.token')`);
  assert.ok(desktopToken && desktopToken !== prodKey);

  // Desktop operations: settings, import, photo, delete/clear, start+log unfinished draft.
  const backupPayload = {
    schema: 'fitness-journal-backup', schemaVersion: 2, version: 2, exportedAt: '2026-12-20T00:00:00.000Z', space: 'sample-pack',
    data: {
      schemaVersion: 2, version: 4,
      order: [0, 1, 2, 3], pos: 0,
      days: {
        '2026-12-20': {
          sessions: [{ id: 'desktop-imported-session', kind: 0, startedAt: 1797800000000, completedAt: 1797801000000, durationSeconds: 1000, sets: [], notes: { barbell_bench_press: 'DESKTOP_IMPORTED_TEST_ONLY' }, samplePhotoId: '' }],
          photos: [], kg: 70.1,
        },
      },
      custom: [], displayNames: {}, preferences: {}, settings: {},
    },
  };
  const ops = await d.evalJS(`(() => {
    openImportPreview(${JSON.stringify(backupPayload)});
    applyPendingImport('overwrite');
    handle('setDefaultWeightUnit','lb');
    const day = S().days['2026-12-20'];
    day.photos.push('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');
    S().custom = [{ id: 'custom-desktop-test', name: '桌面测试动作', muscle: '胸', gear: '绳索', mode: 'raw' }];
    S().custom = S().custom.filter(x => x.id !== 'custom-desktop-test');
    save();
    // unfinished test workout draft
    handle('start');
    handle('log');
    save();
    render();
    return JSON.stringify({
      unit: defaultWeightUnit(),
      hasImported: JSON.stringify(S().days).includes('DESKTOP_IMPORTED_TEST_ONLY'),
      photos: (S().days['2026-12-20'].photos || []).length,
      hasDraft: !!S().draft,
      draftSets: S().draft ? recorded(S().draft).length : 0,
      page,
    });
  })()`);
  const op = JSON.parse(ops);
  assert.equal(op.unit, 'lb');
  assert.equal(op.hasImported, true);
  assert.ok(op.photos >= 1);
  assert.equal(op.hasDraft, true);
  assert.ok(op.draftSets >= 1);

  // Desktop test feedback via actual UI + submit.
  await d.evalJS(`(() => {
    document.querySelector('#feedbackFab').click();
    const ta = document.querySelector('#fbContent');
    ta.value = 'DESKTOP_TEST_FEEDBACK_E2E';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-fb="save"]').click();
    return true;
  })()`);
  await waitFor(() => d.evalJS(`document.querySelector('#feedbackDlg').open && fbRecords.length>=1 && !!document.querySelector('[data-fb="submitAll"]')`), 'desktop test feedback saved');
  await d.evalJS(`document.querySelector('[data-fb="submitAll"]').click(); true`);
  await waitFor(async () => {
    try {
      const files = fs.existsSync(sandboxFeedbackFile) ? fs.readFileSync(sandboxFeedbackFile, 'utf8') : '';
      return files.includes('DESKTOP_TEST_FEEDBACK_E2E');
    } catch { return false; }
  }, 'desktop sandbox feedback uploaded');
  await sleep(900); // allow debounced sandbox state save

  // Verify server isolation after browser operations.
  assert.equal(await sha256File(prodStateFile), prodHashAfterSeed, 'production state file must stay byte-identical during desktop testing');
  const prodAfterOps = await jsonFetch(`${base}/api/state`, { headers: { 'X-Access-Key': prodKey } });
  assert.equal(prodAfterOps.data.revision, 1);
  assert.ok(JSON.stringify(prodAfterOps.data.state).includes('REAL_MOBILE_MARKER_1'));
  assert.ok(!JSON.stringify(prodAfterOps.data.state).includes('DESKTOP_IMPORTED_TEST_ONLY'));
  assert.ok(!JSON.stringify(prodAfterOps.data.state).includes('DESKTOP_TEST_FEEDBACK_E2E'));
  assert.equal(fs.existsSync(prodFeedbackFile), false, 'desktop test feedback must not create production feedback file');
  const sandboxStateServer = await jsonFetch(`${base}/api/desktop/state`, { headers: { 'X-Desktop-Token': desktopToken } });
  assert.equal(sandboxStateServer.data.exists, true);
  assert.ok(JSON.stringify(sandboxStateServer.data.state).includes('DESKTOP_IMPORTED_TEST_ONLY'));
  assert.ok(JSON.stringify(sandboxStateServer.data.state).includes('DESKTOP_TEST_FEEDBACK_E2E') === false);
  assert.ok(fs.readFileSync(sandboxFeedbackFile, 'utf8').includes('DESKTOP_TEST_FEEDBACK_E2E'));
  assert.equal(prodWrites().length, 0, 'desktop test operations must not POST production APIs');
  const oldAfterOps = await d.evalJS(`JSON.stringify({
    journal: localStorage.getItem('training.journal.v1'),
    key: localStorage.getItem('training.selfhost.key.v1'),
    meta: localStorage.getItem('training.selfhost.meta.v1'),
    queue: localStorage.getItem('training.feedback.queue.v1'),
    webhook: localStorage.getItem('training.feedback.webhook.v1')
  })`);
  assert.equal(oldAfterOps, oldSnapshotBefore, 'old desktop persisted data must not be modified');

  // Reload desktop with unfinished test draft: no startup snapshot overwrite/refresh.
  const snapshotGetCountBefore = d.network.filter((r) => r.pathname === '/api/desktop/snapshot').length;
  await d.evalJS(`window.__beforeReloadMarker = 'RELOAD_GUARD_' + Date.now(); S().days['2026-12-20'].sessions[0].notes.desktopReloadGuard = window.__beforeReloadMarker; save(); true`);
  const reloadMarker = await d.evalJS(`window.__beforeReloadMarker`);
  await d.navigate(`${base}/preview/index.html?desktop=1`, `document.readyState==='complete' && typeof isDesktopSandbox==='function' && isDesktopSandbox()===true && typeof db==='object' && !!S().draft`, 'desktop reload with draft');

  // Let the post-boot desktop token validation complete, then assert no snapshot refresh was triggered.
  await waitFor(async () => {
    try { return await d.evalJS(`document.querySelector('#desktopTestBar') && document.querySelector('#desktopTestBar').innerText.includes('真实快照')`); } catch { return false; }
  }, 'desktop reload banner', 15000);
  await sleep(500);
  const reloadState = JSON.parse(await d.evalJS(`JSON.stringify({
    hasDraft: !!S().draft,
    draftSets: S().draft ? recorded(S().draft).length : 0,
    marker: S().days['2026-12-20'].sessions[0].notes.desktopReloadGuard,
    hasImported: JSON.stringify(S().days).includes('DESKTOP_IMPORTED_TEST_ONLY'),
    oldJournal: localStorage.getItem('training.journal.v1'),
    oldQueue: localStorage.getItem('training.feedback.queue.v1'),
  })`));
  assert.equal(reloadState.hasDraft, true, 'unfinished desktop test draft must survive reload');
  assert.equal(reloadState.marker, reloadMarker);
  assert.equal(reloadState.hasImported, true, 'desktop test space must not be overwritten by startup snapshot');
  assert.equal(reloadState.oldJournal, oldJournal);
  assert.equal(reloadState.oldQueue, oldFeedbackQueue);
  const snapshotGetCountAfter = d.network.filter((r) => r.pathname === '/api/desktop/snapshot').length;
  assert.equal(snapshotGetCountAfter, snapshotGetCountBefore, 'startup must not fetch/refresh snapshot over existing test space');

  // Mobile writes a newer real record; desktop snapshot refresh shows it and asks before replacing unfinished test.
  const real2 = makeDevState('REAL_MOBILE_MARKER_1');
  real2.blank.days['2026-12-20'].sessions.push({
    id: 'real-mobile-2',
    kind: 1,
    startedAt: 1797900000000,
    completedAt: 1797902000000,
    durationSeconds: 2000,
    sets: [],
    notes: { selector_lat_pulldown: 'REAL_MOBILE_MARKER_2' },
  });
  const put2 = await jsonFetch(`${base}/api/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Access-Key': prodKey },
    body: JSON.stringify({ state: real2, baseRevision: 1, mutationId: 'qa-real-2' }),
  });
  assert.equal(put2.status, 200);
  const prodHashAfter2 = await sha256File(prodStateFile);

  await d.evalJS(`document.querySelector('#desktopTestBar [data-a="desktopRefreshSnapshot"]').click(); true`);
  await waitFor(() => d.evalJS(`document.querySelector('#dlg') && document.querySelector('#dlg').open && document.querySelector('#dlg').innerText.includes('最新快照') && !!document.querySelector('[data-a="desktopApplySnapshot"]')`), 'desktop snapshot refresh confirm modal');
  const modalText = await d.evalJS(`document.querySelector('#dlg').innerText`);
  assert.ok(modalText.includes('未完成'), 'draft warning should be shown');
  await d.evalJS(`document.querySelector('[data-a="desktopKeepSnapshotOnly"]').click(); true`);
  await waitFor(() => d.evalJS(`!document.querySelector('#dlg').open || !document.querySelector('#dlg').innerText.includes('最新快照')`), 'snapshot keep closes modal');
  const keptState = JSON.parse(await d.evalJS(`JSON.stringify({ hasDraft: !!S().draft, has2: JSON.stringify(S().days).includes('REAL_MOBILE_MARKER_2'), marker: S().days['2026-12-20'].sessions[0].notes.desktopReloadGuard })`));
  assert.equal(keptState.hasDraft, true);
  assert.equal(keptState.has2, false, 'keep-current must not replace test space');
  assert.equal(keptState.marker, reloadMarker);

  await d.evalJS(`document.querySelector('#desktopTestBar [data-a="desktopRefreshSnapshot"]').click(); true`);
  await waitFor(() => d.evalJS(`document.querySelector('#dlg') && document.querySelector('#dlg').open && !!document.querySelector('[data-a="desktopApplySnapshot"]')`), 'second snapshot confirm modal');
  await d.evalJS(`document.querySelector('[data-a="desktopApplySnapshot"]').click(); true`);
  await waitFor(() => d.evalJS(`JSON.stringify(S().days).includes('REAL_MOBILE_MARKER_2') && !S().draft`), 'desktop applies latest mobile snapshot');
  await sleep(900);
  const applied = JSON.parse(await d.evalJS(`JSON.stringify({
    has2: JSON.stringify(S().days).includes('REAL_MOBILE_MARKER_2'),
    hasImported: JSON.stringify(S().days).includes('DESKTOP_IMPORTED_TEST_ONLY'),
    oldJournal: localStorage.getItem('training.journal.v1'),
    oldQueue: localStorage.getItem('training.feedback.queue.v1'),
  })`));
  assert.equal(applied.has2, true);
  assert.equal(applied.hasImported, false);
  assert.equal(applied.oldJournal, oldJournal);
  assert.equal(applied.oldQueue, oldFeedbackQueue);
  assert.equal(await sha256File(prodStateFile), prodHashAfter2, 'desktop snapshot apply must not write production state');
  assert.equal(prodWrites().length, 0);
  await desktopBrowser.close();
  desktopBrowser = null;

  // ---------------- Mobile existing entry / pending / offline retry ----------------
  const mobileProfile = path.join(tmpRoot, 'edge-mobile');
  mobileBrowser = await launchBrowser(mobileProfile, { mobile: true });
  const m = mobileBrowser;
  await m.navigate(`${base}/api/health`);
  const existingPendingFb = JSON.stringify([
    {
      id: 'mobile-existing-pending-fb',
      payload: {
        source: 'fitness-log-app', category: '未分类', content: '手机既有待提交反馈',
        pageContext: '开练 · 推日', viewport: '390x844', dataMode: '我的记录', createdAt: '2026-12-20T01:00:00.000Z',
      },
      status: 'pending', method: null, syncedAt: null,
    },
  ]);
  await m.evalJS(`(() => {
    localStorage.setItem('training.selfhost.key.v1', ${JSON.stringify(prodKey)});
    localStorage.setItem('training.feedback.queue.v1', ${JSON.stringify(existingPendingFb)});
    return true;
  })()`);
  await m.navigate(`${base}/preview/index.html`, `document.readyState==='complete' && typeof isDesktopSandbox==='function' && isDesktopSandbox()===false && typeof db==='object' && !!S().days['2026-12-20']`, 'mobile existing install URL boot');
  const mobileBoot = JSON.parse(await m.evalJS(`JSON.stringify({
    url: location.href,
    desktop: isDesktopSandbox(),
    bannerHidden: document.querySelector('#desktopTestBar').hidden,
    hasReal2: JSON.stringify(db.blank).includes('REAL_MOBILE_MARKER_2'),
    pendingCount: fbPendingCount(),
    syncLabel: (document.querySelector('#space')||{}).textContent||'',
  })`));
  assert.equal(mobileBoot.desktop, false, 'mobile must stay in normal PWA mode');
  assert.equal(mobileBoot.bannerHidden, true);
  assert.ok(mobileBoot.url.includes('/preview/index.html'));
  await waitFor(() => m.evalJS(`JSON.stringify(db.blank).includes('REAL_MOBILE_MARKER_2')`), 'mobile pulls latest real state', 15000);
  assert.ok(mobileBoot.pendingCount >= 1, 'existing mobile pending feedback must remain');

  // Mobile logs a set through actual UI buttons and syncs to production.
  await m.evalJS(`(() => { document.querySelector('.homeStartBtn').click(); return true; })()`);
  await waitFor(() => m.evalJS(`page==='train' && !!S().draft && !!document.querySelector('.trainPrimaryBtn[data-a="log"]')`), 'mobile enters training');
  await m.evalJS(`document.querySelector('.trainPrimaryBtn[data-a="log"]').click(); true`);
  await waitFor(() => m.evalJS(`!!S().draft && recorded(S().draft).length>=1`), 'mobile logs a set');
  const mobileDraftSetCount = await m.evalJS(`recorded(S().draft).length`);
  assert.ok(mobileDraftSetCount >= 1);
  await waitFor(async () => {
    try {
      const r = await jsonFetch(`${base}/api/state`, { headers: { 'X-Access-Key': prodKey } });
      return r.data.revision >= 3 && JSON.stringify(r.data.state).includes('"draft"');
    } catch { return false; }
  }, 'mobile normal save syncs to production', 15000);

  // Mobile existing + new feedback workflow.
  await m.evalJS(`document.querySelector('#feedbackFab').click(); true`);
  await waitFor(() => m.evalJS(`document.querySelector('#feedbackDlg').open && !!document.querySelector('#fbContent')`), 'mobile feedback panel opens');
  await m.evalJS(`(() => {
    const ta = document.querySelector('#fbContent');
    ta.value = 'MOBILE_REAL_FEEDBACK_E2E';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-fb="save"]').click();
    return true;
  })()`);
  await waitFor(() => m.evalJS(`fbPendingCount()>=2`), 'mobile saves new feedback pending');
  // Submit existing + new while online.
  await m.evalJS(`document.querySelector('[data-fb="submitAll"]').click(); true`);
  await waitFor(async () => {
    try {
      const r = await jsonFetch(`${base}/api/feedback`, { headers: { 'X-Access-Key': prodKey } });
      const text = JSON.stringify(r.data.items || []);
      return r.data.total >= 2 && text.includes('手机既有待提交反馈') && text.includes('MOBILE_REAL_FEEDBACK_E2E');
    } catch { return false; }
  }, 'mobile feedback submitted to real feedback endpoint', 15000);
  await waitFor(() => m.evalJS(`fbPendingCount()===0`), 'mobile pending feedback queue cleared after submit');

  // Mobile offline: record a set + feedback; both queue, then retry when online.
  const revBeforeOffline = (await jsonFetch(`${base}/api/state`, { headers: { 'X-Access-Key': prodKey } })).data.revision;
  await m.evalJS(`(() => { const dlg=document.querySelector('#feedbackDlg'); if(dlg&&dlg.open)dlg.close(); return true; })()`);
  await m.setOffline(true);
  await sleep(300);
  await m.evalJS(`(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('offline')); return true; })()`);
  // Offline mobile operation while in training (skip rest / adjust weight) triggers a local pending save.
  await m.evalJS(`(() => {
    const skip=document.querySelector('[data-a="skip"]');
    if(skip){skip.click();return true}
    handle('adjust','w+');
    return true;
  })()`);
  await waitFor(async () => {
    try { return await m.evalJS(`!!(db.selfHostSync&&db.selfHostSync.pendingPush)`); } catch { return false; }
  }, 'offline mobile change stays pending push');
  // Open feedback via direct existing button (FAB click may still work offline).
  await m.evalJS(`(() => {
    const fab=document.querySelector('#feedbackFab');
    if(fab)fab.click();
    const ta=document.querySelector('#fbContent');
    if(ta){ta.value='MOBILE_OFFLINE_FEEDBACK_E2E';ta.dispatchEvent(new Event('input',{bubbles:true}));}
    const save=document.querySelector('[data-fb="save"]');
    if(save)save.click();
    const submit=document.querySelector('[data-fb="submitAll"]');
    if(submit)submit.click();
    return true;
  })()`);
  await sleep(700);
  const offlineCheck = JSON.parse(await m.evalJS(`JSON.stringify({
    pending: fbPendingCount(),
    hasOfflineFb: fbRecords.some(x=>x.payload&&x.payload.content==='MOBILE_OFFLINE_FEEDBACK_E2E'&&x.status==='pending'),
    draftSets: S().draft ? recorded(S().draft).length : 0,
    metaPending: !!(db.selfHostSync&&db.selfHostSync.pendingPush),
    online: navigator.onLine,
  })`));
  assert.ok(offlineCheck.pending >= 1 && offlineCheck.hasOfflineFb, 'offline feedback should stay queued');
  assert.equal(offlineCheck.metaPending, true, 'offline mobile set should remain pending push');

  // Restore online and retry (trigger events explicitly for headless CDP offline emulation).
  await m.setOffline(false);
  await sleep(300);
  await m.evalJS(`(() => { window.dispatchEvent(new Event('online')); return true; })()`);
  await waitFor(async () => {
    try {
      const r = await jsonFetch(`${base}/api/state`, { headers: { 'X-Access-Key': prodKey } });
      return r.data.revision > revBeforeOffline && !(JSON.stringify(r.data.state).includes('"pendingPush":true'));
    } catch { return false; }
  }, 'offline mobile state retries when online', 15000);
  await m.evalJS(`(() => { const submit=document.querySelector('[data-fb="submitAll"]'); if(submit)submit.click(); return true; })()`);
  await waitFor(async () => {
    try {
      const r = await jsonFetch(`${base}/api/feedback`, { headers: { 'X-Access-Key': prodKey } });
      return JSON.stringify(r.data.items || []).includes('MOBILE_OFFLINE_FEEDBACK_E2E');
    } catch { return false; }
  }, 'offline mobile feedback retries when online', 15000);
  const sandboxFbText = fs.existsSync(sandboxFeedbackFile) ? fs.readFileSync(sandboxFeedbackFile, 'utf8') : '';
  assert.ok(sandboxFbText.includes('DESKTOP_TEST_FEEDBACK_E2E'));
  assert.ok(!sandboxFbText.includes('MOBILE_REAL_FEEDBACK_E2E') && !sandboxFbText.includes('手机既有待提交反馈'));
  assert.ok(!serverLog.includes(prodKey) && !serverLog.includes(desktopToken), 'server logs must not include keys/tokens');
  console.log('ok - desktop old bookmark/local entry, isolated test ops/feedback, snapshot refresh, startup guard, mobile workflow/offline retry');
} finally {
  if (desktopBrowser) await desktopBrowser.close().catch(() => {});
  if (mobileBrowser) await mobileBrowser.close().catch(() => {});
  if (server) { try { server.kill(); } catch {} }
  await sleep(300);
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
    await sleep(80);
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
      if (msg.method) for (const fn of this.handlers.get(msg.method) || []) fn(msg.params);
    });
    ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('CDP closed'));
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

// Deterministic, isolated Wake Lock double. It models the standard
// navigator.wakeLock.request('screen') / WakeLockSentinel contract without
// touching the host OS or any real screen. It is injected before page scripts
// run, and visibility is controlled locally so background/foreground transitions
// can be replayed deterministically in headless Chromium.
const wakeLockDoubleScript = `
(() => {
  let initialMode = 'grant';
  try { initialMode = localStorage.getItem('__qaWakeMode') || 'grant'; } catch {}
  const log = window.__qaWakeLog = { requests: [], releases: [], sentinels: [] };
  const config = window.__qaWakeConfig = { mode: initialMode };
  const defineApi = (api) => Object.defineProperty(navigator, 'wakeLock', { configurable: true, get() { return api; } });
  const makeError = (name, message) => { const err = new Error(message || name); err.name = name; return err; };
  const makeSentinel = (type) => {
    const listeners = new Map();
    const sentinel = {
      type: type || 'screen',
      released: false,
      _id: log.sentinels.length + 1,
      addEventListener(kind, fn) {
        if (!listeners.has(kind)) listeners.set(kind, new Set());
        listeners.get(kind).add(fn);
      },
      removeEventListener(kind, fn) { if (listeners.has(kind)) listeners.get(kind).delete(fn); },
      _dispatch(kind) {
        const fns = [...(listeners.get(kind) || [])];
        if (kind === 'release' && typeof sentinel.onrelease === 'function') fns.push(sentinel.onrelease);
        for (const fn of fns) { try { fn(new Event(kind)); } catch {} }
      },
      release() {
        if (sentinel.released) return Promise.resolve();
        sentinel.released = true;
        log.releases.push({ id: sentinel._id, via: 'api', t: Date.now() });
        setTimeout(() => sentinel._dispatch('release'), 0);
        return Promise.resolve();
      }
    };
    log.sentinels.push(sentinel);
    return sentinel;
  };
  if (initialMode === 'unsupported') {
    defineApi(undefined);
  } else if (initialMode === 'no-request') {
    defineApi({});
  } else {
    defineApi({
      request(type) {
        log.requests.push({ type, mode: config.mode, t: Date.now() });
        if (config.mode === 'throw') throw makeError('NotAllowedError', 'wake lock blocked by policy');
        if (config.mode === 'reject') return Promise.reject(makeError('NotAllowedError', 'The requesting page is not visible or wake lock denied'));
        if (config.mode === 'invalid-state') return Promise.reject(makeError('InvalidStateError', 'The document is not fully active'));
        if (config.mode === 'invalid-sentinel') return Promise.resolve({});
        if (config.mode === 'pending') return new Promise(() => {});
        if (config.mode === 'delayed') return new Promise((resolve) => setTimeout(() => resolve(makeSentinel(type)), 60));
        return Promise.resolve(makeSentinel(type));
      }
    });
  }
  window.__qaWakeForceRelease = () => {
    const sentinel = [...log.sentinels].reverse().find((item) => !item.released);
    if (!sentinel) return false;
    sentinel.released = true;
    log.releases.push({ id: sentinel._id, via: 'platform', t: Date.now() });
    sentinel._dispatch('release');
    return true;
  };
  window.__qaVisibility = 'visible';
  window.__qaSetVisibility = (state, dispatch = true) => {
    window.__qaVisibility = state;
    if (dispatch) document.dispatchEvent(new Event('visibilitychange'));
  };
  try {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get() { return window.__qaVisibility || 'visible'; } });
    Object.defineProperty(document, 'hidden', { configurable: true, get() { return (window.__qaVisibility || 'visible') !== 'visible'; } });
  } catch {}
})();
`;

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-wake-lock-qa-'));
const siteRoot = path.join(tmpRoot, 'site');
let server = null;
let browserProc = null;
let cdp = null;
try {
  await fsp.mkdir(path.join(siteRoot, 'preview'), { recursive: true });
  for (const file of ['index.html', 'sw.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png']) {
    await fsp.copyFile(path.join(repoRoot, 'preview', file), path.join(siteRoot, 'preview', file));
  }
  const types = {
    '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png'
  };
  server = http.createServer((req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"ok":false}'); return; }
      let rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'preview/index.html';
      const probe = path.resolve(siteRoot, rel);
      const file = fs.existsSync(probe) && fs.statSync(probe).isDirectory() ? path.join(probe, 'index.html') : probe;
      if (!file.startsWith(siteRoot) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      res.writeHead(200, { 'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(file));
    } catch (err) { res.writeHead(500); res.end(String(err)); }
  });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${port}`;

  const debugPort = await freePort();
  const profileDir = path.join(tmpRoot, 'edge-profile');
  browserProc = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank',
  ], { stdio: 'ignore' });
  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    return r.ok;
  }, 'browser debug endpoint', 20000);
  const target = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    return (await r.json()).find((p) => p.type === 'page');
  }, 'page target', 10000);
  cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l',
  });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true, screenWidth: 390, screenHeight: 844 });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: wakeLockDoubleScript });
  const pageErrors = [];
  cdp.on('Runtime.exceptionThrown', (p) => {
    pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'page error');
  });
  const evalJS = async (expression) => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed') + '\n' + expression.slice(0, 240));
    }
    return res.result.value;
  };
  const setOffline = (offline) => cdp.send('Network.emulateNetworkConditions', {
    offline, latency: 0, downloadThroughput: offline ? 0 : -1, uploadThroughput: offline ? 0 : -1,
  });
  const bootExpr = `document.readyState==='complete' && typeof db==='object' && typeof S==='function' && typeof window.__fitnessWakeLockDebug==='function'`;
  const waitBoot = (label) => waitFor(async () => { try { return await evalJS(bootExpr); } catch { return false; } }, label, 15000);
  const wake = () => evalJS(`window.__fitnessWakeLockDebug()`);
  const wakeLog = () => evalJS(`(() => ({
    requests: window.__qaWakeLog.requests.map((r) => ({ type: r.type, mode: r.mode })),
    releases: window.__qaWakeLog.releases.map((r) => ({ id: r.id, via: r.via })),
    sentinels: window.__qaWakeLog.sentinels.map((s) => ({ id: s._id, type: s.type, released: s.released }))
  }))()`);
  const waitWake = (predicate, label, timeoutMs = 5000) => waitFor(async () => {
    try {
      const state = await wake();
      return predicate(state) ? state : false;
    } catch { return false; }
  }, label, timeoutMs);
  const setVisibility = async (state) => evalJS(`(() => { window.__qaSetVisibility(${JSON.stringify(state)}, true); return true; })()`);
  const reloadWithMode = async (mode, label) => {
    await evalJS(`(() => { localStorage.setItem('__qaWakeMode', ${JSON.stringify(mode)}); return true; })()`);
    await cdp.send('Page.reload');
    await waitBoot(label);
  };
  const startWorkout = async () => {
    await evalJS(`(() => {
      if (page === 'home' && !S().draft && current() === 3) { S().override = { date: today(), kind: 0 }; save(); render(); }
      return true;
    })()`);
    await waitFor(async () => { try { return await evalJS(`!!document.querySelector('.homeStartBtn')`); } catch { return false; } }, 'home start button');
    await evalJS(`document.querySelector('.homeStartBtn').click(); true`);
    try {
      await waitFor(async () => { try { return await evalJS(`page==='train' && !!S().draft && !!document.querySelector('.trainPrimaryBtn[data-a="log"]')`); } catch { return false; } }, 'training page');
    } catch (err) {
      const snapshot = await evalJS(`(() => ({ page, hasDraft: !!S().draft, k: S().draft?.k, hasLog: !!document.querySelector('.trainPrimaryBtn[data-a="log"]'), dlgOpen: document.querySelector('#dlg')?.open, appText: (document.querySelector('#app')?.innerText || '').slice(0, 160) }))()`);
      throw new Error(err.message + ' :: ' + JSON.stringify(snapshot));
    }
  };
  const logCurrentSet = async () => {
    const before = await evalJS(`recorded(S().draft).length`);
    await evalJS(`document.querySelector('.trainPrimaryBtn[data-a="log"]').click(); true`);
    await waitFor(async () => { try { return await evalJS(`recorded(S().draft).length===${before + 1}`); } catch { return false; } }, 'set logged');
  };

  await cdp.send('Page.navigate', { url: `${base}/preview/index.html` });
  await waitBoot('initial mobile PWA boot');
  await waitFor(async () => { try { return await evalJS(`!!document.querySelector('.homeStartBtn')`); } catch { return false; } }, 'home rendered');

  // 1) Idle, no active draft: never acquire or hold a wake lock.
  let state = await wake();
  assert.equal(state.active, false);
  assert.equal(state.status, 'inactive');
  assert.equal(state.requestCount, 0);
  assert.equal((await wakeLog()).requests.length, 0);
  await evalJS(`render(); render(); window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); true`);
  assert.equal((await wake()).requestCount, 0, 'pageshow without an active draft must not request');

  // 2) Start a real mobile draft: warmup begins, lock is requested once and held across warmup + rest + formal set.
  await startWorkout();
  state = await waitWake((s) => s.active && s.status === 'active', 'wake lock after starting workout');
  assert.equal(state.requestCount, 1);
  assert.ok(['save', 'render'].includes(state.lastAcquiredReason), 'starting a draft should request the screen wake lock in the start flow');
  let log = await wakeLog();
  assert.deepEqual(log.requests, [{ type: 'screen', mode: 'grant' }]);
  assert.equal(log.releases.length, 0);
  assert.equal(await evalJS(`!!S().draft && S().draft.ex.length > 0`), true);

  const startSnapshot = await evalJS(`(() => {
    const d = S().draft;
    const row = d.ex[currentIndex(d)];
    const rows = ensureSetRows(d, row);
    return { warmupPreset: rows.filter((r) => r.warmup).length, deadline: d.deadline, entries: recorded(d).length };
  })()`);
  assert.ok(startSnapshot.warmupPreset >= 1, 'first exercise should still preset a warmup row');

  // Log the warmup row (first pending row) and verify the rest timer starts while lock stays held.
  await logCurrentSet();
  await waitFor(async () => { try { return await evalJS(`recorded(S().draft).some((s) => s.warmup === true)`); } catch { return false; } }, 'warmup recorded');
  let contentState = await evalJS(`(() => {
    const d = S().draft;
    return { deadline: d.deadline, activeSet: d.activeSet, entries: recorded(d).length, warmup: recorded(d).filter((s) => s.warmup).length, formal: recorded(d).filter((s) => !s.warmup).length };
  })()`);
  assert.ok(contentState.deadline > Date.now(), 'warmup should start the rest timer');
  assert.ok(contentState.activeSet, 'warmup rest should have an active set');
  state = await wake();
  assert.equal(state.active, true, 'warmup rest must keep screen awake');
  assert.equal(state.requestCount, 1, 'logging warmup/rest must not re-request an already held lock');
  const clockBefore = await waitFor(async () => {
    try { return await evalJS(`(document.querySelector('#clock')?.textContent || '')`); } catch { return false; }
  }, 'rest clock rendered');
  await waitFor(async () => {
    try { return (await evalJS(`(document.querySelector('#clock')?.textContent || '')`)) !== clockBefore; } catch { return false; }
  }, 'rest clock ticks', 2500);
  await evalJS(`(() => { const button = [...document.querySelectorAll('[data-a="skip"]')][0]; if (button) button.click(); return true; })()`);
  await waitFor(async () => { try { return await evalJS(`S().draft.deadline === 0`); } catch { return false; } }, 'rest skipped');
  await sleep(420);

  // Log a formal set and verify warmup/formal counts and lock continuity.
  await logCurrentSet();
  const formalState = await evalJS(`(() => {
    const d = S().draft, sets = recorded(d);
    return { deadline: d.deadline, activeSet: d.activeSet, total: sets.length, warmup: sets.filter((s) => s.warmup).length, formal: sets.filter((s) => !s.warmup).length, notesMarker: (d.exNotes ??= {}).qaMarker = 'KEEP_DRAFT' };
  })()`);
  assert.equal(formalState.total, 2);
  assert.equal(formalState.formal, 1);
  assert.ok(formalState.deadline > Date.now(), 'formal set should start rest timer');
  state = await wake();
  assert.equal(state.active, true, 'formal set and inter-set rest must keep screen awake');
  assert.equal(state.requestCount, 1, 'formal set/rest must reuse the held lock');

  // Preserve an existing pending feedback queue and draft while wake lock transitions happen.
  await evalJS(`(() => {
    localStorage.setItem('training.feedback.queue.v1', JSON.stringify([{ id: 'qa-existing-feedback', payload: { source: 'fitness-log-app', category: '未分类', content: 'QA_KEEP_PENDING_FEEDBACK', pageContext: '开练 · 推日', viewport: '390x844', dataMode: '我的记录', createdAt: '2026-12-21T00:00:00.000Z' }, status: 'pending', method: null, syncedAt: null }]));
    save();
    return true;
  })()`);
  const journalBeforeLifecycle = await evalJS(`localStorage.getItem('training.journal.v1')`);
  const feedbackBeforeLifecycle = await evalJS(`localStorage.getItem('training.feedback.queue.v1')`);
  const draftBeforeLifecycle = await evalJS(`(() => { const d = S().draft; return { startedAt: d.startedAt, deadline: d.deadline, activeSet: d.activeSet, sets: recorded(d).length, marker: d.exNotes.qaMarker }; })()`);

  // 3) Background / lock screen: release immediately, stay released while hidden, no retry storm.
  await setVisibility('hidden');
  state = await waitWake((s) => !s.active && s.status === 'hidden', 'lock released when hidden');
  assert.equal(state.releaseCount, 1);
  assert.equal(state.requestCount, 1);
  log = await wakeLog();
  assert.equal(log.releases.filter((r) => r.via === 'api').length, 1);
  assert.equal(log.sentinels[0].released, true);
  await evalJS(`(() => { render(); render(); window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); window.__qaSetVisibility('hidden', true); window.__qaSetVisibility('hidden', true); return true; })()`);
  await sleep(60);
  state = await wake();
  assert.equal(state.active, false);
  assert.equal(state.requestCount, 1, 'hidden page must not retry or request a lock');
  assert.equal(state.releaseCount, 1, 'repeated hidden events must not release repeatedly');
  let afterHidden = await evalJS(`(() => { const d = S().draft; return { startedAt: d.startedAt, deadline: d.deadline, activeSet: d.activeSet, sets: recorded(d).length, marker: d.exNotes.qaMarker }; })()`);
  assert.deepEqual(afterHidden, draftBeforeLifecycle, 'hiding must not change active draft or rest timer');
  assert.equal(await evalJS(`localStorage.getItem('training.feedback.queue.v1')`), feedbackBeforeLifecycle, 'pending feedback must stay unchanged');
  assert.equal(await evalJS(`localStorage.getItem('training.journal.v1')`), journalBeforeLifecycle, 'hidden lifecycle must not rewrite the draft/store');

  // 4) Return to foreground / pageshow: reacquire exactly once, preserve draft and rest timer.
  await setVisibility('visible');
  state = await waitWake((s) => s.active && s.status === 'active' && s.requestCount === 2, 'lock reacquired when visible');
  assert.equal(state.releaseCount, 1);
  assert.deepEqual(await wakeLog().then((l) => l.requests.map((r) => r.type)), ['screen', 'screen']);
  let afterVisible = await evalJS(`(() => { const d = S().draft; return { startedAt: d.startedAt, deadline: d.deadline, activeSet: d.activeSet, sets: recorded(d).length, marker: d.exNotes.qaMarker }; })()`);
  assert.deepEqual(afterVisible, draftBeforeLifecycle, 'returning to foreground must not alter draft or rest deadline');

  await evalJS(`window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })); true`);
  state = await waitWake((s) => !s.active && s.status === 'hidden', 'lock released on pagehide');
  assert.equal(state.releaseCount, 2);
  await evalJS(`window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })); true`);
  assert.equal((await wake()).releaseCount, 2, 'repeated pagehide is idempotent');
  await evalJS(`window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); true`);
  state = await waitWake((s) => s.active && s.status === 'active' && s.requestCount === 3, 'lock reacquired on pageshow');
  // Duplicate re-entry events and renders must not duplicate requests.
  await evalJS(`(() => {
    render(); render();
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('resume'));
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    return true;
  })()`);
  await sleep(60);
  state = await wake();
  assert.equal(state.requestCount, 3, 'active lock must be reused across duplicate lifecycle events');
  assert.equal(state.active, true);
  assert.equal(await evalJS(`localStorage.getItem('training.feedback.queue.v1')`), feedbackBeforeLifecycle, 'pageshow must not touch feedback queue');
  const recordedSetsBeforePlatformRelease = formalState.total;

  // Platform/system releases the sentinel unexpectedly while still visible: do not auto-loop; next user gesture reacquires.
  assert.equal(await evalJS(`window.__qaWakeForceRelease()`), true);
  await waitFor(async () => { try { return (await wake()).active === false; } catch { return false; } }, 'platform release observed');
  state = await wake();
  assert.equal(state.status, 'released');
  assert.equal(state.requestCount, 3, 'platform release must not trigger an immediate request loop');
  assert.equal(state.releaseCount, 3);
  await sleep(80);
  assert.equal((await wake()).requestCount, 3);
  await evalJS(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); true`);
  state = await waitWake((s) => s.active && s.status === 'active' && s.requestCount === 4, 'lock reacquired on user gesture');
  assert.equal(state.releaseCount, 3);
  assert.equal((await wakeLog()).sentinels.filter((s) => !s.released).length, 1, 'only one live sentinel at a time');

  // 5) Offline: wake lock release/reacquire is independent of network; draft and rest deadline stay intact.
  await setOffline(true);
  const beforeOfflineDeadline = await evalJS(`S().draft.deadline`);
  const requestsBeforeOffline = (await wake()).requestCount;
  await setVisibility('hidden');
  await waitWake((s) => !s.active && s.status === 'hidden', 'offline hidden release');
  await setVisibility('visible');
  state = await waitWake((s) => s.active && s.status === 'active' && s.requestCount === requestsBeforeOffline + 1, 'offline visible reacquire');
  assert.equal(await evalJS(`S().draft.deadline`), beforeOfflineDeadline, 'offline hide/show must not affect rest timer');
  assert.equal(await evalJS(`recorded(S().draft).length`), recordedSetsBeforePlatformRelease, 'offline hide/show must not affect draft sets');
  assert.equal(await evalJS(`!!(db.selfHostSync && db.selfHostSync.pendingPush)`), false, 'offline wake lock transitions must not mark local state dirty');
  await setOffline(false);
  await sleep(100);

  // 6) Finish workout: release lock, keep saved session and notes, stay released on summary/home.
  const requestCountBeforeFinish = (await wake()).requestCount;
  await evalJS(`(() => { const b = document.querySelector('[data-a="finish"]'); if (b) { b.click(); return true; } handle('finish'); return true; })()`);
  await waitFor(async () => { try { return await evalJS(`document.querySelector('#dlg').open && !!document.querySelector('[data-a="done"]')`); } catch { return false; } }, 'finish confirmation');
  await evalJS(`document.querySelector('[data-a="done"]').click(); true`);
  await waitFor(async () => { try { return await evalJS(`page==='summary' && !S().draft`); } catch { return false; } }, 'workout finished to summary');
  state = await wake();
  assert.equal(state.active, false);
  assert.equal(state.status, 'inactive');
  assert.equal(state.requestCount, requestCountBeforeFinish, 'finishing must not request another lock');
  const finishState = await evalJS(`(() => {
    const d = today(), sessions = S().days[d]?.sessions || [];
    const latest = sessions[sessions.length - 1];
    return { sessions: sessions.length, sets: latest?.sets?.length || 0, warmup: (latest?.sets || []).filter((s) => s.warmup).length, formal: (latest?.sets || []).filter((s) => !s.warmup).length, marker: latest?.notes?.qaMarker || null };
  })()`);
  assert.ok(finishState.sessions >= 1);
  assert.equal(finishState.sets, 2);
  assert.equal(finishState.warmup, 1);
  assert.equal(finishState.formal, 1);
  assert.equal(finishState.marker, 'KEEP_DRAFT', 'draft notes must be saved with the session');
  assert.equal(await evalJS(`localStorage.getItem('training.feedback.queue.v1')`), feedbackBeforeLifecycle, 'finishing must not disturb pending feedback');
  await evalJS(`(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); render(); return true; })()`);
  assert.equal((await wake()).requestCount, requestCountBeforeFinish, 'summary/home without a draft must not reacquire');

  // 7) Discard/empty cancel: new empty draft acquires, discard releases and does not reacquire.
  await evalJS(`handle('nav','home'); true`);
  await waitFor(async () => { try { return await evalJS(`page==='home' && !!document.querySelector('.homeStartBtn')`); } catch { return false; } }, 'home after summary');
  const requestsBeforeEmpty = (await wake()).requestCount;
  await startWorkout();
  state = await waitWake((s) => s.active && s.requestCount === requestsBeforeEmpty + 1, 'empty draft acquires lock');
  await evalJS(`(() => { const b = document.querySelector('[data-a="finish"]'); if (b) { b.click(); return true; } handle('finish'); return true; })()`);
  await waitFor(async () => { try { return await evalJS(`document.querySelector('#dlg').open && !!document.querySelector('[data-a="discard"]')`); } catch { return false; } }, 'empty draft discard dialog');
  const releasesBeforeDiscard = (await wake()).releaseCount;
  await evalJS(`document.querySelector('[data-a="discard"]').click(); true`);
  await waitFor(async () => { try { return await evalJS(`page==='home' && !S().draft && !document.querySelector('#dlg').open`); } catch { return false; } }, 'empty draft discarded');
  state = await wake();
  assert.equal(state.active, false);
  assert.equal(state.status, 'inactive');
  assert.equal(state.releaseCount, releasesBeforeDiscard + 1);
  assert.equal(state.requestCount, requestsBeforeEmpty + 1);
  await evalJS(`(() => { render(); window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); return true; })()`);
  assert.equal((await wake()).requestCount, requestsBeforeEmpty + 1, 'discard must not reacquire');

  // 8) Reload with an existing active draft: restore draft + rest state, acquire without changing it.
  await startWorkout();
  await waitWake((s) => s.active, 'pre-reload active draft lock');
  await logCurrentSet();
  await sleep(420);
  await evalJS(`(() => {
    const d = S().draft;
    d.deadline = Date.now() + 600000;
    d.exNotes.qaReloadMarker = 'RESTORE_ACTIVE_DRAFT';
    save();
    localStorage.setItem('__qaWakeMode', 'grant');
    return true;
  })()`);
  const reloadDraft = await evalJS(`(() => { const d = S().draft; return { startedAt: d.startedAt, deadline: d.deadline, activeSet: d.activeSet, entries: recorded(d).length, marker: d.exNotes.qaReloadMarker }; })()`);
  await cdp.send('Page.reload');
  await waitBoot('reload with active draft');
  state = await waitWake((s) => s.active && s.status === 'active' && s.requestCount === 1, 'lock acquired for restored active draft');
  const afterReloadDraft = await evalJS(`(() => { const d = S().draft; return { page, startedAt: d?.startedAt, deadline: d?.deadline, activeSet: d?.activeSet, entries: d ? recorded(d).length : 0, marker: d?.exNotes?.qaReloadMarker }; })()`);
  assert.equal(afterReloadDraft.page, 'train');
  assert.equal(afterReloadDraft.startedAt, reloadDraft.startedAt);
  assert.equal(afterReloadDraft.deadline, reloadDraft.deadline, 'reload must preserve rest deadline');
  assert.equal(afterReloadDraft.activeSet, reloadDraft.activeSet);
  assert.equal(afterReloadDraft.entries, reloadDraft.entries);
  assert.equal(afterReloadDraft.marker, 'RESTORE_ACTIVE_DRAFT');
  assert.equal((await wakeLog()).requests.length, 1);
  assert.equal(await evalJS(`localStorage.getItem('training.feedback.queue.v1')`), feedbackBeforeLifecycle, 'reload must preserve existing pending feedback queue');

  // 9) Unsupported API: graceful no-op across training, rest, visibility and finish; no errors.
  await reloadWithMode('unsupported', 'unsupported browser boot');
  state = await wake();
  assert.equal(state.supported, false);
  assert.equal(state.supportReason, 'unsupported-api');
  assert.equal(state.status, 'unsupported');
  assert.equal(state.active, false);
  assert.equal(state.requestCount, 0);
  assert.equal(await evalJS(`typeof navigator.wakeLock`), 'undefined');
  assert.equal(await evalJS(`!S().draft ? false : recorded(S().draft).length >= 1`), true, 'active draft restored even without Wake Lock API');
  const unsupportedBefore = await evalJS(`(() => { const d = S().draft; return { deadline: d.deadline, entries: recorded(d).length }; })()`);
  await evalJS(`(() => {
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    window.__qaSetVisibility('hidden', true);
    window.__qaSetVisibility('visible', true);
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    render(); render();
    return true;
  })()`);
  await sleep(80);
  state = await wake();
  assert.equal(state.status, 'unsupported');
  assert.equal(state.requestCount, 0);
  assert.equal(state.releaseCount, 0);
  const unsupportedAfter = await evalJS(`(() => { const d = S().draft; return { deadline: d.deadline, entries: recorded(d).length }; })()`);
  assert.deepEqual(unsupportedAfter, unsupportedBefore, 'unsupported fallback must not disturb draft or rest timer');
  await evalJS(`(() => { const button = [...document.querySelectorAll('[data-a="skip"]')][0]; if (button) button.click(); return true; })()`);
  await waitFor(async () => { try { return await evalJS(`S().draft.deadline === 0`); } catch { return false; } }, 'unsupported rest skipped');
  await sleep(420);
  await logCurrentSet();
  await waitFor(async () => { try { return await evalJS(`recorded(S().draft).length === ${unsupportedBefore.entries + 1}`); } catch { return false; } }, 'logging works without wake lock');
  assert.equal((await wake()).requestCount, 0);
  await evalJS(`(() => { const b = document.querySelector('[data-a="finish"]'); if (b) { b.click(); return true; } handle('finish'); return true; })()`);
  await waitFor(async () => { try { return await evalJS(`document.querySelector('#dlg').open && !!document.querySelector('[data-a="done"]')`); } catch { return false; } }, 'unsupported finish confirmation');
  await evalJS(`document.querySelector('[data-a="done"]').click(); true`);
  await waitFor(async () => { try { return await evalJS(`page==='summary' && !S().draft`); } catch { return false; } }, 'unsupported finish saved');
  assert.equal(await evalJS(`Object.values(S().days || {}).reduce((n, day) => n + (day.sessions || []).length, 0) >= 1`), true);

  // 10) Browser denies / throws: degrade quietly, no retry storm, retry after cooldown when platform allows.
  await reloadWithMode('grant', 'grant boot before denial');
  await evalJS(`window.__qaWakeConfig.mode = 'reject'; true`);
  await startWorkout();
  state = await waitWake((s) => s.status === 'blocked', 'denied wake lock recorded');
  assert.equal(state.active, false);
  assert.equal(state.requestCount, 1);
  assert.equal(state.lastError, 'NotAllowedError');
  await evalJS(`(() => {
    render(); render(); render();
    window.__qaSetVisibility('hidden', true);
    window.__qaSetVisibility('visible', true);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    window.dispatchEvent(new Event('focus'));
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    handle('adjust', 'w+');
    return true;
  })()`);
  await sleep(100);
  assert.equal((await wake()).requestCount, 1, 'denied request must obey cooldown instead of retrying on every render/lifecycle event');
  assert.equal((await wakeLog()).requests.length, 1);
  await sleep(420);
  await logCurrentSet();
  assert.ok(await evalJS(`S().draft.deadline > Date.now()`), 'rest timer still works after denial');
  const deniedBeforeNewSession = (await wake()).requestCount;
  await evalJS(`(() => { const b = document.querySelector('[data-a="finish"]'); if (b) { b.click(); return true; } handle('finish'); return true; })()`);
  await waitFor(async () => { try { return await evalJS(`!!document.querySelector('[data-a="done"]')`); } catch { return false; } }, 'denied finish dialog');
  await evalJS(`document.querySelector('[data-a="done"]').click(); true`);
  await waitFor(async () => { try { return await evalJS(`page==='summary' && !S().draft`); } catch { return false; } }, 'denied session saved');
  await evalJS(`handle('nav','home'); true`);
  await waitFor(async () => { try { return await evalJS(`page==='home' && !!document.querySelector('.homeStartBtn')`); } catch { return false; } }, 'home after denied session');
  await startWorkout();
  state = await waitWake((s) => s.status === 'blocked' && s.requestCount === deniedBeforeNewSession + 1, 'new session gets one fresh attempt');
  assert.equal(state.active, false);
  // Advance past cooldown with permission now granted; next foreground/re-entry retry acquires.
  await evalJS(`(() => {
    window.__qaWakeConfig.mode = 'grant';
    const realNow = Date.now;
    const future = realNow() + 31000;
    Date.now = () => future;
    try { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); }
    finally { Date.now = realNow; }
    return true;
  })()`);
  state = await waitWake((s) => s.active && s.status === 'active', 'retry after cooldown when allowed');
  assert.equal(state.lastError, '', 'successful retry clears last error');
  assert.equal(state.requestCount, deniedBeforeNewSession + 2);
  // Finish/discard that session so next scenario starts clean.
  await evalJS(`(() => { const b = document.querySelector('[data-a="finish"]'); if (b) { b.click(); return true; } handle('finish'); return true; })()`);
  await waitFor(async () => { try { return await evalJS(`document.querySelector('#dlg').open && (!!document.querySelector('[data-a="done"]') || !!document.querySelector('[data-a="discard"]'))`); } catch { return false; } }, 'cleanup dialog');
  await evalJS(`(() => { const b=document.querySelector('[data-a="discard"]')||document.querySelector('[data-a="done"]'); if(b)b.click(); return true; })()`);
  await waitFor(async () => { try { return await evalJS(`!S().draft`); } catch { return false; } }, 'cleanup draft closed');
  await evalJS(`handle('nav','home'); true`).catch(() => {});

  // Synchronous request throw is also handled without unhandled errors.
  await waitFor(async () => { try { return await evalJS(`!!document.querySelector('.homeStartBtn')`); } catch { return false; } }, 'home before throw test');
  const requestsBeforeThrow = (await wake()).requestCount;
  await evalJS(`window.__qaWakeConfig.mode = 'throw'; true`);
  await startWorkout();
  state = await waitWake((s) => s.status === 'blocked' && s.lastError === 'NotAllowedError', 'sync throw recorded');
  assert.equal(state.active, false);
  assert.equal(state.requestCount, requestsBeforeThrow + 1);
  await evalJS(`(() => { const b = document.querySelector('[data-a="finish"]'); if (b) { b.click(); return true; } handle('finish'); return true; })()`);
  await waitFor(async () => { try { return await evalJS(`!!document.querySelector('[data-a="discard"]')`); } catch { return false; } }, 'throw discard dialog');
  await evalJS(`document.querySelector('[data-a="discard"]').click(); true`);
  await waitFor(async () => { try { return await evalJS(`page==='home' && !S().draft`); } catch { return false; } }, 'throw draft discarded');

  // 11) Desktop sandbox is explicitly excluded even if an active draft exists there.
  await evalJS(`window.__qaWakeConfig.mode = 'grant'; true`);
  await cdp.send('Page.navigate', { url: `${base}/preview/index.html?desktop=1` });
  await waitBoot('desktop sandbox boot');
  await waitFor(async () => { try { return await evalJS(`isDesktopSandbox() === true && !!document.querySelector('.homeStartBtn')`); } catch { return false; } }, 'desktop sandbox home rendered');
  await evalJS(`document.querySelector('.homeStartBtn').click(); true`);
  await waitFor(async () => { try { return await evalJS(`isDesktopSandbox() === true && page==='train' && !!S().draft`); } catch { return false; } }, 'desktop sandbox draft started');
  state = await wake();
  assert.equal(state.eligible, false);
  assert.equal(state.active, false);
  assert.equal(state.status, 'inactive');
  assert.equal(state.requestCount, 0, 'desktop test sandbox must not hold a mobile wake lock');
  assert.equal((await wakeLog()).requests.length, 0);
  await evalJS(`window.__qaSetVisibility('hidden', true); window.__qaSetVisibility('visible', true); true`);
  await sleep(50);
  assert.equal((await wake()).requestCount, 0);

  assert.deepEqual(pageErrors, [], 'page should have no uncaught runtime errors');
  console.log('ok - wake lock acquire/hold across warmup and formal rest, release on hidden/pagehide, reacquire on visible/pageshow/gesture, finish/discard/empty/draft-reload, unsupported, denial cooldown, sync throw, desktop sandbox exclusion; draft/rest/feedback untouched');
} finally {
  if (cdp) cdp.close();
  if (browserProc) { try { browserProc.kill(); } catch {} }
  if (server) await new Promise((resolve) => server.close(resolve));
  await sleep(250);
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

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
async function waitFor(fn, label, timeoutMs = 20000) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { lastErr = err; }
    await sleep(120);
  }
  throw new Error('Timed out waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''));
}
class CDP {
  constructor(ws) {
    this.ws = ws; this.nextId = 1; this.pending = new Map(); this.handlers = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (msg.id) {
        const entry = this.pending.get(msg.id); if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method) for (const fn of this.handlers.get(msg.method) || []) fn(msg.params);
    });
    ws.addEventListener('close', () => {
      for (const e of this.pending.values()) e.reject(new Error('CDP closed'));
      this.pending.clear();
    });
  }
  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new CDP(ws)), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP ws error')), { once: true });
    });
  }
  on(method, fn) { if (!this.handlers.has(method)) this.handlers.set(method, []); this.handlers.get(method).push(fn); }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  close() { try { this.ws.close(); } catch {} }
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-sw-update-qa-'));
const siteRoot = path.join(tmpRoot, 'site');
let server = null;
let browserProc = null;
let cdp = null;
try {
  await fsp.mkdir(path.join(siteRoot, 'preview'), { recursive: true });
  for (const file of ['index.html', 'sw.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png']) {
    await fsp.copyFile(path.join(repoRoot, 'preview', file), path.join(siteRoot, 'preview', file));
  }
  await fsp.cp(path.join(repoRoot, 'preview', 'assets'), path.join(siteRoot, 'preview', 'assets'), { recursive: true });
  const indexFile = path.join(siteRoot, 'preview', 'index.html');
  const swFile = path.join(siteRoot, 'preview', 'sw.js');
  const stamp = (build) => {
    const html = fs.readFileSync(indexFile, 'utf8');
    fs.writeFileSync(indexFile, html.includes('name="qa-build"')
      ? html.replace(/<meta name="qa-build" content="[^"]*">/, `<meta name="qa-build" content="${build}">`)
      : html.replace('</head>', `<meta name="qa-build" content="${build}">\n</head>`), 'utf8');
  };
  const setCache = (name) => {
    const sw = fs.readFileSync(swFile, 'utf8');
    fs.writeFileSync(swFile, sw.replace(/const CACHE_NAME = '[^']+';/, `const CACHE_NAME = '${name}';`), 'utf8');
  };
  setCache('fitness-log-v27');
  stamp('sw-v1');

  const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
  server = http.createServer((req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'preview/index.html';
      const probe = path.resolve(siteRoot, rel);
      const file = fs.existsSync(probe) && fs.statSync(probe).isDirectory() ? path.join(probe, 'index.html') : probe;
      if (!file.startsWith(siteRoot) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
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
  const version = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    return r.ok ? r.json() : null;
  }, 'browser debug', 20000);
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
  const evalJS = async (expression) => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval error') + '\n' + expression.slice(0, 200));
    return res.result.value;
  };
  const setOffline = (offline) => cdp.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: offline ? 0 : -1, uploadThroughput: offline ? 0 : -1 });
  const bootExpr = `document.readyState==='complete' && typeof isDesktopSandbox==='function' && typeof db==='object'`;

  await cdp.send('Page.navigate', { url: `${base}/preview/index.html` });
  await waitFor(async () => { try { return await evalJS(`${bootExpr} && !!document.querySelector('meta[name="qa-build"]')`); } catch { return false; } }, 'v1 boot', 15000);
  await waitFor(async () => { try { return await evalJS(`!!navigator.serviceWorker.controller`); } catch { return false; } }, 'v1 service worker controls page', 15000);
  const v1 = JSON.parse(await evalJS(`(async()=>JSON.stringify({
    build: document.querySelector('meta[name="qa-build"]').content,
    caches: await caches.keys(),
    marker: window.__pageInstanceMarker = 'V1_' + Math.random(),
  }))()`));
  assert.equal(v1.build, 'sw-v1');
  assert.ok(v1.caches.includes('fitness-log-v27'));

  // Offline retains the last cache and still opens the app.
  await setOffline(true);
  await cdp.send('Page.reload');
  await waitFor(async () => { try { return await evalJS(`${bootExpr} && !!document.querySelector('meta[name="qa-build"]')`); } catch { return false; } }, 'offline v1 boot from cache', 15000);
  const offlineV1 = JSON.parse(await evalJS(`JSON.stringify({ build: document.querySelector('meta[name="qa-build"]').content })`));
  assert.equal(offlineV1.build, 'sw-v1', 'offline should serve cached v1');
  await setOffline(false);
  await sleep(250);
  await evalJS(`window.dispatchEvent(new Event('online')); true`);

  // Start an in-progress mobile workout with one logged set before the candidate update arrives.
  await waitFor(async () => { try { return await evalJS(`!!document.querySelector('.homeStartBtn')`); } catch { return false; } }, 'home start button');
  await evalJS(`document.querySelector('.homeStartBtn').click(); true`);
  await waitFor(async () => { try { return await evalJS(`page==='train' && !!document.querySelector('.trainPrimaryBtn[data-a="log"]')`); } catch { return false; } }, 'train page for in-progress record');
  await evalJS(`document.querySelector('.trainPrimaryBtn[data-a="log"]').click(); true`);
  await waitFor(async () => { try { return await evalJS(`!!S().draft && recorded(S().draft).length>=1`); } catch { return false; } }, 'in-progress set logged');
  await evalJS(`(() => { window.__pageInstanceMarker='V1_IN_PROGRESS'; S().draft.exNotes=S().draft.exNotes||{}; S().draft.exNotes.inProgressMarker='UPDATE_MUST_NOT_INTERRUPT'; save(); return true; })()`);
  const loggedSetsBefore = await evalJS(`recorded(S().draft).length`);

  // Publish candidate update v28 (same file paths, new SW + HTML).
  stamp('sw-v2');
  setCache('fitness-log-v28');
  await evalJS(`(async()=>{ const reg=await navigator.serviceWorker.getRegistration(); await reg.update(); return true; })()`);
  await waitFor(async () => {
    try {
      return await evalJS(`(async()=>{ const reg=await navigator.serviceWorker.getRegistration(); return !!(reg&&reg.waiting) && !document.querySelector('#pwaUpdateBar').hidden; })()`);
    } catch { return false; }
  }, 'candidate v28 waiting without applying', 15000);
  const waitingState = JSON.parse(await evalJS(`(async()=>JSON.stringify({
    build: document.querySelector('meta[name="qa-build"]').content,
    marker: window.__pageInstanceMarker,
    hasDraft: !!S().draft,
    sets: S().draft ? recorded(S().draft).length : 0,
    note: S().draft && S().draft.exNotes ? S().draft.exNotes.inProgressMarker : null,
    banner: document.querySelector('#pwaUpdateBar').innerText,
    waiting: !!(await navigator.serviceWorker.getRegistration()).waiting,
    caches: await caches.keys(),
  }))()`));
  assert.equal(waitingState.build, 'sw-v1', 'page must not reload while workout is in progress');
  assert.equal(waitingState.marker, 'V1_IN_PROGRESS');
  assert.equal(waitingState.hasDraft, true);
  assert.equal(waitingState.sets, loggedSetsBefore);
  assert.equal(waitingState.note, 'UPDATE_MUST_NOT_INTERRUPT');
  assert.ok(waitingState.banner.includes('不会打断当前训练'));
  assert.equal(waitingState.waiting, true);
  assert.ok(waitingState.caches.includes('fitness-log-v27') && waitingState.caches.includes('fitness-log-v28'), 'old cache retained until safe switch');

  // Finish the workout; once safe (home page, no draft/modal) update applies and reloads to v2.
  await evalJS(`handle('finish'); handle('done'); true`);
  await waitFor(async () => { try { return await evalJS(`page==='summary' && !S().draft`); } catch { return false; } }, 'workout finished to summary');
  const onSummary = await evalJS(`document.querySelector('meta[name="qa-build"]').content`);
  assert.equal(onSummary, 'sw-v1', 'summary page still defers switch');
  await evalJS(`handle('nav','home'); true`);
  await waitFor(async () => {
    try { return await evalJS(`document.readyState==='complete' && document.querySelector('meta[name="qa-build"]')?.content==='sw-v2'`); } catch { return false; }
  }, 'safe update switches to v2', 20000);
  await waitFor(async () => {
    try { return await evalJS(`!!navigator.serviceWorker.controller && !!(window.__fitnessPwaUpdateState) && !window.__fitnessPwaUpdateState.waiting`); } catch { return false; }
  }, 'v28 service worker active', 15000);
  const after = JSON.parse(await evalJS(`(async()=>JSON.stringify({
    build: document.querySelector('meta[name="qa-build"]').content,
    caches: await caches.keys(),
    hasDraft: !!S().draft,
    sessionCount: Object.values(S().days||{}).reduce((n,d)=>n+(d.sessions||[]).length,0),
    notePreserved: JSON.stringify(S().days||{}).includes('UPDATE_MUST_NOT_INTERRUPT') || localStorage.getItem('training.journal.v1').includes('UPDATE_MUST_NOT_INTERRUPT'),
    page,
  }))()`));
  assert.equal(after.build, 'sw-v2');
  assert.ok(after.caches.includes('fitness-log-v28'));
  assert.ok(!after.caches.includes('fitness-log-v27'), 'old cache pruned after safe activation');
  assert.equal(after.hasDraft, false);
  assert.ok(after.sessionCount >= 1, 'completed mobile record preserved across update');
  assert.equal(after.notePreserved, true, 'in-progress notes preserved across update');

  // After switch, offline reload serves the new cached version.
  await setOffline(true);
  await cdp.send('Page.reload');
  await waitFor(async () => { try { return await evalJS(`${bootExpr} && document.querySelector('meta[name="qa-build"]')?.content==='sw-v2'`); } catch { return false; } }, 'offline v2 boot from cache', 15000);
  console.log('ok - candidate SW v27->v28 cache switch, offline cache retention, update deferred during in-progress workout');
} finally {
  if (cdp) cdp.close();
  if (browserProc) { try { browserProc.kill(); } catch {} }
  if (server) await new Promise((resolve) => server.close(resolve));
  await sleep(300);
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

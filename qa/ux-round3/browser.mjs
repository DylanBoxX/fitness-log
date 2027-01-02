import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const previewRoot = path.join(repoRoot, 'preview');
const evidenceDir = path.join(repoRoot, 'qa', 'ux-round3', 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });
const browserPath = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'
].filter(Boolean).find(p => fs.existsSync(p));
assert.ok(browserPath, 'No Chromium browser (Edge/Chrome) found; set EDGE_PATH');

const sleep = ms => new Promise(r => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

function createFakeBackend() {
  const state = {
    record: { exists: false, state: null, updatedAt: null, revision: 0, mutationId: null },
    calls: []
  };
  state.reset = () => {
    state.record = { exists: false, state: null, updatedAt: null, revision: 0, mutationId: null };
    state.calls.length = 0;
  };
  state.snapshot = () => structuredClone(state.record);
  state.setRemote = (payloadState, revision = null) => {
    state.record = {
      exists: true,
      state: structuredClone(payloadState),
      updatedAt: new Date().toISOString(),
      revision: revision == null ? state.record.revision + 1 : revision,
      mutationId: 'qa-remote-' + (revision == null ? state.record.revision + 1 : revision)
    };
  };
  return state;
}

function startServer(backend) {
  const types = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif'
  };
  const sendJson = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const readBody = req => new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const method = (req.method || 'GET').toUpperCase();
      if (url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, hasWebhook: false, authRequired: true, selfHostOnly: true, updatedAt: backend.record.updatedAt });
        return;
      }
      if (url.pathname === '/api/state') {
        if (method === 'GET') {
          sendJson(res, 200, {
            ok: true, exists: backend.record.exists, state: backend.record.state,
            updatedAt: backend.record.updatedAt, revision: backend.record.revision
          });
          return;
        }
        if (method === 'POST') {
          const raw = await readBody(req);
          const parsed = JSON.parse(raw || '{}');
          if (parsed.mutationId && backend.record.exists && backend.record.mutationId === parsed.mutationId) {
            sendJson(res, 200, {
              ok: true, exists: true, updatedAt: backend.record.updatedAt,
              revision: backend.record.revision, mutationId: backend.record.mutationId
            });
            return;
          }
          if (Number.isInteger(parsed.baseRevision) && parsed.baseRevision !== backend.record.revision) {
            sendJson(res, 409, { ok: false, error: 'State revision changed' });
            return;
          }
          backend.record = {
            exists: true, state: structuredClone(parsed.state), updatedAt: new Date().toISOString(),
            revision: backend.record.revision + 1,
            mutationId: typeof parsed.mutationId === 'string' ? parsed.mutationId : null
          };
          backend.calls.push({ method, url: url.pathname, revision: backend.record.revision });
          sendJson(res, 200, { ok: true, exists: true, updatedAt: backend.record.updatedAt, revision: backend.record.revision, mutationId: backend.record.mutationId });
          return;
        }
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      if (url.pathname.startsWith('/api/')) { sendJson(res, 404, { ok: false, error: 'Not Found' }); return; }
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'preview/index.html';
      const filePath = path.resolve(repoRoot, rel);
      if (!filePath.startsWith(path.resolve(repoRoot)) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      if (path.resolve(filePath) === path.resolve(previewRoot, 'index.html')) {
        let html = fs.readFileSync(filePath, 'utf8');
        html = html.replace('<head>', '<head>\n<script>window.__FITNESS_SELFHOST_ONLY__=true;</script>');
        res.writeHead(200, { 'Content-Type': types['.html'], 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      res.writeHead(200, { 'Content-Type': types[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(filePath));
    } catch (err) { res.writeHead(500); res.end(String(err)); }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.nextId = 1; this.pending = new Map(); this.handlers = new Map();
    ws.addEventListener('message', event => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (msg.id) {
        const entry = this.pending.get(msg.id); if (!entry) return;
        this.pending.delete(msg.id);
        msg.error ? entry.reject(new Error(msg.error.message || JSON.stringify(msg.error))) : entry.resolve(msg.result);
        return;
      }
      if (msg.method) for (const fn of this.handlers.get(msg.method) || []) fn(msg.params);
    });
    ws.addEventListener('close', () => { for (const entry of this.pending.values()) entry.reject(new Error('CDP socket closed')); this.pending.clear(); });
  }
  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new CDP(ws)), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP websocket error')), { once: true });
    });
  }
  on(method, fn) { if (!this.handlers.has(method)) this.handlers.set(method, []); this.handlers.get(method).push(fn); }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  close() { try { this.ws.close(); } catch {} }
}

async function waitFor(fn, label, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs; let lastErr;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; } catch (err) { lastErr = err; }
    await sleep(80);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

async function launchBrowser() {
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-ux-round2-'));
  const proc = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-sync',
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank'
  ], { stdio: 'ignore' });
  const version = await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`); return r.ok ? r.json() : null; }, 'browser debug endpoint', 20000);
  assert.ok(version.webSocketDebuggerUrl);
  const target = await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`); return (await r.json()).find(p => p.type === 'page'); }, 'browser page target', 10000);
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('Network.enable');
  const pageErrors = [];
  cdp.on('Runtime.exceptionThrown', p => pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'page error'));
  const evalJS = async expression => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed') + '\n' + expression.slice(0, 240));
    return res.result.value;
  };
  const setOffline = offline => cdp.send('Network.emulateNetworkConditions', {
    offline, latency: 0, downloadThroughput: offline ? 0 : -1, uploadThroughput: offline ? 0 : -1
  });
  const screenshot = async name => {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(evidenceDir, name), Buffer.from(shot.data, 'base64'));
  };
  return { cdp, evalJS, pageErrors, setOffline, screenshot, close: async () => { cdp.close(); try { proc.kill(); } catch {} await sleep(220); try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {} } };
}


async function main() {
  const backend = createFakeBackend();
  const { server, port } = await startServer(backend);
  const base = `http://127.0.0.1:${port}`;
  const browser = await launchBrowser();

  function makeUi(b) {
    const { cdp, evalJS, pageErrors, setOffline, screenshot } = b;
    const bootExpr = `document.readyState==='complete' && typeof newDraft==='function' && typeof handle==='function' && typeof S==='function'`;
    const waitExpr = (expr, label, timeout = 12000) => waitFor(async () => { try { return !!(await evalJS(`(${expr})`)); } catch { return false; } }, label, timeout);
    const setVp = async (w, h) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: true, screenWidth: w, screenHeight: h });
      await sleep(100);
    };
    const clickAt = async (x, y) => {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };
    const clickAny = async (selector, label = selector) => {
      const info = await evalJS(`(()=>{
        const el=document.querySelector(${JSON.stringify(selector)});if(!el)return {ok:false};
        el.scrollIntoView({block:'center',inline:'nearest'});
        const r=el.getBoundingClientRect(),cs=getComputedStyle(el);
        return {ok:true,left:r.left,top:r.top,width:r.width,height:r.height,vw:innerWidth,vh:innerHeight,disabled:!!el.disabled,display:cs.display,visibility:cs.visibility,opacity:cs.opacity,text:(el.textContent||'').trim()};
      })()`);
      assert.ok(info.ok, `missing clickable element for ${label}`);
      assert.ok(!info.disabled, `${label} is disabled`);
      assert.ok(info.width > 0 && info.height > 0 && info.display !== 'none' && info.visibility !== 'hidden' && Number(info.opacity) > 0.2, `${label} not visible`);
      const x = info.left + info.width / 2, y = info.top + info.height / 2;
      assert.ok(x >= 0 && x <= info.vw && y >= 0 && y <= info.vh, `${label} outside viewport (${x},${y}) in ${info.vw}x${info.vh}`);
      await clickAt(x, y);
      await sleep(110);
      return info;
    };
    const resetPage = async ({ sync = false } = {}) => {
      await setOffline(false);
      const url = sync ? `${base}/preview/index.html?mobile=1` : `${base}/preview/index.html?preview=private&mobile=1`;
      // Never boot the previous case's journal with its old sync key against
      // the new backend. An eager startup push can restore the last draft.
      await cdp.send('Page.navigate', { url: 'about:blank' });
      await waitExpr("location.href==='about:blank'",'old page detached');
      await cdp.send('Storage.clearDataForOrigin', { origin: base, storageTypes: 'local_storage' });
      await cdp.send('Page.navigate', { url });
      await waitExpr(bootExpr, 'clean app boot');
      await evalJS(`render();true`);
    };
    const forceSync = async label => {
      let last = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        await waitFor(async () => { try { return await evalJS('!syncInFlight'); } catch { return false; } }, label + ' idle', 12000);
        const res = JSON.parse(await evalJS(`(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
        last = res;
        if (res.ok) break;
        if (res.reason === 'in_flight') { await sleep(180); continue; }
        await sleep(250);
      }
      assert.ok(last && last.ok, `${label}: sync must succeed (${JSON.stringify(last)})`);
      await waitFor(async () => { try { return await evalJS('!syncInFlight && !syncMeta.pendingPush'); } catch { return false; } }, label + ' settle', 12000);
    };
    const logCurrent = async label => {
      await waitFor(async () => { try { return await evalJS(`Date.now() >= (Number(lock)||0)`); } catch { return false; } }, 'log unlock', 2500);
      await clickAny('.trainPrimaryBtn[data-a="log"]', label || 'log set');
      await sleep(90);
    };
    const swipeRowDelete = async selector => {
      await waitExpr(`!!document.querySelector(${JSON.stringify(selector)})`, 'swipe row exists');
      await evalJS(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.scrollIntoView({block:'center'});return true})()`);
      await sleep(90);
      const rect = JSON.parse(await evalJS(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return JSON.stringify({left:r.left,top:r.top,width:r.width,height:r.height,vw:innerWidth,vh:innerHeight});})()`));
      const y = Math.max(8, Math.min(rect.vh - 8, rect.top + rect.height / 2));
      const sx = Math.min(rect.vw - 12, rect.left + rect.width - 18), ex = Math.max(12, rect.left + 28);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: sx, y, id: 1, radiusX: 3, radiusY: 3, force: 1 }] });
      for (let i = 1; i <= 9; i++) {
        const x = sx + (ex - sx) * (i / 9);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1, radiusX: 3, radiusY: 3, force: 1 }] });
        await sleep(14);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await waitExpr(`document.querySelector(${JSON.stringify(selector)})?.classList.contains('isSwipeOpen')`, 'swipe revealed');
      await sleep(230);
      await clickAny('.swipeRow.isSwipeOpen .swipeDelBtn', 'swipe delete');
      await waitExpr(`!!document.querySelector('.swipeRow.isSwipeConfirm .swipeDelBtn')`, 'swipe confirm armed');
      await sleep(40);
      await clickAny('.swipeRow.isSwipeConfirm .swipeDelBtn', 'confirm swipe delete');
      await sleep(140);
    };
    return { browser: b, cdp, evalJS, pageErrors, setOffline, screenshot, bootExpr, waitExpr, setVp, clickAt, clickAny, resetPage, forceSync, logCurrent, swipeRowDelete };
  }

  const A = makeUi(browser);
  let browserB = null, B = null;
  const ensureB = async () => {
    if (!B) {
      browserB = await launchBrowser();
      await browserB.cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', platform: 'Linux armv8l' });
      B = makeUi(browserB);
    }
    return B;
  };
  const pageErrors = [];
  const collectErrors = () => { pageErrors.push(...A.pageErrors); if (B) pageErrors.push(...B.pageErrors); };

  async function initSync(ui, label) {
    await ui.evalJS(`localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync()`);
    await ui.waitExpr(`syncInitialized && !syncInFlight`, label + ' sync initialized');
  }

  async function resetDevices() {
    for (const ui of [A,B].filter(Boolean)) {
      await ui.cdp.send('Page.navigate', { url: 'about:blank' });
      await ui.waitExpr("location.href==='about:blank'", 'previous device detached');
    }
    backend.reset();
  }
  async function r3DeadrowsLogLossScenario() {
    await resetDevices();
    await A.setVp(360, 475);
    await A.resetPage({ sync: true });
    const optB = await ensureB();
    await optB.setVp(360, 475);
    await optB.resetPage({ sync: true });
    // Device A creates warmup + f1..f4 and pushes baseline to fake backend.
    await A.evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let b=db.blank;b.plans[0]=[['绳索飞鸟','胸',4,12,'cable_chest_fly','slot-fly']];
      b.displayNames={...(b.displayNames||{}),cable_chest_fly:'绳索飞鸟'};
      db.blank=normalizeSpace(b,false);saveLocalOnly();newDraft(0,today(),false);render();return true;
    })()`);
    await A.waitExpr(`!!S().draft`, 'A draft created');
    const slot = await A.evalJS(`S().draft.ex[0][5]`);
    const rowIds = JSON.parse(await A.evalJS(`JSON.stringify(S().draft.setRows[${JSON.stringify(slot)}].map(r=>r.id))`));
    assert.equal(rowIds.length, 5, 'A baseline draft has warmup + f1..f4');
    await initSync(A, 'A');
    await A.forceSync('A baseline upload');
    await optB.evalJS(`(()=>{render();return true})()`);
    await initSync(optB, 'B');
    await optB.forceSync('B baseline pull');
    await optB.waitExpr(`!!S().draft && S().draft.startedAt===${await A.evalJS('S().draft.startedAt')}`, 'B pulled baseline draft');
    assert.equal(await optB.evalJS(`S().draft.setRows[${JSON.stringify(slot)}].length`), 5);

    // Both go offline; A deletes warmup+f1+f2+f3 leaving f4; B deletes f4+f3+f2 leaving warmup+f1.
    await A.setOffline(true); await A.evalJS(`window.dispatchEvent(new Event('offline'));true`);
    await optB.setOffline(true); await optB.evalJS(`window.dispatchEvent(new Event('offline'));true`);
    for (const id of [rowIds[0], rowIds[1], rowIds[2], rowIds[3]]) {
      await A.evalJS(`S().draft.currentSlot=${JSON.stringify(slot)};executeUnifiedSwipeRemove('trainSet',${JSON.stringify(id)});true`);
    }
    for (const id of [rowIds[4], rowIds[3], rowIds[2]]) {
      await optB.evalJS(`S().draft.currentSlot=${JSON.stringify(slot)};executeUnifiedSwipeRemove('trainSet',${JSON.stringify(id)});true`);
    }
    let aRows = JSON.parse(await A.evalJS(`JSON.stringify(S().draft.setRows[${JSON.stringify(slot)}].map(r=>r.id))`));
    assert.deepEqual(aRows, [rowIds[4]], 'A keeps only f4 offline');
    let bRows = JSON.parse(await optB.evalJS(`JSON.stringify(S().draft.setRows[${JSON.stringify(slot)}].map(r=>r.id))`));
    assert.deepEqual(bRows, [rowIds[0], rowIds[1]], 'B keeps warmup + f1 offline');

    await A.setOffline(false); await A.evalJS(`window.dispatchEvent(new Event('online'));true`);
    await A.forceSync('A deletion push');
    const aUpdated = await A.evalJS(`S().draft.updatedAt`);
    await optB.evalJS(`S().draft.updatedAt=Math.max(Date.now(),${aUpdated}+5000);true`);
    await optB.setOffline(false); await optB.evalJS(`window.dispatchEvent(new Event('online'));true`);
    await optB.forceSync('B merge A tombstones');
    const bMerged = JSON.parse(await optB.evalJS(`JSON.stringify((()=>{const d=S().draft,rows=d.setRows[${JSON.stringify(slot)}]||[];return {rows:rows.map(r=>({id:r.id,done:!!r.done,warmup:!!r.warmup})),removedRows:d.removedSetRowIds||[],removedEntries:d.removedEntryIds||[]}})())`));
    assert.equal(bMerged.rows.filter(r => !r.warmup).length, 1, 'B merge keeps one formal row');
    assert.ok(bMerged.rows.some(r => r.id === rowIds[1]), 'B merge keeps f1');
    assert.ok(!bMerged.removedRows.includes(rowIds[1]), 'B cleared f1 row tombstone');
    assert.deepEqual(bMerged.removedEntries, []);

    // B selects surviving f1 and logs a real set through the UI button, then syncs.
    await optB.evalJS(`(()=>{const d=S().draft,row=d.ex.find(r=>r[5]===${JSON.stringify(slot)}),rows=ensureSetRows(d,row),idx=rows.findIndex(r=>r.id===${JSON.stringify(rowIds[1])});d.currentSlot=${JSON.stringify(slot)};d.activeRowIdx[${JSON.stringify(slot)}]=idx>=0?idx:0;syncDraftInput(d,row,rows[d.activeRowIdx[${JSON.stringify(slot)}]]);render();return true})()`);
    await optB.logCurrent('B log set on kept f1');
    const logged = JSON.parse(await optB.evalJS(`JSON.stringify((()=>{const d=S().draft,rows=d.setRows[${JSON.stringify(slot)}],f1=rows.find(r=>r.id===${JSON.stringify(rowIds[1])}),e=d.entries[${JSON.stringify(slot)}][0];return {entryId:e?.id||null,rowId:e?.rowId||null,f1Done:!!f1?.done,f1Logged:f1?.loggedSetId||null}})())`));
    assert.ok(logged.entryId && logged.rowId === rowIds[1], 'B logged set carries f1 rowId');
    assert.equal(logged.f1Done, true);
    assert.equal(logged.f1Logged, logged.entryId);
    await optB.forceSync('B log set push');
    let remote = backend.record.state?.blank?.draft;
    assert.equal((remote.entries[slot] || []).length, 1, 'backend has B logged set');
    assert.equal(remote.entries[slot][0].id, logged.entryId);
    assert.deepEqual(remote.removedEntryIds || [], [], 'backend removedEntryIds empty after B log');

    // A stale draft still carries f1 row tombstone; syncing must not kill B's logged set.
    await A.forceSync('A stale resync');
    const check = async (ui, label) => {
      const st = JSON.parse(await ui.evalJS(`JSON.stringify((()=>{const d=S().draft,rows=d.setRows[${JSON.stringify(slot)}]||[],f1=rows.find(r=>r.id===${JSON.stringify(rowIds[1])}),entries=d.entries[${JSON.stringify(slot)}]||[];return {f1Done:!!f1?.done,f1Logged:f1?.loggedSetId||null,entryIds:entries.map(e=>e.id),removedRows:d.removedSetRowIds||[],removedEntries:d.removedEntryIds||[],formal:rows.filter(r=>!r.warmup).length}})())`));
      assert.equal(st.f1Done, true, label + ': f1 stays done');
      assert.equal(st.f1Logged, logged.entryId, label + ': f1 loggedSetId');
      assert.ok(st.entryIds.includes(logged.entryId), label + ': logged entry present');
      assert.ok(!st.removedRows.includes(rowIds[1]), label + ': stale f1 row tombstone cleared');
      assert.deepEqual(st.removedEntries, [], label + ': removedEntryIds empty');
      assert.ok(st.formal >= 1, label + ': formal row remains');
    };
    await check(A, 'A after stale sync');
    remote = backend.record.state?.blank?.draft;
    assert.ok((remote.entries[slot] || []).some(e => e.id === logged.entryId), 'backend keeps logged set after A stale sync');
    assert.equal(remote.setRows[slot].find(r => r.id === rowIds[1])?.done, true);
    assert.deepEqual(remote.removedEntryIds || [], []);

    // Refresh both A and B pages; both must still show the kept logged set.
    for (const [ui, label] of [[A, 'A refresh'], [optB, 'B refresh']]) {
      const beforeReload=await ui.evalJS('performance.timeOrigin');
      await ui.cdp.send('Page.reload', { ignoreCache: true });
      await ui.waitExpr('performance.timeOrigin!=='+beforeReload+' && '+ui.bootExpr, label + ' boot');
      await ui.waitExpr(`syncInitialized`, label + ' sync init');
      await ui.forceSync(label + ' pull');
      await check(ui, label);
    }
    if (typeof screenshot === 'function') { /* noop; keep lint quiet */ }
    await A.screenshot('r3-p1-1-B-kept-row-360x475.png');
    console.log('ok - R3-NEW-P1-1 two-device fake-backend sync: kept f1 logged set survives stale A tombstone across A/B/backend/refresh');
  }

  async function r3PostWorkoutSyncScenario() {
    await resetDevices();
    await A.setVp(360, 475);
    await A.resetPage({ sync: true });
    await A.evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let b=db.blank;b.plans[0]=[['杠铃卧推','胸',1,8,'barbell_bench_press','slot-bench']];
      db.blank=normalizeSpace(b,false);saveLocalOnly();render();return true;
    })()`);
    await initSync(A, 'postworkout');
    assert.equal(await A.evalJS('!!S().draft'), false, 'startup must not restore the preceding device fixture');
    await A.evalJS(`newDraft(0,today(),false);render();true`);
    await A.waitExpr(`page==='train' && !!S().draft && !!document.querySelector('[data-a="skipWarmup"]')`, 'postworkout draft open');
    await A.clickAny('[data-a="skipWarmup"]', 'skip warmup');
    await A.waitExpr(`!!document.querySelector('.trainPrimaryBtn[data-a="log"]')`, 'log ready');
    await A.logCurrent('log only formal set');
    await A.waitExpr(`$('#dlg').open && $('#dlg').textContent.includes('结束本次训练')`, 'finish confirm after final set');
    await A.clickAny('#dlg [data-a="done"]', 'confirm finish');
    await A.waitExpr(`page==='summary' && document.querySelector('#app').textContent.includes('推日训练已完成')`, 'summary shown');
    const beforeWaitSummary = await A.evalJS(`!!summaryInfo`);
    assert.equal(beforeWaitSummary, true);
    await sleep(1500);
    await A.forceSync('post-finish sync');
    await sleep(200);
    let st = JSON.parse(await A.evalJS(`JSON.stringify({page,summaryInfo:!!summaryInfo,summaryText:document.querySelector('#app').textContent.replace(/\\s+/g,' '),btn:!!document.querySelector('.summaryActions [data-a="openShareCard"]')})`));
    assert.equal(st.page, 'summary', 'waiting for sync after finish stays on summary');
    assert.equal(st.summaryInfo, true, 'summaryInfo preserved across background sync');
    assert.ok(st.summaryText.includes('推日训练已完成'));
    assert.equal(st.btn, true);

    await A.clickAny('.summaryActions [data-a="openShareCard"]', 'generate share card');
    await A.waitExpr(`page==='shareCard' && document.querySelector('#shareCardImg')?.complete && document.querySelector('#shareCardImg')?.naturalWidth>0`, 'share preview ready');
    const backLabel = await A.evalJS(`document.querySelector('.shareShell [data-a="backFromShare"]')?.textContent.trim()`);
    assert.ok(backLabel.includes('返回收尾页'), 'share top back label points to summary: ' + backLabel);
    await A.clickAny('.shareShell [data-a="backFromShare"]', 'back to summary from share');
    await A.waitExpr(`page==='summary' && document.querySelector('#app').textContent.includes('推日训练已完成')`, 'back returns to summary not history');
    assert.equal(await A.evalJS(`page`), 'summary');

    // Enter share card again, choose/change photos and let deferred sync complete; card must stay rendered and interactive.
    await A.clickAny('.summaryActions [data-a="openShareCard"]', 'open share card for photo sync');
    await A.waitExpr(`page==='shareCard' && document.querySelector('#shareCardImg')?.complete && document.querySelector('#shareCardImg')?.naturalWidth>0`, 'share preview ready for photo');
    const sceneCount = await A.evalJS(`sampleScenes.length`);
    let previousPhoto = await A.evalJS(`findSession(shareState.date,shareState.sessionId)?.samplePhotoId || ''`);
    for (let i = 0; i < Math.min(2, sceneCount); i++) {
      await A.clickAny('[data-a="pickSamplePhoto"]', 'open photo picker ' + i);
      await A.waitExpr(`$('#dlg').open && document.querySelectorAll('.sceneOpt').length>1`, 'photo picker open ' + i);
      const pickInfo = JSON.parse(await A.evalJS(`JSON.stringify((()=>{const opt=document.querySelectorAll('.sceneOpt')[${i}];return {v:opt.dataset.v,name:opt.textContent.trim()}})())`));
      await A.clickAny(`.sceneOpt:nth-child(${i + 1})`, 'choose scene ' + i);
      const chosenPhoto = await A.waitExpr(`(()=>{const s=findSession(shareState.date,shareState.sessionId);return !!(s&&s.samplePhotoId&&s.samplePhotoId!==${JSON.stringify(previousPhoto)})})()`, 'photo written').then(async () => A.evalJS(`findSession(shareState.date,shareState.sessionId).samplePhotoId`));
      await sleep(1400);
      await A.forceSync('photo deferred sync ' + i);
      await sleep(250);
      await A.waitExpr(`page==='shareCard' && !!shareState && !!document.querySelector('#shareCardImg') && document.querySelector('#shareCardImg').complete && document.querySelector('#shareCardImg').naturalWidth>0`, 'share card survives sync ' + i);
      st = JSON.parse(await A.evalJS(`JSON.stringify((()=>{
        const r=el=>{const x=el?.getBoundingClientRect();return x?{left:x.left,top:x.top,right:x.right,bottom:x.bottom,width:x.width,height:x.height}:null};
        const info=sel=>{const el=document.querySelector(sel);if(!el)return null;const b=r(el),hit=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return {sel,inViewport:b.top>=-0.5&&b.left>=-0.5&&b.bottom<=innerHeight+0.5&&b.right<=innerWidth+0.5,hit:!!hit&&(hit===el||el.contains(hit))}};
        const s=findSession(shareState.date,shareState.sessionId);
        return {page,shareState:!!shareState,origin:shareState?.origin,date:shareState?.date,sessionId:shareState?.sessionId,dataUrl:!!shareState?.dataUrl,photo:s?.samplePhotoId||'',text:document.querySelector('#app').textContent.replace(/\\s+/g,' '),buttons:['[data-a="pickSamplePhoto"]','[data-a="clearSharePhoto"]','#saveCardImgBtn','#shareCardNativeBtn','[data-a="backFromShare"]'].map(info)};
      })())`));
      assert.equal(st.page, 'shareCard');
      assert.equal(st.shareState, true, 'shareState preserved after photo sync ' + i);
      assert.equal(st.origin, 'summary');
      assert.ok(st.dataUrl, 'shareState dataUrl rendered');
      assert.equal(st.photo, chosenPhoto, 'merged local photo is current');
      assert.ok(!st.text.includes('请从练后收尾页或记录页训练详情进入练后分享卡片'), 'share card never falls back to empty entry prompt');
      for (const btn of st.buttons.filter(Boolean)) {
        assert.equal(btn.inViewport, true, `share button visible at 360x475 after wait: ${btn.sel}`);
        assert.equal(btn.hit, true, `share button hittable at 360x475 after wait: ${btn.sel}`);
      }
      const remotePhoto = await (async () => {
        await waitFor(() => backend.record.state?.blank?.days?.[st.date]?.sessions?.some(s => s.id === st.sessionId && s.samplePhotoId === chosenPhoto), 'backend has chosen photo ' + i, 8000);
        return backend.record.state.blank.days[st.date].sessions.find(s => s.id === st.sessionId).samplePhotoId;
      })();
      assert.equal(remotePhoto, chosenPhoto);
      previousPhoto = chosenPhoto;
      await A.screenshot(`r3-p1-2-share-photo-after-sync-${i}-360x475.png`);
    }
    console.log('ok - R3-NEW-P1-2 post-workout summary/share state survives background sync; back returns summary; photo changes keep card hittable');
  }

  async function r3OverwriteImportSyncScenario() {
    await resetDevices();
    await A.setVp(360, 475);
    await A.resetPage({ sync: true });
    const dOld = await A.evalJS(`day(-1)`), dNew = await A.evalJS(`day(-2)`);
    await A.evalJS(`(()=>{
      const t=dateObj(day(-1)).getTime()+6*3600000;
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      const sp=db.blank;sp.days={};sp.custom=[{id:'custom_old',name:'旧自定义',muscle:'胸',gear:'绳索',aliases:'',mode:'raw'}];
      sp.displayNames={barbell_bench_press:'旧别名'};sp.settings={defaultWeightUnit:'kg'};
      sp.days[day(-1)]={sessions:[{id:'sess-old-keep',kind:0,startedAt:t-600000,completedAt:t,durationSeconds:600,sets:[{id:'old1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t-500000}],notes:{},samplePhotoId:''}],photos:[]};
      db.blank=normalizeSpace(sp,false);saveLocalOnly();render();return true;
    })()`);
    await initSync(A, 'overwrite');
    await A.forceSync('overwrite old baseline');
    await waitFor(() => JSON.stringify(backend.record.state?.blank || {}).includes('custom_old') && JSON.stringify(backend.record.state?.blank || {}).includes('sess-old-keep'), 'old data uploaded', 8000);
    const tNew = JSON.parse(await A.evalJS(`dateObj(day(-2)).getTime()+6*3600000`));
    const backup = {
      schema: 'fitness-journal-backup', schemaVersion: 1, version: 4, exportedAt: new Date().toISOString(), space: 'real',
      data: {
        schemaVersion: 1, version: 4,
        plans: [
          [['杠铃卧推', '胸', 5, 6, 'barbell_bench_press', 'overwrite-bench'], ['绳索飞鸟', '胸', 2, 12, 'cable_chest_fly', 'overwrite-fly']],
          [['高位下拉', '背', 4, 10, 'selector_lat_pulldown', 'overwrite-pull']], [], []
        ],
        order: [3, 2, 1, 0], pos: 2,
        days: {
          [dNew]: { sessions: [{ id: 'sess-overwrite-new', kind: 0, startedAt: tNew - 600000, completedAt: tNew, durationSeconds: 600, sets: [
            { id: 'new1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 70, r: 6, loggedAt: tNew - 500000 }
          ], notes: {}, samplePhotoId: '' }], kg: 71.2, photos: [] }
        },
        custom: [{ id: 'custom_new', name: '新自定义', muscle: '背', gear: '绳索', aliases: '', mode: 'raw' }],
        displayNames: { barbell_bench_press: '覆盖别名' },
        preferences: { barbell_bench_press: { mode: 'raw', unit: 'lb', stepKg: 2.5, stepLb: 5 } },
        settings: { defaultWeightUnit: 'lb' },
        homeOrder: ['moves', 'today', 'calendar', 'previous']
      }
    };
    await A.evalJS(`openImportPreview(${JSON.stringify(backup)});true`);
    await A.waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="confirmImport"][data-v="overwrite"]')`, 'overwrite import preview open');
    await A.clickAny('#dlg [data-a="confirmImport"][data-v="overwrite"]', 'confirm overwrite import');
    await A.waitExpr(`Object.keys(S().days||{}).length===1 && S().days[${JSON.stringify(dNew)}]?.sessions?.length===1`, 'overwrite applied locally');
    const localImmediate = await readOverwriteState(A);
    assertOverwriteState(localImmediate, dNew, 'immediate local');
    await sleep(1600);
    await A.forceSync('overwrite sync');
    await sleep(250);
    const remoteRaw = backend.record.state?.blank || {};
    const remoteAfter = {
      days: Object.keys(remoteRaw.days || {}),
      sessions: (remoteRaw.days?.[dNew]?.sessions || []).map(s => s.id),
      custom: (remoteRaw.custom || []).map(x => x.id),
      display: remoteRaw.displayNames?.barbell_bench_press || '',
      unit: remoteRaw.settings?.defaultWeightUnit === 'lb' ? 'lb' : 'kg',
      order: remoteRaw.order,
      pos: remoteRaw.pos,
      plans: (remoteRaw.plans?.[0] || []).map(r => r[4]),
      reset: remoteRaw.spaceResetAt || 0,
      kg: remoteRaw.days?.[dNew]?.kg
    };
    assertOverwriteState(remoteAfter, dNew, 'backend after sync');
    const localAfter = await readOverwriteState(A);
    assertOverwriteState(localAfter, dNew, 'local after sync');

    const oldDocument = await A.evalJS('performance.timeOrigin');
    await A.cdp.send('Page.reload', { ignoreCache: true });
    await A.waitExpr('performance.timeOrigin!=='+oldDocument+' && '+A.bootExpr, 'overwrite reload boot');
    await A.waitExpr(`syncInitialized`, 'overwrite reload sync init');
    await A.forceSync('overwrite reload pull');
    await sleep(200);
    const localReload = await readOverwriteState(A);
    assertOverwriteState(localReload, dNew, 'local after reload');

    // Second device pulls the overwritten state and must also see only backup data.
    const B = await ensureB();
    await B.setVp(360, 475);
    await B.resetPage({ sync: true });
    await initSync(B, 'overwrite second device');
    await B.forceSync('overwrite second device pull');
    await B.evalJS(`render();true`);
    const secondDevice = await readOverwriteState(B);
    assertOverwriteState(secondDevice, dNew, 'second device');
    await A.evalJS(`render();true`);
    await A.screenshot('r3-p1-3-overwrite-after-360x475.png');

    // Sync disabled: overwrite import still completely replaces local data after an idle wait.
    await A.resetPage();
    await A.evalJS(`(()=>{
      const t=dateObj(day(-1)).getTime()+6*3600000;
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      const sp=db.blank;sp.days={};sp.custom=[{id:'custom_old',name:'旧自定义',muscle:'胸',gear:'绳索',aliases:'',mode:'raw'}];
      sp.days[day(-1)]={sessions:[{id:'sess-old-keep',kind:0,startedAt:t-600000,completedAt:t,durationSeconds:600,sets:[{id:'old1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t-500000}],notes:{},samplePhotoId:''}],photos:[]};
      db.blank=normalizeSpace(sp,false);saveLocalOnly();render();return true;
    })()`);
    await A.evalJS(`openImportPreview(${JSON.stringify(backup)});true`);
    await A.waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="confirmImport"][data-v="overwrite"]')`, 'offline overwrite preview open');
    await A.clickAny('#dlg [data-a="confirmImport"][data-v="overwrite"]', 'confirm offline overwrite');
    await sleep(900);
    assertOverwriteState(await readOverwriteState(A), dNew, 'sync-off overwrite');
    console.log('ok - R3-NEW-P1-3 overwrite import with sync replaces old days/custom on local/backend/reload/second device and sync-off');
  }

  async function readOverwriteState(ui) {
    return JSON.parse(await ui.evalJS(`JSON.stringify((()=>{const sp=S();return {days:Object.keys(sp.days||{}),sessions:(sp.days[${JSON.stringify(await ui.evalJS('day(-2)'))}]?.sessions||[]).map(s=>s.id),custom:(sp.custom||[]).map(x=>x.id),display:sp.displayNames?.barbell_bench_press||'',unit:defaultWeightUnit(),order:sp.order,pos:sp.pos,plans:(sp.plans?.[0]||[]).map(r=>r[4]),reset:sp.spaceResetAt||0,kg:sp.days[${JSON.stringify(await ui.evalJS('day(-2)'))}]?.kg}})())`));
  }
  function assertOverwriteState(st, dNew, label) {
    assert.deepEqual(st.days, [dNew], `${label}: only backup day remains`);
    assert.deepEqual(st.sessions, ['sess-overwrite-new'], `${label}: only backup session remains`);
    assert.deepEqual(st.custom, ['custom_new'], `${label}: only backup custom exercise remains`);
    assert.equal(st.display, '覆盖别名', `${label}: displayNames overwritten`);
    assert.equal(st.unit, 'lb', `${label}: unit setting overwritten`);
    assert.deepEqual(st.order, [3, 2, 1, 0], `${label}: order overwritten`);
    assert.equal(st.pos, 2, `${label}: pos overwritten`);
    assert.deepEqual(st.plans, ['barbell_bench_press', 'cable_chest_fly'], `${label}: plans overwritten`);
    assert.ok(st.reset > 0, `${label}: spaceResetAt epoch exists`);
    assert.equal(st.kg, 71.2, `${label}: day body data from backup`);
  }

  async function r3RotationPosUndoScenario() {
    await A.setVp(360, 475);
    await A.resetPage();
    await A.evalJS(`(()=>{db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;S().order=[0,1,2,3];S().pos=3;S().override=null;saveLocalOnly();page='home';render();return true})()`);
    await A.waitExpr(`document.querySelector('.homeSplitTitle')?.textContent.trim()==='休息日'`, 'home starts on rest day');
    assert.equal(await A.evalJS(`S().pos`), 3, 'home starts on rotation pos 3 before removal');
    await A.clickAny('#homeChecklistBarBtn', 'open home checklist drawer');
    await A.waitExpr(`$('#dlg').open && !!document.querySelector('[data-a="manageCommon"]')`, 'home checklist open');
    await A.clickAny('[data-a="manageCommon"]', 'open manage plan');
    await A.waitExpr(`page==='planEditor'`, 'plan editor page');
    await A.clickAny('[data-a="openRotationSheet"]', 'open rotation sheet');
    await A.waitExpr(`$('#dlg').open && !!document.querySelector('#rotationSortList')`, 'rotation sheet open with list');
    await A.swipeRowDelete('.swipeRow[data-swipe-action="rotationDay"][data-swipe-key="1"]');
    await A.waitExpr(`S().order.join(',')==='0,2,3' && S().pos===0 && $('#dlg').open`, 'day removed and pos clamped');
    await A.clickAny('#dlg [data-a="undoOrder"]', 'undo rotation removal');
    await A.waitExpr(`S().order.join(',')==='0,1,2,3' && S().pos===3 && $('#dlg').open`, 'undo restores order and pos 3');
    await A.clickAny('#dlg [data-a="close"]', 'close rotation sheet');
    await A.waitExpr(`!$('#dlg').open`, 'rotation sheet closed');
    await A.clickAny('[data-a="exitPlanEditor"]', 'back home from plan editor');
    await A.waitExpr(`page==='home' && document.querySelector('.homeSplitTitle')?.textContent.trim()==='休息日'`, 'home returns to rest day after undo');
    assert.equal(await A.evalJS(`S().pos`), 3, 'home restores rotation pos 3 after undo');
    await A.screenshot('r3-rotation-pos-undo-360x475.png');
    console.log('ok - R3-NEW-P2-1 rotation removal from last position then undo restores order/pos/override and home returns rest 04/04');
  }

  try {
    await A.cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', platform: 'Linux armv8l' });
    await A.setVp(360, 475);
    await A.resetPage();
    await r3DeadrowsLogLossScenario();
    await r3PostWorkoutSyncScenario();
    await r3OverwriteImportSyncScenario();
    await r3RotationPosUndoScenario();
    collectErrors();
    assert.deepEqual(pageErrors, [], 'browser reported runtime errors: ' + pageErrors.join(' | '));
    console.log('\nAll round3 real-browser checks passed (360x475, fake sync backend, real clicks/touches).');
  } finally {
    if (browserB) await browserB.close();
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

await main();

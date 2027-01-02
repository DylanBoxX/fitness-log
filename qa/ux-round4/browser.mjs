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
const evidenceDir = path.join(repoRoot, 'qa', 'ux-round4', 'evidence');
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
      await cdp.send('Page.navigate', { url });
      await waitExpr(bootExpr, 'initial app boot');
      await evalJS(`(()=>{try{localStorage.clear()}catch{};return true})()`);
      await cdp.send('Page.reload', { ignoreCache: true });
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
    await ui.evalJS(`localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();true`);
    await ui.waitExpr(`syncInitialized`, label + ' sync initialized');
  }

  async function shareButtonsHit(ui, label) {
    const info = JSON.parse(await ui.evalJS(`JSON.stringify((()=>{
      const sels=['[data-a="pickSamplePhoto"]','[data-a="clearSharePhoto"]','#saveCardImgBtn','#shareCardNativeBtn','.shareShell [data-a="backFromShare"]'];
      return sels.map(sel=>{const el=document.querySelector(sel);if(!el)return null;const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return {sel,inViewport:r.top>=-0.5&&r.left>=-0.5&&r.bottom<=innerHeight+0.5&&r.right<=innerWidth+0.5,hit:!!hit&&(hit===el||el.contains(hit))}}).filter(Boolean);
    })())`));
    assert.ok(info.length >= 4, `${label}: share action buttons present`);
    for (const b of info) {
      assert.equal(b.inViewport, true, `${label}: ${b.sel} visible at 360x475`);
      assert.equal(b.hit, true, `${label}: ${b.sel} hittable at 360x475`);
    }
    return info;
  }
  async function waitShareReady(ui, label) {
    await ui.waitExpr(`page==='shareCard' && !!shareState && !!document.querySelector('#shareCardImg') && document.querySelector('#shareCardImg').complete && document.querySelector('#shareCardImg').naturalWidth>0`, label);
    await sleep(100);
  }
  async function openShareViaEval(ui, date, sid) {
    await ui.evalJS(`openShareCard('history',${JSON.stringify(date)},${JSON.stringify(sid)});true`);
    await waitShareReady(ui, 'share open ' + sid);
  }
  async function pickScene(ui, idx, label) {
    await ui.clickAny('[data-a="pickSamplePhoto"]', label + ' open picker');
    await ui.waitExpr(`$('#dlg').open && document.querySelectorAll('.sceneOpt').length>1`, label + ' picker open');
    await ui.clickAny(`.sceneOpt:nth-child(${idx + 1})`, label + ' choose scene ' + idx);
  }

  async function r4PhotoOpsScenario() {
    backend.reset();
    await A.setVp(360, 475);
    await A.resetPage({ sync: true });
    const d = await A.evalJS(`today()`);
    await A.evalJS(`(()=>{
      const t=dateObj(today()).getTime()+6*3600000;
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      const sp=db.blank;sp.days={};sp.days[today()]={sessions:[{id:'sess-photo',kind:0,startedAt:t-600000,completedAt:t,durationSeconds:600,sets:[
        {id:'ph1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t-500000},
        {id:'ph2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t-300000}
      ],notes:{},samplePhotoId:''}],photos:[]};
      db.blank=normalizeSpace(sp,false);saveLocalOnly();render();return true;
    })()`);
    await initSync(A, 'photo ops');
    await A.forceSync('photo baseline');
    await waitFor(() => backend.record.state?.blank?.days?.[d]?.sessions?.some(s => s.id === 'sess-photo' && s.samplePhotoId === ''), 'backend baseline session', 8000);
    const sceneIds = JSON.parse(await A.evalJS(`JSON.stringify(sampleScenes.map(s=>s.id))`));
    assert.ok(sceneIds.length >= 2);

    // Open share card from history-like entry with no photo.
    await openShareViaEval(A, d, 'sess-photo');
    let st = JSON.parse(await A.evalJS(`JSON.stringify((()=>{const s=findSession(shareState.date,shareState.sessionId);return {page,photo:s.samplePhotoId||'',photoAt:s.photoEditedAt||0,editedAt:s.editedAt||0,dataUrlLen:(shareState.dataUrl||'').length,photoBar:document.querySelector('.sharePhotoBar').textContent.replace(/\\s+/g,' '),text:document.querySelector('#app').textContent.replace(/\\s+/g,' ')}})())`));
    assert.equal(st.page, 'shareCard');
    assert.equal(st.photo, '');
    assert.equal(st.photoAt, 0);
    assert.ok(st.dataUrlLen > 1000);
    assert.ok(st.photoBar.includes('选择练后照片') && !st.photoBar.includes('已叠加'));
    assert.ok(!st.text.includes('请从练后收尾页或记录页训练详情进入练后分享卡片'));
    const defaultLen = st.dataUrlLen;
    await A.evalJS(`window.__r4DefaultUrl=shareState.dataUrl;true`);
    await shareButtonsHit(A, 'default share');
    await A.screenshot('r4-share-default-before-360x475.png');

    // Select scene 1 -> sync.
    await pickScene(A, 0, 'select photo 1');
    await A.waitExpr(`findSession(shareState.date,shareState.sessionId).samplePhotoId===${JSON.stringify(sceneIds[0])} && page==='shareCard'`, 'photo 1 locally set');
    await sleep(1500);
    await A.forceSync('photo 1 sync');
    await waitFor(() => backend.record.state?.blank?.days?.[d]?.sessions?.find(s => s.id === 'sess-photo')?.samplePhotoId === sceneIds[0], 'backend photo 1', 8000);
    await waitShareReady(A, 'photo 1 card ready');
    st = JSON.parse(await A.evalJS(`JSON.stringify((()=>{const s=findSession(shareState.date,shareState.sessionId);return {page,photo:s.samplePhotoId||'',photoAt:s.photoEditedAt||0,editedAt:s.editedAt||0,dataUrlLen:(shareState.dataUrl||'').length,sameAsDefault:shareState.dataUrl===window.__r4DefaultUrl,photoBar:document.querySelector('.sharePhotoBar').textContent.replace(/\\s+/g,' ')}})())`));
    assert.equal(st.photo, sceneIds[0]);
    assert.ok(st.photoAt > 0 && st.editedAt >= st.photoAt);
    assert.equal(st.sameAsDefault, false, 'photo poster differs from default');
    assert.ok(st.photoBar.includes('已叠加练后照片'));
    await shareButtonsHit(A, 'share photo 1');
    const photoAt1 = st.photoAt;

    // Change to scene 2 -> sync.
    await pickScene(A, 1, 'change photo 2');
    await A.waitExpr(`findSession(shareState.date,shareState.sessionId).samplePhotoId===${JSON.stringify(sceneIds[1])} && page==='shareCard'`, 'photo 2 locally set');
    await sleep(1500);
    await A.forceSync('photo 2 sync');
    await waitFor(() => backend.record.state?.blank?.days?.[d]?.sessions?.find(s => s.id === 'sess-photo')?.samplePhotoId === sceneIds[1], 'backend photo 2', 8000);
    await waitShareReady(A, 'photo 2 card ready');
    st = JSON.parse(await A.evalJS(`JSON.stringify((()=>{const s=findSession(shareState.date,shareState.sessionId);return {page,photo:s.samplePhotoId||'',photoAt:s.photoEditedAt||0,editedAt:s.editedAt||0,dataUrlLen:(shareState.dataUrl||'').length,sameAsDefault:shareState.dataUrl===window.__r4DefaultUrl,photoBar:document.querySelector('.sharePhotoBar').textContent.replace(/\\s+/g,' ')}})())`));
    assert.equal(st.photo, sceneIds[1]);
    assert.ok(st.photoAt > photoAt1, 'photoEditedAt advances on change');
    assert.equal(st.sameAsDefault, false, 'second photo poster differs from default');
    await shareButtonsHit(A, 'share photo 2');
    const photoAt2 = st.photoAt;

    // Reset default visual -> explicit empty photo must win sync and stay cleared after wait + sync.
    await A.clickAny('[data-a="clearSharePhoto"]', 'reset default visual');
    await A.waitExpr(`findSession(shareState.date,shareState.sessionId).samplePhotoId==='' && page==='shareCard' && !!shareState`, 'photo cleared locally');
    st = JSON.parse(await A.evalJS(`JSON.stringify((()=>{const s=findSession(shareState.date,shareState.sessionId);return {page,photo:s.samplePhotoId||'',photoAt:s.photoEditedAt||0,editedAt:s.editedAt||0,dataUrlLen:(shareState.dataUrl||'').length,photoBar:document.querySelector('.sharePhotoBar').textContent.replace(/\\s+/g,' '),text:document.querySelector('#app').textContent.replace(/\\s+/g,' ')}})())`));
    assert.equal(st.photo, '');
    assert.ok(st.photoAt > photoAt2, 'clear writes newer photoEditedAt');
    assert.ok(st.editedAt >= st.photoAt);
    assert.equal(st.dataUrlLen, defaultLen, 'cleared card rerenders default poster immediately');
    assert.ok(st.photoBar.includes('选择练后照片') && !st.photoBar.includes('已叠加'));
    assert.ok(!st.text.includes('请从练后收尾页或记录页训练详情进入练后分享卡片'));
    await shareButtonsHit(A, 'share cleared immediately');
    const clearAt = st.photoAt;
    await sleep(1600);
    await A.forceSync('clear photo sync');
    await sleep(250);
    await waitFor(() => backend.record.state?.blank?.days?.[d]?.sessions?.find(s => s.id === 'sess-photo')?.samplePhotoId === '', 'backend photo cleared', 8000);
    const remoteCleared = backend.record.state.blank.days[d].sessions.find(s => s.id === 'sess-photo');
    assert.equal(remoteCleared.samplePhotoId, '', 'backend samplePhotoId empty after clear sync');
    assert.ok((Number(remoteCleared.photoEditedAt) || 0) >= clearAt, 'backend stores newer photoEditedAt');
    st = JSON.parse(await A.evalJS(`JSON.stringify((()=>{const s=findSession(shareState.date,shareState.sessionId);return {page,photo:s.samplePhotoId||'',photoAt:s.photoEditedAt||0,dataUrlLen:(shareState.dataUrl||'').length,photoBar:document.querySelector('.sharePhotoBar').textContent.replace(/\\s+/g,' '),shareState:!!shareState,origin:shareState?.origin,emptyText:document.querySelector('#app').textContent.includes('请从练后收尾页或记录页训练详情进入练后分享卡片')}})())`));
    assert.equal(st.page, 'shareCard');
    assert.equal(st.shareState, true);
    assert.equal(st.origin, 'history');
    assert.equal(st.photo, '', 'local photo stays cleared after sync (no remote backfill)');
    assert.ok(st.photoAt >= clearAt);
    assert.equal(st.dataUrlLen, defaultLen, 'default poster stays after sync');
    assert.ok(st.photoBar.includes('选择练后照片') && !st.photoBar.includes('已叠加'));
    assert.equal(st.emptyText, false);
    await shareButtonsHit(A, 'share after clear sync');
    await A.screenshot('r4-share-photo-cleared-after-sync-360x475.png');

    // Refresh A and verify local + share card default remain cleared.
    await A.cdp.send('Page.reload', { ignoreCache: true });
    await A.waitExpr(A.bootExpr, 'photo reload boot');
    await A.waitExpr(`syncInitialized`, 'photo reload sync init');
    await A.forceSync('photo reload pull');
    await sleep(200);
    let reloaded = JSON.parse(await A.evalJS(`JSON.stringify((()=>{const s=findSession(${JSON.stringify(d)},'sess-photo');return {photo:s?.samplePhotoId||'',photoAt:s?.photoEditedAt||0,editedAt:s?.editedAt||0}})())`));
    assert.equal(reloaded.photo, '', 'refresh keeps photo cleared');
    assert.ok(reloaded.photoAt >= clearAt);
    await openShareViaEval(A, d, 'sess-photo');
    st = JSON.parse(await A.evalJS(`JSON.stringify({dataUrlLen:(shareState.dataUrl||'').length,photoBar:document.querySelector('.sharePhotoBar').textContent.replace(/\\s+/g,' '),emptyText:document.querySelector('#app').textContent.includes('请从练后收尾页或记录页训练详情进入练后分享卡片')})`));
    assert.equal(st.dataUrlLen, defaultLen);
    assert.ok(st.photoBar.includes('选择练后照片') && !st.photoBar.includes('已叠加'));
    assert.equal(st.emptyText, false);
    await shareButtonsHit(A, 'refreshed share cleared');

    // Second device B pulls remote cleared state and renders default poster.
    const B = await ensureB();
    await B.setVp(360, 475);
    await B.resetPage({ sync: true });
    await initSync(B, 'photo second device');
    await B.forceSync('photo second device pull');
    await B.waitExpr(`!!findSession(${JSON.stringify(d)},'sess-photo')`, 'second device has session');
    let bState = JSON.parse(await B.evalJS(`JSON.stringify((()=>{const s=findSession(${JSON.stringify(d)},'sess-photo');return {photo:s.samplePhotoId||'',photoAt:s.photoEditedAt||0}})())`));
    assert.equal(bState.photo, '', 'second device sees cleared photo');
    assert.ok(bState.photoAt >= clearAt);
    await openShareViaEval(B, d, 'sess-photo');
    bState = JSON.parse(await B.evalJS(`JSON.stringify({dataUrlLen:(shareState.dataUrl||'').length,photoBar:document.querySelector('.sharePhotoBar').textContent.replace(/\\s+/g,' '),emptyText:document.querySelector('#app').textContent.includes('请从练后收尾页或记录页训练详情进入练后分享卡片')})`));
    assert.equal(bState.dataUrlLen, defaultLen);
    assert.ok(bState.photoBar.includes('选择练后照片') && !bState.photoBar.includes('已叠加'));
    assert.equal(bState.emptyText, false);
    await shareButtonsHit(B, 'second device share cleared');

    // Summary page photo picker: select -> sync -> reset -> sync stays cleared.
    await A.evalJS(`shareState=null;summaryInfo=buildSummaryInfo(${JSON.stringify(d)},'sess-photo');selected=${JSON.stringify(d)};go('summary');true`);
    await A.waitExpr(`page==='summary' && document.querySelector('#app').textContent.includes('训练已完成')`, 'summary page open for photo test');
    await A.clickAny('[data-a="pickSamplePhoto"]', 'summary open photo picker');
    await A.waitExpr(`$('#dlg').open && document.querySelectorAll('.sceneOpt').length>1`, 'summary photo picker open');
    await A.clickAny('.sceneOpt:nth-child(1)', 'summary choose photo');
    await A.waitExpr(`findSession(${JSON.stringify(d)},'sess-photo').samplePhotoId===${JSON.stringify(sceneIds[0])} && page==='summary'`, 'summary photo selected');
    await sleep(1500);
    await A.forceSync('summary photo sync');
    await waitFor(() => backend.record.state?.blank?.days?.[d]?.sessions?.find(s => s.id === 'sess-photo')?.samplePhotoId === sceneIds[0], 'backend summary photo', 8000);
    let sumState = JSON.parse(await A.evalJS(`JSON.stringify((()=>{const s=findSession(${JSON.stringify(d)},'sess-photo');return {photo:s.samplePhotoId||'',photoAt:s.photoEditedAt||0,page,row:document.querySelector('.photoToggleRow')?.textContent.replace(/\\s+/g,' ')||''}})())`));
    assert.equal(sumState.photo, sceneIds[0]);
    assert.ok(sumState.row.includes('已叠加到分享卡片'));
    const summaryPhotoAt = sumState.photoAt;
    await A.clickAny('[data-a="pickSamplePhoto"]', 'summary reopen photo picker');
    await A.waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="attachSamplePhoto"].quiet')`, 'summary picker reset button available');
    await A.clickAny('#dlg [data-a="attachSamplePhoto"].quiet', 'summary reset default visual');
    await A.waitExpr(`findSession(${JSON.stringify(d)},'sess-photo').samplePhotoId==='' && page==='summary'`, 'summary photo cleared locally');
    sumState = JSON.parse(await A.evalJS(`JSON.stringify((()=>{const s=findSession(${JSON.stringify(d)},'sess-photo');return {photo:s.samplePhotoId||'',photoAt:s.photoEditedAt||0,editedAt:s.editedAt||0,page,summaryText:document.querySelector('#app').textContent.replace(/\\s+/g,' ')}})())`));
    assert.equal(sumState.photo, '');
    assert.ok(sumState.photoAt > summaryPhotoAt, 'summary reset advances photoEditedAt');
    assert.ok(sumState.editedAt >= sumState.photoAt);
    assert.ok(sumState.summaryText.includes('选择练后照片') && !sumState.summaryText.includes('已叠加到分享卡片'));
    const summaryClearAt = sumState.photoAt;
    await sleep(1500);
    await A.forceSync('summary clear photo sync');
    await waitFor(() => backend.record.state?.blank?.days?.[d]?.sessions?.find(s => s.id === 'sess-photo')?.samplePhotoId === '', 'backend summary photo cleared', 8000);
    sumState = JSON.parse(await A.evalJS(`JSON.stringify((()=>{const s=findSession(${JSON.stringify(d)},'sess-photo');return {photo:s.samplePhotoId||'',photoAt:s.photoEditedAt||0,page,summaryText:document.querySelector('#app').textContent.replace(/\\s+/g,' ')}})())`));
    assert.equal(sumState.photo, '', 'summary picker clear survives sync');
    assert.ok(sumState.photoAt >= summaryClearAt);
    assert.equal(sumState.page, 'summary');
    assert.ok(sumState.summaryText.includes('选择练后照片') && !sumState.summaryText.includes('已叠加到分享卡片'));
    await A.screenshot('r4-summary-photo-cleared-after-sync-360x475.png');
    console.log('ok - R4-NEW-P1-1 share select/change/reset and summary picker reset persist cleared through sync, refresh and second device');
  }

  try {
    await A.cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', platform: 'Linux armv8l' });
    await A.setVp(360, 475);
    await A.resetPage();
    await r4PhotoOpsScenario();
    collectErrors();
    assert.deepEqual(pageErrors, [], 'browser reported runtime errors: ' + pageErrors.join(' | '));
    console.log('\nAll round4 real-browser checks passed (360x475, sync enabled, fake backend, second device).');
  } finally {
    if (browserB) await browserB.close();
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

await main();

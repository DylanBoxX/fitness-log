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
const evidenceDir = path.join(repoRoot, 'qa', 'ux-round2', 'evidence');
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
    '.svg': 'image/svg+xml', '.png': 'image/png'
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
  const { cdp, evalJS, pageErrors, setOffline, screenshot } = browser;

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
  const seedWorkout = async ({ flyGroups = 4, benchGroups = 2, skipWarmup = true } = {}) => {
    return JSON.parse(await evalJS(`JSON.stringify((()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let b=db.blank;
      b.plans[0]=[['绳索飞鸟','胸',${flyGroups},12,'cable_chest_fly','slot-fly'],['杠铃卧推','胸',${benchGroups},8,'barbell_bench_press','slot-bench']];
      b.displayNames={...(b.displayNames||{}),cable_chest_fly:'绳索飞鸟'};
      db.blank=normalizeSpace(b,false);saveLocalOnly();
      newDraft(0,today(),false);${skipWarmup ? `handle('skipWarmup');` : ''}render();
      return {slots:S().draft.ex.map(r=>r[5])};
    })())`));
  };
  const logCurrent = async () => {
    await waitFor(async () => { try { return await evalJS(`Date.now() >= (Number(lock)||0)`); } catch { return false; } }, 'log unlock', 2500);
    await clickAny('.trainPrimaryBtn[data-a="log"]', 'log set');
    await sleep(80);
  };
  const skipRest = async () => {
    const has = await evalJS(`!!S().draft?.deadline`);
    if (!has) return;
    const sel = await evalJS(`(()=>{const el=[...document.querySelectorAll('[data-a="skip"]')].find(e=>{const r=e.getBoundingClientRect(),cs=getComputedStyle(e);return r.width>0&&r.height>0&&cs.display!=='none'&&cs.visibility!=='hidden'});if(!el)return '';el.dataset.uxSkip='1';return '[data-ux-skip="1"]';})()`);
    assert.ok(sel, 'skip rest control visible');
    await clickAny(sel, 'skip rest');
    await evalJS(`(()=>{const el=document.querySelector('[data-ux-skip="1"]');if(el)delete el.dataset.uxSkip;return true})()`);
    await sleep(80);
  };
  const swipeRowDelete = async (selector) => {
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

  async function sharePhotoScenario(vp) {
    await resetPage();
    await evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let sp=db.blank,t=Date.now()-600000;
      const sets=[];
      for(let i=0;i<2;i++)sets.push({id:'share-r2-'+i,exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t+i*60000,rest:{startedAt:t+i*60000,plannedSeconds:90,addedSeconds:0,actualSeconds:90,skipped:false,reason:i===1?'finish':'natural',endedAt:t+i*60000+90000}});
      sp.days[today()]={sessions:[{id:'share-r2',kind:0,startedAt:t,completedAt:t+540000,durationSeconds:540,sets,notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();openShareCard('history',today(),'share-r2');window.scrollTo(0,0);return true;
    })()`);
    await waitExpr(`page==='shareCard' && document.querySelector('#shareCardImg')?.complete && document.querySelector('#shareCardImg')?.naturalWidth>0`, 'share preview ready');
    await sleep(150);
    const measureShare = async () => JSON.parse(await evalJS(`JSON.stringify((()=>{
      window.scrollTo(0,0);
      const r=el=>{const x=el?.getBoundingClientRect();return x?{left:x.left,top:x.top,right:x.right,bottom:x.bottom,width:x.width,height:x.height}:null};
      const info=sel=>{
        const el=document.querySelector(sel);if(!el)return null;
        const b=r(el),hit=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);
        const cs=getComputedStyle(el);
        return {sel,rect:b,display:cs.display,visibility:cs.visibility,disabled:!!el.disabled,
          inViewport:b.top>=-0.5&&b.left>=-0.5&&b.bottom<=innerHeight+0.5&&b.right<=innerWidth+0.5,
          hit:!!hit&&(hit===el||el.contains(hit)),hitTag:hit?hit.tagName+'.'+hit.className:null};
      };
      return {
        vw:innerWidth,vh:innerHeight,scrollHeight:document.documentElement.scrollHeight,
        photoBar:r(document.querySelector('.sharePhotoBar')),actions:r(document.querySelector('.shareActions')),
        pick:info('[data-a="pickSamplePhoto"]'),clear:info('[data-a="clearSharePhoto"]'),
        save:info('#saveCardImgBtn'),share:info('#shareCardNativeBtn'),done:info('.shareDoneBtn')
      };
    })())`));
    const overlaps = (a, b) => !!a && !!b && !(a.right <= b.left + 0.5 || a.left >= b.right - 0.5 || a.bottom <= b.top + 0.5 || a.top >= b.bottom - 0.5);
    const hitAfterScroll = async sel => JSON.parse(await evalJS(`JSON.stringify((()=>{
      const el=document.querySelector(${JSON.stringify(sel)});if(!el)return {ok:false};
      el.scrollIntoView({block:'center',inline:'nearest'});
      const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
      return {ok:true,top:r.top,bottom:r.bottom,vh:innerHeight,hit:!!hit&&(hit===el||el.contains(hit))};
    })())`));
    for (const phase of ['no-photo', 'with-photo']) {
      if (phase === 'with-photo') {
        await evalJS(`(()=>{const s=sessions(today())[0];s.samplePhotoId=sampleScenes[0].id;render();window.scrollTo(0,0);return true})()`);
        await waitExpr(`document.querySelector('#shareCardImg')?.complete && document.querySelector('#shareCardImg')?.naturalWidth>0`, 'photo share preview ready');
        await sleep(160);
      }
      const geo = await measureShare();
      const photoButtons = [geo.pick, geo.clear].filter(Boolean);
      const actions = [geo.save, geo.share].filter(Boolean);
      for (const btn of [...photoButtons, ...actions]) {
        assert.ok(btn.display !== 'none' && btn.visibility !== 'hidden', `${vp.name} ${phase} ${btn.sel} displayed`);
      }
      assert.ok(geo.photoBar && geo.actions, `${vp.name} ${phase} share bars present`);
      assert.ok(geo.photoBar.bottom <= geo.actions.top + 0.5, `${vp.name} ${phase} photo bar bottom ${geo.photoBar.bottom} must sit above fixed actions top ${geo.actions.top}`);
      for (const btn of photoButtons) {
        assert.equal(btn.inViewport, true, `${vp.name} ${phase} ${btn.sel} should be visible on first screen (${JSON.stringify(btn.rect)} vh=${geo.vh})`);
        assert.equal(btn.hit, true, `${vp.name} ${phase} ${btn.sel} center must be hittable (${JSON.stringify(btn)})`);
        assert.ok(!overlaps(btn.rect, geo.actions), `${vp.name} ${phase} ${btn.sel} must not overlap share actions`);
      }
      for (const btn of actions) {
        if (vp.h <= 680) {
          assert.equal(btn.inViewport, true, `${vp.name} ${phase} ${btn.sel} should be visible on first screen (${JSON.stringify(btn.rect)} vh=${geo.vh})`);
          assert.equal(btn.hit, true, `${vp.name} ${phase} ${btn.sel} center must be hittable (${JSON.stringify(btn)})`);
        } else if (!btn.inViewport || !btn.hit) {
          const scrolled = await hitAfterScroll(btn.sel);
          assert.equal(scrolled.hit, true, `${vp.name} ${phase} ${btn.sel} should be reachable after normal page scroll`);
        } else {
          assert.equal(btn.hit, true, `${vp.name} ${phase} ${btn.sel} center must be hittable`);
        }
      }
      if (vp.name === '360x475') {
        await evalJS(`window.scrollTo(0,0);true`);
        await sleep(60);
        await screenshot(`share-${phase}-360x475.png`);
      }
    }
    console.log(`ok - ${vp.name} share page photo controls and save/share are visible, hittable and non-overlapping with/without photo`);
  }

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

  async function warmupHintScenario(vp) {
    await resetPage();
    await evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let sp=db.blank;sp.plans[0]=[['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench']];
      db.blank=normalizeSpace(sp,false);let done=dateObj(day(-2)).getTime()+6*3600000;
      db.blank.days[day(-2)]={sessions:[{id:'prev-w',kind:0,startedAt:done-700000,completedAt:done,durationSeconds:700,sets:[
        {id:'p1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:done-600000},
        {id:'p2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:done-500000}
      ],notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();newDraft(0,today(),false);render();
    })()`);
    await waitExpr(`!!document.querySelector('.warmupPrefillHint')`, 'warmup prefill hint');
    const hint = await evalJS(`document.querySelector('.warmupPrefillHint').textContent.trim()`);
    assert.ok(hint.includes('正式组已沿用上次成绩：40 kg × 8 次'), `warmup hint exact text: ${hint}`);
    assert.ok(hint.includes('共 2 组'));
    assert.ok(!hint.includes('× 8 × 8 次'), 'warmup hint must not duplicate reps: ' + hint);
    console.log(`ok - ${vp.name} warmup prefill hint shows load and reps once`);
  }

  async function lbMetricsScenario(vp) {
    await resetPage();
    await evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let sp=db.blank,t=dateObj(day(-1)).getTime()+6*3600000;sp.days={};
      const sets=[];
      for(let i=0;i<3;i++)sets.push({id:'lb'+i,exerciseId:'cable_pushdown',name:'绳索下压',muscle:'肱三头肌',mode:'raw',loadUnit:'lb',lb:35,w:lbToKg(35),r:10,loggedAt:t-500000+i*30000});
      sets.push({id:'side',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',plateScope:'perSide',side:'both',loadUnit:'lb',lb:25,w:lbToKg(25),r:10,loggedAt:t-300000});
      sp.days[day(-1)]={sessions:[{id:'lb-mix',kind:0,startedAt:t-900000,completedAt:t,durationSeconds:900,sets,notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();selected=day(-1);page='history';render();
    })()`);
    await waitExpr(`page==='history' && document.querySelector('#app').textContent.includes('590')`, 'history lb volume rendered');
    const info = JSON.parse(await evalJS(`JSON.stringify((()=>{
      const s=sessions(day(-1))[0];
      return {sessionVol:sessionMetrics(s).totalVolume,shareVol:shareCardMetrics(s).totalVolume,text:document.querySelector('#app').textContent.replace(/\\s+/g,' ')};
    })())`));
    assert.equal(info.sessionVol, 590);
    assert.equal(info.shareVol, 590);
    assert.equal(info.shareVol, info.sessionVol);
    assert.ok(info.text.includes('总量 590 kg'), 'history page shows rounded 590 kg total: ' + info.text.slice(0, 220));
    console.log(`ok - ${vp.name} lb mixed history and share card totals both 590 kg`);
  }

  async function replaceRestScenario(vp) {
    await resetPage();
    const seeded = await seedWorkout({ flyGroups: 2, benchGroups: 1 });
    const slotFly = seeded.slots[0];
    await logCurrent();
    await waitExpr(`S().draft.deadline>Date.now()`, 'rest active after set');
    await clickAny('#exerciseSettingsTrigger', 'open exercise settings while resting');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="replace"][data-v="${slotFly}"]')`, 'settings replace button');
    await clickAny(`#dlg [data-a="replace"][data-v="${slotFly}"]`, 'open replace picker');
    await waitExpr(`page==='library' && !!document.querySelector('button.librow[data-v="cable_face_pull"]')`, 'replace picker open');
    await clickAny('button.librow[data-v="cable_face_pull"]', 'select face pull');
    await waitExpr(`document.querySelector('button.librow[data-v="cable_face_pull"]')?.getAttribute('aria-pressed')==='true'`, 'face pull selected');
    await clickAny('#addSelected', 'add selected replacement');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="replaceScope"][data-v="once"]')`, 'replace scope sheet');
    await clickAny('#dlg [data-a="replaceScope"][data-v="once"]', 'replace this session only');
    await waitExpr(`page==='train' && S().draft.ex.some(r=>r[4]==='cable_face_pull') && !S().draft.deadline && !S().draft.activeSet`, 'replaced action and rest ended');
    const st = JSON.parse(await evalJS(`JSON.stringify((()=>{
      let d=S().draft,newRow=d.ex.find(r=>r[4]==='cable_face_pull');
      return {deadline:d.deadline||0,activeSet:d.activeSet||null,archived:d.archived.map(r=>r[5]),entries:(d.entries[${JSON.stringify(slotFly)}]||[]).length,newSlot:newRow?.[5],title:document.querySelector('.trainExTitle')?.textContent.trim(),hasRestHero:!!document.querySelector('.restHero'),hasOriginBtn:!!document.querySelector('[data-a="returnRestOrigin"]'),hasLogBtn:!!document.querySelector('.trainPrimaryBtn[data-a="log"]')};
    })())`));
    assert.equal(st.deadline, 0);
    assert.equal(st.activeSet, null);
    assert.deepEqual(st.archived, [slotFly]);
    assert.equal(st.entries, 1);
    assert.ok(st.title && st.title.includes('面拉'));
    assert.equal(st.hasRestHero, false, 'archived rest hero must not remain on train page');
    assert.equal(st.hasOriginBtn, false, 'origin button hidden when source not active');
    assert.equal(st.hasLogBtn, true, 'new current action can be logged immediately');
    const newSlot = await evalJS(`S().draft.ex.find(r=>r[4]==='cable_face_pull')[5]`);
    await logCurrent();
    await waitExpr(`(S().draft.entries[${JSON.stringify(newSlot)}]||[]).length===1`, 'replacement action logs normally');
    console.log(`ok - ${vp.name} replacing the resting action ends rest and current action is immediately operable`);
  }

  async function commonPlanRestoreScenario(vp) {
    await resetPage();
    await evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let b=db.blank;b.plans[0]=[['绳索飞鸟','胸',2,12,'cable_chest_fly','plan-fly'],['杠铃卧推','胸',3,8,'barbell_bench_press','plan-bench']];
      b.displayNames={...(b.displayNames||{}),cable_chest_fly:'绳索飞鸟'};db.blank=normalizeSpace(b,false);let done=dateObj(day(-2)).getTime()+6*3600000;
      db.blank.days[day(-2)]={sessions:[{id:'prev-only-bench',kind:0,startedAt:done-1800000,completedAt:done,durationSeconds:1800,sets:[
        {id:'p1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:done-1700000}
      ],notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();newDraft(0,today(),false);handle('skipWarmup');render();
    })()`);
    await waitExpr(`!!document.querySelector('.planDiffNotice')`, 'plan diff notice with target mismatch');
    const notice = await evalJS(`document.querySelector('.planDiffNotice').textContent.replace(/\\s+/g,' ').trim()`);
    assert.ok(notice.includes('已沿用上次训练动作，与常用计划不同'));
    assert.ok(notice.includes('缺少 绳索飞鸟'));
    assert.ok(notice.includes('目标组次不同'), 'notice includes target group/reps mismatch: ' + notice);
    await logCurrent();
    await waitExpr(`$('#dlg').open && S().draft.allDonePrompted===true`, 'finish confirm after logged seeded set');
    await clickAny('#dlg [data-a="close"]', 'close finish confirm');
    await waitExpr(`!$('#dlg').open`, 'finish confirm closed');
    await clickAny('.planDiffNotice [data-a="restoreCommonPlanActions"]', 'restore common plan actions');
    await waitExpr(`S().draft.ex.length===2 && !document.querySelector('.planDiffNotice')`, 'common plan restored and notice gone');
    const st = JSON.parse(await evalJS(`JSON.stringify((()=>{
      let d=S().draft,fly=d.ex.find(r=>r[4]==='cable_chest_fly'),bench=d.ex.find(r=>r[4]==='barbell_bench_press');
      let rows=ensureSetRows(d,bench);
      return {ex:d.ex.map(r=>r[4]),flyTarget:fly?.[2],flyReps:fly?.[3],benchTarget:bench?.[2],benchReps:bench?.[3],formal:formalRowCount(rows),done:rows.filter(r=>r.done).length,entries:d.entries[bench[5]].length,toast:document.querySelector('#live').textContent.trim()};
    })())`));
    assert.deepEqual(st.ex, ['cable_chest_fly', 'barbell_bench_press']);
    assert.equal(st.flyTarget, 2);
    assert.equal(st.flyReps, 12);
    assert.equal(st.benchTarget, 3);
    assert.equal(st.benchReps, 8);
    assert.equal(st.formal, 3);
    assert.equal(st.done, 1, 'logged set kept done');
    assert.equal(st.entries, 1);
    assert.ok(st.toast.includes('已恢复常用计划动作'));
    console.log(`ok - ${vp.name} restore common plan aligns target groups/reps and preserves logged progress`);
  }

  async function finishDoubleClickScenario(vp) {
    await resetPage();
    await seedWorkout({ flyGroups: 2, benchGroups: 1 });
    await logCurrent();
    await clickAny('.trainTopActions [data-a="finish"]', 'finish training');
    await waitExpr(`$('#dlg').open && $('#dlg').textContent.includes('继续训练')`, 'finish confirm open');
    await clickAny('#dlg [data-a="close"]', 'continue training');
    await waitExpr(`!$('#dlg').open`, 'finish dialog closed');
    const pos = JSON.parse(await evalJS(`(()=>{const b=document.querySelector('.trainTopActions [data-a="finish"]'),r=b.getBoundingClientRect();return JSON.stringify({x:r.left+r.width/2,y:r.top+r.height/2})})()`));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    await sleep(70);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    await sleep(220);
    let st = JSON.parse(await evalJS(`JSON.stringify({open:$('#dlg').open,text:$('#dlg').textContent.replace(/\\s+/g,' ').trim(),page})`));
    assert.equal(st.open, true, 'rapid double click on finish must keep confirm dialog open');
    assert.ok(st.text.includes('结束本次训练？'));
    await clickAny('#dlg [data-a="close"]', 'continue after double click');
    await waitExpr(`!$('#dlg').open`, 'dialog closed after continue');
    await clickAny('.trainTopActions [data-a="finish"]', 'reopen finish');
    await waitExpr(`$('#dlg').open && $('#dlg').textContent.includes('结束本次训练？')`, 'finish reopen');
    await sleep(400);
    await evalJS(`(()=>{$('#dlg').click();return true})()`);
    await sleep(100);
    assert.equal(await evalJS(`$('#dlg').open`), true, 'synthetic backdrop click without pointerdown keeps dialog open');
    const backdrop = JSON.parse(await evalJS(`(()=>{const d=$('#dlg');for(const [x,y] of [[8,8],[innerWidth/2,8],[innerWidth-8,8],[8,innerHeight/2]]){if(document.elementFromPoint(x,y)===d)return JSON.stringify({x,y,hit:true})}return JSON.stringify({hit:false})})()`));
    assert.equal(backdrop.hit, true, 'backdrop point hits dialog');
    await clickAt(backdrop.x, backdrop.y);
    await sleep(150);
    assert.equal(await evalJS(`$('#dlg').open`), false, 'real backdrop press+click closes dialog after guard window');
    console.log(`ok - ${vp.name} double-click finish keeps confirm modal; backdrop requires pointerdown after guard`);
  }

  async function rotationScenario(vp) {
    await resetPage();
    await evalJS(`(()=>{S().order=[0,1,2];S().pos=0;saveLocalOnly();render();openRotationSheet();return true})()`);
    await waitExpr(`$('#dlg').open && !!document.querySelector('#rotationSortList')`, 'rotation sheet open');
    const initial = JSON.parse(await evalJS(`JSON.stringify((()=>{
      const disabled=[...document.querySelectorAll('.rotAddRow button[disabled]')].map(b=>b.textContent.trim());
      const add=[...document.querySelectorAll('.rotAddRow [data-a="rotAdd"]')].map(b=>({v:b.dataset.v,text:b.textContent.trim(),disabled:!!b.disabled}));
      return {order:S().order,disabled,add};
    })())`));
    assert.deepEqual(initial.order, [0, 1, 2]);
    assert.deepEqual(initial.disabled, ['已含 推日', '已含 拉日', '已含 腿日']);
    assert.equal(initial.add.length, 1);
    assert.equal(initial.add[0].v, '3');
    assert.ok(initial.add[0].text.includes('休息日'));
    await clickAny('#dlg .rotAddRow [data-a="rotAdd"][data-v="3"]', 'add missing rest day');
    await waitExpr(`S().order.length===4 && S().order.includes(3) && $('#dlg').open && !document.querySelector('#dlg [data-a="rotAdd"]')`, 'rest day added with existing days disabled');
    let st = JSON.parse(await evalJS(`JSON.stringify({order:S().order,disabled:[...document.querySelectorAll('#dlg .rotAddRow button[disabled]')].map(b=>b.textContent.trim()),toast:document.querySelector('#live').textContent.trim()})`));
    assert.deepEqual(st.order, [0, 1, 2, 3]);
    assert.deepEqual(st.disabled, ['已含 推日', '已含 拉日', '已含 腿日', '已含 休息日']);
    assert.ok(st.toast.includes('已添加'));
    await evalJS(`handle('rotAdd','0');true`);
    await sleep(120);
    st = JSON.parse(await evalJS(`JSON.stringify({order:S().order,toast:document.querySelector('#live').textContent.trim()})`));
    assert.deepEqual(st.order, [0, 1, 2, 3], 'duplicate add does not append');
    assert.ok(st.toast.includes('已在循环中'));
    await evalJS(`orderCommit('rotation','0',['1','2','0','3']);true`);
    await waitExpr(`S().order.join(',')==='1,2,0,3' && $('#dlg').open && !!document.querySelector('#dlg [data-a="undoOrder"]')`, 'reordered rotation with undo');
    await clickAny('#dlg [data-a="undoOrder"]', 'undo rotation reorder');
    await waitExpr(`S().order.join(',')==='0,1,2,3' && $('#dlg').open && !!document.querySelector('#dlg [data-a="redoOrder"]')`, 'rotation undo restores order and sheet stays open');
    await clickAny('#dlg [data-a="redoOrder"]', 'redo rotation reorder');
    await waitExpr(`S().order.join(',')==='1,2,0,3' && $('#dlg').open && !!document.querySelector('#dlg [data-a="undoOrder"]')`, 'rotation redo restores reordered state');
    await evalJS(`executeUnifiedSwipeRemove('rotationDay','0');true`);
    await waitExpr(`S().order.join(',')==='2,0,3' && $('#dlg').open`, 'rotation day removed');
    await clickAny('#dlg [data-a="undoOrder"]', 'undo rotation removal');
    await waitExpr(`S().order.join(',')==='1,2,0,3'`, 'rotation removal undo restores exact order');
    await clickAny('#dlg [data-a="close"]', 'close rotation sheet');
    await waitExpr(`!$('#dlg').open`, 'rotation sheet closed');
    console.log(`ok - ${vp.name} rotation duplicate add blocked; reorder/remove undo and redo work in real sheet`);
  }

  async function replacePlanChainScenario(vp) {
    await resetPage();
    await evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let b=db.blank;b.plans[0]=[
        ['杠铃卧推','胸',4,8,'barbell_bench_press','plan-bench'],
        ['上斜哑铃卧推','胸',3,10,'incline_dumbbell_press','plan-incline'],
        ['哑铃肩推','肩',3,10,'dumbbell_shoulder_press','plan-shoulder'],
        ['绳索下压','肱三头肌',3,12,'cable_pushdown','plan-pushdown']
      ];db.blank=normalizeSpace(b,false);saveLocalOnly();newDraft(0,today(),false);handle('skipWarmup');render();
    })()`);
    const slot = await evalJS(`S().draft.ex[0][5]`);
    await clickAny('#exerciseSettingsTrigger', 'open settings for chain replace');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="replace"][data-v="${slot}"]')`, 'replace button');
    await clickAny(`#dlg [data-a="replace"][data-v="${slot}"]`, 'open picker for chain replace');
    await waitExpr(`page==='library' && !!document.querySelector('button.librow[data-v="cable_chest_fly"]')`, 'picker first');
    await clickAny('button.librow[data-v="cable_chest_fly"]', 'pick cable chest fly');
    await waitExpr(`document.querySelector('button.librow[data-v="cable_chest_fly"]')?.getAttribute('aria-pressed')==='true'`, 'chest fly selected');
    await clickAny('#addSelected', 'confirm chest fly');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="replaceScope"][data-v="once"]')`, 'scope once');
    await clickAny('#dlg [data-a="replaceScope"][data-v="once"]', 'replace once');
    await waitExpr(`page==='train' && S().draft.ex[0]?.[4]==='cable_chest_fly'`, 'first replacement applied');
    const slot2 = await evalJS(`S().draft.ex[0][5]`);
    const afterFirst = JSON.parse(await evalJS(`JSON.stringify({ex:S().draft.ex.map(r=>r[4]),plan:S().plans[0].map(r=>r[4]),map:S().draft.replacedFrom?.[${JSON.stringify(slot2)}]||null})`) );
    assert.equal(afterFirst.ex[0], 'cable_chest_fly');
    assert.deepEqual(afterFirst.plan, ['barbell_bench_press', 'incline_dumbbell_press', 'dumbbell_shoulder_press', 'cable_pushdown']);
    assert.equal(afterFirst.map?.planSlot, 'plan-bench');
    await clickAny('#exerciseSettingsTrigger', 'open settings after once replace');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="replace"][data-v="${slot2}"]')`, 'second replace button');
    await clickAny(`#dlg [data-a="replace"][data-v="${slot2}"]`, 'open picker for second replace');
    await waitExpr(`page==='library' && !!document.querySelector('button.librow[data-v="cable_face_pull"]')`, 'picker second');
    await clickAny('button.librow[data-v="cable_face_pull"]', 'pick face pull');
    await waitExpr(`document.querySelector('button.librow[data-v="cable_face_pull"]')?.getAttribute('aria-pressed')==='true'`, 'face pull selected');
    await clickAny('#addSelected', 'confirm face pull');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="replaceScope"][data-v="sync"]')`, 'scope sync');
    await clickAny('#dlg [data-a="replaceScope"][data-v="sync"]', 'replace and sync plan');
    await waitExpr(`page==='train' && S().draft.ex[0]?.[4]==='cable_face_pull'`, 'second replacement applied');
    const final = JSON.parse(await evalJS(`JSON.stringify({ex:S().draft.ex.map(r=>r[4]),plan:S().plans[0].map(r=>({id:r[4],slot:r[5]})),toast:document.querySelector('#live').textContent.trim(),map:S().draft.replacedFrom?.[S().draft.ex[0][5]]||null})`));
    assert.equal(final.ex[0], 'cable_face_pull');
    assert.equal(final.plan.length, 4, 'common plan length stays 4, no appended 5th item');
    assert.equal(final.plan[0].id, 'cable_face_pull');
    assert.equal(final.plan[0].slot, 'plan-bench');
    assert.equal(final.map?.planSlot, 'plan-bench');
    assert.ok(final.toast.includes('已替换并同步更新常用计划'), 'sync toast reflects successful plan update: ' + final.toast);
    console.log(`ok - ${vp.name} once-replace then sync plan replaces mapped plan slot without length growth`);
  }

  async function conflictSyncScenario(vp) {
    backend.reset();
    await resetPage({ sync: true });
    await seedWorkout();
    await logCurrent();
    const daStart = await evalJS(`S().draft.startedAt`);
    const daEntry = await evalJS(`Object.values(S().draft.entries).flat()[0].id`);
    await evalJS(`localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();true`);
    await waitExpr(`syncInitialized`, 'conflict sync initialized');
    await waitFor(async () => { const d = backend.record.state?.blank?.draft; return !!(d && Object.values(d.entries || {}).flat().some(s => s.id === daEntry)); }, 'DA uploaded to fake backend', 12000);
    await forceSync('conflict baseline');
    const snapshot = backend.snapshot();
    const blank = structuredClone(snapshot.state.blank);
    const dbDraft = structuredClone(blank.draft);
    const remoteStart = Number(daStart) - 5000;
    const remoteSlot = 'remote-bench';
    dbDraft.startedAt = remoteStart;
    dbDraft.date = await evalJS(`day(-1)`);
    dbDraft.updatedAt = Number(dbDraft.updatedAt || Date.now()) - 1000;
    dbDraft.currentSlot = remoteSlot;
    dbDraft.ex = [['杠铃卧推', '胸', 2, 8, 'barbell_bench_press', remoteSlot]];
    dbDraft.entries = { [remoteSlot]: [{ id: 'remote-set', rowId: 'remote-row', slotId: remoteSlot, exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', loggedAt: Date.now() - 4000, groupNumber: 1, warmup: false, w: 40, r: 8, rest: null }] };
    dbDraft.setRows = { [remoteSlot]: [{ id: 'remote-row', warmup: false, w: 40, lb: null, pinLevel: null, r: 8, feel: '', done: true, loggedSetId: 'remote-set', touched: true }] };
    dbDraft.inputs = { [remoteSlot]: { w: 40, r: 8 } };
    dbDraft.activeRowIdx = { [remoteSlot]: 0 };
    dbDraft.archived = [];
    dbDraft.exNotes = {};
    delete dbDraft.removedSlots; delete dbDraft.archivedSlots; delete dbDraft.removedSetRowIds; delete dbDraft.removedEntryIds; delete dbDraft.conflictDrafts;
    blank.draft = dbDraft;
    blank.draftConflicts = [];
    delete blank.dismissedDraftConflictIds;
    backend.setRemote({ ...snapshot.state, blank }, snapshot.revision + 1);
    await evalJS(`syncMeta.localUpdatedAt=new Date(Date.now()+3000).toISOString();true`);
    await forceSync('conflict initial merge');
    let state = JSON.parse(await evalJS(`JSON.stringify((()=>{const d=S().draft;return {start:d.startedAt,entries:Object.values(d.entries).flat().map(s=>s.id),conflicts:(S().draftConflicts||[]).map(c=>({start:c.startedAt,ids:Object.values(c.entries).flat().map(s=>s.id)})),dismissed:S().dismissedDraftConflictIds||[],card:!!document.querySelector('#draftConflictCard'),cardText:document.querySelector('#draftConflictCard')?.textContent||''}})())`));
    assert.equal(state.start, daStart, 'DA stays active after sync against different remote startedAt');
    assert.deepEqual(state.entries, [daEntry]);
    assert.equal(state.conflicts.length, 1);
    assert.equal(state.conflicts[0].start, remoteStart);
    assert.deepEqual(state.conflicts[0].ids, ['remote-set']);
    assert.equal(state.dismissed.length, 0);
    assert.equal(state.card, true, 'conflict card visible in UI');
    assert.ok(JSON.stringify(backend.record.state.blank).includes('remote-set'), 'server stores DA + conflict DB');

    const checkState = async (activeStart, activeId, conflictStart, conflictId, label) => {
      const st = JSON.parse(await evalJS(`JSON.stringify((()=>{const d=S().draft;return {start:d.startedAt,entries:Object.values(d.entries).flat().map(s=>s.id),conflicts:(S().draftConflicts||[]).map(c=>({start:c.startedAt,ids:Object.values(c.entries).flat().map(s=>s.id)})),dismissed:S().dismissedDraftConflictIds||[]}})())`));
      assert.equal(st.start, activeStart, label + ': active draft');
      assert.ok(st.entries.includes(activeId), label + ': active entry');
      assert.equal(st.conflicts.length, 1, label + ': one conflict remains');
      assert.equal(st.conflicts[0].start, conflictStart, label + ': conflict start');
      assert.ok(st.conflicts[0].ids.includes(conflictId), label + ': conflict entry');
      assert.equal(st.dismissed.length, 0, label + ': no permanent dismissal after restore');
      const remoteJson = JSON.stringify(backend.record.state?.blank || {});
      assert.ok(remoteJson.includes(activeId) && remoteJson.includes(conflictId), label + ': server keeps both drafts');
    };
    await clickAny('#draftConflictCard [data-a="restoreDraftConflict"]', 'restore DB conflict');
    await waitExpr(`S().draft.startedAt===${remoteStart} && Object.values(S().draft.entries).flat().some(s=>s.id==='remote-set')`, 'DB restored active');
    await evalJS(`syncMeta.localUpdatedAt=new Date(Date.now()+3000).toISOString();true`);
    await forceSync('conflict sync after DB restore');
    await checkState(remoteStart, 'remote-set', daStart, daEntry, 'DA->DB');
    await clickAny('#draftConflictCard [data-a="restoreDraftConflict"]', 'restore DA conflict');
    await waitExpr(`S().draft.startedAt===${daStart} && Object.values(S().draft.entries).flat().some(s=>s.id===${JSON.stringify(daEntry)})`, 'DA restored active again');
    await evalJS(`syncMeta.localUpdatedAt=new Date(Date.now()+3000).toISOString();true`);
    await forceSync('conflict sync after DA restore');
    await checkState(daStart, daEntry, remoteStart, 'remote-set', 'DA->DB->DA');
    await clickAny('#draftConflictCard [data-a="restoreDraftConflict"]', 'restore DB second time');
    await waitExpr(`S().draft.startedAt===${remoteStart}`, 'DB active second time');
    await evalJS(`syncMeta.localUpdatedAt=new Date(Date.now()+3000).toISOString();true`);
    await forceSync('conflict sync second cycle');
    await checkState(remoteStart, 'remote-set', daStart, daEntry, 'second switch cycle');
    console.log(`ok - ${vp.name} conflict DA/DB switching with real fake-backend sync preserves both drafts`);
  }

  async function historySyncDeleteScenario(vp) {
    backend.reset();
    await resetPage({ sync: true });
    const info = JSON.parse(await evalJS(`JSON.stringify((()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let sp=db.blank;sp.days={};let t1=dateObj(day(-1)).getTime()+6*3600000,t2=dateObj(day(-2)).getTime()+6*3600000;
      sp.days[day(-1)]={sessions:[{id:'sess-h',kind:0,startedAt:t1-1200000,completedAt:t1,durationSeconds:1200,sets:[
        {id:'s1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t1-900000},
        {id:'s2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t1-600000},
        {id:'s3',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:50,r:12,loggedAt:t1-300000}
      ],notes:{},samplePhotoId:''}],photos:[]};
      sp.days[day(-2)]={sessions:[{id:'sess-whole',kind:0,startedAt:t2-600000,completedAt:t2,durationSeconds:600,sets:[
        {id:'w1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:50,r:10,loggedAt:t2-500000}
      ],notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();
      return {d1:day(-1),d2:day(-2)};
    })())`));
    await waitExpr(`syncInitialized`, 'history sync initialized');
    await waitFor(async () => { const sp = backend.record.state?.blank; return !!(sp && sp.days?.[info.d1]?.sessions?.length && sp.days?.[info.d2]?.sessions?.length); }, 'history baseline uploaded', 12000);
    await forceSync('history baseline');
    await evalJS(`selected=${JSON.stringify(info.d1)};page='history';render();executeUnifiedSwipeRemove('historySet',${JSON.stringify(info.d1 + '::sess-h::1')});true`);
    await waitExpr(`sessions(${JSON.stringify(info.d1)})[0].sets.length===2 && !!document.querySelector('.toastAct[data-a="undoHistorySetDelete"]')`, 'history set deleted with undo toast');
    const beforeSync = JSON.parse(await evalJS(`JSON.stringify((()=>{let s=sessions(${JSON.stringify(info.d1)})[0];return {ids:s.sets.map(x=>x.id),vol:sessionMetrics(s).totalVolume,selected,page}})())`));
    assert.deepEqual(beforeSync.ids, ['s1', 's3']);
    assert.equal(beforeSync.vol, 1080);
    await forceSync('history delete sync');
    let afterSync = JSON.parse(await evalJS(`JSON.stringify((()=>{let s=sessions(${JSON.stringify(info.d1)})[0];return {ids:s.sets.map(x=>x.id),vol:sessionMetrics(s).totalVolume,selected,page,tomb:(S().deletedSetKeys||[]).map(x=>x.key),toastVisible:!!document.querySelector('.toastAct[data-a="undoHistorySetDelete"]'),toast:$('#live').textContent.trim()}})())`));
    assert.deepEqual(afterSync.ids, ['s1', 's3'], 'deleted set stays deleted after sync');
    assert.equal(afterSync.vol, 1080);
    assert.equal(afterSync.selected, info.d1, 'selected past date preserved across sync apply');
    assert.equal(afterSync.page, 'history');
    assert.ok(afterSync.tomb.includes('sess-h::s2'));
    assert.equal(afterSync.toastVisible, true);
    let remote = backend.record.state?.blank || {};
    const remoteSets = ((remote.days?.[info.d1]?.sessions || []).find(s => s.id === 'sess-h')?.sets || []).map(s => s.id);
    assert.deepEqual(remoteSets, ['s1', 's3'], 'server has deleted set removed');
    assert.ok((remote.deletedSetKeys || []).some(x => x.key === 'sess-h::s2'));
    await clickAny('.toastAct[data-a="undoHistorySetDelete"]', 'undo synced history set delete');
    await waitExpr(`sessions(${JSON.stringify(info.d1)})[0].sets.length===3 && sessions(${JSON.stringify(info.d1)})[0].sets.map(x=>x.id).join(',')==='s1,s2,s3'`, 'deleted set restored in order');
    await forceSync('history undo sync');
    afterSync = JSON.parse(await evalJS(`JSON.stringify((()=>{let s=sessions(${JSON.stringify(info.d1)})[0];return {ids:s.sets.map(x=>x.id),vol:sessionMetrics(s).totalVolume,tomb:(S().deletedSetKeys||[]).length}})())`));
    assert.deepEqual(afterSync.ids, ['s1', 's2', 's3']);
    assert.equal(afterSync.vol, 1560);
    assert.equal(afterSync.tomb, 0);
    remote = backend.record.state?.blank || {};
    const remoteSets2 = ((remote.days?.[info.d1]?.sessions || []).find(s => s.id === 'sess-h')?.sets || []).map(s => s.id);
    assert.deepEqual(remoteSets2, ['s1', 's2', 's3'], 'undo restored set pushed to server without duplicates');
    assert.equal((remote.deletedSetKeys || []).length, 0);

    await evalJS(`selected=${JSON.stringify(info.d2)};page='history';render();executeUnifiedSwipeRemove('historySession',${JSON.stringify(info.d2 + '::sess-whole')});true`);
    await waitExpr(`sessions(${JSON.stringify(info.d2)}).length===0`, 'whole session deleted');
    await forceSync('whole session delete sync');
    afterSync = JSON.parse(await evalJS(`JSON.stringify({local:sessions(${JSON.stringify(info.d2)}).length,tomb:(S().deletedSessionIds||[]).map(x=>x.id),selected,page})`));
    assert.equal(afterSync.local, 0);
    assert.ok(afterSync.tomb.includes('sess-whole'));
    remote = backend.record.state?.blank || {};
    assert.equal((remote.days?.[info.d2]?.sessions || []).length, 0, 'server whole session removed');
    assert.ok((remote.deletedSessionIds || []).some(x => x.id === 'sess-whole'));
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitExpr(bootExpr, 'reload after synced history delete');
    await waitFor(async () => { try { return await evalJS('syncInitialized && !syncInFlight'); } catch { return false; } }, 'reload sync settle', 12000);
    await sleep(200);
    afterSync = JSON.parse(await evalJS(`JSON.stringify({d2:sessions(${JSON.stringify(info.d2)}).length,d1:sessions(${JSON.stringify(info.d1)})[0]?.sets?.length||0})`));
    assert.equal(afterSync.d2, 0, 'whole-session deletion persists after reload');
    assert.equal(afterSync.d1, 3, 'other history session remains intact after reload');
    console.log(`ok - ${vp.name} synced history delete/undo/idempotent and whole-session deletion persist with fake backend`);
  }

  async function historyEditSyncScenario(vp) {
    backend.reset();
    await resetPage({ sync: true });
    const info = JSON.parse(await evalJS(`JSON.stringify((()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let sp=db.blank;sp.days={};let t=dateObj(day(-2)).getTime()+6*3600000;
      sp.days[day(-2)]={sessions:[{id:'sess-edit',kind:0,startedAt:t-1200000,completedAt:t,durationSeconds:1200,sets:[
        {id:'e1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t-600000},
        {id:'e2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t-300000}
      ],notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();
      return {date:day(-2),today:today()};
    })())`));
    await waitExpr(`syncInitialized`, 'edit sync initialized');
    await waitFor(async () => { const sp = backend.record.state?.blank; return !!(sp?.days?.[info.date]?.sessions?.length); }, 'edit baseline uploaded', 12000);
    await forceSync('edit baseline');
    const remoteEditAt = Date.now() - 20000;
    const snap = backend.snapshot();
    const remoteBlank = structuredClone(snap.state.blank);
    const remoteSess = remoteBlank.days[info.date].sessions.find(s => s.id === 'sess-edit');
    remoteSess.sets[0] = { ...remoteSess.sets[0], w: 70, r: 9, feel: 'fail', editedAt: remoteEditAt };
    remoteSess.editedAt = remoteEditAt;
    backend.setRemote({ ...snap.state, blank: remoteBlank }, snap.revision + 1);
    await forceSync('edit pull A');
    let st = JSON.parse(await evalJS(`JSON.stringify((()=>{let s=sessions(${JSON.stringify(info.date)})[0];return {w:s.sets[0].w,r:s.sets[0].r,feel:s.sets[0].feel,editedAt:s.sets[0].editedAt||0}})())`));
    assert.equal(st.w, 70);
    assert.equal(st.r, 9);
    assert.equal(st.feel, 'fail');

    await setOffline(true);
    await evalJS(`window.dispatchEvent(new Event('offline'));true`);
    await evalJS(`handle('editHistorySet',${JSON.stringify(info.date + '::sess-edit::0')});true`);
    await waitExpr(`$('#dlg').open && !!document.querySelector('#histSetForm')`, 'history edit form open offline');
    await evalJS(`(()=>{const w=document.querySelector('#histEditW'),r=document.querySelector('#histEditR'),f=document.querySelector('#histEditFeel');w.value='65';r.value='9';f.value='just';return true})()`);
    await clickAny('#histSetForm button.prime', 'save offline history edit');
    await waitExpr(`sessions(${JSON.stringify(info.date)})[0].sets[0].w===65 && sessions(${JSON.stringify(info.date)})[0].sets[0].feel==='just'`, 'offline edit applied locally');
    st = JSON.parse(await evalJS(`JSON.stringify((()=>{let s=sessions(${JSON.stringify(info.date)})[0];return {w:s.sets[0].w,r:s.sets[0].r,feel:s.sets[0].feel,editedAt:s.sets[0].editedAt||0,vol:sessionMetrics(s).totalVolume}})())`));
    assert.equal(st.w, 65);
    assert.equal(st.r, 9);
    assert.equal(st.feel, 'just');
    assert.ok(st.editedAt > remoteEditAt);
    assert.equal(st.vol, 65 * 9 + 60 * 8);

    const snap2 = backend.snapshot();
    const remoteBlank2 = structuredClone(snap2.state.blank);
    remoteBlank2.days[info.today] = { sessions: [], photos: [], kg: 73.5 };
    backend.setRemote({ ...snap2.state, blank: remoteBlank2 }, snap2.revision + 1);

    await setOffline(false);
    await evalJS(`window.dispatchEvent(new Event('online'));true`);
    await evalJS(`syncMeta.localUpdatedAt=new Date(Date.now()+2000).toISOString();true`);
    await forceSync('edit offline merge');
    await sleep(200);
    st = JSON.parse(await evalJS(`JSON.stringify((()=>{let s=sessions(${JSON.stringify(info.date)})[0];return {w:s.sets[0].w,r:s.sets[0].r,feel:s.sets[0].feel,editedAt:s.sets[0].editedAt||0,vol:sessionMetrics(s).totalVolume,body:S().days[${JSON.stringify(info.today)}]?.kg}})())`));
    assert.equal(st.w, 65, 'offline edit survives sync despite newer remote unrelated update');
    assert.equal(st.r, 9);
    assert.equal(st.feel, 'just');
    assert.equal(st.vol, 65 * 9 + 60 * 8);
    assert.equal(st.body, 73.5, 'unrelated remote body change merged too');
    const remoteFinal = backend.record.state?.blank || {};
    const rs = remoteFinal.days?.[info.date]?.sessions?.find(s => s.id === 'sess-edit');
    assert.equal(rs?.sets?.[0]?.w, 65, 'merged edit pushed to server');
    assert.equal(rs?.sets?.[0]?.feel, 'just');
    assert.equal(remoteFinal.days?.[info.today]?.kg, 73.5, 'server keeps unrelated body change');
    console.log(`ok - ${vp.name} offline history edit merges against newer remote unrelated update via fake backend`);
  }

  async function quickNumScenario300() {
    await setVp(360, 300);
    await resetPage();
    await seedWorkout();
    await clickAny('#heroRepsTrigger', 'open reps quick input at 360x300');
    await waitExpr(`!!$('#quickNumForm')`, 'quick number sheet open');
    await sleep(120);
    const geo = JSON.parse(await evalJS(`JSON.stringify((()=>{
      const r=el=>{const x=document.querySelector(el)?.getBoundingClientRect();return x?{top:x.top,bottom:x.bottom,left:x.left,right:x.right,width:x.width,height:x.height}:null};
      const step=document.querySelector('.quickNumStepScroll');
      return {vh:innerHeight,input:r('#quickNumInput'),confirm:r('#quickNumConfirm'),cancel:r('.quickNumActions [data-a="close"]'),actions:r('.quickNumActions'),step:r('.quickNumStepScroll'),stepClient:step?.clientHeight,stepScroll:step?.scrollHeight,overflow:step?getComputedStyle(step).overflowY:null};
    })())`));
    assert.ok(geo.input && geo.input.top >= 0 && geo.input.bottom <= geo.vh + 0.5, 'quick input fully visible at 360x300');
    assert.ok(geo.confirm && geo.confirm.top >= 0 && geo.confirm.bottom <= geo.vh + 0.5, 'quick confirm fully visible at 360x300');
    assert.ok(geo.cancel && geo.cancel.top >= 0 && geo.cancel.bottom <= geo.vh + 0.5, 'quick cancel fully visible at 360x300');
    assert.equal(geo.overflow, 'auto', 'step grid area scrolls internally');
    assert.ok(geo.stepScroll > geo.stepClient, 'step grid overflows internally at 300px');
    await clickAny('.quickNumActions [data-a="close"]', 'cancel quick input');
    await waitExpr(`!$('#dlg').open`, 'quick input closes');
    console.log('ok - 360x300 quick number sheet: input + cancel/confirm visible and step area scrolls internally');
  }

  try {
    await cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', platform: 'Linux armv8l' });
    const VIEWPORTS = [{ name: '360x475', w: 360, h: 475 }, { name: '360x764', w: 360, h: 764 }, { name: '390x844', w: 390, h: 844 }];
    await setVp(360, 475);
    await resetPage();
    for (const vp of VIEWPORTS) {
      await setVp(vp.w, vp.h);
      await sharePhotoScenario(vp);
      await warmupHintScenario(vp);
      await lbMetricsScenario(vp);
      await replaceRestScenario(vp);
      await commonPlanRestoreScenario(vp);
      await finishDoubleClickScenario(vp);
      await rotationScenario(vp);
      await replacePlanChainScenario(vp);
    }
    await setVp(360, 475);
    await conflictSyncScenario({ name: '360x475' });
    await historySyncDeleteScenario({ name: '360x475' });
    await historyEditSyncScenario({ name: '360x475' });
    await quickNumScenario300();
    assert.deepEqual(pageErrors, [], 'browser reported runtime errors: ' + pageErrors.join(' | '));
    console.log('\nAll round2 real-browser checks passed for 360x475, 360x764, 390x844 and 360x300.');
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

await main();

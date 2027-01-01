import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const isBaseline = process.argv.includes('--baseline');
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const previewRoot = path.join(repoRoot, 'preview');
const evidenceDir = path.join(repoRoot, 'qa', 'phase1', 'evidence');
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
const VIEWPORTS = [
  { name: '360x475', width: 360, height: 475 },
  { name: '320x568', width: 320, height: 568 },
  { name: '390x844', width: 390, height: 844 }
];

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

async function waitFor(fn, label, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (err) { lastErr = err; }
    await sleep(60);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

function killTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    else proc.kill('SIGTERM');
  } catch {}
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
    req.on('data', c => chunks.push(c));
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
          sendJson(res, 200, {
            ok: true, exists: true, updatedAt: backend.record.updatedAt,
            revision: backend.record.revision, mutationId: backend.record.mutationId
          });
          return;
        }
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      if (url.pathname.startsWith('/api/desktop/')) {
        sendJson(res, 200, { ok: true, sandbox: true, exists: false, state: null, revision: 0 });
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
        if (!url.searchParams.has('desktop')) {
          html = html.replace('<head>', '<head>\n<script>window.__FITNESS_SELFHOST_ONLY__=true;</script>');
        }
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
    ws.addEventListener('close', () => { for (const e of this.pending.values()) e.reject(new Error('CDP socket closed')); this.pending.clear(); });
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

async function launchBrowser() {
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-phase1-browser-'));
  const proc = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-sync',
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank'
  ], { stdio: 'ignore' });
  const version = await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`); return r.ok ? r.json() : null; }, 'browser debug endpoint', 20000);
  assert.ok(version.webSocketDebuggerUrl);
  const target = await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`); return (await r.json()).find(p => p.type === 'page'); }, 'browser page target', 10000);
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('Network.enable');
  await cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', platform: 'Linux armv8l' });
  const pageErrors = [];
  cdp.on('Runtime.exceptionThrown', p => pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'page error'));

  const evalJS = async expression => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval failed') + '\n' + expression.slice(0, 260));
    return res.result.value;
  };
  const setVp = async (w, h) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: true, screenWidth: w, screenHeight: h });
    await sleep(100);
  };
  const waitExpr = (expr, label, timeoutMs = 10000) => waitFor(async () => evalJS(`Boolean(${expr})`), label, timeoutMs);

  const clickAt = async (x, y) => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const clickEl = async (selector, label) => {
    const box = await waitFor(async () => {
      const r = await evalJS(`(()=>{
        const el=document.querySelector(${JSON.stringify(selector)});
        if(!el)return null;
        el.scrollIntoView({block:'center',inline:'nearest'});
        const b=el.getBoundingClientRect();
        if(b.width<1||b.height<1)return null;
        return {x:b.left+b.width/2,y:b.top+b.height/2};
      })()`);
      return r;
    }, label || selector, 8000);
    await sleep(50);
    // Re-read after scroll; if occluded by #feedbackFab, nudge scroll so target clears it
    const pt = await evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      if(!el)return null;
      let b=el.getBoundingClientRect();
      let at=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);
      if(at&&at.closest('#feedbackFab')){window.scrollBy(0,90);b=el.getBoundingClientRect();}
      return {x:b.left+b.width/2,y:b.top+b.height/2};
    })()`);
    await clickAt(pt.x, pt.y);
    await sleep(90);
  };

  const swipeLeftRow = async (selector) => {
    const rect = await evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      if(!el)return null;
      el.scrollIntoView({block:'center'});
      const b=el.getBoundingClientRect();
      return {l:b.left,r:b.right,t:b.top,h:b.height,w:b.width};
    })()`);
    assert.ok(rect, `swipe row not found: ${selector}`);
    await sleep(50);
    const y = rect.t + rect.h / 2;
    const x1 = rect.r - 32, x2 = Math.max(rect.l + 16, rect.r - 160);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 6; i++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1 + (x2 - x1) * (i / 6), y, buttons: 1 });
      await sleep(16);
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y, button: 'left', clickCount: 1 });
    await sleep(140);
  };

  const longPressDrag = async (fromSel, toSel) => {
    const boxes = await evalJS(`(()=>{
      const a=document.querySelector(${JSON.stringify(fromSel)});
      const b=document.querySelector(${JSON.stringify(toSel)});
      if(!a||!b)return null;
      a.scrollIntoView({block:'center'});
      const ra=a.getBoundingClientRect(), rb=b.getBoundingClientRect();
      return {ax:ra.left+Math.min(80,ra.width*0.35), ay:ra.top+ra.height/2, bx:rb.left+Math.min(80,rb.width*0.35), by:rb.bottom-4};
    })()`);
    assert.ok(boxes, `drag targets not found: ${fromSel} -> ${toSel}`);
    await sleep(50);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: boxes.ax, y: boxes.ay });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: boxes.ax, y: boxes.ay, button: 'left', clickCount: 1 });
    await sleep(420); // > 320ms HOLD_DELAY_MS
    for (let i = 1; i <= 8; i++) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: boxes.ax + (boxes.bx - boxes.ax) * (i / 8),
        y: boxes.ay + (boxes.by - boxes.ay) * (i / 8),
        buttons: 1
      });
      await sleep(22);
    }
    await sleep(60);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: boxes.bx, y: boxes.by, button: 'left', clickCount: 1 });
    await sleep(140);
  };

  const screenshot = async (name, keepToast = false) => {
    if (!keepToast) await evalJS(`(()=>{const l=document.querySelector('#live');if(l)l.innerHTML='';window.scrollTo(0,0);return true})()`);
    await sleep(70);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const buf = Buffer.from(shot.data, 'base64');
    assert.ok(buf.length > 1000, `screenshot ${name} must be non-empty`);
    fs.writeFileSync(path.join(evidenceDir, name), buf);
    console.log(`ok - screenshot ${name} (${buf.length} bytes)`);
    return buf.length;
  };

  return {
    cdp, evalJS, setVp, waitExpr, clickAt, clickEl, swipeLeftRow, longPressDrag, screenshot, pageErrors,
    async close() {
      cdp.close();
      killTree(proc);
      await sleep(220);
      await fs.promises.rm(profileDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

const backend = createFakeBackend();
const { server, port } = await startServer(backend);
const baseUrl = `http://127.0.0.1:${port}/preview/index.html`;
const browser = await launchBrowser();
const browserMetrics = {
  mode: isBaseline ? 'v22-baseline' : 'phase1-final',
  recordedAt: new Date().toISOString()
};
const failures = [];
function recordCheck(name, ok, detail) {
  if (ok) console.log(`PASS [browser:${name}] ${detail || ''}`);
  else if (isBaseline) console.log(`BASELINE-DIFF [browser:${name}] ${detail || ''}`);
  else { console.error(`FAIL [browser:${name}] ${detail || ''}`); failures.push(`${name}: ${detail}`); }
}

async function seedCleanSpace(opts = {}) {
  const withHistory = !!opts.withHistory;
  const withSyncKey = !!opts.withSyncKey;
  await browser.evalJS(`try{localStorage.clear()}catch{}true`).catch(() => {});
  await browser.cdp.send('Page.navigate', { url: 'about:blank' });
  await sleep(60);
  await browser.cdp.send('Page.navigate', { url: baseUrl });
  await browser.waitExpr(`document.readyState==='complete' && typeof render==='function'`, 'app loaded');
  await browser.evalJS(`(()=>{
    localStorage.clear();
    ${withSyncKey ? `localStorage.setItem('training.selfhost.key.v1','qa-phase1-key');` : ''}
    db.mode='blank';db.guided=true;db.realStarted=true;
    db.blank=normalizeSpace(null,false);db.demo=null;
    let b=db.blank;
    b.plans[0]=[
      ['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench'],
      ['上斜哑铃卧推','胸',3,10,'incline_dumbbell_press','slot-incline'],
      ['绳索夹胸','胸',3,12,'cable_chest_fly','slot-fly']
    ];
    b.order=[0,1,2,3];b.pos=0;b.override=null;b.todayPlans={};b.draft=null;
    b.settings={...(b.settings||{}),feiCompanion:true};
    ${withHistory ? `
      const y=day(-2),t=dateObj(y).getTime()+18*3600000;
      b.days[y]={kg:72.4,cm:81,photos:[],sessions:[{
        id:'hist-seed-1',kind:0,startedAt:t-2400000,completedAt:t,durationSeconds:2400,
        sets:[
          {id:'hs1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:t-2200000},
          {id:'hs2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:t-2000000}
        ],
        notes:{barbell_bench_press:'稳'}
      }]};
    ` : ''}
    db.blank=normalizeSpace(b,false);
    saveLocalOnly();
    ${opts.hideUnlockCard ? `if(typeof syncMeta==='object'&&syncMeta){syncMeta.lastSyncedAt=new Date().toISOString()}localStorage.setItem('training.selfhost.key.v1','qa-phase1-key');` : ''}
    page='home';selected=today();
    render();
    return true;
  })()`);
  await sleep(120);
}

async function checkViewportFit(label) {
  return browser.evalJS(`(()=>{
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const primary = document.querySelector('.homeStartBtn, .trainPrimaryBtn, .trainRestPreviewBtn, .planAddBtn, [data-a="openShareCard"], .shareActionPair button.prime, [data-a="done"]');
    let primaryOk = true, primaryBox = null;
    if (primary) {
      const b = primary.getBoundingClientRect();
      primaryBox = { t: +b.top.toFixed(1), b: +b.bottom.toFixed(1), l: +b.left.toFixed(1), r: +b.right.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) };
      const inVp = b.width > 10 && b.height > 10 && b.top >= -1 && b.bottom <= window.innerHeight + 1 && b.left >= -1 && b.right <= window.innerWidth + 1;
      const at = inVp ? document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2) : null;
      primaryOk = inVp && !!at && (at === primary || primary.contains(at));
    }
    return { overflow, primaryOk, primaryBox, innerWidth: window.innerWidth, innerHeight: window.innerHeight, label: ${JSON.stringify(label)} };
  })()`);
}

try {
  // =========================================================================
  // 0. Baseline screenshots (v22 home & history at 360x475, connected state)
  // =========================================================================
  await browser.setVp(360, 475);
  await seedCleanSpace({ withHistory: true, withSyncKey: true });
  await browser.evalJS(`initSelfHostSync();true`);
  await browser.waitExpr(`syncInitialPullDone`, 'baseline sync connected');
  await browser.evalJS(`page='home';render();true`);
  await sleep(120);
  if (isBaseline) {
    await browser.screenshot('v22-baseline-home-360x475.png');
    await browser.evalJS(`selected=day(-2);recordTab='history';go('history');true`);
    await sleep(150);
    await browser.screenshot('v22-baseline-history-360x475.png');
    await browser.evalJS(`go('home');true`);
    await sleep(120);
  }

  // =========================================================================
  // 1. AC1.1 DOM check across Home, Train, Checklist, PlanEditor
  // =========================================================================
  await seedCleanSpace({ withHistory: true });
  const domAC11 = {};
  const scanLegacyDom = () => browser.evalJS(`({
    notice: document.querySelectorAll('#draftPlanNotice').length,
    restore: document.querySelectorAll('[data-a="restoreCommonPlanActions"]').length,
    promptTemplate: document.querySelectorAll('[data-a="promptTemplate"]').length
  })`);
  domAC11.homeNoDraft = await scanLegacyDom();
  await browser.evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(140);
  domAC11.train = await scanLegacyDom();
  await browser.clickEl('.trainTopBar [data-a="openTrainChecklist"]', 'open checklist');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#trainChecklistList')`, 'checklist open');
  domAC11.checklist = await scanLegacyDom();
  await browser.evalJS(`$('#dlg').close();go('home');true`);
  await sleep(120);
  domAC11.homeWithDraft = await scanLegacyDom();
  await browser.evalJS(`openPlanEditor(0);true`);
  await sleep(120);
  domAC11.planEditor = await scanLegacyDom();
  const ac11Total = Object.values(domAC11).reduce((s, o) => s + o.notice + o.restore + o.promptTemplate, 0);
  browserMetrics.ac1_1 = { domAC11, totalLegacyElements: ac11Total, pass: ac11Total === 0 };
  recordCheck('AC1.1', ac11Total === 0, `totalLegacyElements=${ac11Total}`);

  // =========================================================================
  // 2. AC1.2 Click-count checks from Home (edit target, delete, replace, add, reorder, rotation)
  // =========================================================================
  const ac12 = {};

  // Helper: Phase 3 folds Today's Checklist into a 1-line Home bar (#homeChecklistBarBtn)
  const ensureHomeListOpen = async () => {
    const folded = await browser.evalJS(`!document.querySelector('#moveList') && !!document.querySelector('#homeChecklistBarBtn')`);
    if (folded) {
      await browser.clickEl('#homeChecklistBarBtn', 'open folded home checklist');
      await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#moveList')`, 'home checklist drawer open');
    }
  };

  // 2a. Edit target sets/reps from Home (<= 2 clicks inside checklist, no text input)
  await seedCleanSpace();
  await ensureHomeListOpen();
  const hasQuickTarget = await browser.evalJS(`!!document.querySelector('#moveList [data-a="toggleMoveTarget"]')`);
  if (hasQuickTarget) {
    let clicks = 0;
    const beforeG = await browser.evalJS(`S().plans[0][0][2]`);
    await browser.clickEl('#moveList [data-a="toggleMoveTarget"]', 'open inline target stepper'); clicks++;
    await browser.waitExpr(`!!document.querySelector('#moveList [data-a="adjustMoveTarget"][data-v$="|groups|+1"]')`, 'inline groups +1 visible');
    await browser.clickEl('#moveList [data-a="adjustMoveTarget"][data-v$="|groups|+1"]', 'increment target groups'); clicks++;
    const afterG = await browser.evalJS(`S().plans[0][0][2]`);
    ac12.editTarget = { clicks, beforeG, afterG, pass: clicks <= 2 && afterG === beforeG + 1 };
  } else {
    // v22 baseline: requires long-press -> form -> typing -> submit (not reachable in <=2 clicks without typing)
    ac12.editTarget = { clicks: null, note: 'v22 has no inline target adjust (requires long-press + text input + save)', pass: false };
  }
  recordCheck('AC1.2-editTarget', ac12.editTarget.pass, JSON.stringify(ac12.editTarget));

  // 2b. Delete exercise from Home (left swipe + confirm <= 2 clicks)
  await seedCleanSpace();
  await ensureHomeListOpen();
  {
    const beforeLen = await browser.evalJS(`S().plans[0].length`);
    let clicks = 0;
    await browser.swipeLeftRow('#moveList .swipeRow[data-swipe-key="slot-fly"]');
    await browser.waitExpr(`document.querySelector('#moveList .swipeRow[data-swipe-key="slot-fly"]').classList.contains('isSwipeOpen')`, 'swipe opened');
    await browser.clickEl('#moveList .swipeRow[data-swipe-key="slot-fly"] .swipeDelBtn', 'arm confirm delete'); clicks++;
    await browser.waitExpr(`document.querySelector('#moveList .swipeRow[data-swipe-key="slot-fly"]').classList.contains('isSwipeConfirm')`, 'swipe confirm armed');
    await browser.clickEl('#moveList .swipeRow[data-swipe-key="slot-fly"] .swipeDelBtn', 'confirm delete'); clicks++;
    await sleep(120);
    const afterHomeLen = await browser.evalJS(`todayRows(0).length`);
    const afterPlanLen = await browser.evalJS(`S().plans[0].length`);
    ac12.deleteMove = { clicks, beforeLen, afterHomeLen, afterPlanLen, syncedToPlan: afterPlanLen === beforeLen - 1, pass: clicks <= 2 && afterHomeLen === beforeLen - 1 && afterPlanLen === beforeLen - 1 };
  }
  recordCheck('AC1.2-deleteMove', ac12.deleteMove.pass, JSON.stringify(ac12.deleteMove));

  // 2c. Replace exercise from Home (<= 3 clicks including selection, prefilled search)
  await seedCleanSpace();
  await ensureHomeListOpen();
  const hasRowReplace = await browser.evalJS(`!!document.querySelector('#moveList [data-a="replace"]')`);
  if (hasRowReplace) {
    let clicks = 0;
    await browser.clickEl('#moveList [data-a="replace"][data-v="slot-bench"]', 'row replace button'); clicks++;
    await browser.waitExpr(`page==='library'`, 'library opened for replace');
    const prefillQ = await browser.evalJS(`document.querySelector('#searchMoves')?.value || ''`);
    await browser.waitExpr(`!!document.querySelector('button.librow:not([disabled])')`, 'selectable replacement shown');
    await browser.clickEl('button.librow:not([disabled])', 'pick replacement exercise'); clicks++;
    await browser.clickEl('#addSelected', 'confirm replacement'); clicks++;
    await browser.waitExpr(`page==='home'`, 'returned home after replace');
    const newFirstId = await browser.evalJS(`S().plans[0][0][4]`);
    ac12.replaceMove = { clicks, prefillQ, newFirstId, pass: clicks <= 3 && prefillQ.length > 0 && newFirstId !== 'barbell_bench_press' };
  } else {
    ac12.replaceMove = { clicks: null, note: 'v22 has no row-end replace button on home', pass: false };
  }
  recordCheck('AC1.2-replaceMove', ac12.replaceMove.pass, JSON.stringify(ac12.replaceMove));

  // 2d. Add exercise from Home (<= 3 clicks including selection)
  await seedCleanSpace();
  await ensureHomeListOpen();
  {
    const beforeLen = await browser.evalJS(`S().plans[0].length`);
    let clicks = 0;
    await browser.clickEl('#moveList [data-a="library"]', 'open library from home'); clicks++;
    await browser.waitExpr(`page==='library' && !!document.querySelector('button.librow:not([disabled])')`, 'library loaded');
    await browser.clickEl('button.librow:not([disabled])', 'select new exercise'); clicks++;
    await browser.clickEl('#addSelected', 'confirm add'); clicks++;
    await browser.waitExpr(`page==='home'`, 'returned home');
    const afterHomeLen = await browser.evalJS(`todayRows(0).length`);
    const afterPlanLen = await browser.evalJS(`S().plans[0].length`);
    ac12.addMove = { clicks, beforeLen, afterHomeLen, afterPlanLen, syncedToPlan: afterPlanLen === beforeLen + 1, pass: clicks <= 3 && afterHomeLen === beforeLen + 1 && afterPlanLen === beforeLen + 1 };
  }
  recordCheck('AC1.2-addMove', ac12.addMove.pass, JSON.stringify(ac12.addMove));

  // 2e. Reorder from Home (= 1 long-press drag)
  await seedCleanSpace();
  await ensureHomeListOpen();
  {
    const beforeOrder = await browser.evalJS(`S().plans[0].map(r=>r[5])`);
    await browser.longPressDrag('#moveList [data-sort="moves"] > [data-key="slot-bench"]', '#moveList [data-sort="moves"] > [data-key="slot-fly"]');
    const afterHomeOrder = await browser.evalJS(`todayRows(0).map(r=>r[5])`);
    const afterPlanOrder = await browser.evalJS(`S().plans[0].map(r=>r[5])`);
    ac12.reorderMove = {
      drags: 1, beforeOrder, afterHomeOrder, afterPlanOrder,
      moved: afterHomeOrder[0] !== beforeOrder[0],
      syncedToPlan: JSON.stringify(afterPlanOrder) === JSON.stringify(afterHomeOrder) && afterPlanOrder[0] !== beforeOrder[0],
      pass: afterHomeOrder[0] !== beforeOrder[0] && JSON.stringify(afterPlanOrder) === JSON.stringify(afterHomeOrder)
    };
  }
  recordCheck('AC1.2-reorderMove', ac12.reorderMove.pass, JSON.stringify(ac12.reorderMove));

  // 2f. Edit rotation order from Home (<= 3 clicks: unified Settings gear = 1 click + drag)
  await seedCleanSpace();
  {
    let clicks = 0;
    const hasSettingsGear = await browser.evalJS(`!!document.querySelector('#openGlobalSettingsBtn')`);
    if (hasSettingsGear) {
      await browser.clickEl('#openGlobalSettingsBtn', 'open unified settings from home gear'); clicks++;
      await browser.waitExpr(`page==='settings' && !!document.querySelector('#rotationSortList')`, 'rotation list ready in settings');
    } else {
      await browser.clickEl('[data-a="manageCommon"]', 'open planEditor from home'); clicks++;
      await browser.waitExpr(`page==='planEditor'`, 'plan editor open');
      await browser.clickEl('[data-a="openRotationSheet"]', 'open rotation sheet'); clicks++;
      await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#rotationSortList')`, 'rotation sheet open');
    }
    const beforeOrd = await browser.evalJS(`S().order.slice()`);
    // Long-press drag inside rotation list (0 extra clicks, 1 drag)
    await browser.longPressDrag('#rotationSortList > [data-key="0"]', '#rotationSortList > [data-key="2"]');
    const afterOrd = await browser.evalJS(`S().order.slice()`);
    const changed = JSON.stringify(beforeOrd) !== JSON.stringify(afterOrd);
    // Test undo/redo still work
    await browser.clickEl('[data-a="undoOrder"]', 'undo rotation reorder');
    const undoneOrd = await browser.evalJS(`S().order.slice()`);
    ac12.editRotation = {
      directFromHome: hasSettingsGear,
      clicksToOpenAndEdit: clicks,
      beforeOrd, afterOrd, undoneOrd,
      changed,
      undoRestored: JSON.stringify(undoneOrd) === JSON.stringify(beforeOrd),
      pass: clicks <= 3 && changed && JSON.stringify(undoneOrd) === JSON.stringify(beforeOrd)
    };
  }
  recordCheck('AC1.2-editRotation', ac12.editRotation.pass, JSON.stringify(ac12.editRotation));
  browserMetrics.ac1_2 = ac12;

  // =========================================================================
  // 3. AC1.3 End-to-End in Browser: Train checklist edit -> sync -> next session, and Undo -> today only
  // =========================================================================
  await seedCleanSpace();
  let ac13Result = { pass: false };
  await browser.clickEl('.homeStartBtn', 'start push workout');
  await browser.waitExpr(`page==='train'`, 'train page');
  await browser.clickEl('.trainTopBar [data-a="openTrainChecklist"]', 'open train checklist');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#trainChecklistList')`, 'train checklist open');
  const hasChecklistInline = await browser.evalJS(`!!document.querySelector('#trainChecklistList [data-a="toggleMoveTarget"]')`);
  if (hasChecklistInline) {
    // Part A: edit target groups 3 -> 4, verify plan synced, finish, start next Push -> 4
    await browser.clickEl('#trainChecklistList [data-a="toggleMoveTarget"]', 'open checklist inline target');
    await browser.clickEl('#trainChecklistList [data-a="adjustMoveTarget"][data-v$="|groups|+1"]', 'checklist groups +1');
    await sleep(100);
    if (!isBaseline) await browser.screenshot('phase1-checklist-360x475.png', true);
    const toastTxt = await browser.evalJS(`(document.querySelector('#dlgPlanSyncToast')||document.querySelector('#live'))?.textContent?.trim() || ''`);
    const afterEdit = await browser.evalJS(`({ draftG: S().draft.ex[0][2], planG: S().plans[0][0][2] })`);
    await browser.clickEl('#dlg [data-a="close"]', 'close checklist');
    await browser.clickEl('[data-a="skipWarmup"]', 'skip warmup');
    await browser.clickEl('.trainPrimaryBtn[data-a="log"]', 'log 1 set');
    await browser.clickEl('[data-a="skip"]', 'skip rest A');
    await browser.clickEl('.trainTopBar [data-a="finish"]', 'finish workout');
    await browser.clickEl('#dlg [data-a="done"]', 'confirm finish');
    await browser.waitExpr(`page==='summary'`, 'summary page');
    // Start next Push session
    await browser.evalJS(`newDraft(0,today(),false);render();true`);
    await sleep(100);
    const nextAfterSync = await browser.evalJS(`({ draftG: S().draft.ex[0][2], planG: S().plans[0][0][2] })`);

    // Part B: edit target groups 4 -> 5, click Undo in toast -> plan reverts to 4, draft stays 5 -> finish -> next Push is 4!
    await browser.clickEl('.trainTopBar [data-a="openTrainChecklist"]', 'open train checklist again');
    await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#trainChecklistList')`, 'checklist open B');
    await browser.clickEl('#trainChecklistList [data-a="toggleMoveTarget"]', 'open inline target B');
    await browser.clickEl('#trainChecklistList [data-a="adjustMoveTarget"][data-v$="|groups|+1"]', 'checklist groups +1 B');
    await browser.waitExpr(`!!document.querySelector('#dlg [data-a="undoPlanSyncBack"]')`, 'dialog undo toast clickable');
    await browser.clickEl('#dlg [data-a="undoPlanSyncBack"]', 'click undo sync back in dialog');
    await sleep(100);
    const afterUndo = await browser.evalJS(`({ draftG: S().draft.ex[0][2], planG: S().plans[0][0][2] })`);
    await browser.clickEl('#dlg [data-a="close"]', 'close checklist B');
    await browser.clickEl('[data-a="skipWarmup"]', 'skip warmup B');
    await browser.clickEl('.trainPrimaryBtn[data-a="log"]', 'log set B');
    await browser.clickEl('[data-a="skip"]', 'skip rest B');
    await browser.clickEl('.trainTopBar [data-a="finish"]', 'finish B');
    await browser.clickEl('#dlg [data-a="done"]', 'confirm finish B');
    await browser.waitExpr(`page==='summary'`, 'summary B');
    await browser.evalJS(`newDraft(0,today(),false);render();true`);
    await sleep(100);
    const nextAfterUndo = await browser.evalJS(`({ draftG: S().draft.ex[0][2], planG: S().plans[0][0][2] })`);

    ac13Result = {
      toastTxt, afterEdit, nextAfterSync, afterUndo, nextAfterUndo,
      pass: toastTxt.includes('已同步到推日计划') &&
            afterEdit.draftG === 4 && afterEdit.planG === 4 &&
            nextAfterSync.draftG === 4 && nextAfterSync.planG === 4 &&
            afterUndo.draftG === 5 && afterUndo.planG === 4 &&
            nextAfterUndo.draftG === 4 && nextAfterUndo.planG === 4
    };
  }
  browserMetrics.ac1_3 = ac13Result;
  recordCheck('AC1.3', ac13Result.pass, JSON.stringify(ac13Result));

  // =========================================================================
  // 4. R1 Real Browser Sync: log set + sync-back + undo -> reload -> backend consistent
  // =========================================================================
  backend.reset();
  await seedCleanSpace({ withSyncKey: true });
  await browser.evalJS(`initSelfHostSync();true`);
  await browser.waitExpr(`syncInitialPullDone`, 'sync initialized');
  await browser.clickEl('.homeStartBtn', 'start workout for sync');
  await browser.waitExpr(`page==='train'`, 'train page sync');
  await browser.clickEl('[data-a="skipWarmup"]', 'skip warmup sync');
  await browser.clickEl('.trainPrimaryBtn[data-a="log"]', 'log set sync');
  await waitFor(() => backend.record.exists && backend.record.revision >= 1, 'sync POST after log');
  // Reload and verify set persisted from backend
  await browser.cdp.send('Page.reload', { ignoreCache: true });
  await browser.waitExpr(`typeof S==='function' && syncInitialPullDone`, 'reloaded & synced');
  const r1SetsAfterReload = await browser.evalJS(`recorded(S().draft).length`);
  browserMetrics.r1 = { r1SetsAfterReload, revisions: backend.record.revision, pass: r1SetsAfterReload === 1 };
  recordCheck('R1-browser', r1SetsAfterReload === 1, `setsAfterReload=${r1SetsAfterReload}`);

  // =========================================================================
  // 5. R3 Three Viewports Full Flow (360x475, 320x568, 390x844) + Screenshots
  // =========================================================================
  const r3Results = {};
  for (const vp of VIEWPORTS) {
    await browser.setVp(vp.width, vp.height);
    backend.reset();
    await seedCleanSpace({ withHistory: true, withSyncKey: true });
    await browser.evalJS(`initSelfHostSync();true`);
    await browser.waitExpr(`syncInitialPullDone`, `${vp.name} sync connected`);
    await browser.evalJS(`page='home';render();true`);
    await sleep(100);
    const steps = [];

    // Home
    steps.push(await checkViewportFit('home'));
    if (!isBaseline) await browser.screenshot(`phase1-home-${vp.name}.png`);

    // Plan Editor
    await ensureHomeListOpen();
    await browser.clickEl('[data-a="manageCommon"]', `${vp.name} open planEditor`);
    await browser.waitExpr(`page==='planEditor'`, `${vp.name} planEditor`);
    steps.push(await checkViewportFit('planEditor'));
    if (!isBaseline && vp.name === '360x475') await browser.screenshot('phase1-plan-editor-360x475.png');
    await browser.clickEl('[data-a="exitPlanEditor"]', `${vp.name} exit planEditor`);
    await browser.waitExpr(`page==='home'`, `${vp.name} back home`);

    // Start Workout -> Train
    await browser.clickEl('.homeStartBtn', `${vp.name} start workout`);
    await browser.waitExpr(`page==='train'`, `${vp.name} train page`);
    await browser.clickEl('[data-a="skipWarmup"]', `${vp.name} skip warmup`);
    await sleep(100);
    steps.push(await checkViewportFit('train'));
    if (!isBaseline) await browser.screenshot(`phase1-train-${vp.name}.png`);

    // Log set -> Rest
    await browser.clickEl('.trainPrimaryBtn[data-a="log"]', `${vp.name} log set`);
    await browser.waitExpr(`!!document.querySelector('#restbox')`, `${vp.name} rest screen`);
    await sleep(120);
    steps.push(await checkViewportFit('rest'));
    if (!isBaseline && vp.name === '360x475') await browser.screenshot('phase1-rest-360x475.png');

    // Skip rest -> Next exercise -> Finish -> Summary -> Share
    await browser.clickEl('[data-a="skip"]', `${vp.name} skip rest`);
    await sleep(100);
    await browser.evalJS(`if(S().draft.ex.length>1)handle('next');true`);
    await sleep(100);
    steps.push(await checkViewportFit('train-next'));

    await browser.evalJS(`if($('#dlg').open)$('#dlg').close();true`);
    await browser.clickEl('.trainTopBar [data-a="finish"]', `${vp.name} finish`);
    await browser.clickEl('#dlg [data-a="done"]', `${vp.name} confirm done`);
    await browser.waitExpr(`page==='summary'`, `${vp.name} summary`);
    await sleep(120);
    steps.push(await checkViewportFit('summary'));
    if (!isBaseline && vp.name === '360x475') await browser.screenshot('phase1-summary-360x475.png');

    await browser.clickEl('[data-a="openShareCard"]', `${vp.name} open share`);
    await browser.waitExpr(`page==='shareCard'`, `${vp.name} share page`);
    await sleep(220);
    steps.push(await checkViewportFit('share'));
    if (!isBaseline && vp.name === '360x475') await browser.screenshot('phase1-share-360x475.png');

    if (!isBaseline && vp.name === '360x475') {
      await browser.evalJS(`selected=today();recordTab='history';go('history');true`);
      await sleep(120);
      await browser.screenshot('phase1-history-360x475.png');
    }

    const allOk = steps.every(s => s.overflow <= 1 && s.primaryOk);
    r3Results[vp.name] = { allOk, steps };
    recordCheck(`R3-${vp.name}`, allOk, steps.map(s => `${s.label}:ov=${s.overflow},cta=${s.primaryOk}`).join('; '));
  }
  browserMetrics.r3 = r3Results;

  // =========================================================================
  // 6. R4 Fei V2 Studio 8 WebP: square 3D sprite, no stretch/bleed, toggle off, reduced-motion
  // =========================================================================
  await browser.setVp(360, 475);
  await seedCleanSpace();
  await browser.clickEl('.homeStartBtn', 'start for Fei check');
  await browser.waitExpr(`page==='train'`, 'train for Fei');
  await sleep(220);
  const feiWarmupCheck = await browser.evalJS(`(()=>{
    const sprites=[...document.querySelectorAll('.fei-3d-actor')];
    const spriteOk=sprites.length>0 && sprites.every(el=>{
      const r=el.getBoundingClientRect();
      return r.width>10 && Math.abs(r.width-r.height)<=1.5;
    });
    return { hasPerch: !!document.querySelector('.fei-perch'), spriteCount: sprites.length, spriteOk };
  })()`);
  await browser.clickEl('[data-a="skipWarmup"]', 'skip warmup for active Fei img');
  await sleep(160);
  const feiActiveCheck = await browser.evalJS(`(()=>{
    const imgs=[...document.querySelectorAll('.fei-perch img')];
    const imgOk=imgs.length>0 && imgs.every(img=>{
      const r=img.getBoundingClientRect();
      if(!img.naturalWidth||!img.naturalHeight||r.width<1||r.height<1)return false;
      const ratioDiff=Math.abs((r.width/r.height)-(img.naturalWidth/img.naturalHeight));
      return ratioDiff < 0.08;
    });
    return { imgCount: imgs.length, imgOk };
  })()`);
  // Reduced motion check
  await browser.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await sleep(100);
  const reducedMotionOk = await browser.evalJS(`(()=>{
    const actors=[...document.querySelectorAll('.fei-perch-actor,.fei-studio-img,.fei-spin-egg')];
    return actors.length>0 && actors.every(el=>{const cs=getComputedStyle(el);return cs.animationName==='none'||cs.animationDuration==='0s'});
  })()`);
  await browser.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  // Toggle Fei off
  await browser.evalJS(`setFeiCompanionEnabled(false);save();render();true`);
  await sleep(100);
  const feiOffCount = await browser.evalJS(`document.querySelectorAll('.fei-perch,.fei-rest-depth').length`);
  const r4Pass = feiWarmupCheck.hasPerch && feiWarmupCheck.spriteOk && feiActiveCheck.imgOk && reducedMotionOk && feiOffCount === 0;
  browserMetrics.r4 = { feiWarmupCheck, feiActiveCheck, reducedMotionOk, feiOffCount, pass: r4Pass };
  recordCheck('R4-Fei', r4Pass, JSON.stringify(browserMetrics.r4));

  // Runtime errors
  browserMetrics.pageErrors = browser.pageErrors;
  recordCheck('runtime-errors', browser.pageErrors.length === 0, browser.pageErrors.join(' | '));

  // Persist metrics
  const outFile = path.join(evidenceDir, isBaseline ? 'v22-baseline-metrics.json' : 'phase1-final-metrics.json');
  let existing = {};
  if (fs.existsSync(outFile)) {
    try { existing = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch {}
  }
  const merged = { ...existing, mode: browserMetrics.mode, recordedAt: browserMetrics.recordedAt, browser: browserMetrics };
  fs.writeFileSync(outFile, JSON.stringify(merged, null, 2), 'utf8');
  console.log(`\nPhase 1 browser checks (${browserMetrics.mode}) written -> ${outFile}`);

  if (!isBaseline && failures.length) {
    console.error('\nFailed browser checks:\n - ' + failures.join('\n - '));
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  server.close();
}

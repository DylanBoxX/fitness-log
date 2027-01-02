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
const evidenceDir = path.join(repoRoot, 'qa', 'phase2', 'evidence');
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
const THREE_VIEWPORTS = [
  { name: '360x475', width: 360, height: 475 },
  { name: '320x568', width: 320, height: 568 },
  { name: '390x844', width: 390, height: 844 }
];
const TALL_VIEWPORTS = [
  { name: '390x844', width: 390, height: 844 },
  { name: '360x764', width: 360, height: 764 }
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
          sendJson(res, 200, { ok: true, exists: backend.record.exists, state: backend.record.state, updatedAt: backend.record.updatedAt, revision: backend.record.revision });
          return;
        }
        if (method === 'POST') {
          const parsed = JSON.parse(await readBody(req) || '{}');
          if (parsed.mutationId && backend.record.exists && backend.record.mutationId === parsed.mutationId) {
            sendJson(res, 200, { ok: true, exists: true, updatedAt: backend.record.updatedAt, revision: backend.record.revision, mutationId: backend.record.mutationId });
            return;
          }
          if (Number.isInteger(parsed.baseRevision) && parsed.baseRevision !== backend.record.revision) {
            sendJson(res, 409, { ok: false, error: 'State revision changed' });
            return;
          }
          backend.record = {
            exists: true, state: structuredClone(parsed.state), updatedAt: new Date().toISOString(),
            revision: backend.record.revision + 1, mutationId: typeof parsed.mutationId === 'string' ? parsed.mutationId : null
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
    ws.addEventListener('close', () => { for (const e of this.pending.values()) e.reject(new Error('CDP closed')); this.pending.clear(); });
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

async function launchBrowser() {
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-phase2-browser-'));
  const proc = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-sync',
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank'
  ], { stdio: 'ignore' });
  const version = await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`); return r.ok ? r.json() : null; }, 'browser debug endpoint', 20000);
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
    await sleep(110);
  };
  const waitExpr = (expr, label, timeoutMs = 10000) => waitFor(async () => evalJS(`Boolean(${expr})`), label, timeoutMs);
  const clickAt = async (x, y) => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const clickEl = async (selector, label) => {
    await waitFor(async () => evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      if(!el)return null;
      el.scrollIntoView({block:'center',inline:'nearest'});
      const b=el.getBoundingClientRect();
      return b.width>1&&b.height>1;
    })()`), label || selector, 8000);
    await sleep(45);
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
    cdp, evalJS, setVp, waitExpr, clickAt, clickEl, screenshot, pageErrors,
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
  mode: isBaseline ? 'phase2-baseline' : 'phase2-final',
  recordedAt: new Date().toISOString()
};
const failures = [];
function recordCheck(name, ok, detail) {
  if (ok) console.log(`PASS [browser:${name}] ${detail || ''}`);
  else if (isBaseline) console.log(`BASELINE-DIFF [browser:${name}] ${detail || ''}`);
  else { console.error(`FAIL [browser:${name}] ${detail || ''}`); failures.push(`${name}: ${detail}`); }
}

async function seedSpace(opts = {}) {
  await browser.evalJS(`try{localStorage.clear()}catch{}true`).catch(() => {});
  backend.reset();
  await browser.cdp.send('Page.navigate', { url: 'about:blank' });
  await sleep(50);
  await browser.cdp.send('Page.navigate', { url: baseUrl });
  await browser.waitExpr(`document.readyState==='complete' && typeof render==='function'`, 'app loaded');
  await browser.evalJS(`(()=>{
    localStorage.setItem('training.selfhost.key.v1','qa-phase2-key');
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
    ${opts.withHistory ? `
      const y=day(-2),t=dateObj(y).getTime()+18*3600000;
      b.days[y]={kg:72.4,cm:81,photos:[],sessions:[{
        id:'hist-p2-1',kind:0,startedAt:t-2400000,completedAt:t,durationSeconds:2400,
        sets:[
          {id:'hs1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:t-2200000},
          {id:'hs2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:t-2000000}
        ],notes:{barbell_bench_press:'稳'}
      }]};
    ` : ''}
    db.blank=normalizeSpace(b,false);
    saveLocalOnly();
    initSelfHostSync();
    return true;
  })()`);
  await browser.waitExpr(`syncInitialPullDone`, 'sync connected');
  await browser.evalJS(`page='home';selected=today();render();true`);
  await sleep(110);
}

async function countScreenMetrics() {
  return browser.evalJS(`(()=>{
    const vh=window.innerHeight,vw=window.innerWidth;
    const isVis=el=>{
      if(!el)return false;
      const cs=getComputedStyle(el);
      if(cs.display==='none'||cs.visibility==='hidden'||parseFloat(cs.opacity)===0)return false;
      const r=el.getBoundingClientRect();
      return r.width>1&&r.height>1&&r.bottom>0&&r.top<vh&&r.right>0&&r.left<vw;
    };
    const clickables=[...document.querySelectorAll('#app button, #app a, #app input, #app select, #app [role="button"], #app [data-a]')].filter(isVis);
    // Deduplicate nested interactive elements (only count distinct interactive targets)
    const distinct=clickables.filter(el=>!clickables.some(other=>other!==el&&other.contains(el)));
    const explanatorySelectors='.note,.microGuide,.warmupPrefillHint,.heroRefEmpty,.listGestureHint,.restFeelGuide,.fei-whisper-line';
    const explanatory=[...document.querySelectorAll('#app '+explanatorySelectors.split(',').join(', #app '))].filter(el=>isVis(el)&&(el.textContent||'').trim().length>0);
    return {
      clickableCount: distinct.length,
      clickableLabels: distinct.map(el=>(el.getAttribute('aria-label')||el.textContent||el.dataset.a||'').replace(/\\s+/g,' ').trim().slice(0,24)),
      explanatoryCount: explanatory.length,
      explanatoryTexts: explanatory.map(el=>(el.textContent||'').replace(/\\s+/g,' ').trim().slice(0,40))
    };
  })()`);
}

async function checkFabIntersections() {
  return browser.evalJS(`(()=>{
    const fab=document.querySelector('#feedbackFab');
    if(!fab)return {exists:false,intersections:0};
    const cs=getComputedStyle(fab);
    const fr=fab.getBoundingClientRect();
    const fabVis=cs.display!=='none'&&cs.visibility!=='hidden'&&parseFloat(cs.opacity)>0&&fr.width>1&&fr.height>1;
    const vh=window.innerHeight,vw=window.innerWidth;
    const clickables=[...document.querySelectorAll('#app button, #app a, #app input, #app select, #app [role="button"], #app [data-a]')].filter(el=>{
      const s=getComputedStyle(el);
      if(s.display==='none'||s.visibility==='hidden'||parseFloat(s.opacity)===0)return false;
      const r=el.getBoundingClientRect();
      return r.width>1&&r.height>1&&r.bottom>0&&r.top<vh&&r.right>0&&r.left<vw;
    });
    const hits=[];
    if(fabVis){
      for(const el of clickables){
        const r=el.getBoundingClientRect();
        const overlap=!(fr.right<=r.left+0.5||fr.left>=r.right-0.5||fr.bottom<=r.top+0.5||fr.top>=r.bottom-0.5);
        if(overlap)hits.push({label:(el.getAttribute('aria-label')||el.textContent||el.dataset.a||'').replace(/\\s+/g,' ').trim().slice(0,24),rect:{l:+r.left.toFixed(1),t:+r.top.toFixed(1),r:+r.right.toFixed(1),b:+r.bottom.toFixed(1)}});
      }
    }
    return {
      exists:true,fabVis,
      fabBox:{l:+fr.left.toFixed(1),t:+fr.top.toFixed(1),r:+fr.right.toFixed(1),b:+fr.bottom.toFixed(1),w:+fr.width.toFixed(1),h:+fr.height.toFixed(1)},
      intersections:hits.length,hits
    };
  })()`);
}

async function checkVerticalGaps() {
  return browser.evalJS(`(()=>{
    const vh=window.innerHeight;
    const sels=['.trainTopBar','.trainExHead','.heroAuxStrip','.heroReadoutBlock','.heroMetricRow:last-of-type','.heroRepsWrap','.fei-perch','.setRailWrap','.trainCtaBar'];
    const seen=new Set();
    const blocks=[];
    for(const sel of sels){
      document.querySelectorAll(sel).forEach(el=>{
        if(seen.has(el))return;
        const cs=getComputedStyle(el);
        if(cs.display==='none'||cs.visibility==='hidden'||parseFloat(cs.opacity)===0)return;
        const r=el.getBoundingClientRect();
        if(r.height<4||r.width<4||r.bottom<=0||r.top>=vh)return;
        // Skip if already enclosed by another captured block
        seen.add(el);
        blocks.push({sel,t:+r.top.toFixed(1),b:+r.bottom.toFixed(1),h:+r.height.toFixed(1)});
      });
    }
    // Filter out contained elements so we measure gaps between sibling visual sections
    const filtered=blocks.filter((a,i)=>!blocks.some((b,j)=>j!==i&&b.t<=a.t+0.5&&b.b>=a.b-0.5&&(b.h>a.h+1||j<i)));
    filtered.sort((a,b)=>a.t-b.t);
    const gaps=[];
    let maxGap=0;
    for(let i=1;i<filtered.length;i++){
      const g=+(filtered[i].t-filtered[i-1].b).toFixed(1);
      gaps.push({from:filtered[i-1].sel,to:filtered[i].sel,gap:g});
      if(g>maxGap)maxGap=g;
    }
    return {maxGap,gaps,blocks:filtered};
  })()`);
}

try {
  // =========================================================================
  // 1. AC2.1: 360x475 active non-rest train screen <= 15 clickables (+1 for owner-approved v26 #trainMediaBtn, +2 for owner-approved v29 reps stepper -/+), <= 1 explanatory text
  // =========================================================================
  await browser.setVp(360, 475);
  await seedSpace({ withHistory: true });
  if (!isBaseline) await browser.screenshot('phase2-home-360x475.png');
  await browser.clickEl('.homeStartBtn', 'start workout');
  await browser.waitExpr(`page==='train'`, 'train loaded');
  await browser.clickEl('[data-a="skipWarmup"]', 'skip warmup');
  await sleep(140);
  if (!isBaseline) await browser.screenshot('phase2-train-360x475.png');

  const ac21 = await countScreenMetrics();
  browserMetrics.ac2_1 = { ...ac21, pass: ac21.clickableCount <= 15 && ac21.explanatoryCount <= 1 };
  recordCheck('AC2.1', browserMetrics.ac2_1.pass, `clickables=${ac21.clickableCount} (<=15, v26 +1 #trainMediaBtn, v29 +2 reps stepper), explanatory=${ac21.explanatoryCount} (<=1), labels=${JSON.stringify(ac21.clickableLabels)}`);

  // =========================================================================
  // 2. AC2.3 (Equip <= 2 steps) & AC2.5 (4 mode buttons in real DOM)
  // =========================================================================
  let ac23Equip = { pass: false }, ac25Dom = { pass: false };
  const hasEquipBtn = await browser.evalJS(`!!document.querySelector('#heroWeightSub[data-a="openEquipSheet"]')`);
  if (hasEquipBtn) {
    let steps = 0;
    await browser.clickEl('#heroWeightSub[data-a="openEquipSheet"]', 'open 4-mode equip sheet'); steps++;
    await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#dlg .modeGrid')`, 'equip sheet open');
    const modeInfo = await browser.evalJS(`({
      count: document.querySelectorAll('#dlg .modeGrid button').length,
      labels: [...document.querySelectorAll('#dlg .modeGrid button')].map(b=>b.textContent.trim()),
      hasGearSelect: !!document.querySelector('#dlg select#settingsGear')
    })`);
    if (!isBaseline) await browser.screenshot('phase2-equip-sheet-360x475.png');
    await browser.clickEl('#dlg [data-a="equipMode"][data-v="plateSide"]', 'switch to plateSide'); steps++;
    await sleep(100);
    const afterMode = await browser.evalJS(`activeLoadMode(S().draft.ex[0][4])`);
    // Switch perSide/total in <= 2 steps (already inside sheet or via weightScopeTag)
    await browser.clickEl('#dlg [data-a="equipPlateScope"][data-v="total"]', 'switch plate scope to total');
    const afterScope = await browser.evalJS(`preferences(S().draft.ex[0][4]).plateScope`);
    await browser.clickEl('#dlg [data-a="close"]', 'close equip sheet');
    // Reset back to raw for clean rest checks
    await browser.evalJS(`(()=>{let p=preferences(S().draft.ex[0][4]);p.mode='raw';p.modeExplicit=true;p.unit='kg';applyModeToSetRows(S().draft,S().draft.ex[0],p,'raw');save();render();return true})()`);
    await sleep(80);
    ac23Equip = { steps, afterMode, afterScope, pass: steps <= 2 && afterMode === 'plateSide' && afterScope === 'total' };
    ac25Dom = { ...modeInfo, pass: modeInfo.count === 4 && !modeInfo.hasGearSelect };
  }
  browserMetrics.ac2_3_equip = ac23Equip;
  browserMetrics.ac2_5_dom = ac25Dom;
  recordCheck('AC2.3-equip', ac23Equip.pass, JSON.stringify(ac23Equip));
  recordCheck('AC2.5-dom', ac25Dom.pass, JSON.stringify(ac25Dom));

  // =========================================================================
  // 3. AC2.2 (Rest <= 8 clickables, v26 +1 for owner-approved #restMediaBtn) & AC2.3 (Change rest time <= 2 steps)
  // =========================================================================
  await browser.clickEl('.trainPrimaryBtn[data-a="log"]', 'log set to enter rest');
  await browser.waitExpr(`!!document.querySelector('#restbox')`, 'rest screen active');
  await sleep(140);
  if (!isBaseline) await browser.screenshot('phase2-rest-360x475.png');

  const ac22 = await countScreenMetrics();
  browserMetrics.ac2_2 = { ...ac22, pass: ac22.clickableCount <= 8 };
  recordCheck('AC2.2', browserMetrics.ac2_2.pass, `restClickables=${ac22.clickableCount} (<=8, v26 +1 #restMediaBtn), labels=${JSON.stringify(ac22.clickableLabels)}`);

  let ac23Rest = { pass: false };
  const hasRestClockBtn = await browser.evalJS(`!!document.querySelector('#clock[data-a="openRestTimerSheet"]')`);
  if (hasRestClockBtn) {
    let steps = 0;
    await browser.clickEl('#clock[data-a="openRestTimerSheet"]', 'tap big rest clock'); steps++;
    await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="pickRestPreset"][data-v="120"]')`, 'rest timer sheet open');
    if (!isBaseline) await browser.screenshot('phase2-rest-timer-sheet-360x475.png');
    await browser.clickEl('#dlg [data-a="pickRestPreset"][data-v="120"]', 'pick 120s preset'); steps++;
    await sleep(100);
    const savedSec = await browser.evalJS(`preferences(S().draft.ex[0][4]).seconds`);
    ac23Rest = { steps, savedSec, pass: steps <= 2 && savedSec === 120 };
  }
  browserMetrics.ac2_3_rest = ac23Rest;
  recordCheck('AC2.3-rest', ac23Rest.pass, JSON.stringify(ac23Rest));

  // =========================================================================
  // 4. AC2.4 (Unified Settings page + Fei toggle from Home <= 2 steps)
  // =========================================================================
  await seedSpace({ withHistory: true });
  let ac24 = { pass: false };
  const hasGearBtn = await browser.evalJS(`!!document.querySelector('#openGlobalSettingsBtn')`);
  if (hasGearBtn) {
    let steps = 0;
    await browser.clickEl('#openGlobalSettingsBtn', 'open global settings from home gear'); steps++;
    await browser.waitExpr(`page==='settings' && !!document.querySelector('#feiCompanionToggle')`, 'settings page open');
    const hasRotAtTop = await browser.evalJS(`!!document.querySelector('#rotationSortList')`);
    if (!isBaseline) await browser.screenshot('phase2-settings-360x475.png');
    await browser.clickEl('#feiCompanionToggle', 'toggle Fei off'); steps++;
    await sleep(80);
    const feiOff = await browser.evalJS(`feiCompanionEnabled()===false`);
    // Verify records page has NO dataManageBtn
    await browser.evalJS(`recordTab='history';go('history');true`);
    await sleep(80);
    const recordsHasDataBtn = await browser.evalJS(`!!document.querySelector('#dataManageBtn')`);
    ac24 = { steps, feiOff, hasRotAtTop, recordsHasDataBtn, pass: steps <= 2 && feiOff && hasRotAtTop && !recordsHasDataBtn };
  }
  browserMetrics.ac2_4 = ac24;
  recordCheck('AC2.4', ac24.pass, JSON.stringify(ac24));

  // =========================================================================
  // 5. AC2.6 (Feedback FAB 0 intersections across 3 viewports in train & rest)
  // =========================================================================
  const ac26 = {};
  for (const vp of THREE_VIEWPORTS) {
    await browser.setVp(vp.width, vp.height);
    await seedSpace({ withHistory: true });
    await browser.clickEl('.homeStartBtn', `${vp.name} start`);
    await browser.waitExpr(`page==='train'`, `${vp.name} train`);
    await browser.clickEl('[data-a="skipWarmup"]', `${vp.name} skip warmup`);
    await sleep(160);
    const trainFab = await checkFabIntersections();
    if (!isBaseline && vp.name !== '360x475') await browser.screenshot(`phase2-train-${vp.name}.png`);
    await browser.clickEl('.trainPrimaryBtn[data-a="log"]', `${vp.name} log`);
    await browser.waitExpr(`!!document.querySelector('#restbox')`, `${vp.name} rest`);
    await sleep(160);
    const restFab = await checkFabIntersections();
    if (!isBaseline && vp.name === '390x844') await browser.screenshot(`phase2-rest-${vp.name}.png`);
    const ok = trainFab.fabVis && trainFab.intersections === 0 && restFab.fabVis && restFab.intersections === 0;
    ac26[vp.name] = { trainFab, restFab, pass: ok };
    recordCheck(`AC2.6-${vp.name}`, ok, `train=${trainFab.intersections}, rest=${restFab.intersections}`);
  }
  browserMetrics.ac2_6 = ac26;

  // =========================================================================
  // 6. AC2.7 (Tall screens 390x844 & 360x764 adjacent visible block vertical gap <= 80px)
  // =========================================================================
  const ac27 = {};
  for (const vp of TALL_VIEWPORTS) {
    await browser.setVp(vp.width, vp.height);
    await seedSpace({ withHistory: true });
    await browser.clickEl('.homeStartBtn', `${vp.name} start tall`);
    await browser.waitExpr(`page==='train'`, `${vp.name} train tall`);
    await browser.clickEl('[data-a="skipWarmup"]', `${vp.name} skip warmup tall`);
    await sleep(160);
    const gapInfo = await checkVerticalGaps();
    if (!isBaseline && vp.name === '360x764') await browser.screenshot('phase2-train-360x764.png');
    const ok = gapInfo.maxGap <= 80;
    ac27[vp.name] = { ...gapInfo, pass: ok };
    recordCheck(`AC2.7-${vp.name}`, ok, `maxGap=${gapInfo.maxGap}px (<=80px) gaps=${JSON.stringify(gapInfo.gaps)}`);
  }
  browserMetrics.ac2_7 = ac27;

  // Runtime errors
  browserMetrics.pageErrors = browser.pageErrors;
  recordCheck('runtime-errors', browser.pageErrors.length === 0, browser.pageErrors.join(' | '));

  const outFile = path.join(evidenceDir, isBaseline ? 'phase2-baseline-metrics.json' : 'phase2-final-metrics.json');
  let existing = {};
  if (fs.existsSync(outFile)) { try { existing = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch {} }
  fs.writeFileSync(outFile, JSON.stringify({ ...existing, mode: browserMetrics.mode, recordedAt: browserMetrics.recordedAt, browser: browserMetrics }, null, 2), 'utf8');
  console.log(`\nPhase 2 browser checks (${browserMetrics.mode}) written -> ${outFile}`);

  if (!isBaseline && failures.length) {
    console.error('\nFailed Phase 2 browser checks:\n - ' + failures.join('\n - '));
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  server.close();
}

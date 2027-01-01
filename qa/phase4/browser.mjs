import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const evidenceDir = path.join(repoRoot, 'qa', 'phase4', 'evidence');
const isBaseline = process.argv.includes('--baseline');

const browserPath = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'
].filter(Boolean).find(p => fs.existsSync(p));
assert.ok(browserPath, 'No Chromium browser found');

const sleep = ms => new Promise(r => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function startServer() {
  const types = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif'
  };
  const syncStore = { exists: false, state: null, updatedAt: null, revision: 0, mutationId: null, postCount: 0 };
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, authRequired: true, selfHostOnly: true, updatedAt: syncStore.updatedAt }));
      return;
    }
    if (url.pathname === '/api/state') {
      if (req.headers['x-access-key'] !== 'qa-phase4-key') {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
        return;
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, exists: syncStore.exists, state: syncStore.state, updatedAt: syncStore.updatedAt, revision: syncStore.revision }));
        return;
      }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          if (Number.isInteger(parsed.baseRevision) && parsed.baseRevision !== syncStore.revision) {
            res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'State revision changed', revision: syncStore.revision }));
            return;
          }
          syncStore.exists = true;
          syncStore.state = structuredClone(parsed.state);
          syncStore.revision += 1;
          syncStore.postCount += 1;
          syncStore.updatedAt = new Date().toISOString();
          syncStore.mutationId = parsed.mutationId || null;
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, exists: true, updatedAt: syncStore.updatedAt, revision: syncStore.revision, mutationId: syncStore.mutationId }));
        });
        return;
      }
    }
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'preview/index.html';
    const filePath = path.resolve(repoRoot, rel);
    if (!filePath.startsWith(path.resolve(repoRoot)) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    if (url.searchParams.get('sync') === '1' && path.basename(filePath) === 'index.html') {
      const injected = fs.readFileSync(filePath, 'utf8').replace('<head>', '<head>\n<script>window.__FITNESS_SELFHOST_ONLY__=true;</script>');
      res.writeHead(200, { 'Content-Type': types['.html'], 'Cache-Control': 'no-store' });
      res.end(injected);
      return;
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(filePath));
  });
  return new Promise((resolve, reject) => {
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port, syncStore }));
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.nextId = 1; this.pending = new Map(); this.handlers = new Map();
    ws.addEventListener('message', ev => {
      const m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      if (m.id) {
        const e = this.pending.get(m.id); if (!e) return;
        this.pending.delete(m.id);
        m.error ? e.reject(new Error(m.error.message || JSON.stringify(m.error))) : e.resolve(m.result);
        return;
      }
      if (m.method) for (const fn of this.handlers.get(m.method) || []) fn(m.params);
    });
    ws.addEventListener('close', () => { for (const e of this.pending.values()) e.reject(new Error('CDP closed')); this.pending.clear(); });
  }
  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new CDP(ws)), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP error')), { once: true });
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
    try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
    await sleep(70);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

async function launchBrowser() {
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-phase4-'));
  const proc = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-sync',
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank'
  ], { stdio: 'ignore' });
  const version = await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`); return r.ok ? r.json() : null; }, 'browser debug', 20000);
  const target = await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`); return (await r.json()).find(p => p.type === 'page'); }, 'page target', 10000);
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', platform: 'Linux armv8l' });
  const pageErrors = [];
  cdp.on('Runtime.exceptionThrown', p => pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'page error'));

  const evalJS = async expr => {
    const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval error') + '\n' + expr.slice(0, 240));
    return r.result.value;
  };
  const setVp = async (w, h) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: true, screenWidth: w, screenHeight: h });
    await sleep(110);
  };
  const waitExpr = (expr, label, ms = 10000) => waitFor(() => evalJS(`Boolean(${expr})`), label, ms);
  const clickEl = async (selector, label) => {
    const pt = await waitFor(() => evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      if(!el)return null;
      const cs=getComputedStyle(el);
      if(cs.display==='none'||cs.visibility==='hidden')return null;
      el.scrollIntoView({block:'center',inline:'nearest'});
      const b=el.getBoundingClientRect();
      if(b.width<1||b.height<1)return null;
      return {x:b.left+b.width/2,y:b.top+b.height/2};
    })()`), label || selector, 8000);
    await sleep(40);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await sleep(110);
  };
  const swipeLeftRow = async (selector) => {
    const rect = await evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      if(!el)return null;
      el.scrollIntoView({block:'center'});
      const b=el.getBoundingClientRect();
      return {l:b.left,r:b.right,t:b.top,h:b.height};
    })()`);
    assert.ok(rect, `swipe row missing: ${selector}`);
    const y = rect.t + rect.h / 2, x1 = rect.r - 24, x2 = Math.max(rect.l + 16, rect.r - 150);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 6; i++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1 + (x2 - x1) * (i / 6), y, buttons: 1 });
      await sleep(16);
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y, button: 'left', clickCount: 1 });
    await sleep(140);
  };
  const screenshot = async name => {
    await evalJS(`(()=>{const l=document.querySelector('#live');if(l)l.innerHTML='';return true})()`);
    await sleep(80);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(evidenceDir, { recursive: true });
    const buf = Buffer.from(shot.data, 'base64');
    fs.writeFileSync(path.join(evidenceDir, name), buf);
    console.log(`ok - screenshot ${name} (${buf.length} bytes)`);
  };
  return { cdp, evalJS, setVp, waitExpr, clickEl, swipeLeftRow, screenshot, pageErrors, close: async () => { cdp.close(); try { proc.kill(); } catch {} await sleep(200); try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {} } };
}

let activeServer = null, activeBrowser = null;

async function main() {
  const { server, port, syncStore } = await startServer();
  activeServer = server;
  const browser = await launchBrowser();
  activeBrowser = browser;
  const baseUrl = `http://127.0.0.1:${port}/preview/index.html?preview=private&mobile=1`;

  await browser.setVp(360, 475);
  await browser.cdp.send('Page.navigate', { url: baseUrl });
  await browser.waitExpr(`typeof db!=='undefined' && typeof render==='function' && !!document.querySelector('#app')`, 'app boot');
  await sleep(180);

  const metrics = { mode: isBaseline ? 'phase4-baseline' : 'phase4-final', recordedAt: new Date().toISOString() };
  const failures = [];
  function record(key, pass, detail) {
    metrics[key] = { ...detail, pass };
    if (pass) console.log(`PASS [${key}]`, JSON.stringify(detail));
    else {
      console.log(`${isBaseline ? 'BASELINE-FAIL' : 'FAIL'} [${key}]`, JSON.stringify(detail));
      failures.push(`${key}: ${JSON.stringify(detail)}`);
    }
  }

  async function seedSpace() {
    await browser.evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;
      db.blank=normalizeSpace(null,false);
      let b=db.blank;
      b.settings={...(b.settings||{}),feiCompanion:true,feiCompanionAt:Date.now()};
      b.plans[0]=[
        ['卧推','胸',3,8,'barbell_bench_press','slot-bench'],
        ['夹胸','胸',3,12,'cable_chest_fly','slot-fly'],
        ['下压','三头',3,12,'cable_pushdown','slot-tri']
      ];
      const dHist=day(-5), dPull=day(-1);
      b.days[dHist]={photos:[],kg:71.4,cm:80.5,sessions:[{
        id:'p4-push',kind:0,startedAt:Date.now()-5*86400000,completedAt:Date.now()-5*86400000+2100000,durationSeconds:2100,
        sets:[
          {id:'s1',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:Date.now()-5*86400000+300000},
          {id:'s2',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:Date.now()-5*86400000+600000},
          {id:'s3',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:Date.now()-5*86400000+900000},
          {id:'s4',exerciseId:'cable_chest_fly',name:'夹胸',muscle:'胸',mode:'raw',w:15,r:12,feel:'just',loggedAt:Date.now()-5*86400000+1200000},
          {id:'s5',exerciseId:'cable_pushdown',name:'下压',muscle:'三头',mode:'raw',w:25,r:12,feel:'just',loggedAt:Date.now()-5*86400000+1500000}
        ]
      }]};
      b.days[dPull]={photos:[],kg:71.0,sessions:[{
        id:'p4-pull',kind:1,startedAt:Date.now()-86400000,completedAt:Date.now()-86400000+1800000,durationSeconds:1800,
        sets:[
          {id:'pl1',exerciseId:'barbell_row',name:'划船',muscle:'背',mode:'raw',w:55,r:10,feel:'just',loggedAt:Date.now()-86400000+300000},
          {id:'pl2',exerciseId:'barbell_row',name:'划船',muscle:'背',mode:'raw',w:55,r:10,feel:'just',loggedAt:Date.now()-86400000+600000}
        ]
      }]};
      b.pos=0; b.override=null; b.draft=null;
      db.blank=normalizeSpace(b,false);
      saveLocalOnly();
      go('home');
      return true;
    })()`);
    await sleep(180);
  }

  // 1. AC4.1: Quick Backfill from Calendar (<= 4 clicks + save for 3x3 using defaults)
  await seedSpace();
  await browser.setVp(360, 475);
  if (!isBaseline) await browser.screenshot('phase4-home-360x475.png');

  await browser.clickEl('#homeWeekStripBtn', 'open home calendar');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#homeCalendarSheet')`, 'calendar sheet open');
  const targetPastDate = await browser.evalJS(`day(-2)`);
  let qbClicks = 0;
  await browser.clickEl(`#homeCalendarSheet [data-a="calDay"][data-v="${targetPastDate}"]`, 'tap past day in calendar');
  qbClicks++;
  await sleep(120);
  const hasQuickBackfill = await browser.evalJS(`!!document.querySelector('#quickBackfillSheet')`);
  if (hasQuickBackfill) {
    if (!isBaseline) await browser.screenshot('phase4-quick-backfill-360x475.png');
    await browser.clickEl('#quickBackfillSheet [data-a="qbPickKind"][data-v="0"]', 'select push split in quick backfill');
    qbClicks++;
    const hasFlowBtn = await browser.evalJS(`!!document.querySelector('#quickBackfillSheet [data-a="qbStartFlow"]')`);
    await browser.clickEl('#quickBackfillSheet [data-a="qbSave"]', 'save quick backfill');
    const clicksBeforeSave = qbClicks;
    await browser.waitExpr(`!$('#dlg').open`, 'quick backfill saved and closed');
    await sleep(120);
    // Verify persistence across reload
    await browser.cdp.send('Page.reload', { ignoreCache: true });
    await browser.waitExpr(`typeof db!=='undefined' && typeof sessions==='function'`, 'reloaded after quick backfill');
    const savedInfo = await browser.evalJS(`(()=>{
      const ss=sessions(${JSON.stringify(targetPastDate)});
      const s=ss[0]||null;
      const sets=s?s.sets.filter(isFormalSet):[];
      return {count:ss.length,backfill:!!s?.backfill,sets:sets.length,w0:sets[0]?.w??null,r0:sets[0]?.r??null,pos:S().pos};
    })()`);
    const pass = clicksBeforeSave <= 4 && hasFlowBtn && savedInfo.count === 1 && savedInfo.backfill && savedInfo.sets === 9 && savedInfo.w0 === 60 && savedInfo.r0 === 8 && savedInfo.pos === 0;
    record('ac4_1_quick_backfill', pass, { clicksBeforeSave, totalWithSave: clicksBeforeSave + 1, hasFlowBtn, savedInfo });
  } else {
    record('ac4_1_quick_backfill', false, { hasQuickBackfill: false, note: 'tapping past date does not open quick backfill sheet (legacy requires 12+ clicks)' });
  }

  // 2. AC4.2: History inline single-set edit (<= 2 clicks excl. typing) + swipe delete undo
  await seedSpace();
  await browser.evalJS(`selected=day(-1);recordTab='history';go('history');true`);
  await browser.waitExpr(`page==='history' && !!document.querySelector('#historyDaySection')`, 'history page ready');
  await sleep(140);
  if (!isBaseline) await browser.screenshot('phase4-history-360x475.png');

  let editClicks = 0;
  const origLoggedAt = await browser.evalJS(`sessions(day(-1))[0].sets[0].loggedAt`);
  await browser.clickEl('.historySetSwipe [data-a="editHistorySet"]', 'click first set to edit inline');
  editClicks++;
  await sleep(120);
  const inlineOpen = await browser.evalJS(`!$('#dlg').open && !!document.querySelector('#historyDaySection #histSetForm')`);
  if (inlineOpen) {
    if (!isBaseline) await browser.screenshot('phase4-history-inline-edit-360x475.png');
    await browser.evalJS(`(()=>{
      const w=document.querySelector('#histEditW'), r=document.querySelector('#histEditR');
      w.value='62.5'; r.value='12';
      return true;
    })()`);
    await browser.clickEl('#historyDaySection #histSetForm button[type="submit"]', 'save inline history edit');
    editClicks++;
    await sleep(120);
    const edited = await browser.evalJS(`(()=>{
      const s=sessions(day(-1))[0].sets[0];
      return {w:s.w,r:s.r,loggedAt:s.loggedAt,formClosed:!document.querySelector('#historyDaySection #histSetForm')};
    })()`);
    // Left-swipe delete & undo
    const rowSel = await browser.evalJS(`'.swipeRow[data-swipe-action="historySet"][data-swipe-key="'+selected+'::'+sessions(selected)[0].id+'::'+sessions(selected)[0].sets[1].id+'"]'`);
    await browser.swipeLeftRow(rowSel);
    await browser.clickEl(`${rowSel} .swipeDelBtn`, 'arm swipe delete');
    await browser.clickEl(`${rowSel} .swipeDelBtn`, 'confirm swipe delete');
    await browser.waitExpr(`sessions(day(-1))[0].sets.length===1 && !!document.querySelector('.toastAct[data-a="undoHistorySetDelete"]')`, 'history set deleted with undo toast');
    await browser.clickEl('.toastAct[data-a="undoHistorySetDelete"]', 'undo history set delete');
    await browser.waitExpr(`sessions(day(-1))[0].sets.length===2`, 'history set restored');
    const afterUndoIds = await browser.evalJS(`sessions(day(-1))[0].sets.map(x=>x.id)`);
    const pass = editClicks <= 2 && edited.w === 62.5 && edited.r === 12 && edited.loggedAt === origLoggedAt && edited.formClosed && afterUndoIds.length === 2 && new Set(afterUndoIds).size === 2;
    record('ac4_2_inline_history', pass, { editClicks, inlineOpen, edited, afterUndoIds });
  } else {
    record('ac4_2_inline_history', false, { inlineOpen: false, dlgOpen: await browser.evalJS(`$('#dlg').open`) });
    await browser.evalJS(`if($('#dlg').open)$('#dlg').close();true`);
  }

  // 3. AC4.3: Global dark theme + theme-color + max 1-layer bordered cards + zero overflow across ALL pages
  await seedSpace();
  const pageAudits = {};
  const pagesToCheck = [
    { name: 'home', setup: `go('home')` },
    { name: 'history', setup: `selected=day(-1);recordTab='history';go('history')` },
    { name: 'trend', setup: `recordTab='trend';go('trend')` },
    { name: 'report', setup: `recordTab='report';go('report')` },
    { name: 'body', setup: `recordTab='body';go('body')` },
    { name: 'settings', setup: `go('settings')` },
    { name: 'planEditor', setup: `openPlanEditor(0)` },
    { name: 'train', setup: `newDraft(0,today(),false);handle('skipWarmup')` },
    { name: 'summary', setup: `S().draft=null;summaryInfo={date:day(-1),sessionId:'p4-pull',k:1};go('summary')` },
    { name: 'shareCard', setup: `openShareCard('summary',day(-1),'p4-pull')` }
  ];
  await browser.setVp(360, 475);
  for (const item of pagesToCheck) {
    await browser.evalJS(`(()=>{${item.setup};return true})()`);
    await sleep(160);
    const info = await browser.evalJS(`(()=>{
      const lum = col => {
        const m=(col||'').match(/\\d+/g)?.map(Number);
        if(!m||m.length<3)return 1;
        return +((0.2126*m[0]+0.7152*m[1]+0.0722*m[2])/255).toFixed(3);
      };
      const isAlphaVis = col => {
        if(!col||col==='transparent'||col==='rgba(0, 0, 0, 0)')return false;
        const m=col.match(/rgba\\([^,]+,[^,]+,[^,]+,\\s*([0-9.]+)\\)/);
        return !(m&&parseFloat(m[1])<0.02);
      };
      const isBorderedCard = el => {
        if(el.matches('button,a,input,select,textarea,svg,path,circle,span,i,small,b,strong,dialog'))return false;
        const cs=getComputedStyle(el);
        if(cs.display==='none'||cs.visibility==='hidden')return false;
        const r=el.getBoundingClientRect();
        if(r.width<140||r.height<48)return false;
        return parseFloat(cs.borderTopWidth)>=0.5&&isAlphaVis(cs.borderTopColor)&&parseFloat(cs.borderBottomWidth)>=0.5&&isAlphaVis(cs.borderBottomColor)&&parseFloat(cs.borderLeftWidth)>=0.5&&isAlphaVis(cs.borderLeftColor)&&parseFloat(cs.borderRightWidth)>=0.5&&isAlphaVis(cs.borderRightColor);
      };
      const cards=[...document.querySelectorAll('#app *')].filter(isBorderedCard);
      let maxDepth=0;
      for(const c of cards){
        let d=1, p=c.parentElement;
        while(p && p.id!=='app'){ if(isBorderedCard(p))d++; p=p.parentElement; }
        if(d>maxDepth)maxDepth=d;
      }
      return {
        htmlLum: lum(getComputedStyle(document.documentElement).backgroundColor),
        bodyLum: lum(getComputedStyle(document.body).backgroundColor),
        themeColor: (document.querySelector('meta[name="theme-color"]')?.content||'').toUpperCase(),
        sw: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        vw: innerWidth,
        maxCardDepth: maxDepth
      };
    })()`);
    pageAudits[item.name] = info;
    if (!isBaseline) {
      if (item.name === 'trend') await browser.screenshot('phase4-trend-360x475.png');
      if (item.name === 'report') await browser.screenshot('phase4-report-360x475.png');
      if (item.name === 'settings') await browser.screenshot('phase4-settings-360x475.png');
      if (item.name === 'planEditor') await browser.screenshot('phase4-plan-editor-360x475.png');
    }
  }
  const allPagesDark = Object.values(pageAudits).every(p => p.htmlLum < 0.15 && p.bodyLum < 0.15 && p.themeColor === '#0B0D0F' && p.sw <= p.vw + 1 && p.maxCardDepth <= 1);
  record('ac4_3_all_pages_dark', allPagesDark, { pageAudits });

  // 4. P1-1 + P1-3: Home computed borders/dots + tall-screen gaps <= 80px + FAB 0 overlap across 4 viewports (no-draft & with-draft)
  await seedSpace();
  await browser.setVp(360, 475);
  await sleep(140);
  const homeStyleCheck = await browser.evalJS(`(()=>{
    const card = document.querySelector('#homeTodayCard');
    const futDot = document.querySelector('#homeWeekStripBtn .homeWeekCell.isFuture .homeWeekDot');
    const pendDot = document.querySelector('#homeWeekStripBtn .homeWeekCell.isPendingToday .homeWeekDot');
    const cCs = card ? getComputedStyle(card) : null;
    const fCs = futDot ? getComputedStyle(futDot) : null;
    const pCs = pendDot ? getComputedStyle(pendDot) : null;
    return {
      cardBorderW: cCs ? parseFloat(cCs.borderTopWidth) : 0,
      futureStyle: fCs?.borderTopStyle || '',
      futureColor: fCs?.borderTopColor || '',
      pendingShadow: pCs?.boxShadow || ''
    };
  })()`);
  const p1_1_pass = homeStyleCheck.cardBorderW >= 1 && homeStyleCheck.futureStyle === 'dashed' && homeStyleCheck.futureColor !== 'rgba(0, 0, 0, 0)' && homeStyleCheck.pendingShadow.includes('inset');
  record('p1_1_home_borders_dots', p1_1_pass, homeStyleCheck);

  const measureHomeLayout = async () => browser.evalJS(`(()=>{
    const vis = el => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return null;
      const r = el.getBoundingClientRect();
      return (r.width >= 2 && r.height >= 2) ? r : null;
    };
    const blocks = ['.barhead', '#homeFeiStage', '#homeTodayCard', '.homeCtaWrap', '#bottomNav']
      .map(s => ({ sel: s, r: vis(document.querySelector(s)) })).filter(x => x.r);
    const gaps = [];
    for (let i = 0; i < blocks.length - 1; i++) {
      const g = +(blocks[i + 1].r.top - blocks[i].r.bottom).toFixed(1);
      gaps.push({ from: blocks[i].sel, to: blocks[i + 1].sel, gap: g });
    }
    const maxGap = gaps.reduce((m, x) => Math.max(m, x.gap), 0);
    const fab = document.querySelector('#feedbackFab');
    const fabR = vis(fab);
    const hits = [];
    if (fabR) {
      document.querySelectorAll('button,a,input,select,[data-a]').forEach(el => {
        if (el === fab || fab.contains(el)) return;
        const r = vis(el);
        if (!r) return;
        const ox = Math.min(fabR.right, r.right) - Math.max(fabR.left, r.left);
        const oy = Math.min(fabR.bottom, r.bottom) - Math.max(fabR.top, r.top);
        if (ox > 0.5 && oy > 0.5) hits.push({ id: el.id || el.dataset?.a || el.className, ox: +ox.toFixed(1), oy: +oy.toFixed(1) });
      });
    }
    return {
      vw: innerWidth, vh: innerHeight,
      sw: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      maxGap, gaps, fabOverlaps: hits
    };
  })()`);

  const homeLayoutAudits = {};
  for (const [w, h, shotName] of [[360, 475, null], [320, 568, null], [360, 764, 'phase4-home-360x764.png'], [390, 844, 'phase4-home-390x844.png']]) {
    await browser.evalJS(`S().draft=null;go('home');true`);
    await browser.setVp(w, h);
    await sleep(220);
    homeLayoutAudits[`noDraft_${w}x${h}`] = await measureHomeLayout();
    if (!isBaseline && shotName) await browser.screenshot(shotName);
  }
  // With active draft on Home across all 4 viewports (specifically targets P1-3 home_withDraft_390x844)
  await browser.evalJS(`newDraft(0,today(),false);go('home');true`);
  for (const [w, h, shotName] of [[360, 475, null], [320, 568, null], [360, 764, null], [390, 844, 'phase4-home-draft-390x844.png']]) {
    await browser.setVp(w, h);
    await browser.evalJS(`render();true`);
    await sleep(260);
    homeLayoutAudits[`withDraft_${w}x${h}`] = await measureHomeLayout();
    if (!isBaseline && shotName) await browser.screenshot(shotName);
  }
  const p1_3_pass = Object.entries(homeLayoutAudits).every(([k, v]) => {
    const gapOk = k.includes('390x844') || k.includes('360x764') ? v.maxGap <= 80 : true;
    return v.sw <= v.vw + 1 && v.fabOverlaps.length === 0 && gapOk;
  });
  record('p1_3_home_gaps_and_fab', p1_3_pass, homeLayoutAudits);

  // 5. P1-2: Self-hosted sync discard empty draft must NOT resurrect or hijack back to train
  syncStore.exists = false; syncStore.state = null; syncStore.revision = 0; syncStore.updatedAt = null; syncStore.postCount = 0;
  await browser.setVp(360, 475);
  await browser.evalJS(`(()=>{ localStorage.clear(); localStorage.setItem('training.selfhost.key.v1','qa-phase4-key'); return true; })()`);
  await browser.cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/preview/index.html?sync=1&mobile=1` });
  await browser.waitExpr(`typeof syncInitialized!=='undefined' && syncInitialized`, 'p1_2 real self-host sync ready', 12000);
  // Flow A: Start workout -> push empty draft to server -> discard -> auto-sync + history nav + reload -> must stay null & off train
  await browser.evalJS(`newDraft(0,today(),false);true`);
  await browser.waitExpr(`page==='train' && !!S().draft`, 'empty draft created');
  await waitFor(async () => !!(syncStore.state?.blank?.draft?.startedAt), 'empty draft pushed to server', 10000);
  const pushedStartA = syncStore.state.blank.draft.startedAt;
  await browser.evalJS(`handle('discard');true`);
  await browser.waitExpr(`page==='home' && !S().draft`, 'discarded to home');
  await waitFor(async () => syncStore.state?.blank?.draft === null, 'server draft cleared after discard', 10000);
  // Simulate stale remote still having the discarded empty draft on a pull
  const staleState = structuredClone(syncStore.state);
  staleState.blank.draft = { k: 0, date: await browser.evalJS(`today()`), startedAt: pushedStartA, updatedAt: pushedStartA + 1000, ex: [], entries: {} };
  syncStore.state = staleState;
  syncStore.revision += 1;
  syncStore.updatedAt = new Date(Date.now() + 2000).toISOString();
  await browser.evalJS(`syncWithServer({ trigger: 'manual' })`);
  await sleep(650);
  const afterSyncA = await browser.evalJS(`({ page, hasDraft: !!S().draft, hasTomb: !!(S().discardedDraftIds && S().discardedDraftIds[${JSON.stringify(String(pushedStartA))}]) })`);
  // Flow B: Quick backfill "按训练流程补录" -> push empty backfill draft -> discard -> sync -> never resurrects
  await browser.evalJS(`openQuickBackfillSheet(day(-3), 0); handle('qbStartFlow'); true`);
  await browser.waitExpr(`page==='train' && !!S().draft && !!S().draft.backfill`, 'backfill empty draft created');
  await waitFor(async () => !!(syncStore.state?.blank?.draft?.backfill), 'backfill empty draft pushed', 10000);
  await browser.evalJS(`handle('discard');true`);
  await browser.waitExpr(`page==='home' && !S().draft`, 'backfill draft discarded to home');
  await waitFor(async () => syncStore.state?.blank?.draft === null, 'server backfill draft cleared', 10000);
  await browser.cdp.send('Page.reload', { ignoreCache: true });
  await browser.waitExpr(`typeof syncInitialized!=='undefined' && syncInitialized`, 'reloaded after backfill discard', 12000);
  await sleep(450);
  const afterSyncB = await browser.evalJS(`({ page, hasDraft: !!S().draft, remoteDraftNull: ${JSON.stringify(syncStore.state?.blank?.draft === null)} })`);
  const p1_2_pass = afterSyncA.page === 'home' && !afterSyncA.hasDraft && afterSyncA.hasTomb && afterSyncB.page === 'home' && !afterSyncB.hasDraft && afterSyncB.remoteDraftNull;
  record('p1_2_sync_discard_no_resurrect', p1_2_pass, { afterSyncA, afterSyncB });
  // Navigate back to isolated preview URL for remaining viewport check
  await browser.evalJS(`localStorage.removeItem('training.selfhost.key.v1');true`);
  await browser.cdp.send('Page.navigate', { url: baseUrl });
  await browser.waitExpr(`typeof db!=='undefined' && typeof render==='function'`, 'returned to preview');

  // Extra viewport screenshot: 320x568 history
  await seedSpace();
  await browser.evalJS(`selected=day(-1);recordTab='history';go('history');true`);
  await browser.setVp(320, 568);
  await sleep(140);
  const home390Sw = homeLayoutAudits.noDraft_390x844.sw;
  const hist320Sw = await browser.evalJS(`document.documentElement.scrollWidth`);
  if (!isBaseline) await browser.screenshot('phase4-history-320x568.png');

  const navBtns = await browser.evalJS(`[...document.querySelectorAll('#bottomNav nav button')].map(b=>b.textContent.trim())`);
  record('r3_r7_viewports', home390Sw <= 391 && hist320Sw <= 321 && navBtns.length === 2 && navBtns[0] === '开练' && navBtns[1] === '记录', { home390Sw, hist320Sw, navBtns });
  record('runtime_errors', browser.pageErrors.length === 0, { pageErrors: browser.pageErrors });

  fs.mkdirSync(evidenceDir, { recursive: true });
  const outFile = path.join(evidenceDir, isBaseline ? 'phase4-baseline-metrics.json' : 'phase4-final-metrics.json');
  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch {}
  existing.mode = isBaseline ? 'phase4-baseline' : 'phase4-final';
  existing.recordedAt = new Date().toISOString();
  existing.browser = metrics;
  fs.writeFileSync(outFile, JSON.stringify(existing, null, 2));

  console.log(`\nPhase 4 Browser checks (${isBaseline ? 'BASELINE' : 'FINAL'}): ${Object.values(metrics).filter(x => x && typeof x === 'object' && x.pass).length}/${Object.values(metrics).filter(x => x && typeof x === 'object' && 'pass' in x).length} passed.`);
  await browser.close();
  server.close();
  if (!isBaseline && failures.length > 0) {
    console.error('FAILURES:\n' + failures.join('\n'));
    process.exit(1);
  }
}

main().catch(async err => {
  console.error(err && err.stack || err);
  process.exitCode = 1;
}).finally(async () => {
  try { if (activeBrowser) await activeBrowser.close(); } catch {}
  try { if (activeServer) activeServer.close(); } catch {}
});

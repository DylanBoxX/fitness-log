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
const evidenceDir = path.join(repoRoot, 'qa', 'phase3', 'evidence');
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
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'preview/index.html';
    const filePath = path.resolve(repoRoot, rel);
    if (!filePath.startsWith(path.resolve(repoRoot)) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(filePath));
  });
  return new Promise((resolve, reject) => {
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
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
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-phase3-'));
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
    await sleep(120);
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
  const screenshot = async name => {
    await evalJS(`(()=>{const l=document.querySelector('#live');if(l)l.innerHTML='';window.scrollTo(0,0);return true})()`);
    await sleep(90);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(evidenceDir, { recursive: true });
    const buf = Buffer.from(shot.data, 'base64');
    fs.writeFileSync(path.join(evidenceDir, name), buf);
    console.log(`ok - screenshot ${name} (${buf.length} bytes)`);
  };
  return { cdp, evalJS, setVp, waitExpr, clickEl, screenshot, pageErrors, close: async () => { cdp.close(); try { proc.kill(); } catch {} await sleep(200); try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {} } };
}

let activeServer = null, activeBrowser = null;

async function main() {
  const { server, port } = await startServer();
  activeServer = server;
  const browser = await launchBrowser();
  activeBrowser = browser;
  const baseUrl = `http://127.0.0.1:${port}/preview/index.html?preview=private&mobile=1`;

  await browser.setVp(360, 475);
  await browser.cdp.send('Page.navigate', { url: baseUrl });
  await browser.waitExpr(`typeof db!=='undefined' && typeof render==='function' && !!document.querySelector('#app')`, 'app boot');
  await sleep(200);

  const metrics = { mode: isBaseline ? 'phase3-baseline' : 'phase3-final', recordedAt: new Date().toISOString() };
  const failures = [];
  function record(key, pass, detail) {
    metrics[key] = { ...detail, pass };
    if (pass) console.log(`PASS [${key}]`, JSON.stringify(detail));
    else {
      console.log(`${isBaseline ? 'BASELINE-FAIL' : 'FAIL'} [${key}]`, JSON.stringify(detail));
      failures.push(`${key}: ${JSON.stringify(detail)}`);
    }
  }

  async function seedHomeWithHistory() {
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
      const d1=day(-2), d2=day(-1);
      b.days[d1]={photos:[],sessions:[{
        id:'hist-push',kind:0,startedAt:Date.now()-2*86400000,completedAt:Date.now()-2*86400000+2100000,durationSeconds:2100,
        sets:[
          {id:'hp1',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',pr:'weight',loggedAt:Date.now()-2*86400000+600000},
          {id:'hp2',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:Date.now()-2*86400000+900000},
          {id:'hp3',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:Date.now()-2*86400000+1200000}
        ]
      }]};
      b.days[d2]={photos:[],sessions:[{
        id:'hist-pull',kind:1,startedAt:Date.now()-86400000,completedAt:Date.now()-86400000+1800000,durationSeconds:1800,
        sets:[
          {id:'hl1',exerciseId:'barbell_row',name:'划船',muscle:'背',mode:'raw',w:55,r:10,feel:'just',loggedAt:Date.now()-86400000+600000},
          {id:'hl2',exerciseId:'barbell_row',name:'划船',muscle:'背',mode:'raw',w:55,r:10,feel:'just',loggedAt:Date.now()-86400000+900000}
        ]
      }]};
      b.pos=0; b.override=null; b.draft=null;
      db.blank=normalizeSpace(b,false);
      saveLocalOnly();
      go('home');
      return true;
    })()`);
    await sleep(220);
  }

  // Helper: inspect Home first screen at current viewport without scrolling
  async function inspectHomeFirstScreen() {
    return browser.evalJS(`(()=>{
      window.scrollTo(0,0);
      const vw=innerWidth, vh=innerHeight;
      const inFold = el => {
        if(!el)return false;
        const cs=getComputedStyle(el);
        if(cs.display==='none'||cs.visibility==='hidden'||parseFloat(cs.opacity)<0.05)return false;
        const r=el.getBoundingClientRect();
        return r.width>1 && r.height>1 && r.top >= -1 && r.bottom <= vh + 2 && r.left >= -1 && r.right <= vw + 2;
      };
      const visRect = el => {
        if(!el)return null;
        const cs=getComputedStyle(el);
        if(cs.display==='none'||cs.visibility==='hidden'||parseFloat(cs.opacity)<0.05)return null;
        const r=el.getBoundingClientRect();
        if(r.width<1||r.height<1)return null;
        if(r.bottom<=0||r.top>=vh||r.right<=0||r.left>=vw)return null;
        return {l:+r.left.toFixed(1),t:+r.top.toFixed(1),r:+r.right.toFixed(1),b:+r.bottom.toFixed(1),w:+r.width.toFixed(1),h:+r.height.toFixed(1)};
      };
      const clickables = [...document.querySelectorAll('button,[data-a],a[href],[role="button"]')].filter(el => {
        if(el.closest('dialog:not([open])'))return false;
        const parentC=el.parentElement?.closest('button,[data-a],a[href],[role="button"]');
        if(parentC && parentC !== el) return false;
        return !!visRect(el);
      });
      const clickableLabels = clickables.map(el => (el.getAttribute('aria-label') || el.textContent || el.id || el.dataset.a || '').replace(/\\s+/g,' ').trim().slice(0,30));

      // Count visible bordered card containers on first screen (excluding small buttons/pills/badges/nav/fab)
      const isAlphaVisible = col => {
        if(!col || col==='transparent' || col==='rgba(0, 0, 0, 0)')return false;
        const m=col.match(/rgba\\([^,]+,[^,]+,[^,]+,\\s*([0-9.]+)\\)/);
        if(m && parseFloat(m[1]) < 0.02)return false;
        return true;
      };
      const borderedCards = [...document.querySelectorAll('#app *')].filter(el => {
        if(el.matches('button,a,input,select,textarea,svg,path,circle,span,i,small,b,strong'))return false;
        const r=visRect(el);
        if(!r || r.w < 120 || r.h < 44)return false;
        const cs=getComputedStyle(el);
        const bw=Math.max(parseFloat(cs.borderTopWidth)||0, parseFloat(cs.borderRightWidth)||0, parseFloat(cs.borderBottomWidth)||0, parseFloat(cs.borderLeftWidth)||0);
        const hasFullBorder=(parseFloat(cs.borderTopWidth)>=0.5&&isAlphaVisible(cs.borderTopColor))&&(parseFloat(cs.borderBottomWidth)>=0.5&&isAlphaVisible(cs.borderBottomColor))&&(parseFloat(cs.borderLeftWidth)>=0.5&&isAlphaVisible(cs.borderLeftColor))&&(parseFloat(cs.borderRightWidth)>=0.5&&isAlphaVisible(cs.borderRightColor));
        return bw>=0.5 && hasFullBorder;
      }).map(el => el.id || el.className || el.tagName);

      const feiEl = document.querySelector('#homeFeiStage .fei-studio-img, #homeFeiStage .fei-3d-actor, .homeFeiStage .fei-studio-img, .homeFeiStage .fei-3d-actor');
      const splitEl = document.querySelector('.homeSplitTitle');
      const greetEl = document.querySelector('#homeFeiGreeting');
      const weekEl = document.querySelector('#homeWeekStripBtn, .homeWeekStrip');
      const weekDots = weekEl ? weekEl.querySelectorAll('.homeWeekDot, .weekDot').length : 0;
      const checklistEl = document.querySelector('#homeChecklistBarBtn');
      const ctaEl = document.querySelector('.homeStartBtn');
      const fab = document.querySelector('#feedbackFab');
      const fabBox = visRect(fab);
      const fabHits = [];
      if (fabBox) {
        for (const el of clickables) {
          if (el === fab || el.contains(fab)) continue;
          const b = visRect(el);
          if (b && !(b.r <= fabBox.l + 0.5 || b.l >= fabBox.r - 0.5 || b.b <= fabBox.t + 0.5 || b.t >= fabBox.b - 0.5)) {
            fabHits.push((el.id || el.dataset.a || el.className || '').slice(0,24));
          }
        }
      }
      const bg = getComputedStyle(document.body).backgroundColor;
      const mRgb = bg.match(/\\d+/g)?.map(Number) || [255,255,255];
      const bgLum = (0.2126*mRgb[0] + 0.7152*mRgb[1] + 0.0722*mRgb[2]) / 255;
      const navBtns = [...document.querySelectorAll('#bottomNav nav button')].filter(b => !!visRect(b)).map(b => b.textContent.trim());
      return {
        vw, vh,
        scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        scrollHeight: document.documentElement.scrollHeight,
        feiInFold: inFold(feiEl),
        splitInFold: inFold(splitEl),
        splitText: splitEl?.textContent?.trim() || '',
        greetInFold: inFold(greetEl),
        greetText: greetEl?.textContent?.trim() || '',
        weekInFold: inFold(weekEl),
        weekDots,
        checklistInFold: inFold(checklistEl),
        ctaInFold: inFold(ctaEl),
        clickableCount: clickables.length,
        clickableLabels,
        borderedCardCount: borderedCards.length,
        borderedCards,
        fabBox,
        fabIntersections: fabHits.length,
        fabHits,
        bg, bgLum: +bgLum.toFixed(3),
        navBtns
      };
    })()`);
  }

  // 1. AC3.1 & AC3.2: 360x475 Home First Screen
  await seedHomeWithHistory();
  await browser.setVp(360, 475);
  await sleep(160);
  const home360 = await inspectHomeFirstScreen();
  const ac31Pass = home360.feiInFold && home360.splitInFold && home360.greetInFold && home360.greetText.length >= 4 && home360.weekInFold && home360.weekDots === 7 && home360.ctaInFold && home360.scrollWidth <= 361;
  record('ac3_1', ac31Pass, {
    feiInFold: home360.feiInFold, splitInFold: home360.splitInFold, splitText: home360.splitText,
    greetInFold: home360.greetInFold, greetText: home360.greetText,
    weekInFold: home360.weekInFold, weekDots: home360.weekDots,
    checklistInFold: home360.checklistInFold, ctaInFold: home360.ctaInFold,
    bgLum: home360.bgLum, scrollWidth: home360.scrollWidth
  });
  const ac32Pass = home360.clickableCount <= 8 && home360.borderedCardCount <= 1 && home360.fabIntersections === 0;
  record('ac3_2', ac32Pass, {
    clickableCount: home360.clickableCount, clickableLabels: home360.clickableLabels,
    borderedCardCount: home360.borderedCardCount, borderedCards: home360.borderedCards,
    fabIntersections: home360.fabIntersections, fabHits: home360.fabHits
  });
  if (!isBaseline) await browser.screenshot('phase3-home-360x475.png');

  // R7 Bottom nav check
  record('r7_nav', home360.navBtns.length === 2 && home360.navBtns[0] === '开练' && home360.navBtns[1] === '记录', { navBtns: home360.navBtns });

  // Multi-viewport Home check (320x568 & 390x844)
  await browser.setVp(320, 568);
  await sleep(140);
  const home320 = await inspectHomeFirstScreen();
  if (!isBaseline) await browser.screenshot('phase3-home-320x568.png');
  await browser.setVp(390, 844);
  await sleep(140);
  const home390 = await inspectHomeFirstScreen();
  if (!isBaseline) await browser.screenshot('phase3-home-390x844.png');
  record('r3_home_viewports',
    home320.scrollWidth <= 321 && home320.ctaInFold && home320.fabIntersections === 0 &&
    home390.scrollWidth <= 391 && home390.ctaInFold && home390.fabIntersections === 0,
    {
      vp320: { sw: home320.scrollWidth, ctaInFold: home320.ctaInFold, fabHits: home320.fabIntersections },
      vp390: { sw: home390.scrollWidth, ctaInFold: home390.ctaInFold, fabHits: home390.fabIntersections }
    }
  );

  // 2. AC3.6: Fei switch OFF on Home -> cat-free minimal layout, all core elements still visible
  await browser.setVp(360, 475);
  await sleep(120);
  await browser.clickEl('#openGlobalSettingsBtn', 'open global settings from home');
  await browser.waitExpr(`page==='settings' && !!document.querySelector('#feiCompanionToggle')`, 'settings page open');
  await browser.clickEl('#feiCompanionToggle', 'toggle Fei off');
  await browser.waitExpr(`feiCompanionEnabled()===false`, 'Fei disabled');
  await browser.evalJS(`go('home');true`);
  await sleep(180);
  const homeNoFei = await inspectHomeFirstScreen();
  const hasAnyFeiDom = await browser.evalJS(`document.querySelectorAll('.fei-home-stage,.fei-studio-img,.fei-3d-actor,.fei-perch,.fei-rest-depth').length`);
  const ac36Pass = hasAnyFeiDom === 0 && homeNoFei.splitInFold && homeNoFei.greetInFold && homeNoFei.weekInFold && homeNoFei.checklistInFold && homeNoFei.ctaInFold && homeNoFei.clickableCount <= 8;
  record('ac3_6_no_fei_home', ac36Pass, {
    hasAnyFeiDom, splitInFold: homeNoFei.splitInFold, greetInFold: homeNoFei.greetInFold,
    weekInFold: homeNoFei.weekInFold, checklistInFold: homeNoFei.checklistInFold,
    ctaInFold: homeNoFei.ctaInFold, clickableCount: homeNoFei.clickableCount
  });
  if (!isBaseline) await browser.screenshot('phase3-home-no-fei-360x475.png');

  // Re-enable Fei
  await browser.evalJS(`setFeiCompanionEnabled(true);saveLocalOnly();go('home');true`);
  await sleep(160);

  // 3. Home Checklist Drawer + Start Ritual (only run interaction assertions when elements exist or final)
  const hasChecklistBar = await browser.evalJS(`!!document.querySelector('#homeChecklistBarBtn')`);
  if (hasChecklistBar) {
    await browser.clickEl('#homeChecklistBarBtn', 'open home checklist drawer');
    await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#moveList [data-a="toggleMoveTarget"]')`, 'home checklist drawer open');
    const drawerRows = await browser.evalJS(`document.querySelectorAll('#moveList .swipeRow').length`);
    if (!isBaseline) await browser.screenshot('phase3-home-checklist-360x475.png');
    await browser.clickEl('#dlg [data-a="close"]', 'close home checklist drawer');
    await browser.waitExpr(`!$('#dlg').open`, 'checklist drawer closed');

    // Start workout ritual check
    await browser.clickEl('.homeStartBtn', 'start workout from home');
    await sleep(90);
    const ritualShown = await browser.evalJS(`!!document.querySelector('#startRitualOverlay')`);
    await browser.waitExpr(`page==='train' && !document.querySelector('#startRitualOverlay')`, 'ritual auto-completes into train', 2500);

    // Reduced-motion skips ritual immediately
    await browser.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await browser.evalJS(`S().draft=null;saveLocalOnly();go('home');true`);
    await sleep(120);
    await browser.clickEl('.homeStartBtn', 'start workout with reduced motion');
    await sleep(40);
    const ritualSkippedRM = await browser.evalJS(`page==='train' && !document.querySelector('#startRitualOverlay')`);
    await browser.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    record('home_checklist_and_ritual', drawerRows === 3 && ritualShown && ritualSkippedRM, { drawerRows, ritualShown, ritualSkippedRM });
  } else {
    record('home_checklist_and_ritual', false, { hasChecklistBar: false });
  }

  // 4. Train Fei linkage (lastSet + fatigue) at 360x475
  await browser.evalJS(`(()=>{
    S().draft=null;
    newDraft(0,today(),false);
    handle('skipWarmup');
    const d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),formal=rows.filter(x=>!x.warmup);
    formal[0].done=true;formal[0].feel='just';formal[0].loggedSetId='ls1';
    formal[1].done=true;formal[1].feel='just';formal[1].loggedSetId='ls2';
    d.entries[row[5]]=[
      {id:'ls1',exerciseId:row[4],name:row[0],w:60,r:8,feel:'just',warmup:false},
      {id:'ls2',exerciseId:row[4],name:row[0],w:60,r:8,feel:'just',warmup:false}
    ];
    d.activeRowIdx[row[5]]=rows.indexOf(formal[2]);
    saveLocalOnly();render();return true;
  })()`);
  await sleep(180);
  const lastSetInfo = await browser.evalJS(`(()=>{
    const p=document.querySelector('[data-fei-perch]');
    const sh=document.documentElement.scrollHeight;
    const clickables=[...document.querySelectorAll('#app button,#app [data-a]')].filter(el=>{const cs=getComputedStyle(el),r=el.getBoundingClientRect();return cs.display!=='none'&&cs.visibility!=='hidden'&&r.width>1&&r.height>1}).length;
    return {mode:p?.dataset?.feiPerch||'',text:p?.textContent?.trim()||'',sh,clickables};
  })()`);
  if (!isBaseline) await browser.screenshot('phase3-train-lastset-360x475.png');

  await browser.evalJS(`(()=>{
    const d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),formal=rows.filter(x=>!x.warmup);
    formal[0].feel='fail';formal[1].feel='fail';
    d.entries[row[5]][0].feel='fail';d.entries[row[5]][1].feel='fail';
    saveLocalOnly();render();return true;
  })()`);
  await sleep(180);
  const fatigueInfo = await browser.evalJS(`(()=>{
    const p=document.querySelector('[data-fei-perch]');
    const sh=document.documentElement.scrollHeight;
    const clickables=[...document.querySelectorAll('#app button,#app [data-a]')].filter(el=>{const cs=getComputedStyle(el),r=el.getBoundingClientRect();return cs.display!=='none'&&cs.visibility!=='hidden'&&r.width>1&&r.height>1}).length;
    return {mode:p?.dataset?.feiPerch||'',text:p?.textContent?.trim()||'',sh,clickables};
  })()`);
  if (!isBaseline) await browser.screenshot('phase3-train-fatigue-360x475.png');
  // v26: +1 clickable on train screen for owner-approved #trainMediaBtn (<= 13); v29: +2 for owner-approved reps stepper -/+ (<= 15)
  record('train_fei_states',
    lastSetInfo.mode === 'lastSet' && lastSetInfo.sh <= 476 && lastSetInfo.clickables <= 15 &&
    fatigueInfo.mode === 'fatigue' && fatigueInfo.sh <= 476 && fatigueInfo.clickables <= 15,
    { lastSetInfo, fatigueInfo }
  );

  // 5. AC3.4 & AC3.5: Volume-drop Summary & Dark Share Page + 900px Poster
  await browser.evalJS(`(()=>{
    db.mode='blank';db.guided=true;db.realStarted=true;
    db.blank=normalizeSpace(null,false);
    const sp=S();
    sp.settings={...(sp.settings||{}),feiCompanion:true,feiCompanionAt:Date.now()};
    const dPrev=day(-3), dCur=today();
    sp.days[dPrev]={photos:[],sessions:[{
      id:'drop-prev',kind:0,startedAt:Date.now()-3*86400000,completedAt:Date.now()-3*86400000+2400000,durationSeconds:2400,
      sets:[
        {id:'dp1',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:100,r:10,feel:'just',loggedAt:Date.now()-3*86400000+600000},
        {id:'dp2',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:100,r:10,feel:'just',loggedAt:Date.now()-3*86400000+900000},
        {id:'dp3',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:100,r:10,feel:'just',loggedAt:Date.now()-3*86400000+1200000},
        {id:'dp4',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:100,r:10,feel:'just',loggedAt:Date.now()-3*86400000+1500000}
      ]
    }]};
    sp.days[dCur]={photos:[],sessions:[{
      id:'drop-cur',kind:0,startedAt:Date.now()-1800000,completedAt:Date.now(),durationSeconds:1800,
      sets:[
        {id:'dc1',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:80,r:8,feel:'just',loggedAt:Date.now()-1200000},
        {id:'dc2',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:80,r:8,feel:'just',loggedAt:Date.now()-900000},
        {id:'dc3',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:80,r:8,feel:'just',loggedAt:Date.now()-600000}
      ]
    }]};
    summaryInfo={date:dCur,sessionId:'drop-cur',k:0,prevDate:dPrev,prevSessionId:'drop-prev'};
    saveLocalOnly();
    go('summary');
    return true;
  })()`);
  await sleep(220);

  const summaryCheck = await browser.evalJS(`(()=>{
    const root=document.querySelector('#postWorkoutReview');
    const clone=root.cloneNode(true);
    clone.querySelectorAll('details:not([open])').forEach(d=>d.remove());
    const visibleText=clone.textContent.replace(/\\s+/g,' ').trim();
    const negRe=/([-−]\\s*\\d+\\s*(kg|%|组|分钟|秒)|↓|比上次少|下降)/i;
    const hasNegDefault=negRe.test(visibleText);
    const details=document.querySelector('#summaryDetailCompare');
    let expandedHasNeg=false;
    if(details){details.open=true;expandedHasNeg=negRe.test(details.textContent);details.open=false;}
    const bg=getComputedStyle(document.body).backgroundColor;
    const mRgb=bg.match(/\\d+/g)?.map(Number)||[255,255,255];
    const bgLum=(0.2126*mRgb[0]+0.7152*mRgb[1]+0.0722*mRgb[2])/255;
    const hasFeiCelebration=!!document.querySelector('.fei-summary-hero, #summaryFeiHero');
    return {hasNegDefault,hasDetails:!!details,expandedHasNeg,bgLum:+bgLum.toFixed(3),hasFeiCelebration,sample:visibleText.slice(0,220)};
  })()`);
  if (!isBaseline) await browser.screenshot('phase3-summary-drop-360x475.png');

  // Open Share Card page and capture canvas texts + poster PNG
  await browser.evalJS(`(()=>{
    window.__p3PosterTexts=[];
    const proto=CanvasRenderingContext2D.prototype;
    if(!proto.__p3Wrapped){
      const orig=proto.fillText;
      proto.fillText=function(t,...rest){window.__p3PosterTexts.push(String(t||''));return orig.call(this,t,...rest)};
      proto.__p3Wrapped=true;
    }
    return true;
  })()`);
  await browser.clickEl('[data-a="openShareCard"]', 'open share card from summary');
  await browser.waitExpr(`page==='shareCard' && document.querySelector('#shareCardImg')?.src?.startsWith('data:image/png;base64,')`, 'share card rendered');
  await sleep(200);

  const shareCheck = await browser.evalJS(`(()=>{
    const domText=document.querySelector('#app').textContent.replace(/\\s+/g,' ').trim();
    const devRe=/(Canvas|900\\s*宽|900px|离屏|PNG\\s*引擎)/i;
    const devMatch=domText.match(devRe);
    const negRe=/([-−]\\s*\\d+\\s*(kg|%|组|分钟|秒)|↓|比上次少|下降)/i;
    const posterTexts=(window.__p3PosterTexts||[]).slice();
    const posterJoined=posterTexts.join(' | ');
    const posterHasNeg=negRe.test(posterJoined);
    const bg=getComputedStyle(document.body).backgroundColor;
    const mRgb=bg.match(/\\d+/g)?.map(Number)||[255,255,255];
    const bgLum=(0.2126*mRgb[0]+0.7152*mRgb[1]+0.0722*mRgb[2])/255;
    const img=document.querySelector('#shareCardImg');
    return {
      hasDevCopy:!!devMatch, devMatched:devMatch?devMatch[0]:null,
      posterHasNeg, posterSample:posterTexts.filter(t=>/较上次|本周|连续|kg|总训练量/.test(t)).slice(0,8),
      bgLum:+bgLum.toFixed(3),
      imgW:img?.naturalWidth||0, imgH:img?.naturalHeight||0,
      dataUrl:shareState?.dataUrl||''
    };
  })()`);
  if (!isBaseline) {
    await browser.screenshot('phase3-share-360x475.png');
    if (shareCheck.dataUrl.startsWith('data:image/png;base64,')) {
      fs.writeFileSync(path.join(evidenceDir, 'phase3-share-drop-poster-900.png'), Buffer.from(shareCheck.dataUrl.split(',')[1], 'base64'));
      console.log(`ok - exported poster phase3-share-drop-poster-900.png (${shareCheck.imgW}x${shareCheck.imgH})`);
    }
  }
  const ac34Pass = !summaryCheck.hasNegDefault && summaryCheck.hasDetails && summaryCheck.expandedHasNeg && summaryCheck.bgLum < 0.15 && summaryCheck.hasFeiCelebration && !shareCheck.posterHasNeg && shareCheck.imgW === 900;
  record('ac3_4_summary_and_poster', ac34Pass, {
    summary: summaryCheck,
    posterHasNeg: shareCheck.posterHasNeg,
    posterSample: shareCheck.posterSample,
    shareBgLum: shareCheck.bgLum,
    imgW: shareCheck.imgW, imgH: shareCheck.imgH
  });
  record('ac3_5_share_dom', !shareCheck.hasDevCopy && shareCheck.bgLum < 0.15, {
    hasDevCopy: shareCheck.hasDevCopy, devMatched: shareCheck.devMatched, shareBgLum: shareCheck.bgLum
  });

  record('runtime_errors', browser.pageErrors.length === 0, { pageErrors: browser.pageErrors });

  fs.mkdirSync(evidenceDir, { recursive: true });
  const outFile = path.join(evidenceDir, isBaseline ? 'phase3-baseline-metrics.json' : 'phase3-final-metrics.json');
  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch {}
  existing.mode = isBaseline ? 'phase3-baseline' : 'phase3-final';
  existing.recordedAt = new Date().toISOString();
  existing.browser = metrics;
  fs.writeFileSync(outFile, JSON.stringify(existing, null, 2));

  console.log(`\nPhase 3 Browser checks (${isBaseline ? 'BASELINE' : 'FINAL'}): ${Object.values(metrics).filter(x => x && typeof x === 'object' && x.pass).length}/${Object.values(metrics).filter(x => x && typeof x === 'object' && 'pass' in x).length} passed.`);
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

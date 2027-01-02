import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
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

function startStaticServer() {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
  const server = http.createServer((req, res) => {
    try {
      let rel = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/^\/+/, '') || 'preview/index.html';
      const file = path.resolve(repoRoot, rel);
      if (!file.startsWith(path.resolve(repoRoot)) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(file));
    } catch (err) { res.writeHead(500); res.end(String(err)); }
  });
  return new Promise((resolve, reject) => { server.on('error', reject); server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })); });
}

async function launchBrowser() {
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-ux-round1-'));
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
  return { cdp, evalJS, pageErrors, close: async () => { cdp.close(); try { proc.kill(); } catch {} await sleep(220); try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {} } };
}

async function main() {
  const { server, port } = await startStaticServer();
  const base = `http://127.0.0.1:${port}`;
  const browser = await launchBrowser();
  const { cdp, evalJS, pageErrors } = browser;
  const bootExpr = `document.readyState==='complete' && typeof newDraft==='function' && typeof handle==='function' && typeof S==='function'`;
  const waitExpr = (expr, label, timeout = 12000) => waitFor(async () => { try { return !!(await evalJS(`(${expr})`)); } catch { return false; } }, label, timeout);
  const setVp = async (w, h) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: true, screenWidth: w, screenHeight: h });
    await sleep(100);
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
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await sleep(110);
    return info;
  };
  const resetPage = async () => {
    await cdp.send('Page.navigate', { url: `${base}/preview/index.html?preview=private&mobile=1` });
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

  async function layoutScenario(vp) {
    await resetPage();
    await seedWorkout();
    await sleep(80);
    const trainGeo = JSON.parse(await evalJS(`JSON.stringify((()=>{
      const r=el=>{const x=document.querySelector(el)?.getBoundingClientRect();return x?{top:x.top,bottom:x.bottom,left:x.left,right:x.right,height:x.height}:null};
      const rail=document.querySelector('.setRail'),cta=document.querySelector('.trainCtaBar');
      const center=rail?document.elementFromPoint(Math.max(0,Math.min(innerWidth-1,rail.getBoundingClientRect().left+rail.getBoundingClientRect().width/2)),Math.max(0,Math.min(innerHeight-1,rail.getBoundingClientRect().top+rail.getBoundingClientRect().height/2))):null;
      return {rail:r('.setRail'),cta:r('.trainCtaBar'),scrollHeight:document.documentElement.scrollHeight,innerHeight,railHit:!!center&&(center===rail||!!center.closest('.setRail,.setRailSummaryBtn'))};
    })())`));
    assert.ok(trainGeo.rail && trainGeo.cta, 'train rail and CTA exist');
    assert.ok(trainGeo.rail.bottom <= trainGeo.cta.top + 0.5, `${vp.name}: setRail bottom ${trainGeo.rail.bottom} must not be covered by CTA top ${trainGeo.cta.top}`);
    assert.ok(trainGeo.scrollHeight <= trainGeo.innerHeight + 1, `${vp.name}: train first screen should not need vertical scroll (${trainGeo.scrollHeight} > ${trainGeo.innerHeight})`);
    assert.equal(trainGeo.railHit, true, `${vp.name}: set rail center should be hittable`);

    // Summary page with a synthetic session.
    const sumGeo = JSON.parse(await evalJS(`JSON.stringify((()=>{
      const t=Date.now()-600000;const sets=[];
      for(let i=0;i<3;i++)sets.push({id:'ls'+i,exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40+i*2.5,r:8,loggedAt:t+i*60000,rest:{startedAt:t+i*60000,plannedSeconds:90,addedSeconds:0,actualSeconds:90,skipped:false,reason:i===2?'finish':'natural',endedAt:t+i*60000+90000}});
      S().draft=null;S().days[today()]={sessions:[{id:'sess-ux',kind:0,startedAt:t,completedAt:t+540000,durationSeconds:540,sets,notes:{},samplePhotoId:''}],photos:[]};
      summaryInfo={date:today(),sessionId:'sess-ux',k:0};page='summary';render();window.scrollTo(0,0);
      const r=el=>{const x=document.querySelector(el)?.getBoundingClientRect();return x?{top:x.top,bottom:x.bottom,left:x.left,right:x.right,width:x.width,height:x.height}:null};
      const p=document.querySelector('.summaryActions .prime');const pr=p?.getBoundingClientRect();
      const hit=p&&pr?document.elementFromPoint(pr.left+pr.width/2,pr.top+pr.height/2):null;
      return {primary:r('.summaryActions .prime'),secondary:r('.summarySecondaryRow'),actions:r('.summaryActions'),innerHeight,primaryHit:!!hit&&(hit===p||!!hit.closest('.summaryActions .prime'))};
    })())`));
    assert.ok(sumGeo.primary && sumGeo.primary.top >= 0 && sumGeo.primary.bottom <= sumGeo.innerHeight + 0.5, `${vp.name}: summary primary action must be fully visible`);
    assert.equal(sumGeo.primaryHit, true, `${vp.name}: summary primary action should be clickable in first screen`);
    if (vp.h <= 520) assert.ok(sumGeo.secondary && sumGeo.secondary.bottom <= sumGeo.innerHeight + 0.5, `${vp.name}: summary secondary actions visible`);

    // Share card page and export resolution.
    const shareGeo = JSON.parse(await evalJS(`(async()=>{
      openShareCard('summary',today(),'sess-ux');
      await new Promise(resolve=>{const img=document.querySelector('#shareCardImg');if(img&&img.complete&&img.naturalWidth>0)return resolve();const t=setInterval(()=>{const i=document.querySelector('#shareCardImg');if(i&&i.complete&&i.naturalWidth>0){clearInterval(t);resolve();}},40);setTimeout(()=>{clearInterval(t);resolve();},15000)});
      window.scrollTo(0,0);
      const r=el=>{const x=document.querySelector(el)?.getBoundingClientRect();return x?{top:x.top,bottom:x.bottom,left:x.left,right:x.right,width:x.width,height:x.height}:null};
      const save=document.querySelector('#saveCardImgBtn'),share=document.querySelector('#shareCardNativeBtn');
      const sr=save?.getBoundingClientRect(),hr=share?.getBoundingClientRect();
      const saveHit=sr&&document.elementFromPoint(sr.left+sr.width/2,sr.top+sr.height/2);
      const shareHit=hr&&document.elementFromPoint(hr.left+hr.width/2,hr.top+hr.height/2);
      return JSON.stringify({save:r('#saveCardImgBtn'),share:r('#shareCardNativeBtn'),actions:r('.shareActions'),img:r('#shareCardImg'),innerHeight,naturalWidth:document.querySelector('#shareCardImg')?.naturalWidth,naturalHeight:document.querySelector('#shareCardImg')?.naturalHeight,saveHit:!!saveHit&&(saveHit===save||!!saveHit.closest('#saveCardImgBtn')),shareHit:!!shareHit&&(shareHit===share||!!shareHit.closest('#shareCardNativeBtn')),previewMatches:document.querySelector('#shareCardImg')?.getAttribute('src')===shareState.dataUrl});
    })()`));
    assert.equal(shareGeo.naturalWidth, 900, 'export PNG remains full 900px width');
    assert.equal(shareGeo.previewMatches, true);
    assert.ok(shareGeo.save && shareGeo.save.top >= 0 && shareGeo.save.bottom <= shareGeo.innerHeight + 0.5, `${vp.name}: save button reachable in first screen`);
    assert.ok(shareGeo.share && shareGeo.share.top >= 0 && shareGeo.share.bottom <= shareGeo.innerHeight + 0.5, `${vp.name}: share button reachable in first screen`);
    assert.equal(shareGeo.saveHit, true, `${vp.name}: save button hit target reachable without scrolling poster`);
    assert.equal(shareGeo.shareHit, true, `${vp.name}: share button hit target reachable without scrolling poster`);
    console.log(`ok - ${vp.name} layout: rail<=CTA, summary primary/secondary visible, share actions可视, 900px export`);
  }

  async function quickNumScenario300() {
    await setVp(360, 300);
    await resetPage();
    await seedWorkout();
    await clickAny('#heroRepsTrigger', 'open reps quick input');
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
    assert.ok(geo.stepScroll > geo.stepClient, `step grid should overflow internally at 300px (${geo.stepScroll}>${geo.stepClient})`);
    await clickAny('.quickNumActions [data-a="close"]', 'cancel quick input');
    await waitExpr(`!$('#dlg').open`, 'quick input closes');
    console.log('ok - 360x300 quick number sheet: input + cancel/confirm visible, step area internally scrollable');
  }

  async function crossRestScenario(vp) {
    await resetPage();
    const seeded = await seedWorkout({ flyGroups: 3, benchGroups: 2 });
    const [slotA, slotB] = seeded.slots;
    await logCurrent();
    await waitExpr(`$('#dlg').open===false && S().draft.deadline>Date.now()`, 'rest starts after set');
    await clickAny('.trainTopBar [data-a="openTrainChecklist"]', 'open checklist');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#trainChecklistList')`, 'checklist open');
    await clickAny(`#trainChecklistList [data-a="jump"][data-v="${slotB}"]`, 'jump to other exercise');
    await waitExpr(`S().draft.currentSlot===${JSON.stringify(slotB)} && !!document.querySelector('.floatRestBar')`, 'cross rest floating pill');
    const before = JSON.parse(await evalJS(`JSON.stringify({slot:S().draft.currentSlot,title:document.querySelector('.trainExTitle')?.textContent.trim(),collapsed:S().draft.restCollapsed})`));
    assert.equal(before.slot, slotB);
    await clickAny('.floatRestMain', 'expand floating rest');
    await waitExpr(`!!document.querySelector('.restHero') && !!document.querySelector('[data-a="returnRestOrigin"]')`, 'cross rest expanded without switching');
    const expanded = JSON.parse(await evalJS(`JSON.stringify({slot:S().draft.currentSlot,title:document.querySelector('.trainExTitle')?.textContent.trim(),collapsed:S().draft.restCollapsed,hasOriginBtn:!!document.querySelector('[data-a="returnRestOrigin"]'),hasClockBtn:!!document.querySelector('#clock[data-a="openRestTimerSheet"]')})`));
    assert.equal(expanded.slot, slotB, 'expanding rest must not steal current exercise');
    assert.equal(expanded.title, '卧推 · 杠铃');
    assert.equal(expanded.collapsed, false);
    assert.equal(expanded.hasOriginBtn, true);
    assert.equal(expanded.hasClockBtn, true);
    await clickAny('#clock[data-a="openRestTimerSheet"]', 'open rest timer sheet in cross view');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="shorten"]')`, 'shorten button in timer sheet');
    await clickAny('#dlg [data-a="shorten"]', 'shorten rest in cross view');
    assert.equal(await evalJS(`S().draft.currentSlot`), slotB, 'adjusting rest keeps current exercise');
    await clickAny('[data-a="returnRestOrigin"]', 'return to rest origin');
    await waitExpr(`S().draft.currentSlot===${JSON.stringify(slotA)}`, 'back to origin exercise');
    assert.equal(await evalJS(`document.querySelector('.trainExTitle')?.textContent.trim()`), '绳索飞鸟');
    console.log(`ok - ${vp.name} cross-exercise rest expansion keeps current exercise and can return to origin`);
  }

  async function homePrefillScenario(vp) {
    await resetPage();
    await evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let b=db.blank;b.plans[0]=[['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench']];
      db.blank=normalizeSpace(b,false);let done=dateObj(day(-2)).getTime()+6*3600000;
      db.blank.days[day(-2)]={sessions:[{id:'prev-three',kind:0,startedAt:done-1800000,completedAt:done,durationSeconds:1800,sets:[
        {id:'p1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:done-1700000},
        {id:'p2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:done-1690000},
        {id:'p3',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:done-1680000}
      ],notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();newDraft(0,today(),false);render();
    })()`);
    await sleep(100);
    const prefillSt = JSON.parse(await evalJS(`JSON.stringify((()=>{let d=S().draft,rows=d.setRows[d.ex[0][5]].filter(x=>!x.warmup);return {hasHint:!!document.querySelector('.warmupPrefillHint'),w:rows[0]?.w,r:rows[0]?.r}})())`));
    assert.equal(prefillSt.hasHint, false, 'Phase 2 removes redundant warmupPrefillHint');
    assert.equal(prefillSt.w, 40, 'formal sets still prefill weight 40');
    assert.equal(prefillSt.r, 8, 'formal sets still prefill reps 8');
    await logCurrent();
    await skipRest();
    await clickAny('.trainHomeBtn', 'return home while draft active');
    await waitExpr(`page==='home' && !!document.querySelector('.homeFeiSubStat')`, 'home draft visible');
    const homeText = await evalJS(`document.querySelector('.homeFeiSubStat').textContent.replace(/\\s+/g,' ').trim()`);
    assert.ok(homeText.includes('已记 0 / 3 组'), 'home counts formal progress: ' + homeText);
    assert.ok(!homeText.includes('已记 1 / 3 组'), 'warmup does not inflate formal progress: ' + homeText);
    assert.ok(!homeText.includes('已记录 1 /'), 'no contradictory total count');
    console.log(`ok - ${vp.name} home draft counts split formal/warmup and warmup screen explains formal prefill`);
  }

  async function shareContentScenario(vp) {
    await resetPage();
    const texts = JSON.parse(await evalJS(`(async()=>{
      window.__uxTexts=[];const proto=CanvasRenderingContext2D.prototype,orig=proto.fillText;
      if(!proto.__uxPatched){proto.__uxPatched=true;proto.fillText=function(text,x,y){window.__uxTexts.push(String(text));return orig.apply(this,arguments)}};
      const vertical={id:'v',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w:15,r:10,side:'both',plateScope:'perSide'};
      const total={...vertical,id:'t',w:30,r:10,side:'total',plateScope:'total'};
      const mixed={id:'mixed-ux',kind:0,startedAt:1,completedAt:2,durationSeconds:300,sets:[vertical,total],notes:{},samplePhotoId:''};
      const body={id:'body-ux',kind:0,startedAt:1,completedAt:2,durationSeconds:300,sets:[
        {id:'b1',exerciseId:'crunch',name:'卷腹',muscle:'核心',mode:'body',w:0,r:20},
        {id:'b2',exerciseId:'crunch',name:'卷腹',muscle:'核心',mode:'body',w:0,r:15},
        {id:'b3',exerciseId:'hanging_knee_raise',name:'悬垂举膝',muscle:'核心',mode:'body',w:0,r:12}
      ],notes:{},samplePhotoId:''};
      const mixedM=shareCardMetrics(mixed),mixedS=sessionMetrics(mixed),mixedList=shareCardExerciseList(mixed);
      window.__uxTexts=[];await buildShareCardDataUrl(mixed,'2026-12-20','');const mixedTexts=window.__uxTexts.slice();
      const bodyM=shareCardMetrics(body),bodyList=shareCardExerciseList(body);
      window.__uxTexts=[];await buildShareCardDataUrl(body,'2026-12-20','');const bodyTexts=window.__uxTexts.slice();
      return JSON.stringify({mixedM,mixedS,mixedList,mixedTexts,bodyM,bodyList,bodyTexts});
    })()`));
    assert.equal(texts.mixedM.totalVolume, 450);
    assert.equal(texts.mixedM.totalVolume, texts.mixedS.totalVolume);
    assert.equal(texts.mixedList[0].scopeLabel, '单侧/总重');
    assert.ok(texts.mixedTexts.join('|').includes('平均 10 次 · 2 组'), 'mixed scope cell falls back to average reps × sets');
    assert.equal(texts.bodyM.bodyweightOnly, true);
    assert.equal(texts.bodyM.totalReps, 47);
    const bodyJoined = texts.bodyTexts.join('|');
    assert.ok(texts.bodyTexts.includes('次') && !bodyJoined.includes('kg'), 'bodyweight poster uses reps unit without kg');
    assert.ok(bodyJoined.includes('完成 47 次'), 'bodyweight poster shows completed reps');
    assert.ok(bodyJoined.includes('自重 × 17.5'), 'bodyweight cell shows self-weight load × average reps');
    assert.ok(!bodyJoined.includes('完成组数') && !bodyJoined.includes('平均重量 0 kg'));
    console.log(`ok - ${vp.name} share card uses unified perSide load/label and bodyweight presentation`);
  }

  async function trendScenario(vp) {
    await resetPage();
    await evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let sp=db.blank;sp.days={};const old=day(-400),recent=day(-1);
      const mk=(id,w,scope,side,r,at)=>({id,exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w,plateScope:scope,side,r,loggedAt:at});
      sp.days[old]={sessions:[{id:'old-total',kind:0,startedAt:1,completedAt:2,durationSeconds:60,sets:[mk('o1',40,'total','total',8,1)],notes:{},samplePhotoId:''}],photos:[]};
      sp.days[recent]={sessions:[{id:'recent-side',kind:0,startedAt:1,completedAt:2,durationSeconds:60,sets:[mk('r1',15,'perSide','both',10,1),mk('r2',15,'perSide','both',10,2)],notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();handle('recordTab','trend');
    })()`);
    await waitExpr(`!!document.querySelector('#trendExerciseSelector') && !!document.querySelector('[data-a="pickTrendMove"][data-v="plate_iso_shoulder_press"]')`, 'trend page ready');
    await clickAny('[data-a="pickTrendMove"][data-v="plate_iso_shoulder_press"]', 'select plate trend exercise');
    await waitExpr(`route().basis==='单侧挂片' && document.querySelectorAll('.chartbox').length===3`, 'default basis picks in-range recent');
    const basisText = await evalJS(`[...document.querySelectorAll('[data-a="routeBasis"]')].map(x=>x.textContent.trim()).join('|')`);
    assert.ok(basisText.includes('单侧挂片 · 当前 2 组'));
    assert.ok(basisText.includes('挂片总重 · 历史 1 组'));
    await clickAny('[data-a="routeBasis"][data-v="挂片总重"]', 'switch to historical total basis');
    await waitExpr(`document.querySelector('#app').textContent.includes('当前范围暂无记录')`, 'empty range prompt');
    const emptyText = await evalJS(`document.querySelector('#app').textContent.replace(/\\s+/g,' ')`);
    assert.ok(emptyText.includes('可切换其他历史口径'));
    assert.ok(emptyText.includes('单侧挂片（当前范围 2 组）'));
    assert.ok(emptyText.includes('挂片总重（历史 1 组）'));
    await clickAny('[data-a="routeBasis"][data-v="单侧挂片"]', 'switch back to in-range basis');
    await waitExpr(`document.querySelectorAll('.chartbox').length===3`, 'charts return');

    // Fresh empty space trend page: friendly copy, hidden clear button, no empty quotes.
    await resetPage();
    await evalJS(`(()=>{db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;saveLocalOnly();handle('recordTab','trend');})()`);
    await waitExpr(`!!document.querySelector('#trendExerciseList')`, 'empty trend list');
    const empty = JSON.parse(await evalJS(`JSON.stringify({list:document.querySelector('#trendExerciseList').textContent,clearHidden:document.querySelector('#clearTrendSearchBtn').hidden,pageText:document.querySelector('#app').textContent.replace(/\\s+/g,' ')})`));
    assert.ok(empty.list.includes('完成训练后'));
    assert.ok(!empty.list.includes('「」'));
    assert.ok(!empty.list.includes('未找到包含'));
    assert.equal(empty.clearHidden, true);
    assert.ok(empty.pageText.includes('暂无训练记录'));
    console.log(`ok - ${vp.name} trend default basis, empty-range switch buttons with counts, clean empty state`);
  }

  async function checklistAddScenario(vp) {
    await resetPage();
    await seedWorkout();
    const beforePlan = JSON.parse(await evalJS(`JSON.stringify(S().plans[0].map(r=>r[4]))`));
    await clickAny('.trainTopBar [data-a="openTrainChecklist"]', 'open checklist');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#trainChecklistList')`, 'checklist open');
    await clickAny('#dlg [data-a="library"]', 'open library from checklist');
    await waitExpr(`page==='library' && !!document.querySelector('button.librow[data-v="cable_face_pull"]')`, 'library open');
    await clickAny('button.librow[data-v="cable_face_pull"]', 'choose face pull');
    await waitExpr(`document.querySelector('button.librow[data-v="cable_face_pull"]')?.getAttribute('aria-pressed')==='true'`, 'face pull selected');
    await clickAny('#addSelected', 'add selected action');
    await waitExpr(`page==='train' && $('#dlg').open && !!document.querySelector('.swipeRow.justAdded')`, 'returned to checklist with highlighted row');
    const state = JSON.parse(await evalJS(`JSON.stringify((()=>{
      const d=S().draft,newRow=d.ex.find(r=>r[4]==='cable_face_pull');
      const el=newRow?document.querySelector('#trainChecklistList .swipeRow[data-swipe-key="'+newRow[5]+'"]'):null;
      return {exIds:d.ex.map(r=>r[4]),planIds:S().plans[0].map(r=>r[4]),newSlot:newRow?.[5],toast:document.querySelector('#live').textContent.trim(),checklistOpen:$('#dlg').open,rowExists:!!el,rowClass:el?.className||'',rowText:el?.textContent||''};
    })())`));
    assert.ok(state.exIds.includes('cable_face_pull'));
    assert.deepEqual(state.planIds, [...beforePlan, 'cable_face_pull'], 'Phase 1: checklist add defaults to syncing back to plan');
    assert.equal(state.checklistOpen, true);
    assert.ok(state.toast.includes('已同步到推日计划'));
    assert.equal(state.rowExists, true);
    assert.ok(state.rowClass.includes('justAdded'));
    assert.ok(state.rowText.includes('新增'));
    // Undo toast reverts plan while keeping today draft addition
    await clickAny('#dlg [data-a="undoPlanSyncBack"]', 'undo plan sync back');
    await waitExpr(`S().plans[0].length===${beforePlan.length} && S().draft.ex.some(r=>r[4]==='cable_face_pull')`, 'undo keeps draft add and restores plan');
    console.log(`ok - ${vp.name} add from checklist defaults to plan sync-back with undo-to-today and highlights new row`);
  }

  async function planDiffScenario(vp) {
    await resetPage();
    await evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let b=db.blank;b.plans[0]=[['绳索飞鸟','胸',2,12,'cable_chest_fly','plan-fly'],['杠铃卧推','胸',3,8,'barbell_bench_press','plan-bench']];
      db.blank=normalizeSpace(b,false);let done=dateObj(day(-2)).getTime()+6*3600000;
      db.blank.days[day(-2)]={sessions:[{id:'prev-only-bench',kind:0,startedAt:done-1800000,completedAt:done,durationSeconds:1800,sets:[
        {id:'p1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:done-1700000},
        {id:'p2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:done-1690000}
      ],notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();newDraft(0,today(),false);handle('skipWarmup');render();
    })()`);
    await waitExpr(`page==='train' && S().draft.ex.length===2`, 'Phase 1 keeps full plan structure');
    const st = JSON.parse(await evalJS(`JSON.stringify((()=>{
      let d=S().draft,bench=d.ex.find(r=>r[4]==='barbell_bench_press'),rows=ensureSetRows(d,bench).filter(x=>!x.warmup);
      return {ex:d.ex.map(r=>r[4]),benchW:rows[0]?.w,benchR:rows[0]?.r,benchGroups:rows.length,notice:!!document.querySelector('#draftPlanNotice'),restore:!!document.querySelector('[data-a="restoreCommonPlanActions"]')};
    })())`));
    assert.deepEqual(st.ex, ['cable_chest_fly', 'barbell_bench_press']);
    assert.equal(st.benchW, 40);
    assert.equal(st.benchR, 8);
    assert.equal(st.benchGroups, 3);
    assert.equal(st.notice, false, 'Phase 1: #draftPlanNotice must not exist');
    assert.equal(st.restore, false, 'Phase 1: restoreCommonPlanActions must not exist');
    console.log(`ok - ${vp.name} partial history keeps full plan structure, prefills weights/reps, and renders no #draftPlanNotice`);
  }

  async function historyEditUndoScenario(vp) {
    await resetPage();
    await evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let sp=db.blank;sp.days={};sp.preferences={barbell_bench_press:{mode:'raw',unit:'kg',stepKg:2.5,stepLb:5}};
      const tOld=dateObj(day(-2)).getTime()+6*3600000,tTarget=dateObj(day(-1)).getTime()+6*3600000;
      sp.days[day(-2)]={sessions:[{id:'old-pr',kind:0,startedAt:tOld-1800000,completedAt:tOld,durationSeconds:1800,sets:[
        {id:'old1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:50,r:8,loggedAt:tOld-1700000}
      ],notes:{},samplePhotoId:''}],photos:[]};
      sp.days[day(-1)]={sessions:[{id:'edit-sess',kind:0,startedAt:tTarget-1200000,completedAt:tTarget,durationSeconds:1200,sets:[
        {id:'e1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:tTarget-600000,rest:{startedAt:tTarget-600000,plannedSeconds:90,addedSeconds:0,actualSeconds:60,skipped:false,reason:'natural',endedAt:tTarget-540000}},
        {id:'e2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:10,loggedAt:tTarget-300000,rest:{startedAt:tTarget-300000,plannedSeconds:90,addedSeconds:0,actualSeconds:60,skipped:false,reason:'natural',endedAt:tTarget-240000}}
      ],notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();selected=day(-1);recordTab='history';go('history');
    })()`);
    await waitExpr(`!!document.querySelector('.histEditBtn')`, 'history edit button rendered');
    await clickAny('.historySetSwipe .histEditBtn', 'edit first history set');
    // Phase 4 (AC4.2): single-set history editing happens inline inside History (no modal dialog).
    await waitExpr(`!$('#dlg').open && !!document.querySelector('#historyDaySection #histSetForm')`, 'history edit form opened');
    await evalJS(`(()=>{const set=(id,v)=>{const el=document.querySelector(id);el.value=String(v);el.dispatchEvent(new Event('input',{bubbles:true}));};set('#histEditW',55);set('#histEditR',9);const f=document.querySelector('#histEditFeel');f.value='fail';f.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
    await clickAny('#histSetForm button.prime', 'save history edit');
    await waitExpr(`!$('#dlg').open && sessions(day(-1))[0].sets[0].w===55 && sessions(day(-1))[0].sets[0].pr==='weight'`, 'history edit persisted and PR recomputed');
    const edited = JSON.parse(await evalJS(`JSON.stringify((()=>{const s=sessions(day(-1))[0],x=s.sets[0];return {w:x.w,r:x.r,feel:x.feel,pr:x.pr,loggedAt:x.loggedAt,volume:sessionMetrics(s).totalVolume,rowText:document.querySelector('.historySetSwipe .splitrow')?.textContent||'',toast:document.querySelector('#live').textContent.trim()}})())`));
    assert.equal(edited.w, 55);
    assert.equal(edited.r, 9);
    assert.equal(edited.feel, 'fail');
    assert.equal(edited.pr, 'weight');
    assert.equal(edited.volume, 55 * 9 + 40 * 10);
    assert.ok(edited.rowText.includes('55 kg × 9 次') && edited.rowText.includes('力竭'));
    assert.ok(edited.toast.includes('重算统计'));

    const rowSel = `.swipeRow[data-swipe-action="historySet"][data-swipe-key="${await evalJS(`selected+'::edit-sess::e1'`)}"]`;
    await swipeRowDelete(rowSel);
    await waitExpr(`sessions(day(-1))[0].sets.length===1 && !!document.querySelector('.toastAct[data-a="undoHistorySetDelete"]')`, 'single set deleted with undo toast');
    await clickAny('.toastAct[data-a="undoHistorySetDelete"]', 'undo history set deletion');
    await waitExpr(`sessions(day(-1))[0].sets.length===2 && sessions(day(-1))[0].sets[0].id==='e1'`, 'deleted history set restored');
    const restored = JSON.parse(await evalJS(`JSON.stringify({sets:sessions(day(-1))[0].sets.map(s=>s.id),volume:sessionMetrics(sessions(day(-1))[0]).totalVolume,toast:document.querySelector('#live').textContent.trim()})`));
    assert.deepEqual(restored.sets, ['e1', 'e2']);
    assert.equal(restored.volume, 55 * 9 + 40 * 10);
    assert.ok(restored.toast.includes('已撤销删除该组记录'));
    console.log(`ok - ${vp.name} history single-set edit recomputes stats/PR; delete offers working undo`);
  }

  async function conflictScenario(vp) {
    await resetPage();
    await seedWorkout();
    await logCurrent();
    await evalJS(`(()=>{
      let d=S().draft,remote=structuredClone(d);
      remote.startedAt=Number(d.startedAt)-5000;remote.date=day(-1);remote.updatedAt=Number(d.updatedAt)-1000;
      remote.currentSlot='remote-bench';remote.ex=[['杠铃卧推','胸',2,8,'barbell_bench_press','remote-bench']];
      remote.entries={'remote-bench':[{id:'remote-set',slotId:'remote-bench',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',loggedAt:Date.now()-4000,groupNumber:1,warmup:false,w:40,r:8,rest:null}]};
      remote.setRows={'remote-bench':[{id:'remote-row',warmup:false,w:40,lb:null,pinLevel:null,r:8,feel:'',done:true,loggedSetId:'remote-set',touched:true}]};
      remote.inputs={'remote-bench':{w:40,r:8}};remote.activeRowIdx={'remote-bench':0};remote.archived=[];remote.exNotes={};
      delete remote.removedSlots;delete remote.archivedSlots;delete remote.removedSetRowIds;delete remote.removedEntryIds;
      window.__remoteStart=remote.startedAt;window.__localEntry=Object.values(d.entries).flat()[0].id;
      S().draftConflicts=normalizeDraftConflicts([remote]);S().dismissedDraftConflictIds=[];save();render();return true;
    })()`);
    await waitExpr(`!!document.querySelector('#draftConflictCard') && $('#draftConflictCard').textContent.includes('已安全保留')`, 'draft conflict card visible');
    await clickAny('#draftConflictCard [data-a="restoreDraftConflict"]', 'restore conflicting draft');
    await waitExpr(`S().draft.currentSlot==='remote-bench' && Object.values(S().draft.entries).flat().some(s=>s.id==='remote-set')`, 'conflict draft restored');
    const swapped = JSON.parse(await evalJS(`JSON.stringify({conflicts:(S().draftConflicts||[]).map(c=>({start:c.startedAt,entries:Object.values(c.entries).flat().map(s=>s.id)})),dismissed:S().dismissedDraftConflictIds||[],title:document.querySelector('.trainExTitle')?.textContent.trim()})`));
    assert.equal(swapped.conflicts.length, 1);
    assert.ok(swapped.conflicts[0].entries.includes(await evalJS(`window.__localEntry`)), 'previous local draft preserved in conflict list');
    assert.equal(swapped.dismissed.length, 0, 'restore must not permanently dismiss a conflict draft');
    assert.equal(swapped.title, '卧推 · 杠铃');
    await clickAny('#draftConflictCard [data-a="restoreDraftConflict"]', 'restore previous draft back');
    await waitExpr(`Object.values(S().draft.entries).flat().some(s=>s.id===window.__localEntry)`, 'previous draft restored');
    const switchedBack = JSON.parse(await evalJS(`JSON.stringify({conflicts:(S().draftConflicts||[]).map(c=>({start:c.startedAt,entries:Object.values(c.entries).flat().map(s=>s.id)})),dismissed:S().dismissedDraftConflictIds||[]})`));
    assert.ok(switchedBack.conflicts.some(c => c.entries.includes('remote-set')), 'remote conflict draft remains preserved after switching back');
    assert.equal(switchedBack.dismissed.length, 0, 'switching back must not add dismissed tombstones');
    console.log(`ok - ${vp.name} cross-device draft conflict preserved and recoverable from UI`);
  }

  async function finishGuardScenario(vp) {
    await resetPage();
    await seedWorkout({ flyGroups: 2, benchGroups: 1 });
    await evalJS(`(()=>{let d=S().draft;let b=d.ex.find(r=>r[4]==='barbell_bench_press');if(b)executeUnifiedSwipeRemove('trainMove',b[5]);render();return true})()`);
    await logCurrent(); await skipRest();
    await logCurrent();
    await waitExpr(`$('#dlg').open && S().draft.allDonePrompted===true`, 'initial finish confirm');
    await clickAny('#dlg [data-a="close"]', 'continue training');
    await waitExpr(`!$('#dlg').open`, 'finish dialog closed');
    await clickAny('#clock[data-a="openRestTimerSheet"]', 'open timer sheet to collapse');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="collapseRest"]')`, 'collapse button');
    await clickAny('#dlg [data-a="collapseRest"]', 'collapse rest');
    await clickAny('#openSetListBtn', 'open set list to add set');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="addSetRowInSheet"]')`, 'add set in sheet');
    await clickAny('#dlg [data-a="addSetRowInSheet"]', 'add set from sheet');
    await clickAny('#dlg [data-a="close"]', 'close set list');
    await waitExpr(`formalRowCount(S().draft.setRows[S().draft.ex[0][5]])===3`, 'third set added');
    assert.equal(await evalJS(`S().draft.allDonePrompted`), false, 'adding set clears prompt flag');
    await skipRest();
    await sleep(100);
    await waitExpr(`!!document.querySelector('.trainPrimaryBtn[data-a="log"]')`, 'log button available after add');
    await logCurrent();
    await waitExpr(`$('#dlg').open && S().draft.allDonePrompted===true && allFormalSetsDone(S().draft)`, 'finish confirm reopens after new final set');
    await clickAny('#dlg [data-a="close"]', 'continue again');
    await waitExpr(`!$('#dlg').open`, 'dialog closed again');

    // P1-7: unique formal set cannot be converted to warmup through real settings sheet.
    await resetPage();
    await seedWorkout({ flyGroups: 1, benchGroups: 1 });
    const slot = await evalJS(`(()=>{let d=S().draft;executeUnifiedSwipeRemove('trainMove',d.ex[1][5]);$('#live').innerHTML='';render();return d.ex[0][5]})()`);
    await clickAny('.trainTopBar [data-a="openTrainChecklist"]', 'open checklist for exercise settings');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#trainChecklistList [data-a="toggleMoveTarget"]')`, 'checklist target button');
    await clickAny('#trainChecklistList [data-a="toggleMoveTarget"]', 'expand row for more');
    await clickAny('#trainChecklistList [data-a="openExerciseSettings"]', 'open exercise settings from checklist more');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="sheetWarmup"][data-v="1"]')`, 'warmup toggle visible');
    await clickAny('#dlg [data-a="sheetWarmup"][data-v="1"]', 'attempt warmup on sole formal set');
    await sleep(120);
    const guarded = JSON.parse(await evalJS(`JSON.stringify({formal:formalRowCount(S().draft.setRows[${JSON.stringify(slot)}]),toast:document.querySelector('#live').textContent.trim(),open:$('#dlg').open})`));
    assert.equal(guarded.formal, 1, 'sole formal set remains formal');
    assert.ok(guarded.toast.includes('至少保留 1 组正式组'));
    await clickAny('#dlg [data-a="close"]', 'close settings sheet');
    await waitExpr(`!$('#dlg').open`, 'settings closed');
    await clickAny('#openSetListBtn', 'open set list');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#trainSetList')`, 'set list open');
    const hint = await evalJS(`document.querySelector('#dlg').textContent`);
    assert.ok(hint.includes('当前仅剩 1 组正式组') && hint.includes('保底不可移除'));
    console.log(`ok - ${vp.name} finish confirm reopens after added final set; sole formal set protected with dynamic hint`);
  }

  async function shortenBackfillScenario(vp) {
    await resetPage();
    await seedWorkout({ flyGroups: 1, benchGroups: 1 });
    await evalJS(`(()=>{let d=S().draft;executeUnifiedSwipeRemove('trainMove',d.ex[1][5]);S().preferences.cable_chest_fly={...S().preferences.cable_chest_fly,mode:'raw',seconds:5,warmupSeconds:5};saveLocalOnly();render();return true})()`);
    await logCurrent();
    await waitExpr(`$('#dlg').open`, 'finish confirm opened for sole set');
    await clickAny('#dlg [data-a="close"]', 'close finish confirm to adjust rest');
    await waitExpr(`!$('#dlg').open && !!document.querySelector('#clock[data-a="openRestTimerSheet"]')`, 'rest clock visible');
    await clickAny('#clock[data-a="openRestTimerSheet"]', 'open rest timer sheet');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="shorten"]')`, 'rest shorten button visible in sheet');
    await clickAny('#dlg [data-a="shorten"]', 'shorten 5s rest across zero');
    await sleep(120);
    const restInfo = JSON.parse(await evalJS(`JSON.stringify((()=>{let d=S().draft,row=d.ex[0],r=d.entries[row[5]][0].rest;return {reason:r.reason,started:r.startedAt,ended:r.endedAt,actual:r.actualSeconds,added:r.addedSeconds,planned:r.plannedSeconds,deadline:d.deadline}})())`));
    assert.equal(restInfo.deadline, 0);
    assert.notEqual(restInfo.reason, 'natural');
    assert.ok(restInfo.reason === 'shorten' || restInfo.reason === 'skip');
    assert.ok(restInfo.ended >= restInfo.started);
    assert.ok(restInfo.actual >= 0);
    assert.ok(restInfo.added >= -restInfo.planned);
    assert.ok(restInfo.added > -15);

    await resetPage();
    await evalJS(`(()=>{db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;db.blank.days={};db.blank.todayPlans={};saveLocalOnly();S().pos=1;page='home';window.__posBefore=S().pos;openMarkRestSheet(day(-2));return true})()`);
    await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="restDayConfirm"]')`, 'rest day confirm modal');
    await clickAny('#dlg [data-a="restDayConfirm"]', 'confirm past rest day');
    await waitExpr(`!!sessions(day(-2))[0] && page!=='summary'`, 'past rest day saved outside summary');
    const backfill = JSON.parse(await evalJS(`JSON.stringify({page,pos:S().pos,toast:document.querySelector('#live').textContent.trim(),summary:summaryInfo})`));
    assert.notEqual(backfill.page, 'summary');
    assert.equal(backfill.pos, 1);
    assert.ok(/已将\s*\d+\s*月\s*\d+\s*日标为休息，不影响今日轮换/.test(backfill.toast), backfill.toast);
    console.log(`ok - ${vp.name} rest shorten clamps cleanly; past rest day stays off today-summary and rotation`);
  }

  async function archiveRemoveScenario(vp) {
    await resetPage();
    const seeded = await seedWorkout();
    const [slotFly, slotBench] = seeded.slots;
    await logCurrent();
    const stale = await evalJS(`JSON.stringify(structuredClone(S().draft))`);
    await clickAny('.trainTopBar [data-a="openTrainChecklist"]', 'open checklist for archive');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#trainChecklistList')`, 'checklist ready');
    await swipeRowDelete(`.swipeRow[data-swipe-action="trainMove"][data-swipe-key="${slotFly}"]`);
    await waitExpr(`$('#dlg').open && $('#dlg').textContent.includes('已归档记录') && !S().draft.ex.some(r=>r[5]===${JSON.stringify(slotFly)})`, 'logged action archived in checklist');
    const state = JSON.parse(await evalJS(`JSON.stringify((()=>{
      const d=S().draft,merged=mergeDraftState(structuredClone(d),${stale},false);
      return {ex:d.ex.map(r=>r[5]),archived:d.archived.map(r=>r[5]),entries:d.entries[${JSON.stringify(slotFly)}]?.length||0,tomb:d.archivedSlots||[],mergedEx:merged.ex.map(r=>r[5]),mergedArchived:merged.archived.map(r=>r[5]),mergedEntries:merged.entries[${JSON.stringify(slotFly)}]?.length||0};
    })())`));
    assert.deepEqual(state.ex, [slotBench]);
    assert.deepEqual(state.archived, [slotFly]);
    assert.equal(state.entries, 1);
    assert.ok(state.tomb.includes(slotFly));
    assert.ok(!state.mergedEx.includes(slotFly), 'stale remote merge must not resurrect archived action into active list');
    assert.deepEqual(state.mergedArchived, [slotFly]);
    assert.equal(state.mergedEntries, 1);
    console.log(`ok - ${vp.name} action archiving via checklist swipe keeps archived only and resists stale merge`);
  }

  try {
    await cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', platform: 'Linux armv8l' });
    await setVp(360, 764);
    await resetPage();
    const VIEWPORTS = [{ name: '360x475', w: 360, h: 475 }, { name: '360x764', w: 360, h: 764 }, { name: '390x844', w: 390, h: 844 }];
    for (const vp of VIEWPORTS) {
      await setVp(vp.w, vp.h);
      await layoutScenario(vp);
      await crossRestScenario(vp);
      await homePrefillScenario(vp);
      await shareContentScenario(vp);
      await trendScenario(vp);
      await checklistAddScenario(vp);
      await planDiffScenario(vp);
      await historyEditUndoScenario(vp);
      await conflictScenario(vp);
      await finishGuardScenario(vp);
      await shortenBackfillScenario(vp);
      await archiveRemoveScenario(vp);
    }
    await quickNumScenario300();
    assert.deepEqual(pageErrors, [], 'browser reported runtime errors: ' + pageErrors.join(' | '));
    console.log('\nAll ux-round1 real-browser checks passed for 360x475, 360x764, 390x844 and 360x300.');
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

await main();

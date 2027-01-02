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
const evidenceDir = path.join(repoRoot, 'qa', 'reps-stepper', 'evidence');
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

function startStaticServer() {
  const types = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif'
  };
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) { res.writeHead(404); res.end('{}'); return; }
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'preview/index.html';
      const filePath = path.resolve(repoRoot, rel);
      if (!filePath.startsWith(path.resolve(repoRoot)) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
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

async function launchBrowser() {
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-reps-stepper-qa-'));
  const proc = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-sync',
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank'
  ], { stdio: 'ignore' });
  await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`); return r.ok ? r.json() : null; }, 'browser debug endpoint', 20000);
  const target = await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`); return (await r.json()).find(p => p.type === 'page'); }, 'browser page target', 10000);
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('Network.enable');
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l'
  });
  const pageErrors = [];
  cdp.on('Runtime.exceptionThrown', p => pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'page error'));

  const evalJS = async expression => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval failed') + '\n' + expression.slice(0, 260));
    return res.result.value;
  };
  const setVp = async (w, h) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: true, screenWidth: w, screenHeight: h });
    await sleep(120);
  };
  const waitExpr = (expr, label, timeoutMs = 10000) => waitFor(async () => evalJS(`Boolean(${expr})`), label, timeoutMs);
  const clickEl = async (selector, label) => {
    const pt = await evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      if(!el)return null;
      const b=el.getBoundingClientRect();
      return {x:b.left+b.width/2,y:b.top+b.height/2,disabled:!!el.disabled};
    })()`);
    assert.ok(pt, `element missing: ${label || selector}`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await sleep(90);
  };
  const screenshot = async name => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
    await evalJS(`(()=>{const l=document.querySelector('#live');if(l)l.innerHTML='';window.scrollTo(0,0);return true})()`);
    await sleep(80);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const buf = Buffer.from(shot.data, 'base64');
    assert.ok(buf.length > 1000, `screenshot ${name} must be non-empty`);
    const out = path.join(evidenceDir, name);
    fs.writeFileSync(out, buf);
    console.log(`ok - screenshot ${name} (${buf.length} bytes) -> ${out}`);
    return out;
  };
  return {
    cdp, evalJS, setVp, waitExpr, clickEl, screenshot, pageErrors,
    async close() {
      cdp.close();
      killTree(proc);
      await sleep(220);
      await fs.promises.rm(profileDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

const INSPECT_EXPR = `(()=>{
  const q=s=>document.querySelector(s);
  const box=el=>{if(!el)return null;const r=el.getBoundingClientRect();return {l:+r.left.toFixed(1),t:+r.top.toFixed(1),r:+r.right.toFixed(1),b:+r.bottom.toFixed(1),w:+r.width.toFixed(1),h:+r.height.toFixed(1)}};
  const hit=el=>{
    if(!el)return false;
    const r=el.getBoundingClientRect();
    if(r.width<1||r.height<1||r.left<-0.5||r.right>innerWidth+0.5||r.top<-0.5||r.bottom>innerHeight+0.5)return false;
    const at=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
    return !!at&&(at===el||el.contains(at));
  };
  const overlap=(a,b)=>!!(a&&b&&a.r>b.l+0.5&&a.l<b.r-0.5&&a.b>b.t+0.5&&a.t<b.b-0.5);
  const wMinus=q('.heroReadoutBlock .stepCircle[data-v="w-"],.heroReadoutBlock .stepCircle[data-a="pinDown"]');
  const wPlus=q('.heroReadoutBlock .stepCircle[data-v="w+"],.heroReadoutBlock .stepCircle[data-a="pinUp"]');
  const wVal=q('#heroWeightTrigger,#heroWeightReadout');
  const rMinus=q('.heroRepsStep[data-v="r-"]');
  const rPlus=q('.heroRepsStep[data-v="r+"]');
  const rTrig=q('#heroRepsTrigger');
  const rNum=q('#heroRepsTrigger .heroRepsNum');
  const rUnit=q('#heroRepsTrigger .heroRepsUnit');
  const rail=q('.setRailSummaryBtn,.setRail');
  const cta=q('.trainCtaBar');
  const ctaBtn=q('.trainPrimaryBtn[data-a="log"],.trainPrimaryBtn,.trainRestPreviewBtn');
  const fab=q('#feedbackFab');
  const fabStyle=fab?getComputedStyle(fab):null;
  const fabVis=!!(fab&&fabStyle&&fabStyle.display!=='none'&&fabStyle.visibility!=='hidden'&&parseFloat(fabStyle.opacity)>0.05);
  const fabBox=fabVis?box(fab):null;
  const fabOverlaps=fabVis?[...document.querySelectorAll('#app button,#app a,.setRail,.fei-perch-copy')].filter(el=>{
    const cs=getComputedStyle(el);if(cs.display==='none'||cs.visibility==='hidden'||parseFloat(cs.opacity)===0)return false;
    return overlap(fabBox,box(el));
  }).map(el=>el.id||el.getAttribute('aria-label')||el.className):[];

  const lum=rgb=>rgb.slice(0,3).map(v=>v/255).map(v=>v<.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((s,n,i)=>s+n*[.2126,.7152,.0722][i],0);
  const rgba=c=>(c.match(/[0-9.]+/g)||[0,0,0,1]).map(Number);
  const blend=(fg,bg,a=fg[3]??1)=>bg.map((v,i)=>v*(1-a)+fg[i]*a);
  const contrastOf=el=>{
    if(!el)return null;
    let bg=[11,13,15],op=1;
    for(let p=el;p;p=p.parentElement)op*=+getComputedStyle(p).opacity;
    const chain=[];for(let p=el;p;p=p.parentElement)chain.unshift(p);
    for(const p of chain)bg=blend(rgba(getComputedStyle(p).backgroundColor),bg);
    const fg=rgba(getComputedStyle(el).color),a=lum(blend(fg,bg,op*(fg[3]??1))),b=lum(bg);
    return +((Math.max(a,b)+.05)/(Math.min(a,b)+.05)).toFixed(2);
  };

  return {
    vw:innerWidth,vh:innerHeight,
    scrollWidth:Math.max(document.documentElement.scrollWidth,document.body.scrollWidth),
    scrollHeight:Math.max(document.documentElement.scrollHeight,document.body.scrollHeight),
    wMinus:box(wMinus),wPlus:box(wPlus),wVal:box(wVal),
    rMinus:box(rMinus),rPlus:box(rPlus),rTrig:box(rTrig),rNum:box(rNum),rUnit:box(rUnit),
    rMinusDisabled:!!rMinus?.disabled,rPlusDisabled:!!rPlus?.disabled,
    rMinusAria:rMinus?.getAttribute('aria-label')||'',rPlusAria:rPlus?.getAttribute('aria-label')||'',
    rNumFont:rNum?parseFloat(getComputedStyle(rNum).fontSize):0,
    wNumFont:q('.heroWeightNum')?parseFloat(getComputedStyle(q('.heroWeightNum')).fontSize):0,
    rNumTabular:rNum?getComputedStyle(rNum).fontVariantNumeric:'',
    repsText:(rNum?.textContent||'').trim(),
    hit:{
      wMinus:hit(wMinus),wPlus:hit(wPlus),wVal:hit(wVal),
      rMinus:hit(rMinus),rPlus:hit(rPlus),rTrig:hit(rTrig),
      rail:hit(rail),cta:hit(ctaBtn)
    },
    overlaps:{
      rMinusTrig:overlap(box(rMinus),box(rTrig)),
      rPlusTrig:overlap(box(rPlus),box(rTrig)),
      rNumUnit:overlap(box(rNum),box(rUnit)),
      railCta:!!(rail&&cta&&box(rail).b>box(cta).t+0.5)
    },
    gaps:{
      minusToPill:rMinus&&rTrig?+(box(rTrig).l-box(rMinus).r).toFixed(1):null,
      pillToPlus:rPlus&&rTrig?+(box(rPlus).l-box(rTrig).r).toFixed(1):null,
      railToCta:rail&&cta?+(box(cta).t-box(rail).b).toFixed(1):null,
      alignLeftDiff:wMinus&&rMinus?+Math.abs(box(wMinus).l-box(rMinus).l).toFixed(1):null,
      alignRightDiff:wPlus&&rPlus?+Math.abs(box(wPlus).r-box(rPlus).r).toFixed(1):null
    },
    contrast:{
      rMinus:contrastOf(rMinus),rPlus:contrastOf(rPlus),rNum:contrastOf(rNum),rUnit:contrastOf(rUnit)
    },
    fabVis,fabBox,fabOverlaps
  };
})()`;

function assertLayout(m, label, { allowScroll = false, checkDisabledContrast = false } = {}) {
  assert.ok(m.scrollWidth <= m.vw + 1, `${label}: horizontal overflow ${m.scrollWidth} > ${m.vw}`);
  if (!allowScroll) {
    assert.ok(m.scrollHeight <= m.vh + 1, `${label}: vertical overflow ${m.scrollHeight} > ${m.vh}`);
    assert.equal(m.overlaps.railCta, false, `${label}: setRail overlaps trainCtaBar (gap=${m.gaps.railToCta})`);
  }
  for (const k of ['rMinus', 'rPlus', 'rTrig']) {
    assert.ok(m[k], `${label}: missing ${k}`);
    assert.ok(m[k].w >= 44 && m[k].h >= 44, `${label}: ${k} must be >= 44x44 (got ${m[k].w}x${m[k].h})`);
    if (!allowScroll) assert.equal(m.hit[k], true, `${label}: ${k} must be hit=true`);
  }
  assert.equal(m.rMinusAria, '减少 1 次', `${label}: minus aria-label`);
  assert.equal(m.rPlusAria, '增加 1 次', `${label}: plus aria-label`);
  assert.ok(m.rNumTabular.includes('tabular-nums'), `${label}: reps tabular-nums`);
  assert.ok(m.wNumFont > m.rNumFont || allowScroll, `${label}: weight (${m.wNumFont}) remains primary over reps (${m.rNumFont})`);
  assert.equal(m.overlaps.rMinusTrig, false, `${label}: rMinus overlaps rTrig`);
  assert.equal(m.overlaps.rPlusTrig, false, `${label}: rPlus overlaps rTrig`);
  assert.equal(m.overlaps.rNumUnit, false, `${label}: rNum overlaps rUnit`);
  assert.ok(m.gaps.alignLeftDiff <= 1.5 && m.gaps.alignRightDiff <= 1.5, `${label}: reps +/- aligned with weight +/- (leftDiff=${m.gaps.alignLeftDiff}, rightDiff=${m.gaps.alignRightDiff})`);
  assert.equal(m.fabVis, true, `${label}: #feedbackFab must be visible`);
  assert.equal(m.fabOverlaps.length, 0, `${label}: #feedbackFab overlaps ${JSON.stringify(m.fabOverlaps)}`);
  if (!m.rMinusDisabled || checkDisabledContrast) assert.ok(m.contrast.rMinus >= 4.5, `${label}: rMinus contrast ${m.contrast.rMinus} < 4.5`);
  if (!m.rPlusDisabled || checkDisabledContrast) assert.ok(m.contrast.rPlus >= 4.5, `${label}: rPlus contrast ${m.contrast.rPlus} < 4.5`);
  assert.ok(m.contrast.rNum >= 4.5, `${label}: rNum contrast ${m.contrast.rNum} < 4.5`);
  assert.ok(m.contrast.rUnit >= 4.5, `${label}: rUnit contrast ${m.contrast.rUnit} < 4.5`);
}

const { server, port } = await startStaticServer();
const baseUrl = `http://127.0.0.1:${port}/preview/index.html?preview=private`;
const browser = await launchBrowser();
const summary = {};

try {
  const bootAndSeed = async (opts = {}) => {
    await browser.cdp.send('Page.navigate', { url: 'about:blank' });
    await sleep(40);
    await browser.cdp.send('Page.navigate', { url: baseUrl });
    await browser.waitExpr(`document.readyState==='complete' && typeof newDraft==='function' && typeof handle==='function'`, 'app boot');
    await browser.evalJS(`(()=>{
      localStorage.clear();
      db.mode='blank';db.guided=true;db.realStarted=true;
      db.blank=normalizeSpace(null,false);db.demo=null;
      let b=db.blank;
      b.plans[0]=[
        ['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench'],
        ['自重双杠臂屈伸','胸',3,10,'dip','slot-dip'],
        ['插销坐姿推胸','胸',3,10,'selector_chest_press','slot-pin']
      ];
      b.preferences={
        dip:{mode:'body',modeExplicit:true,unit:'kg',seconds:90,warmupSeconds:45,stepKg:2.5,stepLb:5},
        selector_chest_press:{mode:'pin',modeExplicit:true,unit:'kg',level:7,seconds:90,warmupSeconds:45,stepKg:2.5,stepLb:5}
      };
      b.settings={...(b.settings||{}),feiCompanion:true};
      ${opts.withHistory ? `
        const y=day(-1),t=dateObj(y).getTime()+18*3600000;
        b.days[y]={photos:[],sessions:[{
          id:'hist-reps-1',kind:0,startedAt:t-1800000,completedAt:t,durationSeconds:1800,
          sets:[
            {id:'h1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:t-1600000},
            {id:'h2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:t-1400000},
            {id:'h3',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,feel:'just',loggedAt:t-1200000}
          ],notes:{}
        }]};
      ` : ''}
      db.blank=normalizeSpace(b,false);
      saveLocalOnly();
      newDraft(0,today(),false);
      ${opts.skipWarmup ? "handle('skipWarmup');" : ''}
      render();
      return true;
    })()`);
    await sleep(220);
  };

  // =========================================================================
  // Flow 1: 360x475 active formal set + interactions + min=1 + direct input + reload persistence
  // =========================================================================
  await browser.setVp(360, 475);
  await bootAndSeed({ withHistory: true, skipWarmup: true });
  const m360 = await browser.evalJS(INSPECT_EXPR);
  assertLayout(m360, '360x475 formal bench');
  summary.train360x475 = { rMinus: m360.rMinus, rTrig: m360.rTrig, rPlus: m360.rPlus, gaps: m360.gaps, contrast: m360.contrast };
  await browser.screenshot('reps-train-360x475.png');

  // Click r+ -> 8 -> 9, triggers Fei is-nod, updates set rail chip
  await browser.clickEl('.heroRepsStep[data-v="r+"]', 'reps +1');
  const afterPlus = await browser.evalJS(`(()=>{
    const actor=document.querySelector('.fei-perch-actor');
    const curChip=document.querySelector('.setRail .setChip.isCurrent .setChipVal')?.textContent?.trim();
    return {
      reps:document.querySelector('#heroRepsTrigger .heroRepsNum')?.textContent?.trim(),
      chip:curChip,
      nod:!!actor?.classList.contains('is-nod'),
      allFormalReps:S().draft.setRows['slot-bench'].filter(x=>!x.warmup).map(x=>x.r)
    };
  })()`);
  assert.equal(afterPlus.reps, '9', 'r+ incremented to 9');
  assert.equal(afterPlus.chip, '60kg×9', 'set rail chip updated in-place');
  assert.equal(afterPlus.nod, true, 'r+ triggered Fei nod');
  assert.deepEqual(afterPlus.allFormalReps, [9, 9, 9], 'subsequent sets auto-synced');
  await waitFor(async () => browser.evalJS(`!document.querySelector('.fei-perch-actor')?.classList.contains('is-nod')`), 'Fei nod auto-clear', 1200);

  // Alternate weight and reps stepping
  await browser.clickEl('.heroReadoutBlock .stepCircle[data-v="w+"]', 'weight +');
  await browser.clickEl('.heroRepsStep[data-v="r-"]', 'reps -1');
  const afterAlt = await browser.evalJS(`({
    w:document.querySelector('#heroWeightTrigger .heroWeightNum')?.textContent?.trim(),
    r:document.querySelector('#heroRepsTrigger .heroRepsNum')?.textContent?.trim(),
    chip:document.querySelector('.setRail .setChip.isCurrent .setChipVal')?.textContent?.trim()
  })`);
  assert.deepEqual(afterAlt, { w: '62.5', r: '8', chip: '62.5kg×8' }, 'alternating weight and reps stepping works');

  // Step down to min=1 -> minus disabled
  await browser.evalJS(`(()=>{let d=S().draft,rows=ensureSetRows(d,d.ex[0]),i=activeRowIndex(d,d.ex[0]);rows[i].r=2;save(true);refreshTrainingNumbers(d,d.ex[0],rows,rows[i],preferences(d.ex[0][4]),activeLoadMode(d.ex[0][4]),'r');return true})()`);
  await browser.clickEl('.heroRepsStep[data-v="r-"]', 'reps 2 -> 1');
  const atMin = await browser.evalJS(`({r:document.querySelector('#heroRepsTrigger .heroRepsNum')?.textContent?.trim(),minusDisabled:document.querySelector('.heroRepsStep[data-v="r-"]').disabled})`);
  assert.deepEqual(atMin, { r: '1', minusDisabled: true }, 'min=1 disables minus button in-place');
  await browser.clickEl('.heroRepsStep[data-v="r-"]', 'disabled minus click');
  assert.equal(await browser.evalJS(`document.querySelector('#heroRepsTrigger .heroRepsNum')?.textContent?.trim()`), '1', 'clicking disabled minus stays at 1');
  await browser.clickEl('.heroRepsStep[data-v="r+"]', 'reps 1 -> 2');
  const offMin = await browser.evalJS(`({r:document.querySelector('#heroRepsTrigger .heroRepsNum')?.textContent?.trim(),minusDisabled:document.querySelector('.heroRepsStep[data-v="r-"]').disabled})`);
  assert.deepEqual(offMin, { r: '2', minusDisabled: false }, 'r+ from 1 re-enables minus button');

  // Direct input via #heroRepsTrigger quickNum sheet
  await browser.clickEl('#heroRepsTrigger', 'open direct reps input');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#quickNumInput')`, 'quickNum dialog open');
  await browser.evalJS(`(()=>{const inp=$('#quickNumInput');inp.value='0';$('#quickNumConfirm').click();return true})()`);
  await sleep(60);
  assert.equal(await browser.evalJS(`$('#dlg').open`), true, 'invalid 0 rejected and keeps dialog open');
  await browser.evalJS(`(()=>{const inp=$('#quickNumInput');inp.value='15';$('#quickNumConfirm').click();return true})()`);
  await browser.waitExpr(`!$('#dlg').open`, 'quickNum closed after valid 15');
  assert.equal(await browser.evalJS(`document.querySelector('#heroRepsTrigger .heroRepsNum')?.textContent?.trim()`), '15', 'direct input updated reps to 15');

  // Reload persistence check
  await browser.cdp.send('Page.reload');
  await browser.waitExpr(`document.readyState==='complete' && page==='train' && !!document.querySelector('#heroRepsTrigger')`, 'reloaded train page');
  await sleep(160);
  assert.equal(await browser.evalJS(`document.querySelector('#heroRepsTrigger .heroRepsNum')?.textContent?.trim()`), '15', 'reps 15 persisted across page reload');
  console.log('ok - Flow 1: 360x475 stepping, nod, min=1, direct input, reload persistence');

  // =========================================================================
  // Flow 2: 360x475 warmup + hints (skipWarmup + prev chip) + completed set review + collapsed rest
  // =========================================================================
  await browser.setVp(360, 475);
  await bootAndSeed({ withHistory: true, skipWarmup: false });
  await sleep(180);
  const mHints = await browser.evalJS(INSPECT_EXPR);
  assertLayout(mHints, '360x475 warmup + aux hints');
  summary.hints360x475 = { scrollHeight: mHints.scrollHeight, rMinus: mHints.rMinus, rTrig: mHints.rTrig, rPlus: mHints.rPlus, gaps: mHints.gaps };
  await browser.screenshot('reps-train-hints-360x475.png');

  // Warmup reps +1
  await browser.clickEl('.heroRepsStep[data-v="r+"]', 'warmup reps +1');
  assert.equal(await browser.evalJS(`ensureSetRows(S().draft,S().draft.ex[0])[0].r`), 9, 'warmup reps incremented');

  // Completed set review (doneFeelRow visible) + collapsed floatRest at 360x475
  await browser.evalJS(`handle('skipWarmup');lock=0;handle('log');handle('collapseRest');render();true`);
  await sleep(180);
  const mFloat = await browser.evalJS(INSPECT_EXPR);
  assertLayout(mFloat, '360x475 collapsed floatRest');

  await browser.evalJS(`(()=>{handle('skip');let d=S().draft,rows=ensureSetRows(d,d.ex[0]);let doneIdx=rows.findIndex(x=>!x.warmup&&x.done);handle('selectRow',String(doneIdx));render();return true})()`);
  await sleep(180);
  const mDone = await browser.evalJS(INSPECT_EXPR);
  assertLayout(mDone, '360x475 completed set review');
  await browser.clickEl('.heroRepsStep[data-v="r+"]', 'completed set review r+');
  await browser.clickEl('.trainPrimaryBtn[data-a="log"]', 'update completed set');
  assert.equal(await browser.evalJS(`S().draft.entries['slot-bench'][0].r`), 9, 'completed set updated via stepper');
  console.log('ok - Flow 2: 360x475 warmup+hints, collapsed floatRest, completed set review');

  // =========================================================================
  // Flow 3: 360x475 bodyweight exercise
  // =========================================================================
  await browser.setVp(360, 475);
  await bootAndSeed({ withHistory: false, skipWarmup: false });
  await browser.evalJS(`handle('jump','slot-dip');handle('skipWarmup');render();true`);
  await sleep(180);
  const mBody = await browser.evalJS(INSPECT_EXPR);
  assertLayout(mBody, '360x475 bodyweight');
  summary.bodyweight360x475 = { rMinus: mBody.rMinus, rTrig: mBody.rTrig, rPlus: mBody.rPlus, gaps: mBody.gaps };
  await browser.screenshot('reps-bodyweight-360x475.png');
  await browser.clickEl('.heroRepsStep[data-v="r+"]', 'bodyweight r+');
  assert.equal(await browser.evalJS(`document.querySelector('#heroRepsTrigger .heroRepsNum')?.textContent?.trim()`), '11', 'bodyweight reps incremented');
  console.log('ok - Flow 3: 360x475 bodyweight exercise');

  // =========================================================================
  // Flow 4: 390x844 & 360x764 tall viewports
  // =========================================================================
  for (const [w, h] of [[390, 844], [360, 764]]) {
    await browser.setVp(w, h);
    await bootAndSeed({ withHistory: true, skipWarmup: true });
    const m = await browser.evalJS(INSPECT_EXPR);
    assertLayout(m, `${w}x${h} formal bench`);
    summary[`train${w}x${h}`] = { rMinus: m.rMinus, rTrig: m.rTrig, rPlus: m.rPlus, gaps: m.gaps, contrast: m.contrast };
    if (w === 390) await browser.screenshot('reps-train-390x844.png');
  }
  console.log('ok - Flow 4: 390x844 & 360x764 tall viewports');

  // =========================================================================
  // Flow 5: 320x568 at 100% and 200% root font size
  // =========================================================================
  await browser.setVp(320, 568);
  await bootAndSeed({ withHistory: true, skipWarmup: true });
  const m320 = await browser.evalJS(INSPECT_EXPR);
  assertLayout(m320, '320x568 100%');
  await browser.evalJS(`document.documentElement.style.fontSize='200%';render();true`);
  await sleep(180);
  const m320Large = await browser.evalJS(INSPECT_EXPR);
  assertLayout(m320Large, '320x568 200%', { allowScroll: true });
  const clearance200 = await browser.evalJS(`(()=>{
    const bottom=document.querySelector('.trainCtaInner').getBoundingClientRect().top;
    window.scrollTo(0,document.documentElement.scrollHeight);
    const last=document.querySelector('.setRailSummaryBtn').getBoundingClientRect().bottom;
    window.scrollTo(0,0);
    return {last:+last.toFixed(1),bottom:+bottom.toFixed(1)};
  })()`);
  assert.ok(clearance200.last <= clearance200.bottom + 1, `320x568 200% scroll clearance failed: ${JSON.stringify(clearance200)}`);
  summary.train320x568_200 = { rMinus: m320Large.rMinus, rTrig: m320Large.rTrig, rPlus: m320Large.rPlus, gaps: m320Large.gaps, scrollWidth: m320Large.scrollWidth };
  await browser.evalJS(`document.documentElement.style.fontSize='100%';true`);
  console.log('ok - Flow 5: 320x568 at 100% and 200% font size');

  // =========================================================================
  // Flow 6: prefers-reduced-motion + 300-session rapid reps stepping perf
  // =========================================================================
  await browser.setVp(360, 475);
  await bootAndSeed({ withHistory: true, skipWarmup: true });
  await browser.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await sleep(80);
  await browser.clickEl('.heroRepsStep[data-v="r+"]', 'reduced motion r+');
  const rmAnim = await browser.evalJS(`(()=>{const img=document.querySelector('.fei-perch-actor .fei-studio-img');return {nod:!!document.querySelector('.fei-perch-actor.is-nod'),anim:img?getComputedStyle(img).animationName:''}})()`);
  assert.equal(rmAnim.nod, true);
  assert.equal(rmAnim.anim, 'none', 'reduced motion disables nod animation');
  await browser.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });

  // 300-session high-frequency reps stepping performance guardrail
  const perf = await browser.evalJS(`(async()=>{
    const sp=S();
    const ids=['barbell_bench_press','incline_dumbbell_press','cable_chest_fly','cable_pushdown'];
    for(let i=1;i<=300;i++){
      const when=day(-i),t=dateObj(when).getTime();
      const sets=Array.from({length:12},(_,j)=>({id:i+'-'+j,exerciseId:ids[j%4],name:'动作',muscle:'胸',mode:'raw',w:40,r:10,loggedAt:t+j}));
      rec(when).sessions.push({id:'s'+i,kind:0,startedAt:t,completedAt:t+3600000,durationSeconds:3600,sets});
    }
    saveLocalOnly();
    const measure=async(fn,n=30)=>{
      const times=[];
      for(let i=-4;i<n;i++){
        await new Promise(requestAnimationFrame);
        const t=performance.now();fn();
        if(i>=0)times.push(performance.now()-t);
      }
      times.sort((a,b)=>a-b);
      return {median:+times[Math.floor(n/2)].toFixed(2),p95:+times[Math.ceil(n*0.95)-1].toFixed(2)};
    };
    const plus=document.querySelector('.heroRepsStep[data-v="r+"]');
    const minus=document.querySelector('.heroRepsStep[data-v="r-"]');
    plus.focus();
    let big=0;const orig=JSON.stringify;
    JSON.stringify=(...a)=>{const s=orig(...a);if(s&&s.length>20000)big++;return s};
    const startR=Number(document.querySelector('#heroRepsTrigger .heroRepsNum').textContent);
    const inc=await measure(()=>plus.click());
    const focused=document.activeElement===plus;
    const dec=await measure(()=>minus.click());
    JSON.stringify=orig;
    const endR=Number(document.querySelector('#heroRepsTrigger .heroRepsNum').textContent);
    return {startR,endR,inc,dec,big,focused};
  })()`);
  assert.equal(perf.big, 0, 'rapid reps stepping must not re-serialize full 300-session history');
  assert.equal(perf.focused, true, 'rapid reps stepping preserves button focus (no full DOM rebuild)');
  assert.equal(perf.endR, perf.startR, '30 +1 and 30 -1 return to exact start reps');
  assert.ok(perf.inc.p95 <= 16 && perf.dec.p95 <= 16, `rapid reps stepping p95 must be <=16ms: ${JSON.stringify(perf)}`);
  summary.perf300 = perf;
  console.log('ok - Flow 6: reduced-motion + 300-session rapid reps stepping perf:', JSON.stringify(perf));

  assert.equal(browser.pageErrors.length, 0, 'zero runtime page errors: ' + browser.pageErrors.join(' | '));
  console.log('\nMETRICS_SUMMARY=' + JSON.stringify(summary));
  console.log('\nAll reps-stepper real-browser QA checks passed.');
} finally {
  await browser.close();
  server.close();
}

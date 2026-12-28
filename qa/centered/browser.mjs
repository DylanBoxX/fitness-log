import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const htmlPath = path.join(repoRoot, 'preview', 'index.html');
const evidenceDir = process.env.CENTERED_EVIDENCE_DIR || path.join(repoRoot, 'qa', 'centered', 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

const browserPath = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].filter(Boolean).find(p => fs.existsSync(p));
assert.ok(browserPath, 'No Chromium browser (Edge/Chrome) found; set EDGE_PATH');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', event => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (!msg.id) return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
    });
    ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('CDP socket closed'));
      this.pending.clear();
    });
  }
  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new CDP(ws)), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP websocket error')), { once: true });
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

async function waitFor(fn, label, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) { lastErr = err; }
    await sleep(80);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

async function launchBrowser() {
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-centered-'));
  const proc = spawn(browserPath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--remote-debugging-port=' + debugPort,
    '--user-data-dir=' + profileDir,
    'about:blank'
  ], { stdio: 'ignore' });
  const version = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    return res.ok ? res.json() : null;
  }, 'browser debug endpoint', 20000);
  assert.ok(version.webSocketDebuggerUrl);
  const target = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const pages = await res.json();
    return pages.find(p => p.type === 'page');
  }, 'browser page target', 10000);
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const pageErrors = [];
  cdp.ws.addEventListener('message', event => {
    try {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (msg.method === 'Runtime.exceptionThrown') {
        pageErrors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'page error');
      }
    } catch {}
  });
  const evalJS = async expression => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed';
      throw new Error(desc + '\n' + expression.slice(0, 260));
    }
    return res.result.value;
  };
  return {
    cdp, evalJS, pageErrors,
    close: async () => {
      cdp.close();
      try { proc.kill(); } catch {}
      await sleep(200);
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
    }
  };
}

const VIEWPORTS = [
  { name: '360x764', width: 360, height: 764 },
  { name: '390x844', width: 390, height: 844 },
  { name: '320x568', width: 320, height: 568 },
  { name: '360x640', width: 360, height: 640 }
];

const SEED_SCRIPT = `(() => {
  db.mode='blank';db.guided=true;db.realStarted=true;
  db.blank=normalizeSpace(null,false);
  let b=db.blank;
  b.preferences={
    barbell_bench_press:{mode:'raw',unit:'kg',stepKg:2.5,stepLb:5,seconds:90,warmupSeconds:45},
    selector_chest_press:{mode:'pin',unit:'kg',level:7,seconds:90,warmupSeconds:45,stepKg:2.5,stepLb:5},
    plate_iso_shoulder_press:{mode:'plateSide',modeExplicit:true,unit:'kg',level:null,seconds:90,warmupSeconds:45,stepKg:2.5,stepLb:5,plateScope:'perSide',plateUnit:'kg'},
    plate_chest_press:{mode:'plateSide',modeExplicit:true,unit:'kg',level:null,seconds:90,warmupSeconds:45,stepKg:2.5,stepLb:5,plateScope:'total',plateUnit:'kg'}
  };
  b.plans[0]=[
    ['杠铃卧推','胸',4,8],
    ['插销坐姿推胸','胸',3,10],
    ['左右独立挂片坐姿推肩机','肩',3,10],
    ['挂片推胸机','胸',3,10]
  ];
  db.blank=normalizeSpace(b,false);
  saveLocalOnly();
  S().trainGuideSeen=false;
  newDraft(0,today(),true);
  return true;
})()`;

const MEASURE_SCRIPT = `(() => {
  const q = s => document.querySelector(s);
  const rect = el => { if(!el) return null; const r=el.getBoundingClientRect(); return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height}; };
  const txt = s => (q(s)?.textContent||'').trim();
  const weight = q('#heroWeightReadout,#heroWeightTrigger');
  const reps = q('#heroRepsTrigger');
  const weightNum = weight?.querySelector('.heroWeightNum');
  const repsNum = reps?.querySelector('.heroRepsNum');
  const scopeTag = q('#heroWeightScopeTag');
  const fab = q('#feedbackFab');
  const fabStyle = fab ? getComputedStyle(fab) : null;
  const fabRect = fab ? fab.getBoundingClientRect() : null;
  const fabVisible = !!(fab && fabStyle && fabStyle.visibility !== 'hidden' && fabStyle.display !== 'none' && fabStyle.pointerEvents !== 'none' && parseFloat(fabStyle.opacity) > 0.05);
  const fabOverlaps = fabVisible ? [...document.querySelectorAll('button,.setRail')].filter(e => {
    if (e.id === 'feedbackFab') return false;
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    return !(r.right <= fabRect.left || r.left >= fabRect.right || r.bottom <= fabRect.top || r.top >= fabRect.bottom);
  }).map(e => e.id || e.className || e.textContent.trim().slice(0, 12)) : [];
  const weightRow = weight?.closest('.heroMetricRow');
  const repsRow = reps?.closest('.heroMetricRow');
  const inRow = (el, row) => {
    if (!el || !row) return true;
    const r = el.getBoundingClientRect(), rr = row.getBoundingClientRect();
    return r.left >= rr.left - 1 && r.right <= rr.right + 1 && r.top >= rr.top - 1 && r.bottom <= rr.bottom + 1;
  };
  const rail = q('.setRail');
  const railRect = rect(rail);
  const curChip = q('.setChip.isCurrent');
  const curRect = rect(curChip);
  const ctaBar = q('.trainCtaBar');
  const ctaBtn = q('.trainPrimaryBtn[data-a="log"],.trainPrimaryBtn,.trainRestPreviewBtn');
  const btnRect = rect(ctaBtn);
  const hit = el => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const at = document.elementFromPoint(x, y);
    return !!(at && (at === el || el.contains(at)));
  };
  return {
    innerWidth, innerHeight,
    scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    scrollHeight: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
    pageScrollY: window.scrollY,
    appVh: getComputedStyle(document.documentElement).getPropertyValue('--app-vh').trim(),
    topBar: rect(q('.trainTopBar')),
    exHead: rect(q('.trainExHead')),
    settingsHit: q('#heroWeightSub') ? hit(q('#heroWeightSub')) : true,
    title: txt('.trainExTitle'),
    weightText: txt('#heroWeightReadout,#heroWeightTrigger'),
    weightSub: txt('#heroWeightSub'),
    weightFont: weightNum ? parseFloat(getComputedStyle(weightNum).fontSize) : 0,
    repsFont: repsNum ? parseFloat(getComputedStyle(repsNum).fontSize) : 0,
    weightRect: rect(weight),
    repsRect: rect(reps),
    weightNumRect: rect(weightNum),
    repsNumRect: rect(repsNum),
    scopeRect: rect(scopeTag),
    clusterCenter: weight && reps ? (weight.getBoundingClientRect().top + reps.getBoundingClientRect().bottom) / 2 : null,
    weightInRow: inRow(weight, weightRow) && inRow(weightNum, weightRow) && inRow(scopeTag, weightRow),
    repsInRow: inRow(reps, repsRow) && inRow(repsNum, repsRow),
    weightClipped: weightNum ? weightNum.scrollWidth > weightNum.clientWidth + 1 : false,
    repsClipped: reps ? reps.scrollWidth > reps.clientWidth + 1 : false,
    heroRect: rect(q('.heroStage')),
    railRect,
    railWrapRect: rect(q('.setRailWrap')),
    curChipRect: curRect,
    curChipInRail: !!(railRect && curRect && curRect.left >= railRect.left - 1 && curRect.right <= railRect.right + 1),
    ctaRect: rect(ctaBar),
    ctaBtnRect: btnRect,
    ctaText: txt('.trainPrimaryBtn[data-a="log"],.trainPrimaryBtn,.trainRestPreviewBtn'),
    ctaClipped: ctaBtn ? (ctaBtn.scrollWidth > ctaBtn.clientWidth + 1 || ctaBtn.scrollHeight > ctaBtn.clientHeight + 1) : false,
    ctaHit: hit(ctaBtn),
    weightHit: hit(weight),
    repsHit: hit(reps),
    scopeHit: scopeTag ? hit(scopeTag) : true,
    restClock: rect(q('.restBigClock')),
    restHero: rect(q('.restHero')),
    restControlsHit: [...document.querySelectorAll('.restCtrlBtn,.feelPill')].every(hit),
    floatRest: rect(q('.floatRestBar')),
    floatRestText: txt('.floatRestBar'),
    floatExpected: (() => {
      const d=S().draft,act=activeRest(d);
      if(!act) return '';
      return displayLabel(act.exerciseId,act.name)+' '+(act.warmup?'热身组':'第 '+formalSetOrdinal(d,act)+' 组');
    })(),
    fabVisible,
    fabUnplaced: !!(fab && fab.classList.contains('isUnplaced')),
    fabRect: rect(fab),
    fabOverlaps,
    dialog: rect(q('#dlg[open]')),
    dialogClientHeight: q('#dlg[open]')?.clientHeight || 0,
    dialogScrollHeight: q('#dlg[open]')?.scrollHeight || 0,
    topBarHit: hit(q('.trainHomeBtn,#trainChecklistTopBtn')),
    railManageHit: q('#openSetListBtn') ? hit(q('#openSetListBtn')) : true,
    bodyTraining: document.body.classList.contains('training')
  };
})()`;

function assertNoOverflow(info, label) {
  assert.ok(info.scrollWidth <= info.innerWidth + 1, `${label}: horizontal overflow ${info.scrollWidth} > ${info.innerWidth}`);
  if (info.weightRect) {
    assert.ok(!info.weightClipped, `${label}: weight number clipped`);
    assert.ok(info.weightInRow, `${label}: weight control exceeds its metric row`);
    assert.ok(info.weightHit, `${label}: weight control blocked`);
    assert.ok(info.scopeHit, `${label}: plate scope toggle blocked`);
  }
  if (info.repsRect) {
    assert.ok(!info.repsClipped, `${label}: reps clipped`);
    assert.ok(info.repsInRow, `${label}: reps control exceeds its metric row`);
    assert.ok(info.repsHit, `${label}: reps control blocked`);
  }
  if (info.weightRect) {
    assert.ok(info.settingsHit, `${label}: equipment subtitle entry blocked`);
  }
  assert.ok(info.topBarHit, `${label}: top bar entry blocked`);
  assert.ok(info.railManageHit, `${label}: set rail manage entry blocked`);
  assert.equal(info.fabOverlaps.length, 0, `${label}: floating feedback ball blocks ${info.fabOverlaps.join(', ')}`);
}

function assertCentered(info, label, tolerance = 140) {
  assert.ok(Number.isFinite(info.clusterCenter), `${label}: weight/reps cluster missing`);
  const diff = Math.abs(info.clusterCenter - info.innerHeight / 2);
  assert.ok(diff <= tolerance, `${label}: weight/reps center ${info.clusterCenter.toFixed(1)} is ${diff.toFixed(1)}px from viewport center ${info.innerHeight / 2}`);
  assert.ok(info.heroRect.top <= info.weightRect.top + 1 && info.repsRect.bottom < info.railWrapRect.top + 1, `${label}: controls overlap header or bottom rail`);
}

function assertReachableBottom(info, label, { allowScroll = false } = {}) {
  if (!allowScroll) {
    assert.ok(info.scrollHeight <= info.innerHeight + 1, `${label}: vertical overflow ${info.scrollHeight} > ${info.innerHeight}`);
  }
  if (info.railRect) {
    assert.ok(info.railRect.bottom <= info.ctaRect.top + 1, `${label}: set rail (bottom ${info.railRect.bottom}) is covered by CTA bar (top ${info.ctaRect.top})`);
    assert.equal(info.curChipInRail, true, `${label}: current set chip is not visible in the bottom rail`);
  }
  assert.ok(info.ctaBtnRect.bottom <= info.innerHeight - 4, `${label}: complete button extends below visible viewport`);
  assert.ok(info.ctaBtnRect.top >= 0 && info.ctaBtnRect.left >= 0 && info.ctaBtnRect.right <= info.innerWidth + 1, `${label}: complete button outside viewport`);
  assert.ok(info.ctaHit, `${label}: complete button blocked`);
  assert.ok(!info.ctaClipped, `${label}: complete button text clipped: ${info.ctaText}`);
}

async function screenshot(browser, name) {
  await browser.evalJS(`(() => { const live=document.querySelector('#live');if(live)live.innerHTML='';return true; })()`);
  await sleep(40);
  const shot = await browser.cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidenceDir, name), Buffer.from(shot.data, 'base64'));
}

async function setViewport(browser, width, height) {
  await browser.cdp.send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 2, mobile: true, screenWidth: width, screenHeight: height
  });
  await sleep(120);
}

async function measure(browser, settle = 300) {
  await sleep(settle);
  return JSON.parse(await browser.evalJS(`JSON.stringify(${MEASURE_SCRIPT})`));
}

async function resetDraft(browser, exIndex = 0) {
  await browser.evalJS(`(() => {
    S().draft=null;
    newDraft(0,today(),true);
    let d=S().draft;
    d.currentSlot=d.ex[${exIndex}][5];
    document.querySelector('#live').innerHTML='';
    syncVisualViewport();
    render();
    return true;
  })()`);
  await sleep(320);
}

async function selectExercise(browser, index) {
  await browser.evalJS(`(() => {
    let d=S().draft;
    d.currentSlot=d.ex[${index}][5];
    document.querySelector('#live').innerHTML='';
    render();
    return true;
  })()`);
  await sleep(320);
}

async function click(browser, selector) {
  const ok = await browser.evalJS(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); if(!el) return false; el.click(); return true; })()`);
  assert.ok(ok, `missing clickable element ${selector}`);
  await sleep(320);
}

async function main() {
  const browser = await launchBrowser();
  const { cdp, evalJS, pageErrors } = browser;
  try {
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l'
    });
    await setViewport(browser, 360, 764);
    const url = pathToFileURL(htmlPath).href + '?preview=private&mobile=1';
    await cdp.send('Page.navigate', { url });
    await waitFor(() => evalJS('document.readyState==="complete" && typeof newDraft==="function" && typeof syncVisualViewport==="function"'), 'mobile preview boot');
    await evalJS(SEED_SCRIPT);
    await sleep(350);

    for (const vp of VIEWPORTS) {
      await setViewport(browser, vp.width, vp.height);
      await evalJS(SEED_SCRIPT);
      await sleep(320);
      await resetDraft(browser, 0);

      // 1. Free-weight warmup: large controls centered, bottom current/completed rail + CTA reachable.
      let info = await measure(browser);
      const label = `${vp.name} warmup-free`;
      assert.equal(info.bodyTraining, true);
      assertNoOverflow(info, label);
      assertCentered(info, label);
      assertReachableBottom(info, label);
      assert.ok(info.weightText.includes('0') || info.weightText.includes('kg'), `${label}: free weight value missing`);
      assert.ok(info.weightSub.includes('自由重量'), `${label}: free-weight subtitle missing`);
      assert.ok(info.weightFont >= (vp.width >= 390 ? 60 : 50), `${label}: weight font too small (${info.weightFont})`);
      assert.ok(info.repsFont >= (vp.width >= 390 ? 48 : 42), `${label}: reps font too small (${info.repsFont})`);
      assert.ok(info.exHead.height <= 64, `${label}: exercise title/settings row is not concise (${info.exHead.height}px)`);
      assert.ok(info.exHead.bottom < info.weightRect.top, `${label}: title overlaps weight controls`);
      if (vp.name === '360x764') await screenshot(browser, '360x764-warmup-free.png');
      if (vp.name === '320x568') await screenshot(browser, '320x568-warmup-free.png');

      // 2. Formal set after skipping warmup; +/- linkage on weight and reps.
      await click(browser, '[data-a="skipWarmup"]');
      info = await measure(browser);
      const formalLabel = `${vp.name} formal-free`;
      assertNoOverflow(info, formalLabel);
      assertCentered(info, formalLabel);
      assertReachableBottom(info, formalLabel);
      assert.ok(info.ctaText.includes('完成第 1 组'), `${formalLabel}: CTA did not advance to formal set: ${info.ctaText}`);
      await click(browser, '[data-a="adjust"][data-v="w+"]');
      await evalJS(`handle('adjust','r+');true`);
      await sleep(120);
      info = await measure(browser);
      assert.ok(info.weightText.includes('2.5'), `${formalLabel}: weight step linkage failed: ${info.weightText}`);
      assert.ok(info.weightSub.includes('自由重量'), `${formalLabel}: weight subtitle lost after adjustment`);
      assert.ok((await evalJS('document.querySelector("#heroRepsTrigger .heroRepsNum").textContent')).trim() === '9', `${formalLabel}: reps step linkage failed`);
      assertNoOverflow(info, formalLabel + ' adjusted');
      assertReachableBottom(info, formalLabel + ' adjusted');
      if (vp.name === '390x844') await screenshot(browser, '390x844-formal-free.png');

      // 3. Pin-loaded selector: gear/weight readout, sync kg/lb caption, stepper.
      await selectExercise(browser, 1);
      info = await measure(browser);
      const pinLabel = `${vp.name} pin`;
      assertNoOverflow(info, pinLabel);
      assertCentered(info, pinLabel);
      assertReachableBottom(info, pinLabel);
      const pinTitle = info.title;
      assert.ok(info.weightText.replace(/\s+/g, '').includes('45.5'), `${pinLabel}: pin weight missing: ${info.weightText}`);
      assert.ok(info.weightSub.includes('插销第 7 档') && info.weightSub.includes('100 lb'), `${pinLabel}: pin linkage caption missing: ${info.weightSub}`);
      await click(browser, '[data-a="pinUp"]');
      info = await measure(browser);
      assert.ok(info.weightText.replace(/\s+/g, '').includes('52'), `${pinLabel}: pin up did not update main readout: ${info.weightText}`);
      assert.ok(info.weightSub.includes('插销第 8 档') && info.weightSub.includes('114 lb'), `${pinLabel}: pin up did not sync lb: ${info.weightSub}`);
      assertNoOverflow(info, pinLabel + ' up');
      assertCentered(info, pinLabel + ' up');
      if (vp.name === '360x764') await screenshot(browser, '360x764-pin.png');

      // 4. Plate-loaded per-side: total/per-side toggle stays linked and unclipped.
      await selectExercise(browser, 2);
      info = await measure(browser);
      const plateSideLabel = `${vp.name} plate-perSide`;
      assertNoOverflow(info, plateSideLabel);
      assertCentered(info, plateSideLabel);
      assertReachableBottom(info, plateSideLabel);
      const beforePlate = info.weightText;
      assert.ok(info.weightSub.includes('总重') && info.weightSub.includes('单侧'), `${plateSideLabel}: plate subtitle missing: ${info.weightSub}`);
      await click(browser, '#heroWeightScopeTag');
      info = await measure(browser);
      assert.ok(info.weightText !== beforePlate || info.weightSub.includes('单侧'), `${plateSideLabel}: plate scope toggle did not update data`);
      assert.ok(await evalJS('document.querySelector("#heroWeightScopeTag").textContent.includes("单侧")'), `${plateSideLabel}: scope tag did not switch to per-side`);
      assertNoOverflow(info, plateSideLabel + ' per-side');
      assertCentered(info, plateSideLabel + ' per-side');
      assertReachableBottom(info, plateSideLabel + ' per-side');
      if (vp.name === '360x764') await screenshot(browser, '360x764-plate-perSide.png');
      if (vp.name === '320x568') await screenshot(browser, '320x568-plate-perSide.png');

      // 5. Plate-loaded total: total scope + adjust step keeps both total and per-side data visible.
      await selectExercise(browser, 3);
      info = await measure(browser);
      const plateTotalLabel = `${vp.name} plate-total`;
      assertNoOverflow(info, plateTotalLabel);
      assertCentered(info, plateTotalLabel);
      assertReachableBottom(info, plateTotalLabel);
      const beforeTotal = info.weightText;
      await click(browser, '[data-a="adjust"][data-v="w+"]');
      info = await measure(browser);
      assert.ok(info.weightText !== beforeTotal, `${plateTotalLabel}: weight adjust did not change total readout`);
      assert.ok(info.weightSub.includes('总重') && info.weightSub.includes('单侧'), `${plateTotalLabel}: total/per-side caption missing after adjust`);
      assertNoOverflow(info, plateTotalLabel + ' adjusted');
      assertCentered(info, plateTotalLabel + ' adjusted');
      assertReachableBottom(info, plateTotalLabel + ' adjusted');
      if (vp.name === '390x844') await screenshot(browser, '390x844-plate-total.png');

      // 6. Breathing rest, collapsed/floating rest, and cross-exercise rest entry.
      await resetDraft(browser, 0);
      await click(browser, '.trainPrimaryBtn[data-a="log"]');
      await evalJS(`document.querySelector('#live').innerHTML=''`);
      info = await measure(browser);
      const restLabel = `${vp.name} rest`;
      assertNoOverflow(info, restLabel);
      assert.ok(info.restHero && info.restClock && info.restClock.height > 40, `${restLabel}: rest clock missing`);
      assert.ok(info.restControlsHit, `${restLabel}: rest controls blocked`);
      assertReachableBottom(info, restLabel, { allowScroll: false });
      assert.ok(info.ctaText.includes('下一组') && info.ctaText.includes('×'), `${restLabel}: rest preview CTA missing data: ${info.ctaText}`);
      if (vp.name === '360x764') await screenshot(browser, '360x764-rest.png');
      if (vp.name === '320x568') await screenshot(browser, '320x568-rest.png');
      if (vp.name === '360x640') await screenshot(browser, '360x640-rest.png');

      await click(browser, '#clock[data-a="openRestTimerSheet"]');
      await waitFor(() => evalJS(`$('#dlg').open && !!document.querySelector('#dlg [data-a="collapseRest"]')`), 'rest timer sheet collapse');
      await click(browser, '#dlg [data-a="collapseRest"]');
      info = await measure(browser);
      const collapsedLabel = `${vp.name} collapsed-rest`;
      assertNoOverflow(info, collapsedLabel);
      assert.ok(info.floatRest && info.floatRest.height >= 40, `${collapsedLabel}: floating rest bar missing`);
      assert.ok(info.floatRestText.includes('休息中') && info.floatRestText.includes(info.floatExpected), `${collapsedLabel}: floating rest label missing (${info.floatRestText} vs ${info.floatExpected})`);
      const floatRestTolerance = Math.max(140, Math.round(vp.height * 0.17));
      assertCentered(info, collapsedLabel, floatRestTolerance);
      assertReachableBottom(info, collapsedLabel);

      await selectExercise(browser, 1);
      info = await measure(browser);
      const crossLabel = `${vp.name} cross-rest`;
      assertNoOverflow(info, crossLabel);
      assertCentered(info, crossLabel, floatRestTolerance);
      assertReachableBottom(info, crossLabel);
      assert.ok(info.floatRestText.includes('休息中') && info.floatRestText.includes(info.floatExpected), `${crossLabel}: cross-exercise rest label missing (${info.floatRestText} vs ${info.floatExpected})`);
      assert.ok(info.title === pinTitle, `${crossLabel}: next exercise title missing (${info.title} vs ${pinTitle})`);
      await click(browser, '[data-a="expandRest"]');
      info = await measure(browser);
      assert.ok(info.restHero, `${crossLabel}: expanding rest did not return to rest view`);

      // 7. Android safe-area simulation: add 24px top/bottom safe insets to the live styles.
      await resetDraft(browser, 0);
      const safe = JSON.parse(await evalJS(`(() => {
        const m=getComputedStyle(document.querySelector('body.training main'));
        const c=getComputedStyle(document.querySelector('.trainCtaBar'));
        return JSON.stringify({ mt:parseFloat(m.paddingTop), mb:parseFloat(m.paddingBottom), cb:parseFloat(c.paddingBottom) });
      })()`));
      await evalJS(`(() => {
        const st=document.createElement('style');st.id='qaSafeArea';
        st.textContent='body.training main{padding-top:${safe.mt + 24}px!important;padding-bottom:${safe.mb + 24}px!important}.trainCtaBar{padding-bottom:${safe.cb + 24}px!important}';
        document.head.appendChild(st);
        syncVisualViewport();render();return true;
      })()`);
      await sleep(320);
      info = await measure(browser);
      const safeLabel = `${vp.name} safe-area`;
      assertNoOverflow(info, safeLabel);
      assert.ok(info.topBar.top >= safe.mt + 24 - 1, `${safeLabel}: top safe area not respected (${info.topBar.top})`);
      assert.ok(info.ctaBtnRect.bottom <= info.innerHeight - 24 - 8, `${safeLabel}: CTA bottom safe area not respected (${info.ctaBtnRect.bottom}/${info.innerHeight})`);
      if (info.scrollHeight > info.innerHeight + 1) {
        await evalJS('window.scrollTo(0, document.documentElement.scrollHeight); true');
        await sleep(120);
        info = await measure(browser, 60);
        assertReachableBottom(info, safeLabel + ' scrolled', { allowScroll: true });
        await evalJS('window.scrollTo(0,0); true');
        await sleep(120);
      } else {
        assertCentered(info, safeLabel, 140);
        assertReachableBottom(info, safeLabel);
      }
      await evalJS(`(() => { const st=document.querySelector('#qaSafeArea');if(st)st.remove();syncVisualViewport();render();return true; })()`);
      await sleep(280);

      // 8. Quick input sheet with simulated keyboard: stays within visible bounds and can scroll to confirm.
      const keyboardHeight = Math.max(240, Math.round(vp.height * 0.44));
      await resetDraft(browser, 0);
      await click(browser, '#heroWeightTrigger');
      await waitFor(() => evalJS(`!!document.querySelector('#dlg[open] #quickNumInput')`), 'quick number sheet open');
      await evalJS(`(() => { const i=document.querySelector('#quickNumInput');i.value='62.5';i.dispatchEvent(new Event('input',{bubbles:true}));return true; })()`);
      await setViewport(browser, vp.width, keyboardHeight);
      await sleep(180);
      info = await measure(browser, 40);
      const kbdLabel = `${vp.name} keyboard`;
      assert.ok(info.dialog, `${kbdLabel}: quick input dialog missing`);
      assert.ok(info.dialog.top >= 0 && info.dialog.bottom <= info.innerHeight + 1, `${kbdLabel}: dialog clipped by keyboard (${info.dialog.top}-${info.dialog.bottom} in ${info.innerHeight})`);
      assert.ok(Math.abs(parseFloat(info.appVh) - info.innerHeight) <= 1, `${kbdLabel}: --app-vh did not track resized viewport (${info.appVh}/${info.innerHeight})`);
      const reach = JSON.parse(await evalJS(`(() => {
        const dlg=document.querySelector('#dlg');
        const inp=document.querySelector('#quickNumInput');
        const btn=document.querySelector('#quickNumConfirm');
        dlg.scrollTop=0;
        const ir=inp.getBoundingClientRect();
        const inputReachable=ir.top>=dlg.getBoundingClientRect().top-1&&ir.bottom<=dlg.getBoundingClientRect().bottom+1;
        dlg.scrollTop=dlg.scrollHeight;
        const br=btn.getBoundingClientRect();
        const dr=dlg.getBoundingClientRect();
        const at=document.elementFromPoint(br.left+br.width/2,br.top+br.height/2);
        return JSON.stringify({ inputReachable, confirmVisible:br.top>=dr.top-1&&br.bottom<=dr.bottom+1, confirmHit:!!(at&&(at===btn||btn.contains(at))) });
      })()`));
      assert.equal(reach.inputReachable, true, `${kbdLabel}: input not reachable on keyboard open`);
      assert.equal(reach.confirmVisible, true, `${kbdLabel}: confirm button not reachable by scrolling sheet`);
      assert.equal(reach.confirmHit, true, `${kbdLabel}: confirm button blocked`);
      if (vp.name === '320x568') await screenshot(browser, '320x568-quicknum-keyboard.png');
      await evalJS(`document.querySelector('#quickNumConfirm').click(); true`);
      await sleep(220);
      await setViewport(browser, vp.width, vp.height);
      await sleep(160);
      info = await measure(browser, 280);
      const afterKbd = await evalJS(`({ open:!!document.querySelector('#dlg[open]'), weight:document.querySelector('#heroWeightTrigger')?.textContent||'' }).weight`);
      assert.ok(afterKbd.replace(/\s+/g, '').includes('62.5'), `${kbdLabel}: confirmed quick input did not update weight (${afterKbd})`);
      assert.ok(!(await evalJS(`!!document.querySelector('#dlg[open]')`)), `${kbdLabel}: dialog stayed open after confirm`);
      assertNoOverflow(info, kbdLabel + ' restored');
      assertCentered(info, kbdLabel + ' restored');
      assertReachableBottom(info, kbdLabel + ' restored');
    }

    assert.deepEqual(pageErrors, [], 'browser reported page errors: ' + pageErrors.join(' | '));
    console.log(`PASS 练中居中与窄屏回归：${VIEWPORTS.map(v => v.name).join(', ')} (screenshots: ${path.relative(repoRoot, evidenceDir)})`);
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error(err && err.stack || err);
  process.exit(1);
});

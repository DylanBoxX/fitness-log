import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const evidenceDir = process.env.COMPLETED_SET_EVIDENCE_DIR || path.join(repoRoot, 'qa', 'completed-set-visual', 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

const edgeCandidates = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const browserPath = edgeCandidates.find((p) => fs.existsSync(p));
assert.ok(browserPath, 'No Chromium browser (Edge/Chrome) found; set EDGE_PATH');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function startStaticServer() {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
  };
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'preview/index.html';
      const filePath = path.resolve(repoRoot, rel);
      if (!filePath.startsWith(path.resolve(repoRoot))) {
        res.writeHead(403); res.end('forbidden'); return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      res.writeHead(200, {
        'Content-Type': types[path.extname(filePath)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(fs.readFileSync(filePath));
    } catch (err) {
      res.writeHead(500); res.end(String(err && err.message || err));
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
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

async function waitFor(fn, label, timeoutMs = 15000) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) { lastErr = err; }
    await sleep(100);
  }
  throw new Error('Timed out waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''));
}

function parseRgba(text) {
  const m = String(text || '').match(/rgba?\(([^)]+)\)/i);
  assert.ok(m, 'expected rgb/rgba color, got ' + text);
  const parts = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
}

function composite(fg, bg) {
  const a = fg.a == null ? 1 : fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function luminance(c) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

function contrastRatio(a, b) {
  const l1 = luminance(a), l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function effectiveChipTextContrast(snap, chip) {
  const bodyBg = parseRgba(snap.bodyBg && snap.bodyBg !== 'rgba(0, 0, 0, 0)' ? snap.bodyBg : 'rgb(11, 13, 15)');
  const chipBg = composite(parseRgba(chip.bg), bodyBg);
  const opacity = Number(chip.opacity);
  const text = parseRgba(chip.valColor);
  const surface = composite({ ...chipBg, a: opacity }, bodyBg);
  const ink = composite({ ...text, a: opacity }, bodyBg);
  return contrastRatio(ink, surface);
}

function pngInfo(buf) {
  assert.ok(buf.length > 24, 'PNG too small');
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'PNG signature');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-completed-set-qa-'));
let server = null;
let browserProc = null;
let cdp = null;

try {
  const { server: srv, port } = await startStaticServer();
  server = srv;
  const base = `http://127.0.0.1:${port}`;

  const debugPort = await freePort();
  const profileDir = path.join(tmpRoot, 'edge-profile');
  browserProc = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank',
  ], { stdio: 'ignore' });
  const version = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    return r.ok ? r.json() : null;
  }, 'browser debug', 20000);
  assert.ok(version.webSocketDebuggerUrl);
  const target = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const pages = await r.json();
    return pages.find((p) => p.type === 'page');
  }, 'browser page target', 10000);
  cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');

  const requests = [];
  const pageErrors = [];
  cdp.ws.addEventListener('message', (event) => {
    const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
    if (msg.method === 'Network.requestWillBeSent') {
      requests.push({ method: msg.params.request.method, url: msg.params.request.url });
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'error');
    }
  });

  const evalJS = async (expression) => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed';
      throw new Error(desc + '\n' + expression.slice(0, 400));
    }
    return res.result.value;
  };
  const navigate = async (url) => {
    await cdp.send('Page.navigate', { url });
    await waitFor(async () => {
      try { return await evalJS(`!!document.querySelector('#app') && typeof newDraft === 'function'`); } catch { return false; }
    }, 'app ready');
  };
  const click = async (selector) => {
    const result = await evalJS(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return {ok:false};el.click();return {ok:true,text:el.textContent.trim()}})()`);
    assert.equal(result.ok, true, 'expected clickable element: ' + selector);
    return result;
  };
  const screenshot = async (name) => {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const buf = Buffer.from(shot.data, 'base64');
    const info = pngInfo(buf);
    fs.writeFileSync(path.join(evidenceDir, name), buf);
    return info;
  };
  const snapshot = async () => evalJS(`(()=>{
    const q=s=>document.querySelector(s);
    const rect=el=>{const r=el.getBoundingClientRect();return {x:+r.x.toFixed(1),y:+r.y.toFixed(1),w:+r.width.toFixed(1),h:+r.height.toFixed(1),bottom:+r.bottom.toFixed(1),right:+r.right.toFixed(1)}};
    const chips=[...document.querySelectorAll('.setRail .setChip')];
    const chipsData=chips.map((c,idx)=>{
      const val=c.querySelector('.setChipVal'),top=c.querySelector('.setChipTop'),chk=c.querySelector('.setChipCheck .icon');
      const cs=getComputedStyle(c),vs=val?getComputedStyle(val):null,after=getComputedStyle(c,'::after');
      const cr=rect(c),vr=val?rect(val):null,chr=chk?rect(chk):null;
      const center=document.elementFromPoint(Math.min(innerWidth-1,Math.max(0,cr.x+cr.w/2)),Math.min(innerHeight-1,Math.max(0,cr.y+cr.h/2)));
      return {
        idx,cls:c.className,aria:c.getAttribute('aria-label'),ariaCurrent:c.getAttribute('aria-current'),text:c.textContent.trim(),
        valText:val?val.textContent:null,topText:top?top.textContent.trim():'',hasTop:!!top,hasCheck:!!chk,
        checkRect:chr,checkVisible:!!chr&&chr.w>0&&chr.h>0,
        opacity:+cs.opacity,bg:cs.backgroundColor,boxShadow:cs.boxShadow,
        valColor:val?vs.color:null,valFontSize:val?vs.fontSize:null,
        valOverflow:val?{sw:val.scrollWidth,cw:val.clientWidth}:null,
        underline:after.content!=='none'?{h:after.height,bg:after.backgroundColor}:null,
        rect:cr,valRect:vr,
        centerHitsChip:!!center&&center.closest('.setChip')===c
      };
    });
    const cta=q('.trainPrimaryBtn,.trainRestPreviewBtn');
    const ctaRect=cta?rect(cta):null;
    const ctaHit=cta?document.elementFromPoint(Math.min(innerWidth-1,Math.max(0,ctaRect.x+ctaRect.w/2)),Math.min(innerHeight-1,Math.max(0,ctaRect.y+ctaRect.h/2))):null;
    const undo=q('.trainCtaInner .undoBtn');
    const restHero=q('.restHero'),clock=q('#clock'),prog=q('#restProgress');
    const rail=q('.setRail');
    const add=q('.setAddChip');
    return {
      page:typeof page==='string'?page:'',bodyTraining:document.body.classList.contains('training'),split:document.body.dataset.split||'',
      bodyBg:getComputedStyle(document.body).backgroundColor,
      viewport:{w:innerWidth,h:innerHeight},docScrollWidth:document.documentElement.scrollWidth,docScrollHeight:document.documentElement.scrollHeight,
      chips:chipsData,
      rail:rail?{rect:rect(rail),sw:rail.scrollWidth,cw:rail.clientWidth,overflowX:getComputedStyle(rail).overflowX}:null,
      addChip:add?{text:add.textContent.trim(),rect:rect(add)}:null,
      cta:cta?{text:cta.textContent.trim(),rect:ctaRect,minH:getComputedStyle(cta).minHeight,centerHits:!!ctaHit&&(ctaHit===cta||!!ctaHit.closest('.trainPrimaryBtn,.trainRestPreviewBtn'))}:null,
      undo:undo?{text:undo.textContent.trim(),rect:rect(undo)}:null,
      rest:{visible:!!restHero,clock:clock?clock.textContent.trim():null,progress:prog?+prog.value:null,prBadge:q('.restEyebrow .prBadge')?q('.restEyebrow .prBadge').textContent.trim():''},
      setRailHead:q('.setRailHead small')?q('.setRailHead small').textContent.trim():null,
      railPrBadges:document.querySelectorAll('.setRail .prBadge').length,
      railText:rail?rail.textContent.trim():'',
      entries:S().draft?Object.values(S().draft.entries).flat().map(s=>({id:s.id,warmup:!!s.warmup,w:s.w,r:s.r,groupNumber:s.groupNumber,pr:s.pr||null})):null,
      deadline:S().draft?.deadline||0,
      undoState:!!S().draft?.undo,
      storageKey,keys:Object.keys(localStorage)
    };
  })()`);

  const results = [];
  for (const [width, height] of [[360, 800], [390, 844]]) {
    const tag = String(width);
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 2, mobile: true, screenWidth: width, screenHeight: height,
    });
    requests.length = 0;
    pageErrors.length = 0;

    await navigate(`${base}/preview/index.html?preview=private&mobile=1`);

    const seeded = await evalJS(`(()=>{
      db={schemaVersion:SCHEMA_VERSION,mode:'blank',guided:true,realStarted:true,blank:normalizeSpace(null,false),demo:null};
      let sp=S();
      sp.days={};
      sp.plans[0]=[
        ['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench'],
        ['插销高位下拉','背',3,10,'selector_lat_pulldown','slot-pull']
      ];
      sp.plans[1]=[['插销高位下拉','背',3,10,'selector_lat_pulldown','slot-pull']];
      sp.todayPlans={};
      sp.preferences={barbell_bench_press:{mode:'raw',unit:'kg',stepKg:2.5,stepLb:5,seconds:90,warmupSeconds:45}};
      sp.draft=null;
      let prev=day(-1),prevDone=dateObj(prev).getTime()+18*3600000;
      sp.days[prev]={sessions:[{id:'seed-prev-pull',kind:1,startedAt:prevDone-1800000,completedAt:prevDone,durationSeconds:1800,
        sets:[{id:'seed-bench',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:50,r:8,loggedAt:prevDone-1700000}],
        notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();
      newDraft(0,today(),false);
      let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);
      rows[0].w=40;rows[0].r=10;
      rows[1].w=60;rows[1].r=8;
      rows[2].w=60;rows[2].r=8;
      rows[3].w=62.5;rows[3].r=6;
      d.activeRowIdx[row[5]]=0;
      syncDraftInput(d,row,rows[0]);
      save();render();
      return {storageKey,keys:Object.keys(localStorage),page,rowCount:rows.length,slots:d.ex.map(r=>r[5]),exIds:d.ex.map(r=>r[4])};
    })()`);
    assert.equal(seeded.storageKey, 'training.journal.private-preview', 'isolated preview storage key');
    assert.deepEqual(seeded.keys, ['training.journal.private-preview'], 'only isolated training storage is written');
    assert.equal(seeded.page, 'train');
    assert.equal(seeded.rowCount, 4, '1 warmup + 3 working sets');
    assert.equal(seeded.exIds[0], 'barbell_bench_press');

    // 1) Initial: warmup is current pending; formal sets pending without numbered badges.
    let snap = await snapshot();
    assert.equal(snap.bodyTraining, true);
    assert.equal(snap.chips.length, 4);
    assert.match(snap.chips[0].cls, /\bisPending\b/);
    assert.match(snap.chips[0].cls, /\bisCurrent\b/);
    assert.equal(snap.chips[0].hasCheck, false);
    assert.equal(snap.chips[0].topText, '热身');
    assert.ok(snap.chips[0].aria.includes('热身组') && snap.chips[0].aria.includes('当前组'), 'warmup current aria');
    assert.equal(snap.chips[0].ariaCurrent, 'true');
    for (const i of [1, 2, 3]) {
      assert.match(snap.chips[i].cls, /\bisPending\b/, 'formal set pending');
      assert.doesNotMatch(snap.chips[i].cls, /\bisCurrent\b/);
      assert.equal(snap.chips[i].hasTop, false, 'ordinary pending set keeps no formal number badge');
      assert.equal(snap.chips[i].hasCheck, false);
      assert.equal(snap.chips[i].ariaCurrent, null);
    }
    assert.match(snap.chips[1].aria, /^第 1 组，待做，/);
    assert.match(snap.chips[2].aria, /^第 2 组，待做，/);
    assert.match(snap.chips[3].aria, /^第 3 组，待做，/);
    await screenshot(`${tag}-01-warmup-current-pending.png`);

    // 2) Log warmup: rest countdown runs; warmup chip gets done mark.
    await click('.trainPrimaryBtn');
    await sleep(420);
    snap = await snapshot();
    assert.equal(snap.rest.visible, true, 'logging warmup opens rest hero');
    assert.match(snap.rest.clock, /^\d{2}:\d{2}$/, 'rest countdown clock is visible');
    assert.notEqual(snap.rest.clock, '--:--');
    assert.equal(snap.chips[0].hasCheck, true, 'completed warmup has check mark');
    assert.match(snap.chips[0].cls, /\bisDone\b/);
    assert.match(snap.chips[0].aria, /^热身组，已完成，40kg，10 次$/);
    assert.ok(snap.rest.progress > 0 && snap.rest.progress <= 1, 'rest progress track active');
    assert.ok(snap.undo && snap.undo.text.includes('撤销'), 'rest CTA exposes undo');
    const firstClock = snap.rest.clock;
    await sleep(1150);
    snap = await snapshot();
    const secondClock = snap.rest.clock;
    const toSec = (t) => { const [m, s] = t.split(':').map(Number); return m * 60 + s; };
    assert.ok(toSec(secondClock) < toSec(firstClock), `rest countdown decreases (${firstClock} -> ${secondClock})`);
    await screenshot(`${tag}-02-rest-warmup-done.png`);

    // 3) Skip rest -> current pending working set 1.
    await click('.restCtrlBtn.skipBtn');
    await sleep(120);
    snap = await snapshot();
    assert.equal(snap.rest.visible, false);
    assert.equal(snap.chips[0].hasCheck, true);
    assert.match(snap.chips[0].cls, /\bisDone\b/);
    assert.doesNotMatch(snap.chips[0].cls, /\bisCurrent\b/);
    assert.match(snap.chips[1].cls, /\bisPending\b/);
    assert.match(snap.chips[1].cls, /\bisCurrent\b/);
    assert.equal(snap.chips[1].hasCheck, false);

    // 4) Log working set 1 (new max load -> PR): rest shows PR, bottom rail never shows PR.
    await click('.trainPrimaryBtn');
    await sleep(420);
    snap = await snapshot();
    assert.equal(snap.rest.visible, true);
    assert.equal(snap.rest.prBadge, 'PR 最重', 'rest screen still surfaces the newly achieved PR');
    assert.equal(snap.railPrBadges, 0, 'set rail does not show a PR badge while resting');
    assert.equal(snap.chips[1].hasCheck, true);
    assert.equal(snap.chips[1].topText, '');
    assert.ok(!snap.chips[1].aria.includes('PR') && !snap.chips[1].text.includes('PR'), 'completed chip has no PR text');
    let workEntries = snap.entries.filter((s) => !s.warmup);
    assert.equal(workEntries.length, 1);
    assert.equal(workEntries[0].pr, 'weight', 'system still computes PR for the first working set');
    await click('.restCtrlBtn.skipBtn');
    await sleep(120);
    snap = await snapshot();
    assert.equal(snap.chips.length, 4);
    assert.match(snap.chips[0].cls, /\bisDone\b/);
    assert.match(snap.chips[1].cls, /\bisDone\b/);
    assert.doesNotMatch(snap.chips[1].cls, /\bisCurrent\b/);
    assert.match(snap.chips[2].cls, /\bisPending\b/);
    assert.match(snap.chips[2].cls, /\bisCurrent\b/);
    assert.match(snap.chips[3].cls, /\bisPending\b/);
    assert.doesNotMatch(snap.chips[3].cls, /\bisCurrent\b/);
    assert.deepEqual(snap.chips.map((c) => c.hasCheck), [true, true, false, false]);
    assert.deepEqual(snap.chips.map((c) => c.hasTop), [true, true, false, false]);
    assert.equal(snap.chips[0].topText, '热身');
    assert.equal(snap.chips[1].topText, '', 'completed formal set shows a check mark, not a formal set number badge');
    assert.equal(snap.chips[1].aria, '第 1 组，已完成，60kg，8 次');
    assert.equal(snap.chips[2].aria, '第 2 组，当前组，60kg，8 次');
    assert.equal(snap.chips[3].aria, '第 3 组，待做，62.5kg，6 次');
    assert.deepEqual(snap.chips.map((c) => c.ariaCurrent), [null, null, 'true', null]);
    for (const c of snap.chips) {
      assert.ok(c.aria && c.aria.length > 0, 'every set chip has accessible text');
      assert.equal(c.centerHitsChip, true, 'chip center is tappable');
      assert.ok(c.rect.h >= 48, `set chip touch height >= 48 (${c.rect.h})`);
      assert.ok(c.rect.w >= 44, `set chip touch width >= 44 (${c.rect.w})`);
      assert.ok(c.valRect && c.valRect.w > 0 && c.valRect.h > 0, 'set numbers have visible box');
      assert.ok(c.valOverflow.sw <= c.valOverflow.cw + 1, 'set numbers do not overflow');
      assert.ok(parseFloat(c.valFontSize) >= 13, 'set numbers remain at readable size');
      assert.ok(c.valRect.x >= c.rect.x - 0.5 && c.valRect.right <= c.rect.right + 0.5, 'numbers fit inside chip');
      if (c.hasCheck) {
        assert.equal(c.checkVisible, true, 'check mark is visible');
        assert.ok(c.checkRect.w >= 10 && c.checkRect.h >= 10, 'check mark has visible size');
      }
    }
    // Completed state is visually distinct without relying only on color.
    assert.equal(snap.chips[1].opacity, 1, 'completed chip text is not faded out');
    assert.equal(snap.chips[2].opacity, 1, 'current set keeps full focus');
    assert.ok(parseFloat(snap.chips[3].opacity) < 1, 'pending chip remains recessed');
    assert.notEqual(snap.chips[1].bg, snap.chips[3].bg, 'completed chip background differs from pending');
    assert.notEqual(snap.chips[1].bg, snap.chips[2].bg, 'completed chip background differs from current');
    assert.ok(snap.chips[2].underline, 'current set keeps its focus underline');
    assert.equal(snap.chips[1].underline, null);
    const doneContrast = effectiveChipTextContrast(snap, snap.chips[1]);
    const pendingContrast = effectiveChipTextContrast(snap, snap.chips[3]);
    assert.ok(doneContrast >= 7, `completed set numbers keep high contrast (${doneContrast.toFixed(2)})`);
    assert.ok(pendingContrast >= 4.5, `pending set numbers keep readable contrast (${pendingContrast.toFixed(2)})`);
    assert.ok(snap.docScrollWidth <= width, `no page horizontal overflow at ${width} (${snap.docScrollWidth})`);
    assert.equal(snap.rail.overflowX, 'auto', 'set rail scrolls horizontally instead of squeezing numbers');
    const railScrolled = await evalJS(`(()=>{let rail=document.querySelector('.setRail'),add=document.querySelector('.setAddChip');rail.scrollLeft=rail.scrollWidth;let r=add.getBoundingClientRect();let out={left:+r.left.toFixed(1),right:+r.right.toFixed(1),w:innerWidth,sl:Math.round(rail.scrollLeft),sw:rail.scrollWidth,cw:rail.clientWidth};rail.scrollLeft=0;return out})()`);
    if (snap.rail.sw > snap.rail.cw + 1) {
      assert.ok(railScrolled.sl > 0, 'set rail can scroll to trailing sets');
    }
    assert.ok(railScrolled.left >= -1 && railScrolled.right <= width + 1, 'add-set control reaches viewport when scrolled or fits');
    assert.ok(snap.addChip.rect.h >= 48, 'add set chip keeps 48px touch height');
    assert.equal(snap.cta.text, '完成第 2 组');
    assert.ok(snap.cta.rect.h >= 54, 'primary CTA keeps one-handed height');
    assert.ok(snap.cta.rect.bottom <= height && snap.cta.rect.y >= height * 0.72, 'primary CTA anchored in bottom reach zone');
    assert.equal(snap.cta.centerHits, true, 'primary CTA is unobstructed');
    assert.ok(snap.setRailHead.includes('已完成 1 组') || snap.setRailHead.includes('已完成 1'), 'rail header counts completed formal sets');
    assert.equal(snap.railPrBadges, 0);

    // 4b) Log working set 2 (same load/reps -> no PR): PR and non-PR completed chips must look identical.
    await click('.trainPrimaryBtn');
    await sleep(420);
    snap = await snapshot();
    assert.equal(snap.rest.visible, true);
    assert.equal(snap.rest.prBadge, '', 'second working set did not achieve a PR');
    assert.equal(snap.railPrBadges, 0, 'set rail still has no PR badge during second rest');
    assert.match(snap.chips[2].cls, /\bisDone\b/);
    workEntries = snap.entries.filter((s) => !s.warmup);
    assert.equal(workEntries.length, 2);
    assert.equal(workEntries[0].pr, 'weight');
    assert.equal(workEntries[1].pr, null, 'second working set has no computed PR');
    await click('.restCtrlBtn.skipBtn');
    await sleep(120);
    snap = await snapshot();
    assert.equal(snap.railPrBadges, 0, 'set rail has no PR badge for PR or non-PR completed sets');
    assert.ok(!snap.railText.includes('PR'), 'rail text does not mention PR');
    assert.deepEqual(snap.chips.map((c) => c.hasCheck), [true, true, true, false]);
    assert.deepEqual(snap.chips.map((c) => c.hasTop), [true, true, true, false]);
    assert.deepEqual(snap.chips.map((c) => c.topText), ['热身', '', '', '']);
    assert.match(snap.chips[0].cls, /\bisDone\b/);
    assert.match(snap.chips[1].cls, /\bisDone\b/);
    assert.match(snap.chips[2].cls, /\bisDone\b/);
    assert.doesNotMatch(snap.chips[1].cls, /\bisCurrent\b/);
    assert.doesNotMatch(snap.chips[2].cls, /\bisCurrent\b/);
    assert.match(snap.chips[3].cls, /\bisPending\b/);
    assert.match(snap.chips[3].cls, /\bisCurrent\b/);
    assert.equal(snap.chips[1].aria, '第 1 组，已完成，60kg，8 次');
    assert.equal(snap.chips[2].aria, '第 2 组，已完成，60kg，8 次');
    assert.equal(snap.chips[3].aria, '第 3 组，当前组，60kg，8 次');
    assert.deepEqual(snap.chips.map((c) => c.ariaCurrent), [null, null, null, 'true']);
    for (const i of [1, 2]) {
      assert.ok(!snap.chips[i].aria.includes('PR') && !snap.chips[i].text.includes('PR'), 'completed chip stays free of PR text');
    }
    const visualKeys = ['cls', 'text', 'topText', 'hasTop', 'hasCheck', 'opacity', 'bg', 'boxShadow', 'valColor', 'valFontSize', 'checkVisible'];
    for (const key of visualKeys) {
      assert.deepEqual(snap.chips[1][key], snap.chips[2][key], `PR and non-PR completed chips share ${key}`);
    }
    for (const key of ['w', 'h']) {
      assert.equal(snap.chips[1].rect[key], snap.chips[2].rect[key], `PR and non-PR completed chips share chip rect ${key}`);
      assert.equal(snap.chips[1].valRect[key], snap.chips[2].valRect[key], `PR and non-PR completed chips share value rect ${key}`);
      assert.equal(snap.chips[1].checkRect[key], snap.chips[2].checkRect[key], `PR and non-PR completed chips share check rect ${key}`);
    }
    assert.ok(effectiveChipTextContrast(snap, snap.chips[2]) >= 7, 'non-PR completed numbers keep high contrast');
    assert.ok(snap.docScrollWidth <= width, 'no page horizontal overflow with PR/non-PR completed chips');
    assert.equal(snap.cta.text, '完成第 3 组');
    assert.ok(snap.setRailHead.includes('已完成 2 组'));
    await screenshot(`${tag}-03-pr-nonpr-current-pending.png`);

    // 5) Select completed set 1 -> current focus + edit state; update weight.
    await click('.setChip[data-v="1"]');
    await sleep(100);
    snap = await snapshot();
    assert.match(snap.chips[1].cls, /\bisDone\b/);
    assert.match(snap.chips[1].cls, /\bisCurrent\b/);
    assert.equal(snap.chips[1].ariaCurrent, 'true');
    assert.match(snap.chips[1].aria, /^第 1 组，已完成，当前组，60kg，8 次$/);
    assert.ok(snap.chips[1].underline, 'selected completed set keeps current focus underline');
    assert.equal(snap.chips[1].hasCheck, true, 'selected completed set keeps check mark');
    assert.equal(snap.cta.text, '更新第 1 组');
    assert.equal(snap.railPrBadges, 0, 'selected completed set still shows no PR badge in rail');
    await click('.heroMetricRow [data-a="adjust"][data-v="w+"]');
    await sleep(80);
    const editedHero = await evalJS(`document.querySelector('#heroWeightTrigger .heroWeightNum').textContent.trim()`);
    assert.equal(editedHero, '62.5');
    await click('.trainPrimaryBtn');
    await sleep(150);
    snap = await snapshot();
    assert.equal(snap.chips[1].valText, '62.5kg×8');
    assert.equal(snap.chips[1].aria, '第 1 组，已完成，当前组，62.5kg，8 次');
    assert.match(snap.chips[1].cls, /\bisDone\b/);
    assert.equal(snap.rest.visible, false, 'editing a completed set does not start rest');
    const logged = snap.entries.find((s) => s.w === 62.5 && !s.warmup && s.r === 8);
    assert.ok(logged, 'edited completed set persisted in draft entries');
    assert.equal(logged.pr, 'weight', 'edited heavier set keeps computed PR data even though rail hides PR');
    assert.equal(snap.entries.length, 3, 'editing updates existing entry instead of adding duplicate');
    assert.equal(snap.railPrBadges, 0);
    assert.ok(!snap.railText.includes('PR'));
    await screenshot(`${tag}-04-edit-done-current.png`);

    // 6) Back to pending set 3, log it, then undo via CTA.
    await click('.setChip[data-v="3"]');
    await sleep(100);
    snap = await snapshot();
    assert.equal(snap.chips[1].hasCheck, true);
    assert.equal(snap.chips[2].hasCheck, true);
    assert.doesNotMatch(snap.chips[1].cls, /\bisCurrent\b/);
    assert.doesNotMatch(snap.chips[2].cls, /\bisCurrent\b/);
    assert.equal(snap.chips[3].ariaCurrent, 'true');
    assert.equal(snap.cta.text, '完成第 3 组');
    await click('.trainPrimaryBtn');
    await sleep(420);
    snap = await snapshot();
    assert.equal(snap.rest.visible, true, 'new set opens rest countdown');
    assert.match(snap.rest.clock, /^\d{2}:\d{2}$/);
    assert.equal(snap.rest.prBadge, '');
    assert.match(snap.chips[3].cls, /\bisDone\b/);
    assert.equal(snap.entries.length, 4);
    assert.equal(snap.undoState, true);
    assert.ok(snap.undo && snap.undo.text.includes('撤销本组'));
    assert.equal(snap.railPrBadges, 0);
    await click('.trainCtaInner [data-a="undo"]');
    await sleep(150);
    snap = await snapshot();
    assert.equal(snap.undoState, false);
    assert.equal(snap.rest.visible, false);
    assert.equal(snap.entries.length, 3, 'undo removes newly logged set only');
    assert.equal(snap.chips[1].valText, '62.5kg×8', 'earlier edit survives undo of later set');
    assert.equal(snap.chips[1].hasCheck, true);
    assert.equal(snap.chips[2].valText, '60kg×8');
    assert.equal(snap.chips[2].hasCheck, true);
    assert.equal(snap.chips[2].aria, '第 2 组，已完成，60kg，8 次');
    assert.match(snap.chips[3].cls, /\bisPending\b/);
    assert.match(snap.chips[3].cls, /\bisCurrent\b/);
    assert.equal(snap.chips[3].hasCheck, false);
    assert.equal(snap.chips[3].aria, '第 3 组，当前组，60kg，8 次');
    assert.equal(snap.railPrBadges, 0);
    assert.ok(!snap.railText.includes('PR'));
    await screenshot(`${tag}-05-after-undo.png`);

    // 7) Persistence check in isolated storage and no network writes.
    const persisted = await evalJS(`(()=>{let raw=JSON.parse(localStorage.getItem(storageKey));let sp=raw.blank;let d=sp.draft;return {keys:Object.keys(localStorage),mode:raw.mode,entries:Object.values(d.entries).flat().map(s=>({w:s.w,r:s.r,warmup:!!s.warmup,pr:s.pr||null})),pages:location.href}})()`);
    assert.deepEqual(persisted.keys, ['training.journal.private-preview']);
    assert.equal(persisted.mode, 'blank');
    assert.equal(persisted.entries.length, 3);
    assert.ok(persisted.entries.some((s) => s.w === 62.5 && !s.warmup));
    assert.deepEqual(persisted.entries.filter((s) => !s.warmup).map((s) => s.pr), ['weight', null], 'PR metadata persisted for PR set only');
    assert.equal(persisted.pages.includes('preview=private'), true, 'isolated preview entry remains active');

    // 8) Summary and history still show system PR while the bottom set rail stays uniform.
    await click('.trainTopActions [data-a="finish"]');
    await sleep(100);
    await click('#dlg [data-a="done"]');
    await sleep(250);
    const afterFinish = await evalJS(`(()=>{let rows=[...document.querySelectorAll('.prEditorial .prItemRow')].map(r=>r.textContent.trim());return {page,prRows:rows,prBadgeCount:document.querySelectorAll('.prEditorial .prBadge').length}})()`);
    assert.equal(afterFinish.page, 'summary');
    assert.equal(afterFinish.prBadgeCount, 1, 'summary PR editorial still highlights the achieved PR');
    assert.ok(afterFinish.prRows.some((t) => t.includes('PR 最重') && t.includes('62.5 kg × 8 次')), 'summary PR row keeps edited PR load');
    const historyCheck = await evalJS(`(()=>{
      openHistoryDrawer('barbell_bench_press','杠铃卧推');
      let dlg=document.querySelector('#dlg');
      let rows=[...dlg.querySelectorAll('.histSetRow')].map(r=>({text:r.textContent.trim(),badges:[...r.querySelectorAll('.prBadge')].map(b=>b.textContent.trim())}));
      let open=dlg.open;dlg.close();
      let raw=JSON.parse(localStorage.getItem(storageKey));
      let sess=raw.blank.days[today()].sessions.find(s=>!String(s.id).startsWith('seed-'));
      return {open,rows,savedSets:sess.sets.map(s=>({warmup:!!s.warmup,w:s.w,r:s.r,pr:s.pr||null}))};
    })()`);
    assert.equal(historyCheck.open, true);
    assert.equal(historyCheck.rows.length, 4, 'history shows current warmup plus two working sets and prior seed set');
    const histPrRows = historyCheck.rows.filter((r) => r.badges.length);
    assert.equal(histPrRows.length, 1, 'history shows PR badge only on the PR set');
    assert.deepEqual(histPrRows[0].badges, ['PR 最重']);
    assert.ok(histPrRows[0].text.includes('62.5 kg × 8 次'));
    assert.deepEqual(historyCheck.savedSets.filter((s) => !s.warmup).map((s) => s.pr), ['weight', null], 'saved session keeps PR calculation');

    const external = requests.filter((r) => !r.url.startsWith(base) && !r.url.startsWith('data:') && !r.url.startsWith('blob:'));
    assert.deepEqual(external, [], 'no external network traffic');
    const writes = requests.filter((r) => r.method !== 'GET');
    assert.deepEqual(writes, [], 'no network writes during walkthrough');
    assert.deepEqual(pageErrors, [], 'no page runtime errors');

    results.push({
      width, height,
      doneContrast: +doneContrast.toFixed(2),
      pendingContrast: +pendingContrast.toFixed(2),
      clocks: [firstClock, secondClock],
      railPrBadges: snap.railPrBadges,
      prShownInRest: true,
      prShownInSummary: true,
      prShownInHistory: true,
      finalAria: snap.chips.map((c) => c.aria),
    });
    console.log(`ok - ${width}x${height} PR/non-PR completed chips uniform, warmup/current/pending/edit/undo/rest/history walkthrough`);
  }

  console.log('summary', JSON.stringify(results));
  console.log('ok - 360/390 completed set visual, accessibility, edit, undo, rest countdown, isolated storage');
} finally {
  try { cdp?.close(); } catch {}
  try { browserProc?.kill(); } catch {}
  try { server?.close(); } catch {}
  await sleep(250);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

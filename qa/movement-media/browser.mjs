import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const evidenceDir = path.join(repoRoot, 'qa', 'movement-media', 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

const browserPath = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean).find((p) => fs.existsSync(p));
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

async function waitFor(fn, label, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(60);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

function killTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {}
}

function readEnvKey(envFile) {
  const text = fs.readFileSync(envFile, 'utf8');
  const line = text.split(/\r?\n/).find((l) => /^\s*SYNC_ACCESS_KEY\s*=/.test(l));
  assert.ok(line, 'SYNC_ACCESS_KEY missing');
  return line.slice(line.indexOf('=') + 1).trim();
}

// Valid 1x1 orange PNG for real browser <img> decoding
const SAMPLE_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
// Minimal MP4 ftyp+moov header bytes for file upload & blob URL stream verification
const SAMPLE_MP4_BYTES = Buffer.concat([
  Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'),
  Buffer.from('000000086d646174', 'hex'),
  Buffer.alloc(1024, 0x11),
]);

async function startMockWebhook() {
  const requests = [];
  const token = crypto.randomBytes(8).toString('hex');
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = JSON.parse(raw); } catch {}
    requests.push({ method: req.method, body, raw });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/hook/${token}`,
    requests,
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
}

async function startRealServer(dataDir, webhookUrl) {
  await fsp.mkdir(dataDir, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const envFile = path.join(dataDir, 'server.env');
  const child = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ORCA_WEBHOOK_URL: '',
      WORKOUT_DONE_WEBHOOK_URL: webhookUrl,
      SYNC_ACCESS_KEY: '',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      ENV_FILE: envFile,
      SNAPSHOT_SOURCE_FILE: path.join(dataDir, 'sync-state.json'),
      DESKTOP_SANDBOX_DIR: path.join(dataDir, 'desktop-sandbox'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let logs = '';
  child.stdout.on('data', (c) => (logs += c.toString('utf8')));
  child.stderr.on('data', (c) => (logs += c.toString('utf8')));
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`server exited (${child.exitCode}): ${logs}`);
    try { const r = await fetch(`${base}/api/health`); return r.ok; } catch { return false; }
  }, 'real server health', 15000);
  return {
    base,
    dataDir,
    key: readEnvKey(envFile),
    async stop() {
      if (child.exitCode !== null) return;
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await Promise.race([exited, sleep(2000)]);
    },
  };
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        msg.error ? entry.reject(new Error(msg.error.message || JSON.stringify(msg.error))) : entry.resolve(msg.result);
        return;
      }
      if (msg.method) for (const fn of this.handlers.get(msg.method) || []) fn(msg.params);
    });
    ws.addEventListener('close', () => {
      for (const e of this.pending.values()) e.reject(new Error('CDP closed'));
      this.pending.clear();
    });
  }
  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new CDP(ws)), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP ws error')), { once: true });
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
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

async function launchBrowser() {
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-movement-media-browser-'));
  const proc = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--no-first-run',
    '--no-default-browser-check', '--hide-scrollbars',
    '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank',
  ], { stdio: 'ignore' });
  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    return r.ok ? r.json() : null;
  }, 'browser debug endpoint', 20000);
  const target = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    return (await r.json()).find((p) => p.type === 'page');
  }, 'browser page target', 10000);
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');
  await cdp.send('Network.enable');
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l',
  });
  const pageErrors = [];
  cdp.on('Runtime.exceptionThrown', (p) => {
    pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'page error');
  });

  const evalJS = async (expression) => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval failed') + '\n' + expression.slice(0, 260));
    }
    return res.result.value;
  };
  const setVp = async (w, h) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: true, screenWidth: w, screenHeight: h });
    await sleep(120);
  };
  const waitExpr = (expr, label, timeoutMs = 12000) => waitFor(async () => evalJS(`Boolean(${expr})`), label, timeoutMs);
  const clickAt = async (x, y) => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const clickEl = async (selector, label) => {
    await waitFor(async () => evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      if(!el)return false;
      el.scrollIntoView({block:'center',inline:'nearest'});
      const b=el.getBoundingClientRect();
      return b.width>1&&b.height>1;
    })()`), label || selector, 10000);
    await sleep(45);
    const pt = await evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      let b=el.getBoundingClientRect();
      let at=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);
      if(at&&at.closest('#feedbackFab')){window.scrollBy(0,90);b=el.getBoundingClientRect();}
      return {x:b.left+b.width/2,y:b.top+b.height/2};
    })()`);
    await clickAt(pt.x, pt.y);
    await sleep(100);
  };
  const setInputFiles = async (selector, files) => {
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const node = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
    assert.ok(node && node.nodeId > 0, `file input ${selector} found`);
    await cdp.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files });
  };
  const screenshot = async (name) => {
    await evalJS(`(()=>{const l=document.querySelector('#live');if(l)l.innerHTML='';return true})()`);
    await sleep(80);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const buf = Buffer.from(shot.data, 'base64');
    assert.ok(buf.length > 2000, `screenshot ${name} non-empty`);
    fs.writeFileSync(path.join(evidenceDir, name), buf);
    console.log(`ok - screenshot ${name} (${buf.length} bytes)`);
  };
  return {
    cdp, evalJS, setVp, waitExpr, clickEl, setInputFiles, screenshot, pageErrors,
    async close() {
      cdp.close();
      killTree(proc);
      await sleep(220);
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-movement-media-e2e-'));
const dataDir = path.join(tmpRoot, 'private');
const samplePhotoPath = path.join(tmpRoot, 'bench-form.png');
const sampleVideoPath = path.join(tmpRoot, 'bench-set1.mp4');
const sampleSuppPath = path.join(tmpRoot, 'history-extra.png');
fs.writeFileSync(samplePhotoPath, SAMPLE_PNG_BYTES);
fs.writeFileSync(sampleVideoPath, SAMPLE_MP4_BYTES);
fs.writeFileSync(sampleSuppPath, SAMPLE_PNG_BYTES);

const mock = await startMockWebhook();
const srv = await startRealServer(dataDir, mock.url);
const browser = await launchBrowser();

async function checkHitAndContrast(selector, label) {
  const info = await browser.evalJS(`(()=>{
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const parseRgb = s => {
      const m = String(s||'').match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([0-9.]+))?\\)/);
      if (!m) return null;
      return { r:+m[1], g:+m[2], b:+m[3], a:m[4]==null?1:+m[4] };
    };
    const composite = (fg, bg) => ({
      r: fg.r*fg.a + bg.r*(1-fg.a),
      g: fg.g*fg.a + bg.g*(1-fg.a),
      b: fg.b*fg.a + bg.b*(1-fg.a),
      a: 1
    });
    const effectiveBg = node => {
      const layers = [];
      let cur = node;
      while (cur && cur.nodeType === 1) {
        const c = parseRgb(getComputedStyle(cur).backgroundColor);
        if (c && c.a > 0) layers.push(c);
        cur = cur.parentElement;
      }
      let out = { r:11, g:13, b:15, a:1 };
      for (let i = layers.length - 1; i >= 0; i--) out = composite(layers[i], out);
      return out;
    };
    const lum = c => {
      const f = v => { const n = v/255; return n <= 0.03928 ? n/12.92 : Math.pow((n+0.055)/1.055, 2.4); };
      return 0.2126*f(c.r) + 0.7152*f(c.g) + 0.0722*f(c.b);
    };
    const fg = parseRgb(cs.color) || { r:244, g:246, b:248, a:1 };
    const bg = effectiveBg(el);
    const l1 = Math.max(lum(fg), lum(bg)), l2 = Math.min(lum(fg), lum(bg));
    const contrast = +(((l1 + 0.05) / (l2 + 0.05)).toFixed(2));
    return { w: +r.width.toFixed(1), h: +r.height.toFixed(1), contrast };
  })()`);
  assert.ok(info, `${label} exists`);
  assert.ok(info.w >= 44 && info.h >= 44, `${label} hit target >=44x44 (got ${info.w}x${info.h})`);
  assert.ok(info.contrast >= 4.5, `${label} contrast >=4.5:1 (got ${info.contrast})`);
  return info;
}

try {
  // 1. Open mobile self-host app, connect access key, start workout
  await browser.setVp(360, 475);
  await browser.cdp.send('Page.navigate', { url: `${srv.base}/preview/index.html` });
  await browser.waitExpr(`document.readyState==='complete' && typeof render==='function'`, 'app boot');
  await browser.evalJS(`(()=>{
    localStorage.setItem('training.selfhost.key.v1', ${JSON.stringify(srv.key)});
    db.mode='blank'; db.guided=true; db.realStarted=true;
    db.blank=normalizeSpace(null,false); db.demo=null;
    db.blank.plans[0]=[
      ['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench'],
      ['上斜哑铃卧推','胸',3,10,'incline_dumbbell_press','slot-incline']
    ];
    db.blank.order=[0,1,2,3]; db.blank.pos=0; db.blank.override=null; db.blank.draft=null;
    db.blank.settings={...(db.blank.settings||{}), feiCompanion:true};
    saveLocalOnly();
    initSelfHostSync();
    page='home'; selected=today(); render();
    return true;
  })()`);
  await browser.waitExpr(`syncInitialPullDone`, 'sync initial pull done');

  await browser.clickEl('.homeStartBtn', 'start workout');
  await browser.waitExpr(`page==='train'`, 'train page active');
  await browser.clickEl('[data-a="skipWarmup"]', 'skip warmup');
  await sleep(160);

  // Verify Train camera button hit target, contrast, and zero overflow
  await checkHitAndContrast('#trainMediaBtn', '#trainMediaBtn');
  const trainOverflow360 = await browser.evalJS(`document.documentElement.scrollWidth <= window.innerWidth + 1`);
  assert.equal(trainOverflow360, true, '360x475 train zero horizontal overflow');
  await browser.screenshot('train-camera-360x475.png');

  // Also capture 320x568 train view
  await browser.setVp(320, 568);
  await sleep(150);
  await checkHitAndContrast('#trainMediaBtn', '#trainMediaBtn@320');
  assert.equal(await browser.evalJS(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true, '320x568 train zero overflow');
  await browser.screenshot('train-camera-320x568.png');

  // Return to 360x475 and open movement media sheet from Train
  await browser.setVp(360, 475);
  await sleep(120);
  await browser.clickEl('#trainMediaBtn', 'open movement media sheet');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#movementMediaSheet')`, 'movement media sheet open');

  const sheetAttrs = await browser.evalJS(`({
    labelledBy: $('#dlg').getAttribute('aria-labelledby'),
    titleId: !!document.querySelector('#sheetTitle'),
    videoAccept: $('#mediaInputVideo')?.getAttribute('accept'),
    videoCapture: $('#mediaInputVideo')?.getAttribute('capture'),
    photoAccept: $('#mediaInputPhoto')?.getAttribute('accept'),
    photoCapture: $('#mediaInputPhoto')?.getAttribute('capture'),
    albumAccept: $('#mediaInputAlbum')?.getAttribute('accept'),
    albumMultiple: $('#mediaInputAlbum')?.hasAttribute('multiple'),
  })`);
  assert.equal(sheetAttrs.labelledBy, 'sheetTitle');
  assert.equal(sheetAttrs.titleId, true);
  assert.equal(sheetAttrs.videoAccept, 'video/*');
  assert.equal(sheetAttrs.videoCapture, 'environment');
  assert.equal(sheetAttrs.photoAccept, 'image/*');
  assert.equal(sheetAttrs.photoCapture, 'environment');
  assert.equal(sheetAttrs.albumAccept, 'video/*,image/*');
  assert.equal(sheetAttrs.albumMultiple, true);

  await checkHitAndContrast('#mediaCameraVideoBtn', '#mediaCameraVideoBtn');
  await checkHitAndContrast('#mediaCameraPhotoBtn', '#mediaCameraPhotoBtn');
  await checkHitAndContrast('#mediaAlbumBtn', '#mediaAlbumBtn');

  // Enter movement note and upload photo + video (v29: selecting files immediately enqueues to background & closes sheet)
  await browser.evalJS(`(()=>{
    const inp = $('#mediaNoteInput');
    inp.value = '底部感觉略晃，下次注意沉肩';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await browser.setInputFiles('#mediaInputPhoto', [samplePhotoPath]);
  await browser.waitExpr(`!$('#dlg').open`, 'photo upload auto-closed media sheet');
  await browser.waitExpr(`(S().draft?.media||[]).length === 1 && !window.__fitnessMediaUploadQueue().hasActive`, 'photo uploaded in background to draft.media');

  await browser.clickEl('#trainMediaBtn', 'reopen movement media sheet for video upload & photo preview');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('.mediaPreviewImg[src^="blob:"]')`, 'photo blob preview rendered');

  await browser.setInputFiles('#mediaInputAlbum', [sampleVideoPath]);
  await browser.waitExpr(`!$('#dlg').open`, 'video upload auto-closed media sheet');
  await browser.waitExpr(`(S().draft?.media||[]).length === 2 && !window.__fitnessMediaUploadQueue().hasActive`, 'video uploaded in background to draft.media');

  await browser.clickEl('#trainMediaBtn', 'reopen movement media sheet for video preview');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#movementMediaSheet')`, 'media sheet reopened');

  // Expand video player preview and verify blob: src without leaking access key
  await browser.clickEl('.mediaPlayBtn', 'open video preview');
  await browser.waitExpr(`!!document.querySelector('.mediaPreviewVideo[src^="blob:"]')`, 'video player blob src rendered');
  const leakCheck = await browser.evalJS(`(()=>{
    const key = localStorage.getItem('training.selfhost.key.v1') || '';
    const html = $('#dlg').innerHTML;
    const journal = localStorage.getItem('training.journal.v1') || '';
    return {
      keyInDlg: key ? html.includes(key) : false,
      base64InJournal: journal.includes('data:image') || journal.includes('data:video'),
      imgSrc: document.querySelector('.mediaPreviewImg')?.getAttribute('src') || '',
      vidSrc: document.querySelector('.mediaPreviewVideo')?.getAttribute('src') || '',
    };
  })()`);
  assert.equal(leakCheck.keyInDlg, false, 'access key must never appear in media sheet DOM/URLs');
  assert.equal(leakCheck.base64InJournal, false, 'raw media bytes/base64 must never enter localStorage');
  assert.ok(leakCheck.imgSrc.startsWith('blob:'));
  assert.ok(leakCheck.vidSrc.startsWith('blob:'));
  await browser.screenshot('media-sheet-360x475.png');

  // Close sheet -> verify #trainMediaBtn badge shows 2
  await browser.clickEl('#dlg [data-a="close"]', 'close media sheet');
  await browser.waitExpr(`!$('#dlg').open`, 'media sheet closed');
  const trainBadge = await browser.evalJS(`document.querySelector('#trainMediaBtn .mediaCountBadge')?.textContent`);
  assert.equal(trainBadge, '2', 'train camera badge displays 2');

  // 2. Log set -> enter Breathing Rest, verify #restMediaBtn & spinning Fei img stability
  await browser.clickEl('.trainPrimaryBtn[data-a="log"]', 'log formal set to enter rest');
  await browser.waitExpr(`!!document.querySelector('#restbox') && !!document.querySelector('#restMediaBtn')`, 'breathing rest active');
  await sleep(160);
  await checkHitAndContrast('#restMediaBtn', '#restMediaBtn');
  assert.equal(await browser.evalJS(`document.querySelector('#restMediaBtn .mediaCountBadge')?.textContent`), '2');
  await browser.screenshot('rest-camera-360x475.png');

  // Verify opening and closing media sheet during rest does NOT interrupt countdown and does NOT recreate spinning Fei <img>
  const restBefore = await browser.evalJS(`(()=>{
    window.__qaFeiRestImg = document.querySelector('.fei-rest-spin-img');
    return {
      hasImg: !!window.__qaFeiRestImg,
      deadline: S().draft?.deadline || 0,
      clock: document.querySelector('#clock')?.textContent || ''
    };
  })()`);
  assert.equal(restBefore.hasImg, true, 'spinning Fei GIF img present during rest');
  assert.ok(restBefore.deadline > Date.now(), 'rest timer active');

  await browser.clickEl('#restMediaBtn', 'open media sheet during rest');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#movementMediaSheet')`, 'media sheet open during rest');
  await sleep(1100);
  await browser.clickEl('#dlg [data-a="close"]', 'close media sheet during rest');
  await browser.waitExpr(`!$('#dlg').open`, 'media sheet closed during rest');
  const restAfter = await browser.evalJS(`({
    sameImgNode: document.querySelector('.fei-rest-spin-img') === window.__qaFeiRestImg,
    deadlineSame: (S().draft?.deadline || 0) === ${restBefore.deadline},
    clock: document.querySelector('#clock')?.textContent || ''
  })`);
  assert.equal(restAfter.sameImgNode, true, 'opening/closing media sheet in rest must NOT recreate spinning Fei <img>');
  assert.equal(restAfter.deadlineSame, true, 'opening/closing media sheet in rest must NOT interrupt countdown');
  assert.notEqual(restAfter.clock, restBefore.clock, 'rest clock kept ticking while sheet was open');

  // 2b. Check 200% large text PR Rest at 320x568 with #restMediaBtn -> zero overlap!
  await browser.setVp(320, 568);
  await browser.evalJS(`(()=>{
    document.documentElement.style.fontSize = '200%';
    document.documentElement.classList.add('largeText');
    const s = activeRest(S().draft);
    if (s) s.pr = 'weight';
    feiCelebrateUntil = Date.now() + 8000;
    feiCelebratePR = true;
    render();
    return true;
  })()`);
  await sleep(180);
  const largeRestAudit = await browser.evalJS(`(()=>{
    const mediaBtn = document.querySelector('#restMediaBtn')?.getBoundingClientRect();
    const listBtn = document.querySelector('#trainChecklistTopBtn')?.getBoundingClientRect();
    const skipBtn = document.querySelector('.trainRestPreviewBtn')?.getBoundingClientRect();
    const undoBtn = document.querySelector('.undoBtn')?.getBoundingClientRect();
    const hitOverlap = (a, b) => !!(a && b && !(a.right <= b.left + 1 || a.left >= b.right - 1 || a.bottom <= b.top + 1 || a.top >= b.bottom - 1));
    return {
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      mediaVsList: hitOverlap(mediaBtn, listBtn),
      undoVsSkip: hitOverlap(undoBtn, skipBtn),
      mediaHit: mediaBtn ? { w: +mediaBtn.width.toFixed(1), h: +mediaBtn.height.toFixed(1) } : null
    };
  })()`);
  assert.equal(largeRestAudit.overflowX, false, '200% 320x568 PR rest zero horizontal overflow');
  assert.equal(largeRestAudit.mediaVsList, false, '200% 320x568 PR rest #restMediaBtn does not overlap checklist button');
  assert.equal(largeRestAudit.undoVsSkip, false, '200% 320x568 PR rest undo does not overlap skip button');
  assert.ok(largeRestAudit.mediaHit.w >= 44 && largeRestAudit.mediaHit.h >= 44);
  await browser.screenshot('rest-pr-200-320x568.png');

  // Restore 100% text & 360x475
  await browser.evalJS(`(()=>{
    document.documentElement.style.fontSize = '';
    document.documentElement.classList.remove('largeText');
    feiCelebrateUntil = 0; feiCelebratePR = false;
    render();
    return true;
  })()`);
  await browser.setVp(360, 475);
  await sleep(120);

  // 3. Finish workout -> verify Summary media row & Webhook received mediaItems
  await browser.evalJS(`handle('finish'); handle('done'); true`);
  await browser.waitExpr(`page==='summary' && !!document.querySelector('#summaryMediaRow')`, 'summary page with media row');
  await sleep(160);
  await checkHitAndContrast('#summaryMediaBtn', '#summaryMediaBtn');
  const summaryText = await browser.evalJS(`document.querySelector('#summaryMediaRow').innerText`);
  assert.ok(summaryText.includes('2 份'), `summary media row shows 2 items (got: ${summaryText})`);
  await browser.evalJS(`window.scrollTo(0, 120); true`);
  await sleep(80);
  await browser.screenshot('summary-media-360x475.png');

  // Wait for real self-host sync push to fire workout_completed webhook
  await browser.evalJS(`pushSelfHostState('qa-manual'); true`);
  await waitFor(() => mock.requests.length >= 1, 'real server workout_completed webhook', 15000);
  const webhookPayload = mock.requests[0].body;
  assert.equal(webhookPayload.event, 'workout_completed');
  assert.equal(webhookPayload.mediaCount, 2, 'webhook received both uploaded movement media items');
  assert.equal(webhookPayload.mediaItems.length, 2);
  assert.ok(webhookPayload.mediaItems.some((m) => m.kind === 'image' && m.note === '底部感觉略晃，下次注意沉肩'));
  assert.ok(webhookPayload.mediaItems.some((m) => m.kind === 'video'));
  console.log('PASS [e2e:webhook] workout_completed received 2 verified movement media items');

  // 4. History page: view media entry, capture screenshot, supplement upload, delete item & verify tombstone
  await browser.evalJS(`recordTab='history'; go('history'); true`);
  await browser.waitExpr(`page==='history' && !!document.querySelector('.sessionMediaBtn')`, 'history page with sessionMediaBtn');
  await sleep(160);
  await checkHitAndContrast('.sessionMediaBtn', '.sessionMediaBtn');
  assert.ok((await browser.evalJS(`document.querySelector('.sessionMediaBtn').innerText`)).includes('动作素材 (2)'));
  await browser.evalJS(`document.querySelector('.sessionBlock')?.scrollIntoView({ block: 'center' }); true`);
  await sleep(80);
  await browser.screenshot('history-media-360x475.png');

  await browser.clickEl('.sessionMediaBtn', 'open history media sheet');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#movementMediaSheet')`, 'history media sheet open');
  await browser.setInputFiles('#mediaInputPhoto', [sampleSuppPath]);
  await browser.waitExpr(`!$('#dlg').open`, 'history photo upload auto-closed sheet');
  await browser.waitExpr(`!window.__fitnessMediaUploadQueue().hasActive && (sessions(selected)[0]?.media||[]).length === 3`, 'history supplemental photo uploaded in background');
  await browser.clickEl('.sessionMediaBtn', 'reopen history media sheet to inspect & delete');
  await browser.waitExpr(`$('#dlg').open && document.querySelectorAll('#mediaItemsList .mediaItemCard').length === 3`, 'history supplemental photo rendered in sheet');
  await checkHitAndContrast('.mediaDelBtn', '.mediaDelBtn');
  await browser.clickEl('.mediaDelBtn', 'delete one media item from history');
  await browser.waitExpr(`document.querySelectorAll('#mediaItemsList .mediaItemCard').length === 2`, 'media item deleted');
  const tombstoneCnt = await browser.evalJS(`(S().deletedMediaIds||[]).length`);
  assert.ok(tombstoneCnt >= 1, 'deletedMediaIds tombstone recorded');
  await browser.clickEl('#dlg [data-a="close"]', 'close history media sheet');

  // 5. Desktop sandbox isolation & graceful degradation
  await browser.setVp(390, 844);
  await browser.cdp.send('Page.navigate', { url: `${srv.base}/desktop` });
  await browser.waitExpr(`document.readyState==='complete' && typeof isDesktopSandbox==='function' && isDesktopSandbox()===true`, 'desktop sandbox loaded');
  await browser.evalJS(`(()=>{
    db.blank = normalizeSpace(null, false);
    newDraft(0, today(), false);
    return true;
  })()`);
  await browser.waitExpr(`page==='train' && !!document.querySelector('#trainMediaBtn')`, 'desktop train view');
  await browser.clickEl('#trainMediaBtn', 'open media sheet in desktop sandbox');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#mediaUnavailableNotice')`, 'desktop graceful notice shown');
  const desktopNotice = await browser.evalJS(`({
    notice: document.querySelector('#mediaUnavailableNotice')?.innerText || '',
    hasUploadBtn: !!document.querySelector('#mediaCameraVideoBtn')
  })`);
  assert.ok(desktopNotice.notice.includes('仅在已连接自托管同步的手机端可用'));
  assert.equal(desktopNotice.hasUploadBtn, false, 'desktop sandbox disables media upload controls');
  await browser.clickEl('#dlg [data-a="close"]', 'close desktop media sheet');

  assert.equal(browser.pageErrors.length, 0, `zero page runtime errors (got: ${browser.pageErrors.join(' | ')})`);
  console.log('ALL PASS (movement-media browser e2e + 7 screenshots verified)');
} finally {
  await browser.close();
  await srv.stop();
  await mock.close().catch(() => {});
  await fsp.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}

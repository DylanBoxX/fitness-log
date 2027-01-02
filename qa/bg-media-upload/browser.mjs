import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const evidenceDir = path.join(repoRoot, 'qa', 'bg-media-upload', 'evidence');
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

const SAMPLE_MP4_BYTES = Buffer.concat([
  Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'),
  Buffer.from('000000086d646174', 'hex'),
  Buffer.alloc(32768, 0x22),
]);

async function startIsolatedServer(dataDir) {
  await fsp.mkdir(dataDir, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const envFile = path.join(dataDir, 'server.env');
  const child = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ORCA_WEBHOOK_URL: '',
      WORKOUT_DONE_WEBHOOK_URL: '',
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
  }, 'isolated server health', 15000);
  return {
    port,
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

/**
 * Controllable proxy in front of the real server.mjs so POST /api/media can simulate
 * realistic slow 2-3s uploads (plus deterministic release gate) and 500 failure -> retry,
 * while all real storage/auth/state sync runs through server.mjs.
 */
async function startMediaProxy(upstreamPort) {
  let mode = 'normal'; // 'normal' | 'hold' | 'fail500Once'
  let holdResolvers = [];
  let mediaPostCount = 0;

  const server = http.createServer((req, res) => {
    const isMediaPost = req.method === 'POST' && req.url && req.url.split('?')[0] === '/api/media';
    if (isMediaPost) {
      mediaPostCount += 1;
      const chunks = [];
      let aborted = false;
      req.on('aborted', () => { aborted = true; });
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        if (aborted) return;
        const body = Buffer.concat(chunks);
        if (mode === 'fail500Once') {
          mode = 'normal';
          await sleep(180);
          if (aborted || res.writableEnded) return;
          const payload = JSON.stringify({ ok: false, error: 'Simulated temporary 500 error' });
          res.writeHead(500, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(payload),
          });
          res.end(payload);
          return;
        }
        if (mode === 'hold') {
          // Wait at least 2000ms OR until release() is called (whichever is later, so real slow upload is exercised)
          const minDelay = sleep(2000);
          const gate = new Promise((resolve) => holdResolvers.push(resolve));
          await Promise.all([minDelay, gate]);
          if (aborted || res.writableEnded) return;
        }
        const upReq = http.request(
          {
            hostname: '127.0.0.1',
            port: upstreamPort,
            path: req.url,
            method: req.method,
            headers: { ...req.headers, host: `127.0.0.1:${upstreamPort}`, 'content-length': String(body.length) },
          },
          (upRes) => {
            if (aborted || res.writableEnded) { upRes.resume(); return; }
            res.writeHead(upRes.statusCode || 502, upRes.headers);
            upRes.pipe(res);
          }
        );
        upReq.on('error', () => {
          if (!res.writableEnded) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end('{"ok":false,"error":"upstream error"}');
          }
        });
        upReq.end(body);
      });
      return;
    }

    const upReq = http.request(
      {
        hostname: '127.0.0.1',
        port: upstreamPort,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: `127.0.0.1:${upstreamPort}` },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      }
    );
    upReq.on('error', () => {
      if (!res.writableEnded) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end('{"ok":false,"error":"upstream error"}');
      }
    });
    req.pipe(upReq);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    setMode(next) { mode = next; },
    releaseAll() {
      const list = holdResolvers.splice(0);
      for (const fn of list) fn();
    },
    getMediaPostCount: () => mediaPostCount,
    async close() {
      this.releaseAll();
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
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
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-bg-media-upload-browser-'));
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
    await sleep(140);
  };
  const waitExpr = (expr, label, timeoutMs = 15000) => waitFor(async () => evalJS(`Boolean(${expr})`), label, timeoutMs);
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
    await sleep(50);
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

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-bg-media-e2e-'));
const dataDir = path.join(tmpRoot, 'private');
const slowVideoPath = path.join(tmpRoot, 'bench-slow-set1.mp4');
const retryVideoPath = path.join(tmpRoot, 'bench-retry-clip.mp4');
const layoutVideoPath = path.join(tmpRoot, 'layout-check.mp4');
fs.writeFileSync(slowVideoPath, SAMPLE_MP4_BYTES);
fs.writeFileSync(retryVideoPath, SAMPLE_MP4_BYTES);
fs.writeFileSync(layoutVideoPath, SAMPLE_MP4_BYTES);

const srv = await startIsolatedServer(dataDir);
const proxy = await startMediaProxy(srv.port);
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
      return 0.2126*f(c.r) + 0.7152*f(c.g) + 0.722*0 + 0.0722*f(c.b);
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

async function auditNoOverlap(label) {
  const audit = await browser.evalJS(`(()=>{
    const rect = sel => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0 || el.classList.contains('isUnplaced')) return null;
      const r = el.getBoundingClientRect();
      return (r.width > 1 && r.height > 1) ? { left:r.left, top:r.top, right:r.right, bottom:r.bottom, w:r.width, h:r.height } : null;
    };
    const overlaps = (a, b) => !!(a && b && !(a.right <= b.left + 1 || a.left >= b.right - 1 || a.bottom <= b.top + 1 || a.top >= b.bottom - 1));
    const bar = rect('#bgMediaUploadBar');
    const topBar = rect('.trainTopBar');
    const setRail = rect('#openSetListBtn') || rect('.setRailWrap');
    const cta = rect('.trainCtaBar');
    const fab = rect('#feedbackFab');
    const restFeel = rect('.restFeelRow');
    const mediaBtn = rect('#trainMediaBtn') || rect('#restMediaBtn');
    const listBtn = rect('#trainChecklistTopBtn');
    return {
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      barVisible: !!bar,
      barVsTopBar: overlaps(bar, topBar),
      barVsSetRail: overlaps(bar, setRail),
      barVsCta: overlaps(bar, cta),
      barVsFab: overlaps(bar, fab),
      setRailVsCta: overlaps(setRail, cta),
      restFeelVsCta: overlaps(restFeel, cta),
      fabVsSetRail: overlaps(fab, setRail),
      fabVsCta: overlaps(fab, cta),
      fabVsMediaBtn: overlaps(fab, mediaBtn),
      mediaBtnVsListBtn: overlaps(mediaBtn, listBtn),
    };
  })()`);
  assert.equal(audit.overflowX, false, `${label}: zero horizontal overflow`);
  assert.equal(audit.barVisible, true, `${label}: #bgMediaUploadBar visible`);
  assert.equal(audit.barVsTopBar, false, `${label}: #bgMediaUploadBar clear of .trainTopBar`);
  assert.equal(audit.barVsSetRail, false, `${label}: #bgMediaUploadBar clear of .setRail`);
  assert.equal(audit.barVsCta, false, `${label}: #bgMediaUploadBar clear of .trainCtaBar`);
  assert.equal(audit.barVsFab, false, `${label}: #bgMediaUploadBar clear of #feedbackFab`);
  assert.equal(audit.fabVsSetRail, false, `${label}: #feedbackFab clear of .setRail`);
  assert.equal(audit.fabVsCta, false, `${label}: #feedbackFab clear of .trainCtaBar`);
  assert.equal(audit.fabVsMediaBtn, false, `${label}: #feedbackFab clear of camera button`);
  assert.equal(audit.mediaBtnVsListBtn, false, `${label}: camera button clear of checklist button`);
  return audit;
}

try {
  // 1. Boot on 360x475, configure self-host sync key, start workout
  await browser.setVp(360, 475);
  await browser.cdp.send('Page.navigate', { url: `${proxy.base}/preview/index.html` });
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

  // 2. Enable slow held POST /api/media, open camera sheet, enqueue slow video
  proxy.setMode('hold');
  await browser.clickEl('#trainMediaBtn', 'open train media sheet');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#movementMediaSheet')`, 'media sheet open');
  await browser.evalJS(`(()=>{
    const inp = $('#mediaNoteInput');
    inp.value = '卧推第1组后台上传';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await browser.setInputFiles('#mediaInputVideo', [slowVideoPath]);

  // Verify immediate drawer close & non-blocking background bar
  await browser.waitExpr(`!$('#dlg').open && !document.querySelector('#bgMediaUploadBar').hidden`, 'drawer closed & bg upload bar shown');
  await sleep(150);

  const qStateTrain = await browser.evalJS(`window.__fitnessMediaUploadQueue()`);
  assert.equal(qStateTrain.hasActive, true, 'upload running in background');
  assert.equal(qStateTrain.beforeUnloadBound, true, 'beforeunload bound while uploading');
  assert.equal(await browser.evalJS(`document.querySelector('#trainMediaBtn').classList.contains('isUploading')`), true);
  await checkHitAndContrast('#bgMediaUploadBar', '#bgMediaUploadBar@train-360x475');
  const trainAudit = await auditNoOverlap('train-360x475');
  assert.equal(trainAudit.setRailVsCta, false, 'train-360x475: .setRail clear of .trainCtaBar');
  await browser.screenshot('bg-upload-train-360x475.png');

  // 3. Tap #bgMediaUploadBar to inspect queue drawer, check controls, screenshot, then close
  await browser.clickEl('#bgMediaUploadBar', 'open queue from bg upload bar');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#mediaQueueSection .mediaQueueCard')`, 'queue drawer open');
  await checkHitAndContrast('.mediaCancelBtn', '.mediaCancelBtn');
  await browser.screenshot('bg-upload-drawer-queue-360x475.png');
  await browser.clickEl('#dlg [data-a="close"]', 'close queue drawer without stopping upload');
  await browser.waitExpr(`!$('#dlg').open`, 'queue drawer closed');

  // 4. Mid-upload: log a formal set -> enter Breathing Rest, check spinning Fei GIF stability & layout
  await browser.clickEl('.trainPrimaryBtn[data-a="log"]', 'log formal set during active upload');
  await browser.waitExpr(`!!document.querySelector('#restbox') && !!document.querySelector('#restMediaBtn')`, 'entered breathing rest during upload');
  await sleep(160);
  await browser.evalJS(`window.__qaRestFeiImg = document.querySelector('.fei-rest-spin-img'); true`);
  assert.equal(await browser.evalJS(`!!window.__qaRestFeiImg`), true, 'spinning squinting Fei GIF rendered');
  assert.equal(await browser.evalJS(`document.querySelector('#restMediaBtn').classList.contains('isUploading')`), true);
  const restAudit = await auditNoOverlap('rest-360x475');
  assert.equal(restAudit.restFeelVsCta, false, 'rest-360x475: rest feel row clear of CTA');
  await browser.screenshot('bg-upload-rest-360x475.png');

  // Wait 450ms while upload is active -> verify Fei GIF node was NEVER recreated
  await sleep(450);
  assert.equal(
    await browser.evalJS(`document.querySelector('.fei-rest-spin-img') === window.__qaRestFeiImg`),
    true,
    'spinning squinting Fei GIF <img> must not be recreated during background upload'
  );

  // 5. Mid-upload: skip rest, switch to Exercise 2, then FINISH WORKOUT immediately (Boundary A + B!)
  await browser.evalJS(`handle('skip'); handle('next'); true`);
  await browser.waitExpr(`S().draft && S().draft.currentSlot === 'slot-incline'`, 'switched to second exercise mid-upload');
  assert.equal(await browser.evalJS(`window.__fitnessMediaUploadQueue().hasActive`), true, 'upload still in-flight after switching exercise');

  await browser.evalJS(`handle('finish'); handle('done'); true`);
  await browser.waitExpr(`page==='summary' && !S().draft`, 'finished workout immediately without waiting for upload');
  assert.equal(await browser.evalJS(`!document.querySelector('#bgMediaUploadBar').hidden`), true, 'bg upload bar persists on summary page while upload finishes');

  // 6. Release held /api/media response -> verify delayed re-binding to finalized session, locked exercise, localStorage, and /api/state sync!
  proxy.setMode('normal');
  proxy.releaseAll();
  await browser.waitExpr(`!window.__fitnessMediaUploadQueue().hasActive && document.querySelector('#bgMediaUploadBar').hidden`, 'delayed upload completed and bar auto-hidden', 15000);

  const postFinish = await browser.evalJS(`(()=>{
    const d = today();
    const sess = (S().days[d]?.sessions || [])[0];
    const raw = localStorage.getItem('training.journal.v1') || '';
    return {
      draftNull: S().draft === null,
      beforeUnloadBound: window.__fitnessMediaUploadQueue().beforeUnloadBound,
      mediaCount: sess?.media?.length || 0,
      firstMedia: sess?.media?.[0] || null,
      inLocalStorage: !!(sess?.media?.[0]?.id && raw.includes(sess.media[0].id)),
      summaryRowText: document.querySelector('#summaryMediaRow')?.innerText || '',
    };
  })()`);
  assert.equal(postFinish.draftNull, true, 'draft stayed null after delayed upload completion');
  assert.equal(postFinish.beforeUnloadBound, false, 'beforeunload unbound after completion');
  assert.equal(postFinish.mediaCount, 1, 'delayed media attached to finalized session');
  assert.equal(postFinish.firstMedia.exerciseId, 'barbell_bench_press', 'Boundary A: locked to original exercise, not switched exercise');
  assert.equal(postFinish.firstMedia.exerciseName, '卧推 · 杠铃');
  assert.equal(postFinish.firstMedia.note, '卧推第1组后台上传');
  assert.equal(postFinish.inLocalStorage, true, 'bound media persisted in localStorage');
  assert.ok(postFinish.summaryRowText.includes('已存 1 份'), `summary UI updated to 1 media item (got: ${postFinish.summaryRowText})`);

  // Verify real server /api/state received the delayed bound media!
  await waitFor(async () => {
    const r = await fetch(`${srv.base}/api/state`, { headers: { 'X-Access-Key': srv.key } });
    if (!r.ok) return false;
    const j = await r.json();
    const days = j?.state?.blank?.days || {};
    const allMedia = Object.values(days).flatMap((d) => (d.sessions || []).flatMap((s) => s.media || []));
    return allMedia.some((m) => m.id === postFinish.firstMedia.id);
  }, 'remote /api/state synced with delayed bound media', 12000);
  console.log('PASS [e2e:boundary-a-b] delayed upload bound to finalized session with locked exercise & synced to /api/state');

  // 7. Simulate HTTP 500 failure -> verify retained File & Retry UI -> click Retry -> verify success!
  proxy.setMode('fail500Once');
  await browser.clickEl('#summaryMediaBtn', 'open summary media sheet for failure+retry test');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#movementMediaSheet')`, 'summary media sheet open');
  await browser.setInputFiles('#mediaInputVideo', [retryVideoPath]);
  await browser.waitExpr(`!$('#dlg').open`, 'drawer auto-closed on summary upload');
  await browser.waitExpr(`window.__fitnessMediaUploadQueue().counts.failed === 1 && document.querySelector('#bgMediaUploadBar').classList.contains('isErr')`, '500 failure surfaced in bg upload bar');

  await checkHitAndContrast('#bgMediaUploadBar', '#bgMediaUploadBar@error');
  assert.equal(await browser.evalJS(`window.__fitnessMediaUploadQueue().beforeUnloadBound`), false, 'beforeunload unbound when only failed task remains');

  await browser.clickEl('#bgMediaUploadBar', 'open queue drawer from error bar');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('.mediaQueueCard.isErr .mediaRetryBtn')`, 'failed task card & retry button visible');
  await checkHitAndContrast('.mediaRetryBtn', '.mediaRetryBtn');
  await checkHitAndContrast('.mediaQueueCard .mediaDelBtn', '.mediaQueueCard .mediaDelBtn');
  await browser.screenshot('bg-upload-retry-360x475.png');

  await browser.clickEl('.mediaRetryBtn', 'tap retry on failed upload');
  await browser.waitExpr(`window.__fitnessMediaUploadQueue().tasks.length === 0 && (findSession(summaryInfo.date, summaryInfo.sessionId)?.media||[]).length === 2`, 'retry succeeded without re-picking file', 12000);
  await browser.clickEl('#dlg [data-a="close"]', 'close media sheet after retry');
  console.log('PASS [e2e:retry] HTTP 500 retained in-memory file and one-tap retry succeeded');

  // 8. Layout & zero-overlap audit at 390x844 and 320x568 (200% large text) while background upload bar is active
  await browser.setVp(390, 844);
  await browser.evalJS(`newDraft(0, today(), false); page='train'; render(); true`);
  await browser.clickEl('[data-a="skipWarmup"]', 'skip warmup for 390x844 audit');
  proxy.setMode('hold');
  await browser.clickEl('#trainMediaBtn', 'open sheet at 390x844');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#movementMediaSheet')`, 'sheet open at 390x844');
  await browser.setInputFiles('#mediaInputVideo', [layoutVideoPath]);
  await browser.waitExpr(`!$('#dlg').open && !document.querySelector('#bgMediaUploadBar').hidden`, 'bg bar shown at 390x844');
  await sleep(160);
  const audit390 = await auditNoOverlap('train-390x844');
  assert.equal(audit390.setRailVsCta, false, 'train-390x844: .setRail clear of .trainCtaBar');

  // 320x568 with 200% large text
  await browser.setVp(320, 568);
  await browser.evalJS(`document.documentElement.style.fontSize='200%'; document.documentElement.classList.add('largeText'); render(); true`);
  await sleep(180);
  await auditNoOverlap('train-320x568-200pct');

  // Cancel held upload cleanly and restore text scale
  await browser.evalJS(`(()=>{
    const tasks = window.__fitnessMediaUploadQueue().tasks;
    for (const t of tasks) cancelMediaUploadTask(t.id);
    document.documentElement.style.fontSize='';
    document.documentElement.classList.remove('largeText');
    return true;
  })()`);
  proxy.setMode('normal');
  proxy.releaseAll();
  await browser.waitExpr(`window.__fitnessMediaUploadQueue().tasks.length === 0 && document.querySelector('#bgMediaUploadBar').hidden`, 'cancelled upload cleanly cleared');

  assert.equal(browser.pageErrors.length, 0, `zero page runtime errors (got: ${browser.pageErrors.join(' | ')})`);
  console.log('ALL PASS (bg-media-upload browser e2e + 4 screenshots verified)');
} finally {
  await browser.close();
  await proxy.close().catch(() => {});
  await srv.stop();
  await fsp.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}

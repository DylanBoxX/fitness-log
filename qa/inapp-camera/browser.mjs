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
const evidenceDir = path.join(repoRoot, 'qa', 'inapp-camera', 'evidence');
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

async function startRealServer(dataDir) {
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
    try {
      const r = await fetch(`${base}/api/health`);
      return r.ok;
    } catch {
      return false;
    }
  }, 'real server health', 15000);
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

// Transparent proxy in front of isolated server.mjs so we can hold a real /api/media POST in-flight
// to verify & screenshot live background upload coexistence before releasing it to finish normally.
async function startControllableProxy(targetPort) {
  let holdUploads = false;
  let heldResolvers = [];
  let heldCount = 0;

  const server = http.createServer(async (req, res) => {
    const isMediaUpload = req.method === 'POST' && req.url && req.url.split('?')[0] === '/api/media';
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    if (isMediaUpload && holdUploads) {
      heldCount += 1;
      await new Promise((resolve) => heldResolvers.push(resolve));
    }

    const proxyReq = http.request(
      {
        host: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: `127.0.0.1:${targetPort}` },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 500, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(String(err));
    });
    proxyReq.end(body);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    setHold(flag) {
      holdUploads = !!flag;
      if (!holdUploads) {
        const list = heldResolvers.splice(0);
        for (const fn of list) fn();
      }
    },
    getHeldCount: () => heldCount,
    async close() {
      const list = heldResolvers.splice(0);
      for (const fn of list) fn();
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
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchBrowser() {
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-inapp-cam-browser-'));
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
    await sleep(50);
    const pt = await evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      const b=el.getBoundingClientRect();
      return {x:Math.max(1,Math.min(innerWidth-1,b.left+b.width/2)),y:Math.max(1,Math.min(innerHeight-1,b.top+b.height/2))};
    })()`);
    await clickAt(pt.x, pt.y);
    await sleep(120);
  };
  const screenshot = async (name, opts = {}) => {
    if (!opts.keepLive) {
      await evalJS(`(()=>{const l=document.querySelector('#live');if(l)l.innerHTML='';return true})()`);
    }
    await sleep(80);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const buf = Buffer.from(shot.data, 'base64');
    assert.ok(buf.length > 2000, `screenshot ${name} non-empty`);
    fs.writeFileSync(path.join(evidenceDir, name), buf);
    console.log(`ok - screenshot ${name} (${buf.length} bytes)`);
  };
  return {
    cdp, evalJS, setVp, waitExpr, clickEl, screenshot, pageErrors,
    async close() {
      cdp.close();
      killTree(proc);
      await sleep(220);
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// Install realistic Mock getUserMedia (Canvas-backed portrait gym rack framing) + Mock MediaRecorder
const INSTALL_CAMERA_MOCK_JS = `((mode) => {
  window.__qaCam = {
    mode: mode || 'wide',
    gumCalls: [],
    appliedZooms: [],
    stoppedTrackCount: 0,
    totalCreatedTracks: 0,
    recorderOptions: [],
    activeStreams: [],
    devices: mode === 'mainOnly'
      ? [{ kind: 'videoinput', deviceId: 'main-0', label: 'camera2 0, facing back' }]
      : [
          { kind: 'videoinput', deviceId: 'front-1', label: 'camera2 1, facing front' },
          { kind: 'videoinput', deviceId: 'main-0', label: 'camera2 0, facing back' },
          { kind: 'videoinput', deviceId: 'uw-2', label: 'camera2 2, Back Ultra Wide 0.6x' }
        ]
  };

  function buildCanvasStream(deviceId, zoomVal) {
    const canvas = document.createElement('canvas');
    canvas.width = 720;
    canvas.height = 1280;
    const ctx = canvas.getContext('2d');
    const drawFrame = (z) => {
      const g = ctx.createLinearGradient(0, 0, 0, 1280);
      g.addColorStop(0, '#141920');
      g.addColorStop(0.55, '#1B222C');
      g.addColorStop(1, '#0C0F14');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 720, 1280);
      // Clean gym rack + barbell framing silhouette (no duplicate text painted on canvas)
      const s = (z < 0.8 || deviceId === 'uw-2') ? 0.78 : 1.06;
      ctx.save();
      ctx.translate(360, 640);
      ctx.scale(s, s);
      ctx.strokeStyle = 'rgba(242,163,101,0.24)';
      ctx.lineWidth = 4;
      ctx.strokeRect(-260, -320, 520, 580);
      ctx.fillStyle = '#2A3340';
      ctx.fillRect(-230, -8, 460, 16);
      ctx.fillStyle = '#E08A45';
      ctx.fillRect(-210, -76, 26, 152);
      ctx.fillRect(184, -76, 26, 152);
      ctx.fillStyle = '#384353';
      ctx.fillRect(-176, -54, 18, 108);
      ctx.fillRect(158, -54, 18, 108);
      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(-260, -100); ctx.lineTo(260, -100);
      ctx.moveTo(-260, 100); ctx.lineTo(260, 100);
      ctx.stroke();
      ctx.restore();
    };
    drawFrame(zoomVal);
    const stream = canvas.captureStream(15);
    const vTrack = stream.getVideoTracks()[0];
    let curZoom = zoomVal;
    const origStop = vTrack.stop.bind(vTrack);
    window.__qaCam.totalCreatedTracks += 1;
    vTrack.getSettings = () => ({ deviceId, width: 720, height: 1280, frameRate: 30, zoom: curZoom });
    vTrack.getCapabilities = () => (window.__qaCam.mode === 'mainOnly' || window.__qaCam.mode === 'physicalOnly')
      ? { zoom: { min: 1, max: 6, step: 0.1 } }
      : { zoom: { min: 0.5, max: 8, step: 0.1 } };
    vTrack.applyConstraints = async (c) => {
      const z = c?.advanced?.[0]?.zoom ?? c?.zoom;
      if (Number.isFinite(Number(z))) {
        curZoom = Number(z);
        window.__qaCam.appliedZooms.push(curZoom);
        drawFrame(curZoom);
      }
    };
    vTrack.stop = () => {
      if (!vTrack.__qaStopped) {
        vTrack.__qaStopped = true;
        window.__qaCam.stoppedTrackCount += 1;
      }
      origStop();
    };
    window.__qaCam.activeStreams.push(stream);
    return stream;
  }

  const md = {
    enumerateDevices: async () => window.__qaCam.devices.slice(),
    getUserMedia: async (constraints) => {
      window.__qaCam.gumCalls.push(JSON.parse(JSON.stringify(constraints || {})));
      const reqId = constraints?.video?.deviceId?.exact || constraints?.video?.deviceId?.ideal || 'main-0';
      const initZoom = (window.__qaCam.mode === 'mainOnly' || window.__qaCam.mode === 'physicalOnly') ? 1.0 : 0.6;
      return buildCanvasStream(reqId, initZoom);
    }
  };
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: md });

  class MockMediaRecorder {
    static isTypeSupported(mime) {
      return mime === 'video/webm;codecs=vp9,opus' || mime === 'video/webm;codecs=vp8,opus' || mime === 'video/webm';
    }
    constructor(stream, options = {}) {
      this.stream = stream;
      this.options = options;
      this.mimeType = options.mimeType || 'video/webm;codecs=vp9,opus';
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      window.__qaCam.recorderOptions.push(JSON.parse(JSON.stringify(options)));
    }
    start(timeslice) {
      this.state = 'recording';
      this._timer = setInterval(() => {
        if (this.state !== 'recording') return;
        const chunk = new Blob([new Uint8Array(180000).fill(0x2a)], { type: this.mimeType });
        if (typeof this.ondataavailable === 'function') this.ondataavailable({ data: chunk });
      }, Math.min(400, timeslice || 400));
    }
    stop() {
      if (this.state === 'inactive') return;
      clearInterval(this._timer);
      this.state = 'inactive';
      const tail = new Blob([new Uint8Array(96000).fill(0x3b)], { type: this.mimeType });
      if (typeof this.ondataavailable === 'function') this.ondataavailable({ data: tail });
      setTimeout(() => {
        if (typeof this.onstop === 'function') this.onstop();
      }, 30);
    }
  }
  window.MediaRecorder = MockMediaRecorder;
  return true;
})`;

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-inapp-cam-e2e-'));
const srv = await startRealServer(path.join(tmpRoot, 'private'));
const proxy = await startControllableProxy(srv.port);
const browser = await launchBrowser();

async function checkHitAndContrast(selector, label, opts = {}) {
  const minSize = opts.minSize ?? 44;
  const info = await browser.evalJS(`(()=>{
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    if (${JSON.stringify(!opts.noScroll)}) el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const cx = Math.max(1, Math.min(innerWidth - 1, r.left + r.width / 2));
    const cy = Math.max(1, Math.min(innerHeight - 1, r.top + r.height / 2));
    const hitNode = document.elementFromPoint(cx, cy);
    const hit = !!(hitNode && (hitNode === el || el.contains(hitNode)));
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
    return { w: +r.width.toFixed(1), h: +r.height.toFixed(1), hit, contrast };
  })()`);
  assert.ok(info, `${label} exists`);
  assert.equal(info.hit, true, `${label} must be hittable`);
  assert.ok(info.w >= minSize && info.h >= minSize, `${label} >=${minSize}x${minSize} (got ${info.w}x${info.h})`);
  assert.ok(info.contrast >= 4.5, `${label} contrast >=4.5:1 (got ${info.contrast})`);
  return info;
}

try {
  // 1. Boot app at 360x475 through proxy, connect self-host key, start push workout
  await browser.setVp(360, 475);
  await browser.cdp.send('Page.navigate', { url: `${proxy.base}/preview/index.html` });
  await browser.waitExpr(`document.readyState==='complete' && typeof render==='function'`, 'app boot');
  await browser.evalJS(`(()=>{
    localStorage.setItem('training.selfhost.key.v1', ${JSON.stringify(srv.key)});
    localStorage.removeItem('training.inappCam.lens.v1');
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
  await browser.evalJS(`${INSTALL_CAMERA_MOCK_JS}('wide')`);

  await browser.clickEl('.homeStartBtn', 'start workout');
  await browser.waitExpr(`page==='train'`, 'train page active');
  await browser.clickEl('[data-a="skipWarmup"]', 'skip warmup');
  await sleep(160);
  await browser.evalJS(`(()=>{const d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),rObj=rows[activeRowIndex(d,row)];rObj.w=60;rObj.r=8;syncDraftInput(d,row,rObj);render();return true})()`);
  await sleep(100);

  // Open movement media drawer -> verify all 4 capture buttons & capture cam-drawer-360x475.png
  await browser.clickEl('#trainMediaBtn', 'open movement media drawer');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#movementMediaSheet')`, 'media drawer open');
  await checkHitAndContrast('#mediaCameraVideoBtn', '#mediaCameraVideoBtn (in-app primary)');
  await checkHitAndContrast('#mediaNativeVideoBtn', '#mediaNativeVideoBtn (native fallback)');
  await checkHitAndContrast('#mediaCameraPhotoBtn', '#mediaCameraPhotoBtn (photo)');
  await checkHitAndContrast('#mediaAlbumBtn', '#mediaAlbumBtn (album)');
  assert.equal(await browser.evalJS(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true, 'drawer 360x475 zero overflow');
  await browser.evalJS(`(()=>{const d=$('#dlg');if(d)d.scrollTop=0;return true})()`);
  await browser.screenshot('cam-drawer-360x475.png');

  // 2. Open fullscreen in-app 0.6x recorder at 360x475
  await browser.clickEl('#mediaCameraVideoBtn', 'open in-app 0.6x recorder');
  await browser.waitExpr(`$('#inAppCamDlg').open && !inAppCamState?.loading && !!document.querySelector('#inAppCamShutterBtn:not(:disabled)')`, 'in-app camera ready');
  await sleep(160);

  // Verify fullscreen geometry, ZERO header overlap, AND deduplicated single-active lens pills!
  const camAudit360 = await browser.evalJS(`(()=>{
    const rect = s => { const el = document.querySelector(s); if (!el) return null; const r = el.getBoundingClientRect(); return { l:+r.left.toFixed(1), t:+r.top.toFixed(1), r:+r.right.toFixed(1), b:+r.bottom.toFixed(1), w:+r.width.toFixed(1), h:+r.height.toFixed(1) }; };
    const overlap = (a, b) => !!(a && b && !(a.r <= b.l + 0.5 || a.l >= b.r - 0.5 || a.b <= b.t + 0.5 || a.t >= b.b - 0.5));
    const dlg = rect('#inAppCamDlg'), vid = rect('#inAppCamVideo');
    const topBar = rect('#inAppCamTop'), pill = rect('#inAppCamStatusPill'), sub = rect('#inAppCamLensSubtitle');
    const lensBtns = [...document.querySelectorAll('#inAppCamLensRow .inAppCamLensBtn')].map(b => ({
      text: b.textContent.trim(),
      on: b.classList.contains('on')
    }));
    return {
      dlg, vid, topBar, pill, sub,
      topVsSubOverlap: overlap(topBar, sub),
      pillVsSubOverlap: overlap(pill, sub),
      subGap: (topBar && sub) ? +(sub.t - topBar.b).toFixed(1) : -1,
      lensBtns,
      activeCount: lensBtns.filter(x => x.on).length,
      hasCycleBtn: !!document.querySelector('#inAppCamCycleLensBtn'),
      activeDeviceId: inAppCamState?.activeDeviceId || '',
      activeZoom: inAppCamState?.activeZoomValue || 0,
      pillText: $('#inAppCamStatusPill')?.innerText || '',
      subText: $('#inAppCamLensSubtitle')?.innerText || '',
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1
    };
  })()`);
  assert.equal(Math.round(camAudit360.dlg.w), 360, 'fullscreen overlay width 360');
  assert.equal(Math.round(camAudit360.dlg.h), 475, 'fullscreen overlay height 475 (100dvh)');
  assert.equal(Math.round(camAudit360.vid.w), 360);
  assert.equal(Math.round(camAudit360.vid.h), 475);
  assert.equal(camAudit360.overflowX, false);
  assert.equal(camAudit360.topVsSubOverlap, false, 'Row 1 top bar must NOT overlap Row 2 lens subtitle');
  assert.equal(camAudit360.pillVsSubOverlap, false, 'Top status pill must NOT overlap lens subtitle');
  assert.ok(camAudit360.subGap >= 4, `clean vertical gap between top bar and lens subtitle (got ${camAudit360.subGap}px)`);
  assert.deepEqual(camAudit360.lensBtns.map((b) => b.text), ['0.6x', '1x'], 'deduplicated zoom lens pills must be unique [0.6x, 1x]');
  assert.equal(camAudit360.activeCount, 1, 'exactly ONE lens pill highlighted at a time');
  assert.equal(camAudit360.lensBtns[0].on, true, '0.6x pill active by default');
  assert.equal(camAudit360.hasCycleBtn, true, 'compact cycle lens button available for extra physical rear camera');
  assert.equal(camAudit360.activeDeviceId, 'uw-2', 'auto-selected ultra-wide physical rear lens');
  assert.equal(camAudit360.activeZoom, 0.6, 'auto-applied 0.6x zoom');
  assert.ok(camAudit360.pillText.includes('0.6x') && camAudit360.pillText.includes('720p'));
  assert.ok(camAudit360.subText.includes('超广角物理镜头') && camAudit360.subText.includes('0.6x'));

  await checkHitAndContrast('#inAppCamCloseBtn', '#inAppCamCloseBtn');
  await checkHitAndContrast('#inAppCamNativeBtn', '#inAppCamNativeBtn');
  await checkHitAndContrast('#inAppCamZoom06Btn', '#inAppCamZoom06Btn');
  await checkHitAndContrast('#inAppCamZoom10Btn', '#inAppCamZoom10Btn');
  await checkHitAndContrast('#inAppCamCycleLensBtn', '#inAppCamCycleLensBtn');
  await checkHitAndContrast('#inAppCamShutterBtn', '#inAppCamShutterBtn');
  await browser.screenshot('cam-fullscreen-06x-360x475.png');

  // Test 0.6x <-> 1x zoom pill toggle & physical lens cycle persistence
  await browser.clickEl('#inAppCamZoom10Btn', 'toggle zoom to 1x');
  await browser.waitExpr(`inAppCamState?.activeZoomValue === 1 && $('#inAppCamZoom10Btn')?.classList.contains('on')`, 'zoom switched to 1x');
  await browser.clickEl('#inAppCamZoom06Btn', 'toggle zoom back to 0.6x');
  await browser.waitExpr(`inAppCamState?.activeZoomValue === 0.6 && $('#inAppCamZoom06Btn')?.classList.contains('on')`, 'zoom switched back to 0.6x');

  await browser.clickEl('#inAppCamCycleLensBtn', 'cycle physical lens to main-0');
  await browser.waitExpr(`!inAppCamState?.loading && inAppCamState?.activeDeviceId==='main-0'`, 'cycled to main-0');
  const savedPref = await browser.evalJS(`JSON.parse(localStorage.getItem('training.inappCam.lens.v1') || '{}')`);
  assert.equal(savedPref.deviceId, 'main-0', 'manual lens choice persisted in localStorage');
  await browser.clickEl('#inAppCamCycleLensBtn', 'cycle physical lens back to uw-2');
  await browser.waitExpr(`!inAppCamState?.loading && inAppCamState?.activeDeviceId==='uw-2'`, 'cycled back to uw-2');

  // Also check 390x844 fullscreen layout
  await browser.setVp(390, 844);
  await sleep(140);
  const camGeo390 = await browser.evalJS(`(()=>{const r=$('#inAppCamDlg').getBoundingClientRect();return {w:Math.round(r.width),h:Math.round(r.height)};})()`);
  assert.equal(camGeo390.w, 390);
  assert.equal(camGeo390.h, 844);
  await checkHitAndContrast('#inAppCamShutterBtn', '#inAppCamShutterBtn@390');
  await browser.setVp(360, 475);
  await sleep(120);

  // 3. Start recording -> hold upload in proxy -> stop recording -> verify NON-BLOCKING background upload queue + 360x475 coexistence!
  proxy.setHold(true);
  await browser.clickEl('#inAppCamShutterBtn', 'start recording');
  await browser.waitExpr(`inAppCamState?.recording === true`, 'recording active');
  await sleep(1150);
  const recState = await browser.evalJS(`(()=>{
    const rect = s => { const el = document.querySelector(s); if (!el) return null; const r = el.getBoundingClientRect(); return { l:r.left, t:r.top, r:r.right, b:r.bottom }; };
    const overlap = (a, b) => !!(a && b && !(a.r <= b.l + 0.5 || a.l >= b.r - 0.5 || a.b <= b.t + 0.5 || a.t >= b.b - 0.5));
    return {
      timer: $('#inAppCamTimer')?.textContent || '',
      est: $('#inAppCamEstSize')?.textContent || '',
      opts: window.__qaCam.recorderOptions.at(-1),
      topVsSubOverlap: overlap(rect('#inAppCamTop'), rect('#inAppCamLensSubtitle'))
    };
  })()`);
  assert.ok(/^\d\d:\d\d$/.test(recState.timer) && recState.timer !== '00:00', 'live timer advanced: ' + recState.timer);
  assert.ok(recState.est.includes('KB') || recState.est.includes('MB'), 'live size estimate visible: ' + recState.est);
  assert.equal(recState.opts.videoBitsPerSecond, 1350000, 'video bitrate locked at 1.35 Mbps');
  assert.equal(recState.opts.audioBitsPerSecond, 64000, 'audio bitrate locked at 64 kbps');
  assert.equal(recState.topVsSubOverlap, false, 'recording pill must NOT overlap lens subtitle');
  await browser.screenshot('cam-recording-360x475.png');

  // Stop recording -> BOTH camera overlay AND media drawer close immediately, tracks released, video enters bg queue!
  await browser.clickEl('#inAppCamShutterBtn', 'stop recording');
  await browser.waitExpr(`!$('#inAppCamDlg').open && !$('#dlg').open && window.__fitnessMediaUploadQueue().hasActive && !$('#bgMediaUploadBar').hidden`, 'recording stopped -> auto-enqueued to background upload -> returned to train');
  await waitFor(() => proxy.getHeldCount() >= 1, 'real upload in-flight at proxy');
  await sleep(160);

  // Verify ALL camera tracks strictly stopped immediately!
  const trackCheck = await browser.evalJS(`({
    stoppedTracks: window.__qaCam.stoppedTrackCount,
    totalTracks: window.__qaCam.totalCreatedTracks,
    allEnded: window.__qaCam.activeStreams.every(s => s.getTracks().every(t => t.readyState === 'ended'))
  })`);
  assert.equal(trackCheck.stoppedTracks, trackCheck.totalTracks, `all camera tracks strictly stopped (${trackCheck.stoppedTracks}/${trackCheck.totalTracks})`);
  assert.equal(trackCheck.allEnded, true);

  // 3b. Verify 360x475 coexistence: #bgMediaUploadBar + #trainMediaBtn (↑1) + weight/reps -/+ + Fei perch + setRail + CTA + #feedbackFab!
  const coexist = await browser.evalJS(`(()=>{
    const rect = s => { const el = document.querySelector(s); if (!el) return null; const r = el.getBoundingClientRect(); return { l:+r.left.toFixed(1), t:+r.top.toFixed(1), r:+r.right.toFixed(1), b:+r.bottom.toFixed(1), w:+r.width.toFixed(1), h:+r.height.toFixed(1) }; };
    const hit = s => {
      const el = document.querySelector(s); if (!el) return false;
      const r = el.getBoundingClientRect();
      const n = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!(n && (n === el || el.contains(n)));
    };
    const overlap = (a, b) => !!(a && b && !(a.r <= b.l + 0.5 || a.l >= b.r - 0.5 || a.b <= b.t + 0.5 || a.t >= b.b - 0.5));
    const bar = rect('#bgMediaUploadBar'), cam = rect('#trainMediaBtn'),
      wM = rect('.stepCircle[data-v="w-"]'), wP = rect('.stepCircle[data-v="w+"]'),
      rM = rect('.heroRepsStep[data-v="r-"]'), rP = rect('.heroRepsStep[data-v="r+"]'),
      rT = rect('#heroRepsTrigger'), perch = rect('.fei-perch'),
      rail = rect('.setRailWrap'), cta = rect('.trainCtaBar'), fab = rect('#feedbackFab');
    return {
      scrollH: document.documentElement.scrollHeight,
      scrollW: document.documentElement.scrollWidth,
      barText: $('#bgMediaUploadBar')?.innerText || '',
      camBadge: $('#trainMediaBtn .mediaCountBadge')?.textContent || '',
      bar, cam, wM, wP, rM, rP, rT, perch, rail, cta, fab,
      hits: {
        bar: hit('#bgMediaUploadBar'), cam: hit('#trainMediaBtn'),
        rM: hit('.heroRepsStep[data-v="r-"]'), rP: hit('.heroRepsStep[data-v="r+"]'),
        rT: hit('#heroRepsTrigger'), cta: hit('.trainPrimaryBtn[data-a="log"]')
      },
      overlaps: {
        barVsCam: overlap(bar, cam),
        rMVsRT: overlap(rM, rT),
        rPVsRT: overlap(rP, rT),
        perchVsRail: overlap(perch, rail),
        railVsCta: overlap(rail, cta),
        fabVsRP: overlap(fab, rP),
        fabVsCta: overlap(fab, cta)
      }
    };
  })()`);
  assert.ok(coexist.scrollH <= 475, `360x475 coexistence scrollHeight <= 475 (got ${coexist.scrollH})`);
  assert.ok(coexist.scrollW <= 360, `360x475 coexistence scrollWidth <= 360 (got ${coexist.scrollW})`);
  assert.equal(coexist.camBadge, '↑1', 'camera button badge shows ↑1 during bg upload');
  for (const [k, v] of Object.entries(coexist.hits)) assert.equal(v, true, `coexistence hit=true for ${k}`);
  for (const [k, v] of Object.entries(coexist.overlaps)) assert.equal(v, false, `coexistence zero overlap for ${k}`);
  assert.ok(coexist.rM.w >= 42 && coexist.rM.h >= 42 && coexist.rP.w >= 42 && coexist.rP.h >= 42, 'reps -/+ visible & ergonomic in 360x475 compact mode');
  await browser.screenshot('v29-train-reps-and-bgupload-360x475.png');

  // Verify user can tap reps + while upload is running in background!
  await browser.clickEl('.heroRepsStep[data-v="r+"]', 'tap reps + mid-upload');
  assert.equal(await browser.evalJS(`document.querySelector('.heroRepsNum')?.textContent`), '9', 'reps + worked mid-upload with zero blocking');

  // Open drawer via #trainMediaBtn while upload is in-flight -> capture bg-upload-drawer-queue-360x475.png showing queue + 0.6x recorder entry
  await browser.clickEl('#trainMediaBtn', 'open drawer while upload in-flight');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#mediaQueueSection') && !!document.querySelector('#mediaCameraVideoBtn')`, 'drawer shows live queue + 0.6x recorder');
  await browser.evalJS(`(()=>{const d=$('#dlg');if(d)d.scrollTop=0;return true})()`);
  await browser.screenshot('bg-upload-drawer-queue-360x475.png');
  await browser.clickEl('#dlg [data-a="close"]', 'close queue drawer');
  await browser.waitExpr(`!$('#dlg').open`, 'queue drawer closed');

  // Release held upload -> verify completion into draft.media!
  proxy.setHold(false);
  await browser.waitExpr(`!window.__fitnessMediaUploadQueue().hasActive && (S().draft?.media || []).length === 1`, 'in-app video finished background upload');
  const uploadedMedia = await browser.evalJS(`S().draft.media[0]`);
  assert.equal(uploadedMedia.kind, 'video');
  assert.equal(uploadedMedia.mime, 'video/webm', 'server normalized video/webm;codecs=... to video/webm');
  console.log('ok - in-app 0.6x video uploaded via non-blocking background queue with 360x475 coexistence');

  // 4. Test physical-multi-lens-only mode (no optical zoom <1, 2 rear lenses) -> deduplicated pills, exactly 1 active
  await browser.evalJS(`${INSTALL_CAMERA_MOCK_JS}('physicalOnly')`);
  await browser.clickEl('#trainMediaBtn', 'reopen drawer for physicalOnly test');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#mediaCameraVideoBtn')`, 'drawer open');
  await browser.clickEl('#mediaCameraVideoBtn', 'open in-app cam in physicalOnly mode');
  await browser.waitExpr(`$('#inAppCamDlg').open && !inAppCamState?.loading && document.querySelectorAll('#inAppCamLensRow .inAppCamLensBtn').length === 2`, 'physicalOnly lens pills rendered');
  const physAudit = await browser.evalJS(`(()=>{
    const btns = [...document.querySelectorAll('#inAppCamLensRow .inAppCamLensBtn')].map(b => ({ text: b.textContent.trim(), on: b.classList.contains('on') }));
    return { btns, uniqueCount: new Set(btns.map(b => b.text)).size, activeCount: btns.filter(b => b.on).length };
  })()`);
  assert.equal(physAudit.btns.length, 2);
  assert.equal(physAudit.uniqueCount, 2, 'physical lens labels must be unique');
  assert.equal(physAudit.activeCount, 1, 'exactly ONE physical lens pill active');
  await browser.clickEl('#inAppCamCloseBtn', 'close physicalOnly cam');
  await browser.waitExpr(`!$('#inAppCamDlg').open`, 'physicalOnly cam closed');

  // 5. Test main-camera-only HAL fallback hint (zero overlap with top bar, shutter enabled)
  await browser.evalJS(`${INSTALL_CAMERA_MOCK_JS}('mainOnly')`);
  await browser.clickEl('#mediaCameraVideoBtn', 'open in-app cam in mainOnly HAL mode');
  await browser.waitExpr(`$('#inAppCamDlg').open && !inAppCamState?.loading && !!document.querySelector('#inAppCamMainOnlyHint')`, 'mainOnly hint displayed');
  const mainOnlyInfo = await browser.evalJS(`(()=>{
    const rect = s => { const el = document.querySelector(s); if (!el) return null; const r = el.getBoundingClientRect(); return { l:r.left, t:r.top, r:r.right, b:r.bottom }; };
    const overlap = (a, b) => !!(a && b && !(a.r <= b.l + 0.5 || a.l >= b.r - 0.5 || a.b <= b.t + 0.5 || a.t >= b.b - 0.5));
    return {
      hint: $('#inAppCamMainOnlyHint')?.innerText || '',
      shutterDisabled: !!$('#inAppCamShutterBtn')?.disabled,
      topVsHintOverlap: overlap(rect('#inAppCamTop'), rect('#inAppCamMainOnlyHint')),
      lensRowCount: document.querySelectorAll('#inAppCamLensRow .inAppCamLensBtn').length
    };
  })()`);
  assert.ok(mainOnlyInfo.hint.includes('当前浏览器仅开放主摄，可切原生相机'));
  assert.equal(mainOnlyInfo.shutterDisabled, false);
  assert.equal(mainOnlyInfo.topVsHintOverlap, false, 'mainOnly hint must NOT overlap top bar');
  assert.equal(mainOnlyInfo.lensRowCount, 0, 'mainOnly mode shows no redundant lens pills');
  await checkHitAndContrast('#inAppCamMainOnlyHint .inAppCamHintAction', 'mainOnly native camera fallback btn');
  await browser.clickEl('#inAppCamCloseBtn', 'close mainOnly cam');
  await browser.waitExpr(`!$('#inAppCamDlg').open`, 'mainOnly cam closed');

  // 6. Album large video > 25 MB: shows restrained hint AND enqueues into background upload without blocking!
  await browser.evalJS(`(()=>{
    const bytes = new Uint8Array(26 * 1024 * 1024);
    bytes.set([0x00,0x00,0x00,0x18,0x66,0x74,0x79,0x70,0x6d,0x70,0x34,0x32], 0);
    const bigFile = new File([bytes], 'album-4k-bench.mp4', { type: 'video/mp4' });
    void handleMovementMediaFiles([bigFile], { source: 'album' });
    return true;
  })()`);
  await browser.waitExpr(`!window.__fitnessMediaUploadQueue().hasActive && (S().draft?.media || []).length === 2`, '26MB album video uploaded via bg queue');
  const queueHintCheck = await browser.evalJS(`window.__fitnessMediaUploadQueue().largeHintMsg`);
  assert.ok(queueHintCheck.includes('26 MB') && queueHintCheck.includes('建议使用应用内 720p 录像更快上传'));
  // Reopen drawer to verify #mediaLargeHintMsg is visibly shown and capture cam-large-album-hint-360x475.png
  await browser.clickEl('#trainMediaBtn', 'reopen drawer to verify large hint');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#mediaLargeHintMsg')`, 'large hint rendered in drawer');
  await browser.screenshot('cam-large-album-hint-360x475.png');
  await browser.clickEl('#dlg [data-a="close"]', 'close drawer');
  await browser.waitExpr(`!$('#dlg').open`, 'drawer closed');

  // 7. Set-Complete Action Fei (Push) -> Rest Waiting Spinning GIF (zero GIF rebuild) + Summary Action Fei (Push/Pull/Legs)
  await browser.clickEl('.trainPrimaryBtn[data-a="log"]', 'log formal set -> set complete celebrate');
  await browser.waitExpr(`!!document.querySelector('.fei-rest-depth.is-celebrate .fei-action-img')`, 'set complete Action Fei visible');
  await sleep(120);
  const setComplete = await browser.evalJS(`(()=>{
    const d = document.querySelector('.fei-rest-depth');
    const act = d?.querySelector('.fei-action-img');
    const pic = d?.querySelector('.fei-rest-spin-picture');
    const img = d?.querySelector('.fei-rest-spin-img');
    window.__qaRestSpinImg = img;
    return {
      state: d?.dataset.feiRest,
      actSrc: act?.getAttribute('src') || '',
      actNw: act?.naturalWidth || 0,
      hasSpinSprite: !!d?.querySelector('.fei-3d-actor'),
      picDisplay: pic ? getComputedStyle(pic).display : '',
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1
    };
  })()`);
  assert.equal(setComplete.state, 'celebrate');
  assert.equal(setComplete.actSrc, './assets/fei/fei-action-push.webp');
  assert.equal(setComplete.actNw, 743);
  assert.equal(setComplete.hasSpinSprite, false);
  assert.equal(setComplete.picDisplay, 'none');
  assert.equal(setComplete.overflowX, false);
  await browser.screenshot('set-complete-action-fei-360x475.png');

  await browser.waitExpr(`document.querySelector('.fei-rest-depth')?.dataset.feiRest === 'zen'`, 'transition to zen rest waiting', 4000);
  const restWaiting = await browser.evalJS(`(()=>{
    const d = document.querySelector('.fei-rest-depth');
    const pic = d?.querySelector('.fei-rest-spin-picture');
    const img = d?.querySelector('.fei-rest-spin-img');
    return {
      sameImgNode: img === window.__qaRestSpinImg,
      hasActionImg: !!d?.querySelector('.fei-action-img'),
      picDisplay: pic ? getComputedStyle(pic).display : '',
      imgCurSrc: img?.currentSrc || ''
    };
  })()`);
  assert.equal(restWaiting.sameImgNode, true, 'rest waiting GIF img preserved without rebuild');
  assert.equal(restWaiting.hasActionImg, false);
  assert.notEqual(restWaiting.picDisplay, 'none');
  assert.ok(restWaiting.imgCurSrc.endsWith('fei-rest-spin-squint.gif'));

  // Finish workout -> Summary Push Action Fei + capture summary-action-fei-push-360x475.png
  await browser.evalJS(`handle('finish'); handle('done'); true`);
  await browser.waitExpr(`page==='summary' && !!document.querySelector('#summaryFeiHero .fei-action-img')`, 'summary Action Fei rendered');
  await sleep(160);
  const sumPush = await browser.evalJS(`(()=>{
    const h = document.querySelector('#summaryFeiHero');
    const act = h?.querySelector('.fei-action-img');
    return {
      src: act?.getAttribute('src') || '',
      nw: act?.naturalWidth || 0,
      hasSpinSprite: !!h?.querySelector('.fei-3d-actor, .is-spin'),
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1
    };
  })()`);
  assert.equal(sumPush.src, './assets/fei/fei-action-push.webp');
  assert.equal(sumPush.nw, 743);
  assert.equal(sumPush.hasSpinSprite, false);
  assert.equal(sumPush.overflowX, false);
  await browser.screenshot('summary-action-fei-push-360x475.png');

  // Verify Pull & Legs split summary mapping + 320x568 200% largeText zero overflow
  for (const [kind, expectFile] of [[1, 'fei-action-pull.webp'], [2, 'fei-action-legs.webp']]) {
    const check = await browser.evalJS(`(()=>{
      const dKey = today();
      const sid = 'qa-split-' + ${kind};
      S().days[dKey] = S().days[dKey] || { sessions: [], photos: [] };
      S().days[dKey].sessions.push({
        id: sid, kind: ${kind}, startedAt: Date.now() - 900000, completedAt: Date.now(), durationSeconds: 900,
        sets: [{ id: 's-' + ${kind}, exerciseId: 'barbell_back_squat', name: '深蹲', muscle: '腿', mode: 'raw', w: 80, r: 8, loggedAt: Date.now() - 300000, pr: 'weight' }],
        notes: {}, samplePhotoId: ''
      });
      summaryInfo = { date: dKey, sessionId: sid };
      page = 'summary'; render();
      const act = document.querySelector('#summaryFeiHero .fei-action-img');
      return {
        src: act?.getAttribute('src') || '',
        hasPRHalo: !!document.querySelector('#summaryFeiHero .fei-pr-halo'),
        hasSpinSprite: !!document.querySelector('#summaryFeiHero .fei-3d-actor, #summaryFeiHero .is-spin')
      };
    })()`);
    assert.equal(check.src, `./assets/fei/${expectFile}`);
    assert.equal(check.hasPRHalo, true);
    assert.equal(check.hasSpinSprite, false);
  }

  await browser.setVp(320, 568);
  await browser.evalJS(`document.documentElement.style.fontSize='200%';document.documentElement.classList.add('largeText');render();true`);
  await sleep(140);
  assert.equal(await browser.evalJS(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true, '320x568 200% summary zero overflow');
  await browser.evalJS(`document.documentElement.style.fontSize='';document.documentElement.classList.remove('largeText');render();true`);

  // 8. Desktop sandbox isolation check
  await browser.setVp(390, 844);
  await browser.cdp.send('Page.navigate', { url: `${proxy.base}/desktop` });
  await browser.waitExpr(`document.readyState==='complete' && typeof isDesktopSandbox==='function' && isDesktopSandbox()===true`, 'desktop sandbox loaded');
  await browser.evalJS(`db.blank = normalizeSpace(null, false); newDraft(0, today(), false); true`);
  await browser.waitExpr(`page==='train' && !!document.querySelector('#trainMediaBtn')`, 'desktop train view');
  await browser.clickEl('#trainMediaBtn', 'open media sheet in desktop sandbox');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#mediaUnavailableNotice')`, 'desktop notice visible');
  const desktopCheck = await browser.evalJS(`({
    hasRecBtn: !!document.querySelector('#mediaCameraVideoBtn'),
    camDlgOpen: !!document.querySelector('#inAppCamDlg')?.open
  })`);
  assert.equal(desktopCheck.hasRecBtn, false);
  assert.equal(desktopCheck.camDlgOpen, false);

  assert.equal(browser.pageErrors.length, 0, `zero page runtime errors (got: ${browser.pageErrors.join(' | ')})`);
  console.log('ALL PASS (v29 inapp-camera + bg-upload + reps-stepper + Action Fei E2E + 8 screenshots verified)');
} finally {
  await browser.close();
  await proxy.close().catch(() => {});
  await srv.stop();
  await fsp.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}

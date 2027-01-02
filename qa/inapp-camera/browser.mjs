import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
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
    cdp, evalJS, setVp, waitExpr, clickEl, screenshot, pageErrors,
    async close() {
      cdp.close();
      killTree(proc);
      await sleep(220);
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// Install realistic Mock getUserMedia (Canvas-backed portrait stream) + Mock MediaRecorder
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
      // Gym rack silhouette scaled by zoom so 0.6x visually looks wider than 1.0x
      const s = z < 0.8 ? 0.78 : 1.08;
      ctx.save();
      ctx.translate(360, 620);
      ctx.scale(s, s);
      ctx.strokeStyle = 'rgba(242,163,101,0.22)';
      ctx.lineWidth = 4;
      ctx.strokeRect(-260, -340, 520, 620);
      // Barbell + plates silhouette
      ctx.fillStyle = '#2A3340';
      ctx.fillRect(-230, -8, 460, 16);
      ctx.fillStyle = '#E08A45';
      ctx.fillRect(-210, -76, 26, 152);
      ctx.fillRect(184, -76, 26, 152);
      ctx.fillStyle = '#384353';
      ctx.fillRect(-176, -54, 18, 108);
      ctx.fillRect(158, -54, 18, 108);
      // Rule-of-thirds guides
      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(-260, -110); ctx.lineTo(260, -110);
      ctx.moveTo(-260, 110); ctx.lineTo(260, 110);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = 'rgba(244,246,248,0.68)';
      ctx.font = '600 24px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText((deviceId === 'uw-2' ? '超广角物理镜头' : '后置主摄') + ' · ' + z.toFixed(1) + 'x 取景', 360, 260);
    };
    drawFrame(zoomVal);
    const stream = canvas.captureStream(15);
    const vTrack = stream.getVideoTracks()[0];
    let curZoom = zoomVal;
    const origStop = vTrack.stop.bind(vTrack);
    window.__qaCam.totalCreatedTracks += 1;
    vTrack.getSettings = () => ({ deviceId, width: 720, height: 1280, frameRate: 30, zoom: curZoom });
    vTrack.getCapabilities = () => window.__qaCam.mode === 'mainOnly'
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
      const reqId = constraints?.video?.deviceId?.exact || constraints?.video?.deviceId?.ideal || (window.__qaCam.mode === 'mainOnly' ? 'main-0' : 'main-0');
      const initZoom = window.__qaCam.mode === 'mainOnly' ? 1.0 : 0.6;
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
const browser = await launchBrowser();

async function checkHitAndContrast(selector, label) {
  const info = await browser.evalJS(`(()=>{
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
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
  assert.ok(info.w >= 44 && info.h >= 44, `${label} >=44x44 (got ${info.w}x${info.h})`);
  assert.ok(info.contrast >= 4.5, `${label} contrast >=4.5:1 (got ${info.contrast})`);
  return info;
}

try {
  // 1. Boot app at 360x475, connect self-host key, start push workout
  await browser.setVp(360, 475);
  await browser.cdp.send('Page.navigate', { url: `${srv.base}/preview/index.html` });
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

  const camGeo360 = await browser.evalJS(`(()=>{
    const dlg = $('#inAppCamDlg');
    const r = dlg.getBoundingClientRect();
    const vid = $('#inAppCamVideo').getBoundingClientRect();
    const pill = $('#inAppCamStatusPill')?.innerText || '';
    return {
      w: Math.round(r.width), h: Math.round(r.height),
      vw: innerWidth, vh: innerHeight,
      vidW: Math.round(vid.width), vidH: Math.round(vid.height),
      activeDeviceId: inAppCamState?.activeDeviceId || '',
      activeZoom: inAppCamState?.activeZoomValue || 0,
      appliedZooms: window.__qaCam.appliedZooms.slice(),
      pill,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1
    };
  })()`);
  assert.equal(camGeo360.w, 360, 'fullscreen overlay width 360');
  assert.equal(camGeo360.h, 475, 'fullscreen overlay height 475 (100dvh)');
  assert.equal(camGeo360.vidW, 360);
  assert.equal(camGeo360.vidH, 475);
  assert.equal(camGeo360.overflowX, false);
  assert.equal(camGeo360.activeDeviceId, 'uw-2', 'auto-selected ultra-wide physical rear lens');
  assert.equal(camGeo360.activeZoom, 0.6, 'auto-applied 0.6x zoom');
  assert.ok(camGeo360.pill.includes('0.6x') && camGeo360.pill.includes('720p'), 'spec badge shows 0.6x 720p: ' + camGeo360.pill);

  await checkHitAndContrast('#inAppCamCloseBtn', '#inAppCamCloseBtn');
  await checkHitAndContrast('#inAppCamNativeBtn', '#inAppCamNativeBtn');
  await checkHitAndContrast('#inAppCamZoom06Btn', '#inAppCamZoom06Btn');
  await checkHitAndContrast('#inAppCamZoom10Btn', '#inAppCamZoom10Btn');
  await checkHitAndContrast('#inAppCamShutterBtn', '#inAppCamShutterBtn');
  const zoomBtnCheck = await browser.evalJS(`({
    z06Text: $('#inAppCamZoom06Btn')?.textContent?.trim(),
    z06On: $('#inAppCamZoom06Btn')?.classList.contains('on'),
    z10Text: $('#inAppCamZoom10Btn')?.textContent?.trim(),
    z10On: $('#inAppCamZoom10Btn')?.classList.contains('on')
  })`);
  assert.equal(zoomBtnCheck.z06Text, '0.6x', '0.6x pill text must be 0.6x');
  assert.equal(zoomBtnCheck.z06On, true, '0.6x pill must be active by default');
  assert.equal(zoomBtnCheck.z10Text, '1x');
  assert.equal(zoomBtnCheck.z10On, false);
  await browser.screenshot('cam-fullscreen-06x-360x475.png');

  // Test 0.6x <-> 1x zoom pill toggle applies real zoom constraint
  await browser.clickEl('#inAppCamZoom10Btn', 'toggle zoom to 1x');
  await browser.waitExpr(`inAppCamState?.activeZoomValue === 1 && $('#inAppCamZoom10Btn')?.classList.contains('on')`, 'zoom switched to 1x');
  await browser.clickEl('#inAppCamZoom06Btn', 'toggle zoom back to 0.6x');
  await browser.waitExpr(`inAppCamState?.activeZoomValue === 0.6 && $('#inAppCamZoom06Btn')?.classList.contains('on')`, 'zoom switched back to 0.6x');

  // Also check 390x844 fullscreen layout
  await browser.setVp(390, 844);
  await sleep(140);
  const camGeo390 = await browser.evalJS(`(()=>{
    const r = $('#inAppCamDlg').getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), vw: innerWidth, vh: innerHeight };
  })()`);
  assert.equal(camGeo390.w, 390);
  assert.equal(camGeo390.h, 844);
  await checkHitAndContrast('#inAppCamShutterBtn', '#inAppCamShutterBtn@390');
  await browser.setVp(360, 475);
  await sleep(120);

  // Test manual lens switch + localStorage persistence across close & reopen
  await browser.clickEl('[data-a="inAppCamSwitchDevice"][data-v="main-0"]', 'manual switch to main-0');
  await browser.waitExpr(`!inAppCamState?.loading && inAppCamState?.activeDeviceId==='main-0'`, 'switched to main-0');
  const savedPref = await browser.evalJS(`JSON.parse(localStorage.getItem('training.inappCam.lens.v1') || '{}')`);
  assert.equal(savedPref.deviceId, 'main-0', 'manual lens choice persisted in localStorage');
  // Switch back to 0.6x ultra-wide before recording
  await browser.clickEl('[data-a="inAppCamSwitchDevice"][data-v="uw-2"]', 'switch back to uw-2');
  await browser.waitExpr(`!inAppCamState?.loading && inAppCamState?.activeDeviceId==='uw-2'`, 'switched back to uw-2');

  // 3. Start recording -> verify bitrate, live timer, screenshot -> stop -> verify track release & server upload
  await browser.clickEl('#inAppCamShutterBtn', 'start recording');
  await browser.waitExpr(`inAppCamState?.recording === true`, 'recording active');
  await sleep(1150);
  const recState = await browser.evalJS(`({
    timer: $('#inAppCamTimer')?.textContent || '',
    est: $('#inAppCamEstSize')?.textContent || '',
    opts: window.__qaCam.recorderOptions.at(-1)
  })`);
  assert.ok(/^\d\d:\d\d$/.test(recState.timer) && recState.timer !== '00:00', 'live timer advanced: ' + recState.timer);
  assert.ok(recState.est.includes('KB') || recState.est.includes('MB'), 'live size estimate visible: ' + recState.est);
  assert.equal(recState.opts.videoBitsPerSecond, 1350000, 'video bitrate locked at 1.35 Mbps');
  assert.equal(recState.opts.audioBitsPerSecond, 64000, 'audio bitrate locked at 64 kbps');
  await browser.screenshot('cam-recording-360x475.png');

  // Stop recording -> auto-stop tracks & upload directly into draft.media
  await browser.clickEl('#inAppCamShutterBtn', 'stop recording');
  await browser.waitExpr(`!$('#inAppCamDlg').open && (S().draft?.media || []).length === 1`, 'recording stopped and uploaded to server');
  const postRec = await browser.evalJS(`({
    stoppedTracks: window.__qaCam.stoppedTrackCount,
    totalTracks: window.__qaCam.totalCreatedTracks,
    allEnded: window.__qaCam.activeStreams.every(s => s.getTracks().every(t => t.readyState === 'ended')),
    media: S().draft.media[0],
    statusMsg: $('#mediaStatusMsg')?.textContent || ''
  })`);
  assert.equal(postRec.stoppedTracks, postRec.totalTracks, `all camera tracks strictly stopped (${postRec.stoppedTracks}/${postRec.totalTracks})`);
  assert.equal(postRec.allEnded, true, 'all stream tracks readyState === ended');
  assert.equal(postRec.media.kind, 'video');
  assert.equal(postRec.media.mime, 'video/webm', 'server normalized video/webm;codecs=... to video/webm');
  assert.ok(postRec.media.size > 0);
  console.log('ok - in-app 0.6x 720p recording stopped, all tracks released, uploaded to real server');

  // 4. Test main-camera-only HAL fallback hint (zero crash, shows hint + one-tap native fallback)
  await browser.evalJS(`${INSTALL_CAMERA_MOCK_JS}('mainOnly')`);
  await browser.clickEl('#mediaCameraVideoBtn', 'open in-app cam in mainOnly HAL mode');
  await browser.waitExpr(`$('#inAppCamDlg').open && !inAppCamState?.loading && !!document.querySelector('#inAppCamMainOnlyHint')`, 'mainOnly hint displayed');
  const mainOnlyInfo = await browser.evalJS(`({
    hint: $('#inAppCamMainOnlyHint')?.innerText || '',
    shutterDisabled: !!$('#inAppCamShutterBtn')?.disabled
  })`);
  assert.ok(mainOnlyInfo.hint.includes('当前浏览器仅开放主摄，可切原生相机'), 'mainOnly hint text: ' + mainOnlyInfo.hint);
  assert.equal(mainOnlyInfo.shutterDisabled, false, 'mainOnly mode still allows recording');
  await checkHitAndContrast('#inAppCamMainOnlyHint .inAppCamHintAction', 'mainOnly native camera fallback btn');
  await browser.clickEl('#inAppCamCloseBtn', 'close mainOnly cam');
  await browser.waitExpr(`!$('#inAppCamDlg').open`, 'mainOnly cam closed');
  const mainOnlyTracks = await browser.evalJS(`({ stopped: window.__qaCam.stoppedTrackCount, total: window.__qaCam.totalCreatedTracks })`);
  assert.equal(mainOnlyTracks.stopped, mainOnlyTracks.total, 'closing mainOnly cam releases all tracks');

  // 5. Album large video > 25 MB: shows restrained hint AND does not block upload!
  await browser.evalJS(`(()=>{
    // Create a File-like >25MB mock object whose size is ~28MB while upload body is lightweight to avoid huge memory copy in headless QA, OR real 26MB Blob!
    // Real 26 MB MP4 Blob uploads to localhost in <150ms and tests the real end-to-end streaming path!
    const bytes = new Uint8Array(26 * 1024 * 1024);
    bytes.set([0x00,0x00,0x00,0x18,0x66,0x74,0x79,0x70,0x6d,0x70,0x34,0x32], 0);
    const bigFile = new File([bytes], 'album-4k-bench.mp4', { type: 'video/mp4' });
    void handleMovementMediaFiles([bigFile], { source: 'album' });
    return true;
  })()`);
  await browser.waitExpr(`!!document.querySelector('#mediaLargeHintMsg') && (S().draft?.media || []).length === 2`, 'large album hint shown & upload succeeded');
  const largeHintInfo = await browser.evalJS(`({
    hint: $('#mediaLargeHintMsg')?.textContent || '',
    mediaCount: (S().draft?.media || []).length,
    lastSize: S().draft.media[1]?.size || 0
  })`);
  assert.ok(largeHintInfo.hint.includes('26 MB') && largeHintInfo.hint.includes('建议使用应用内 720p 录像更快上传'), 'large hint copy: ' + largeHintInfo.hint);
  assert.equal(largeHintInfo.mediaCount, 2, 'large album video was NOT blocked from uploading');
  assert.equal(largeHintInfo.lastSize, 26 * 1024 * 1024);
  await browser.screenshot('cam-large-album-hint-360x475.png');

  // Close drawer
  await browser.clickEl('#dlg [data-a="close"]', 'close drawer');
  await browser.waitExpr(`!$('#dlg').open`, 'drawer closed');

  // 6. Verify Set-Complete Action Fei (Push) -> Rest Waiting Spinning GIF + Summary Action Fei (Push/Pull/Legs)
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
  assert.equal(setComplete.actSrc, './assets/fei/fei-action-push.webp', 'push set complete uses bench Action Fei');
  assert.equal(setComplete.actNw, 743);
  assert.equal(setComplete.hasSpinSprite, false, 'zero spinning sprite in set complete');
  assert.equal(setComplete.picDisplay, 'none', 'spinning GIF hidden during celebrate moment');
  assert.equal(setComplete.overflowX, false);
  await browser.screenshot('set-complete-action-fei-360x475.png');

  // Wait for celebrate -> zen and confirm spinning squinting GIF takes over with SAME img node!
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
  assert.equal(restWaiting.hasActionImg, false, 'Action Fei removed after celebrate');
  assert.notEqual(restWaiting.picDisplay, 'none', 'spinning squinting GIF visible during rest waiting');
  assert.ok(restWaiting.imgCurSrc.endsWith('fei-rest-spin-squint.gif'));

  // Finish workout -> Summary Push Action Fei (no spin!) + capture summary-action-fei-push-360x475.png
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
    assert.equal(check.src, `./assets/fei/${expectFile}`, `summary split ${kind} uses ${expectFile}`);
    assert.equal(check.hasPRHalo, true, `summary split ${kind} PR keeps restrained gold halo`);
    assert.equal(check.hasSpinSprite, false, `summary split ${kind} zero spinning sprite`);
  }

  await browser.setVp(320, 568);
  await browser.evalJS(`document.documentElement.style.fontSize='200%';document.documentElement.classList.add('largeText');render();true`);
  await sleep(140);
  assert.equal(await browser.evalJS(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true, '320x568 200% summary zero overflow');
  await browser.evalJS(`document.documentElement.style.fontSize='';document.documentElement.classList.remove('largeText');render();true`);

  // 7. Desktop sandbox isolation check
  await browser.setVp(390, 844);
  await browser.cdp.send('Page.navigate', { url: `${srv.base}/desktop` });
  await browser.waitExpr(`document.readyState==='complete' && typeof isDesktopSandbox==='function' && isDesktopSandbox()===true`, 'desktop sandbox loaded');
  await browser.evalJS(`db.blank = normalizeSpace(null, false); newDraft(0, today(), false); true`);
  await browser.waitExpr(`page==='train' && !!document.querySelector('#trainMediaBtn')`, 'desktop train view');
  await browser.clickEl('#trainMediaBtn', 'open media sheet in desktop sandbox');
  await browser.waitExpr(`$('#dlg').open && !!document.querySelector('#mediaUnavailableNotice')`, 'desktop notice visible');
  const desktopCheck = await browser.evalJS(`({
    hasRecBtn: !!document.querySelector('#mediaCameraVideoBtn'),
    camDlgOpen: !!document.querySelector('#inAppCamDlg')?.open
  })`);
  assert.equal(desktopCheck.hasRecBtn, false, 'desktop sandbox hides in-app recorder entry');
  assert.equal(desktopCheck.camDlgOpen, false);

  assert.equal(browser.pageErrors.length, 0, `zero page runtime errors (got: ${browser.pageErrors.join(' | ')})`);
  console.log('ALL PASS (inapp-camera browser E2E + 6 screenshots verified)');
} finally {
  await browser.close();
  await srv.stop();
  await fsp.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}

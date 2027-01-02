import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const previewRoot = path.join(repoRoot, 'preview');
const evidenceDir = path.join(repoRoot, 'qa', 'fei-companion', 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });
for (const stale of ['rest-loaf-360x475.png']) {
  try { fs.unlinkSync(path.join(evidenceDir, stale)); } catch {}
}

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
const VIEWPORTS = [
  { name: '360x475', width: 360, height: 475 },
  { name: '360x764', width: 360, height: 764 },
  { name: '390x844', width: 390, height: 844 }
];
const ASSETS = {
  'fei-front-sit.webp': [432, 560],
  'fei-side-left.webp': [620, 550],
  'fei-side-right.webp': [620, 484],
  'fei-3d-zen-hero.webp': [319, 491],
  'fei-3d-spin-4x4.webp': [768, 768],
  'fei-face-hd.webp': [357, 360],
  'fei-avatar-128.webp': [128, 128],
  'fei-paw-hd.webp': [144, 300],
  'fei-action-push.webp': [743, 760],
  'fei-action-pull.webp': [760, 692],
  'fei-action-legs.webp': [760, 680],
  'fei-ink-push.webp': [744, 758],
  'fei-ink-pull.webp': [760, 691],
  'fei-ink-legs.webp': [760, 644],
  'fei-bauhaus-push.webp': [744, 754],
  'fei-bauhaus-pull.webp': [760, 674],
  'fei-bauhaus-legs.webp': [760, 672],
  'fei-vinyl-push.webp': [744, 759],
  'fei-vinyl-pull.webp': [760, 658],
  'fei-vinyl-legs.webp': [760, 636],
  'fei-rest-spin-squint.gif': [400, 400],
  'fei-rest-spin-squint-static.webp': [400, 400]
};
const REQUIRED_EVIDENCE = [
  'train-warmup-360x475.png',
  'train-pace-360x475.png',
  'train-prefill-notice-360x475.png',
  'train-celebrate-360x475.png',
  'rest-zen-360x475.png',
  'rest-ready-360x475.png',
  'between-rest-360x475.png',
  'rest-cross-origin-360x475.png',
  'share-push-900.png',
  'share-pull-pr-900.png',
  'share-legs-900.png',
  'share-bodyweight-900.png',
  'share-photo-900.png',
  'share-view-360x475.png'
];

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
    try { const value = await fn(); if (value) return value; } catch (err) { lastErr = err; }
    await sleep(70);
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

async function testRealServerAssets() {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fitness-fei-server-qa-'));
  const dataDir = path.join(tmpRoot, 'data');
  await fs.promises.mkdir(dataDir, { recursive: true });
  const port = await freePort();
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    ENV_FILE: path.join(dataDir, 'server.env'),
    DESKTOP_SANDBOX_DIR: path.join(tmpRoot, 'desktop-sandbox'),
    SNAPSHOT_SOURCE_FILE: path.join(tmpRoot, 'missing-snapshot.json'),
    HOST: '127.0.0.1',
    PORT: String(port),
    SYNC_ACCESS_KEY: 'qa-fei-server-key-' + 'x'.repeat(32),
    MAX_BACKUPS: '2',
    CORS_ORIGIN: ''
  };
  delete env.ORCA_WEBHOOK_URL;
  let proc = null;
  let log = '';
  try {
    proc = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
      cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe']
    });
    proc.stdout.on('data', d => { log += d.toString('utf8'); });
    proc.stderr.on('data', d => { log += d.toString('utf8'); });
    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => { try { const r = await fetch(`${base}/api/health`); return r.ok; } catch { return false; } }, 'real server health', 20000);
    const indexRes = await fetch(`${base}/preview/index.html`);
    assert.equal(indexRes.status, 200, 'real server serves preview/index.html');
    const indexHtml = await indexRes.text();
    assert.ok(indexHtml.includes('fei-studio-v2-assets-inline'), 'real server serves V2 integrated app');
    for (const file of Object.keys(ASSETS)) {
      const r = await fetch(`${base}/preview/assets/fei/${file}`);
      assert.equal(r.status, 200, `real server status for ${file}`);
      const expectedMime = file.endsWith('.gif') ? /^image\/gif\b/i : /^image\/webp\b/i;
      assert.match(r.headers.get('content-type') || '', expectedMime, `real server content-type for ${file}`);
      const buf = Buffer.from(await r.arrayBuffer());
      const disk = fs.readFileSync(path.join(previewRoot, 'assets', 'fei', file));
      assert.equal(buf.length, disk.length, `${file} byte length matches file`);
      if (file.endsWith('.gif')) {
        assert.equal(buf.subarray(0, 6).toString('ascii'), 'GIF89a');
      } else {
        assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF');
        assert.equal(buf.subarray(8, 12).toString('ascii'), 'WEBP');
      }
    }
    assert.ok(!log.includes('qa-fei-server-key'), 'server log must not leak access key');
    console.log('ok - real server/server.mjs serves preview + 13 Fei assets (12 WebP image/webp + 1 GIF image/gif)');
  } finally {
    killTree(proc);
    await sleep(250);
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

function createFakeBackend() {
  const state = {
    record: { exists: false, state: null, updatedAt: null, revision: 0, mutationId: null },
    calls: []
  };
  state.reset = () => {
    state.record = { exists: false, state: null, updatedAt: null, revision: 0, mutationId: null };
    state.calls.length = 0;
  };
  state.setRemote = (payloadState, revision = null) => {
    state.record = {
      exists: true,
      state: structuredClone(payloadState),
      updatedAt: new Date().toISOString(),
      revision: revision == null ? state.record.revision + 1 : revision,
      mutationId: 'qa-remote-' + (revision == null ? state.record.revision + 1 : revision)
    };
  };
  return state;
}

function startServer(backend) {
  const types = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif'
  };
  const sendJson = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const readBody = req => new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const method = (req.method || 'GET').toUpperCase();
      if (url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, hasWebhook: false, authRequired: true, selfHostOnly: true, updatedAt: backend.record.updatedAt });
        return;
      }
      if (url.pathname === '/api/state') {
        if (method === 'GET') {
          sendJson(res, 200, {
            ok: true, exists: backend.record.exists, state: backend.record.state,
            updatedAt: backend.record.updatedAt, revision: backend.record.revision
          });
          return;
        }
        if (method === 'POST') {
          const raw = await readBody(req);
          const parsed = JSON.parse(raw || '{}');
          if (parsed.mutationId && backend.record.exists && backend.record.mutationId === parsed.mutationId) {
            sendJson(res, 200, {
              ok: true, exists: true, updatedAt: backend.record.updatedAt,
              revision: backend.record.revision, mutationId: backend.record.mutationId
            });
            return;
          }
          if (Number.isInteger(parsed.baseRevision) && parsed.baseRevision !== backend.record.revision) {
            sendJson(res, 409, { ok: false, error: 'State revision changed' });
            return;
          }
          backend.record = {
            exists: true, state: structuredClone(parsed.state), updatedAt: new Date().toISOString(),
            revision: backend.record.revision + 1,
            mutationId: typeof parsed.mutationId === 'string' ? parsed.mutationId : null
          };
          backend.calls.push({ method, url: url.pathname, revision: backend.record.revision });
          sendJson(res, 200, { ok: true, exists: true, updatedAt: backend.record.updatedAt, revision: backend.record.revision, mutationId: backend.record.mutationId });
          return;
        }
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      if (url.pathname.startsWith('/api/')) { sendJson(res, 404, { ok: false, error: 'Not Found' }); return; }
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'preview/index.html';
      const filePath = path.resolve(repoRoot, rel);
      if (!filePath.startsWith(path.resolve(repoRoot)) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      if (path.resolve(filePath) === path.resolve(previewRoot, 'index.html')) {
        let html = fs.readFileSync(filePath, 'utf8');
        html = html.replace('<head>', '<head>\n<script>window.__FITNESS_SELFHOST_ONLY__=true;</script>');
        res.writeHead(200, { 'Content-Type': types['.html'], 'Cache-Control': 'no-store' });
        res.end(html);
        return;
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

async function launchBrowser() {
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-fei-browser-'));
  const proc = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-sync',
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank'
  ], { stdio: 'ignore' });
  const version = await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`); return r.ok ? r.json() : null; }, 'browser debug endpoint', 20000);
  assert.ok(version.webSocketDebuggerUrl);
  const target = await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`); return (await r.json()).find(p => p.type === 'page'); }, 'browser page target', 10000);
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('Network.enable');
  await cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', platform: 'Linux armv8l' });
  const pageErrors = [];
  const consoleErrors = [];
  cdp.on('Runtime.exceptionThrown', p => pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'page error'));
  cdp.on('Runtime.consoleAPICalled', p => { if (p.type === 'error') consoleErrors.push((p.args || []).map(a => a.value || a.description || '').join(' ')); });
  const evalJS = async expression => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed') + '\n' + expression.slice(0, 280));
    return res.result.value;
  };
  const setVp = async (w, h) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: true, screenWidth: w, screenHeight: h });
    await sleep(120);
  };
  const screenshot = async name => {
    await evalJS(`(()=>{const l=document.querySelector('#live');if(l)l.innerHTML='';window.scrollTo(0,0);return true})()`);
    await sleep(70);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const buf = Buffer.from(shot.data, 'base64');
    assert.ok(buf.length > 1000, 'screenshot bytes');
    fs.writeFileSync(path.join(evidenceDir, name), buf);
    console.log(`ok - evidence screenshot ${name} (${buf.length} bytes)`);
    return buf.length;
  };
  const clickAt = async (x, y) => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  return {
    cdp, evalJS, pageErrors, consoleErrors, setVp, screenshot, clickAt,
    close: async () => {
      cdp.close();
      killTree(proc);
      await sleep(260);
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
    }
  };
}

function savePngDataUrl(dataUrl, filename) {
  const match = /^data:image\/png;base64,(.+)$/.exec(dataUrl || '');
  assert.ok(match, 'PNG data URL expected for ' + filename);
  const buf = Buffer.from(match[1], 'base64');
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'PNG signature');
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
  assert.equal(width, 900, filename + ' width');
  assert.ok(buf.length > 20000, filename + ' has meaningful PNG bytes');
  fs.writeFileSync(path.join(evidenceDir, filename), buf);
  return { width, height, bytes: buf.length };
}

let activeBrowser = null, activeServer = null;
async function main() {
  await testRealServerAssets();

  const backend = createFakeBackend();
  const { server, port } = await startServer(backend);
  activeServer = server;
  const base = `http://127.0.0.1:${port}`;
  const browser = await launchBrowser();
  activeBrowser = browser;
  const { cdp, evalJS, pageErrors, consoleErrors, setVp, screenshot, clickAt } = browser;

  const bootExpr = `document.readyState==='complete' && typeof newDraft==='function' && typeof handle==='function' && typeof S==='function' && typeof FeiStudioV2==='object' && typeof feiCompanionEnabled==='function'`;
  const waitExpr = (expr, label, timeout = 12000) => waitFor(async () => { try { return !!(await evalJS(`(${expr})`)); } catch { return false; } }, label, timeout);
  const js = async expr => JSON.parse(await evalJS(`JSON.stringify(${expr})`));
  const clickAny = async (selector, label = selector) => {
    const info = await evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});if(!el)return {ok:false};
      el.scrollIntoView({block:'center',inline:'nearest'});
      const r=el.getBoundingClientRect(),cs=getComputedStyle(el);
      return {ok:true,left:r.left,top:r.top,width:r.width,height:r.height,vw:innerWidth,vh:innerHeight,disabled:!!el.disabled,display:cs.display,visibility:cs.visibility,opacity:cs.opacity,text:(el.textContent||'').trim()};
    })()`);
    assert.ok(info.ok, `missing clickable element ${label}`);
    assert.ok(info.width > 0 && info.height > 0 && info.display !== 'none' && info.visibility !== 'hidden' && Number(info.opacity) > 0.05, `clickable hidden ${label}: ${JSON.stringify(info)}`);
    assert.ok(!info.disabled, `clickable disabled ${label}`);
    const x = Math.max(1, Math.min(info.vw - 1, info.left + info.width / 2));
    const y = Math.max(1, Math.min(info.vh - 1, info.top + info.height / 2));
    await clickAt(x, y);
    await sleep(100);
    return info;
  };
  const clickVisible = async (selector, label = selector) => {
    const info = await evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});if(!el)return {ok:false};
      const r=el.getBoundingClientRect(),cs=getComputedStyle(el);
      return {ok:true,left:r.left,top:r.top,width:r.width,height:r.height,vw:innerWidth,vh:innerHeight,disabled:!!el.disabled,display:cs.display,visibility:cs.visibility,opacity:cs.opacity};
    })()`);
    assert.ok(info.ok && info.width > 0 && info.height > 0 && info.display !== 'none' && info.visibility !== 'hidden', `missing visible clickable ${label}`);
    assert.ok(!info.disabled, `disabled ${label}`);
    assert.ok(info.left >= -0.5 && info.top >= -0.5 && info.left + info.width <= info.vw + 0.5 && info.top + info.height <= info.vh + 0.5, `${label} not fully in viewport: ${JSON.stringify(info)}`);
    await clickAt(Math.min(info.vw - 1, info.left + info.width / 2), Math.min(info.vh - 1, info.top + info.height / 2));
    await sleep(90);
    return info;
  };
  const setVpName = async name => {
    const vp = VIEWPORTS.find(v => v.name === name);
    await setVp(vp.width, vp.height);
    await sleep(80);
    return vp;
  };
  const resetPage = async ({ sync = false } = {}) => {
    const url = sync ? `${base}/preview/index.html?mobile=1` : `${base}/preview/index.html?preview=private&mobile=1`;
    await cdp.send('Page.navigate', { url });
    await waitExpr(bootExpr, 'initial app boot');
    await evalJS(`(()=>{try{localStorage.clear()}catch{};return true})()`);
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitExpr(bootExpr, 'clean app boot');
    await evalJS(`render();true`);
  };
  const installGeo = async () => {
    await evalJS(`(()=>{
      const rect=e=>{const el=typeof e==='string'?document.querySelector(e):e;if(!el)return null;const b=el.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),l:+b.left.toFixed(1),r:+b.right.toFixed(1),w:+b.width.toFixed(1),h:+b.height.toFixed(1)}};
      const hit=e=>{if(!e)return false;const b=e.getBoundingClientRect();if(b.width<1||b.height<1||b.top<-0.5||b.left<-0.5||b.bottom>innerHeight+0.5||b.right>innerWidth+0.5)return false;const at=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return !!at&&(at===e||e.contains(at)||e.closest('button,label,[role="button"]')===at)};
      window.__qa={rect,hit};
      window.__qa.trainGeo=function(){
        const stage=document.querySelector('.trainStage'),hero=document.querySelector('.heroStage'),perch=document.querySelector('.fei-perch'),restDepth=document.querySelector('.fei-rest-depth');
        const railWrap=document.querySelector('.setRailWrap'),rail=document.querySelector('.setRail'),cta=document.querySelector('.trainCtaBar'),floatBar=document.querySelector('.floatRestBar'),avatar=document.querySelector('.fei-float-avatar');
        const img=document.querySelector('.fei-perch .fei-studio-img, .fei-rest-depth .fei-studio-img');
        const actor=document.querySelector('.fei-perch .fei-3d-actor, .fei-rest-depth .fei-3d-actor, .fei-perch .fei-studio-img, .fei-rest-depth .fei-studio-img');
        const raw=[...document.querySelectorAll('.trainStage button:not([disabled]), .trainStage [role="button"], .fei-perch-actor, .fei-rest-visual[data-fei-tap], .floatRestMain, .floatRestSkip')].filter(el=>{
          if(el.closest('#dlg'))return false;const cs=getComputedStyle(el),b=el.getBoundingClientRect();
          return b.width>1&&b.height>1&&cs.display!=='none'&&cs.visibility!=='hidden'&&Number(cs.opacity)>0.05;
        });
        const unique=[];for(const el of raw){if(!unique.includes(el)&&!unique.some(u=>u.contains(el)||el.contains(u)))unique.push(el)};
        const hits=unique.map(el=>({a:el.dataset?.a||'',cls:String(el.className||'').slice(0,48),hit:hit(el),w:+el.getBoundingClientRect().width.toFixed(1),h:+el.getBoundingClientRect().height.toFixed(1)}));
        const badHits=hits.filter(h=>!h.hit);
        const overlaps=[];
        for(let i=0;i<unique.length;i++)for(let j=i+1;j<unique.length;j++){
          const a=unique[i],b=unique[j];if(a===b||a.contains(b)||b.contains(a))continue;
          const ar=a.getBoundingClientRect(),br=b.getBoundingClientRect();
          const ox=Math.min(ar.right,br.right)-Math.max(ar.left,br.left),oy=Math.min(ar.bottom,br.bottom)-Math.max(ar.top,br.top);
          if(ox>0.5&&oy>0.5)overlaps.push((a.dataset?.a||a.className||a.tagName)+'/'+(b.dataset?.a||b.className||b.tagName));
        }
        const blockOverlaps=[];
        const checkChildren=(parent,label)=>{if(!parent)return;const kids=[...parent.children].filter(el=>{
          const b=el.getBoundingClientRect(),cs=getComputedStyle(el);return b.height>0.5&&b.width>0.5&&cs.display!=='none'&&cs.position!=='absolute';
        });for(let i=0;i<kids.length-1;i++){const a=kids[i].getBoundingClientRect(),b=kids[i+1].getBoundingClientRect();if(a.bottom>b.top+0.6)blockOverlaps.push(label+':'+(kids[i].className||kids[i].id)+'>'+(kids[i+1].className||kids[i+1].id));}};
        checkChildren(document.querySelector('.restHero'),'restHero');
        checkChildren(hero,'heroStage');
        const ps=getComputedStyle(perch||document.body);
        const copy=document.querySelector('.fei-perch-copy');
        const copyStyle=copy?getComputedStyle(copy):null;
        const copyTextEls=[...document.querySelectorAll('.fei-perch-copy .fei-whisper-tag, .fei-perch-copy .fei-whisper-line')];
        let copyText=null;
        if(copyTextEls.length){
          const rs=copyTextEls.map(e=>e.getBoundingClientRect());
          const l=Math.min(...rs.map(r=>r.left)),t=Math.min(...rs.map(r=>r.top)),r=Math.max(...rs.map(r=>r.right)),b=Math.max(...rs.map(r=>r.bottom));
          copyText={t:+t.toFixed(1),b:+b.toFixed(1),l:+l.toFixed(1),r:+r.toFixed(1),w:+(r-l).toFixed(1),h:+(b-t).toFixed(1)};
        }
        const fab=document.querySelector('#feedbackFab');
        const fabRect=rect(fab),fabStyle=fab?getComputedStyle(fab):null;
        const fabVisible=!!(fab&&fabRect&&fabRect.w>1&&fabRect.h>1&&fabStyle.display!=='none'&&fabStyle.visibility!=='hidden'&&Number(fabStyle.opacity)>0.05);
        const sprites=[...document.querySelectorAll('.fei-3d-actor')].filter(el=>{const cs=getComputedStyle(el),b=el.getBoundingClientRect();return b.width>0&&b.height>0&&cs.display!=='none'&&cs.visibility!=='hidden';}).map(el=>{const b=el.getBoundingClientRect(),cs=getComputedStyle(el);return {cls:String(el.className||''),l:+b.left.toFixed(1),t:+b.top.toFixed(1),w:+b.width.toFixed(2),h:+b.height.toFixed(2),cw:parseFloat(cs.width),ch:parseFloat(cs.height),bgSize:cs.backgroundSize,bgPos:cs.backgroundPosition,transform:cs.transform};});
        const restIns=restDepth?{state:restDepth.dataset.feiRest,cls:restDepth.className,pr:restDepth.dataset.feiPr||'',rect:rect(restDepth),whisper:restDepth.querySelector('.fei-rest-whisper')?.textContent||'',meta:restDepth.querySelector('.fei-rest-meta')?.textContent||'',clock:restDepth.querySelector('#clock')?.textContent||'',prBadge:restDepth.querySelector('.prBadge')?.textContent||'',halo:!!restDepth.querySelector('.fei-rest-halo'),haloPR:!!restDepth.querySelector('.fei-rest-halo.is-pr')}:null;
        const legacyRest={has:!!document.querySelector('.restBigClock'),clock:document.querySelector('.restBigClock')?.textContent||'',eyebrow:document.querySelector('.restHero>.restEyebrow')?.textContent||''};
        return {
          w:innerWidth,h:innerHeight,sw:document.documentElement.scrollWidth,sh:document.documentElement.scrollHeight,scrollY:window.scrollY,
          score:getComputedStyle(document.querySelector('.fei-perch')||document.body).cssText,
          perchCount:document.querySelectorAll('.fei-perch').length,restDepthCount:document.querySelectorAll('.fei-rest-depth').length,
          floatBar:!!floatBar,floatRest:rect(floatBar),
          avatar:avatar?{src:avatar.getAttribute('src')||avatar.src,nw:avatar.naturalWidth,nh:avatar.naturalHeight,rect:rect(avatar),accent:getComputedStyle(avatar).getPropertyValue('--fei-accent-rgb').trim(),shadow:getComputedStyle(avatar).boxShadow}:null,
          perch:rect(perch),
          perchStyle:perch?{borderTop:ps.borderTopWidth,borderRight:ps.borderRightWidth,borderBottom:ps.borderBottomWidth,borderLeft:ps.borderLeftWidth,shadow:ps.boxShadow,bg:ps.backgroundColor}:null,
          perchMode:perch?.dataset.feiPerch||'',perchClass:perch?.className||'',perchInStage:!!(stage&&perch&&stage.contains(perch)),perchInHero:!!(hero&&perch&&hero.contains(perch)),heroLastPerch:!!(hero&&perch&&hero.lastElementChild===perch),
          decline:hero&&perch?+(hero.getBoundingClientRect().bottom-perch.getBoundingClientRect().bottom).toFixed(1):null,
          perchImg:img?{src:img.getAttribute('src')||'',nw:img.naturalWidth,nh:img.naturalHeight,h:+img.getBoundingClientRect().height.toFixed(1),anim:getComputedStyle(img).animationName,display:getComputedStyle(img).display,visibility:getComputedStyle(img).visibility}:null,
          actor:actor?{anim:getComputedStyle(actor).animationName,display:getComputedStyle(actor).display,w:+actor.getBoundingClientRect().width.toFixed(1),h:+actor.getBoundingClientRect().height.toFixed(1),bgImage:getComputedStyle(actor).backgroundImage}:null,
          perchActorBox:rect(document.querySelector('.fei-perch-actor')),
          copy:copy?{box:rect(copy),text:copyText,textAlign:copyStyle.textAlign,alignItems:copyStyle.alignItems,paddingRight:copyStyle.paddingRight,paddingLeft:copyStyle.paddingLeft,paddingBottom:copyStyle.paddingBottom}:null,
          fab:{rect:fabRect,visible:fabVisible,cls:fab?.className||'',opacity:fabStyle?fabStyle.opacity:''},
          sprites,
          rest:restIns,legacyRest,
          blocks:{hero:rect(hero),perch:rect(perch),railWrap:rect(railWrap),rail:rect(rail),cta:rect(cta),restHero:rect(document.querySelector('.restHero')),floatBar:rect(floatBar)},
          railBottom:railWrap?+(railWrap.getBoundingClientRect().bottom.toFixed(1)):null,
          railHit:railWrap?hit(railWrap.querySelector('#openSetListBtn')||rail):null,
          ctaTop:cta?+(cta.getBoundingClientRect().top.toFixed(1)):null,
          hits, badHits, overlaps, blockOverlaps,
          v1:{trainStage:!!document.querySelector('.fei-train-stage'),restStage:!!document.querySelector('.fei-rest-stage'),mini:!!document.querySelector('.fei-mini-avatar')}
        };
      };
      return true;
    })()`);
  };

  const assertSpritesSquare = (geo, label) => {
    for (const sp of (geo.sprites || [])) {
      assert.ok(Math.abs(sp.w - sp.h) <= 0.05 && sp.cw === sp.ch, `${label}: .fei-3d-actor sprite must stay strictly 1:1 square (${JSON.stringify(sp)})`);
      assert.equal(sp.bgSize, '400% 400%', `${label}: .fei-3d-actor background-size 400% 400% (${sp.bgSize})`);
      const parts = String(sp.bgPos || '').trim().split(/\s+/).map(parseFloat);
      for (const p of parts) {
        const step = 100 / 3;
        assert.ok(Math.abs(p - Math.round(p / step) * step) <= 0.25, `${label}: sprite background-position must stay snapped to a 4x4 frame cell, never interpolate across neighbors (${sp.bgPos})`);
      }
    }
  };
  const assertGeoFits = (geo, label, { requirePerch = false, requireRest = false, allowFloat = false } = {}) => {
    assert.ok(geo.sw <= geo.w + 1, `${label}: no horizontal overflow (${geo.sw} > ${geo.w})`);
    assert.ok(geo.sh <= geo.h + 1, `${label}: no vertical overflow (${geo.sh} > ${geo.h}) ${JSON.stringify({sh: geo.sh, h: geo.h, blocks: geo.blocks})}`);
    if (geo.railBottom != null) {
      assert.ok(geo.railBottom <= geo.ctaTop + 1, `${label}: setRail bottom ${geo.railBottom} <= CTA top ${geo.ctaTop}`);
      assert.equal(geo.railHit, true, `${label}: setRail center hittable`);
    }
    assert.deepEqual(geo.badHits, [], `${label}: all visible controls/chips/CTA hit=true ${JSON.stringify(geo.badHits)}`);
    assert.deepEqual(geo.overlaps, [], `${label}: zero interactive overlaps`);
    assert.deepEqual(geo.blockOverlaps, [], `${label}: zero block overlaps ${JSON.stringify(geo.blockOverlaps)}`);
    assert.equal(geo.v1.trainStage || geo.v1.restStage || geo.v1.mini, false, `${label}: no V1 Fei DOM`);
    assertSpritesSquare(geo, label);
    if (requirePerch) assert.equal(geo.perchCount, 1, `${label}: single full Fei perch`);
    if (requireRest) assert.equal(geo.restDepthCount, 1, `${label}: single full Fei rest depth`);
    if (requirePerch && requireRest) assert.fail('cannot require both perch and rest depth simultaneously');
    if (requireRest) assert.equal(geo.perchCount, 0, `${label}: expanded rest hides perch`);
    if (!allowFloat) assert.equal(geo.floatBar, false, `${label}: no floating rest bar`);
  };
  const assertPerchHeight = (geo, expected, label) => {
    assert.ok(geo.perch && Math.abs(geo.perch.h - expected) <= 1.5, `${label}: perch height ${geo.perch?.h} expected ${expected}`);
    assert.ok(['borderTop', 'borderRight', 'borderBottom', 'borderLeft'].every(k => Math.abs(parseFloat(geo.perchStyle[k]) || 0) === 0), `${label}: perch frameless border`);
    assert.equal(geo.perchStyle.shadow, 'none', `${label}: perch no box shadow`);
    assert.ok(['rgba(0, 0, 0, 0)', 'transparent'].includes(geo.perchStyle.bg), `${label}: perch transparent background (${geo.perchStyle.bg})`);
  };
  const assertPerchCopyClearsFeedback = (geo, label) => {
    assert.ok(geo.copy && geo.copy.text && geo.copy.text.w > 0 && geo.copy.text.h > 0, `${label}: .fei-perch-copy has visible text region`);
    assert.equal(geo.copy.textAlign, 'left', `${label}: .fei-perch-copy text-align left`);
    assert.equal(geo.copy.alignItems, 'flex-start', `${label}: .fei-perch-copy align-items flex-start`);
    assert.ok(Math.abs(parseFloat(geo.copy.paddingRight) - 54) <= 0.6, `${label}: .fei-perch-copy padding-right 54px safe channel (${geo.copy.paddingRight})`);
    assert.ok(parseFloat(geo.copy.paddingLeft) >= 11.5 && parseFloat(geo.copy.paddingLeft) <= 14.5, `${label}: .fei-perch-copy padding-left 12-14px breathing gap (${geo.copy.paddingLeft})`);
    assert.ok(geo.perchActorBox && geo.copy.text.l - geo.perchActorBox.r >= 11 && geo.copy.text.l - geo.perchActorBox.r <= 15, `${label}: copy sits 12-14px beside Fei (${geo.copy.text.l - geo.perchActorBox.r})`);
    assert.ok(geo.fab && geo.fab.rect && geo.fab.visible && geo.fab.rect.w >= 18 && geo.fab.rect.h >= 38, `${label}: #feedbackFab visible edge tab`);
    const c = geo.copy.text, f = geo.fab.rect;
    const ox = Math.min(c.r, f.r) - Math.max(c.l, f.l);
    const oy = Math.min(c.b, f.b) - Math.max(c.t, f.t);
    assert.ok(!(ox > 0.5 && oy > 0.5), `${label}: .fei-perch-copy text region must not overlap #feedbackFab (copy ${JSON.stringify(c)}, fab ${JSON.stringify(f)})`);
  };

  // -------------------------------------------------------------------------
  // Flow 1: V2 assets, frameless perch warmup/active, tap spin/nod/pinUp, viewports
  // -------------------------------------------------------------------------
  await resetPage();
  await setVpName('360x475');
  await installGeo();
  const preloadInfo = JSON.parse(await evalJS(`(async()=>{
    const imgs=await FeiStudioV2.preloadAll('./assets/fei/');
    const loaded=FeiStudioV2.getLoadedAssets('./assets/fei/');
    const names=Object.values(FeiStudioV2.ASSET_FILES);
    const fetchInfo=await Promise.all(names.map(async f=>{
      const r=await fetch('./assets/fei/'+f);
      return {file:f,status:r.status,type:r.headers.get('content-type')||'',bytes:(await r.arrayBuffer()).byteLength};
    }));
    const dims={};
    for(const [k,img] of Object.entries(loaded)) dims[FeiStudioV2.ASSET_FILES[k]]=[img.naturalWidth,img.naturalHeight];
    return JSON.stringify({count:imgs.length,names:names.slice().sort(),dims,fetchInfo});
  })()`));
  assert.equal(preloadInfo.count, 22, 'FeiStudioV2.preloadAll loads all 22 Fei assets');
  assert.deepEqual(preloadInfo.names, Object.keys(ASSETS).sort());
  for (const f of Object.keys(ASSETS)) {
    assert.deepEqual(preloadInfo.dims[f], ASSETS[f], f + ' natural dimensions');
    const fi = preloadInfo.fetchInfo.find(x => x.file === f);
    assert.equal(fi.status, 200, f + ' status');
    const expectedMime = f.endsWith('.gif') ? /^image\/gif/i : /^image\/webp/i;
    assert.match(fi.type, expectedMime, f + ' content-type');
    assert.equal(fi.bytes, fs.statSync(path.join(previewRoot, 'assets', 'fei', f)).size, f + ' bytes');
  }
  console.log('ok - browser preloadAll + fetch verifies 13 Fei assets with expected dimensions and MIME');

  const seedSpace = async ({ withHistory = false, oneFormalFirst = false } = {}) => {
    await evalJS(`(()=>{
      db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
      let b=db.blank;
      b.plans[0]=${oneFormalFirst ? "[['杠铃卧推','胸',1,8],['上斜哑铃卧推','胸',2,10]]" : "[['杠铃卧推','胸',2,8],['上斜哑铃卧推','胸',2,10]]"};
      b.plans[1]=[['高位下拉','背',2,10]];
      b.plans[2]=[['杠铃深蹲','腿',2,8]];
      db.blank=normalizeSpace(b,false);
      S().trainGuideSeen=true;
      if(${withHistory}){
        const y=day(-1),t=dateObj(y).getTime()+6*3600000;
        S().days[y]={sessions:[{id:'hist-pr',kind:0,startedAt:t-600000,completedAt:t,durationSeconds:600,sets:[
          {id:'hist-1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t-500000}
        ],notes:{},samplePhotoId:''}],photos:[]};
      }else{ S().days={}; }
      saveLocalOnly();
      return true;
    })()`);
  };
  await seedSpace();
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(280);

  // Warmup perch across all viewports (screenshot required at 360x475).
  for (const vp of VIEWPORTS) {
    await setVpName(vp.name);
    await evalJS(`render();true`);
    await sleep(160);
    const geo = JSON.parse(await evalJS(`JSON.stringify(window.__qa.trainGeo())`));
    assertGeoFits(geo, vp.name + ' warmup', { requirePerch: true });
    assert.equal(geo.perchMode, 'warmup');
    assert.equal(geo.perchInHero, true, vp.name + ' warmup perch in heroStage');
    assert.equal(geo.heroLastPerch, true, vp.name + ' perch is last child of heroStage');
    const maxDecline = vp.height >= 680 ? 64 : 12;
    assert.ok(geo.decline >= -1 && geo.decline <= maxDecline, vp.name + ' perch sits cleanly inside hero bottom (decline ' + geo.decline + ')');
    assert.equal(geo.restDepthCount, 0);
    const expectedPerchH = vp.height >= 780 ? 126 : vp.height >= 680 ? 108 : vp.height <= 540 ? 76 : 82;
    assertPerchHeight(geo, expectedPerchH, vp.name + ' warmup');
    assertPerchCopyClearsFeedback(geo, vp.name + ' warmup');
    assert.ok(geo.actor.anim.includes('fei3dZenSway') && geo.actor.anim.includes('fei3dZenFrame'), vp.name + ' warmup 3D sway animation');
    assert.ok(geo.actor.bgImage.includes('fei-3d-spin-4x4.webp'), vp.name + ' warmup uses spin spritesheet');
    assert.equal(geo.perchImg, null, vp.name + ' warmup uses 3D sprite not img');
    if (vp.name === '360x475') await screenshot('train-warmup-360x475.png');
  }

  // Skip warmup -> active perch.
  await setVpName('360x475');
  await evalJS(`render();true`);
  await sleep(120);
  await clickAny('[data-a="skipWarmup"]', 'skip warmup');
  await waitExpr(`(()=>{const i=document.querySelector('.fei-perch .fei-studio-img');return i&&i.complete&&i.naturalWidth>0})()`, 'active front-sit WebP loaded');
  await sleep(200);
  const active375 = JSON.parse(await evalJS(`JSON.stringify(window.__qa.trainGeo())`));
  assertGeoFits(active375, '360x475 active', { requirePerch: true });
  assert.equal(active375.perchMode, 'active');
  assert.equal(active375.perchInHero, true);
  assert.equal(active375.heroLastPerch, true);
  assertPerchHeight(active375, 76, '360x475 active');
  assertPerchCopyClearsFeedback(active375, '360x475 active');
  assert.equal(active375.perchImg.src, './assets/fei/fei-front-sit.webp');
  assert.equal(active375.perchImg.nw, 432);
  assert.equal(active375.perchImg.nh, 560);
  assert.equal(active375.perchImg.anim, 'feiStudioBreathe');
  await screenshot('train-pace-360x475.png');

  // Active perch at standard viewports: 82px height and fit.
  for (const name of ['360x764', '390x844']) {
    const vp = await setVpName(name);
    await evalJS(`render();true`);
    await sleep(160);
    const geo = JSON.parse(await evalJS(`JSON.stringify(window.__qa.trainGeo())`));
    assertGeoFits(geo, name + ' active', { requirePerch: true });
    assert.equal(geo.perchMode, 'active');
    assertPerchHeight(geo, vp.height >= 780 ? 126 : 108, name + ' active');
    assertPerchCopyClearsFeedback(geo, name + ' active');
    assert.equal(geo.perchImg.nw, 432);
    assert.equal(geo.perchInHero && geo.heroLastPerch, true, name + ' perch mounted in heroStage bottom');
  }
  await setVpName('360x475');
  await evalJS(`render();true`);
  await sleep(150);

  // Tap-to-spin easter egg: 16-frame egg + quips cycle, no focus theft, no layout shift.
  const quips = JSON.parse(await evalJS(`JSON.stringify(FeiStudioV2.TAP_QUIPS)`));
  assert.equal(quips.length, 5);
  const beforeTap = JSON.parse(await evalJS(`(()=>{const r=s=>{const b=document.querySelector(s).getBoundingClientRect();return [b.left,b.top,b.width,b.height].map(x=>+x.toFixed(1))};
    return JSON.stringify({hero:r('.heroStage'),perch:r('.fei-perch'),actor:r('.fei-perch-actor'),copy:r('.fei-perch-copy'),weight:r('.heroReadoutBlock'),reps:r('#heroRepsTrigger'),sh:document.documentElement.scrollHeight,sw:document.documentElement.scrollWidth,scrollY:window.scrollY,active:document.activeElement?.tagName||'',entries:S().draft.entries[S().draft.currentSlot].length,page,dlg:document.querySelector('#dlg').open,whisper:document.querySelector('.fei-whisper-line')?.textContent||''});})()`));
  assert.equal(beforeTap.whisper, '专注这一组');
  await clickVisible('.fei-perch-actor', 'tap active Fei');
  const tap1 = JSON.parse(await evalJS(`(()=>{const actor=document.querySelector('.fei-perch-actor'),egg=actor.querySelector('.fei-spin-egg'),img=actor.querySelector('.fei-studio-img');
    const r=s=>{const b=document.querySelector(s).getBoundingClientRect();return [b.left,b.top,b.width,b.height].map(x=>+x.toFixed(1))};
    return JSON.stringify({cls:actor.className,hasEgg:!!egg,eggDisplay:egg?getComputedStyle(egg).display:'',eggAnim:egg?getComputedStyle(egg).animationName:'',eggDur:egg?getComputedStyle(egg).animationDuration:'',imgVis:img?getComputedStyle(img).visibility:'',whisper:actor.closest('.fei-perch').querySelector('.fei-whisper-line')?.textContent||'',hero:r('.heroStage'),perch:r('.fei-perch'),actor:r('.fei-perch-actor'),copy:r('.fei-perch-copy'),weight:r('.heroReadoutBlock'),reps:r('#heroRepsTrigger'),sh:document.documentElement.scrollHeight,sw:document.documentElement.scrollWidth,scrollY:window.scrollY,active:document.activeElement?.tagName||'',entries:S().draft.entries[S().draft.currentSlot].length,page,dlg:document.querySelector('#dlg').open});})()`));
  assert.ok(tap1.cls.includes('is-spin-egg'), 'tap adds is-spin-egg');
  assert.equal(tap1.hasEgg, true);
  assert.equal(tap1.eggDisplay, 'block');
  assert.equal(tap1.eggAnim, 'fei3dSpin16', 'tap plays 16-frame 3D spin');
  assert.equal(tap1.eggDur, '0.92s');
  assert.equal(tap1.imgVis, 'hidden', 'front-sit frozen hidden during egg spin');
  assert.equal(tap1.whisper, quips[0]);
  assert.equal(tap1.entries, beforeTap.entries, 'tap must not log a set');
  assert.equal(tap1.page, 'train');
  assert.equal(tap1.dlg, false);
  assert.equal(tap1.active, beforeTap.active, 'tap must not steal focus');
  assert.ok(!['INPUT', 'TEXTAREA', 'SELECT'].includes(tap1.active));
  for (const k of ['hero', 'perch', 'actor', 'copy', 'weight', 'reps']) assert.deepEqual(tap1[k], beforeTap[k], 'tap must not shift layout: ' + k);
  assert.equal(tap1.sh, beforeTap.sh);
  assert.equal(tap1.sw, beforeTap.sw);
  assert.equal(tap1.scrollY, beforeTap.scrollY);
  await sleep(1040);
  const tapEnd = JSON.parse(await evalJS(`JSON.stringify({cls:document.querySelector('.fei-perch-actor').className,eggDisplay:getComputedStyle(document.querySelector('.fei-spin-egg')).display,imgVis:getComputedStyle(document.querySelector('.fei-studio-img')).visibility})`));
  assert.ok(!tapEnd.cls.includes('is-spin-egg'), 'spin egg class clears after animation');
  assert.equal(tapEnd.eggDisplay, 'none');
  assert.equal(tapEnd.imgVis, 'visible');
  for (let i = 1; i < quips.length; i++) {
    await clickVisible('.fei-perch-actor', 'tap Fei quip ' + (i + 1));
    const q = await evalJS(`document.querySelector('.fei-whisper-line').textContent`);
    assert.equal(q, quips[i], `tap cycles quip ${i}`);
    await sleep(960);
  }
  await clickVisible('.fei-perch-actor', 'tap Fei quip wrap');
  assert.equal(await evalJS(`document.querySelector('.fei-whisper-line').textContent`), quips[0], 'tap quips wrap around');
  await sleep(960);
  console.log('ok - active perch tap spins 16-frame egg, cycles 5 quips, no focus theft or layout shift');

  // Weight + nod, then pinUp nod.
  await clickVisible('.stepCircle[data-v="w+"]', 'weight + button');
  const afterWeight = JSON.parse(await evalJS(`(()=>{const actor=document.querySelector('.fei-perch-actor'),img=actor.querySelector('.fei-studio-img');return JSON.stringify({nod:actor.classList.contains('is-nod'),anim:getComputedStyle(img).animationName,w:S().draft.setRows[S().draft.currentSlot][S().draft.activeRowIdx[S().draft.currentSlot]].w});})()`));
  assert.equal(afterWeight.nod, true, 'weight + triggers is-nod');
  assert.equal(afterWeight.anim, 'feiApproveNod', 'weight + plays approve nod animation');
  assert.ok(Number(afterWeight.w) > 0, 'weight + adjusted weight');
  await waitFor(async () => { try { return await evalJS(`!document.querySelector('.fei-perch-actor')?.classList.contains('is-nod')`); } catch { return false; } }, 'weight + nod auto-clear', 1100);
  const afterWeightClear = JSON.parse(await evalJS(`(()=>{const actor=document.querySelector('.fei-perch-actor'),img=actor.querySelector('.fei-studio-img');return JSON.stringify({nod:actor.classList.contains('is-nod'),anim:getComputedStyle(img).animationName});})()`));
  assert.equal(afterWeightClear.nod, false, 'normal modular .is-nod auto clears after animation');
  assert.equal(afterWeightClear.anim, 'feiStudioBreathe', 'weight + nod naturally restores base breathing animation');
  await evalJS(`(()=>{S().preferences.barbell_bench_press={mode:'pin',modeExplicit:true,unit:'kg',level:7,seconds:60,warmupSeconds:45,stepKg:2.5,stepLb:5};render();return true})()`);
  await sleep(140);
  const pinState = JSON.parse(await evalJS(`JSON.stringify({pinPlus:!!document.querySelector('.stepCircle[data-a="pinUp"]'),nod:!!document.querySelector('.fei-perch-actor.is-nod'),w:S().draft.setRows[S().draft.currentSlot][S().draft.activeRowIdx[S().draft.currentSlot]].pinLevel})`));
  assert.equal(pinState.pinPlus, true, 'pin mode renders pinUp button');
  assert.equal(pinState.nod, false, 'fresh pin mode render clears nod class');
  await clickVisible('.stepCircle[data-a="pinUp"]', 'pinUp button');
  const afterPin = JSON.parse(await evalJS(`(()=>{const actor=document.querySelector('.fei-perch-actor'),img=actor.querySelector('.fei-studio-img');return JSON.stringify({nod:actor.classList.contains('is-nod'),anim:getComputedStyle(img).animationName,level:S().draft.setRows[S().draft.currentSlot][S().draft.activeRowIdx[S().draft.currentSlot]].pinLevel});})()`));
  assert.equal(afterPin.nod, true, 'pinUp triggers is-nod');
  assert.equal(afterPin.anim, 'feiApproveNod', 'pinUp plays approve nod animation');
  assert.ok(afterPin.level > pinState.w, 'pinUp incremented level');
  await waitFor(async () => { try { return await evalJS(`!document.querySelector('.fei-perch-actor')?.classList.contains('is-nod')`); } catch { return false; } }, 'pinUp nod auto-clear', 1100);
  const afterPinClear = JSON.parse(await evalJS(`(()=>{const actor=document.querySelector('.fei-perch-actor'),img=actor.querySelector('.fei-studio-img');return JSON.stringify({nod:actor.classList.contains('is-nod'),anim:getComputedStyle(img).animationName});})()`));
  assert.equal(afterPinClear.nod, false, 'pinUp .is-nod auto clears after animation');
  assert.equal(afterPinClear.anim, 'feiStudioBreathe', 'pinUp nod restores base breathing animation');
  console.log('ok - weight + and pinUp trigger .is-nod which auto-clears and restores base breathing');

  // -------------------------------------------------------------------------
  // Flow 1b: 360x475 compact layout with warmupPrefillHint and/or draftPlanNotice
  // -------------------------------------------------------------------------
  const injectHistorySets = async sets => {
    await evalJS(`(()=>{
      const y=day(-1),t=dateObj(y).getTime();
      const sets=${JSON.stringify(sets)};
      sets.forEach((s,i)=>{s.id=s.id||('hist-set-'+i);s.loggedAt=t-420000+i*1000;});
      S().days[y]={sessions:[{id:'hist-prefill-notice',kind:0,startedAt:t-600000,completedAt:t,durationSeconds:600,sets,notes:{},samplePhotoId:''}],photos:[]};
      saveLocalOnly();return true;
    })()`);
  };
  const benchHistSets = [
    { id: 'hb1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 55, r: 8 },
    { id: 'hb2', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 55, r: 8 }
  ];
  const inclineHistSets = [
    { id: 'hi1', exerciseId: 'incline_dumbbell_press', name: '上斜哑铃卧推', muscle: '胸', mode: 'raw', w: 20, r: 10 },
    { id: 'hi2', exerciseId: 'incline_dumbbell_press', name: '上斜哑铃卧推', muscle: '胸', mode: 'raw', w: 20, r: 10 }
  ];
  const readNoticeUi = async () => JSON.parse(await evalJS(`(()=>{
    const box=e=>{if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),l:+b.left.toFixed(1),r:+b.right.toFixed(1),w:+b.width.toFixed(1),h:+b.height.toFixed(1),text:(e.innerText||e.textContent||'').trim()}};
    return JSON.stringify({
      hint:box(document.querySelector('.warmupPrefillHint')),
      notice:box(document.querySelector('#draftPlanNotice')),
      restore:box(document.querySelector('#draftPlanNotice [data-a="restoreCommonPlanActions"]')),
      hasOnlyNotice:!!document.querySelector('#draftPlanNotice')&&!document.querySelector('.warmupPrefillHint')
    });
  })()`));
  const assertRailControlsHit = async (label, expectRestore) => {
    const info = JSON.parse(await evalJS(`(()=>{
      const hit=e=>{if(!e)return false;const b=e.getBoundingClientRect();if(b.width<1||b.height<1||b.top<-0.5||b.left<-0.5||b.bottom>innerHeight+0.5||b.right>innerWidth+0.5)return false;const at=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return !!at&&(at===e||e.contains(at))};
      const manage=document.querySelector('#openSetListBtn');
      const chips=[...document.querySelectorAll('.setRail .setChip')];
      const restore=document.querySelector('#draftPlanNotice [data-a="restoreCommonPlanActions"]');
      return JSON.stringify({
        manage:!!manage&&hit(manage),
        chips:chips.map(c=>c.getBoundingClientRect().width>0),
        chipTopTexts:chips.map(c=>(c.querySelector('.setChipTop')?.textContent||'').trim()),
        chipCurrent:chips.filter(c=>c.classList.contains('isCurrent')||c.classList.contains('current')||c.getAttribute('aria-current')).length,
        restore:restore?hit(restore):null,
        restoreText:restore?(restore.textContent||'').trim():''
      });
    })()`));
    assert.equal(info.manage, true, `${label}: compact set rail button hit=true`);
    assert.ok(info.chips.length >= 2, `${label}: current + pending set chips rendered (${info.chips.length})`);
    assert.ok(info.chips.every(Boolean), `${label}: all current/pending set chips visible ${JSON.stringify(info.chips)}`);
    if (expectRestore) {
      assert.equal(info.restore, true, `${label}: 恢复常用计划动作 button hit=true`);
      assert.ok(info.restoreText.includes('恢复常用计划动作'), `${label}: restore button text`);
    } else {
      assert.equal(info.restore, null, `${label}: no plan-diff notice`);
    }
    return info;
  };
  const assertCompactPerch = (geo, label) => {
    assertGeoFits(geo, label, { requirePerch: true });
    if (geo.perchMode !== 'active') assert.ok(geo.sprites.length >= 1, `${label}: visible 3D sprite expected`);
    assert.ok(geo.perch.h >= 56 && geo.perch.h <= 80, `${label}: perch height fits 360x475 (${geo.perch.h})`);
    assertPerchCopyClearsFeedback(geo, label);
  };

  // State 1: Phase 2 removes redundant warmupPrefillHint while still prefilling formal sets
  await resetPage();
  await setVpName('360x475');
  await installGeo();
  await seedSpace();
  await injectHistorySets([...benchHistSets, ...inclineHistSets]);
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(220);
  const hintUi = await readNoticeUi();
  assert.equal(hintUi.hint, null, 'Phase 2: redundant .warmupPrefillHint removed');
  assert.equal(hintUi.notice, null, 'no draftPlanNotice');
  const hintGeo = JSON.parse(await evalJS(`JSON.stringify(window.__qa.trainGeo())`));
  assert.equal(hintGeo.perchMode, 'warmup');
  assertCompactPerch(hintGeo, '360x475 warmup with history');
  await assertRailControlsHit('hint-only', false);

  // State 2: partial history keeps full plan structure (no #draftPlanNotice), regular active train after skipping warmup
  await resetPage();
  await setVpName('360x475');
  await installGeo();
  await seedSpace();
  await injectHistorySets(benchHistSets);
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(220);
  const warmPartialUi = await readNoticeUi();
  assert.ok(!warmPartialUi.hint && !warmPartialUi.notice && !warmPartialUi.restore, 'Phase 2: warmupPrefillHint and #draftPlanNotice absent');
  const partialExLen = await evalJS(`S().draft.ex.length`);
  assert.equal(partialExLen, 2, 'Phase 1: partial history preserves full plan exercise list');
  const bothGeo = JSON.parse(await evalJS(`JSON.stringify(window.__qa.trainGeo())`));
  assert.equal(bothGeo.perchMode, 'warmup');
  assertCompactPerch(bothGeo, '360x475 warmupPrefillHint with partial history');
  const bothRail = await assertRailControlsHit('warmup hint partial history', false);
  assert.ok(bothRail.chips.length >= 3, 'warmup chip + current + pending set chips rendered (' + bothRail.chips.length + ')');
  await screenshot('train-prefill-notice-360x475.png');
  await clickAny('[data-a="skipWarmup"]', 'skip warmup after partial history');
  await sleep(200);
  await waitExpr(`!document.querySelector('.warmupPrefillHint') && !document.querySelector('#draftPlanNotice')`, 'clean active state');
  const activeGeo = JSON.parse(await evalJS(`JSON.stringify(window.__qa.trainGeo())`));
  assert.equal(activeGeo.perchMode, 'active');
  assertGeoFits(activeGeo, '360x475 active after skip warmup', { requirePerch: true });
  await assertRailControlsHit('active clean', false);
  console.log('ok - 360x475 warmupPrefillHint fits <=475, partial history keeps full plan, and #draftPlanNotice is absent');

  // -------------------------------------------------------------------------
  // Flow 2: Non-PR celebrate -> zen -> ready, tick DOM identity, 360x475 fit
  // -------------------------------------------------------------------------
  await resetPage();
  await setVpName('360x475');
  await installGeo();
  await seedSpace();
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(200);
  await clickAny('[data-a="skipWarmup"]', 'skip warmup before celebrate');
  await sleep(140);
  await clickVisible('.trainPrimaryBtn[data-a="log"]', 'log first formal set');
  await sleep(70);
  const cel = JSON.parse(await evalJS(`JSON.stringify((()=>{
    const d=document.querySelector('.fei-rest-depth');const geo=window.__qa.trainGeo();
    const img=d?.querySelector('.fei-rest-spin-img'),pic=d?.querySelector('.fei-rest-spin-picture');
    const act=d?.querySelector('.fei-action-img');
    const ar=act?act.getBoundingClientRect():null;
    window.__feiCelNode=d;window.__feiCelImg=img;window.__feiCelPic=pic;window.__feiCelAct=act;
    return {geo,state:d?.dataset.feiRest,cls:d?.className,pr:d?.classList.contains('is-pr'),halo:!!d?.querySelector('.fei-rest-halo'),haloPR:!!d?.querySelector('.fei-rest-halo.is-pr'),legacySprite:!!d?.querySelector('.fei-3d-actor'),legacyImg:!!d?.querySelector('.fei-studio-img'),spinPicDisplay:pic?getComputedStyle(pic).display:'',actSrc:act?.getAttribute('src')||'',actCurSrc:act?.currentSrc||'',actNw:act?.naturalWidth||0,actNh:act?.naturalHeight||0,actW:ar?+ar.width.toFixed(1):0,actH:ar?+ar.height.toFixed(1):0,whisper:d?.querySelector('.fei-rest-whisper')?.textContent||'',meta:d?.querySelector('.fei-rest-meta')?.textContent||'',clock:d?.querySelector('#clock')?.textContent||'',prBadge:!!d?.querySelector('.prBadge')};
  })())`));
  assertGeoFits(cel.geo, '360x475 rest celebrate', { requireRest: true });
  assert.equal(cel.state, 'celebrate');
  assert.equal(cel.cls.includes('is-celebrate'), true);
  assert.equal(cel.pr, false);
  assert.equal(cel.halo, true);
  assert.equal(cel.haloPR, false);
  assert.equal(cel.legacySprite, false, 'rest celebrate has zero spinning 4x4 sprite');
  assert.equal(cel.legacyImg, false, 'rest celebrate has zero legacy studio img');
  assert.equal(cel.spinPicDisplay, 'none', 'rest celebrate hides spinning GIF while showing split Action Fei');
  assert.equal(cel.actSrc, './assets/fei/fei-action-push.webp', 'push set celebrate displays bench Action Fei');
  assert.ok(cel.actCurSrc.endsWith('fei-action-push.webp'), 'celebrate uses Action Fei WebP: ' + cel.actCurSrc);
  assert.equal(cel.actNw, 743);
  assert.equal(cel.actNh, 760);
  assert.ok(cel.actW >= 80 && cel.actH >= 80, `celebrate Action Fei visible (${cel.actW}x${cel.actH})`);
  assert.equal(cel.whisper, '本组完成');
  assert.ok(cel.meta.includes('组间休息') && cel.meta.includes('已完成'));
  assert.equal(cel.prBadge, false);
  await waitFor(async () => {
    try {
      return await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth');return d?.dataset.feiRest==='celebrate' && (d.querySelector('#clock')?.textContent||'')!==${JSON.stringify(cel.clock)};})()`);
    } catch { return false; }
  }, 'celebrate clock ticks while staying celebrate', 1300);
  const duringCel = JSON.parse(await evalJS(`JSON.stringify((()=>{
    const d=document.querySelector('.fei-rest-depth');
    return {same:d===window.__feiCelNode,imgSame:d?.querySelector('.fei-rest-spin-img')===window.__feiCelImg,actSame:d?.querySelector('.fei-action-img')===window.__feiCelAct,state:d?.dataset.feiRest,clock:d?.querySelector('#clock')?.textContent||''};
  })())`));
  assert.equal(duringCel.same, true, 'ticks during celebrate must not rebuild rest depth');
  assert.equal(duringCel.imgSame, true, 'pre-mounted rest spinning GIF img node identity preserved');
  assert.equal(duringCel.actSame, true, 'celebrate Action Fei img node identity preserved');
  assert.equal(duringCel.state, 'celebrate');
  assert.notEqual(duringCel.clock, cel.clock, `celebrate clock still ticks (${cel.clock} -> ${duringCel.clock})`);
  await screenshot('train-celebrate-360x475.png');
  await waitExpr(`document.querySelector('.fei-rest-depth')?.dataset.feiRest==='zen'`, 'celebrate switches to zen after ~1.6s', 4000);
  const zen = JSON.parse(await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth');const img=d.querySelector('.fei-rest-spin-img');const pic=d.querySelector('.fei-rest-spin-picture');const ir=img.getBoundingClientRect();window.__feiZenNode=d;window.__feiZenImg=img;const fill=d.querySelector('.fei-rest-rail-fill');window.__feiZenFill=fill.style.width;const geo=window.__qa.trainGeo();return JSON.stringify({geo,state:d.dataset.feiRest,cls:d.className,sameAsCelNode:d===window.__feiCelNode,sameAsCelImg:img===window.__feiCelImg,halo:!!d.querySelector('.fei-rest-halo'),hasActionImg:!!d.querySelector('.fei-action-img'),spinPicDisplay:pic?getComputedStyle(pic).display:'',legacySprite:!!d.querySelector('.fei-3d-actor'),imgCurSrc:img.currentSrc,imgW:+ir.width.toFixed(1),imgH:+ir.height.toFixed(1),whisper:d.querySelector('.fei-rest-whisper')?.textContent||'',clock:d.querySelector('#clock')?.textContent||'',fill:fill.style.width,prBadge:!!d.querySelector('.prBadge')});})()`));
  assertGeoFits(zen.geo, '360x475 rest zen', { requireRest: true });
  assert.equal(zen.state, 'zen');
  assert.equal(zen.cls.includes('is-zen'), true);
  assert.equal(zen.sameAsCelNode, true, 'celebrate -> zen updates rest depth in place without rebuilding');
  assert.equal(zen.sameAsCelImg, true, 'celebrate -> zen preserves GIF img node so spin never resets to frame 1');
  assert.equal(zen.halo, false, 'celebrate halo removed on zen');
  assert.equal(zen.hasActionImg, false, 'celebrate Action Fei removed on zen');
  assert.notEqual(zen.spinPicDisplay, 'none', 'zen reveals spinning squinting GIF');
  assert.equal(zen.legacySprite, false, 'zen no longer uses legacy 4x4 sprite');
  assert.ok(zen.imgCurSrc.endsWith('fei-rest-spin-squint.gif'));
  assert.ok(Math.abs(zen.imgW - zen.imgH) <= 0.5, `zen spinning Fei stays 1:1 (${zen.imgW}x${zen.imgH})`);
  assert.equal(zen.whisper, '组间恢复');
  assert.equal(zen.prBadge, false);
  await screenshot('rest-zen-360x475.png');
  // Tapping spinning Fei cycles Chinese whispers without rebuilding img!
  await clickVisible('.fei-rest-visual', 'tap rest spinning Fei');
  const zenTap = JSON.parse(await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth');return JSON.stringify({imgSame:d.querySelector('.fei-rest-spin-img')===window.__feiZenImg,whisper:d.querySelector('.fei-rest-whisper')?.textContent||''});})()`));
  assert.equal(zenTap.imgSame, true, 'tapping rest Fei preserves GIF img node');
  assert.ok(quips.includes(zenTap.whisper), 'tapping rest Fei shows Chinese whisper: ' + zenTap.whisper);
  // Tapping feel pill preserves GIF img node too!
  await clickVisible('.feelPill[data-v="easy"]', 'tap feel pill during rest');
  const zenFeel = JSON.parse(await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth');return JSON.stringify({imgSame:d.querySelector('.fei-rest-spin-img')===window.__feiZenImg,pressed:document.querySelector('.feelPill[data-v="easy"]')?.getAttribute('aria-pressed')});})()`));
  assert.equal(zenFeel.imgSame, true, 'tapping feel pill preserves GIF img node');
  assert.equal(zenFeel.pressed, 'true');
  await sleep(1100);
  const zenTick = JSON.parse(await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth'),f=d.querySelector('.fei-rest-rail-fill');return JSON.stringify({same:d===window.__feiZenNode,imgSame:d.querySelector('.fei-rest-spin-img')===window.__feiZenImg,state:d.dataset.feiRest,clock:d.querySelector('#clock')?.textContent||'',fill:f.style.width});})()`));
  assert.equal(zenTick.same, true, 'zen ticks must not rebuild rest depth DOM');
  assert.equal(zenTick.imgSame, true);
  assert.equal(zenTick.state, 'zen');
  assert.notEqual(zenTick.clock, zen.clock, 'zen clock text updates each second');
  assert.notEqual(zenTick.fill, zen.fill, 'zen rail fill width updates each second');
  console.log('ok - rest celebrate 1.6s -> zen preserves spinning GIF img identity across state switch, taps, feel and ticks');

  // Crossing 11s -> 10s updates rest depth in place -> ready (same spinning GIF img, zero rebuild).
  await evalJS(`(()=>{const d=S().draft;d.deadline=Date.now()+11300;save();render();return true})()`);
  await sleep(160);
  await waitExpr(`document.querySelector('.fei-rest-depth #clock')?.textContent==='00:11'`, 'clock reaches 00:11', 5000);
  const at11 = JSON.parse(await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth');window.__feiAt11=d;window.__feiAt11Img=d.querySelector('.fei-rest-spin-img');return JSON.stringify({state:d.dataset.feiRest,cls:d.className,clock:d.querySelector('#clock').textContent});})()`));
  assert.equal(at11.state, 'zen');
  assert.equal(at11.clock, '00:11');
  await waitExpr(`document.querySelector('.fei-rest-depth #clock')?.textContent==='00:10'`, 'clock reaches 00:10', 4000);
  await sleep(60);
  const at10 = JSON.parse(await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth');const img=d.querySelector('.fei-rest-spin-img');const before=getComputedStyle(d,'::before');window.__feiReadyNode=d;window.__feiReadyImg=img;return JSON.stringify({geo:window.__qa.trainGeo(),state:d.dataset.feiRest,cls:d.className,clock:d.querySelector('#clock')?.textContent||'',sameNode:d===window.__feiAt11,sameImg:img===window.__feiAt11Img,legacyImg:!!d.querySelector('.fei-studio-img'),imgSrc:img?.getAttribute('src')||'',imgCurSrc:img?.currentSrc||'',imgNw:img?.naturalWidth||0,beforeAnim:before.animationName,whisper:d.querySelector('.fei-rest-whisper')?.textContent||''});})()`));
  assertGeoFits(at10.geo, '360x475 rest ready', { requireRest: true });
  assert.equal(at10.state, 'ready');
  assert.equal(at10.cls.includes('is-ready'), true);
  assert.equal(at10.sameNode, true, '11s->10s crossing updates rest depth in place without rebuilding');
  assert.equal(at10.sameImg, true, '11s->10s crossing preserves spinning GIF img identity');
  assert.equal(at10.legacyImg, false, 'ready state no longer switches to static front-sit img');
  assert.equal(at10.clock, '00:10');
  assert.equal(at10.imgSrc, './assets/fei/fei-rest-spin-squint.gif');
  assert.ok(at10.imgCurSrc.endsWith('fei-rest-spin-squint.gif'));
  assert.equal(at10.imgNw, 400);
  assert.equal(at10.beforeAnim, 'feiSpotPulse');
  assert.equal(at10.whisper, '准备下一组');
  await screenshot('rest-ready-360x475.png');
  await waitExpr(`document.querySelector('.fei-rest-depth #clock')?.textContent!=='00:10'`, 'ready clock ticks down', 4000);
  const readyTick = JSON.parse(await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth');return JSON.stringify({same:d===window.__feiReadyNode,imgSame:d.querySelector('.fei-rest-spin-img')===window.__feiReadyImg,state:d.dataset.feiRest,clock:d.querySelector('#clock')?.textContent||''});})()`));
  assert.equal(readyTick.same, true, 'ready ticks must not rebuild rest depth DOM');
  assert.equal(readyTick.imgSame, true, 'ready spinning GIF img stays identical');
  assert.equal(readyTick.state, 'ready');
  assert.notEqual(readyTick.clock, '00:10', 'ready clock keeps ticking');

  // -------------------------------------------------------------------------
  // Flow 3: PR celebrate, collapsed float avatar (28px), celebrate persists
  // -------------------------------------------------------------------------
  await resetPage();
  await setVpName('360x475');
  await installGeo();
  await seedSpace();
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(180);
  // Inject prior PR baseline after draft creation so draftPlanNotice does not steal 360x475 height.
  await evalJS(`(()=>{const y=day(-1),t=dateObj(y).getTime()+6*3600000;S().days[y]={sessions:[{id:'hist-pr',kind:0,startedAt:t-600000,completedAt:t,durationSeconds:600,sets:[
    {id:'hist-1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t-500000}
  ],notes:{},samplePhotoId:''}],photos:[]};saveLocalOnly();return true})()`);
  await sleep(120);
  await clickAny('[data-a="skipWarmup"]', 'skip warmup before PR set');
  await sleep(120);
  await evalJS(`(()=>{const d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),rObj=rows[activeRowIndex(d,row)];rObj.w=62.5;rObj.r=8;syncDraftInput(d,row,rObj);lock=0;render();return true})()`);
  await sleep(120);
  await clickVisible('.trainPrimaryBtn[data-a="log"]', 'log PR set');
  await sleep(70);
  const prCel = JSON.parse(await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth');const last=S().draft.entries[S().draft.currentSlot].at(-1);return JSON.stringify({state:d?.dataset.feiRest,pr:d?.dataset.feiPr,cls:d?.className,haloPR:!!d?.querySelector('.fei-rest-halo.is-pr'),whisper:d?.querySelector('.fei-rest-whisper')?.textContent||'',prBadge:d?.querySelector('.prBadge')?.textContent||'',target:last?.pr});})()`));
  assert.equal(prCel.state, 'celebrate');
  assert.equal(prCel.pr, '1');
  assert.equal(prCel.cls.includes('is-celebrate is-pr'), true);
  assert.equal(prCel.haloPR, true, 'PR celebrate uses gold halo');
  assert.equal(prCel.whisper, '刷新纪录');
  assert.equal(prCel.prBadge, '最重纪录');
  assert.equal(prCel.target, 'weight');

  // Collapse during celebrate via rest timer sheet: float bar 28px avatar + top celebrate PR perch 68px.
  await clickVisible('#clock[data-a="openRestTimerSheet"]', 'open timer sheet during PR celebrate');
  await waitExpr(`document.querySelector('#dlg')?.open && !!document.querySelector('#dlg [data-a="collapseRest"]')`, 'collapse button in timer sheet');
  await clickVisible('#dlg [data-a="collapseRest"]', 'collapse rest during PR celebrate');
  await sleep(110);
  const celCollapsed = JSON.parse(await evalJS(`(()=>{const geo=window.__qa.trainGeo();const p=document.querySelector('.fei-perch');const act=p?.querySelector('.fei-action-img');return JSON.stringify({geo,perchMode:p?.dataset.feiPerch,perchCls:p?.className,prHalo:!!p?.querySelector('.fei-pr-halo'),sprite:!!p?.querySelector('.fei-3d-actor'),actSrc:act?.getAttribute('src')||'',actNw:act?.naturalWidth||0,tag:p?.querySelector('.fei-whisper-tag')?.textContent||'',time:S().draft.deadline-Date.now()});})()`));
  assertGeoFits(celCollapsed.geo, '360x475 collapsed celebrate', { requirePerch: true, allowFloat: true });
  assert.equal(celCollapsed.geo.floatBar, true, 'collapsed rest shows float bar');
  assert.equal(celCollapsed.geo.restDepthCount, 0);
  assert.equal(celCollapsed.perchMode, 'celebrate', 'celebrate persists in collapsed rest');
  assert.equal(celCollapsed.perchCls.includes('is-pr'), true);
  assert.equal(celCollapsed.prHalo, true, 'PR gold halo persists on collapsed perch');
  assert.equal(celCollapsed.sprite, false, 'collapsed celebrate perch has zero spinning sprite');
  assert.equal(celCollapsed.actSrc, './assets/fei/fei-action-push.webp', 'collapsed celebrate perch displays split Action Fei');
  assert.equal(celCollapsed.actNw, 743);
  assert.equal(celCollapsed.tag, '★ 新纪录');
  assertPerchHeight(celCollapsed.geo, 68, '360x475 collapsed rest perch');
  assertPerchCopyClearsFeedback(celCollapsed.geo, '360x475 collapsed celebrate');
  const av = celCollapsed.geo.avatar;
  assert.ok(av, 'float avatar present');
  assert.equal(av.src, './assets/fei/fei-avatar-128.webp');
  assert.equal(av.nw, 128);
  assert.equal(av.nh, 128);
  assert.ok(Math.abs(av.rect.w - 28) <= 0.6 && Math.abs(av.rect.h - 28) <= 0.6, `float avatar 28x28 (${av.rect.w}x${av.rect.h})`);
  assert.equal(av.accent, '232,122,69');
  assert.ok(av.shadow.includes('232, 122, 69'), 'float avatar has split accent ring: ' + av.shadow);
  await screenshot('train-celebrate-collapsed-360x475.png');

  // Zero-second rest keeps celebrate on top perch.
  await evalJS(`(()=>{const d=S().draft;d.deadline=0;d.activeSet=null;d.restCollapsed=false;save();render();return true})()`);
  await sleep(130);
  const celZero = JSON.parse(await evalJS(`(()=>{const geo=window.__qa.trainGeo();const p=document.querySelector('.fei-perch');return JSON.stringify({geo,perchMode:p?.dataset.feiPerch,perchCls:p?.className,prHalo:!!p?.querySelector('.fei-pr-halo'),restHero:!!document.querySelector('.restHero'),floatBar:!!document.querySelector('.floatRestBar')});})()`));
  assertGeoFits(celZero.geo, '360x475 zero-second celebrate', { requirePerch: true });
  assert.equal(celZero.perchMode, 'celebrate', 'celebrate persists with zero rest deadline');
  assert.equal(celZero.perchCls.includes('is-pr'), true);
  assert.equal(celZero.prHalo, true);
  assert.equal(celZero.restHero, false);
  assert.equal(celZero.floatBar, false);
  // Wait for celebrate timer to settle perch back to active or lastSet (Phase 3 last-set stand-up).
  await waitExpr(`['active','lastSet'].includes(document.querySelector('.fei-perch')?.dataset.feiPerch)`, 'celebrate timer settles perch from celebrate', 3500);
  const settled = JSON.parse(await evalJS(`(()=>{const geo=window.__qa.trainGeo();const p=document.querySelector('.fei-perch');return JSON.stringify({geo,mode:p?.dataset.feiPerch,cls:p?.className,halo:!!p?.querySelector('.fei-pr-halo'),whisper:p?.querySelector('.fei-whisper-line')?.textContent||''});})()`));
  assert.ok(['active', 'lastSet'].includes(settled.mode), 'settled perch mode: ' + settled.mode);
  assert.equal(settled.cls.includes('is-celebrate'), false);
  assert.equal(settled.halo, false);
  assert.ok(settled.whisper.length > 0);
  console.log('ok - PR celebrate persists collapsed/zero-rest, 28px split-ring avatar, timer settles to ' + settled.mode);

  // -------------------------------------------------------------------------
  // Flow 4: Between-exercise rest lead >10s / ready <=10s + responsive fit
  // -------------------------------------------------------------------------
  await resetPage();
  await setVpName('360x475');
  await installGeo();
  await seedSpace({ oneFormalFirst: true });
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(180);
  await clickAny('[data-a="skipWarmup"]', 'skip warmup before between rest');
  await sleep(120);
  await clickVisible('.trainPrimaryBtn[data-a="log"]', 'log last set of exercise -> between rest');
  await sleep(80);
  await evalJS(`(()=>{window.__feiBetCelImg=document.querySelector('.fei-rest-depth .fei-rest-spin-img');return true})()`);
  await waitExpr(`document.querySelector('.fei-rest-depth')?.dataset.feiRest==='lead'`, 'between rest celebrate -> lead', 4000);
  await sleep(120);
  const lead = JSON.parse(await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth');const img=d.querySelector('.fei-rest-spin-img');const geo=window.__qa.trainGeo();window.__feiLeadNode=d;window.__feiLeadImg=img;return JSON.stringify({geo,kind:S().draft.restKind,state:d.dataset.feiRest,cls:d.className,sameAsBetCelImg:img===window.__feiBetCelImg,legacyImg:!!d.querySelector('.fei-studio-img'),imgSrc:img?.getAttribute('src')||'',imgCurSrc:img?.currentSrc||'',imgNw:img?.naturalWidth||0,imgNh:img?.naturalHeight||0,whisper:d.querySelector('.fei-rest-whisper')?.innerHTML||'',meta:d.querySelector('.fei-rest-meta')?.textContent||'',between:!!document.querySelector('.betweenRestHero'),clock:d.querySelector('#clock')?.textContent||''});})()`));
  assertGeoFits(lead.geo, '360x475 between lead', { requireRest: true });
  assert.equal(lead.kind, 'exercise');
  assert.equal(lead.state, 'lead');
  assert.equal(lead.cls.includes('is-lead'), true);
  assert.equal(lead.between, true);
  assert.equal(lead.sameAsBetCelImg, true, 'between celebrate -> lead preserves spinning GIF img identity');
  assert.equal(lead.legacyImg, false, 'between lead no longer uses legacy side-right img');
  assert.equal(lead.imgSrc, './assets/fei/fei-rest-spin-squint.gif');
  assert.ok(lead.imgCurSrc.endsWith('fei-rest-spin-squint.gif'));
  assert.equal(lead.imgNw, 400);
  assert.equal(lead.imgNh, 400);
  assert.ok(lead.whisper.includes('接下来 · <b>上斜卧推</b>'), 'between lead nextUp: ' + lead.whisper);
  assert.ok(lead.meta.includes('动作间休息') && lead.meta.includes('已完成'), 'between meta: ' + lead.meta);
  await screenshot('between-rest-360x475.png');
  await sleep(1100);
  const leadTick = JSON.parse(await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth');return JSON.stringify({same:d===window.__feiLeadNode,imgSame:d.querySelector('.fei-rest-spin-img')===window.__feiLeadImg,state:d.dataset.feiRest,clock:d.querySelector('#clock')?.textContent||''});})()`));
  assert.equal(leadTick.same, true, 'lead ticks must not rebuild rest depth DOM');
  assert.equal(leadTick.imgSame, true);
  assert.equal(leadTick.state, 'lead');
  assert.notEqual(leadTick.clock, lead.clock);
  for (const name of ['360x764', '390x844']) {
    await setVpName(name);
    await evalJS(`render();true`);
    await sleep(150);
    const geo = JSON.parse(await evalJS(`JSON.stringify(window.__qa.trainGeo())`));
    assertGeoFits(geo, name + ' between lead', { requireRest: true });
    assert.equal(geo.rest.state, 'lead');
  }
  // <=10s between rest is ready too.
  await setVpName('360x475');
  await evalJS(`(()=>{const d=S().draft;d.deadline=Date.now()+8200;save();render();return true})()`);
  await sleep(160);
  const betweenReady = JSON.parse(await evalJS(`(()=>{const geo=window.__qa.trainGeo();const d=document.querySelector('.fei-rest-depth');const img=d?.querySelector('.fei-rest-spin-img');return JSON.stringify({geo,state:d?.dataset.feiRest,img:img?.getAttribute('src')||'',curSrc:img?.currentSrc||'',whisper:d?.querySelector('.fei-rest-whisper')?.textContent||''});})()`));
  assertGeoFits(betweenReady.geo, '360x475 between ready', { requireRest: true });
  assert.equal(betweenReady.state, 'ready');
  assert.equal(betweenReady.img, './assets/fei/fei-rest-spin-squint.gif');
  assert.ok(betweenReady.curSrc.endsWith('fei-rest-spin-squint.gif'));
  assert.equal(betweenReady.whisper, '准备下一组');
  console.log('ok - between rest lead -> ready across 360x475 and standard viewports');

  // -------------------------------------------------------------------------
  // Flow 5: Cross-origin expanded rest 360x475 (origin switch, all hit, no overlaps)
  // -------------------------------------------------------------------------
  await resetPage();
  await setVpName('360x475');
  await installGeo();
  await seedSpace({ oneFormalFirst: true });
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(180);
  const crossSlots = JSON.parse(await evalJS(`JSON.stringify((()=>{const d=S().draft;return {slotA:d.ex[0][5],slotB:d.ex[1][5],nameB:displayLabel(d.ex[1][4],d.ex[1][0])};})())`));
  await clickAny('[data-a="skipWarmup"]', 'cross rest: skip warmup');
  await sleep(120);
  await clickVisible('.trainPrimaryBtn[data-a="log"]', 'cross rest: log final set');
  await sleep(80);
  await waitExpr(`document.querySelector('.fei-rest-depth')?.dataset.feiRest==='lead'`, 'cross rest: celebrate -> lead', 4000);
  await clickVisible('#clock[data-a="openRestTimerSheet"]', 'cross rest: open timer sheet');
  await waitExpr(`document.querySelector('#dlg')?.open && !!document.querySelector('#dlg [data-a="collapseRest"]')`, 'cross rest: collapse option');
  await clickVisible('#dlg [data-a="collapseRest"]', 'cross rest: collapse to float bar');
  await sleep(160);
  const crossCollapsed = JSON.parse(await evalJS(`(()=>{const geo=window.__qa.trainGeo();return JSON.stringify({geo,current:S().draft.currentSlot,restCollapsed:S().draft.restCollapsed,topMode:document.querySelector('.fei-perch')?.dataset.feiPerch||'',mini:!!document.querySelector('.fei-float-avatar')});})()`));
  assertGeoFits(crossCollapsed.geo, 'cross rest collapsed float', { requirePerch: true, allowFloat: true });
  assert.equal(crossCollapsed.geo.floatBar, true);
  assert.equal(crossCollapsed.mini, true);
  assert.equal(crossCollapsed.current, crossSlots.slotA);
  assert.equal(crossCollapsed.restCollapsed, true);
  assert.equal(crossCollapsed.topMode, 'active');
  // Real UI path: checklist -> choose second exercise -> floating bar stays while rest collapsed.
  await clickAny('.trainTopBar [data-a="openTrainChecklist"]', 'cross rest: open checklist');
  await waitExpr(`document.querySelector('#dlg')?.open && !!document.querySelector('#trainChecklistList')`, 'cross rest checklist open');
  await clickAny(`#trainChecklistList [data-a="jump"][data-v="${crossSlots.slotB}"]`, 'cross rest: switch to exercise B');
  await waitExpr(`S().draft.currentSlot===${JSON.stringify(crossSlots.slotB)} && !document.querySelector('#dlg')?.open`, 'cross rest switched to exercise B');
  await sleep(180);
  const crossSwitched = JSON.parse(await evalJS(`(()=>{const geo=window.__qa.trainGeo();return JSON.stringify({geo,current:S().draft.currentSlot,restCollapsed:S().draft.restCollapsed,bar:!!document.querySelector('.floatRestBar'),mini:!!document.querySelector('.fei-float-avatar'),topMode:document.querySelector('.fei-perch')?.dataset.feiPerch||''});})()`));
  assert.equal(crossSwitched.current, crossSlots.slotB);
  assert.equal(crossSwitched.restCollapsed, true);
  assert.equal(crossSwitched.bar, true);
  assert.equal(crossSwitched.mini, true);
  assert.equal(crossSwitched.topMode, 'active');
  assertGeoFits(crossSwitched.geo, 'cross rest after switch collapsed', { requirePerch: true, allowFloat: true });
  // Expand rest from floating bar -> cross-origin hero with origin switch.
  await clickVisible('.floatRestMain', 'cross rest: expand rest from float bar');
  await waitExpr(`!!document.querySelector('.restHero.has-cross-origin') && !!document.querySelector('.restOriginSwitch')`, 'cross rest: expanded with origin switch');
  await sleep(260);
  const crossGeo = JSON.parse(await evalJS(`(()=>{
    const geo=window.__qa.trainGeo();
    const origin=document.querySelector('.restOriginSwitch'),originBtn=document.querySelector('.restOriginBtn');
    const d=document.querySelector('.fei-rest-depth');
    return JSON.stringify({geo,
      crossClass:document.querySelector('.restHero')?.classList.contains('has-cross-origin'),
      originText:origin?.innerText||'',originWrap:getComputedStyle(origin).flexWrap,originH:+origin.getBoundingClientRect().height.toFixed(1),
      originHit:window.__qa.hit(originBtn),
      state:d?.dataset.feiRest,cls:d?.className,
      nextText:d?.querySelector('.restNextUp')?.innerText||'',
      restDepthCount:document.querySelectorAll('.fei-rest-depth').length,perchCount:document.querySelectorAll('.fei-perch').length,
      blocks:{origin:window.__qa.rect(origin),depth:window.__qa.rect(d),ctrl:window.__qa.rect(document.querySelector('.restControlRow')),feel:window.__qa.rect(document.querySelector('.restFeelBlock')),rail:window.__qa.rect(document.querySelector('.setRail')),railWrap:window.__qa.rect(document.querySelector('.setRailWrap')),cta:window.__qa.rect(document.querySelector('.trainCtaBar'))}
    });
  })()`));
  assertGeoFits(crossGeo.geo, '360x475 cross-origin expanded rest', { requireRest: true });
  assert.equal(crossGeo.crossClass, true);
  assert.ok(crossGeo.originText.includes('当前留在') && crossGeo.originText.includes('回到原动作'));
  assert.equal(crossGeo.originWrap, 'nowrap');
  assert.ok(crossGeo.originH <= 30, `origin switch compact single-line (${crossGeo.originH}px)`);
  assert.equal(crossGeo.originHit, true, '回到原动作 button hittable');
  assert.equal(crossGeo.state, 'lead');
  assert.equal(crossGeo.restDepthCount, 1);
  assert.equal(crossGeo.perchCount, 0);
  assert.ok(crossGeo.nextText.includes('接下来') && crossGeo.nextText.includes('上斜卧推'), 'cross next up: ' + crossGeo.nextText);
  assert.ok(!crossGeo.blocks.rail || crossGeo.blocks.rail.b <= crossGeo.blocks.cta.t + 0.5, 'setRail hidden or above CTA');
  await screenshot('rest-cross-origin-360x475.png');
  // 回到原动作 works and returns to normal same-exercise rest without overflow.
  await clickVisible('.restOriginBtn', 'cross rest: return to origin exercise');
  await waitExpr(`S().draft.currentSlot===${JSON.stringify(crossSlots.slotA)} && !document.querySelector('.restOriginSwitch')`, 'cross rest returned to origin');
  await sleep(220);
  const crossBack = JSON.parse(await evalJS(`(()=>{const geo=window.__qa.trainGeo();return JSON.stringify({geo,current:S().draft.currentSlot,state:geo.rest?.state,perchCount:geo.perchCount,restDepthCount:geo.restDepthCount});})()`));
  assert.equal(crossBack.current, crossSlots.slotA);
  assertGeoFits(crossBack.geo, 'cross rest returned to origin', { requireRest: true });
  console.log('ok - cross-origin expanded rest fits 360x475, origin button switches back, all hit=true, zero overlaps');

  // Reduced-motion safeguard.
  await resetPage();
  await setVpName('360x475');
  await installGeo();
  await seedSpace();
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(160);
  await clickAny('[data-a="skipWarmup"]', 'skip warmup for reduced motion');
  await sleep(120);
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await sleep(140);
  const rmActive = JSON.parse(await evalJS(`JSON.stringify({img:getComputedStyle(document.querySelector('.fei-perch .fei-studio-img')).animationName})`));
  assert.equal(rmActive.img, 'none', 'reduced motion disables active perch animation');
  // P1-2: reduced-motion weight + must never play feiApproveNod, and nod class still auto-clears.
  await clickVisible('.stepCircle[data-a="adjust"][data-v="w+"]', 'reduced-motion weight + button');
  const rmNod = JSON.parse(await evalJS(`(()=>{
    const actor=document.querySelector('.fei-perch-actor'),img=actor.querySelector('.fei-studio-img'),sprite=actor.querySelector('.fei-3d-actor');
    return JSON.stringify({
      reduced:matchMedia('(prefers-reduced-motion: reduce)').matches,
      nod:actor.classList.contains('is-nod'),
      imgAnim:getComputedStyle(img).animationName,
      imgDur:getComputedStyle(img).animationDuration,
      actorAnim:sprite?getComputedStyle(sprite).animationName:null
    });
  })()`));
  assert.equal(rmNod.reduced, true, 'reduced-motion media query matches');
  assert.equal(rmNod.nod, true, 'reduced-motion weight + applies is-nod class');
  assert.equal(rmNod.imgAnim, 'none', 'reduced motion: .is-nod .fei-studio-img animationName must be none');
  assert.equal(rmNod.actorAnim, 'none', 'reduced motion: .is-nod .fei-3d-actor animationName must be none');
  assert.equal(rmNod.imgDur, '0s', 'reduced motion: nod animation duration must be 0s');
  await waitFor(async () => { try { return await evalJS(`!document.querySelector('.fei-perch-actor')?.classList.contains('is-nod')`); } catch { return false; } }, 'reduced-motion nod class auto-clear', 1100);
  const rmNodClear = JSON.parse(await evalJS(`(()=>{const actor=document.querySelector('.fei-perch-actor'),img=actor.querySelector('.fei-studio-img');return JSON.stringify({nod:actor.classList.contains('is-nod'),imgAnim:getComputedStyle(img).animationName});})()`));
  assert.equal(rmNodClear.nod, false, 'reduced-motion nod class does not stick');
  assert.equal(rmNodClear.imgAnim, 'none', 'reduced-motion base breathing stays disabled');
  await clickVisible('.trainPrimaryBtn[data-a="log"]', 'log for reduced motion rest');
  await sleep(60);
  const rmCelAct = JSON.parse(await evalJS(`(()=>{const act=document.querySelector('.fei-rest-depth .fei-action-img');return JSON.stringify({hasAct:!!act,anim:act?getComputedStyle(act).animationName:''});})()`));
  assert.equal(rmCelAct.hasAct, true, 'reduced motion celebrate still renders Action Fei');
  assert.equal(rmCelAct.anim, 'none', 'reduced motion disables celebrate Action Fei animation');
  await evalJS(`(()=>{feiCelebrateUntil=0;render();return true})()`);
  await sleep(160);
  const rmRest = JSON.parse(await evalJS(`(()=>{const d=document.querySelector('.fei-rest-depth');const img=d?.querySelector('.fei-rest-spin-img');return JSON.stringify({state:d?.dataset.feiRest,curSrc:img?.currentSrc||'',nw:img?.naturalWidth||0,imgAnim:img?getComputedStyle(img).animationName:'',before:d?getComputedStyle(d,'::before').animationName:''});})()`));
  assert.equal(rmRest.state, 'zen');
  assert.ok(rmRest.curSrc.endsWith('fei-rest-spin-squint-static.webp'), 'reduced motion switches rest visual to static WebP frame: ' + rmRest.curSrc);
  assert.equal(rmRest.nw, 400, 'reduced motion static WebP loaded');
  assert.equal(rmRest.imgAnim, 'none', 'reduced motion disables rest img animation');
  assert.equal(rmRest.before, 'none', 'reduced motion disables rest spotlight pulse');
  await cdp.send('Emulation.setEmulatedMedia', { features: [] });
  console.log('ok - prefers-reduced-motion disables active/rest Fei animations and nod animation (auto-clears)');

  // -------------------------------------------------------------------------
  // Flow 6: 900px share cards + 360x475 share view
  // -------------------------------------------------------------------------
  await setVpName('360x475');
  await resetPage();
  await installGeo();
  const installCardHooks = async () => {
    await evalJS(`(()=>{
      window.__cardTexts=[];window.__cardDrawnSrcs=[];window.__cardArcs=[];
      const proto=CanvasRenderingContext2D.prototype;
      if(!proto.__feiTextPatched){const orig=proto.fillText;proto.fillText=function(text){window.__cardTexts.push(String(text));return orig.apply(this,arguments)};proto.__feiTextPatched=true}
      if(!proto.__feiDrawPatched){const orig=proto.drawImage;proto.drawImage=function(img){try{if(img&&typeof img.src==='string'&&img.src)window.__cardDrawnSrcs.push(img.src)}catch{}return orig.apply(this,arguments)};proto.__feiDrawPatched=true}
      if(!proto.__feiArcPatched){const orig=proto.arc;proto.arc=function(x,y,r){window.__cardArcs.push([x,y,r]);return orig.apply(this,arguments)};proto.__feiArcPatched=true}
      return true;
    })()`);
  };
  await installCardHooks();
  const baseSession = {
    id: 'fei-card-push', kind: 0, startedAt: 1766200000000, completedAt: 1766200600000, durationSeconds: 600, notes: {}, samplePhotoId: '',
    sets: [
      { id: 'c1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: 1766200100000 },
      { id: 'c2', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: 1766200200000 },
      { id: 'c3', exerciseId: 'cable_pushdown', name: '绳索下压', muscle: '肱三头肌', mode: 'raw', w: 25, r: 12, loggedAt: 1766200300000 }
    ]
  };
  const pullPrSession = { ...baseSession, id: 'fei-card-pull-pr', kind: 1, sets: [
    { id: 'p1', exerciseId: 'selector_lat_pulldown', name: '高位下拉', muscle: '背', mode: 'raw', w: 60, r: 10, loggedAt: 1766200100000, pr: 'weight' },
    { id: 'p2', exerciseId: 'dumbbell_hammer_curl', name: '哑铃锤式弯举', muscle: '二头', mode: 'raw', w: 15, r: 12, loggedAt: 1766200200000 }
  ] };
  const legsSession = { ...baseSession, id: 'fei-card-legs', kind: 2, sets: [
    { id: 'l1', exerciseId: 'barbell_back_squat', name: '杠铃深蹲', muscle: '腿', mode: 'raw', w: 80, r: 8, loggedAt: 1766200100000 },
    { id: 'l2', exerciseId: 'dumbbell_romanian_deadlift', name: '哑铃罗马尼亚硬拉', muscle: '臀', mode: 'raw', w: 32.5, r: 10, loggedAt: 1766200200000 }
  ] };
  const bodyweightSession = { ...baseSession, id: 'fei-card-bw', kind: 2, sets: [
    { id: 'b1', exerciseId: 'crunch', name: '卷腹', muscle: '核心', mode: 'body', w: 0, r: 15, loggedAt: 1766200100000 },
    { id: 'b2', exerciseId: 'crunch', name: '卷腹', muscle: '核心', mode: 'body', w: 0, r: 15, loggedAt: 1766200200000 }
  ] };
  const photoSession = { ...baseSession, id: 'fei-card-photo', samplePhotoId: 'plates_glow' };

  const buildCard = async (sess, date, sceneId) => {
    const info = JSON.parse(await evalJS(`(async()=>{
      window.__cardTexts=[];window.__cardDrawnSrcs=[];window.__cardArcs=[];
      const p=${JSON.stringify({ sess, date, sceneId })};
      const ret=buildShareCardDataUrl(p.sess,p.date,p.sceneId,'iron');
      const isPromise=!!(ret&&typeof ret.then==='function');
      const url=await ret;
      const images=[...new Set(window.__cardDrawnSrcs
        .map(x=>String(x))
        .filter(s=>/fei-[a-z0-9-]+\.(webp|gif)/i.test(s))
        .map(s=>s.split('/').pop()))].sort();
      const sceneDrawn=window.__cardDrawnSrcs.some(x=>String(x).startsWith('data:image/svg+xml'));
      return JSON.stringify({url,isPromise,texts:window.__cardTexts.slice(),images,sceneDrawn,arcs:window.__cardArcs.slice(),plan:shareCardPlan(p.sess),metrics:shareCardMetrics(p.sess)});
    })()`));
    return info;
  };
  const assertChineseOnly = (texts, label) => {
    for (const raw of texts) {
      const text = String(raw);
      const stripped = text.replace(/Top 6/g, '').replace(/kg|lb/g, '');
      assert.ok(!/[A-Za-z]/.test(stripped), `${label}: share card leaked English text "${text}"`);
    }
    for (const forbidden of ['NEW PR', 'FEI COMPANION', 'CALICO', 'BODYWEIGHT', 'FEI EDITION', 'FEI ·', 'EDITORIAL', 'CALIBRATED', 'SAMPLE', 'PUSH', 'PULL', 'LEGS']) {
      assert.ok(!texts.join('|').includes(forbidden), `${label}: forbidden ${forbidden}`);
    }
  };
  const cards = [
    { name: 'push', session: baseSession, scene: '', file: 'share-push-900.png', asset: 'fei-action-push.webp', height: 1074, expect: ['健身记录  ·  推日', '2026.12.20  周日', '目标肌群', '胸 · 肩前束 · 三头', '总训练量', '正式组数', '训练时长', '平均组休', '动作战绩明细  ·  2 项核心动作', '60 kg × 8', '25 kg × 12', '健身记录  ·  推日训练  ·  菲'], noText: ['推完收工', '视觉特刊', '练后海报', '菲陪你练'] },
    { name: 'pull-pr', session: pullPrSession, scene: '', file: 'share-pull-pr-900.png', asset: 'fei-action-pull.webp', height: 1074, expect: ['健身记录  ·  拉日', '目标肌群', '背 · 肩后束 · 二头', '★  新纪录 · 高位下拉 60 kg × 10', '新纪录', '高位下拉', '15 kg × 12', '健身记录  ·  拉日训练  ·  菲'], noText: ['新纪录达成', '推完收工', '视觉特刊', '练后海报', '菲陪你练'] },
    { name: 'legs', session: legsSession, scene: '', file: 'share-legs-900.png', asset: 'fei-action-legs.webp', height: 1074, expect: ['健身记录  ·  腿日', '目标肌群', '股四头 · 臀腿 · 腘绳肌', '80 kg × 8', '32.5 kg × 10', '健身记录  ·  腿日训练  ·  菲'], noText: ['腿日幸存', '新纪录', '练后海报', '菲陪你练'] },
    { name: 'bodyweight', session: bodyweightSession, scene: '', file: 'share-bodyweight-900.png', asset: 'fei-action-legs.webp', height: 1074, expect: ['完成总次数', '完成 30 次', '自重 × 15', '2 组', '健身记录  ·  腿日训练  ·  菲'], noText: ['自重特刊', '自重打卡', '自重训练', '练后海报', '菲陪你练'] },
    { name: 'photo', session: photoSession, scene: 'plates_glow', file: 'share-photo-900.png', asset: 'fei-action-push.webp', height: 1074, sceneDrawn: false, expect: ['目标肌群', '胸 · 肩前束 · 三头', '60 kg × 8', '25 kg × 12', '健身记录  ·  推日训练  ·  菲'], noText: ['推完收工', '撑过来了', '稳推每一组，胸肩在线', '练后海报', '菲陪你练'] }
  ];
  for (const card of cards) {
    const info = await buildCard(card.session, '2026-12-20', card.scene);
    assert.equal(info.isPromise, true, card.name + ': buildShareCardDataUrl returns Promise while on');
    assert.ok(info.url.startsWith('data:image/png;base64,'), card.name + ': PNG data URL');
    assert.deepEqual(info.images, [card.asset], card.name + ': action WebP mapping');
    assert.equal(info.plan.height, card.height, card.name + ': Plan A dynamic height');
    assert.equal(info.sceneDrawn, !!card.sceneDrawn, card.name + ': photo scene drawing');
    const joined = info.texts.join('|');
    for (const e of card.expect) assert.ok(joined.includes(e), `${card.name}: expected Chinese text ${e}`);
    for (const n of card.noText) assert.ok(!joined.includes(n), `${card.name}: must not include ${n}`);
    assertChineseOnly(info.texts, card.name);
    const png = savePngDataUrl(info.url, card.file);
    assert.equal(png.width, 900);
    assert.equal(png.height, info.plan.height, card.name + ': height matches shareCardPlan');
    assert.equal(png.height, card.height, card.name + ': rendered PNG height');
    assert.ok(png.bytes > 50000, card.name + ': PNG bytes');
    console.log(`ok - ${card.name} share card exported 900x${png.height} (${png.bytes} bytes) -> qa/fei-companion/evidence/${card.file}`);
  }

  // Share view UI at 360x475 + geometry across viewports.
  await evalJS(`(()=>{
    S().days['2026-12-20']={sessions:${JSON.stringify([baseSession, photoSession])},photos:[]};
    selected='2026-12-20';saveLocalOnly();
    openShareCard('history','2026-12-20','fei-card-photo');
    return true;
  })()`);
  await waitExpr(`page==='shareCard' && !!shareState && !!document.querySelector('#shareCardImg') && document.querySelector('#shareCardImg').complete && document.querySelector('#shareCardImg').naturalWidth>0`, 'share view image ready');
  await sleep(200);
  const shareGeo = async () => JSON.parse(await evalJS(`JSON.stringify((()=>{
    const r=e=>{if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),l:+b.left.toFixed(1),r:+b.right.toFixed(1),w:+b.width.toFixed(1),h:+b.height.toFixed(1)}};
    const hit=e=>{if(!e)return false;const b=e.getBoundingClientRect();if(b.width<1||b.height<1||b.top<-0.5||b.left<-0.5||b.bottom>innerHeight+0.5||b.right>innerWidth+0.5)return false;const at=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return !!at&&(at===e||e.contains(at))};
    const sel={back:'.shareShell .spread [data-a="backFromShare"]',img:'#shareCardImg',photoBar:'.sharePhotoBar',pick:'[data-a="pickSamplePhoto"]',clear:'[data-a="clearSharePhoto"]',save:'#saveCardImgBtn',share:'#shareCardNativeBtn',done:'.shareDoneBtn'};
    const el={};for(const [k,s] of Object.entries(sel))el[k]=document.querySelector(s);
    const rects={};for(const [k,e] of Object.entries(el))rects[k]=r(e);
    const leaf=['back','pick','clear','save','share','done'];
    const overlaps=[];
    for(let i=0;i<leaf.length;i++)for(let j=i+1;j<leaf.length;j++){
      const a=el[leaf[i]],b=el[leaf[j]];if(!a||!b)continue;
      const ar=a.getBoundingClientRect(),br=b.getBoundingClientRect();
      const ox=Math.min(ar.right,br.right)-Math.max(ar.left,br.left),oy=Math.min(ar.bottom,br.bottom)-Math.max(ar.top,br.top);
      if(ox>0.5&&oy>0.5)overlaps.push(leaf[i]+'/'+leaf[j]);
    }
    const img=el.img?.getBoundingClientRect(),bar=el.photoBar?.getBoundingClientRect(),acts=el.save?.closest('.shareActions')?.getBoundingClientRect();
    if(img&&bar&&Math.min(img.bottom,bar.bottom)-Math.max(img.top,bar.top)>0.5&&Math.min(img.right,bar.right)-Math.max(img.left,bar.left)>0.5)overlaps.push('img/photoBar');
    if(bar&&acts&&Math.min(bar.bottom,acts.bottom)-Math.max(bar.top,acts.top)>0.5&&Math.min(bar.right,acts.right)-Math.max(bar.left,acts.left)>0.5)overlaps.push('photoBar/actions');
    const hits={};for(const [k,e] of Object.entries(el))hits[k]=e?hit(e):null;
    return {w:innerWidth,h:innerHeight,sw:document.documentElement.scrollWidth,sh:document.documentElement.scrollHeight,rects,hits,overlaps,imgNatural:[el.img?.naturalWidth||0,el.img?.naturalHeight||0],photoText:el.photoBar?.innerText||'',hasSave:!!el.save,hasShare:!!el.share,hasBack:!!el.back,hasDone:!!el.done};
  })())`));
  for (const vp of VIEWPORTS) {
    await setVpName(vp.name);
    await evalJS(`window.scrollTo(0,0);true`);
    await sleep(160);
    const geo = await shareGeo();
    assert.equal(geo.sw <= geo.w + 1, true, vp.name + ' share view no horizontal overflow');
    assert.equal(geo.imgNatural[0], 900, vp.name + ' preview natural width');
    for (const key of ['back', 'pick', 'clear', 'save', 'share', 'done']) {
      assert.ok(geo.rects[key] && geo.rects[key].w > 0 && geo.rects[key].h > 0, `${vp.name}: ${key} rendered`);
    }
    if (vp.name === '360x475') {
      for (const key of ['back', 'pick', 'clear', 'save', 'share', 'done']) {
        assert.equal(geo.hits[key], true, `${vp.name}: ${key} hittable`);
        assert.ok(geo.rects[key].t >= -0.5 && geo.rects[key].b <= geo.h + 0.5 && geo.rects[key].l >= -0.5 && geo.rects[key].r <= geo.w + 0.5, `${vp.name}: ${key} fully visible`);
      }
      assert.ok(geo.rects.save.h >= 44 - 0.5 && geo.rects.share.h >= 44 - 0.5, vp.name + ' save/share touch height');
      assert.deepEqual(geo.overlaps, [], vp.name + ' share page actions must not overlap');
      assert.ok(geo.photoText.includes('更换照片') && geo.photoText.includes('还原默认视觉'));
      await screenshot('share-view-360x475.png');
    }
  }
  await setVpName('360x475');
  await clickVisible('[data-a="clearSharePhoto"]', 'clear share photo');
  await waitExpr(`document.querySelector('.sharePhotoBar')?.innerText.includes('选择练后照片')`, 'share default view restored');
  await waitExpr(`document.querySelector('#shareCardImg')?.complete && document.querySelector('#shareCardImg')?.naturalWidth===900`, 'share default image ready');
  const defGeo = await shareGeo();
  assert.deepEqual(defGeo.overlaps, []);
  for (const key of ['back', 'pick', 'save', 'share', 'done']) assert.equal(defGeo.hits[key], true, 'default share ' + key + ' hittable at 360x475');
  console.log('ok - share view 360x475/360x764/390x844 layout, photo/default controls hittable');

  // -------------------------------------------------------------------------
  // Flow 7: global switch off hides Fei everywhere + sync timestamp protection
  // -------------------------------------------------------------------------
  backend.reset();
  await resetPage({ sync: true });
  await setVpName('360x475');
  await installGeo();
  await installCardHooks();
  await evalJS(`localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();true`);
  await waitExpr(`syncInitialized`, 'sync initialized');
  await sleep(200);
  await evalJS(`(()=>{
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    let b=db.blank;
    b.plans[0]=[['杠铃卧推','胸',2,8],['上斜哑铃卧推','胸',2,10]];
    b.settings={feiCompanion:true,feiCompanionAt:1000};
    db.blank=normalizeSpace(b,false);
    S().trainGuideSeen=true;
    saveLocalOnly();
    render();
    return true;
  })()`);
  await evalJS(`(()=>{window.__syncActive=true;return true})()`);
  const forceSync = async label => {
    let last = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      await waitFor(async () => { try { return await evalJS('!syncInFlight'); } catch { return false; } }, label + ' idle', 12000);
      const res = JSON.parse(await evalJS(`(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
      last = res;
      if (res.ok) break;
      if (res.reason === 'in_flight') { await sleep(180); continue; }
      await sleep(260);
    }
    assert.ok(last && last.ok, `${label}: sync must succeed (${JSON.stringify(last)})`);
    await waitFor(async () => { try { return await evalJS('!syncInFlight && !syncMeta.pendingPush'); } catch { return false; } }, label + ' settle', 12000);
  };
  await forceSync('initial push true@1000');
  await waitFor(() => backend.record.state?.blank?.settings?.feiCompanion === true && backend.record.state?.blank?.settings?.feiCompanionAt === 1000, 'backend baseline true@1000', 9000);
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(180);
  // Add historical session after draft creation so the draft stays aligned with today's plan (no planDiffNotice at 360x475).
  await evalJS(`(()=>{
    S().days['2026-12-20']={sessions:[{id:'sync-card',kind:0,startedAt:1766200000000,completedAt:1766200600000,durationSeconds:600,notes:{},samplePhotoId:'',sets:[
      {id:'sc1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:1766200100000}
    ]}],photos:[]};
    saveLocalOnly();
    return true;
  })()`);
  const onStart = JSON.parse(await evalJS(`JSON.stringify({geo:window.__qa.trainGeo(),enabled:feiCompanionEnabled()})`));
  assert.equal(onStart.enabled, true);
  assert.equal(onStart.geo.perchCount, 1, 'train perch visible while switch on');
  assert.equal(onStart.geo.restDepthCount, 0);
  await clickVisible('.trainPrimaryBtn[data-a="log"]', 'log set in sync scenario');
  await sleep(120);
  const onRest = JSON.parse(await evalJS(`JSON.stringify({geo:window.__qa.trainGeo(),state:window.__qa.trainGeo().rest?.state})`));
  assert.equal(onRest.geo.perchCount, 0, 'expanded rest hides perch while on');
  assert.equal(onRest.geo.restDepthCount, 1, 'expanded rest shows single rest depth while on');
  assert.equal(onRest.state, 'celebrate');

  // Toggle off through unified Settings page UI.
  await evalJS(`go('settings');true`);
  await waitExpr(`page==='settings' && !!document.querySelector('#feiCompanionToggle')`, 'unified settings page open');
  const beforeToggle = JSON.parse(await evalJS(`JSON.stringify({checked:document.querySelector('#feiCompanionToggle').getAttribute('aria-checked'),text:document.querySelector('#feiCompanionToggle').innerText})`));
  assert.equal(beforeToggle.checked, 'true');
  assert.ok(beforeToggle.text.includes('已开启'));
  await clickAny('#feiCompanionToggle', 'toggle Fei off');
  await waitExpr(`page==='settings' && document.querySelector('#feiCompanionToggle')?.getAttribute('aria-checked')==='false'`, 'toggle refreshed to off');
  const offState = JSON.parse(await evalJS(`JSON.stringify({checked:document.querySelector('#feiCompanionToggle').getAttribute('aria-checked'),text:document.querySelector('#feiCompanionToggle').innerText,settings:structuredClone(S().settings),enabled:feiCompanionEnabled()})`));
  assert.equal(offState.checked, 'false');
  assert.ok(offState.text.includes('已关闭'));
  assert.equal(offState.enabled, false);
  assert.equal(offState.settings.feiCompanion, false);
  assert.ok(Number(offState.settings.feiCompanionAt) > 1000);
  const localAt = Number(offState.settings.feiCompanionAt);
  await evalJS(`go('train');true`);
  await waitExpr(`page==='train'`, 'returned to train');
  const hiddenRest = JSON.parse(await evalJS(`(()=>{
    const geo=window.__qa.trainGeo();
    const eb=document.querySelector('.restHero>.restEyebrow')?.getBoundingClientRect(),cl=document.querySelector('.restBigClock')?.getBoundingClientRect();
    return JSON.stringify({geo,perch:!!document.querySelector('.fei-perch'),depth:!!document.querySelector('.fei-rest-depth'),avatar:!!document.querySelector('.fei-float-avatar'),
      gap:eb&&cl?+(cl.top-eb.bottom).toFixed(1):null,clock:document.querySelector('.restBigClock')?.textContent||'',eyebrow:document.querySelector('.restHero>.restEyebrow')?.textContent||'',nz:(document.body.innerText.match(/[A-Za-z]/g)||[]).length});
  })()`));
  assert.equal(hiddenRest.perch || hiddenRest.depth || hiddenRest.avatar, false, 'no Fei DOM remains when switch off');
  assert.ok(hiddenRest.gap !== null && hiddenRest.gap >= -0.5 && hiddenRest.gap <= 8, 'no leftover stage gap between eyebrow and clock: ' + hiddenRest.gap);
  assert.ok(hiddenRest.eyebrow.includes('组间休息') && /^\d{2}:\d{2}$/.test(hiddenRest.clock), 'legacy rest readout present');
  assertGeoFits(hiddenRest.geo, 'off rest 360x475');
  // Off collapsed floating bar via timer sheet: no mini avatar, top perch gone.
  await clickVisible('#clock[data-a="openRestTimerSheet"]', 'open timer sheet in off rest');
  await waitExpr(`document.querySelector('#dlg')?.open && !!document.querySelector('#dlg [data-a="collapseRest"]')`, 'collapse button in off rest');
  await clickVisible('#dlg [data-a="collapseRest"]', 'collapse off rest to float bar');
  await sleep(150);
  const offFloat = JSON.parse(await evalJS(`(()=>{const geo=window.__qa.trainGeo();const bar=document.querySelector('.floatRestBar');return JSON.stringify({geo,bar:!!bar,barText:bar?.innerText||'',perch:!!document.querySelector('.fei-perch'),depth:!!document.querySelector('.fei-rest-depth'),avatar:!!document.querySelector('.fei-float-avatar'),skipHit:window.__qa.hit(document.querySelector('.floatRestSkip'))});})()`));
  assert.equal(offFloat.bar, true);
  assert.equal(offFloat.perch || offFloat.depth || offFloat.avatar, false, 'no Fei DOM in off floating bar');
  assert.ok(offFloat.barText.includes('跳过') && /休息中|动作间休息|组间休息/.test(offFloat.barText), 'off float label: ' + offFloat.barText);
  assert.equal(offFloat.skipHit, true);
  assertGeoFits(offFloat.geo, 'off float bar 360x475', { allowFloat: true });
  // Off active train: no perch and no reserved blank area.
  await evalJS(`(()=>{const d=S().draft;d.deadline=0;d.activeSet=null;d.restCollapsed=false;save();render();return true})()`);
  await sleep(150);
  const offActive = JSON.parse(await evalJS(`(()=>{const geo=window.__qa.trainGeo();const hero=document.querySelector('.heroStage');return JSON.stringify({geo,perch:!!document.querySelector('.fei-perch'),depth:!!document.querySelector('.fei-rest-depth'),hasFeiClass:hero?.classList.contains('has-fei-perch'),heroChildren:hero?.children.length,repsHit:window.__qa.hit(document.querySelector('#heroRepsTrigger')),weightHit:window.__qa.hit(document.querySelector('.heroReadoutBlock button'))});})()`));
  assert.equal(offActive.perch || offActive.depth, false, 'no Fei DOM in off active train');
  assert.equal(offActive.hasFeiClass, false);
  assert.equal(offActive.repsHit && offActive.weightHit, true);
  assertGeoFits(offActive.geo, 'off active 360x475');

  // Share card fallback to Plan A minimal (Fei-off) design when off.
  const offCard = JSON.parse(await evalJS(`(async()=>{
    window.__cardTexts=[];window.__cardDrawnSrcs=[];window.__cardArcs=[];
    const sess=S().days['2026-12-20'].sessions[0];
    const ret=buildShareCardDataUrl(sess,'2026-12-20','');
    return JSON.stringify({isPromise:!!(ret&&typeof ret.then==='function'),url:await ret,texts:window.__cardTexts.slice(),images:window.__cardDrawnSrcs.slice(),arcs:window.__cardArcs.slice(),plan:shareCardPlan(sess)});
  })()`));
  assert.equal(offCard.isPromise, true, 'off share card asynchronously renders Plan A minimal PNG');
  assert.ok(offCard.url.startsWith('data:image/png;base64,'));
  assert.deepEqual(offCard.images, [], 'off share card draws no WebP');
  assert.equal(offCard.arcs.some(a => a[0] === 442 && a[1] === 214 && a[2] === 48), false, 'off share card has no PR seal');
  assert.equal(offCard.plan.height, 1074, 'off minimal keeps Plan A dynamic height');
  const offTextsJoined = offCard.texts.join('|');
  assert.ok(offTextsJoined.includes('健身记录  ·  推日训练  ·  力量训练档案'), 'off share card keeps neutral Plan A footer');
  assert.ok(offTextsJoined.includes('推日训练') && offTextsJoined.includes('胸 · 肩前束 · 三头'), 'off minimal hero split title + focus');
  assert.ok(!offTextsJoined.includes('目标肌群'), 'off minimal hides anatomy badge');
  assert.ok(!offTextsJoined.includes('菲陪你练'), 'off share card drops Fei copy');
  assert.ok(!offTextsJoined.includes('健身记录 · 练后分享'), 'off share card does not fall back to legacy poster');
  for (const forbidden of ['三花陪练 · 菲', '★ 新纪录达成', '推完收工 · 撑过来了', '菲陪你练 · 视觉特刊', '推完收工 · 撑过来了']) {
    assert.ok(!offTextsJoined.includes(forbidden), 'off share card drops legacy copy: ' + forbidden);
  }
  assertChineseOnly(offCard.texts, 'off-share');

  // Debounced push off, stale remote true@1000 must not re-enable.
  await sleep(1200);
  await forceSync('push off state');
  assert.equal(backend.record.state?.blank?.settings?.feiCompanion, false, 'backend receives off state');
  assert.ok(Number(backend.record.state?.blank?.settings?.feiCompanionAt) >= localAt, 'backend keeps newer toggle timestamp');
  const staleState = structuredClone(backend.record.state);
  staleState.blank.settings = { feiCompanion: true, feiCompanionAt: 1000 };
  backend.setRemote(staleState, (backend.record.revision || 0) + 7);
  await forceSync('merge stale remote true@1000');
  const afterStale = JSON.parse(await evalJS(`(()=>{const geo=window.__qa.trainGeo();return JSON.stringify({enabled:feiCompanionEnabled(),fei:S().settings.feiCompanion,at:S().settings.feiCompanionAt,perch:!!document.querySelector('.fei-perch'),depth:!!document.querySelector('.fei-rest-depth'),avatar:!!document.querySelector('.fei-float-avatar')});})()`));
  assert.equal(afterStale.enabled, false, 'stale remote true must not turn Fei back on');
  assert.equal(afterStale.fei, false);
  assert.ok(Number(afterStale.at) >= localAt);
  assert.equal(afterStale.perch || afterStale.depth || afterStale.avatar, false);
  assert.equal(backend.record.state?.blank?.settings?.feiCompanion, false, 'push back canonical false');
  assert.ok(Number(backend.record.state?.blank?.settings?.feiCompanionAt) >= localAt);
  await sleep(650);
  await forceSync('idempotent off sync');
  assert.equal(backend.record.state?.blank?.settings?.feiCompanion, false);
  assert.equal(await evalJS(`feiCompanionEnabled()`), false);

  // Reload page with sync: remote pull keeps off and UI stays cat-free.
  await cdp.send('Page.reload', { ignoreCache: true });
  await waitExpr(bootExpr, 'sync reload boot');
  await waitExpr(`syncInitialized && !syncInFlight`, 'reload sync settled', 15000);
  await sleep(450);
  await evalJS(`render();true`);
  await installGeo();
  const reloaded = JSON.parse(await evalJS(`JSON.stringify({enabled:feiCompanionEnabled(),fei:S().settings.feiCompanion,at:S().settings.feiCompanionAt,hasDraft:!!S().draft})`));
  assert.equal(reloaded.enabled, false, 'after reload sync keeps off');
  assert.equal(reloaded.fei, false);
  assert.ok(Number(reloaded.at) >= localAt);
  if (reloaded.hasDraft) await evalJS(`go('train');true`);
  await sleep(160);
  const reloadOffUi = JSON.parse(await evalJS(`JSON.stringify({perch:!!document.querySelector('.fei-perch'),depth:!!document.querySelector('.fei-rest-depth'),avatar:!!document.querySelector('.fei-float-avatar'),v1:!!document.querySelector('.fei-train-stage,.fei-rest-stage,.fei-mini-avatar')})`));
  assert.equal(reloadOffUi.perch || reloadOffUi.depth || reloadOffUi.avatar || reloadOffUi.v1, false, 'reloaded UI stays cat-free');
  await installCardHooks();
  const reloadOffCard = JSON.parse(await evalJS(`(async()=>{window.__cardTexts=[];window.__cardDrawnSrcs=[];const sess=S().days['2026-12-20'].sessions[0];const ret=await buildShareCardDataUrl(sess,'2026-12-20','');return JSON.stringify({ok:typeof ret==='string'&&ret.startsWith('data:image/png;base64,'),images:window.__cardDrawnSrcs.slice(),texts:window.__cardTexts.slice()});})()`));
  assert.equal(reloadOffCard.ok, true);
  assert.deepEqual(reloadOffCard.images, []);
  const reloadOffJoined = reloadOffCard.texts.join('|');
  assert.ok(reloadOffJoined.includes('健身记录  ·  推日训练  ·  力量训练档案'), 'reloaded off share card keeps neutral Plan A footer');
  assert.ok(!reloadOffJoined.includes('菲陪你练') && !reloadOffJoined.includes('健身记录 · 练后分享'));

  // Toggle back on through unified Settings page UI: timestamp advances, exactly one full Fei stage returns, sync pushes true.
  await evalJS(`(()=>{if(!S().draft)newDraft(0,today(),false);go('settings');return true})()`);
  await waitExpr(`page==='settings' && !!document.querySelector('#feiCompanionToggle')`, 'unified settings page reopen');
  await clickAny('#feiCompanionToggle', 'toggle Fei on');
  await waitExpr(`page==='settings' && document.querySelector('#feiCompanionToggle')?.getAttribute('aria-checked')==='true'`, 'toggle refreshed to on');
  await evalJS(`go('train');true`);
  await waitExpr(`page==='train'`, 'returned to train after toggle on');
  const onState = JSON.parse(await evalJS(`JSON.stringify({enabled:feiCompanionEnabled(),settings:structuredClone(S().settings),perch:document.querySelectorAll('.fei-perch').length,depth:document.querySelectorAll('.fei-rest-depth').length,avatar:document.querySelectorAll('.fei-float-avatar').length,restHero:!!document.querySelector('.restHero')})`));
  assert.equal(onState.enabled, true);
  assert.equal(onState.settings.feiCompanion, true);
  assert.ok(Number(onState.settings.feiCompanionAt) > localAt);
  assert.equal(onState.perch + onState.depth, 1, 'exactly one full Fei stage returns after switch on');
  assert.ok(!(onState.perch && onState.depth), 'never perch and rest depth together');
  const onUi = JSON.parse(await evalJS(`(()=>{const geo=window.__qa.trainGeo();return JSON.stringify({geo,perch:document.querySelectorAll('.fei-perch').length,depth:document.querySelectorAll('.fei-rest-depth').length});})()`));
  assert.equal(onUi.perch + onUi.depth, 1, 'single full Fei visible after returning from settings');
  assert.ok(!(onUi.perch && onUi.depth));
  if (onUi.depth) assertGeoFits(onUi.geo, 'on restored rest 360x475', { requireRest: true });
  else assertGeoFits(onUi.geo, 'on restored perch 360x475', { requirePerch: true });
  await sleep(1200);
  await forceSync('push on state');
  assert.equal(backend.record.state?.blank?.settings?.feiCompanion, true, 'backend receives on state');
  assert.ok(Number(backend.record.state?.blank?.settings?.feiCompanionAt) > localAt);

  // Final page/console error assertions before file:// navigation.
  assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  assert.deepEqual(consoleErrors, [], 'zero console errors');
  console.log('ok - switch toggle off/on removes/restores all Fei DOM, Plan A minimal share fallback, timestamp merge protects state');

  // -------------------------------------------------------------------------
  // Flow 8: file:// (tainted Canvas) graceful legacy fallback, no uncaught errors
  // -------------------------------------------------------------------------
  const fileUrl = pathToFileURL(path.join(previewRoot, 'index.html')).href + '?preview=private&mobile=1';
  await cdp.send('Page.navigate', { url: fileUrl });
  await waitExpr(bootExpr, 'file:// app boot');
  await sleep(250);
  await installCardHooks();
  await evalJS(`(()=>{
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    S().trainGuideSeen=true;saveLocalOnly();
    window.__fileSess={id:'file-card',kind:0,startedAt:1766200000000,completedAt:1766200600000,durationSeconds:600,notes:{},samplePhotoId:'',sets:[
      {id:'f1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:1766200100000}
    ]};
    return true;
  })()`);
  const fileCard = JSON.parse(await evalJS(`(async()=>{
    window.__cardTexts=[];window.__cardDrawnSrcs=[];window.__cardArcs=[];
    let url='',err=null,isPromise=false;
    try{
      const ret=buildShareCardDataUrl(window.__fileSess,'2026-12-20','');
      isPromise=!!(ret&&typeof ret.then==='function');
      url=await ret;
    }catch(e){err=(e&&e.name)+': '+(e&&e.message)}
    return JSON.stringify({protocol:location.protocol,url,err,isPromise,texts:window.__cardTexts.slice(),images:[...new Set(window.__cardDrawnSrcs.map(x=>String(x).split('/').pop()))].sort()});
  })()`));
  assert.equal(fileCard.protocol, 'file:');
  assert.equal(fileCard.err, null, 'file:// share card must not throw: ' + fileCard.err);
  assert.equal(fileCard.isPromise, true);
  assert.ok(fileCard.url.startsWith('data:image/png;base64,'), 'file:// taint fallback returns PNG data URL');
  assert.ok(fileCard.texts.includes('健身记录 · 练后分享'), 'file:// taint fallback renders legacy poster colophon');
  assert.deepEqual(fileCard.images, ['fei-action-push.webp'], 'file:// attempted Plan A action WebP draw before fallback');
  assert.deepEqual(pageErrors, [], 'file:// taint fallback produced zero uncaught page errors');
  console.log('ok - file:// tainted canvas share card gracefully falls back to legacy PNG without uncaught exceptions');
  assert.deepEqual(consoleErrors, [], 'zero console errors after file:// taint fallback');

  const requiredEvidence = REQUIRED_EVIDENCE;
  for (const name of requiredEvidence) {
    const p = path.join(evidenceDir, name);
    assert.ok(fs.existsSync(p) && fs.statSync(p).size > 1000, 'evidence missing: ' + name);
  }
  assert.ok(!fs.existsSync(path.join(evidenceDir, 'rest-loaf-360x475.png')), 'stale V1 evidence removed');
  console.log('\nAll fei-companion V2 real-browser checks passed (360x475, 360x764, 390x844).');
  console.log('Evidence: ' + evidenceDir);
  console.log(requiredEvidence.map(n => ' - ' + n).join('\n'));
  await browser.close();
  server.close();
}

main().catch(async err => {
  console.error(err && err.stack || err);
  process.exitCode = 1;
}).finally(async () => {
  try { if (activeBrowser) await activeBrowser.close(); } catch {}
  try { if (activeServer) activeServer.close(); } catch {}
});

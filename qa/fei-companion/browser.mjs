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
const evidenceDir = path.join(repoRoot, 'qa', 'fei-companion', 'evidence');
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
const VIEWPORTS = [
  { name: '360x475', width: 360, height: 475 },
  { name: '360x764', width: 360, height: 764 },
  { name: '390x844', width: 390, height: 844 }
];

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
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
    '.svg': 'image/svg+xml', '.png': 'image/png'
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

async function waitFor(fn, label, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs; let lastErr;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; } catch (err) { lastErr = err; }
    await sleep(70);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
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
    if (res.exceptionDetails) throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed') + '\n' + expression.slice(0, 240));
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
      try { proc.kill(); } catch {}
      await sleep(220);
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
  const backend = createFakeBackend();
  const { server, port } = await startServer(backend);
  activeServer = server;
  const base = `http://127.0.0.1:${port}`;
  const browser = await launchBrowser();
  activeBrowser = browser;
  const { cdp, evalJS, pageErrors, consoleErrors, setVp, screenshot, clickAt } = browser;

  const bootExpr = `document.readyState==='complete' && typeof newDraft==='function' && typeof handle==='function' && typeof S==='function' && typeof FeiCompanion==='object'`;
  const waitExpr = (expr, label, timeout = 12000) => waitFor(async () => { try { return !!(await evalJS(`(${expr})`)); } catch { return false; } }, label, timeout);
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
    await sleep(110);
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
  const installCardHooks = async () => {
    await evalJS(`(()=>{
      window.__cardTexts=[];window.__feiCalls=[];
      const proto=CanvasRenderingContext2D.prototype,orig=proto.fillText;
      if(!proto.__feiPatched){proto.fillText=function(text,x,y){window.__cardTexts.push(String(text));return orig.apply(this,arguments)};proto.__feiPatched=true}
      if(!window.__feiOrigDraw){window.__feiOrigDraw=FeiCompanion.drawShareCardFei;FeiCompanion.drawShareCardFei=function(ctx,opts){window.__feiCalls.push({mode:opts.mode,split:opts.split,isPR:!!opts.isPR});return window.__feiOrigDraw.apply(this,arguments)}}
      return true;
    })()`);
  };
  const forceSync = async label => {
    let last = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      await waitFor(async () => { try { return await evalJS('!syncInFlight'); } catch { return false; } }, label + ' idle', 12000);
      const res = JSON.parse(await evalJS(`(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
      last = res;
      if (res.ok) break;
      if (res.reason === 'in_flight') { await sleep(160); continue; }
      await sleep(240);
    }
    assert.ok(last && last.ok, `${label}: sync must succeed (${JSON.stringify(last)})`);
    await waitFor(async () => { try { return await evalJS('!syncInFlight && !syncMeta.pendingPush'); } catch { return false; } }, label + ' settle', 12000);
  };
  const assertTrue = (expect) => { for (const [k, v] of Object.entries(expect)) assert.equal(v, true, k); };

  // -------------------------------------------------------------------------
  // Flow 1: train stage warmup / pace / tap, layout constraints across viewports
  // -------------------------------------------------------------------------
  await resetPage();
  await setVpName('360x475');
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
        const y=day(-1),t=dateObj(y).getTime()+18*3600000;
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

  // Warmup stage across all viewports.
  for (const vp of VIEWPORTS) {
    await setVpName(vp.name);
    await evalJS(`render();true`);
    await sleep(180);
    const info = JSON.parse(await evalJS(`JSON.stringify((()=>{
      const r=s=>{const e=document.querySelector(s);if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),l:+b.left.toFixed(1),r:+b.right.toFixed(1),w:+b.width.toFixed(1),h:+b.height.toFixed(1)}};
      const ex=r('.trainExHead'),stage=r('.fei-train-stage'),hero=r('.heroStage'),aux=r('.heroAuxStrip'),rail=r('.setRailWrap'),cta=r('.trainCtaBar');
      const feiSvgs=[...document.querySelectorAll('.fei-train-stage svg')];
      return {w:innerWidth,h:innerHeight,sw:document.documentElement.scrollWidth,sh:document.documentElement.scrollHeight,ex,stage,hero,aux,rail,cta,
        mode:document.querySelector('.fei-train-stage')?.dataset.feiMode,
        domAfterEx:!!document.querySelector('.trainExHead')&&!!document.querySelector('.fei-train-stage')&&!!(document.querySelector('.trainExHead').compareDocumentPosition(document.querySelector('.fei-train-stage'))&4),
        domBeforeHero:!!(document.querySelector('.fei-train-stage').compareDocumentPosition(document.querySelector('.heroStage'))&4),
        svgTransforms:feiSvgs.map(s=>getComputedStyle(s).transform),anyMirror:feiSvgs.some(s=>/matrix\\(-1/.test(getComputedStyle(s).transform)||/scaleX\\(-1/.test(s.getAttribute('style')||'')) };
    })())`));
    assert.equal(info.mode, 'warmup', vp.name + ' warmup mode');
    assert.ok(info.stage.h <= (vp.height <= 540 ? 40 : 44) + 0.6, `${vp.name}: train stage height ${info.stage.h}`);
    assert.ok(info.stage.h >= (vp.height <= 540 ? 36 : 40), `${vp.name}: train stage too short ${info.stage.h}`);
    assert.ok(info.sw <= info.w + 1, vp.name + ' no horizontal overflow');
    assert.ok(info.stage.t >= info.ex.b - 0.5, vp.name + ' stage below exercise head');
    assert.ok(info.stage.b <= info.aux.t + 0.5, vp.name + ' stage above hero content');
    assert.ok(info.rail.b <= info.cta.t + 1, vp.name + ' rail above CTA');
    assert.ok(info.sh <= info.h + 1, vp.name + ' no vertical overflow');
    assert.equal(info.domAfterEx && info.domBeforeHero, true, vp.name + ' stage DOM order');
    assert.equal(info.anyMirror, false, vp.name + ' no mirrored Fei SVG');
  }
  await setVpName('360x475');
  await evalJS(`render();true`);
  await sleep(150);

  // Skip warmup -> pace; capture required screenshot.
  await clickAny('[data-a="skipWarmup"]', 'skip warmup');
  await sleep(260);
  const paceInfo = JSON.parse(await evalJS(`JSON.stringify((()=>{
    const cap=document.querySelector('.fei-train-stage .fei-train-caption')?.textContent||'';
    const track=document.querySelector('.fei-walker-track'),right=document.querySelector('.fei-walker-right'),left=document.querySelector('.fei-walker-left');
    const r=s=>{const e=document.querySelector(s);if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),h:+b.height.toFixed(1)}};
    return {mode:document.querySelector('.fei-train-stage')?.dataset.feiMode,cls:document.querySelector('.fei-train-stage')?.className,cap,
      hasRight:!!document.querySelector('.fei-walker-right svg'),hasLeft:!!document.querySelector('.fei-walker-left svg'),
      anim:[track,right,left].map(e=>e?getComputedStyle(e).animationName:''),
      stage:r('.fei-train-stage'),aux:r('.heroAuxStrip'),rail:r('.setRailWrap'),cta:r('.trainCtaBar'),sh:document.documentElement.scrollHeight,
      mirrored:[...document.querySelectorAll('.fei-train-stage svg')].some(s=>/matrix\\(-1/.test(getComputedStyle(s).transform))};
  })())`));
  assert.equal(paceInfo.mode, 'pace');
  assert.ok(paceInfo.cls.includes('is-pace'));
  assert.equal(paceInfo.hasRight && paceInfo.hasLeft, true);
  assert.ok(paceInfo.anim[0].includes('feiPatrolX') && paceInfo.anim[1].includes('feiShowRight') && paceInfo.anim[2].includes('feiShowLeft'), 'pure CSS asymmetric patrol animations: ' + JSON.stringify(paceInfo.anim));
  assert.equal(paceInfo.cap, '菲在场边陪练 · 稳住节奏');
  assert.ok(paceInfo.stage.h <= 40.6 && paceInfo.sh <= 476);
  assert.ok(paceInfo.stage.b <= paceInfo.aux.t + 0.5 && paceInfo.rail.b <= paceInfo.cta.t + 1);
  assert.equal(paceInfo.mirrored, false);
  await sleep(300);
  const snapBytes = await screenshot('train-pace-360x475.png');
  assert.ok(snapBytes > 1000);

  // Tap Fei easter egg: calm micro-copy cycle, light bounce, no focus theft / no set logged.
  const beforeTap = JSON.parse(await evalJS(`JSON.stringify({entries:S().draft.entries[S().draft.currentSlot].length,page,dlg:document.querySelector('#dlg').open,active:document.activeElement?.tagName||''})`));
  const tapSel = '.fei-train-stage [data-a="feiTap"]';
  await clickAny(tapSel, 'tap Fei 1');
  const tap1 = JSON.parse(await evalJS(`JSON.stringify({cap:document.querySelector('.fei-train-caption')?.textContent||'',tapped:document.querySelector('.fei-train-stage')?.classList.contains('is-tapped'),entries:S().draft.entries[S().draft.currentSlot].length,page,dlg:document.querySelector('#dlg').open,active:document.activeElement?.tagName||'',mode:document.querySelector('.fei-train-stage')?.dataset.feiMode})`));
  assert.equal(tap1.cap, '慢慢推，不着急');
  assert.equal(tap1.tapped, true);
  assert.equal(tap1.entries, beforeTap.entries, 'tap must not log a set');
  assert.equal(tap1.page, 'train');
  assert.equal(tap1.dlg, false);
  assert.ok(!['INPUT', 'TEXTAREA', 'SELECT'].includes(tap1.active), 'tap must not move focus into an input');
  assert.equal(tap1.mode, 'pace');
  await sleep(520);
  assert.equal(await evalJS(`document.querySelector('.fei-train-stage')?.classList.contains('is-tapped')`), false, 'bounce class clears');
  await clickAny(tapSel, 'tap Fei 2');
  assert.equal(await evalJS(`document.querySelector('.fei-train-caption')?.textContent`), '这组状态在线');
  await clickAny(tapSel, 'tap Fei 3');
  assert.equal(await evalJS(`document.querySelector('.fei-train-caption')?.textContent`), '我在看着你呢');
  await clickAny(tapSel, 'tap Fei 4');
  assert.equal(await evalJS(`document.querySelector('.fei-train-caption')?.textContent`), '菲在场边陪练 · 稳住节奏');

  // Pace layout across 360x764 and 390x844 too.
  for (const name of ['360x764', '390x844']) {
    const vp = await setVpName(name);
    await evalJS(`render();true`);
    await sleep(160);
    const geo = JSON.parse(await evalJS(`JSON.stringify((()=>{
      const r=s=>{const e=document.querySelector(s);if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),h:+b.height.toFixed(1)}};
      const w=document.querySelector('#heroWeightTrigger,#heroWeightReadout'),rp=document.querySelector('#heroRepsTrigger');
      return {stage:r('.fei-train-stage'),aux:r('.heroAuxStrip'),rail:r('.setRailWrap'),cta:r('.trainCtaBar'),sh:document.documentElement.scrollHeight,sw:document.documentElement.scrollWidth,w:innerWidth,h:innerHeight,
        cluster:w&&rp?(w.getBoundingClientRect().top+rp.getBoundingClientRect().bottom)/2:null,mode:document.querySelector('.fei-train-stage')?.dataset.feiMode};
    })())`));
    assert.equal(geo.mode, 'pace');
    assert.ok(geo.stage.h <= 44.6 && geo.stage.h >= 40);
    assert.ok(geo.stage.b <= geo.aux.t + 0.5, name + ' stage clear of hero content');
    assert.ok(geo.rail.b <= geo.cta.t + 1 && geo.sh <= geo.h + 1 && geo.sw <= geo.w + 1);
    assert.ok(Math.abs(geo.cluster - geo.h / 2) <= 26, `${name}: weight/reps stays centered (${geo.cluster} vs ${geo.h / 2})`);
  }

  // -------------------------------------------------------------------------
  // Flow 2: non-PR celebrate then PR celebrate + rest stage + rest layout
  // -------------------------------------------------------------------------
  await setVpName('360x475');
  await seedSpace();
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(180);
  await clickAny('.trainPrimaryBtn[data-a="log"]', 'log warmup set (non-PR celebrate)');
  await sleep(90);
  let cel = JSON.parse(await evalJS(`JSON.stringify((()=>{
    const top=document.querySelectorAll('.fei-train-stage'),rest=document.querySelectorAll('.fei-rest-stage'),s=rest[0];
    return {topCount:top.length,restCount:rest.length,state:s?.dataset.feiRest,pr:s?.classList.contains('is-pr'),celebrate:s?.classList.contains('is-celebrate'),tag:s?.querySelector('.fei-rest-tag')?.textContent||'',h:s?.getBoundingClientRect().height||0,cheer:(s?.innerHTML||'').includes('fei-anim-cheer')};
  })())`));
  assert.equal(cel.topCount, 0, 'expanded rest hides top train stage');
  assert.equal(cel.restCount, 1, 'expanded rest shows exactly one rest stage');
  assert.equal(cel.state, 'celebrate');
  assert.equal(cel.celebrate, true);
  assert.equal(cel.pr, false);
  assert.equal(cel.tag, '本组拿下');
  assert.equal(cel.cheer, true, 'celebrate pose uses official cheer SVG');
  assert.ok(cel.h >= 47 && cel.h <= 50);
  await sleep(1700);
  const afterNonPr = JSON.parse(await evalJS(`JSON.stringify((()=>{const top=document.querySelectorAll('.fei-train-stage'),rest=document.querySelectorAll('.fei-rest-stage'),s=rest[0];return {topCount:top.length,restCount:rest.length,state:s?.dataset.feiRest,tag:s?.querySelector('.fei-rest-tag')?.textContent||''};})())`));
  assert.equal(afterNonPr.topCount, 0);
  assert.equal(afterNonPr.restCount, 1);
  assert.equal(afterNonPr.state, 'loaf', 'non-PR rest celebration switches to loaf after ~1.5s');
  assert.equal(afterNonPr.tag, '歇一会儿');

  // PR celebrate at 360x475.
  await seedSpace();
  await evalJS(`newDraft(0,today(),false);render();true`);
  await evalJS(`(()=>{const y=day(-1),t=dateObj(y).getTime()+18*3600000;S().days[y]={sessions:[{id:'hist-pr',kind:0,startedAt:t-600000,completedAt:t,durationSeconds:600,sets:[
    {id:'hist-1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t-500000}
  ],notes:{},samplePhotoId:''}],photos:[]};saveLocalOnly();return true})()`);
  await sleep(180);
  await clickAny('[data-a="skipWarmup"]', 'skip warmup before PR set');
  await sleep(150);
  await evalJS(`(()=>{
    const d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),rObj=rows[activeRowIndex(d,row)];
    rObj.w=62.5;rObj.r=8;syncDraftInput(d,row,rObj);lock=0;render();return true;
  })()`);
  await sleep(140);
  await clickAny('.trainPrimaryBtn[data-a="log"]', 'log PR set');
  await sleep(90);
  const prCel = JSON.parse(await evalJS(`JSON.stringify((()=>{
    const top=document.querySelectorAll('.fei-train-stage'),rest=document.querySelectorAll('.fei-rest-stage'),s=rest[0];
    const r=e=>{if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),h:+b.height.toFixed(1)}};
    return {topCount:top.length,restCount:rest.length,state:s?.dataset.feiRest,celebrate:s?.classList.contains('is-celebrate'),pr:s?.classList.contains('is-pr'),tag:s?.querySelector('.fei-rest-tag')?.textContent||'',
      hasCrown:(s?.innerHTML||'').includes('#F4C274'),cheer:(s?.innerHTML||'').includes('fei-anim-cheer'),rest:r(s),sh:document.documentElement.scrollHeight};
  })())`));
  assert.equal(prCel.topCount, 0, 'expanded rest has zero top .fei-train-stage');
  assert.equal(prCel.restCount, 1, 'expanded rest has exactly one .fei-rest-stage');
  assert.equal(prCel.state, 'celebrate');
  assert.equal(prCel.celebrate, true);
  assert.equal(prCel.pr, true);
  assert.equal(prCel.tag, '新纪录 · 击掌');
  assert.equal(prCel.hasCrown, true, 'PR crown / gold star accent drawn in rest stage');
  assert.equal(prCel.cheer, true, 'celebrate pose uses official cheer SVG');
  assert.ok(prCel.rest.h >= 47 && prCel.rest.h <= 50);
  assert.ok(prCel.sh <= 476);
  await evalJS(`(()=>{window.__feiRestNodeBeforeCelebrateEnd=document.querySelector('.fei-rest-stage');return true})()`);
  await sleep(450);
  const duringCel = JSON.parse(await evalJS(`JSON.stringify((()=>{const rest=document.querySelectorAll('.fei-rest-stage'),s=rest[0];return {topCount:document.querySelectorAll('.fei-train-stage').length,restCount:rest.length,state:s?.dataset.feiRest,same:s===window.__feiRestNodeBeforeCelebrateEnd,svgSame:s?.querySelector('svg')===window.__feiRestNodeBeforeCelebrateEnd.querySelector('svg')};})())`));
  assert.equal(duringCel.topCount, 0);
  assert.equal(duringCel.restCount, 1);
  assert.equal(duringCel.state, 'celebrate');
  assert.equal(duringCel.same, true, 'ticks during celebrate must not rebuild rest stage');
  assert.equal(duringCel.svgSame, true, 'celebrate SVG node stays identical during countdown ticks');
  await screenshot('train-celebrate-360x475.png');
  await waitExpr(`document.querySelector('.fei-rest-stage')?.dataset.feiRest==='loaf'`, 'rest celebrate switches to loaf', 3500);
  const afterCel = JSON.parse(await evalJS(`JSON.stringify((()=>{const top=document.querySelectorAll('.fei-train-stage'),rest=document.querySelectorAll('.fei-rest-stage'),s=rest[0];return {topCount:top.length,restCount:rest.length,state:s?.dataset.feiRest,tag:s?.querySelector('.fei-rest-tag')?.textContent||'',restSame:s===window.__feiRestNodeBeforeCelebrateEnd,oldConnected:window.__feiRestNodeBeforeCelebrateEnd.isConnected};})())`));
  assert.equal(afterCel.topCount, 0, 'after celebration still only rest stage');
  assert.equal(afterCel.restCount, 1);
  assert.equal(afterCel.state, 'loaf');
  assert.equal(afterCel.tag, '歇一会儿');
  assert.equal(afterCel.restSame, false, 'rest stage switches from celebrate to loaf in place');
  assert.equal(afterCel.oldConnected, false);
  await evalJS(`(()=>{window.__feiRestLoafNode=document.querySelector('.fei-rest-stage');return true})()`);
  await sleep(700);
  const loafStable = JSON.parse(await evalJS(`JSON.stringify((()=>{const rest=document.querySelectorAll('.fei-rest-stage'),s=rest[0];return {topCount:document.querySelectorAll('.fei-train-stage').length,restCount:rest.length,state:s?.dataset.feiRest,same:s===window.__feiRestLoafNode,svgSame:s?.querySelector('svg')===window.__feiRestLoafNode.querySelector('svg')};})())`));
  assert.equal(loafStable.topCount, 0);
  assert.equal(loafStable.restCount, 1);
  assert.equal(loafStable.state, 'loaf');
  assert.equal(loafStable.same, true, 'normal 1s countdown ticks must not rebuild loaf stage');
  assert.equal(loafStable.svgSame, true);

  // Rest loaf layout at 360x475, 360x764, 390x844 (stage height 48 / 62).
  await setVpName('360x475');
  await evalJS(`(()=>{const d=S().draft;d.deadline=Date.now()+60000;d.restCollapsed=false;save();render();return true})()`);
  await sleep(220);
  const restMeasure = async (label, expectH) => JSON.parse(await evalJS(`JSON.stringify((()=>{
    const r=e=>{if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),l:+b.left.toFixed(1),r:+b.right.toFixed(1),w:+b.width.toFixed(1),h:+b.height.toFixed(1)}};
    const hit=e=>{if(!e)return false;const b=e.getBoundingClientRect();if(b.width<1||b.height<1||b.top<-0.5||b.left<-0.5||b.bottom>innerHeight+0.5||b.right>innerWidth+0.5)return false;const at=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return !!at&&(at===e||e.contains(at))};
    const eyebrow=document.querySelector('.restEyebrow'),stage=document.querySelector('.fei-rest-stage'),clock=document.querySelector('.restBigClock');
    const ctrl=[...document.querySelectorAll('.restCtrlBtn')],feel=[...document.querySelectorAll('.feelPill')];
    const rail=document.querySelector('.setRail'),railWrap=document.querySelector('.setRailWrap'),cta=document.querySelector('.trainCtaBar');
    const preview=document.querySelector('.trainRestPreviewBtn'),undo=document.querySelector('.trainCtaInner .undoBtn'),skip=document.querySelector('.restCtrlBtn.skipBtn');
    return {w:innerWidth,h:innerHeight,sh:document.documentElement.scrollHeight,sw:document.documentElement.scrollWidth,
      topCount:document.querySelectorAll('.fei-train-stage').length,restCount:document.querySelectorAll('.fei-rest-stage').length,
      state:stage?.dataset.feiRest,tag:stage?.querySelector('.fei-rest-tag')?.textContent||'',eyebrow:r(eyebrow),stage:r(stage),clock:r(clock),
      orderOk:!!eyebrow&&!!stage&&!!clock&&!!(eyebrow.compareDocumentPosition(stage)&4)&&!!(stage.compareDocumentPosition(clock)&4),
      gapTop:+(stage.getBoundingClientRect().top-eyebrow.getBoundingClientRect().bottom).toFixed(1),gapBottom:+(clock.getBoundingClientRect().top-stage.getBoundingClientRect().bottom).toFixed(1),
      ctrlHits:ctrl.map(hit),feelHits:feel.map(hit),railHit:hit(rail),railIn:!!railWrap&&hit(railWrap),
      previewHit:preview?hit(preview):null,undoHit:undo?hit(undo):null,skipHit:skip?hit(skip):null,
      ctaTop:+cta.getBoundingClientRect().top.toFixed(1),railBottom:+railWrap.getBoundingClientRect().bottom.toFixed(1),
      nextText:document.querySelector('.restNextUp')?.textContent||''
    };
  })())`));
  let rm = await restMeasure('rest-loaf 475', 48);
  assert.equal(rm.topCount, 0, 'rest loaf: zero top train stage');
  assert.equal(rm.restCount, 1, 'rest loaf: exactly one rest stage');
  assert.equal(rm.state, 'loaf');
  assert.equal(rm.tag, '歇一会儿');
  assert.equal(rm.orderOk, true);
  assert.ok(Math.abs(rm.stage.h - 48) <= 1.2, `rest stage 48px at 475 (got ${rm.stage.h})`);
  assert.ok(rm.gapTop >= 0 && rm.gapBottom >= 0);
  assert.ok(rm.sw <= rm.w + 1 && rm.sh <= rm.h + 1, 'rest loaf no overflow at 475');
  assert.ok(rm.railBottom <= rm.ctaTop + 1, 'bottom set rail above CTA at 475');
  assert.deepEqual(rm.ctrlHits, [true, true, true], 'rest −15s/+15s/跳过 hittable at 475');
  assert.deepEqual(rm.feelHits, [true, true, true], 'feel pills hittable at 475');
  assert.equal(rm.railHit && rm.previewHit && rm.skipHit, true, 'rail + next group preview + skip hittable at 475');
  if (rm.undoHit !== null) assert.equal(rm.undoHit, true, 'undo button hittable at 475');
  await screenshot('rest-loaf-360x475.png');
  for (const name of ['360x764', '390x844']) {
    await setVpName(name);
    await evalJS(`render();true`);
    await sleep(150);
    const geo = JSON.parse(await evalJS(`JSON.stringify((()=>{const e=document.querySelector('.fei-rest-stage');const b=e.getBoundingClientRect();return {h:b.height,w:innerWidth,vh:innerHeight,sw:document.documentElement.scrollWidth,sh:document.documentElement.scrollHeight,topCount:document.querySelectorAll('.fei-train-stage').length,restCount:document.querySelectorAll('.fei-rest-stage').length};})())`));
    assert.ok(Math.abs(geo.h - 62) <= 1.2, `${name}: rest stage 62px (got ${geo.h})`);
    assert.equal(geo.topCount, 0, name + ' rest keeps top train stage hidden');
    assert.equal(geo.restCount, 1, name + ' rest keeps single rest stage');
    assert.ok(geo.sw <= geo.w + 1 && geo.sh <= geo.vh + 1);
  }
  await setVpName('360x475');
  await evalJS(`render();true`);
  await sleep(150);

  // Cross-state tick test: node identity stays while loaf (12s->11s), replaced once at 11s->10s -> ready, stable 10s->9s.
  await evalJS(`(()=>{const d=S().draft;d.deadline=Date.now()+12300;save();render();window.__feiStageOld=document.querySelector('.fei-rest-stage');window.__feiStageOldState=window.__feiStageOld.dataset.feiRest;return true})()`);
  await waitExpr(`document.querySelector('#clock')?.textContent==='00:11'`, 'clock reaches 00:11', 5000);
  const at11 = JSON.parse(await evalJS(`JSON.stringify({state:document.querySelector('.fei-rest-stage')?.dataset.feiRest,same:document.querySelector('.fei-rest-stage')===window.__feiStageOld,oldState:window.__feiStageOldState,oldConnected:window.__feiStageOld.isConnected,svgSame:document.querySelector('.fei-rest-stage svg')===window.__feiStageOld.querySelector('svg')})`));
  assert.equal(at11.oldState, 'loaf');
  assert.equal(at11.state, 'loaf');
  assert.equal(at11.same, true, 'loaf DOM must not be rebuilt between 12s and 11s');
  assert.equal(at11.svgSame, true, 'SVG node identity preserved while state unchanged');
  await waitExpr(`document.querySelector('#clock')?.textContent==='00:10'`, 'clock reaches 00:10', 4000);
  const at10 = JSON.parse(await evalJS(`JSON.stringify({state:document.querySelector('.fei-rest-stage')?.dataset.feiRest,tag:document.querySelector('.fei-rest-tag')?.textContent||'',same:document.querySelector('.fei-rest-stage')===window.__feiStageOld,oldConnected:window.__feiStageOld.isConnected,isReady:document.querySelector('.fei-rest-stage')?.classList.contains('is-ready')})`));
  assert.equal(at10.state, 'ready');
  assert.equal(at10.tag, '准备上场');
  assert.equal(at10.isReady, true);
  assert.equal(at10.same, false, 'state crossing 11s->10s must replace rest stage DOM once');
  assert.equal(at10.oldConnected, false);
  await evalJS(`(()=>{window.__feiStageReady=document.querySelector('.fei-rest-stage');return true})()`);
  await screenshot('rest-ready-360x475.png');
  await waitExpr(`document.querySelector('#clock')?.textContent !== '00:10'`, 'ready clock keeps ticking', 4000);
  const at9 = JSON.parse(await evalJS(`JSON.stringify({state:document.querySelector('.fei-rest-stage')?.dataset.feiRest,same:document.querySelector('.fei-rest-stage')===window.__feiStageReady,clock:document.querySelector('#clock')?.textContent})`));
  assert.ok(['00:09', '00:08', '00:07'].includes(at9.clock), 'clock keeps ticking down in ready state: ' + at9.clock);
  assert.equal(at9.state, 'ready');
  assert.equal(at9.same, true, 'ready state must not rebuild SVG per second');
  rm = await restMeasure('rest-ready 475', 48);
  assert.equal(rm.topCount, 0);
  assert.equal(rm.restCount, 1);
  assert.equal(rm.state, 'ready');
  assert.deepEqual(rm.ctrlHits, [true, true, true]);
  assert.deepEqual(rm.feelHits, [true, true, true]);
  assert.equal(rm.skipHit && rm.previewHit && rm.railHit, true);
  assert.ok(rm.sw <= rm.w + 1 && rm.sh <= rm.h + 1);

  // -------------------------------------------------------------------------
  // Flow 3: between-exercise rest -> lead (>10s) / ready (<=10s), collapsed floating bar avatar
  // -------------------------------------------------------------------------
  await seedSpace({ oneFormalFirst: true });
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(160);
  await clickAny('[data-a="skipWarmup"]', 'skip warmup before between rest');
  await sleep(150);
  await clickAny('.trainPrimaryBtn[data-a="log"]', 'log last set of exercise -> between rest');
  await sleep(100);
  await setVpName('360x475');
  const betweenCel = JSON.parse(await evalJS(`JSON.stringify((()=>{
    const top=document.querySelectorAll('.fei-train-stage'),rest=document.querySelectorAll('.fei-rest-stage'),s=rest[0];
    window.__feiBetweenCelebrateNode=s;
    return {kind:S().draft.restKind,topCount:top.length,restCount:rest.length,state:s?.dataset.feiRest,pr:s?.classList.contains('is-pr'),tag:s?.querySelector('.fei-rest-tag')?.textContent||'',h:s?.getBoundingClientRect().height||0,sh:document.documentElement.scrollHeight};
  })())`));
  assert.equal(betweenCel.kind, 'exercise');
  assert.equal(betweenCel.topCount, 0, 'between rest celebrate has zero top train stage');
  assert.equal(betweenCel.restCount, 1, 'between rest celebrate has exactly one rest stage');
  assert.equal(betweenCel.state, 'celebrate');
  assert.equal(betweenCel.pr, false);
  assert.equal(betweenCel.tag, '本组拿下');
  assert.ok(betweenCel.h >= 47 && betweenCel.h <= 50);
  assert.ok(betweenCel.sh <= 476);
  await waitExpr(`document.querySelector('.fei-rest-stage')?.dataset.feiRest==='lead'`, 'between rest celebrate switches to lead', 3500);
  const betweenSwitch = JSON.parse(await evalJS(`JSON.stringify((()=>{const top=document.querySelectorAll('.fei-train-stage'),rest=document.querySelectorAll('.fei-rest-stage'),s=rest[0];return {topCount:top.length,restCount:rest.length,state:s?.dataset.feiRest,same:s===window.__feiBetweenCelebrateNode,oldConnected:window.__feiBetweenCelebrateNode.isConnected};})())`));
  assert.equal(betweenSwitch.topCount, 0);
  assert.equal(betweenSwitch.restCount, 1);
  assert.equal(betweenSwitch.state, 'lead');
  assert.equal(betweenSwitch.same, false, 'between rest switches celebrate -> lead in place');
  assert.equal(betweenSwitch.oldConnected, false);
  await sleep(120);
  const betweenInfo = JSON.parse(await evalJS(`JSON.stringify((()=>{
    const r=e=>{if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),l:+b.left.toFixed(1),r:+b.right.toFixed(1),w:+b.width.toFixed(1),h:+b.height.toFixed(1)}};
    const hit=e=>{if(!e)return false;const b=e.getBoundingClientRect();if(b.width<1||b.height<1||b.top<-0.5||b.left<-0.5||b.bottom>innerHeight+0.5||b.right>innerWidth+0.5)return false;const at=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return !!at&&(at===e||e.contains(at))};
    const stage=document.querySelector('.fei-rest-stage'),eyebrow=document.querySelector('.restEyebrow'),clock=document.querySelector('.restBigClock');
    const rail=document.querySelector('.setRail'),preview=document.querySelector('.trainRestPreviewBtn');
    return {kind:S().draft.restKind,between:!!document.querySelector('.betweenRestHero'),state:stage?.dataset.feiRest,tag:stage?.querySelector('.fei-rest-tag')?.textContent||'',
      topCount:document.querySelectorAll('.fei-train-stage').length,restCount:document.querySelectorAll('.fei-rest-stage').length,
      stage:r(stage),eyebrow:r(eyebrow),clock:r(clock),orderOk:stage.getBoundingClientRect().top>=eyebrow.getBoundingClientRect().bottom-0.5&&clock.getBoundingClientRect().top>=stage.getBoundingClientRect().bottom-0.5,
      sh:document.documentElement.scrollHeight,sw:document.documentElement.scrollWidth,h:innerHeight,w:innerWidth,
      nextText:document.querySelector('.restNextUp')?.textContent||'',
      ctrlHits:[...document.querySelectorAll('.restCtrlBtn')].map(hit),feelHits:[...document.querySelectorAll('.feelPill')].map(hit),railHit:hit(rail),previewHit:hit(preview)};
  })())`));
  assert.equal(betweenInfo.kind, 'exercise');
  assert.equal(betweenInfo.between, true);
  assert.equal(betweenInfo.topCount, 0);
  assert.equal(betweenInfo.restCount, 1);
  assert.equal(betweenInfo.state, 'lead');
  assert.equal(betweenInfo.tag, '带路换项 ›');
  assert.ok(betweenInfo.orderOk);
  assert.ok(betweenInfo.nextText.includes('上斜卧推'), 'next exercise hint: ' + betweenInfo.nextText);
  assert.ok(betweenInfo.sh <= 476 && betweenInfo.sw <= 361, 'between rest fits 360x475');
  assert.ok(Math.abs(betweenInfo.stage.h - 48) <= 1.2);
  assert.deepEqual(betweenInfo.ctrlHits, [true, true, true]);
  assert.deepEqual(betweenInfo.feelHits, [true, true, true]);
  assert.equal(betweenInfo.railHit && betweenInfo.previewHit, true);
  await screenshot('between-rest-360x475.png');
  for (const name of ['360x764', '390x844']) {
    await setVpName(name);
    await evalJS(`render();true`);
    await sleep(150);
    const geo = JSON.parse(await evalJS(`JSON.stringify((()=>{const e=document.querySelector('.fei-rest-stage');const b=e.getBoundingClientRect();return {state:e.dataset.feiRest,h:b.height,sw:document.documentElement.scrollWidth,w:innerWidth,sh:document.documentElement.scrollHeight,vh:innerHeight,topCount:document.querySelectorAll('.fei-train-stage').length,restCount:document.querySelectorAll('.fei-rest-stage').length};})())`));
    assert.equal(geo.state, 'lead');
    assert.equal(geo.topCount, 0, name + ' between rest hides top train stage');
    assert.equal(geo.restCount, 1, name + ' between rest keeps single rest stage');
    assert.ok(Math.abs(geo.h - 62) <= 1.2, `${name}: between rest stage 62px`);
    assert.ok(geo.sw <= geo.w + 1 && geo.sh <= geo.vh + 1, `${name}: between rest overflow ${JSON.stringify(geo)}`);
  }
  // between rest <=10s must switch to ready too.
  await setVpName('360x475');
  await evalJS(`(()=>{const d=S().draft;d.deadline=Date.now()+8200;save();render();return true})()`);
  await sleep(180);
  const betweenReady = JSON.parse(await evalJS(`JSON.stringify({state:document.querySelector('.fei-rest-stage')?.dataset.feiRest,topCount:document.querySelectorAll('.fei-train-stage').length,restCount:document.querySelectorAll('.fei-rest-stage').length})`));
  assert.equal(betweenReady.state, 'ready', 'between rest <=10s is ready');
  assert.equal(betweenReady.topCount, 0);
  assert.equal(betweenReady.restCount, 1);

  // Expand/collapse floating bar with 24px mini avatar on all viewports.
  await evalJS(`(()=>{const d=S().draft;d.deadline=Date.now()+60000;d.restCollapsed=false;save();render();return true})()`);
  await sleep(150);
  await clickAny('.trainRestPreviewBtn', 'collapse rest to floating bar');
  await sleep(200);
  for (const vp of VIEWPORTS) {
    await setVpName(vp.name);
    await evalJS(`render();true`);
    await sleep(150);
    const f = JSON.parse(await evalJS(`JSON.stringify((()=>{
      const bar=document.querySelector('.floatRestBar'),main=document.querySelector('.floatRestMain'),av=document.querySelector('.fei-mini-avatar'),skip=document.querySelector('.floatRestSkip'),label=document.querySelector('.floatRestLabel');
      const r=e=>{if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),l:+b.left.toFixed(1),r:+b.right.toFixed(1),w:+b.width.toFixed(1),h:+b.height.toFixed(1)}};
      const hit=e=>{if(!e)return false;const b=e.getBoundingClientRect();if(b.width<1||b.height<1||b.top<-0.5||b.left<-0.5||b.bottom>innerHeight+0.5||b.right>innerWidth+0.5)return false;const at=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return !!at&&(at===e||e.contains(at))};
      const svg=av?.querySelector('svg');
      return {hasBar:!!bar,hasHero:!!document.querySelector('.restHero'),firstChild:main?.firstElementChild===av,avatar:r(av),svg:r(svg),bar:r(bar),skipHit:hit(skip),skip:r(skip),label:r(label),rail:r(document.querySelector('.setRailWrap')),cta:r(document.querySelector('.trainCtaBar')),
        accent:(av?.innerHTML||'').includes('#F2A365'),sh:document.documentElement.scrollHeight,sw:document.documentElement.scrollWidth,w:innerWidth,h:innerHeight,text:bar?.innerText||'',
        topCount:document.querySelectorAll('.fei-train-stage').length,restCount:document.querySelectorAll('.fei-rest-stage').length,topMode:document.querySelector('.fei-train-stage')?.dataset.feiMode||''};
    })())`));
    assert.equal(f.hasBar, true, vp.name + ' float bar');
    assert.equal(f.hasHero, false, vp.name + ' float bar replaces rest hero');
    assert.equal(f.topCount, 1, vp.name + ' collapsed rest restores single top train stage');
    assert.equal(f.restCount, 0, vp.name + ' collapsed rest removes rest stage');
    assert.equal(f.topMode, 'pace', vp.name + ' collapsed non-celebrate top stage is pace');
    assert.equal(f.firstChild, true, vp.name + ' avatar first child of .floatRestMain');
    assert.ok(Math.abs(f.avatar.w - 24) <= 0.6 && Math.abs(f.avatar.h - 24) <= 0.6, `${vp.name}: mini avatar 24px (${f.avatar.w}x${f.avatar.h})`);
    assert.ok(Math.abs(f.svg.w - 24) <= 0.6 && Math.abs(f.svg.h - 24) <= 0.6, vp.name + ' mini avatar svg 24px');
    assert.ok(f.avatar.r <= f.label.l + 0.5, vp.name + ' avatar left of label');
    assert.equal(f.accent, true, vp.name + ' avatar split accent ring');
    assert.equal(f.skipHit, true, vp.name + ' float skip hittable');
    assert.ok(f.sw <= f.w + 1, vp.name + ' no horizontal overflow');
    assert.ok(f.sh <= f.h + 1, `${vp.name}: collapsed rest fits first screen ${JSON.stringify(f)}`);
    assert.ok(f.rail.b <= f.cta.t + 1, vp.name + ' collapsed rail above CTA');
    assert.ok(f.text.includes('动作间休息'));
  }

  // -------------------------------------------------------------------------
  // Flow 3b: 360x475 collapse -> checklist switch exercise -> expand cross-origin rest (P1-1)
  // -------------------------------------------------------------------------
  await resetPage();
  await setVpName('360x475');
  await seedSpace();
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(180);
  const crossSlots = JSON.parse(await evalJS(`JSON.stringify((()=>{const d=S().draft;return {slotA:d.ex[0][5],slotB:d.ex[1][5],nameB:displayLabel(d.ex[1][4],d.ex[1][0])};})())`));
  await clickAny('[data-a="skipWarmup"]', 'cross rest: skip warmup');
  await sleep(150);
  await clickAny('.trainPrimaryBtn[data-a="log"]', 'cross rest: log first set of exercise A');
  await sleep(100);
  const crossCel = JSON.parse(await evalJS(`JSON.stringify((()=>{const top=document.querySelectorAll('.fei-train-stage'),rest=document.querySelectorAll('.fei-rest-stage'),s=rest[0];return {topCount:top.length,restCount:rest.length,state:s?.dataset.feiRest};})())`));
  assert.equal(crossCel.topCount, 0);
  assert.equal(crossCel.restCount, 1);
  assert.equal(crossCel.state, 'celebrate');
  await waitExpr(`document.querySelector('.fei-rest-stage')?.dataset.feiRest==='loaf'`, 'cross rest: celebrate settles to loaf', 3500);
  await clickAny('.trainRestPreviewBtn', 'cross rest: collapse rest to floating bar');
  await sleep(180);
  const crossCollapsed = JSON.parse(await evalJS(`JSON.stringify((()=>{const top=document.querySelectorAll('.fei-train-stage'),rest=document.querySelectorAll('.fei-rest-stage');return {bar:!!document.querySelector('.floatRestBar'),mini:!!document.querySelector('.fei-mini-avatar'),topCount:top.length,restCount:rest.length,topMode:document.querySelector('.fei-train-stage')?.dataset.feiMode||''};})())`));
  assert.equal(crossCollapsed.bar, true);
  assert.equal(crossCollapsed.mini, true);
  assert.equal(crossCollapsed.topCount, 1);
  assert.equal(crossCollapsed.restCount, 0);
  assert.equal(crossCollapsed.topMode, 'pace');
  // Real UI path: 清单 -> choose second exercise -> floating bar stays while rest collapsed.
  await clickAny('.trainTopActions [data-a="openTrainChecklist"]', 'cross rest: open checklist');
  await waitExpr(`document.querySelector('#dlg')?.open && !!document.querySelector('#trainChecklistList')`, 'cross rest: checklist open');
  await clickAny(`#trainChecklistList [data-a="jump"][data-v="${crossSlots.slotB}"]`, 'cross rest: switch to exercise B');
  await waitExpr(`S().draft.currentSlot===${JSON.stringify(crossSlots.slotB)} && !document.querySelector('#dlg')?.open`, 'cross rest: switched to exercise B');
  await sleep(150);
  const crossSwitched = JSON.parse(await evalJS(`JSON.stringify((()=>{const top=document.querySelectorAll('.fei-train-stage'),rest=document.querySelectorAll('.fei-rest-stage'),bar=document.querySelector('.floatRestBar');return {current:S().draft.currentSlot,restCollapsed:S().draft.restCollapsed,bar:!!bar,mini:!!document.querySelector('.fei-mini-avatar'),topCount:top.length,restCount:rest.length,topMode:document.querySelector('.fei-train-stage')?.dataset.feiMode||''};})())`));
  assert.equal(crossSwitched.current, crossSlots.slotB);
  assert.equal(crossSwitched.restCollapsed, true);
  assert.equal(crossSwitched.bar, true);
  assert.equal(crossSwitched.mini, true);
  assert.equal(crossSwitched.topCount, 1);
  assert.equal(crossSwitched.restCount, 0);
  assert.equal(crossSwitched.topMode, 'pace');
  // Expand rest from floating bar -> cross-origin rest hero with origin switch.
  await clickAny('.floatRestMain', 'cross rest: expand rest from floating bar');
  await waitExpr(`!!document.querySelector('.restHero') && !!document.querySelector('.restOriginSwitch')`, 'cross rest: expanded with origin switch');
  await sleep(280);
  const crossGeo = JSON.parse(await evalJS(`JSON.stringify((()=>{
    const r=e=>{if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),l:+b.left.toFixed(1),r:+b.right.toFixed(1),w:+b.width.toFixed(1),h:+b.height.toFixed(1)}};
    const hit=e=>{if(!e)return false;const b=e.getBoundingClientRect();if(b.width<1||b.height<1||b.top<-0.5||b.left<-0.5||b.bottom>innerHeight+0.5||b.right>innerWidth+0.5)return false;const at=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return !!at&&(at===e||e.contains(at))};
    const eyebrow=document.querySelector('.restEyebrow'),origin=document.querySelector('.restOriginSwitch'),stage=document.querySelector('.fei-rest-stage'),clock=document.querySelector('.restBigClock'),track=document.querySelector('.restTrack'),ctrl=document.querySelector('.restControlRow'),feel=document.querySelector('.restFeelBlock'),railWrap=document.querySelector('.setRailWrap'),rail=document.querySelector('.setRail'),cta=document.querySelector('.trainCtaBar');
    const originBtn=document.querySelector('.restOriginBtn'),ctrlBtns=[...document.querySelectorAll('.restCtrlBtn')],feels=[...document.querySelectorAll('.feelPill')],chips=[...document.querySelectorAll('.setChip')],addChip=document.querySelector('.setAddChip'),ctaBtns=[...document.querySelectorAll('.trainCtaInner button')];
    const interactive=[originBtn,...ctrlBtns,...feels,...chips,addChip,...ctaBtns].filter(Boolean);
    const overlaps=[];
    for(let i=0;i<interactive.length;i++)for(let j=i+1;j<interactive.length;j++){
      const a=interactive[i],b=interactive[j];if(a===b||a.contains(b)||b.contains(a))continue;
      const ar=a.getBoundingClientRect(),br=b.getBoundingClientRect();
      const ox=Math.min(ar.right,br.right)-Math.max(ar.left,br.left),oy=Math.min(ar.bottom,br.bottom)-Math.max(ar.top,br.top);
      if(ox>0.5&&oy>0.5)overlaps.push((a.dataset.a||a.className)+'/'+(b.dataset.a||b.className));
    }
    const blocks=[eyebrow,stage,origin,clock,track,ctrl,feel,railWrap,cta].filter(Boolean).map(r);
    const blockOverlaps=[];
    const named=[['eyebrow',eyebrow],['stage',stage],['origin',origin],['clock',clock],['track',track],['ctrl',ctrl],['feel',feel],['railWrap',railWrap],['cta',cta]].filter(x=>x[1]);
    for(let i=0;i<named.length-1;i++){
      const a=named[i][1].getBoundingClientRect(),b=named[i+1][1].getBoundingClientRect();
      if(a.bottom>b.top+0.5)blockOverlaps.push(named[i][0]+'>'+named[i+1][0]);
    }
    return {w:innerWidth,h:innerHeight,sw:document.documentElement.scrollWidth,sh:document.documentElement.scrollHeight,
      crossClass:document.querySelector('.restHero')?.classList.contains('crossRestHero'),
      topCount:document.querySelectorAll('.fei-train-stage').length,restCount:document.querySelectorAll('.fei-rest-stage').length,
      state:stage?.dataset.feiRest,tag:stage?.querySelector('.fei-rest-tag')?.textContent||'',
      originText:origin?.innerText||'',originWrap:getComputedStyle(origin).flexWrap,originHeight:r(origin).h,
      eyebrow:r(eyebrow),stage:r(stage),origin:r(origin),clock:r(clock),track:r(track),ctrl:r(ctrl),feel:r(feel),railWrap:r(railWrap),rail:r(rail),cta:r(cta),
      hits:{originBtn:hit(originBtn),ctrl:ctrlBtns.map(hit),feels:feels.map(hit),rail:hit(rail),chips:chips.map(hit),addChip:addChip?hit(addChip):true,cta:ctaBtns.map(hit)},
      overlaps,blockOverlaps
    };
  })())`));
  assert.equal(crossGeo.w, 360);
  assert.equal(crossGeo.h, 475);
  assert.ok(crossGeo.sh <= 475, `cross-origin rest fits 475 (sh=${crossGeo.sh})`);
  assert.ok(crossGeo.sw <= 360, `cross-origin rest no horizontal overflow (sw=${crossGeo.sw})`);
  assert.equal(crossGeo.crossClass, true);
  assert.equal(crossGeo.topCount, 0, 'cross-origin rest hides top train stage');
  assert.equal(crossGeo.restCount, 1, 'cross-origin rest shows single rest stage');
  assert.equal(crossGeo.state, 'loaf');
  assert.equal(crossGeo.tag, '歇一会儿');
  assert.ok(crossGeo.originText.includes('当前留在') && crossGeo.originText.includes('回到原动作'));
  assert.equal(crossGeo.originWrap, 'nowrap');
  assert.ok(crossGeo.originHeight <= 30, `origin switch is compact single-line (${crossGeo.originHeight}px)`);
  assert.ok(crossGeo.rail.b <= crossGeo.cta.t + 0.5, `setRail bottom ${crossGeo.rail.b} <= CTA top ${crossGeo.cta.t}`);
  assert.ok(crossGeo.railWrap.b <= crossGeo.cta.t + 0.5);
  assert.equal(crossGeo.hits.originBtn, true, '回到原动作 hit');
  assert.deepEqual(crossGeo.hits.ctrl, [true, true, true], 'cross rest -15s/+15s/跳过 hit');
  assert.deepEqual(crossGeo.hits.feels, [true, true, true], 'cross rest feel pills hit');
  assert.equal(crossGeo.hits.rail, true, 'setRail center hit');
  assert.ok(crossGeo.hits.chips.length >= 2 && crossGeo.hits.chips.every(Boolean), 'all set chip centers hit');
  assert.equal(crossGeo.hits.addChip, true, '+组 chip hit');
  assert.ok(crossGeo.hits.cta.length >= 2 && crossGeo.hits.cta.every(Boolean), 'bottom undo/preview buttons hit');
  assert.deepEqual(crossGeo.overlaps, [], 'no interactive overlap in cross-origin rest');
  assert.deepEqual(crossGeo.blockOverlaps, [], 'no visual block overlap in cross-origin rest');
  await screenshot('rest-cross-origin-360x475.png');
  // 回到原动作 works and returns to normal same-exercise rest with no overflow.
  await clickAny('.restOriginBtn', 'cross rest: return to origin exercise');
  await waitExpr(`S().draft.currentSlot===${JSON.stringify(crossSlots.slotA)} && !document.querySelector('.restOriginSwitch')`, 'cross rest: returned to origin exercise');
  await sleep(220);
  const crossBack = JSON.parse(await evalJS(`JSON.stringify((()=>{const r=s=>{const e=document.querySelector(s);if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1)}};const rail=document.querySelector('.setRail');const b=rail.getBoundingClientRect();const at=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return {sh:document.documentElement.scrollHeight,sw:document.documentElement.scrollWidth,railBottom:+b.bottom.toFixed(1),ctaTop:+r('.trainCtaBar').t,railHit:!!at&&(at===rail||rail.contains(at)),topCount:document.querySelectorAll('.fei-train-stage').length,restCount:document.querySelectorAll('.fei-rest-stage').length,current:S().draft.currentSlot};})())`));
  assert.equal(crossBack.current, crossSlots.slotA);
  assert.ok(crossBack.sh <= 475 && crossBack.sw <= 360);
  assert.ok(crossBack.railBottom <= crossBack.ctaTop + 0.5);
  assert.equal(crossBack.railHit, true);
  assert.equal(crossBack.topCount, 0);
  assert.equal(crossBack.restCount, 1);

  // -------------------------------------------------------------------------
  // Flow 4: 900px Share card exports + 360x475 share view geometry
  // -------------------------------------------------------------------------
  await setVpName('360x475');
  await resetPage();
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

  const buildCard = async (sess, date, sceneId) => JSON.parse(await evalJS(`(()=>{
    window.__cardTexts=[];window.__feiCalls=[];
    const p=${JSON.stringify({ sess, date, sceneId })};
    const url=buildShareCardDataUrl(p.sess,p.date,p.sceneId);
    return JSON.stringify({url,texts:window.__cardTexts.slice(),calls:window.__feiCalls.slice(),plan:shareCardPlan(p.sess),metrics:shareCardMetrics(p.sess)});
  })()`));
  const assertChineseOnly = (texts, label) => {
    for (const raw of texts) {
      const text = String(raw);
      const stripped = text.replace(/PUSH|PULL|LEGS/g, '').replace(/kg|lb/g, '');
      assert.ok(!/[A-Za-z]/.test(stripped), `${label}: share card leaked English text "${text}"`);
    }
    for (const forbidden of ['NEW PR', 'FEI COMPANION', 'CALICO', 'BODYWEIGHT', 'FEI EDITION', 'FEI ·', 'EDITORIAL', 'CALIBRATED']) {
      assert.ok(!texts.join('|').includes(forbidden), `${label}: forbidden ${forbidden}`);
    }
  };
  const cards = [
    { name: 'push', session: baseSession, scene: '', file: 'share-push-900.png', mode: 'hero', expect: ['菲陪你练', '推完收工 · 撑过来了', '稳推每一组，胸肩在线', '三花陪练 · 菲'] },
    { name: 'pull-pr', session: pullPrSession, scene: '', file: 'share-pull-pr-900.png', mode: 'hero', expect: ['★ 新纪录达成', '拉背很稳 · 全拿捏了', '刷新个人纪录'] },
    { name: 'legs', session: legsSession, scene: '', file: 'share-legs-900.png', mode: 'hero', expect: ['菲陪你练', '腿日幸存 · 今天没逃腿', '蹲完还在，值得纪念'] },
    { name: 'bodyweight', session: bodyweightSession, scene: '', file: 'share-bodyweight-900.png', mode: 'hero', expect: ['自重打卡 · 菲陪你练', '腿日幸存 · 今天没逃腿', '一张垫子就能开练'] },
    { name: 'photo', session: photoSession, scene: 'plates_glow', file: 'share-photo-900.png', mode: 'badge', expect: ['三花陪练 · 推日', '推完收工'] }
  ];
  for (const card of cards) {
    const info = await buildCard(card.session, '2026-12-20', card.scene);
    assert.equal(info.calls.length, 1, card.name + ' draws Fei once');
    assert.equal(info.calls[0].mode, card.mode, card.name + ' Fei draw mode');
    const joined = info.texts.join('|');
    for (const e of card.expect) assert.ok(joined.includes(e), `${card.name}: expected Chinese text ${e}`);
    assertChineseOnly(info.texts, card.name);
    if (card.mode === 'hero') {
      assert.ok(!info.texts.some(t => t === 'PULL' && card.name !== 'pull-pr') || card.name === 'pull-pr');
    }
    const png = savePngDataUrl(info.url, card.file);
    assert.equal(png.width, 900);
    assert.equal(png.height, info.plan.height, card.name + ' card height matches plan');
    assert.ok(png.bytes > 50000, card.name + ' PNG bytes');
    console.log(`ok - ${card.name} share card exported 900x${png.height} (${png.bytes} bytes) -> qa/fei-companion/evidence/${card.file}`);
  }
  // Pull PR only has the oversized PULL watermark as English token.
  const pullTexts = (await buildCard(pullPrSession, '2026-12-20', '')).texts;
  assert.equal(pullTexts.filter(t => t === 'PULL').length, 1, 'only oversized PULL watermark remains English');
  // Photo mode does not draw hero caption, only badge caption.
  const photoTexts = (await buildCard(photoSession, '2026-12-20', 'plates_glow')).texts;
  assert.ok(!photoTexts.includes('推完收工 · 撑过来了'), 'photo badge must not include hero block');

  // Share page UI at 360x475 + geometry across viewports.
  await evalJS(`(()=>{
    S().days['2026-12-20']={sessions:${JSON.stringify([baseSession, photoSession])},photos:[]};
    selected='2026-12-20';saveLocalOnly();
    openShareCard('history','2026-12-20','fei-card-photo');
    return true;
  })()`);
  await waitExpr(`page==='shareCard' && !!shareState && !!document.querySelector('#shareCardImg') && document.querySelector('#shareCardImg').complete && document.querySelector('#shareCardImg').naturalWidth>0`, 'share view ready');
  await sleep(180);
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
    return {w:innerWidth,h:innerHeight,sw:document.documentElement.scrollWidth,sh:document.documentElement.scrollHeight,rects,hits,overlaps,
      imgNatural:[el.img?.naturalWidth||0,el.img?.naturalHeight||0],photoText:el.photoBar?.innerText||'',hasSave:!!el.save,hasShare:!!el.share,hasBack:!!el.back,hasDone:!!el.done};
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
  // Restore default (no-photo) view at 360x475 still hit/visible.
  await setVpName('360x475');
  await clickAny('[data-a="clearSharePhoto"]', 'clear share photo');
  await waitExpr(`document.querySelector('.sharePhotoBar')?.innerText.includes('选择练后照片')`, 'share default view restored');
  await waitExpr(`document.querySelector('#shareCardImg')?.complete && document.querySelector('#shareCardImg')?.naturalWidth===900`, 'share default image ready');
  const defGeo = await shareGeo();
  assert.deepEqual(defGeo.overlaps, []);
  for (const key of ['back', 'pick', 'save', 'share', 'done']) assert.equal(defGeo.hits[key], true, 'default share ' + key + ' hittable at 360x475');

  // -------------------------------------------------------------------------
  // Flow 5: global setting off hides everything cleanly + sync timestamp protection
  // -------------------------------------------------------------------------
  backend.reset();
  await resetPage({ sync: true });
  await setVpName('360x475');
  await evalJS(`localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();true`);
  await waitExpr(`syncInitialized`, 'sync initialized');
  await sleep(200);
  await evalJS(`(()=>{
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    let b=db.blank;
    b.plans[0]=[['杠铃卧推','胸',2,8],['上斜哑铃卧推','胸',2,10]];
    b.settings={feiCompanion:true,feiCompanionAt:1000};
    b.days['2026-12-20']={sessions:[{id:'sync-card',kind:0,startedAt:1766200000000,completedAt:1766200600000,durationSeconds:600,notes:{},samplePhotoId:'',sets:[
      {id:'sc1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:1766200100000}
    ]}],photos:[]};
    db.blank=normalizeSpace(b,false);
    S().trainGuideSeen=true;
    saveLocalOnly();
    render();
    return true;
  })()`);
  await forceSync('initial push true@1000');
  await waitFor(() => backend.record.state?.blank?.settings?.feiCompanion === true && backend.record.state?.blank?.settings?.feiCompanionAt === 1000, 'backend baseline true@1000', 8000);
  await evalJS(`newDraft(0,today(),false);render();true`);
  await sleep(180);
  const onStart = JSON.parse(await evalJS(`JSON.stringify({topCount:document.querySelectorAll('.fei-train-stage').length,restCount:document.querySelectorAll('.fei-rest-stage').length})`));
  assert.equal(onStart.topCount, 1, 'train stage visible while switch on');
  assert.equal(onStart.restCount, 0);
  await clickAny('.trainPrimaryBtn[data-a="log"]', 'log set in sync scenario');
  await sleep(130);
  const onRest = JSON.parse(await evalJS(`JSON.stringify((()=>{const top=document.querySelectorAll('.fei-train-stage'),rest=document.querySelectorAll('.fei-rest-stage'),s=rest[0];return {topCount:top.length,restCount:rest.length,state:s?.dataset.feiRest};})())`));
  assert.equal(onRest.topCount, 0, 'expanded rest hides top train stage while switch on');
  assert.equal(onRest.restCount, 1, 'expanded rest shows single rest stage while switch on');
  assert.equal(onRest.state, 'celebrate');

  // Toggle off through the real low-frequency setting UI.
  await evalJS(`openDataManager();true`);
  await waitExpr(`document.querySelector('#dlg')?.open && !!document.querySelector('#feiCompanionToggle')`, 'data manager settings open');
  const beforeToggle = JSON.parse(await evalJS(`JSON.stringify({checked:document.querySelector('#feiCompanionToggle').getAttribute('aria-checked'),text:document.querySelector('#feiCompanionToggle').innerText})`));
  assert.equal(beforeToggle.checked, 'true');
  assert.ok(beforeToggle.text.includes('已开启'));
  await clickAny('#feiCompanionToggle', 'toggle Fei off');
  await waitExpr(`document.querySelector('#dlg')?.open && document.querySelector('#feiCompanionToggle')?.getAttribute('aria-checked')==='false'`, 'toggle refreshed to off');
  const offState = JSON.parse(await evalJS(`JSON.stringify({checked:document.querySelector('#feiCompanionToggle').getAttribute('aria-checked'),text:document.querySelector('#feiCompanionToggle').innerText,settings:structuredClone(S().settings),enabled:feiCompanionEnabled(),behindStage:!!document.querySelector('.fei-train-stage'),behindRest:!!document.querySelector('.fei-rest-stage')})`));
  assert.equal(offState.checked, 'false');
  assert.ok(offState.text.includes('已关闭'));
  assert.equal(offState.enabled, false);
  assert.equal(offState.settings.feiCompanion, false);
  assert.ok(Number(offState.settings.feiCompanionAt) > 1000);
  assert.equal(offState.behindStage, false, 'train stage removed behind modal');
  assert.equal(offState.behindRest, false, 'rest stage removed behind modal');
  const localAt = Number(offState.settings.feiCompanionAt);
  await clickAny('#dlg [data-a="close"]', 'close data manager');
  await waitExpr(`!document.querySelector('#dlg')?.open`, 'dialog closed');
  const hidden = JSON.parse(await evalJS(`JSON.stringify((()=>{
    const r=s=>{const e=document.querySelector(s);if(!e)return null;const b=e.getBoundingClientRect();return {t:+b.top.toFixed(1),b:+b.bottom.toFixed(1),h:+b.height.toFixed(1)}};
    const eb=document.querySelector('.restEyebrow')?.getBoundingClientRect(),cl=document.querySelector('.restBigClock')?.getBoundingClientRect();
    return {stage:!!document.querySelector('.fei-train-stage'),rest:!!document.querySelector('.fei-rest-stage'),mini:!!document.querySelector('.fei-mini-avatar'),
      gap:eb&&cl?+(cl.top-eb.bottom).toFixed(1):null,sh:document.documentElement.scrollHeight,sw:document.documentElement.scrollWidth,h:innerHeight,w:innerWidth,
      rail:r('.setRailWrap'),cta:r('.trainCtaBar'),clock:r('.restBigClock')};
  })())`));
  assert.equal(hidden.stage || hidden.rest || hidden.mini, false, 'no Fei DOM remains when switch off');
  assert.ok(hidden.gap !== null && hidden.gap <= 5, 'no leftover stage gap between eyebrow and clock: ' + hidden.gap);
  assert.ok(hidden.sh <= hidden.h + 1 && hidden.sw <= hidden.w + 1, 'off rest layout has no residual overflow ' + JSON.stringify(hidden));
  assert.ok(hidden.rail.b <= hidden.cta.t + 1);

  // Share card fallback to original cat-free design when off.
  await installCardHooks();
  const offCard = JSON.parse(await evalJS(`(()=>{
    window.__cardTexts=[];window.__feiCalls=[];
    const sess=S().days['2026-12-20'].sessions[0];
    const url=buildShareCardDataUrl(sess,'2026-12-20','');
    return JSON.stringify({url,texts:window.__cardTexts.slice(),calls:window.__feiCalls.slice()});
  })()`));
  assert.equal(offCard.calls.length, 0, 'no Fei draw calls when switch off');
  assert.ok(offCard.url.startsWith('data:image/png;base64,'));
  assert.ok(!offCard.texts.some(t => ['菲陪你练', '三花陪练 · 菲', '★ 新纪录达成', '推完收工 · 撑过来了'].includes(t)), 'off share card drops Fei captions');
  assert.ok(offCard.texts.includes('健身记录 · 练后分享'), 'off share card keeps original colophon');
  for (const raw of offCard.texts) assert.ok(!/[A-Za-z]/.test(String(raw).replace(/PUSH|PULL|LEGS/g,'').replace(/kg|lb/g,'')), 'off share card still Chinese-only: ' + raw);

  // Push off state after debounce, then force stale remote true@1000 to check no regression/reversion.
  await sleep(1200);
  await forceSync('push off state');
  assert.equal(backend.record.state?.blank?.settings?.feiCompanion, false, 'backend receives off state');
  assert.ok(Number(backend.record.state?.blank?.settings?.feiCompanionAt) >= localAt, 'backend keeps newer toggle timestamp');
  const staleState = structuredClone(backend.record.state);
  staleState.blank.settings = { feiCompanion: true, feiCompanionAt: 1000 };
  backend.setRemote(staleState, (backend.record.revision || 0) + 7);
  await forceSync('merge stale remote true@1000');
  const afterStale = JSON.parse(await evalJS(`JSON.stringify({enabled:feiCompanionEnabled(),fei:S().settings.feiCompanion,at:S().settings.feiCompanionAt,stage:!!document.querySelector('.fei-train-stage'),rest:!!document.querySelector('.fei-rest-stage')})`));
  assert.equal(afterStale.enabled, false, 'stale remote true must not turn Fei back on');
  assert.equal(afterStale.fei, false);
  assert.ok(Number(afterStale.at) >= localAt);
  assert.equal(afterStale.stage || afterStale.rest, false);
  assert.equal(backend.record.state?.blank?.settings?.feiCompanion, false, 'push back canonical false');
  assert.ok(Number(backend.record.state?.blank?.settings?.feiCompanionAt) >= localAt);
  await sleep(600);
  await forceSync('idempotent off sync');
  assert.equal(backend.record.state?.blank?.settings?.feiCompanion, false);
  assert.equal(await evalJS(`feiCompanionEnabled()`), false);

  // Reload page with sync: remote pull must keep off and UI stays cat-free.
  await cdp.send('Page.reload', { ignoreCache: true });
  await waitExpr(bootExpr, 'sync reload boot');
  await waitExpr(`syncInitialized && !syncInFlight`, 'reload sync settled', 15000);
  await sleep(450);
  await evalJS(`render();true`);
  const reloaded = JSON.parse(await evalJS(`JSON.stringify({enabled:feiCompanionEnabled(),fei:S().settings.feiCompanion,at:S().settings.feiCompanionAt,hasDraft:!!S().draft})`));
  assert.equal(reloaded.enabled, false, 'after reload sync keeps off');
  assert.equal(reloaded.fei, false);
  assert.ok(Number(reloaded.at) >= localAt);
  if (reloaded.hasDraft) await evalJS(`go('train');true`);
  await sleep(150);
  assert.equal(await evalJS(`!!document.querySelector('.fei-train-stage') || !!document.querySelector('.fei-rest-stage') || !!document.querySelector('.fei-mini-avatar')`), false, 'reloaded UI stays cat-free');
  await installCardHooks();
  const reloadOffCard = JSON.parse(await evalJS(`(()=>{window.__cardTexts=[];window.__feiCalls=[];const sess=S().days['2026-12-20'].sessions[0];const url=buildShareCardDataUrl(sess,'2026-12-20','');return JSON.stringify({ok:url.startsWith('data:image/png;base64,'),calls:window.__feiCalls.length,texts:window.__cardTexts.slice()});})()`));
  assert.equal(reloadOffCard.ok, true);
  assert.equal(reloadOffCard.calls, 0);

  // Toggle back on through UI: local timestamp advances, sync pushes true, UI returns.
  await evalJS(`(()=>{if(!S().draft)newDraft(0,today(),false);else go('train');openDataManager();return true})()`);
  await waitExpr(`document.querySelector('#dlg')?.open && !!document.querySelector('#feiCompanionToggle')`, 'data manager reopen');
  await clickAny('#feiCompanionToggle', 'toggle Fei on');
  await waitExpr(`document.querySelector('#dlg')?.open && document.querySelector('#feiCompanionToggle')?.getAttribute('aria-checked')==='true'`, 'toggle refreshed to on');
  const onState = JSON.parse(await evalJS(`JSON.stringify({enabled:feiCompanionEnabled(),settings:structuredClone(S().settings),topCount:document.querySelectorAll('.fei-train-stage').length,restCount:document.querySelectorAll('.fei-rest-stage').length})`));
  assert.equal(onState.enabled, true);
  assert.equal(onState.settings.feiCompanion, true);
  assert.ok(Number(onState.settings.feiCompanionAt) > localAt);
  assert.equal(onState.topCount + onState.restCount, 1, 'exactly one full Fei stage returns after switch on');
  await clickAny('#dlg [data-a="close"]', 'close data manager after on');
  await waitExpr(`!document.querySelector('#dlg')?.open`, 'dialog closed after on');
  const onUi = JSON.parse(await evalJS(`JSON.stringify({topCount:document.querySelectorAll('.fei-train-stage').length,restCount:document.querySelectorAll('.fei-rest-stage').length})`));
  assert.equal(onUi.topCount + onUi.restCount, 1, 'single full Fei visible after closing settings');
  assert.ok(!(onUi.topCount && onUi.restCount), 'never two full Fei stages together');
  await sleep(1200);
  await forceSync('push on state');
  assert.equal(backend.record.state?.blank?.settings?.feiCompanion, true, 'backend receives on state');
  assert.ok(Number(backend.record.state?.blank?.settings?.feiCompanionAt) > localAt);

  // Final page error assertion across all scenarios.
  assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  assert.deepEqual(consoleErrors, [], 'zero console errors');

  const requiredEvidence = [
    'train-pace-360x475.png', 'train-celebrate-360x475.png', 'rest-loaf-360x475.png', 'rest-ready-360x475.png',
    'between-rest-360x475.png', 'rest-cross-origin-360x475.png', 'share-push-900.png', 'share-pull-pr-900.png',
    'share-legs-900.png', 'share-photo-900.png', 'share-view-360x475.png'
  ];
  for (const name of requiredEvidence) {
    const p = path.join(evidenceDir, name);
    assert.ok(fs.existsSync(p) && fs.statSync(p).size > 1000, 'evidence missing: ' + name);
  }
  console.log('\nAll fei-companion real-browser checks passed (360x475, 360x764, 390x844).');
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

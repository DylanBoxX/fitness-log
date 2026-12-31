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

const edgeCandidates = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].filter(Boolean);
const browserPath = edgeCandidates.find(p => fs.existsSync(p));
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

function createFakeBackend() {
  const state = {
    record: { exists: false, state: null, updatedAt: null, revision: 0, mutationId: null },
    calls: [],
    holdNextPost: false,
    heldPostRelease: null,
    heldPostStarted: null,
    heldPostResolveStarted: null,
    heldPostResolve: null
  };
  state.reset = () => {
    state.record = { exists: false, state: null, updatedAt: null, revision: 0, mutationId: null };
    state.calls.length = 0;
    state.holdNextPost = false;
    state.heldPostRelease = null;
    if (state.heldPostResolve) state.heldPostResolve();
    state.heldPostStarted = new Promise(resolve => { state.heldPostResolveStarted = resolve; });
    state.heldPostReleasePromise = new Promise(resolve => { state.heldPostResolve = resolve; });
  };
  state.reset();
  state.setRemote = (payloadState, revision = 1) => {
    state.record = {
      exists: true,
      state: structuredClone(payloadState),
      updatedAt: new Date().toISOString(),
      revision,
      mutationId: 'qa-remote-' + revision
    };
  };
  state.snapshot = () => structuredClone(state.record);
  state.holdNextPostResponse = () => {
    state.holdNextPost = true;
    state.heldPostStarted = new Promise(resolve => { state.heldPostResolveStarted = resolve; });
    state.heldPostReleasePromise = new Promise(resolve => { state.heldPostResolve = resolve; });
  };
  state.waitForPostInFlight = (timeoutMs = 8000) => Promise.race([
    state.heldPostStarted,
    sleep(timeoutMs).then(() => { throw new Error('Timed out waiting for in-flight POST'); })
  ]);
  state.releaseHeldPost = () => {
    state.heldPostResolve?.();
    state.heldPostRelease = null;
  };
  return state;
}

function startServer(backend) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png'
  };
  const sendJson = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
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
        sendJson(res, 200, {
          ok: true, hasWebhook: false, authRequired: true, selfHostOnly: true,
          updatedAt: backend.record.updatedAt
        });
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
            exists: true,
            state: structuredClone(parsed.state),
            updatedAt: new Date().toISOString(),
            revision: backend.record.revision + 1,
            mutationId: typeof parsed.mutationId === 'string' ? parsed.mutationId : null
          };
          backend.calls.push({ method, url: url.pathname, revision: backend.record.revision });
          if (backend.holdNextPost) {
            backend.holdNextPost = false;
            backend.heldPostResolveStarted?.();
            await backend.heldPostReleasePromise;
          }
          sendJson(res, 200, {
            ok: true, exists: true, updatedAt: backend.record.updatedAt,
            revision: backend.record.revision, mutationId: backend.record.mutationId
          });
          return;
        }
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: 'Not Found' });
        return;
      }
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'preview/index.html';
      const filePath = path.resolve(repoRoot, rel);
      if (!filePath.startsWith(path.resolve(repoRoot)) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      if (path.resolve(filePath) === path.resolve(previewRoot, 'index.html')) {
        let html = fs.readFileSync(filePath, 'utf8');
        html = html.replace('<head>', '<head>\n<script>window.__FITNESS_SELFHOST_ONLY__=true;</script>');
        res.writeHead(200, { 'Content-Type': types['.html'], 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(filePath));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err && err.message || err));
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
    this.handlers = new Map();
    ws.addEventListener('message', event => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const fn of this.handlers.get(msg.method) || []) fn(msg.params);
      }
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
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-delete-set-'));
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
  await cdp.send('Network.enable');
  const pageErrors = [];
  cdp.on('Runtime.exceptionThrown', params => {
    pageErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'page error');
  });
  const evalJS = async expression => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed';
      throw new Error(desc + '\n' + expression.slice(0, 260));
    }
    return res.result.value;
  };
  const setOffline = offline => cdp.send('Network.emulateNetworkConditions', {
    offline,
    latency: 0,
    downloadThroughput: offline ? 0 : -1,
    uploadThroughput: offline ? 0 : -1
  });
  return {
    cdp, evalJS, pageErrors, setOffline,
    close: async () => {
      cdp.close();
      try { proc.kill(); } catch {}
      await sleep(250);
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
    }
  };
}

const SEED_SCRIPT = (withKey = '', flyGroups = 4, benchGroups = 2) => `(() => {
  db.mode='blank';db.guided=true;db.realStarted=true;
  db.blank=normalizeSpace(null,false);
  db.demo=null;
  let b=db.blank;
  b.plans[0]=[
    ['绳索飞鸟','胸',${flyGroups},12,'cable_chest_fly','slot-fly'],
    ['杠铃卧推','胸',${benchGroups},8,'barbell_bench_press','slot-bench']
  ];
  b.displayNames={...(b.displayNames||{}),cable_chest_fly:'绳索飞鸟'};
  db.blank=normalizeSpace(b,false);
  ${withKey ? `localStorage.setItem('training.selfhost.key.v1',${JSON.stringify(withKey)});` : `localStorage.removeItem('training.selfhost.key.v1');`}
  saveLocalOnly();
  newDraft(0,today(),false);
  handle('skipWarmup');
  render();
  return {slots:S().draft.ex.map(r=>r[5]),key:getSelfHostKey(),flyGroups:${flyGroups}};
})()`;

const SNAPSHOT_SCRIPT = `JSON.stringify((() => {
  const d=S().draft,row=d?d.ex[currentIndex(d)]:null,rows=d&&row?ensureSetRows(d,row):[];
  return {
    page,entries:d?recorded(d).length:0,allDone:d?allFormalSetsDone(d):false,flag:d?!!d.allDonePrompted:false,
    dialogOpen:!!$('#dlg')?.open,dlgText:($('#dlg')?.textContent||'').replace(/\\s+/g,' ').trim(),
    finishDialog:!!($('#dlg')?.open && ($('#dlg')?.textContent||'').includes('结束本次训练')),
    undoVisible:!!document.querySelector('[data-a="undo"]'),
    undoText:document.querySelector('[data-a="undo"]')?.textContent?.trim()||'',
    restVisible:!!document.querySelector('.restHero'),betweenRest:!!document.querySelector('.betweenRestHero'),floatRest:!!document.querySelector('.floatRestBar'),
    currentTitle:document.querySelector('.trainExTitle')?.textContent?.trim()||'',
    currentSlot:d?.currentSlot||null,activeRowId:row&&rows.length?rows[activeRowIndex(d,row)]?.id||null:null,
    deadline:d?.deadline||0,restKind:d?.restKind||null,
    doneChips:document.querySelectorAll('.setChip.isDone').length,
    pendingChips:document.querySelectorAll('.setChip.isPending').length,
    entriesBySlot:d?Object.fromEntries(Object.entries(d.entries).map(([k,v])=>[k,(v||[]).length])):null,
    rowIds:rows.map(r=>r.id),formalRows:rows.filter(r=>!r.warmup).length,rowTarget:row?row[2]:0,
    removedSetRowIds:d?.removedSetRowIds||[],
    removedEntryIds:d?d.removedEntryIds||[]:[],
    key:getSelfHostKey(),pendingPush:!!(db.selfHostSync&&db.selfHostSync.pendingPush),
    syncInFlight:typeof syncInFlight==='boolean'?syncInFlight:false,
    online:navigator.onLine,planTarget:S().plans?.[0]?.[0]?.[2]||0,
    sessionSetCount:Object.values(S().days||{}).reduce((n,day)=>n+(day.sessions||[]).reduce((m,s)=>m+((s.sets||[]).length),0),0),
    draftPresent:!!d
  };
})())`;

async function main() {
  const backend = createFakeBackend();
  const { server, port } = await startServer(backend);
  const base = `http://127.0.0.1:${port}`;
  const browser = await launchBrowser();
  const { cdp, evalJS, pageErrors, setOffline } = browser;
  const snap = async () => JSON.parse(await evalJS(SNAPSHOT_SCRIPT));
  const waitExpr = (expr, label, timeoutMs = 12000) => waitFor(async () => {
    try { return !!(await evalJS(`(${expr})`)); } catch { return false; }
  }, label, timeoutMs);
  const bootExpr = `document.readyState==='complete' && typeof newDraft==='function' && typeof handle==='function' && typeof S==='function'`;

  async function resetPage() {
    await setOffline(false);
    try { await evalJS(`(()=>{try{localStorage.clear()}catch{};return true})()`); } catch {}
    backend.reset();
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitExpr(bootExpr, 'page boot');
    await evalJS(`(()=>{render();return true})()`);
  }

  async function seed(withKey = '', flyGroups = 4, benchGroups = 2) {
    const seeded = JSON.parse(await evalJS(`JSON.stringify(${SEED_SCRIPT(withKey, flyGroups, benchGroups)})`));
    assert.equal(seeded.key, withKey);
    await sleep(60);
    return seeded;
  }

  async function enableSync(key = 'qa-key') {
    await evalJS(`(()=>{localStorage.setItem('training.selfhost.key.v1',${JSON.stringify(key)});syncAuthFailed=false;return true})()`);
  }

  async function clickSelector(selector, label = selector) {
    const info = await evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      if(!el)return {ok:false,reason:'missing'};
      el.scrollIntoView({block:'nearest',inline:'nearest'});
      const r=el.getBoundingClientRect(),cs=getComputedStyle(el);
      return {ok:true,left:r.left,top:r.top,width:r.width,height:r.height,vw:innerWidth,vh:innerHeight,
        disabled:!!el.disabled,text:(el.textContent||'').trim(),opacity:cs.opacity,display:cs.display,visibility:cs.visibility};
    })()`);
    assert.ok(info.ok, `missing clickable element for ${label}`);
    assert.ok(!info.disabled, `${label} is disabled`);
    assert.ok(info.width >= 32 && info.height >= 32, `${label} hit target too small: ${info.width}x${info.height}`);
    assert.ok(info.display !== 'none' && info.visibility !== 'hidden' && Number(info.opacity) > 0.2, `${label} not visible`);
    const x = info.left + info.width / 2;
    const y = info.top + info.height / 2;
    assert.ok(x >= 0 && x <= info.vw && y >= 0 && y <= info.vh, `${label} outside viewport: (${x},${y}) in ${info.vw}x${info.vh}, rect=${JSON.stringify(info)}`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await sleep(120);
    return info;
  }

  async function clickLog() {
    await waitFor(async () => {
      try { return await evalJS(`Date.now() >= (Number(lock)||0)`); } catch { return false; }
    }, 'log button unlock', 2500);
    return clickSelector('.trainPrimaryBtn[data-a="log"]', 'log button');
  }

  async function clickUndo() {
    // Ensure the rest-screen CTA undo button is visible at the current viewport.
    const btn = await clickSelector('[data-a="undo"]', 'undo button');
    assert.ok(btn.text.includes('撤销'), 'undo button label must mention 撤销');
  }

  async function clickSkipRest() {
    const selector = await evalJS(`(()=>{
      const choices=[...document.querySelectorAll('[data-a="skip"]')].filter(el=>{
        const r=el.getBoundingClientRect(),cs=getComputedStyle(el);
        return r.width>0&&r.height>0&&cs.display!=='none'&&cs.visibility!=='hidden'&&Number(cs.opacity)>0.2;
      });
      if(!choices.length)return '';
      const el=choices[0];
      if(!el.dataset.qaSkipId)el.dataset.qaSkipId='qa-skip-'+Math.random().toString(36).slice(2);
      return '[data-qa-skip-id="'+el.dataset.qaSkipId+'"]';
    })()`);
    assert.ok(selector, 'skip rest control should be visible');
    await clickSelector(selector, 'skip rest button');
  }

  async function reloadAndSnapshot() {
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitExpr(bootExpr, 'page reload boot');
    await evalJS(`(()=>{render();return true})()`);
    await sleep(120);
    return snap();
  }

    async function clickAny(selector, label = selector) {
    const info = await evalJS(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      if(!el)return {ok:false,reason:'missing'};
      el.scrollIntoView({block:'nearest',inline:'nearest'});
      const r=el.getBoundingClientRect(),cs=getComputedStyle(el);
      return {ok:true,left:r.left,top:r.top,width:r.width,height:r.height,vw:innerWidth,vh:innerHeight,
        disabled:!!el.disabled,display:cs.display,visibility:cs.visibility,opacity:cs.opacity};
    })()`);
    assert.ok(info.ok, `missing clickable element for ${label}`);
    assert.ok(!info.disabled, `${label} is disabled`);
    assert.ok(info.width > 0 && info.height > 0 && info.display !== 'none' && info.visibility !== 'hidden' && Number(info.opacity) > 0.2, `${label} not visible`);
    const x = info.left + info.width / 2;
    const y = info.top + info.height / 2;
    assert.ok(x >= 0 && x <= info.vw && y >= 0 && y <= info.vh, `${label} outside viewport: (${x},${y})`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await sleep(120);
    return info;
  }

  async function openSetSheet() {
    await waitExpr(`typeof openSetListSheet==='function' && !!S().draft`, 'draft ready for set sheet');
    if (await evalJS(`!document.querySelector('#openSetListBtn') && !!document.querySelector('#clock[data-a="openRestTimerSheet"]')`)) {
      await clickAny('#clock[data-a="openRestTimerSheet"]', 'open rest timer sheet to collapse');
      await waitExpr(`$('#dlg').open && !!document.querySelector('#dlg [data-a="collapseRest"]')`, 'collapse rest option');
      await clickAny('#dlg [data-a="collapseRest"]', 'collapse rest');
      await waitExpr(`!!document.querySelector('#openSetListBtn')`, 'set rail visible after collapse');
    }
    await clickAny('#openSetListBtn', 'open set list');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#trainSetList')`, 'set list sheet open');
    await sleep(60);
  }

  async function closeSheet() {
    if (await evalJS(`!!$('#dlg').open`)) {
      await clickSelector('#dlg [data-a="close"]', 'close sheet');
      await waitExpr(`!$('#dlg').open`, 'sheet closed');
      await sleep(40);
    }
  }

  async function swipeDeleteSet(slot, rowId) {
    const selector = `.swipeRow[data-swipe-action="trainSet"][data-swipe-key="${rowId}"]`;
    await waitExpr(`!!document.querySelector(${JSON.stringify(selector)})`, 'target set row visible in sheet');
    await evalJS(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.scrollIntoView({block:'center'});return true})()`);
    await sleep(90);
    const rect = JSON.parse(await evalJS(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});const r=el.getBoundingClientRect();return JSON.stringify({left:r.left,top:r.top,width:r.width,height:r.height,vw:innerWidth,vh:innerHeight});})()`));
    const y = Math.max(8, Math.min(rect.vh - 8, rect.top + rect.height / 2));
    const startX = Math.min(rect.vw - 12, rect.left + rect.width - 18);
    const endX = Math.max(12, rect.left + 26);
    assert.ok(startX - endX > 80, `swipe distance too small: ${JSON.stringify(rect)}`);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: startX, y, id: 1, radiusX: 3, radiusY: 3, force: 1 }] });
    for (let i = 1; i <= 9; i++) {
      const x = startX + (endX - startX) * (i / 9);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1, radiusX: 3, radiusY: 3, force: 1 }] });
      await sleep(14);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitExpr(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});return !!el && el.classList.contains('isSwipeOpen')})()`, 'set row swipe revealed');
    await sleep(230);
    await clickSelector(`.swipeRow.isSwipeOpen .swipeDelBtn`, 'set row remove button');
    await waitExpr(`!!document.querySelector('.swipeRow.isSwipeConfirm .swipeDelBtn')`, 'set removal confirmation armed');
    const armedLabel = await evalJS(`document.querySelector('.swipeRow.isSwipeConfirm .swipeDelBtn').textContent.trim()`);
    assert.ok(armedLabel.includes('确认移除'), `second-step label should require confirmation, got: ${armedLabel}`);
    await sleep(40);
    await clickSelector('.swipeRow.isSwipeConfirm .swipeDelBtn', 'confirm remove set row');
    await waitExpr(`!((S().draft?.setRows?.[${JSON.stringify(slot)}])||[]).some(r=>r.id===${JSON.stringify(rowId)})`, 'set row removed from draft');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#trainSetList')`, 'set sheet refreshed after removal');
    await sleep(100);
  }

  async function waitSyncSettled(label = 'sync settle', timeoutMs = 12000) {
    await waitExpr(`!syncInFlight && !(db.selfHostSync && db.selfHostSync.pendingPush)`, label, timeoutMs);
  }

  async function triggerPullResume() {
    await evalJS(`(()=>{document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('pageshow'));window.dispatchEvent(new Event('focus'));render();return true})()`);
    await sleep(320);
  }

  async function finishDialogAndConfirm(label, expectedSets) {
    await waitExpr(`$('#dlg').open && !!S().draft && S().draft.allDonePrompted===true && allFormalSetsDone(S().draft)`, label);
    let s = await snap();
    assert.equal(s.dialogOpen, true, `${label}: dialog open`);
    assert.equal(s.finishDialog, true, `${label}: finish confirmation text visible`);
    assert.ok(s.dlgText.includes('结束本次训练'), `${label}: finish confirm copy`);
    assert.equal(s.allDone, true, `${label}: all formal sets done`);
    await clickSelector('#dlg [data-a="done"]', `${label}: confirm finish`);
    await waitExpr(`page==='summary' && !S().draft`, `${label}: summary saves session`);
    await sleep(120);
    const stats = JSON.parse(await evalJS(`JSON.stringify({
      page,draft:!!S().draft,sessions:sessions(today()).length,sets:sessions(today())[0]?.sets?.length||0,
      flySets:(sessions(today())[0]?.sets||[]).filter(x=>x.exerciseId==='cable_chest_fly').length,
      planTarget:S().plans[0][0][2],sessionSetCount:Object.values(S().days||{}).reduce((n,day)=>n+(day.sessions||[]).reduce((m,x)=>m+(x.sets||[]).length,0),0)
    })`));
    assert.equal(stats.draft, false);
    assert.equal(stats.page, 'summary');
    assert.equal(stats.sessions, 1);
    assert.equal(stats.sets, expectedSets);
    assert.equal(stats.sessionSetCount, expectedSets);
    return stats;
  }

  async function pendingDeleteScenario(vp) {
    await resetPage();
    const seeded = await seed('');
    const [slotFly, slotBench] = seeded.slots;
    await clickLog();
    await clickSkipRest();
    await clickLog();
    let s = await snap();
    assert.equal(s.entriesBySlot[slotFly], 2);
    assert.equal(s.restKind, null);
    assert.ok(s.deadline > Date.now(), 'rest after 2nd set should be running before delete');
    const beforeDeadline = s.deadline;
    await openSetSheet();
    assert.ok((await evalJS(`$('#dlg').textContent`)).includes('正式 4 组'), 'sheet shows 4 formal sets before deletion');
    const pendingId = await evalJS(`S().draft.setRows[${JSON.stringify(slotFly)}].at(-1).id`);
    await swipeDeleteSet(slotFly, pendingId);
    s = await snap();
    assert.equal(s.formalRows, 3, 'remaining formal sets drop to 3');
    assert.equal(s.rowTarget, 3, 'draft target groups drop with the deleted set');
    assert.equal(s.entriesBySlot[slotFly], 2);
    assert.ok(s.removedSetRowIds.includes(pendingId), 'deleted pending row tombstone recorded');
    assert.ok(!s.rowIds.includes(pendingId), 'deleted row absent from draft rows');
    assert.equal(s.deadline, beforeDeadline, 'rest deadline continues unchanged while deleting a pending set');
    assert.equal(s.restKind, null);
    assert.ok(s.dlgText.includes('正式 3 组'), 'refreshed sheet title reflects 3 formal sets');
    assert.equal(s.doneChips, 2);
    await closeSheet();
    await sleep(850);
    s = await snap();
    assert.equal(s.formalRows, 3, 'pending set stays deleted after render/tick/save');
    assert.ok(!s.rowIds.includes(pendingId));
    assert.equal(s.rowTarget, 3);

    await clickSkipRest(); // finish rest from set 2 before logging the remaining pending set
    await clickLog(); // 3rd and final remaining fly set
    s = await snap();
    assert.deepEqual([s.entriesBySlot[slotFly], s.formalRows, s.restKind, s.dialogOpen], [3, 3, 'exercise', false]);
    assert.ok(s.deadline > Date.now());
    assert.equal(s.betweenRest, true, 'between-exercise rest UI is visible after final remaining set');
    await sleep(900);
    s = await snap();
    assert.equal(s.formalRows, 3, 'deleted 4th row does not return during between rest');
    assert.equal(s.restKind, 'exercise');
    assert.equal(s.dialogOpen, false);

    await clickSkipRest();
    await waitExpr(`S().draft?.currentSlot===${JSON.stringify(slotBench)}`, 'advance to bench');
    await clickLog();
    await clickSkipRest();
    await clickLog();
    s = await snap();
    assert.equal(s.formalRows, 2, 'current exercise switch does not change fly rows');
    assert.equal(s.entriesBySlot[slotFly], 3);
    const stats = await finishDialogAndConfirm(`${vp.name} pending delete`, 5);
    assert.equal(stats.flySets, 3, 'saved session keeps only 3 fly sets');
    assert.equal(stats.planTarget, 4, 'deletion alone leaves common plan template at 4');
    const reloaded = await reloadAndSnapshot();
    assert.equal(reloaded.draftPresent, false);
    assert.equal(reloaded.sessionSetCount, 5, 'refresh after finish keeps 5 recorded sets');
    console.log(`ok - ${vp.name} delete pending set keeps reduced count, between rest, finish confirm and refresh`);
  }

  async function doneDeleteScenario(vp) {
    await resetPage();
    const seeded = await seed('');
    const [slotFly, slotBench] = seeded.slots;
    await clickLog();
    await clickSkipRest();
    await clickLog();
    await clickSkipRest();
    let s = await snap();
    assert.equal(s.entriesBySlot[slotFly], 2);
    const ids = JSON.parse(await evalJS(`JSON.stringify({
      doneRowId:S().draft.setRows[${JSON.stringify(slotFly)}][2].id,
      doneEntryId:S().draft.entries[${JSON.stringify(slotFly)}][1].id,
      nextActiveId:S().draft.setRows[${JSON.stringify(slotFly)}][3].id
    })`));
    await openSetSheet();
    await swipeDeleteSet(slotFly, ids.doneRowId);
    s = await snap();
    assert.equal(s.formalRows, 3);
    assert.equal(s.rowTarget, 3);
    assert.equal(s.entriesBySlot[slotFly], 1, 'deleted completed set removed from entries');
    assert.equal(s.doneChips, 1);
    assert.equal(s.pendingChips, 3, 'skipped warmup + two remaining pending formal sets stay accessible');
    assert.ok(s.removedEntryIds.includes(ids.doneEntryId), 'deleted completed entry tombstone recorded');
    assert.ok(s.removedSetRowIds.includes(ids.doneRowId), 'deleted completed row tombstone recorded');
    assert.ok(!s.rowIds.includes(ids.doneRowId));
    assert.equal(s.activeRowId, ids.nextActiveId, 'deleting an earlier completed row keeps current row identity');
    assert.ok(s.dlgText.includes('正式 3 组'));
    await closeSheet();
    await sleep(850);
    s = await snap();
    assert.equal(s.formalRows, 3);
    assert.equal(s.entriesBySlot[slotFly], 1);

    await clickLog(); // remaining pending row 3
    s = await snap();
    assert.deepEqual([s.entriesBySlot[slotFly], s.restKind, s.dialogOpen], [2, null, false]);
    assert.equal(s.formalRows, 3);
    await clickSkipRest();
    await clickLog(); // remaining pending row 4 -> last of exercise
    s = await snap();
    assert.deepEqual([s.entriesBySlot[slotFly], s.restKind, s.dialogOpen], [3, 'exercise', false]);
    assert.ok(s.deadline > Date.now());
    await sleep(800);
    s = await snap();
    assert.equal(s.formalRows, 3, 'deleted completed row does not return during between rest');
    await clickSkipRest();
    await waitExpr(`S().draft?.currentSlot===${JSON.stringify(slotBench)}`, 'advance to bench after done-row delete');
    await clickLog();
    await clickSkipRest();
    await clickLog();
    const stats = await finishDialogAndConfirm(`${vp.name} done delete`, 5);
    assert.equal(stats.flySets, 3, 'saved session has remaining 3 fly sets after completed-row delete');
    assert.equal(stats.planTarget, 4);
    const reloaded = await reloadAndSnapshot();
    assert.equal(reloaded.draftPresent, false);
    assert.equal(reloaded.sessionSetCount, 5);
    console.log(`ok - ${vp.name} delete completed set, renumber rows, complete action and finish cleanly`);
  }

  async function manualAddScenario(vp) {
    await resetPage();
    const seeded = await seed('', 3, 2);
    const [slotFly, slotBench] = seeded.slots;
    await clickLog();
    await clickSkipRest();
    await clickLog();
    await clickSkipRest();
    let s = await snap();
    assert.equal(s.formalRows, 3);
    assert.equal(s.entriesBySlot[slotFly], 2);

    // Phase 2: "+ 增加一组" lives in Set List Sheet (also handle('addSetRow') still works).
    await openSetSheet();
    await clickSelector('#dlg [data-a="addSetRowInSheet"]', 'sheet add set 1');
    await waitExpr(`S().draft.setRows[${JSON.stringify(slotFly)}].length===5`, 'added set row');
    await closeSheet();
    s = await snap();
    assert.equal(s.formalRows, 4, 'add creates 4th formal group');
    assert.equal(s.rowTarget, 4);
    const railAddedId = await evalJS(`S().draft.setRows[${JSON.stringify(slotFly)}].at(-1).id`);

    // Remove the newly added group via sheet swipe, then add one via sheet "+ 增加一组".
    await openSetSheet();
    await swipeDeleteSet(slotFly, railAddedId);
    s = await snap();
    assert.equal(s.formalRows, 3);
    assert.equal(s.rowTarget, 3);
    assert.ok(s.removedSetRowIds.includes(railAddedId));
    const pendingBeforeAdd = s.activeRowId;
    await clickSelector('#dlg [data-a="addSetRowInSheet"]', 'sheet add set');
    await waitExpr(`S().draft.setRows[${JSON.stringify(slotFly)}].length===5`, 'sheet added set row');
    await sleep(120);
    s = await snap();
    assert.equal(s.formalRows, 4, 'sheet add creates 4th formal group again');
    assert.equal(s.rowTarget, 4);
    assert.ok(s.dlgText.includes('正式 4 组'));
    const sheetAddedId = await evalJS(`S().draft.setRows[${JSON.stringify(slotFly)}].at(-1).id`);
    assert.notEqual(sheetAddedId, railAddedId);
    assert.equal(s.activeRowId, pendingBeforeAdd, 'the current pending group stays selected');
    await closeSheet();

    // Refresh preserves the manually added row and the earlier deleted-row tombstone.
    const reloaded = await reloadAndSnapshot();
    assert.equal(reloaded.formalRows, 4);
    assert.equal(reloaded.rowTarget, 4);
    assert.ok(reloaded.rowIds.includes(sheetAddedId));
    assert.ok(!reloaded.rowIds.includes(railAddedId));
    assert.ok(reloaded.removedSetRowIds.includes(railAddedId));
    assert.equal(reloaded.entriesBySlot[slotFly], 2);

    await clickLog(); // log the third group while the added fourth remains pending
    s = await snap();
    assert.deepEqual([s.entriesBySlot[slotFly], s.restKind, s.dialogOpen, s.finishDialog], [3, null, false, false]);
    assert.equal(s.formalRows, 4);
    await clickSkipRest();
    await clickLog(); // remaining 4th formal group -> action complete
    s = await snap();
    assert.deepEqual([s.entriesBySlot[slotFly], s.restKind, s.dialogOpen], [4, 'exercise', false]);
    assert.ok(s.deadline > Date.now());
    await clickSkipRest();
    await waitExpr(`S().draft?.currentSlot===${JSON.stringify(slotBench)}`, 'advance to bench after manual add');
    await clickLog();
    await clickSkipRest();
    await clickLog();
    const stats = await finishDialogAndConfirm(`${vp.name} manual add`, 6);
    assert.equal(stats.flySets, 4, 'saved session includes 4 fly sets after manual add');
    assert.equal(stats.planTarget, 3, 'manual in-session add does not rewrite common plan target');
    const after = await reloadAndSnapshot();
    assert.equal(after.draftPresent, false);
    assert.equal(after.sessionSetCount, 6);
    console.log(`ok - ${vp.name} manual add via rail/sheet + refresh + completion stays stable`);
  }

  async function syncMergeScenario(vp) {
    await resetPage();
    const seeded = await seed('');
    const [slotFly, slotBench] = seeded.slots;
    await clickLog();
    const stalePayload = JSON.parse(await evalJS(`JSON.stringify(buildSyncStatePayload())`));
    assert.equal(stalePayload.blank.draft.setRows[slotFly].length, 5, 'stale remote has warmup + 4 formal rows');
    assert.equal(stalePayload.blank.draft.entries[slotFly].length, 1);
    backend.setRemote(stalePayload, 7);
    const pendingId = await evalJS(`S().draft.setRows[${JSON.stringify(slotFly)}].at(-1).id`);

    await openSetSheet();
    await swipeDeleteSet(slotFly, pendingId);
    await closeSheet();
    await enableSync('qa-key');
    const syncResult = JSON.parse(await evalJS(`(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
    assert.equal(syncResult.ok, true, 'manual merge sync succeeds');
    await waitFor(() => {
      const remote = backend.snapshot();
      const draft = remote.state?.blank?.draft;
      if (!remote.exists || !draft) return false;
      return draft.setRows?.[slotFly]?.length === 4
        && !(draft.setRows?.[slotFly] || []).some(r => r.id === pendingId)
        && (draft.removedSetRowIds || []).includes(pendingId);
    }, 'server accepts stale-merge deletion tombstone');
    await waitSyncSettled();
    await sleep(850);
    await triggerPullResume();
    let s = await snap();
    assert.deepEqual([s.formalRows, s.rowTarget, s.entriesBySlot[slotFly], s.removedSetRowIds.includes(pendingId)], [3, 3, 1, true]);
    assert.ok(!s.rowIds.includes(pendingId), 'stale remote merge/pull does not revive pending row');
    const reloaded = await reloadAndSnapshot();
    assert.deepEqual([reloaded.formalRows, reloaded.rowTarget, reloaded.entriesBySlot[slotFly], reloaded.removedSetRowIds.includes(pendingId)], [3, 3, 1, true]);
    assert.ok(!reloaded.rowIds.includes(pendingId));

    // Remaining sets still complete the exercise and the full session normally after merged reload.
    if ((await snap()).deadline) await clickSkipRest();
    await clickLog();
    s = await snap();
    assert.deepEqual([s.entriesBySlot[slotFly], s.restKind, s.dialogOpen], [2, null, false]);
    await clickSkipRest();
    await clickLog();
    s = await snap();
    assert.deepEqual([s.entriesBySlot[slotFly], s.restKind, s.dialogOpen], [3, 'exercise', false]);
    await clickSkipRest();
    await waitExpr(`S().draft?.currentSlot===${JSON.stringify(slotBench)}`, 'advance after merged reload');
    await clickLog();
    await clickSkipRest();
    await clickLog();
    const stats = await finishDialogAndConfirm(`${vp.name} stale merge`, 5);
    assert.equal(stats.flySets, 3);
    console.log(`ok - ${vp.name} stale remote merge + refresh keeps deleted pending set removed and completes normally`);
  }

  async function inFlightScenario(vp) {
    await resetPage();
    const seeded = await seed('');
    const [slotFly] = seeded.slots;
    await enableSync('qa-key');
    const baseline = JSON.parse(await evalJS(`(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
    assert.equal(baseline.ok, true, 'baseline sync succeeds');
    await waitSyncSettled('baseline settle');
    const pendingId = await evalJS(`S().draft.setRows[${JSON.stringify(slotFly)}].at(-1).id`);

    backend.holdNextPostResponse();
    await clickLog();
    await backend.waitForPostInFlight();
    const serverDuringFlight = backend.snapshot();
    assert.equal(serverDuringFlight.state.blank.draft.entries[slotFly].length, 1);
    assert.ok(serverDuringFlight.state.blank.draft.setRows[slotFly].some(r => r.id === pendingId), 'server update in flight still contains pending row');
    assert.equal(await evalJS(`syncInFlight`), true, 'POST is in flight when deleting set');

    await openSetSheet();
    await swipeDeleteSet(slotFly, pendingId);
    let s = await snap();
    assert.deepEqual([s.formalRows, s.rowTarget, s.entriesBySlot[slotFly], s.removedSetRowIds.includes(pendingId), s.pendingPush], [3, 3, 1, true, true]);
    assert.ok(!s.rowIds.includes(pendingId));
    await closeSheet();
    backend.releaseHeldPost();
    await waitFor(() => {
      const remote = backend.snapshot();
      const draft = remote.state?.blank?.draft;
      if (!remote.exists || !draft) return false;
      const rows = draft.setRows?.[slotFly] || [];
      return rows.length === 4 && !rows.some(r => r.id === pendingId)
        && (draft.removedSetRowIds || []).includes(pendingId)
        && (draft.entries?.[slotFly] || []).length === 1;
    }, 'queued sync removes deleted pending row from server after held POST returns');
    await waitSyncSettled('in-flight queued sync settle');
    await sleep(900);
    await triggerPullResume();
    s = await snap();
    assert.deepEqual([s.formalRows, s.rowTarget, s.entriesBySlot[slotFly], s.removedSetRowIds.includes(pendingId)], [3, 3, 1, true]);
    assert.ok(!s.rowIds.includes(pendingId), 'in-flight response does not revive deleted pending row');
    const reloaded = await reloadAndSnapshot();
    assert.equal(reloaded.formalRows, 3);
    assert.equal(reloaded.rowTarget, 3);
    assert.ok(!reloaded.rowIds.includes(pendingId));
    assert.ok(reloaded.removedSetRowIds.includes(pendingId));
    console.log(`ok - ${vp.name} in-flight upload response keeps deleted pending row removed on client/server/reload`);
  }

  async function offlineReconnectScenario(vp) {
    await resetPage();
    const seeded = await seed('');
    const [slotFly, slotBench] = seeded.slots;
    await enableSync('qa-key');
    const baseline = JSON.parse(await evalJS(`(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
    assert.equal(baseline.ok, true, 'baseline sync succeeds');
    await waitSyncSettled('baseline settle');
    await clickLog();
    await waitFor(() => {
      const draft = backend.snapshot().state?.blank?.draft;
      return draft && (draft.entries?.[slotFly] || []).length === 1
        && (draft.setRows?.[slotFly] || []).length === 5;
    }, 'completed set uploaded before offline');
    await waitSyncSettled('upload settle');
    const ids = JSON.parse(await evalJS(`JSON.stringify({
      doneRowId:S().draft.setRows[${JSON.stringify(slotFly)}][1].id,
      doneEntryId:S().draft.entries[${JSON.stringify(slotFly)}][0].id,
      pendingId:S().draft.setRows[${JSON.stringify(slotFly)}].at(-1).id
    })`));

    await setOffline(true);
    await sleep(300);
    await evalJS(`window.dispatchEvent(new Event('offline'));true`);
    await openSetSheet();
    await swipeDeleteSet(slotFly, ids.doneRowId);
    await swipeDeleteSet(slotFly, ids.pendingId);
    await closeSheet();
    let s = await snap();
    assert.deepEqual([s.formalRows, s.rowTarget, s.entriesBySlot[slotFly], s.removedSetRowIds.includes(ids.doneRowId), s.removedSetRowIds.includes(ids.pendingId), s.removedEntryIds.includes(ids.doneEntryId), s.pendingPush],
      [2, 2, 0, true, true, true, true]);
    assert.ok(!s.rowIds.includes(ids.doneRowId) && !s.rowIds.includes(ids.pendingId));
    assert.ok(s.online === false);
    assert.ok(JSON.stringify(backend.snapshot().state).includes(ids.doneEntryId), 'server still holds stale completed entry while offline');
    assert.ok(backend.snapshot().state.blank.draft.setRows[slotFly].some(r => r.id === ids.pendingId), 'server still holds stale pending row while offline');
    await sleep(750);
    s = await snap();
    assert.deepEqual([s.formalRows, s.entriesBySlot[slotFly]], [2, 0], 'offline deletion stays stable before reconnect');

    await setOffline(false);
    await sleep(300);
    await evalJS(`window.dispatchEvent(new Event('online'));true`);
    await waitFor(() => {
      const remote = backend.snapshot();
      const draft = remote.state?.blank?.draft;
      if (!remote.exists || !draft) return false;
      const rows = draft.setRows?.[slotFly] || [];
      return rows.length === 3 && !rows.some(r => r.id === ids.doneRowId || r.id === ids.pendingId)
        && (draft.entries?.[slotFly] || []).length === 0
        && (draft.removedSetRowIds || []).includes(ids.doneRowId)
        && (draft.removedSetRowIds || []).includes(ids.pendingId)
        && (draft.removedEntryIds || []).includes(ids.doneEntryId);
    }, 'reconnect sync removes stale deleted rows/entry from server', 15000);
    await waitSyncSettled('reconnect sync settle', 12000);
    await sleep(750);
    await triggerPullResume();
    s = await snap();
    assert.deepEqual([s.formalRows, s.rowTarget, s.entriesBySlot[slotFly]], [2, 2, 0]);
    assert.ok(!s.rowIds.includes(ids.doneRowId) && !s.rowIds.includes(ids.pendingId));
    const reloaded = await reloadAndSnapshot();
    assert.deepEqual([reloaded.formalRows, reloaded.rowTarget, reloaded.entriesBySlot[slotFly]], [2, 2, 0]);
    assert.ok(!reloaded.rowIds.includes(ids.doneRowId) && !reloaded.rowIds.includes(ids.pendingId));

    // Remaining two fly sets still complete the action with between rest, then finish confirm.
    await clickLog();
    s = await snap();
    assert.deepEqual([s.entriesBySlot[slotFly], s.restKind, s.dialogOpen], [1, null, false]);
    await clickSkipRest();
    await clickLog();
    s = await snap();
    assert.deepEqual([s.entriesBySlot[slotFly], s.restKind, s.dialogOpen, s.formalRows], [2, 'exercise', false, 2]);
    await clickSkipRest();
    await waitExpr(`S().draft?.currentSlot===${JSON.stringify(slotBench)}`, 'advance after offline reconnect');
    await clickLog();
    await clickSkipRest();
    await clickLog();
    const stats = await finishDialogAndConfirm(`${vp.name} offline reconnect`, 4);
    assert.equal(stats.flySets, 2, 'saved session only contains 2 remaining fly sets');
    const after = await reloadAndSnapshot();
    assert.equal(after.draftPresent, false);
    assert.equal(after.sessionSetCount, 4);
    console.log(`ok - ${vp.name} offline delete pending+done, reconnect sync, refresh and completion stay clean`);
  }

  try {
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l'
    });
    await cdp.send('Page.navigate', { url: `${base}/preview/index.html` });
    await waitExpr(bootExpr, 'initial page boot', 20000);

    const VIEWPORTS = [
      { name: '360x475', width: 360, height: 475 },
      { name: '360x764', width: 360, height: 764 },
      { name: '390x844', width: 390, height: 844 }
    ];
    for (const vp of VIEWPORTS) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width, height: vp.height, deviceScaleFactor: 2, mobile: true,
        screenWidth: vp.width, screenHeight: vp.height
      });
      await pendingDeleteScenario(vp);
      await doneDeleteScenario(vp);
      await manualAddScenario(vp);
      await syncMergeScenario(vp);
      await inFlightScenario(vp);
      await offlineReconnectScenario(vp);
    }
    assert.deepEqual(pageErrors, [], 'browser reported page runtime errors: ' + pageErrors.join(' | '));
    console.log('\nAll real-browser delete-set no-readd checks passed for 360x475, 360x764, 390x844.');
  } finally {
    await browser.setOffline(false).catch(() => {});
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

await main();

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
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-undo-'));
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

const SEED_SCRIPT = (withKey = '') => `(() => {
  db.mode='blank';db.guided=true;db.realStarted=true;
  db.blank=normalizeSpace(null,false);
  db.demo=null;
  let b=db.blank;
  b.plans[0]=[
    ['坐姿腿屈伸','腿',3,10,'selector_leg_extension','slot-leg'],
    ['杠铃卧推','胸',2,8,'barbell_bench_press','slot-bench']
  ];
  db.blank=normalizeSpace(b,false);
  ${withKey ? `localStorage.setItem('training.selfhost.key.v1',${JSON.stringify(withKey)});` : `localStorage.removeItem('training.selfhost.key.v1');`}
  saveLocalOnly();
  newDraft(0,today(),false);
  handle('skipWarmup');
  render();
  return {slots:S().draft.ex.map(r=>r[5]),key:getSelfHostKey()};
})()`;

const SNAPSHOT_SCRIPT = `JSON.stringify((() => {
  const d=S().draft,row=d.ex[currentIndex(d)],rows=d?ensureSetRows(d,row):[];
  return {
    page,entries:d?recorded(d).length:0,allDone:d?allFormalSetsDone(d):false,flag:d?!!d.allDonePrompted:false,
    dialogOpen:!!$('#dlg')?.open,undoVisible:!!document.querySelector('[data-a="undo"]'),
    undoText:document.querySelector('[data-a="undo"]')?.textContent?.trim()||'',
    restVisible:!!document.querySelector('.restHero'),floatRest:!!document.querySelector('.floatRestBar'),
    currentTitle:document.querySelector('.trainExTitle')?.textContent?.trim()||'',
    currentSlot:d?.currentSlot||null,
    deadline:d?.deadline||0,restKind:d?.restKind||null,
    doneChips:document.querySelectorAll('.setChip.isDone').length,
    pendingChips:document.querySelectorAll('.setChip.isPending').length,
    entriesBySlot:d?Object.fromEntries(Object.entries(d.entries).map(([k,v])=>[k,(v||[]).length])):null,
    rowsBySlot:d?Object.fromEntries(Object.entries(d.setRows||{}).map(([k,v])=>[k,(v||[]).map(r=>({done:!!r.done,loggedSetId:r.loggedSetId||null,skipped:!!r.skipped}))])):null,
    removedEntryIds:d?d.removedEntryIds||[]:[],
    key:getSelfHostKey(),pendingPush:!!(db.selfHostSync&&db.selfHostSync.pendingPush),
    syncInFlight:typeof syncInFlight==='boolean'?syncInFlight:false,
    online:navigator.onLine,
    heroEditable:!!(document.querySelector('#heroWeightTrigger,#heroWeightReadout')&&document.querySelector('#heroRepsTrigger')),
    primaryBtnText:document.querySelector('.trainPrimaryBtn')?.textContent?.trim()||''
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

  async function seed(withKey = '') {
    const seeded = JSON.parse(await evalJS(`JSON.stringify(${SEED_SCRIPT(withKey)})`));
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

  async function localUiScenario(vp) {
    await resetPage();
    const seeded = await seed('');
    const slotBench = seeded.slots[1];
    const initial = await snap();
    assert.equal(initial.currentTitle, '坐姿腿屈伸');
    assert.equal(initial.undoVisible, false);

    // 1) Normal set: log during rest, undo from real CTA while resting.
    await clickLog();
    const resting = await snap();
    assert.equal(resting.restVisible, true, 'rest screen should be visible after logging');
    assert.ok(resting.deadline > Date.now());
    assert.equal(resting.undoVisible, true);
    assert.ok(resting.undoText.includes('撤销本组'));
    assert.equal(resting.doneChips, 1);
    await clickUndo();
    let s = await snap();
    assert.equal(s.entries, 0, 'normal set undo removes entry');
    assert.equal(s.doneChips, 0, 'normal set undo clears completed chip');
    assert.equal(s.restVisible, false, 'normal set undo clears rest timer');
    assert.equal(s.deadline, 0);
    assert.equal(s.undoVisible, false);
    assert.equal(s.heroEditable, true, 'undone set returns to editable weight/reps controls');
    assert.equal(s.primaryBtnText.includes('完成第 1 组'), true);
    await sleep(850);
    s = await snap();
    assert.equal(s.entries, 0, 'normal set must not auto-save after settling');
    assert.equal(s.doneChips, 0);

    // 2) Exercise-last set (坐姿腿屈伸 第 3 组): triggers between-exercise rest, undo stays on exercise.
    await clickLog(); // set 1
    await clickSkipRest();
    await clickLog(); // set 2
    await clickSkipRest();
    await clickLog(); // set 3, last of exercise
    s = await snap();
    assert.equal(s.entries, 3);
    assert.equal(s.restKind, 'exercise', 'exercise-last set starts between-exercise rest');
    assert.equal(s.undoVisible, true);
    await clickUndo();
    s = await snap();
    assert.equal(s.entries, 2, 'exercise-last undo removes only the 3rd set');
    assert.equal(s.restKind, null);
    assert.equal(s.restVisible, false);
    assert.equal(s.floatRest, false);
    assert.equal(s.currentTitle, '坐姿腿屈伸');
    assert.equal(s.primaryBtnText.includes('完成第 3 组'), true);
    assert.equal(s.doneChips, 2);
    await sleep(900);
    s = await snap();
    assert.equal(s.entries, 2, 'exercise-last undo must not auto-complete again');
    assert.equal(s.currentTitle, '坐姿腿屈伸');
    assert.equal(s.doneChips, 2);

    // 3) Session-last set: finish prompt -> continue -> undo -> prompt restores cleanly -> reload stable.
    await clickLog(); // set 3 again
    await clickSkipRest(); // between-exercise rest -> next exercise
    await waitFor(async () => (await snap()).currentSlot === slotBench, 'advance to bench press');
    await clickLog(); // bench set 1
    await clickSkipRest();
    await clickLog(); // bench set 2, session last formal set
    await waitExpr(`$('#dlg').open && S().draft && S().draft.allDonePrompted===true`, 'finish confirmation');
    s = await snap();
    assert.equal(s.dialogOpen, true);
    assert.equal(s.allDone, true);
    assert.equal(s.flag, true);
    assert.equal(s.entries, 5);
    await clickSelector('#dlg [data-a="close"]', 'continue training');
    assert.equal((await snap()).dialogOpen, false);
    await clickUndo();
    s = await snap();
    assert.equal(s.entries, 4, 'session-last undo removes only the final set');
    assert.equal(s.dialogOpen, false);
    assert.equal(s.allDone, false);
    assert.equal(s.flag, false);
    assert.equal(s.deadline, 0);
    assert.equal(s.restVisible, false);
    assert.equal(s.currentSlot, slotBench);
    assert.equal(s.undoVisible, false);
    assert.ok(s.removedEntryIds.length >= 1);
    assert.equal(s.pendingChips, 1, 'undone final set is current editable pending set');
    await sleep(950);
    s = await snap();
    assert.equal(s.entries, 4, 'session-last undo must not auto-save or re-open confirmation after waiting');
    assert.equal(s.dialogOpen, false);
    assert.equal(s.allDone, false);
    await evalJS(`(()=>{document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('pageshow'));render();tick();return true})()`);
    await sleep(200);
    s = await snap();
    assert.equal(s.entries, 4);
    assert.equal(s.dialogOpen, false);

    const reloaded = await reloadAndSnapshot();
    assert.equal(reloaded.entries, 4, 'reload keeps undone set count');
    assert.equal(reloaded.dialogOpen, false, 'reload must not reopen finish confirmation');
    assert.equal(reloaded.allDone, false);
    assert.equal(reloaded.deadline, 0);
    assert.equal(reloaded.doneChips, 1, 'remaining completed set in current exercise stays done');
    assert.equal(reloaded.pendingChips, 1);
    assert.equal(reloaded.primaryBtnText.includes('完成第 2 组'), true);
    console.log(`ok - ${vp.name} local UI normal/exercise-last/session-last undo + refresh stable`);
  }

  async function syncMergeScenario(vp) {
    await resetPage();
    const seeded = await seed('');
    const slotLeg = seeded.slots[0];
    await clickLog();
    const stalePayload = JSON.parse(await evalJS(`JSON.stringify(buildSyncStatePayload())`));
    assert.equal(stalePayload.blank.draft.entries[slotLeg].length, 1);
    backend.setRemote(stalePayload, 5);
    const staleEntryId = stalePayload.blank.draft.entries[slotLeg][0].id;
    // Undo while remote still holds the completed set (simulating cloud merge race / stale pull).
    await clickUndo();
    assert.equal((await snap()).entries, 0);
    await enableSync('qa-key');
    const syncResult = JSON.parse(await evalJS(`(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
    assert.equal(syncResult.ok, true, 'manual merge sync should succeed');
    await waitFor(() => {
      const remote = backend.snapshot();
      const draft = remote.state?.blank?.draft;
      return remote.exists && draft && (draft.entries?.[slotLeg] || []).length === 0 && draft.setRows?.[slotLeg]?.[1]?.done === false;
    }, 'server state accepts undo tombstone');
    await sleep(850);
    await evalJS(`(()=>{render();tick();settle(S().draft);return true})()`);
    let s = await snap();
    assert.equal(s.entries, 0, 'sync merge must not resurrect undone set');
    assert.equal(s.doneChips, 0);
    assert.equal(s.undoVisible, false);
    assert.ok(s.removedEntryIds.includes(staleEntryId));
    await evalJS(`(()=>{document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('pageshow'));window.dispatchEvent(new Event('focus'));return true})()`);
    await sleep(350);
    s = await snap();
    assert.equal(s.entries, 0, 'visibility/pageshow pull must keep undone set removed');
    const reloaded = await reloadAndSnapshot();
    assert.equal(reloaded.entries, 0, 'reload after merge keeps set undone');
    assert.equal(reloaded.doneChips, 0);
    assert.equal(reloaded.restVisible, false);
    assert.equal(reloaded.heroEditable, true);
    console.log(`ok - ${vp.name} stale remote merge keeps undone set removed across pull/refresh`);
  }

  async function inFlightRaceScenario(vp) {
    await resetPage();
    const seeded = await seed('');
    const slotLeg = seeded.slots[0];
    await enableSync('qa-key');
    const baseline = JSON.parse(await evalJS(`(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
    assert.equal(baseline.ok, true, 'baseline sync before in-flight race');
    await seedAfterKeyNoop(seeded);
    backend.holdNextPostResponse();
    await clickLog();
    await backend.waitForPostInFlight();
    const serverDuringFlight = backend.snapshot();
    const entryId = serverDuringFlight.state.blank.draft.entries[slotLeg][0].id;
    assert.equal(serverDuringFlight.state.blank.draft.setRows[slotLeg][1].done, true);
    assert.equal(await evalJS(`syncInFlight`), true, 'upload should be in flight when undo is tapped');
    await clickUndo();
    let s = await snap();
    assert.equal(s.entries, 0, 'undo applies immediately while upload is in flight');
    assert.equal(s.doneChips, 0);
    assert.ok(s.removedEntryIds.includes(entryId));
    backend.releaseHeldPost();
    await waitFor(() => {
      const remote = backend.snapshot();
      const draft = remote.state?.blank?.draft;
      return draft && (draft.entries?.[slotLeg] || []).length === 0 && draft.setRows?.[slotLeg]?.[1]?.done === false;
    }, 'queued sync pass removes in-flight set from server', 12000);
    await waitExpr(`!syncInFlight && !(db.selfHostSync && db.selfHostSync.pendingPush)`, 'queued sync settles');
    await sleep(900);
    await evalJS(`(()=>{render();tick();settle(S().draft);return true})()`);
    s = await snap();
    assert.equal(s.entries, 0, 'in-flight response must not re-complete undone set');
    assert.equal(s.doneChips, 0);
    assert.equal(s.undoVisible, false);
    assert.equal(s.heroEditable, true);
    const reloaded = await reloadAndSnapshot();
    assert.equal(reloaded.entries, 0, 'reload after in-flight race stays undone');
    assert.equal(reloaded.doneChips, 0);
    console.log(`ok - ${vp.name} in-flight upload race keeps undo stable and server cleaned`);
  }

  async function seedAfterKeyNoop(seeded) {
    assert.ok(seeded.slots.length === 2);
  }

  async function offlineReconnectScenario(vp) {
    await resetPage();
    const seeded = await seed('');
    const slotLeg = seeded.slots[0];
    await enableSync('qa-key');
    const baseline = JSON.parse(await evalJS(`(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
    assert.equal(baseline.ok, true, 'baseline sync before offline test');
    await clickLog();
    await waitFor(() => {
      const remote = backend.snapshot();
      const draft = remote.state?.blank?.draft;
      return draft && (draft.entries?.[slotLeg] || []).length === 1;
    }, 'logged set uploaded before going offline');
    await waitExpr(`!syncInFlight && !(db.selfHostSync && db.selfHostSync.pendingPush)`, 'initial upload settles');
    const entryId = (await snap()).removedEntryIds.length === 0
      ? JSON.parse(await evalJS(`JSON.stringify(S().draft.entries[${JSON.stringify(slotLeg)}][0].id)`))
      : null;
    assert.ok(entryId);

    await setOffline(true);
    await sleep(300);
    await evalJS(`(()=>{window.dispatchEvent(new Event('offline'));return true})()`);
    await clickUndo();
    let offline = await snap();
    assert.equal(offline.entries, 0, 'offline undo removes entry locally');
    assert.equal(offline.doneChips, 0);
    assert.equal(offline.pendingPush, true, 'offline undo is queued for sync');
    assert.ok(offline.removedEntryIds.includes(entryId));
    assert.ok(JSON.stringify(backend.snapshot().state).includes(entryId), 'remote still contains stale completed set while offline');
    await sleep(750);
    offline = await snap();
    assert.equal(offline.entries, 0, 'offline undo must remain stable while offline');
    assert.equal(offline.doneChips, 0);

    await setOffline(false);
    await sleep(300);
    await evalJS(`(()=>{window.dispatchEvent(new Event('online'));return true})()`);
    await waitFor(() => {
      const remote = backend.snapshot();
      const draft = remote.state?.blank?.draft;
      return draft && (draft.entries?.[slotLeg] || []).length === 0 && draft.setRows?.[slotLeg]?.[1]?.done === false;
    }, 'reconnect sync removes stale completed set', 15000);
    await waitExpr(`!syncInFlight && !(db.selfHostSync && db.selfHostSync.pendingPush)`, 'reconnect sync settles', 12000);
    await sleep(750);
    await evalJS(`(()=>{render();tick();settle(S().draft);document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('pageshow'));return true})()`);
    await sleep(350);
    const online = await snap();
    assert.equal(online.entries, 0, 'reconnect pull must not re-fill undone set as completed');
    assert.equal(online.doneChips, 0);
    assert.equal(online.undoVisible, false);
    assert.equal(online.heroEditable, true);
    const reloaded = await reloadAndSnapshot();
    assert.equal(reloaded.entries, 0, 'reload after reconnect stays undone');
    assert.equal(reloaded.doneChips, 0);
    console.log(`ok - ${vp.name} offline undo + reconnect sync stays undone`);
  }

  async function clearProgressScenario(vp) {
    await resetPage();
    const seeded = await seed('');
    const slotLeg = seeded.slots[0];
    await enableSync('qa-key');
    const baseline = JSON.parse(await evalJS(`(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
    assert.equal(baseline.ok, true, 'baseline sync before clear-progress test');
    await clickLog();
    await waitFor(() => {
      const remote = backend.snapshot();
      const draft = remote.state?.blank?.draft;
      return draft && (draft.entries?.[slotLeg] || []).length === 1 && draft.setRows?.[slotLeg]?.[1]?.done === true;
    }, 'completed set uploaded before clearing progress');
    await waitExpr(`!syncInFlight && !(db.selfHostSync && db.selfHostSync.pendingPush)`, 'pre-clear sync settles');
    const entryId = JSON.parse(await evalJS(`JSON.stringify(S().draft.entries[${JSON.stringify(slotLeg)}][0].id)`));

    // Open 训练进度 / 本次训练清单 from the rest screen, clear progress (two-step confirm).
    await clickSelector('.trainTopActions [data-a="openTrainChecklist"]', '训练进度按钮');
    await waitExpr(`$('#dlg').open && !!document.querySelector('#trainChecklistList [data-a="checklistClearEx"]')`, 'training progress sheet open');
    const beforeClear = await evalJS(`document.querySelector('#trainChecklistList [data-a="checklistClearEx"]').textContent.trim()`);
    assert.ok(beforeClear.includes('清空进度'), 'training progress sheet exposes 清空进度');
    await clickSelector('#trainChecklistList [data-a="checklistClearEx"]', '清空进度');
    await waitExpr(`!!document.querySelector('#trainChecklistList [data-a="checklistClearEx"]') && document.querySelector('#trainChecklistList [data-a="checklistClearEx"]').textContent.includes('确认清空')`, '清空进度 armed');
    await clickSelector('#trainChecklistList [data-a="checklistClearEx"]', '确认清空');
    await waitExpr(`S().draft && S().draft.entries[${JSON.stringify(slotLeg)}].length===0 && (S().draft.removedEntryIds||[]).includes(${JSON.stringify(entryId)})`, 'progress cleared locally');

    // Return from the sheet to the workout view.
    await clickSelector('#dlg [data-a="close"]', '关闭训练进度');
    await waitExpr(`!$('#dlg').open`, 'training progress sheet closed');
    let s = await snap();
    assert.equal(s.page, 'train');
    assert.equal(s.entries, 0, 'cleared exercise progress stays cleared after closing progress sheet');
    assert.equal(s.doneChips, 0);
    assert.equal(s.undoVisible, false);
    assert.equal(s.deadline, 0);
    assert.equal(s.restVisible, false);
    assert.equal(s.heroEditable, true);
    assert.ok(s.removedEntryIds.includes(entryId));
    assert.ok(s.pendingChips >= 1, 'cleared sets return to pending editable chips');

    // Auto sync after clearing must delete the old completed set from the cloud copy too.
    await waitFor(() => {
      const remote = backend.snapshot();
      const draft = remote.state?.blank?.draft;
      return draft && (draft.entries?.[slotLeg] || []).length === 0
        && (draft.setRows?.[slotLeg] || []).every(r => r.done === false)
        && (draft.removedEntryIds || []).includes(entryId);
    }, 'auto sync removes cleared progress on server', 12000);
    await waitExpr(`!syncInFlight && !(db.selfHostSync && db.selfHostSync.pendingPush)`, 'post-clear sync settles');
    await sleep(850);
    await evalJS(`(()=>{render();tick();settle(S().draft);document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('pageshow'));return true})()`);
    await sleep(300);
    s = await snap();
    assert.equal(s.entries, 0, 'cleared progress must not return to completed after sync/pull');
    assert.equal(s.doneChips, 0);
    assert.ok(s.pendingChips >= 1);

    const reloaded = await reloadAndSnapshot();
    await waitExpr(`!syncInFlight && !(db.selfHostSync && db.selfHostSync.pendingPush)`, 'reload sync settles');
    const afterReload = await snap();
    assert.equal(reloaded.entries, 0, 'reload after clearing progress stays cleared');
    assert.equal(reloaded.doneChips, 0);
    assert.equal(afterReload.entries, 0);
    assert.equal(afterReload.doneChips, 0);
    assert.equal(afterReload.undoVisible, false);
    console.log(`ok - ${vp.name} training progress clear + return + sync/reload stays cleared`);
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
      await localUiScenario(vp);
      await clearProgressScenario(vp);
      await syncMergeScenario(vp);
      await inFlightRaceScenario(vp);
      await offlineReconnectScenario(vp);
    }
    assert.deepEqual(pageErrors, [], 'browser reported page runtime errors: ' + pageErrors.join(' | '));
    console.log('\nAll real-browser undo stability checks passed for 360x475, 360x764, 390x844.');
  } finally {
    await browser.setOffline(false).catch(() => {});
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

await main();

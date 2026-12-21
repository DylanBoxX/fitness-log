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
const evidenceDir = process.env.FINISH_ALL_EVIDENCE_DIR || path.join(repoRoot, '.tools', 'qa', 'finish-all-evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

const edgeCandidates = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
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

function readEnvKey(envFile) {
  const text = fs.readFileSync(envFile, 'utf8');
  const line = text.split(/\r?\n/).find(l => /^\s*SYNC_ACCESS_KEY\s*=/.test(l));
  assert.ok(line, 'SYNC_ACCESS_KEY missing from temp server env');
  return line.slice(line.indexOf('=') + 1).trim();
}

async function jsonFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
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

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-finish-all-qa-'));
const dataDir = path.join(tmpRoot, 'private');
const envFile = path.join(dataDir, 'server.env');
const profileDir = path.join(tmpRoot, 'edge-profile');
let server = null;
let browser = null;
let cdp = null;

try {
  await fsp.mkdir(dataDir, { recursive: true });
  const serverPort = await freePort();
  const base = `http://127.0.0.1:${serverPort}`;
  server = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(serverPort),
      DATA_DIR: dataDir,
      ENV_FILE: envFile,
      SNAPSHOT_SOURCE_FILE: path.join(dataDir, 'sync-state.json'),
      DESKTOP_SANDBOX_DIR: path.join(dataDir, 'desktop-sandbox')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', d => { serverLog += d.toString('utf8'); });
  server.stderr.on('data', d => { serverLog += d.toString('utf8'); });
  await waitFor(async () => {
    try { const r = await fetch(`${base}/api/health`); return r.ok; } catch { return false; }
  }, 'temp server health', 15000);
  const prodKey = readEnvKey(envFile);

  const debugPort = await freePort();
  browser = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank'
  ], { stdio: 'ignore' });
  await waitFor(async () => {
    try { const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`); return r.ok; } catch { return false; }
  }, 'browser debug endpoint', 20000);
  const target = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    return (await r.json()).find(p => p.type === 'page');
  }, 'browser page target', 10000);
  cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l'
  });
  const setViewport = async (width, height) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true, screenWidth: width, screenHeight: height });
    await sleep(140);
  };
  await setViewport(320, 568);
  const pageErrors = [];
  cdp.ws.addEventListener('message', event => {
    const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
    if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'page error');
  });
  const evalJS = async expression => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed') + '\n' + expression.slice(0, 260));
    return res.result.value;
  };
  const waitExpr = (expr, label, timeoutMs = 15000) => waitFor(async () => {
    try { return await evalJS(expr); } catch { return false; }
  }, label, timeoutMs);
  const screenshot = async filename => {
    await evalJS('window.scrollTo(0,0);true');
    await sleep(70);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const buf = Buffer.from(shot.data, 'base64');
    fs.writeFileSync(path.join(evidenceDir, filename), buf);
    return buf.length;
  };
  const setOffline = offline => cdp.send('Network.emulateNetworkConditions', {
    offline, latency: 0, downloadThroughput: offline ? 0 : -1, uploadThroughput: offline ? 0 : -1
  });
  const waitBoot = () => waitExpr(`document.readyState==='complete' && typeof S==='function' && typeof newDraft==='function' && typeof handle==='function'`, 'app boot');

  // ---------- Isolated mobile UI: narrow finish confirmation, continue, add set ----------
  await cdp.send('Page.navigate', { url: `${base}/preview/index.html?preview=private` });
  await waitBoot();
  const seedDraft = async (counts = [1, 1], rests = [20, 30]) => {
    const cfg = JSON.stringify({ counts, rests });
    return JSON.parse(await evalJS(`(() => {
      const cfg=${cfg};
      db.mode='blank';
      db.blank=normalizeSpace(null,false);
      db.demo=null;
      db.guided=true;
      db.realStarted=true;
      let rows=S().plans[0].slice(0,cfg.counts.length).map(r=>r.slice());
      cfg.counts.forEach((n,i)=>rows[i][2]=n);
      rows.forEach((row,i)=>{let p=preferences(row[4]);p.seconds=cfg.rests[i];p.warmupSeconds=5;});
      S().plans[0]=rows;
      saveLocalOnly();
      newDraft(0,today(),false);
      handle('skipWarmup');
      let d=S().draft;
      return JSON.stringify({startedAt:d.startedAt,slotA:d.ex[0][5],slotB:d.ex[1][5],titleA:document.querySelector('.trainExTitle')?.textContent||''});
    })()`));
  };
  const finishFirstExerciseAndAdvance = async slotB => {
    // Log A's only formal set -> between-exercise rest, not finish confirmation.
    await evalJS(`lock=0;handle('log');true`);
    await waitExpr(`S().draft.restKind==='exercise' && !$('#dlg').open`, 'between rest after non-last exercise');
    await evalJS(`document.querySelector('.restCtrlBtn.skipBtn').click();true`);
    await waitExpr(`S().draft.currentSlot===${JSON.stringify(slotB)} && S().draft.deadline===0`, 'advance to B');
  };
  const seeded = await seedDraft([1, 1], [20, 30]);
  await finishFirstExerciseAndAdvance(seeded.slotB);
  await sleep(420);
  // Log B's only formal set -> all pending formal sets complete -> existing finish confirm opens.
  await evalJS(`lock=0;handle('log');true`);
  await waitExpr(`$('#dlg').open && S().draft.allDonePrompted===true`, 'auto finish confirmation');
  const confirmState = JSON.parse(await evalJS(`JSON.stringify({
    title:document.querySelector('#dlg h2')?.textContent||'',
    body:document.querySelector('#dlg .stackSm')?.innerText||'',
    sets:recorded(S().draft).length,
    sessions:sessions(today()).length,
    flag:S().draft.allDonePrompted
  })`));
  assert.equal(confirmState.title, '结束本次训练？');
  assert.ok(confirmState.body.includes('2'));
  assert.ok(confirmState.body.includes('确认结束'));
  assert.ok(confirmState.body.includes('继续训练'));
  assert.equal(confirmState.sets, 2);
  assert.equal(confirmState.sessions, 0);
  console.log('ok - all pending formal sets completion opens existing finish confirmation');

  // Narrow mobile widths: confirm and continue buttons must be visible, reachable and not covered.
  for (const [width, height] of [[320, 568], [360, 800], [390, 844]]) {
    await setViewport(width, height);
    await sleep(160);
    const geo = JSON.parse(await evalJS(`(() => {
      const dlg=document.querySelector('#dlg');
      const box=el=>{if(!el)return null;const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
      const buttons=[...dlg.querySelectorAll('button')];
      const done=buttons.find(b=>b.dataset.a==='done');
      const cont=buttons.find(b=>b.dataset.a==='close'&&b.textContent.includes('继续训练'));
      const closeX=buttons.find(b=>b.dataset.a==='close'&&b.textContent.trim()==='关闭');
      const dbox=box(dlg),dbtn=box(done),cbtn=box(cont);
      const hit=done?document.elementFromPoint((dbtn.left+dbtn.right)/2,(dbtn.top+dbtn.bottom)/2):null;
      const hitButton=hit&&hit.closest&&hit.closest('button');
      return JSON.stringify({
        innerWidth:window.innerWidth,innerHeight:window.innerHeight,scrollWidth:document.documentElement.scrollWidth,
        dlg:dbox,done:dbtn,cont:cbtn,hasCloseX:!!closeX,
        doneInView:!!dbtn&&dbtn.width>0&&dbtn.height>=44&&dbtn.left>=0&&dbtn.right<=window.innerWidth&&dbtn.top>=0&&dbtn.bottom<=window.innerHeight,
        contInView:!!cbtn&&cbtn.width>0&&cbtn.height>=44&&cbtn.left>=0&&cbtn.right<=window.innerWidth&&cbtn.top>=0&&cbtn.bottom<=window.innerHeight,
        dialogInView:!!dbox&&dbox.left>=-0.5&&dbox.right<=window.innerWidth+0.5&&dbox.top>=-0.5&&dbox.bottom<=window.innerHeight+0.5,
        dialogFits:dlg.scrollHeight<=dlg.clientHeight+1,
        hitDone:!!hitButton&&hitButton.dataset.a==='done',
        doneText:done?.textContent||'',contText:cont?.textContent||''
      });
    })()`));
    assert.equal(geo.scrollWidth <= width, true, `no horizontal overflow at ${width}`);
    assert.ok(geo.doneInView, `confirm button reachable at ${width}x${height}: ${JSON.stringify(geo)}`);
    assert.ok(geo.contInView, `continue button reachable at ${width}x${height}: ${JSON.stringify(geo)}`);
    assert.ok(geo.dialogInView, `dialog inside viewport at ${width}x${height}`);
    assert.ok(geo.dialogFits, `dialog content fits at ${width}x${height}`);
    assert.ok(geo.hitDone, `confirm button not covered at ${width}x${height}`);
    assert.ok(geo.doneText.includes('确认结束') && geo.contText.includes('继续训练'));
    if (width === 320) {
      const bytes = await screenshot('finish-confirm-320x568.png');
      assert.ok(bytes > 1000);
    }
    console.log(`ok - ${width}x${height} finish confirmation buttons reachable`);
  }

  // Continue keeps the same draft; closing modal and rerendering does not reopen it; adding a set works.
  await setViewport(320, 568);
  await evalJS(`(() => { const b=[...document.querySelectorAll('#dlg button')].find(x=>x.dataset.a==='close'&&x.textContent.includes('继续训练')); b.click(); return true; })()`);
  await waitExpr(`!$('#dlg').open`, 'continue closes dialog');
  const continued = JSON.parse(await evalJS(`JSON.stringify({
    open:$('#dlg').open,hasDraft:!!S().draft,startedAt:S().draft.startedAt,
    sets:recorded(S().draft).length,flag:S().draft.allDonePrompted,
    exNotes:(S().draft.exNotes??={}).keep='SAME_DRAFT',current:S().draft.currentSlot
  })`));
  assert.equal(continued.open, false);
  assert.equal(continued.hasDraft, true);
  assert.equal(continued.startedAt, seeded.startedAt);
  assert.equal(continued.sets, 2);
  assert.equal(continued.flag, true);
  await evalJS(`render();tick();settle(S().draft);save();true`);
  assert.equal(await evalJS(`$('#dlg').open`), false, 'refresh/render must not reopen after continue');
  await evalJS(`handle('addSetRow');true`);
  const added = JSON.parse(await evalJS(`JSON.stringify({
    open:$('#dlg').open,startedAt:S().draft.startedAt,note:S().draft.exNotes.keep,
    rows:ensureSetRows(S().draft,S().draft.ex[currentIndex(S().draft)]).length,
    allDone:allFormalSetsDone(S().draft)
  })`));
  assert.equal(added.open, false);
  assert.equal(added.startedAt, seeded.startedAt);
  assert.equal(added.note, 'SAME_DRAFT');
  assert.equal(added.rows, 2);
  assert.equal(added.allDone, false);
  await screenshot('finish-confirm-continued-addset-320x568.png');
  console.log('ok - continue keeps same draft and allows adding a set without duplicate prompt');

  // Confirm actually ends and saves only once (fresh all-done draft).
  const seeded2 = await seedDraft([1, 1], [20, 30]);
  await finishFirstExerciseAndAdvance(seeded2.slotB);
  await sleep(420);
  await evalJS(`lock=0;handle('log');true`);
  await waitExpr(`$('#dlg').open`, 'confirm dialog again');
  await evalJS(`document.querySelector('#dlg [data-a="done"]').click();true`);
  await waitExpr(`!S().draft && page==='summary'`, 'confirm finishes workout');
  const confirmed = JSON.parse(await evalJS(`JSON.stringify({
    draft:S().draft,page,sessions:sessions(today()).length,sets:sessions(today())[0]?.sets?.length||0,open:$('#dlg').open,
    note:S().days[today()]?.sessions?.[0]?.sets?.length||0
  })`));
  assert.equal(confirmed.draft, null);
  assert.equal(confirmed.page, 'summary');
  assert.equal(confirmed.sessions, 1);
  assert.equal(confirmed.sets, 2);
  assert.equal(confirmed.open, false);
  assert.notEqual(seeded2.startedAt, null);
  console.log('ok - confirm ends and saves the session exactly once in narrow mobile UI');

  // ---------- Real mobile PWA offline confirm + later state sync retry ----------
  await setViewport(390, 844);
  await cdp.send('Page.navigate', { url: `${base}/api/health` });
  await waitExpr(`document.readyState==='complete'`, 'health page');
  await evalJS(`(() => {
    localStorage.clear();
    localStorage.setItem('training.selfhost.key.v1', ${JSON.stringify(prodKey)});
    return true;
  })()`);
  await cdp.send('Page.navigate', { url: `${base}/preview/index.html` });
  await waitBoot();
  await waitExpr(`typeof syncInitialized!=='undefined' && syncInitialized===true && syncStatus==='connected'`, 'mobile sync connected', 15000);
  await evalJS(`(() => {
    db.mode='blank';
    db.blank=normalizeSpace(null,false);
    db.demo=null;
    db.guided=true;
    db.realStarted=true;
    let rows=S().plans[0].slice(0,2).map(r=>r.slice());
    rows.forEach(r=>r[2]=1);
    rows.forEach((row,i)=>{let p=preferences(row[4]);p.seconds=i?30:20;p.warmupSeconds=5;});
    S().plans[0]=rows;
    save();
    newDraft(0,today(),false);
    handle('skipWarmup');
    return true;
  })()`);
  await sleep(400);
  const revBefore = (await jsonFetch(`${base}/api/state`, { headers: { 'X-Access-Key': prodKey } })).data?.revision || 0;
  await setOffline(true);
  await sleep(300);
  await evalJS(`window.dispatchEvent(new Event('offline'));true`);
  await evalJS(`lock=0;handle('log');true`);
  await evalJS(`handle('skip');true`);
  await sleep(400);
  await evalJS(`lock=0;handle('log');true`);
  await waitExpr(`$('#dlg').open && S().draft.allDonePrompted===true`, 'offline finish confirmation');
  const offlineDraft = JSON.parse(await evalJS(`JSON.stringify({
    online:navigator.onLine,open:$('#dlg').open,draft:!!S().draft,sets:recorded(S().draft).length,
    sessions:sessions(today()).length,pending:!!(db.selfHostSync&&db.selfHostSync.pendingPush),
    localDraft:!!JSON.parse(localStorage.getItem('training.journal.v1')||'null')?.blank?.draft
  })`));
  assert.equal(offlineDraft.online, false);
  assert.equal(offlineDraft.open, true);
  assert.equal(offlineDraft.sets, 2);
  assert.equal(offlineDraft.sessions, 0);
  assert.equal(offlineDraft.localDraft, true, 'offline all-done draft persists locally before confirm');
  await evalJS(`document.querySelector('#dlg [data-a="done"]').click();true`);
  await waitExpr(`!S().draft && page==='summary'`, 'offline confirm finishes locally');
  const offlineConfirmed = JSON.parse(await evalJS(`JSON.stringify({
    draft:S().draft,sessions:sessions(today()).length,sets:sessions(today())[0]?.sets?.length||0,
    pending:!!(db.selfHostSync&&db.selfHostSync.pendingPush),
    localSession:(JSON.parse(localStorage.getItem('training.journal.v1')||'null')?.blank?.days?.[today()]?.sessions||[]).length
  })`));
  assert.equal(offlineConfirmed.draft, null);
  assert.equal(offlineConfirmed.sessions, 1);
  assert.equal(offlineConfirmed.sets, 2);
  assert.equal(offlineConfirmed.pending, true, 'offline confirm leaves the completed session pending sync');
  assert.equal(offlineConfirmed.localSession, 1);
  const serverWhileOffline = await jsonFetch(`${base}/api/state`, { headers: { 'X-Access-Key': prodKey } });
  assert.ok(!JSON.stringify(serverWhileOffline.data?.state || {}).includes('"sets":[{"id"'), 'server must not have received offline session yet');

  await setOffline(false);
  await sleep(300);
  await evalJS(`window.dispatchEvent(new Event('online'));true`);
  let syncedState = null;
  await waitFor(async () => {
    try {
      const r = await jsonFetch(`${base}/api/state`, { headers: { 'X-Access-Key': prodKey } });
      const state = r.data?.state;
      if (r.status !== 200 || !state) return false;
      const sessionsInState = state.blank?.days ? Object.values(state.blank.days).flatMap(d => d.sessions || []) : [];
      if (r.data.revision > revBefore && sessionsInState.length === 1 && sessionsInState[0].sets?.length === 2 && !state.blank?.draft) {
        syncedState = { revision: r.data.revision, sessions: sessionsInState.length, sets: sessionsInState[0].sets.length, draft: state.blank?.draft || null };
        return true;
      }
      return false;
    } catch { return false; }
  }, 'offline finished session syncs after online retry', 25000);
  assert.equal(syncedState.sessions, 1);
  assert.equal(syncedState.sets, 2);
  assert.equal(syncedState.draft, null);
  await sleep(600);
  const serverAfter = await jsonFetch(`${base}/api/state`, { headers: { 'X-Access-Key': prodKey } });
  const allSessions = Object.values(serverAfter.data?.state?.blank?.days || {}).flatMap(d => d.sessions || []);
  assert.equal(allSessions.length, 1, 'subsequent retries keep exactly one saved session');
  const journalId = await evalJS(`sessions(today())[0]?.id||''`);
  assert.equal(allSessions[0].id, journalId);
  // Reopen the mobile entry: finished session survives once, draft stays null, no finish dialog.
  await cdp.send('Page.reload', { ignoreCache: false });
  await waitBoot();
  await waitExpr(`syncInitialized===true`, 'mobile reboot');
  const reopened = JSON.parse(await evalJS(`JSON.stringify({
    draft:S().draft,sessions:Object.values(S().days||{}).flatMap(d=>d.sessions||[]).length,
    open:$('#dlg').open,page
  })`));
  assert.equal(reopened.draft, null);
  assert.equal(reopened.sessions, 1);
  assert.equal(reopened.open, false);
  assert.equal(reopened.page, 'home');
  assert.ok(!serverLog.includes(prodKey), 'temp server logs must not contain access key');
  assert.deepEqual(pageErrors, [], 'no page runtime errors');
  console.log('ok - offline confirm persists and subsequent online retry syncs exactly one finished session');
  console.log('\nAll real-browser all-sets finish confirmation checks passed. Evidence: ' + evidenceDir);
} finally {
  if (cdp) cdp.close();
  try { browser && browser.kill(); } catch {}
  try { server && server.kill(); } catch {}
  await sleep(200);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

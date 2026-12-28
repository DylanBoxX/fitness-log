import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const evidenceDir = process.env.CANDIDATE_EVIDENCE_DIR || path.join(repoRoot, '.tools', 'qa', 'candidate-evidence');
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

const wakeLockDoubleScript = `
(() => {
  const log = window.__qaWakeLog = { requests: [], releases: [], sentinels: [] };
  const makeSentinel = (type) => {
    const listeners = new Map();
    const sentinel = {
      type: type || 'screen', released: false, _id: log.sentinels.length + 1,
      addEventListener(kind, fn) {
        if (!listeners.has(kind)) listeners.set(kind, new Set());
        listeners.get(kind).add(fn);
      },
      removeEventListener(kind, fn) { if (listeners.has(kind)) listeners.get(kind).delete(fn); },
      _dispatch(kind) {
        const fns = [...(listeners.get(kind) || [])];
        if (kind === 'release' && typeof sentinel.onrelease === 'function') fns.push(sentinel.onrelease);
        for (const fn of fns) { try { fn(new Event(kind)); } catch {} }
      },
      release() {
        if (sentinel.released) return Promise.resolve();
        sentinel.released = true;
        log.releases.push({ id: sentinel._id, via: 'api', t: Date.now() });
        setTimeout(() => sentinel._dispatch('release'), 0);
        return Promise.resolve();
      }
    };
    log.sentinels.push(sentinel);
    return sentinel;
  };
  const api = {
    request(type) {
      log.requests.push({ type, t: Date.now() });
      return Promise.resolve(makeSentinel(type));
    }
  };
  try { Object.defineProperty(navigator, 'wakeLock', { configurable: true, get() { return api; } }); } catch {}
  window.__qaVisibility = 'visible';
  window.__qaSetVisibility = (state, dispatch = true) => {
    window.__qaVisibility = state;
    if (dispatch) document.dispatchEvent(new Event('visibilitychange'));
  };
  try {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get() { return window.__qaVisibility || 'visible'; } });
    Object.defineProperty(document, 'hidden', { configurable: true, get() { return (window.__qaVisibility || 'visible') !== 'visible'; } });
  } catch {}
})();
`;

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

async function waitFor(fn, label, timeoutMs = 15000) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) { lastErr = err; }
    await sleep(90);
  }
  throw new Error('Timed out waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''));
}

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-candidate-wake-between-'));
let server;
let browser;
let cdp;
try {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
  server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"ok":false}'); return; }
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'preview/index.html';
      else if (rel.endsWith('/')) rel += 'index.html';
      const filePath = path.resolve(repoRoot, rel);
      if (!filePath.startsWith(path.resolve(repoRoot)) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      res.writeHead(200, { 'Content-Type': types[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(filePath));
    } catch (err) { res.writeHead(500); res.end(String(err)); }
  });
  const port = await freePort();
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  const debugPort = await freePort();
  browser = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank'
  ], { stdio: 'ignore' });
  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    return r.ok;
  }, 'browser debug endpoint', 20000);
  const target = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    return (await r.json()).find(p => p.type === 'page');
  }, 'page target', 10000);
  cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l'
  });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true, screenWidth: 390, screenHeight: 844 });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: wakeLockDoubleScript });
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
  const wake = () => evalJS(`window.__fitnessWakeLockDebug()`);
  const waitWake = (predicate, label, timeoutMs = 5000) => waitFor(async () => {
    try {
      const state = await wake();
      return predicate(state) ? state : false;
    } catch { return false; }
  }, label, timeoutMs);
  const chipSnapshot = () => evalJS(`(() => ({
    title: document.querySelector('.trainExTitle')?.textContent || '',
    progress: document.querySelector('.trainProgressBtn')?.textContent || '',
    hero: document.querySelector('.restHero')?.innerText || '',
    chips: [...document.querySelectorAll('.setRail .setChip')].map(el => ({
      cls: el.className,
      aria: el.getAttribute('aria-label') || '',
      current: el.getAttribute('aria-current'),
      hasCheck: !!el.querySelector('.setChipCheck')
    }))
  }))()`);
  const screenshot = async filename => {
    await evalJS('window.scrollTo(0,0);true');
    await sleep(70);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const buf = Buffer.from(shot.data, 'base64');
    fs.writeFileSync(path.join(evidenceDir, filename), buf);
    return buf.length;
  };

  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/preview/index.html` });
  await waitExpr(`document.readyState==='complete' && typeof S==='function' && typeof window.__fitnessWakeLockDebug==='function'`, 'candidate app boot');

  const seeded = JSON.parse(await evalJS(`(() => {
    db.mode = 'blank';
    db.blank = normalizeSpace(null, false);
    db.demo = null;
    db.guided = true;
    db.realStarted = true;
    let rows = S().plans[0].slice(0, 3).map(r => r.slice());
    [2, 2, 2].forEach((n, i) => { rows[i][2] = n; });
    [5, 90, 120].forEach((sec, i) => {
      const p = preferences(rows[i][4]);
      p.seconds = sec;
      p.warmupSeconds = 4;
    });
    S().plans[0] = rows;
    saveLocalOnly();
    newDraft(0, today(), false);
    handle('skipWarmup');
    let d = S().draft;
    d.exNotes = { qaCandidate: 'KEEP' };
    save();
    return JSON.stringify({
      slotA: d.ex[0][5], slotB: d.ex[1][5], slotC: d.ex[2][5],
      titleA: displayLabel(d.ex[0][4], d.ex[0][0]),
      titleB: displayLabel(d.ex[1][4], d.ex[1][0]),
      titleC: displayLabel(d.ex[2][4], d.ex[2][0])
    });
  })()`));

  let wakeState = await waitWake(s => s.active && s.status === 'active', 'wake lock active at workout start');
  assert.equal(wakeState.requestCount, 1, 'wake lock requested once at draft start');

  const clickLog = async expected => {
    await evalJS(`document.querySelector('.trainPrimaryBtn[data-a="log"]').click(); true`);
    await waitExpr(`recorded(S().draft).length===${expected}`, 'set logged ' + expected, 5000);
    await sleep(420);
  };
  const skipRest = async () => {
    await evalJS(`(() => { const b = document.querySelector('[data-a="skip"]'); if (b) b.click(); return true; })()`);
    await waitExpr(`S().draft.deadline===0`, 'rest skipped', 5000);
    await sleep(120);
  };

  // A first set: ordinary group rest while screen lock remains held.
  await clickLog(1);
  assert.equal(await evalJS(`S().draft.restKind||null`), null);
  assert.equal((await wake()).active, true, 'wake lock held during ordinary group rest');
  await skipRest();

  // A last set: between-exercise rest begins, wake lock stays active, bottom completed chips show checks.
  await clickLog(2);
  await waitExpr(`S().draft.restKind==='exercise' && S().draft.currentSlot===${JSON.stringify(seeded.slotA)}`, 'between-exercise rest active');
  let between = JSON.parse(await evalJS(`JSON.stringify({
    kind:S().draft.restKind, current:S().draft.currentSlot, deadline:S().draft.deadline,
    wake:window.__fitnessWakeLockDebug(), title:document.querySelector('.trainExTitle')?.textContent||'',
    hero:document.querySelector('.restHero')?.innerText||'',
    notes:S().draft.exNotes?.qaCandidate||''
  })`));
  assert.equal(between.kind, 'exercise');
  assert.equal(between.current, seeded.slotA);
  assert.equal(between.wake.active, true, 'wake lock remains active when entering between-exercise rest');
  assert.equal(between.wake.requestCount, 1, 'between-exercise rest reuses the existing wake lock without re-request');
  assert.equal(between.title, seeded.titleA);
  assert.ok(between.hero.includes('动作间休息'));
  assert.ok(between.hero.includes(seeded.titleA + ' 已完成'));
  assert.ok(between.hero.includes('接下来'));
  assert.ok(between.hero.includes(seeded.titleB));
  assert.equal(between.notes, 'KEEP');
  // Phase 2 AC2.2: set rail hides during calm breathing rest; verify A's 2 completed formal sets & skipped warmup in draft state
  const draftStateA = JSON.parse(await evalJS(`JSON.stringify((()=>{const rows=S().draft.setRows[${JSON.stringify(seeded.slotA)}];return {doneFormal:rows.filter(r=>!r.warmup&&r.done).length,skippedWarmup:rows.some(r=>r.warmup&&r.skipped)}})())`));
  assert.equal(draftStateA.doneFormal, 2, 'both completed A working sets recorded in draft during between rest');
  assert.equal(draftStateA.skippedWarmup, true, 'skipped warmup state retained');
  await screenshot('between-rest-wake-lock-390x844.png');
  console.log('ok - entering between-exercise rest keeps active wake lock and completed-set state');

  // Live natural countdown advances to B; wake lock remains held and B set state becomes active/pending.
  await waitExpr(`S().draft.currentSlot===${JSON.stringify(seeded.slotB)} && !S().draft.deadline && (S().draft.restKind||null)===null`, 'natural auto-advance to B', 9000);
  let afterTransition = JSON.parse(await evalJS(`JSON.stringify({
    wake:window.__fitnessWakeLockDebug(), current:S().draft.currentSlot, restKind:S().draft.restKind||null,
    deadline:S().draft.deadline, title:document.querySelector('.trainExTitle')?.textContent||'',
    entriesB:(S().draft.entries[${JSON.stringify(seeded.slotB)}]||[]).length, notes:S().draft.exNotes?.qaCandidate||'',
    doneExercises:completedExercisesInfo(S().draft).done.length,
    aReason:(S().draft.entries[${JSON.stringify(seeded.slotA)}]||[]).at(-1)?.rest?.reason||null
  })`));
  assert.equal(afterTransition.current, seeded.slotB);
  assert.equal(afterTransition.title, seeded.titleB);
  assert.equal(afterTransition.restKind, null);
  assert.equal(afterTransition.deadline, 0);
  assert.equal(afterTransition.aReason, 'natural');
  assert.equal(afterTransition.entriesB, 0, 'B remains untouched before first B set');
  assert.equal(afterTransition.doneExercises, 1);
  assert.equal(afterTransition.wake.active, true, 'wake lock stays held across between-exercise transition');
  assert.equal(afterTransition.wake.requestCount, 1, 'transition does not re-request the screen lock');
  assert.equal(afterTransition.notes, 'KEEP');
  let chips = await chipSnapshot();
  assert.equal(chips.chips.filter(c => c.cls.includes('isDone')).length, 0, 'B starts with no completed chips');
  assert.equal(chips.chips.length, 2);
  assert.ok(chips.chips[0].cls.includes('isCurrent') && chips.chips[0].current === 'true' && chips.chips[0].aria.includes('第 1 组') && chips.chips[0].aria.includes('当前组'));
  assert.ok(chips.chips[1].cls.includes('isPending') && chips.chips[1].aria.includes('第 2 组') && chips.chips[1].aria.includes('待做'));
  await screenshot('after-between-transition-B-390x844.png');
  console.log('ok - natural between-rest transition updates B current/pending set state and keeps wake lock');

  // B first set is ordinary rest; B last set enters between rest; skip advances to C with fresh current state.
  await clickLog(3);
  assert.equal(await evalJS(`S().draft.restKind||null`), null, 'B first set is ordinary group rest');
  assert.equal((await wake()).active, true);
  await skipRest();
  await clickLog(4);
  await waitExpr(`S().draft.restKind==='exercise' && S().draft.currentSlot===${JSON.stringify(seeded.slotB)}`, 'B between rest active');
  assert.equal((await wake()).active, true, 'B between rest keeps wake lock');
  await evalJS(`document.querySelector('[data-a="skip"]').click(); true`);
  await waitExpr(`S().draft.currentSlot===${JSON.stringify(seeded.slotC)} && S().draft.deadline===0 && (S().draft.restKind||null)===null`, 'skip between rest advances to C', 5000);
  const afterSkip = JSON.parse(await evalJS(`JSON.stringify({
    title:document.querySelector('.trainExTitle')?.textContent||'',
    wake:window.__fitnessWakeLockDebug(),
    doneExercises:completedExercisesInfo(S().draft).done.length,
    entriesB:(S().draft.entries[${JSON.stringify(seeded.slotB)}]||[]).length,
    bLastReason:(S().draft.entries[${JSON.stringify(seeded.slotB)}]||[]).at(-1)?.rest?.reason||null,
    notes:S().draft.exNotes?.qaCandidate||''
  })`));
  assert.equal(afterSkip.title, seeded.titleC);
  assert.equal(afterSkip.wake.active, true, 'wake lock still held after skipped between rest');
  assert.equal(afterSkip.wake.requestCount, 1);
  assert.equal(afterSkip.doneExercises, 2);
  assert.equal(afterSkip.entriesB, 2);
  assert.equal(afterSkip.bLastReason, 'skip');
  assert.equal(afterSkip.notes, 'KEEP');
  chips = await chipSnapshot();
  assert.ok(chips.progress.includes('清单 2/3'));
  assert.equal(chips.chips.length, 2);
  assert.ok(chips.chips[0].cls.includes('isCurrent') && chips.chips[0].aria.includes('当前组'));
  assert.ok(chips.chips[1].cls.includes('isPending') && chips.chips[1].aria.includes('待做'));
  console.log('ok - skipped between-rest transition updates C state, completed B history, and keeps wake lock');

  // Finishing the workout releases the wake lock and clears draft without touching notes marker.
  await evalJS(`handle('finish'); true`);
  await waitExpr(`$('#dlg').open === true`, 'finish dialog');
  await evalJS(`handle('done'); true`);
  await waitExpr(`!S().draft && page==='summary'`, 'workout finished');
  wakeState = await waitWake(s => s.active === false && s.releaseCount >= 1, 'wake lock released after finish');
  assert.equal(wakeState.requestCount, 1, 'finish must not request another wake lock');
  const finalLog = await evalJS(`(() => ({
    requests: window.__qaWakeLog.requests.length,
    releases: window.__qaWakeLog.releases.filter(r => r.via === 'api').length,
    sentinels: window.__qaWakeLog.sentinels.map(s => s.released),
    summary: document.body.innerText.includes('练后收尾') || page === 'summary'
  }))()`);
  assert.equal(finalLog.requests, 1);
  assert.ok(finalLog.releases >= 1);
  assert.ok(finalLog.sentinels.every(Boolean));
  assert.equal(finalLog.summary, true);
  assert.deepEqual(pageErrors, [], 'no page errors');
  console.log('ok - finishing after between-rest transitions releases wake lock and lands on summary');
  console.log('\nCandidate integration checks passed (between-exercise rest + wake lock + completed-set visual). Evidence: ' + evidenceDir);
} finally {
  if (cdp) cdp.close();
  try { browser && browser.kill(); } catch {}
  try { server && server.close(); } catch {}
  await sleep(200);
  try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const edgeCandidates = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const browserPath = edgeCandidates.find((p) => fs.existsSync(p));
assert.ok(browserPath, 'No Chromium browser found; set EDGE_PATH');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
async function waitFor(fn, label, timeoutMs = 20000) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch (err) { lastErr = err; }
    await sleep(120);
  }
  throw new Error('Timed out waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''));
}
class CDP {
  constructor(ws) {
    this.ws = ws; this.nextId = 1; this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (!msg.id) return;
      const entry = this.pending.get(msg.id); if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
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
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  close() { try { this.ws.close(); } catch {} }
}
async function launchDesktop(profileDir) {
  const debugPort = await freePort();
  const proc = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    '--allow-file-access-from-files',
    '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank',
  ], { stdio: 'ignore' });
  await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`); return r.ok ? true : false; }, 'browser debug');
  const target = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    return (await r.json()).find((p) => p.type === 'page');
  }, 'page target');
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    platform: 'Win32',
  });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false, screenWidth: 1280, screenHeight: 900 });
  const evalJS = async (expression) => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval error') + '\n' + expression.slice(0, 200));
    return res.result.value;
  };
  const navigate = async (url, waitExpr, label) => {
    await cdp.send('Page.navigate', { url });
    await waitFor(async () => { try { return await evalJS(waitExpr); } catch { return false; } }, label || url, 15000);
  };
  return {
    cdp, evalJS, navigate,
    close: async () => { cdp.close(); try { proc.kill(); } catch {} await sleep(250); },
  };
}
async function sha256File(file) {
  return crypto.createHash('sha256').update(await fsp.readFile(file)).digest('hex');
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-local-entry-qa-'));
let fileBrowser = null;
let devBrowser = null;
let devProc = null;
try {
  // 1) file:// local HTML entry: defaults to local test space, labels unpublished local code.
  const fileUrl = pathToFileURL(path.join(repoRoot, 'preview', 'index.html')).href;
  fileBrowser = await launchDesktop(path.join(tmpRoot, 'edge-file'));
  await fileBrowser.navigate(fileUrl, `document.readyState==='complete' && typeof isDesktopSandbox==='function' && isDesktopSandbox()===true && !!document.querySelector('#desktopTestBar') && !document.querySelector('#desktopTestBar').hidden`, 'file local entry boot');
  const fileCardText = await fileBrowser.evalJS(`(document.querySelector('#desktopPairCard')||{}).innerText||''`);
  const fileState = JSON.parse(await fileBrowser.evalJS(`(() => {
    handle('start'); handle('log'); save(); render();
    return JSON.stringify({
      protocol: location.protocol,
      desktop: isDesktopSandbox(),
      banner: document.querySelector('#desktopTestBar').innerText,
      hasDraft: !!S().draft,
      sets: S().draft ? recorded(S().draft).length : 0,
      desktopJournal: !!localStorage.getItem('training.desktopSandbox.v1.journal'),
      oldProdJournal: localStorage.getItem('training.journal.v1'),
    });
  })()`));
  assert.equal(fileState.protocol, 'file:');
  assert.equal(fileState.desktop, true);
  assert.ok(fileState.banner.includes('桌面测试空间') && fileState.banner.includes('本地 HTML 文件（未发布改动）'));
  assert.equal(fileState.hasDraft, true);
  assert.ok(fileState.sets >= 1);
  assert.equal(fileState.desktopJournal, true);
  assert.equal(fileState.oldProdJournal, null);
  assert.ok(fileCardText.includes('file://') && fileCardText.includes('start-desktop.ps1'));
  await fileBrowser.close();
  fileBrowser = null;

  // 2) Local HTML code entry via start-desktop.ps1 against an isolated synthetic read-only snapshot source.
  const prodLikeDir = path.join(tmpRoot, 'synthetic-real');
  await fsp.mkdir(prodLikeDir, { recursive: true });
  const sourceFile = path.join(prodLikeDir, 'sync-state.json');
  const snapshotSource = {
    revision: 7,
    updatedAt: '2026-12-20T03:04:05.000Z',
    state: {
      schemaVersion: 2, mode: 'blank', guided: true, realStarted: true, demo: null,
      blank: {
        version: 4,
        plans: [[['杠铃卧推', '胸', 4, 8]], [['高位下拉', '背', 4, 10]], [['杠铃深蹲', '腿', 4, 8]], []],
        order: [0, 1, 2, 3], pos: 0, override: null, todayPlans: {}, custom: [], displayNames: {}, preferences: {}, settings: {},
        draft: null,
        days: {
          '2026-12-20': {
            sessions: [{ id: 'source-session-1', kind: 0, startedAt: 1797700000000, completedAt: 1797703600000, durationSeconds: 3600, sets: [], notes: { barbell_bench_press: 'LOCAL_DEV_SNAPSHOT_SOURCE_MARKER' }, samplePhotoId: '' }],
            photos: [],
          },
        },
      },
    },
  };
  await fsp.writeFile(sourceFile, `${JSON.stringify(snapshotSource, null, 2)}\n`, 'utf8');
  const sourceHashBefore = await sha256File(sourceFile);
  const devDataDir = path.join(tmpRoot, 'dev-data');
  const devPort = await freePort();
  const devEnv = { ...process.env };
  delete devEnv.SYNC_ACCESS_KEY;
  devEnv.ENV_FILE = '';
  devProc = spawn('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(repoRoot, 'server', 'start-desktop.ps1'),
    '-Port', String(devPort), '-DataDir', devDataDir, '-SnapshotSource', sourceFile,
  ], { cwd: repoRoot, env: devEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let devLog = '';
  devProc.stdout.on('data', (d) => (devLog += d.toString('utf8')));
  devProc.stderr.on('data', (d) => (devLog += d.toString('utf8')));
  const base = `http://127.0.0.1:${devPort}`;
  await waitFor(async () => { try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; } }, 'dev desktop server health', 20000);
  const devEnvFile = path.join(devDataDir, 'server.env');
  await waitFor(() => fs.existsSync(devEnvFile), 'dev server env generated');
  const devKey = fs.readFileSync(devEnvFile, 'utf8').split(/\r?\n/).find((l) => /^\s*SYNC_ACCESS_KEY\s*=/.test(l)).split('=').slice(1).join('=').trim();
  assert.ok(devKey.length >= 32);

  devBrowser = await launchDesktop(path.join(tmpRoot, 'edge-dev'));
  await devBrowser.navigate(`${base}/desktop`, `document.readyState==='complete' && typeof isDesktopSandbox==='function' && isDesktopSandbox()===true && location.search.includes('desktop=1')`, 'dev desktop entry boot');
  const devInitial = JSON.parse(await devBrowser.evalJS(`JSON.stringify({
    banner: document.querySelector('#desktopTestBar').innerText,
    desktop: isDesktopSandbox(),
    devMode: typeof desktopDevMode!=='undefined' && desktopDevMode,
  })`));
  assert.equal(devInitial.desktop, true);
  assert.equal(devInitial.devMode, true);
  assert.ok(devInitial.banner.includes('本地 HTML 代码（未发布改动）'));
  await devBrowser.evalJS(`(() => { const inp=document.querySelector('#unlockSyncKeyInput'); inp.value=${JSON.stringify(devKey)}; document.querySelector('#unlockSyncForm').requestSubmit(); return true; })()`);
  await waitFor(async () => { try { return await devBrowser.evalJS(`!!localStorage.getItem('training.desktopSandbox.v1.token') && JSON.stringify(db.blank).includes('LOCAL_DEV_SNAPSHOT_SOURCE_MARKER')`); } catch { return false; } }, 'dev desktop pair and seed from synthetic snapshot', 15000);
  const devPaired = JSON.parse(await devBrowser.evalJS(`JSON.stringify({
    banner: document.querySelector('#desktopTestBar').innerText,
    hasSnapshot: JSON.stringify(db.blank).includes('LOCAL_DEV_SNAPSHOT_SOURCE_MARKER'),
    snapshotMeta: desktopSandbox.snapshotMeta,
  })`));
  assert.equal(devPaired.hasSnapshot, true);
  assert.equal(devPaired.snapshotMeta.sourceRevision, 7);
  assert.ok(devPaired.banner.includes('rev 7'));
  // Desktop operations write only dev data dir, never the synthetic production source.
  await devBrowser.evalJS(`(() => { handle('setDefaultWeightUnit','lb'); handle('start'); handle('log'); save(); render(); return true; })()`);
  await waitFor(() => fs.existsSync(path.join(devDataDir, 'desktop-sandbox', 'state.json')), 'dev sandbox state saved');
  await sleep(900);
  assert.equal(await sha256File(sourceFile), sourceHashBefore, 'local dev desktop entry must not write snapshot source');
  const devSandboxState = JSON.parse(await fsp.readFile(path.join(devDataDir, 'desktop-sandbox', 'state.json'), 'utf8'));
  assert.equal(devSandboxState.sandbox, true);
  assert.ok(JSON.stringify(devSandboxState.state).includes('LOCAL_DEV_SNAPSHOT_SOURCE_MARKER'));
  assert.ok(!devLog.includes(devKey), 'launcher/server logs must not print dev key');
  console.log('ok - file:// local HTML entry and start-desktop.ps1 local code entry with read-only snapshot source');
} finally {
  if (fileBrowser) await fileBrowser.close().catch(() => {});
  if (devBrowser) await devBrowser.close().catch(() => {});
  if (devProc && devProc.pid) {
    try {
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(devProc.pid), '/T', '/F'], { stdio: 'ignore' });
      else devProc.kill();
    } catch {}
  }
  await sleep(300);
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

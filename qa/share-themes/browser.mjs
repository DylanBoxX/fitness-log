import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const previewRoot = path.join(repoRoot, 'preview');
const feiDir = path.join(previewRoot, 'assets', 'fei');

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

function killTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    else proc.kill('SIGTERM');
  } catch {}
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', event => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) for (const fn of set) fn(msg.params);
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
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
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
      const val = await fn();
      if (val) return val;
    } catch (err) { lastErr = err; }
    await sleep(80);
  }
  throw new Error('Timed out waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''));
}

function pngInfo(buf) {
  assert.ok(buf.length > 24, 'PNG too small');
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'PNG magic header');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

function saveDataUrlPng(dataUrl, outPath) {
  const m = /^data:image\/png;base64,(.+)$/.exec(String(dataUrl || ''));
  assert.ok(m, 'expected PNG data URL');
  const buf = Buffer.from(m[1], 'base64');
  const info = pngInfo(buf);
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
  }
  return info;
}

function assertChineseOnlyPoster(texts, label) {
  for (const raw of texts) {
    const text = String(raw);
    const stripped = text.replace(/Top 6/g, '').replace(/kg|lb/g, '');
    assert.ok(!/[A-Za-z]/.test(stripped), `${label}: poster leaked non-Chinese text "${text}"`);
  }
}

function mkRest(sec) {
  return { targetSeconds: sec, actualSeconds: sec, reason: 'done', kind: 'between' };
}

function makeSets(specs, baseTime) {
  const out = [];
  let idx = 0;
  for (const sp of specs) {
    for (let i = 0; i < sp.sets; i++) {
      idx++;
      out.push({
        id: `${sp.prefix || 's'}-${idx}`,
        exerciseId: sp.id,
        name: sp.name,
        muscle: sp.muscle || '胸',
        mode: sp.mode || 'raw',
        w: sp.w,
        r: sp.r,
        side: sp.side,
        plateScope: sp.plateScope,
        pr: i === 0 && sp.pr ? sp.pr : undefined,
        loggedAt: baseTime + idx * 120000,
        rest: sp.restSec ? mkRest(sp.restSec) : undefined
      });
    }
  }
  return out;
}

const NEW_STYLIZED_WEBPS = [
  'fei-ink-push.webp', 'fei-ink-pull.webp', 'fei-ink-legs.webp',
  'fei-bauhaus-push.webp', 'fei-bauhaus-pull.webp', 'fei-bauhaus-legs.webp',
  'fei-vinyl-push.webp', 'fei-vinyl-pull.webp', 'fei-vinyl-legs.webp'
];

const THEME_IDS = ['concrete', 'iron', 'ink', 'bauhaus', 'vinyl'];

async function main() {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fitness-share-themes-qa-'));
  const verifyDir = process.env.SHARE_THEMES_VERIFY_DIR ? path.resolve(process.env.SHARE_THEMES_VERIFY_DIR) : '';
  if (verifyDir) fs.mkdirSync(verifyDir, { recursive: true });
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
    SYNC_ACCESS_KEY: 'qa-share-themes-key-' + 'z'.repeat(32),
    MAX_BACKUPS: '2',
    CORS_ORIGIN: ''
  };
  delete env.ORCA_WEBHOOK_URL;
  delete env.WORKOUT_DONE_WEBHOOK_URL;

  let serverProc = null;
  let browserProc = null;
  let cdp = null;
  const consoleErrors = [];
  const pageErrors = [];

  try {
    // 1. Start isolated server/server.mjs and verify all 9 new WebPs return HTTP 200 image/webp
    serverProc = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
      cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe']
    });
    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => (await fetch(`${base}/api/health`)).ok, 'isolated server health', 20000);

    for (const file of NEW_STYLIZED_WEBPS) {
      const res = await fetch(`${base}/preview/assets/fei/${file}`);
      assert.equal(res.status, 200, `${file} HTTP 200`);
      assert.match(res.headers.get('content-type') || '', /^image\/webp\b/i, `${file} image/webp`);
      const netBuf = Buffer.from(await res.arrayBuffer());
      const diskBuf = fs.readFileSync(path.join(feiDir, file));
      assert.ok(netBuf.equals(diskBuf), `${file} served bytes match disk`);
    }
    console.log('ok - isolated server/server.mjs serves all 9 stylized WebPs with HTTP 200 image/webp');

    // 2. Launch headless Chromium via CDP
    const debugPort = await freePort();
    const profileDir = path.join(tmpRoot, 'browser-profile');
    browserProc = spawn(browserPath, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions',
      '--disable-background-networking', '--disable-sync', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank'
    ], { stdio: 'ignore' });

    await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      return r.ok ? r.json() : null;
    }, 'CDP version', 20000);
    const target = await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      return (await r.json()).find(p => p.type === 'page');
    }, 'CDP page target', 10000);

    cdp = await CDP.connect(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l'
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 360, height: 475, deviceScaleFactor: 2, mobile: true, screenWidth: 360, screenHeight: 475
    });

    cdp.on('Runtime.exceptionThrown', p => {
      pageErrors.push(p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'exception');
    });
    cdp.on('Runtime.consoleAPICalled', p => {
      if (p.type === 'error') {
        consoleErrors.push((p.args || []).map(a => a.value ?? a.description ?? '').join(' '));
      }
    });

    const evalJS = async expr => {
      const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) {
        throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval error') + '\n' + expr.slice(0, 240));
      }
      return res.result.value;
    };

    // 3. Boot app & verify Service Worker v30 precached all 28 URLs including all 9 stylized WebPs
    await cdp.send('Page.navigate', { url: `${base}/preview/index.html` });
    await waitFor(async () => evalJS(`document.readyState==='complete' && typeof buildShareCardDataUrl==='function' && typeof FeiStudioV2==='object'`), 'app boot', 15000);

    const swCheck = JSON.parse(await evalJS(`(async()=>{
      if(!('serviceWorker' in navigator)) return JSON.stringify({supported:false});
      const deadline=Date.now()+14000;
      let keys=[], urls=[];
      while(Date.now()<deadline){
        keys=await caches.keys();
        if(keys.includes('fitness-log-v30')){
          const cache=await caches.open('fitness-log-v30');
          urls=(await cache.keys()).map(r=>new URL(r.url).pathname);
          if(urls.length>=28) break;
        }
        await new Promise(r=>setTimeout(r,120));
      }
      return JSON.stringify({supported:true,keys,count:urls.length,urls});
    })()`));
    assert.equal(swCheck.supported, true, 'ServiceWorker supported');
    assert.ok(swCheck.keys.includes('fitness-log-v30'), 'SW cache fitness-log-v30 active: ' + swCheck.keys.join(','));
    for (const file of NEW_STYLIZED_WEBPS) {
      assert.ok(swCheck.urls.some(u => u.endsWith('/assets/fei/' + file)), `SW precached ${file}`);
    }
    assert.ok(swCheck.count >= 28, `SW precached >= 28 URLs (got ${swCheck.count})`);
    console.log(`ok - real browser SW fitness-log-v30 precached ${swCheck.count} entries including 9 stylized WebPs`);

    // 4. Verify CSS parse health
    const cssCheck = JSON.parse(await evalJS(`(()=>{
      let sheetCount=0, ruleCount=0;
      for(const s of document.styleSheets){ sheetCount++; ruleCount += s.cssRules ? s.cssRules.length : 0; }
      return JSON.stringify({sheetCount, ruleCount});
    })()`));
    assert.ok(cssCheck.sheetCount >= 1 && cssCheck.ruleCount > 50, 'CSS parsed cleanly');

    // 5. Hook Canvas text + drawImage + buildShareCardDataUrl counter
    await evalJS(`(()=>{
      window.__cardTexts=[];
      window.__cardDrawnSrcs=[];
      window.__buildCardCalls=0;
      const origFillText=CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText=function(text,...rest){
        if(this.canvas && this.canvas.width===900) window.__cardTexts.push(String(text));
        return origFillText.call(this,text,...rest);
      };
      const origDrawImage=CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage=function(img,...rest){
        if(img && img.src) window.__cardDrawnSrcs.push(String(img.src));
        return origDrawImage.call(this,img,...rest);
      };
      const origBuild=window.buildShareCardDataUrl;
      window.buildShareCardDataUrl=function(...args){
        window.__buildCardCalls++;
        return origBuild.apply(this,args);
      };
      return true;
    })()`);

    // 6. Seed realistic datasets matching V3-V6 reference posters
    const t0 = Date.UTC(2026, 11, 26, 10, 0, 0);
    const pushPrev = {
      id: 'push-prev', kind: 0, startedAt: t0 - 86400000 * 4, completedAt: t0 - 86400000 * 4 + 1680000,
      durationSeconds: 1680, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', w: 72.5, r: 8, sets: 4, restSec: 96 },
        { id: 'incline_dumbbell_press', name: '上斜卧推', muscle: '胸', w: 25, r: 10, sets: 4, restSec: 96, side: 'both', plateScope: 'perSide' },
        { id: 'machine_chest_press', name: '器械坐姿推胸', muscle: '胸', w: 60, r: 10, sets: 3, restSec: 96 },
        { id: 'cable_pushdown', name: '下压', muscle: '肱三头肌', w: 25, r: 12, sets: 3, restSec: 96 }
      ], t0 - 86400000 * 4)
    };
    const pushCurr = {
      id: 'push-curr', kind: 0, startedAt: t0, completedAt: t0 + 1680000,
      durationSeconds: 1680, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_bench_press', name: '卧推 · 杠铃', muscle: '胸', w: 75, r: 8, sets: 4, restSec: 96 },
        { id: 'incline_dumbbell_press', name: '上斜卧推', muscle: '胸', w: 26, r: 10, sets: 4, restSec: 96, side: 'both', plateScope: 'perSide' },
        { id: 'machine_chest_press', name: '器械坐姿推胸', muscle: '胸', w: 65, r: 10, sets: 3, restSec: 96 },
        { id: 'cable_pushdown', name: '下压', muscle: '肱三头肌', w: 27.5, r: 12, sets: 3, restSec: 96 }
      ], t0)
    };
    const pullPrev = {
      id: 'pull-prev', kind: 1, startedAt: t0 - 86400000 * 3, completedAt: t0 - 86400000 * 3 + 1800000,
      durationSeconds: 1800, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_row', name: '划船 · 杠铃', muscle: '背', w: 80, r: 6, sets: 4, restSec: 102 },
        { id: 'selector_lat_pulldown', name: '高位下拉', muscle: '背', w: 60, r: 10, sets: 4, restSec: 102 },
        { id: 'seated_cable_row', name: '坐姿划船', muscle: '背', w: 55, r: 10, sets: 4, restSec: 102 },
        { id: 'dumbbell_curl', name: '哑铃弯举', muscle: '二头', w: 12, r: 12, sets: 3, restSec: 102 }
      ], t0 - 86400000 * 3)
    };
    const pullPr = {
      id: 'pull-pr', kind: 1, startedAt: t0 + 86400000 * 2, completedAt: t0 + 86400000 * 2 + 1800000,
      durationSeconds: 1800, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_row', name: '划船 · 杠铃', muscle: '背', w: 85, r: 6, sets: 4, restSec: 102, pr: 'weight' },
        { id: 'selector_lat_pulldown', name: '高位下拉', muscle: '背', w: 65, r: 10, sets: 4, restSec: 102 },
        { id: 'seated_cable_row', name: '坐姿划船', muscle: '背', w: 58.5, r: 10, sets: 4, restSec: 102 },
        { id: 'dumbbell_curl', name: '哑铃弯举', muscle: '二头', w: 14, r: 12, sets: 3, restSec: 102 }
      ], t0 + 86400000 * 2)
    };
    const legsPrevHigh = {
      id: 'legs-prev-hi', kind: 2, startedAt: t0 - 86400000 * 2, completedAt: t0 - 86400000 * 2 + 1680000,
      durationSeconds: 1680, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_back_squat', name: '深蹲 · 杠铃', muscle: '腿', w: 120, r: 8, sets: 4, restSec: 128 },
        { id: 'romanian_deadlift', name: '罗马尼亚硬拉', muscle: '腿', w: 95, r: 8, sets: 4, restSec: 128 },
        { id: 'leg_press', name: '腿举', muscle: '腿', w: 180, r: 10, sets: 4, restSec: 128 },
        { id: 'selector_leg_extension', name: '坐姿腿屈伸', muscle: '腿', w: 60, r: 12, sets: 3, restSec: 128 }
      ], t0 - 86400000 * 2)
    };
    const legsCurr = {
      id: 'legs-curr', kind: 2, startedAt: t0 + 86400000 * 4, completedAt: t0 + 86400000 * 4 + 1680000,
      durationSeconds: 1680, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_back_squat', name: '深蹲 · 杠铃', muscle: '腿', w: 105, r: 6, sets: 4, restSec: 128 },
        { id: 'romanian_deadlift', name: '罗马尼亚硬拉', muscle: '腿', w: 85, r: 8, sets: 4, restSec: 128 },
        { id: 'leg_press', name: '腿举', muscle: '腿', w: 160, r: 10, sets: 3, restSec: 128 },
        { id: 'selector_leg_extension', name: '坐姿腿屈伸', muscle: '腿', w: 52, r: 12, sets: 3, restSec: 128 }
      ], t0 + 86400000 * 4)
    };
    const photoSession = { ...pushCurr, id: 'push-photo', samplePhotoId: 'plates_glow' };
    const sixSession = {
      id: 'legs-6ex', kind: 2, startedAt: t0 + 86400000 * 5, completedAt: t0 + 86400000 * 5 + 2400000,
      durationSeconds: 2400, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_back_squat', name: '杠铃深蹲', muscle: '腿', w: 100, r: 6, sets: 4, restSec: 120 },
        { id: 'romanian_deadlift', name: '罗马尼亚硬拉', muscle: '腿', w: 80, r: 8, sets: 3, restSec: 110 },
        { id: 'leg_press', name: '倒蹬腿举', muscle: '腿', w: 150, r: 10, sets: 3, restSec: 100 },
        { id: 'selector_leg_extension', name: '坐姿腿屈伸', muscle: '腿', w: 50, r: 12, sets: 3, restSec: 90 },
        { id: 'lying_leg_curl', name: '俯卧腿弯举', muscle: '腿', w: 42.5, r: 12, sets: 3, restSec: 85 },
        { id: 'standing_calf_raise', name: '站姿提踵', muscle: '腿', w: 60, r: 15, sets: 3, restSec: 70 },
        { id: 'walking_lunge', name: '箭步蹲', muscle: '腿', w: 20, r: 12, sets: 2, restSec: 75 }
      ], t0 + 86400000 * 5)
    };
    const emptySession = { id: 'empty-s', kind: 0, startedAt: t0, completedAt: t0 + 600000, durationSeconds: 600, notes: {}, samplePhotoId: '', sets: [] };

    await evalJS(`(()=>{
      const sp=S();
      sp.settings=Object.assign({},sp.settings,{feiCompanion:true});
      sp.days={
        '2026-12-22':{sessions:[${JSON.stringify(pushPrev)}]},
        '2026-12-23':{sessions:[${JSON.stringify(pullPrev)}]},
        '2026-12-24':{sessions:[${JSON.stringify(legsPrevHigh)}]},
        '2026-12-26':{sessions:[${JSON.stringify(pushCurr)},${JSON.stringify(photoSession)}]},
        '2026-12-28':{sessions:[${JSON.stringify(pullPr)}]},
        '2026-12-30':{sessions:[${JSON.stringify(legsCurr)}]},
        '2026-12-31':{sessions:[${JSON.stringify(sixSession)},${JSON.stringify(emptySession)}]}
      };
      localStorage.removeItem('fitness_share_theme_v1');
      save();
      return true;
    })()`);

    // 7. Test default theme = concrete (missing AND invalid localStorage fallback)
    const fallbackCheck = JSON.parse(await evalJS(`(()=>{
      localStorage.removeItem('fitness_share_theme_v1');
      const d1=loadShareThemeId();
      localStorage.setItem('fitness_share_theme_v1','nonexistent-skin');
      const d2=loadShareThemeId();
      localStorage.removeItem('fitness_share_theme_v1');
      return JSON.stringify({d1,d2});
    })()`));
    assert.equal(fallbackCheck.d1, 'concrete', 'default theme when empty is concrete');
    assert.equal(fallbackCheck.d2, 'concrete', 'default theme when invalid is concrete');
    console.log('ok - default theme concrete and invalid localStorage fallback verified');

    // Helper to render any scenario + theme via real buildShareCardDataUrl and inspect
    async function exportCase({ date, sid, themeId, feiOn = true, file, expectedAsset, expectedH = 1240, checkNoNeg = false }) {
      const res = JSON.parse(await evalJS(`(async()=>{
        setFeiCompanionEnabled(${feiOn ? 'true' : 'false'});
        window.__cardTexts=[];
        window.__cardDrawnSrcs=[];
        const sess=findSession(${JSON.stringify(date)},${JSON.stringify(sid)});
        const url=await buildShareCardDataUrl(sess,${JSON.stringify(date)},sess.samplePhotoId||'',${JSON.stringify(themeId)});
        return JSON.stringify({url,texts:window.__cardTexts,srcs:window.__cardDrawnSrcs});
      })()`));
      const outPath = verifyDir && file ? path.join(verifyDir, file) : '';
      const info = saveDataUrlPng(res.url, outPath);
      assert.equal(info.width, 900, `${file || themeId}: width 900`);
      assert.equal(info.height, expectedH, `${file || themeId}: height ${expectedH}`);
      assertChineseOnlyPoster(res.texts, file || themeId);
      if (expectedAsset) {
        assert.ok(res.srcs.some(s => s.endsWith('/' + expectedAsset)), `${file || themeId}: drew ${expectedAsset}, got ${res.srcs.join(',')}`);
      } else if (!feiOn) {
        assert.equal(res.srcs.filter(s => s.includes('/assets/fei/')).length, 0, `${file || themeId}: fei-off draws no Fei image`);
      }
      if (checkNoNeg) {
        assert.ok(!res.texts.some(t => /-\d/.test(t) || /低于|减少/.test(t)), `${file || themeId}: no negative drop text`);
      }
      return { info, texts: res.texts, srcs: res.srcs, url: res.url };
    }

    // Export all 9 required poster PNGs
    await exportCase({ date: '2026-12-30', sid: 'legs-curr', themeId: 'concrete', file: 'app-theme-concrete-legs.png', expectedAsset: 'fei-action-legs.webp', checkNoNeg: true });
    await exportCase({ date: '2026-12-26', sid: 'push-curr', themeId: 'concrete', file: 'app-theme-concrete-push.png', expectedAsset: 'fei-action-push.webp' });
    await exportCase({ date: '2026-12-28', sid: 'pull-pr', themeId: 'concrete', file: 'app-theme-concrete-pull-pr.png', expectedAsset: 'fei-action-pull.webp' });
    await exportCase({ date: '2026-12-28', sid: 'pull-pr', themeId: 'iron', file: 'app-theme-iron-pull-pr.png', expectedAsset: 'fei-action-pull.webp' });
    await exportCase({ date: '2026-12-28', sid: 'pull-pr', themeId: 'ink', file: 'app-theme-ink-pull-pr.png', expectedAsset: 'fei-ink-pull.webp' });
    await exportCase({ date: '2026-12-26', sid: 'push-curr', themeId: 'bauhaus', file: 'app-theme-bauhaus-push.png', expectedAsset: 'fei-bauhaus-push.webp' });
    await exportCase({ date: '2026-12-30', sid: 'legs-curr', themeId: 'vinyl', file: 'app-theme-vinyl-legs.png', expectedAsset: 'fei-vinyl-legs.webp', checkNoNeg: true });
    await exportCase({ date: '2026-12-26', sid: 'push-photo', themeId: 'concrete', file: 'app-theme-concrete-photo.png', expectedAsset: 'fei-action-push.webp' });
    const feiOffRes = await exportCase({ date: '2026-12-28', sid: 'pull-pr', themeId: 'ink', feiOn: false, file: 'app-theme-ink-fei-off.png', expectedAsset: '' });
    assert.ok(feiOffRes.texts.some(t => t.includes('力量训练档案')), 'fei-off uses neutral footer');

    // Dynamic heights (0 exercises -> 980, 6+ exercises -> 1406) across light themes
    await exportCase({ date: '2026-12-31', sid: 'empty-s', themeId: 'ink', expectedAsset: 'fei-ink-push.webp', expectedH: 980 });
    await exportCase({ date: '2026-12-31', sid: 'legs-6ex', themeId: 'ink', expectedAsset: 'fei-ink-legs.webp', expectedH: 1406 });
    await exportCase({ date: '2026-12-31', sid: 'legs-6ex', themeId: 'bauhaus', expectedAsset: 'fei-bauhaus-legs.webp', expectedH: 1406 });
    await exportCase({ date: '2026-12-31', sid: 'legs-6ex', themeId: 'vinyl', expectedAsset: 'fei-vinyl-legs.webp', expectedH: 1406 });
    console.log('ok - exported & verified all 9 poster PNGs + dynamic heights (980/1240/1406)');

    // 8. Interactive UI test on 360x475 compact viewport: open shareCard, verify 5 pills, click-switch all 5, persist across reload, lightbox zero-recompute
    await evalJS(`(()=>{
      setFeiCompanionEnabled(true);
      localStorage.removeItem('fitness_share_theme_v1');
      openShareCard('history','2026-12-30','legs-curr');
      return true;
    })()`);
    await waitFor(async () => evalJS(`(()=>{
      const img=document.querySelector('#shareCardImg');
      return !!(img && img.src && img.src.startsWith('data:image/png;base64,') && img.complete && img.naturalWidth===900);
    })()`), 'initial shareCard concrete preview', 15000);

    // Check 360x475 switcher geometry & screenshot
    const uiGeo = JSON.parse(await evalJS(`(()=>{
      const bar=document.querySelector('.shareThemeBar');
      const pills=[...document.querySelectorAll('.shareThemePill')];
      const acts=document.querySelector('.shareActions');
      const img=document.querySelector('#shareCardImg');
      const barR=bar.getBoundingClientRect();
      const actR=acts.getBoundingClientRect();
      const imgR=img.getBoundingClientRect();
      return JSON.stringify({
        pillIds:pills.map(p=>p.dataset.v),
        pillLabels:pills.map(p=>p.textContent.trim()),
        activeId:pills.find(p=>p.classList.contains('on'))?.dataset.v,
        barBottom:Math.round(barR.bottom),
        actTop:Math.round(actR.top),
        imgH:Math.round(imgR.height),
        noOverlapWithActions:barR.bottom<=actR.top+1,
        pillsInSingleRow:pills.every(p=>Math.abs(p.getBoundingClientRect().top-pills[0].getBoundingClientRect().top)<=2),
        allPillsInsideBar:pills.every(p=>p.getBoundingClientRect().right<=barR.right+1)
      });
    })()`));
    assert.deepEqual(uiGeo.pillIds, THEME_IDS, '5 theme pills in exact order');
    assert.deepEqual(uiGeo.pillLabels, ['微水泥', '竞技铁馆', '日系粗墨', '包豪斯', '瓷釉潮玩'], '5 theme pill labels');
    assert.equal(uiGeo.activeId, 'concrete', 'initial active pill is concrete');
    assert.equal(uiGeo.noOverlapWithActions, true, 'switcher bar stays clear of fixed bottom actions');
    assert.equal(uiGeo.pillsInSingleRow, true, 'all 5 theme pills stay in one single row');
    assert.equal(uiGeo.allPillsInsideBar, true, 'all 5 theme pills fully visible inside 360px bar without horizontal clipping');

    if (verifyDir) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(verifyDir, 'app-share-page-switcher-360x475.png'), Buffer.from(shot.data, 'base64'));
    }

    // Click through all remaining themes and verify live image changes + localStorage persistence
    let prevSrc = await evalJS(`document.querySelector('#shareCardImg').src`);
    for (const tid of ['iron', 'ink', 'bauhaus', 'vinyl', 'concrete']) {
      await evalJS(`document.querySelector('.shareThemePill[data-v="${tid}"]').click()`);
      await waitFor(async () => evalJS(`(()=>{
        const img=document.querySelector('#shareCardImg');
        return img && img.src && img.src !== ${JSON.stringify(prevSrc)} && img.naturalWidth===900;
      })()`), `switch to ${tid}`, 10000);
      prevSrc = await evalJS(`document.querySelector('#shareCardImg').src`);
      const st = JSON.parse(await evalJS(`JSON.stringify({
        ls:localStorage.getItem('fitness_share_theme_v1'),
        stateTheme:shareState.themeId,
        checked:document.querySelector('.shareThemePill[data-v="${tid}"]').getAttribute('aria-checked')
      })`));
      assert.equal(st.ls, tid, `localStorage persisted ${tid}`);
      assert.equal(st.stateTheme, tid, `shareState.themeId=${tid}`);
      assert.equal(st.checked, 'true', `aria-checked=true for ${tid}`);
    }

    // Select 'vinyl', tap image for full-width zoom, verify ZERO recompute on open & close
    await evalJS(`document.querySelector('.shareThemePill[data-v="vinyl"]').click()`);
    await waitFor(async () => evalJS(`shareState.themeId==='vinyl' && document.querySelector('#shareCardImg').src !== ${JSON.stringify(prevSrc)}`), 'switch to vinyl before zoom', 10000);
    const vinylSrc = await evalJS(`document.querySelector('#shareCardImg').src`);
    const callsBeforeZoom = await evalJS(`window.__buildCardCalls`);
    await evalJS(`document.querySelector('#shareCardImg').click()`);
    const zoomSrc = await evalJS(`document.querySelector('.posterFull')?.src || ''`);
    assert.equal(zoomSrc, vinylSrc, 'lightbox zoom displays exact selected vinyl theme poster');
    await evalJS(`document.querySelector('.posterFull').click()`);
    const callsAfterZoom = await evalJS(`window.__buildCardCalls`);
    assert.equal(callsAfterZoom, callsBeforeZoom, 'opening and closing lightbox zoom causes zero recompute');
    console.log('ok - 5-theme live switching, localStorage persistence, and zero-recompute lightbox zoom verified');

    assert.deepEqual(consoleErrors, [], '0 console errors: ' + consoleErrors.join(' | '));
    assert.deepEqual(pageErrors, [], '0 page errors: ' + pageErrors.join(' | '));
    console.log('ALL SHARE THEMES BROWSER QA PASSED');
  } finally {
    if (cdp) cdp.close();
    killTree(browserProc);
    killTree(serverProc);
    try { await fs.promises.rm(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

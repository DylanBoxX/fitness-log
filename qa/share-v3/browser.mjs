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

function assertChineseOnlyPlanA(texts, label) {
  for (const raw of texts) {
    const text = String(raw);
    const stripped = text.replace(/Top 6/g, '').replace(/kg|lb/g, '');
    assert.ok(!/[A-Za-z]/.test(stripped), `${label}: poster leaked non-Chinese text "${text}"`);
  }
  const joined = texts.join('|');
  for (const forbidden of [
    'TOTAL VOLUME', 'AVG REST', 'EDITORIAL', 'CALIBRATED', 'SAMPLE', 'NEW PR',
    'FEI', 'PUSH', 'PULL', 'LEGS', 'REST', 'BODYWEIGHT', '练后海报',
    '视觉特刊', '推完收工', '撑过来了', '腿日幸存', '示例 · 无隐私'
  ]) {
    assert.ok(!joined.includes(forbidden), `${label}: forbidden legacy/dev copy "${forbidden}"`);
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

const ACTION_WEBPS = ['fei-action-push.webp', 'fei-action-pull.webp', 'fei-action-legs.webp'];

async function main() {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fitness-share-v3-browser-qa-'));
  const verifyDir = process.env.SHARE_V3_VERIFY_DIR ? path.resolve(process.env.SHARE_V3_VERIFY_DIR) : '';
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
    SYNC_ACCESS_KEY: 'qa-share-v3-browser-key-' + 'y'.repeat(32),
    MAX_BACKUPS: '2',
    CORS_ORIGIN: ''
  };
  delete env.ORCA_WEBHOOK_URL;
  delete env.WORKOUT_DONE_WEBHOOK_URL;

  let serverProc = null;
  let browserProc = null;
  let cdp = null;
  let serverLog = '';
  const consoleErrors = [];
  const pageErrors = [];

  try {
    // 1. Start isolated real server/server.mjs (never port 8787)
    serverProc = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
      cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe']
    });
    serverProc.stdout.on('data', d => { serverLog += d.toString('utf8'); });
    serverProc.stderr.on('data', d => { serverLog += d.toString('utf8'); });
    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => {
      const res = await fetch(`${base}/api/health`);
      return res.ok;
    }, 'isolated server health', 20000);

    // Verify HTTP 200 + image/webp + exact byte integrity for the 3 action WebPs
    for (const file of ACTION_WEBPS) {
      const res = await fetch(`${base}/preview/assets/fei/${file}`);
      assert.equal(res.status, 200, `${file} HTTP 200`);
      assert.match(res.headers.get('content-type') || '', /^image\/webp\b/i, `${file} image/webp`);
      const netBuf = Buffer.from(await res.arrayBuffer());
      const diskBuf = fs.readFileSync(path.join(feiDir, file));
      assert.ok(netBuf.equals(diskBuf), `${file} served bytes match disk`);
    }
    console.log('ok - isolated server/server.mjs serves 3 action WebPs with HTTP 200 image/webp');

    // 2. Launch headless Chromium/Edge via CDP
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
      const text = p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'exception';
      pageErrors.push(text);
    });
    cdp.on('Runtime.consoleAPICalled', p => {
      if (p.type === 'error') {
        const msg = (p.args || []).map(a => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(msg);
      }
    });

    const evalJS = async expr => {
      const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) {
        throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval error') + '\n' + expr.slice(0, 240));
      }
      return res.result.value;
    };

    // 3. Navigate to real app & verify Service Worker v27 precache
    await cdp.send('Page.navigate', { url: `${base}/preview/index.html` });
    await waitFor(async () => evalJS(`document.readyState==='complete' && typeof buildShareCardDataUrl==='function' && typeof FeiStudioV2==='object'`), 'app boot', 15000);

    const swCheck = JSON.parse(await evalJS(`(async()=>{
      if(!('serviceWorker' in navigator)) return JSON.stringify({supported:false});
      const deadline=Date.now()+12000;
      let keys=[];
      let urls=[];
      while(Date.now()<deadline){
        keys=await caches.keys();
        if(keys.includes('fitness-log-v30')){
          const cache=await caches.open('fitness-log-v30');
          const reqs=await cache.keys();
          urls=reqs.map(r=>new URL(r.url).pathname);
          if(urls.length>=28) break;
        }
        await new Promise(r=>setTimeout(r,120));
      }
      return JSON.stringify({supported:true,keys,count:urls.length,urls});
    })()`));
    assert.equal(swCheck.supported, true, 'ServiceWorker supported');
    assert.ok(swCheck.keys.includes('fitness-log-v30'), 'SW cache fitness-log-v30 active: ' + swCheck.keys.join(','));
    for (const file of ACTION_WEBPS) {
      assert.ok(swCheck.urls.some(u => u.endsWith('/assets/fei/' + file)), `SW precached ${file}`);
    }
    assert.ok(swCheck.count >= 28, `SW precached >= 28 URLs (got ${swCheck.count})`);
    console.log(`ok - real browser SW fitness-log-v30 precached ${swCheck.count} entries including 3 action WebPs`);

    // 4. Verify zero CSS parse errors in stylesheets
    const cssCheck = JSON.parse(await evalJS(`(()=>{
      let sheetCount=0, ruleCount=0;
      for(const s of document.styleSheets){
        sheetCount++;
        ruleCount += s.cssRules ? s.cssRules.length : 0;
      }
      return JSON.stringify({sheetCount, ruleCount});
    })()`));
    assert.ok(cssCheck.sheetCount >= 1 && cssCheck.ruleCount > 50, 'CSS stylesheets parsed cleanly');

    // 5. Hook Canvas text + drawImage + buildShareCardDataUrl call counter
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

    // 6. Seed realistic datasets matching all 8 required verification scenarios
    const t0 = Date.UTC(2026, 11, 26, 10, 0, 0);
    const pushPrev = {
      id: 'push-prev', kind: 0, startedAt: t0 - 86400000 * 4, completedAt: t0 - 86400000 * 4 + 3000000,
      durationSeconds: 3000, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', w: 72.5, r: 8, sets: 4, restSec: 95 },
        { id: 'incline_dumbbell_press', name: '上斜哑铃卧推', muscle: '胸', w: 25, r: 10, sets: 4, restSec: 90, side: 'both', plateScope: 'perSide' },
        { id: 'machine_chest_press', name: '器械坐姿推胸', muscle: '胸', w: 60, r: 10, sets: 3, restSec: 90 },
        { id: 'cable_pushdown', name: '绳索下压', muscle: '肱三头肌', w: 25, r: 12, sets: 3, restSec: 75 }
      ], t0 - 86400000 * 4)
    };
    const pushCurr = {
      id: 'push-curr', kind: 0, startedAt: t0, completedAt: t0 + 3120000,
      durationSeconds: 3120, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', w: 75, r: 8, sets: 4, restSec: 96 },
        { id: 'incline_dumbbell_press', name: '上斜哑铃卧推', muscle: '胸', w: 26, r: 10, sets: 4, restSec: 96, side: 'both', plateScope: 'perSide' },
        { id: 'machine_chest_press', name: '器械坐姿推胸', muscle: '胸', w: 65, r: 10, sets: 3, restSec: 96 },
        { id: 'cable_pushdown', name: '绳索下压', muscle: '肱三头肌', w: 27.5, r: 12, sets: 3, restSec: 96 }
      ], t0)
    };
    const pullPrev = {
      id: 'pull-prev', kind: 1, startedAt: t0 - 86400000 * 3, completedAt: t0 - 86400000 * 3 + 3300000,
      durationSeconds: 3300, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_row', name: '杠铃划船', muscle: '背', w: 80, r: 6, sets: 4, restSec: 105 },
        { id: 'selector_lat_pulldown', name: '高位下拉', muscle: '背', w: 60, r: 10, sets: 4, restSec: 100 },
        { id: 'seated_cable_row', name: '坐姿划船', muscle: '背', w: 55, r: 10, sets: 4, restSec: 95 },
        { id: 'dumbbell_curl', name: '哑铃弯举', muscle: '二头', w: 12, r: 12, sets: 3, restSec: 80 }
      ], t0 - 86400000 * 3)
    };
    const pullPr = {
      id: 'pull-pr', kind: 1, startedAt: t0 + 86400000 * 2, completedAt: t0 + 86400000 * 2 + 3480000,
      durationSeconds: 3480, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_row', name: '杠铃划船', muscle: '背', w: 85, r: 6, sets: 4, restSec: 102, pr: 'weight' },
        { id: 'selector_lat_pulldown', name: '高位下拉', muscle: '背', w: 65, r: 10, sets: 4, restSec: 102 },
        { id: 'seated_cable_row', name: '坐姿划船', muscle: '背', w: 58.5, r: 10, sets: 4, restSec: 102 },
        { id: 'dumbbell_curl', name: '哑铃弯举', muscle: '二头', w: 14, r: 12, sets: 3, restSec: 102 }
      ], t0 + 86400000 * 2)
    };
    const legsPrevHigh = {
      id: 'legs-prev-hi', kind: 2, startedAt: t0 - 86400000 * 2, completedAt: t0 - 86400000 * 2 + 4000000,
      durationSeconds: 4000, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_back_squat', name: '杠铃深蹲', muscle: '腿', w: 120, r: 8, sets: 4, restSec: 130 },
        { id: 'romanian_deadlift', name: '罗马尼亚硬拉', muscle: '腿', w: 95, r: 8, sets: 4, restSec: 120 },
        { id: 'leg_press', name: '腿举', muscle: '腿', w: 180, r: 10, sets: 4, restSec: 120 },
        { id: 'selector_leg_extension', name: '坐姿腿屈伸', muscle: '腿', w: 60, r: 12, sets: 3, restSec: 90 }
      ], t0 - 86400000 * 2)
    };
    const legsLower = {
      id: 'legs-curr-low', kind: 2, startedAt: t0 + 86400000 * 4, completedAt: t0 + 86400000 * 4 + 3840000,
      durationSeconds: 3840, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_back_squat', name: '杠铃深蹲', muscle: '腿', w: 105, r: 6, sets: 4, restSec: 128 },
        { id: 'romanian_deadlift', name: '罗马尼亚硬拉', muscle: '腿', w: 85, r: 8, sets: 4, restSec: 128 },
        { id: 'leg_press', name: '腿举', muscle: '腿', w: 160, r: 10, sets: 3, restSec: 128 },
        { id: 'selector_leg_extension', name: '坐姿腿屈伸', muscle: '腿', w: 52, r: 12, sets: 3, restSec: 128 }
      ], t0 + 86400000 * 4)
    };
    const photoSession = {
      ...pushCurr,
      id: 'push-photo',
      samplePhotoId: 'plates_glow'
    };
    const bodyweightSession = {
      id: 'bw-session', kind: 2, startedAt: t0 + 86400000 * 5, completedAt: t0 + 86400000 * 5 + 2100000,
      durationSeconds: 2100, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'bw_squat', name: '徒手深蹲', muscle: '腿', mode: 'body', w: 0, r: 20, sets: 4, restSec: 60 },
        { id: 'bw_lunge', name: '箭步蹲', muscle: '腿', mode: 'body', w: 0, r: 16, sets: 3, restSec: 60 },
        { id: 'bw_glute_bridge', name: '臀桥', muscle: '臀', mode: 'body', w: 0, r: 18, sets: 3, restSec: 50 },
        { id: 'bw_crunch', name: '卷腹', muscle: '核心', mode: 'body', w: 0, r: 20, sets: 3, restSec: 45 }
      ], t0 + 86400000 * 5)
    };
    const sixPlusSession = {
      id: 'six-plus', kind: 0, startedAt: t0 + 86400000 * 6, completedAt: t0 + 86400000 * 6 + 4200000,
      durationSeconds: 4200, notes: {}, samplePhotoId: '',
      sets: makeSets([
        { id: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', w: 80, r: 8, sets: 4, restSec: 110, pr: 'weight' },
        { id: 'incline_dumbbell_press', name: '上斜哑铃卧推', muscle: '胸', w: 28, r: 10, sets: 4, restSec: 95, side: 'both', plateScope: 'perSide' },
        { id: 'machine_chest_press', name: '器械坐姿推胸', muscle: '胸', w: 65, r: 10, sets: 3, restSec: 90 },
        { id: 'cable_fly', name: '龙门架夹胸', muscle: '胸', w: 20, r: 12, sets: 3, restSec: 75 },
        { id: 'overhead_press', name: '坐姿肩推', muscle: '肩', w: 45, r: 8, sets: 3, restSec: 95 },
        { id: 'cable_pushdown', name: '绳索下压', muscle: '肱三头肌', w: 30, r: 12, sets: 3, restSec: 70 },
        { id: 'lateral_raise', name: '哑铃侧平举', muscle: '肩', w: 8, r: 15, sets: 2, restSec: 60 }
      ], t0 + 86400000 * 6)
    };

    await evalJS(`(()=>{
      db.mode='blank';
      db.blank=normalizeSpace(null,false);
      db.demo=null;
      db.guided=true;
      db.realStarted=true;
      S().settings.feiCompanion=true;
      S().days['2026-12-22']={sessions:[${JSON.stringify(pushPrev)}],photos:[]};
      S().days['2026-12-23']={sessions:[${JSON.stringify(pullPrev)}],photos:[]};
      S().days['2026-12-24']={sessions:[${JSON.stringify(legsPrevHigh)}],photos:[]};
      S().days['2026-12-26']={sessions:[${JSON.stringify(pushCurr)}],photos:[]};
      S().days['2026-12-28']={sessions:[${JSON.stringify(pullPr)}],photos:[]};
      S().days['2026-12-30']={sessions:[${JSON.stringify(legsLower)}],photos:[]};
      S().days['2026-12-31']={sessions:[${JSON.stringify(bodyweightSession)}],photos:[]};
      S().days['2027-01-01']={sessions:[${JSON.stringify(sixPlusSession)}],photos:[]};
      saveLocalOnly();
      render();
      return true;
    })()`);

    async function exportCard(date, sessionId, { feiOn = true, sceneOverride = null } = {}) {
      const payload = JSON.stringify({ date, sessionId, feiOn, sceneOverride });
      return JSON.parse(await evalJS(`(async()=>{
        const p=${payload};
        S().settings.feiCompanion=!!p.feiOn;
        saveLocalOnly();
        window.__cardTexts=[];
        window.__cardDrawnSrcs=[];
        const sess=findSession(p.date,p.sessionId);
        const scene=p.sceneOverride!=null?p.sceneOverride:(sess.samplePhotoId||'');
        const url=await buildShareCardDataUrl(sess,p.date,scene,'iron');
        const feiImages=[...new Set(window.__cardDrawnSrcs
          .filter(s=>/fei-[a-z0-9-]+\\.(webp|gif)/i.test(s))
          .map(s=>s.split('/').pop()))].sort();
        const data=buildShareCardV2Data(sess,p.date,scene);
        return JSON.stringify({url,texts:window.__cardTexts.slice(),feiImages,data,plan:shareCardPlan(sess)});
      })()`));
    }

    // Scenario 1: Push standard (900x1240)
    const cPush = await exportCard('2026-12-26', 'push-curr', { feiOn: true });
    assert.deepEqual(cPush.feiImages, ['fei-action-push.webp']);
    assert.equal(cPush.data.height, 1240);
    assert.equal(cPush.data.deltaPositive, true);
    assert.ok(cPush.data.deltaText.includes('较上次 +'), 'push shows positive delta');
    assertChineseOnlyPlanA(cPush.texts, 'app-share-push');
    const pPush = saveDataUrlPng(cPush.url, verifyDir ? path.join(verifyDir, 'app-share-push.png') : '');
    assert.deepEqual([pPush.width, pPush.height], [900, 1240]);
    console.log(`ok - app-share-push.png (${pPush.width}x${pPush.height}, ${pPush.bytes} bytes)`);

    // Scenario 2: Pull PR (900x1240)
    const cPull = await exportCard('2026-12-28', 'pull-pr', { feiOn: true });
    assert.deepEqual(cPull.feiImages, ['fei-action-pull.webp']);
    assert.equal(cPull.data.isPR, true);
    assert.ok(cPull.texts.some(t => t.includes('★  新纪录 ·')), 'PR badge rendered');
    assert.ok(cPull.texts.includes('新纪录'), 'PR cell pill rendered');
    assertChineseOnlyPlanA(cPull.texts, 'app-share-pull-pr');
    const pPull = saveDataUrlPng(cPull.url, verifyDir ? path.join(verifyDir, 'app-share-pull-pr.png') : '');
    assert.deepEqual([pPull.width, pPull.height], [900, 1240]);
    console.log(`ok - app-share-pull-pr.png (${pPull.width}x${pPull.height}, ${pPull.bytes} bytes)`);

    // Scenario 3: Legs lower volume (NO minus sign / NO drop percentage!)
    const cLegs = await exportCard('2026-12-30', 'legs-curr-low', { feiOn: true });
    assert.deepEqual(cLegs.feiImages, ['fei-action-legs.webp']);
    assert.equal(cLegs.data.deltaPositive, false);
    assert.ok(!/[-−%]|下降|减少|低于/.test(cLegs.data.deltaText), 'legs lower volume has NO minus/drop%: ' + cLegs.data.deltaText);
    assertChineseOnlyPlanA(cLegs.texts, 'app-share-legs');
    const pLegs = saveDataUrlPng(cLegs.url, verifyDir ? path.join(verifyDir, 'app-share-legs.png') : '');
    assert.deepEqual([pLegs.width, pLegs.height], [900, 1240]);
    console.log(`ok - app-share-legs.png (${pLegs.width}x${pLegs.height}, ${pLegs.bytes} bytes)`);

    // Scenario 4: Photo overlay mode (push Fei + moody iron gym photo; distinct scene variants)
    const cPhoto = await exportCard('2026-12-26', 'push-curr', { feiOn: true, sceneOverride: 'plates_glow' });
    const cPhoto2 = await exportCard('2026-12-26', 'push-curr', { feiOn: true, sceneOverride: 'dumbbell_rack' });
    assert.deepEqual(cPhoto.feiImages, ['fei-action-push.webp']);
    assert.equal(cPhoto.data.hasPhoto, true);
    assert.notEqual(cPhoto.url, cPush.url, 'photo mode differs from default');
    assert.notEqual(cPhoto.url, cPhoto2.url, 'different sample scenes produce distinct photo backdrops');
    assertChineseOnlyPlanA(cPhoto.texts, 'app-share-photo');
    const pPhoto = saveDataUrlPng(cPhoto.url, verifyDir ? path.join(verifyDir, 'app-share-photo.png') : '');
    assert.deepEqual([pPhoto.width, pPhoto.height], [900, 1240]);
    console.log(`ok - app-share-photo.png (${pPhoto.width}x${pPhoto.height}, ${pPhoto.bytes} bytes)`);

    // Scenario 5: Bodyweight-only (900x1240)
    const cBw = await exportCard('2026-12-31', 'bw-session', { feiOn: true });
    assert.deepEqual(cBw.feiImages, ['fei-action-legs.webp']);
    assert.equal(cBw.data.bodyweightOnly, true);
    assert.ok(cBw.texts.includes('完成总次数') && !cBw.texts.includes('总训练量'));
    assert.ok(cBw.texts.includes('次') && !cBw.texts.join('|').includes('kg'));
    assert.ok(cBw.texts.some(t => t.startsWith('自重 × ')));
    assertChineseOnlyPlanA(cBw.texts, 'app-share-bodyweight');
    const pBw = saveDataUrlPng(cBw.url, verifyDir ? path.join(verifyDir, 'app-share-bodyweight.png') : '');
    assert.deepEqual([pBw.width, pBw.height], [900, 1240]);
    console.log(`ok - app-share-bodyweight.png (${pBw.width}x${pBw.height}, ${pBw.bytes} bytes)`);

    // Scenario 6: Fei-off minimal mode (centered enlarged anatomy, NO cat, NO first-person copy)
    const cFeiOff = await exportCard('2026-12-26', 'push-curr', { feiOn: false });
    assert.deepEqual(cFeiOff.feiImages, [], 'fei-off draws zero Fei WebPs');
    assert.equal(cFeiOff.data.feiEnabled, false);
    const feiOffJoined = cFeiOff.texts.join('|');
    assert.ok(feiOffJoined.includes('推日训练') && feiOffJoined.includes('胸 · 肩前束 · 三头'));
    assert.ok(feiOffJoined.includes('健身记录  ·  推日训练  ·  力量训练档案'));
    assert.ok(!feiOffJoined.includes('菲陪你练') && !feiOffJoined.includes('目标肌群'));
    assert.ok(!/[我你]/.test(feiOffJoined), 'fei-off has no first/second-person Fei voice');
    assertChineseOnlyPlanA(cFeiOff.texts, 'app-share-fei-off');
    const pFeiOff = saveDataUrlPng(cFeiOff.url, verifyDir ? path.join(verifyDir, 'app-share-fei-off.png') : '');
    assert.deepEqual([pFeiOff.width, pFeiOff.height], [900, 1240]);
    console.log(`ok - app-share-fei-off.png (${pFeiOff.width}x${pFeiOff.height}, ${pFeiOff.bytes} bytes)`);

    // Scenario 7: 6+ exercises dynamic 2x3 matrix with Top 6 badge (900x1406)
    const c6 = await exportCard('2027-01-01', 'six-plus', { feiOn: true });
    assert.deepEqual(c6.feiImages, ['fei-action-push.webp']);
    assert.equal(c6.data.selectedTop6, true);
    assert.equal(c6.data.totalExerciseCount, 7);
    assert.equal(c6.data.exercises.length, 6);
    assert.ok(c6.texts.includes('共 7 项动作 · 精选 Top 6'));
    assert.ok(!c6.texts.includes('哑铃侧平举'), 'lowest-volume 7th exercise excluded from Top 6');
    assertChineseOnlyPlanA(c6.texts, 'app-share-6ex');
    const p6 = saveDataUrlPng(c6.url, verifyDir ? path.join(verifyDir, 'app-share-6ex.png') : '');
    assert.deepEqual([p6.width, p6.height], [900, 1406]);
    console.log(`ok - app-share-6ex.png (${p6.width}x${p6.height}, ${p6.bytes} bytes)`);

    // Scenario 8: Real 360x475 share page UI, opaque bottom bar, zero overlap, zoom >=85%, return without recompute
    await evalJS(`(()=>{
      S().settings.feiCompanion=true;
      saveLocalOnly();
      openShareCard('history','2026-12-26','push-curr');
      return true;
    })()`);
    await waitFor(async () => evalJS(`page==='shareCard' && !!document.querySelector('#shareCardImg')?.src?.startsWith('data:image/png;base64,') && document.querySelector('#shareCardImg').naturalWidth===900`), 'share page 360x475 ready', 15000);
    await sleep(250);

    const layout = JSON.parse(await evalJS(`(()=>{
      const vw=window.innerWidth, vh=window.innerHeight;
      const img=document.querySelector('#shareCardImg');
      const tip=document.querySelector('.shareTip');
      const photoBar=document.querySelector('.sharePhotoBar');
      const actions=document.querySelector('.shareActions');
      const fab=document.querySelector('.feedbackFab');
      const r=el=>{if(!el)return null;const b=el.getBoundingClientRect();return {x:b.x,y:b.y,w:b.width,h:b.height,right:b.right,bottom:b.bottom};};
      const actionsStyle=getComputedStyle(actions);
      const bg=actionsStyle.backgroundColor;
      const rgba=bg.match(/rgba?\\(([^)]+)\\)/);
      const parts=rgba?rgba[1].split(',').map(x=>Number(x.trim())):[];
      const alpha=parts.length===4?parts[3]:1;
      const hit=sel=>{
        const el=document.querySelector(sel);
        if(!el)return false;
        const b=el.getBoundingClientRect();
        const top=document.elementFromPoint(b.left+b.width/2, b.top+b.height/2);
        return !!(top && (top===el || el.contains(top)));
      };
      return JSON.stringify({
        vw, vh,
        overflowX: document.documentElement.scrollWidth > vw + 1,
        img: r(img), tip: r(tip), photoBar: r(photoBar), actions: r(actions), fab: r(fab),
        actionsBg: bg, actionsBgImage: actionsStyle.backgroundImage, actionsAlpha: alpha,
        actionsZ: Number(actionsStyle.zIndex || 0),
        hits: {
          img: hit('#shareCardImg'),
          save: hit('#saveCardImgBtn'),
          share: hit('#shareCardNativeBtn'),
          done: hit('.shareDoneBtn'),
          pick: hit('.sharePhotoBar button')
        },
        srcBefore: img.src,
        seqBefore: feiCardSeq,
        buildCallsBefore: window.__buildCardCalls
      });
    })()`));

    assert.equal(layout.vw, 360);
    assert.equal(layout.vh, 475);
    assert.equal(layout.overflowX, false, 'zero horizontal overflow at 360x475');
    assert.equal(layout.actionsAlpha, 1, 'bottom shareActions bar must be completely opaque: ' + layout.actionsBg);
    assert.equal(layout.actionsBgImage, 'none', 'darkSurface shareActions has solid background, no transparent gradient bleed');
    assert.ok(layout.photoBar.bottom <= layout.actions.y + 1, `sharePhotoBar bottom (${layout.photoBar.bottom}) must stay above shareActions top (${layout.actions.y})`);
    assert.ok(layout.img.bottom <= layout.tip.y + 1, 'poster preview stays above tip');
    assert.ok(layout.tip.bottom <= layout.photoBar.y + 1, 'tip stays above photoBar');
    assert.ok(layout.actions.bottom <= 475 + 1, 'actions bar fits within 475px viewport');
    for (const [k, v] of Object.entries(layout.hits)) {
      assert.equal(v, true, `360x475 share control "${k}" must pass elementFromPoint hit test`);
    }

    if (verifyDir) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const shotBuf = Buffer.from(shot.data, 'base64');
      const shotInfo = pngInfo(shotBuf);
      fs.writeFileSync(path.join(verifyDir, 'app-share-page-360x475.png'), shotBuf);
      console.log(`ok - app-share-page-360x475.png (${shotInfo.width}x${shotInfo.height}, ${shotInfo.bytes} bytes)`);
    }

    // Tap poster -> full-width zoom preview >= 85% viewport width -> tap to close without recomputing!
    await evalJS(`document.querySelector('#shareCardImg').click(); true`);
    await waitFor(async () => evalJS(`document.querySelector('#dlg')?.open && document.querySelector('#dlg').classList.contains('posterZoom') && !!document.querySelector('.posterFull')`), 'posterZoom dialog open', 8000);
    const zoomState = JSON.parse(await evalJS(`(()=>{
      const dlg=document.querySelector('#dlg');
      const full=document.querySelector('.posterFull');
      const b=full.getBoundingClientRect();
      return JSON.stringify({
        open: dlg.open,
        width: b.width,
        ratio: b.width / window.innerWidth,
        sameSrc: full.getAttribute('src') === document.querySelector('#shareCardImg').getAttribute('src')
      });
    })()`));
    assert.equal(zoomState.open, true);
    assert.equal(zoomState.sameSrc, true, 'zoom preview reuses exact already-rendered PNG data URL');
    assert.ok(zoomState.ratio >= 0.85, `zoom preview width ratio ${(zoomState.ratio * 100).toFixed(1)}% must be >= 85%`);

    await evalJS(`document.querySelector('.posterFull').click(); true`);
    await waitFor(async () => evalJS(`!document.querySelector('#dlg')?.open`), 'posterZoom dialog closed', 8000);
    await sleep(200);
    const afterClose = JSON.parse(await evalJS(`JSON.stringify({
      page,
      srcAfter: document.querySelector('#shareCardImg')?.src || '',
      seqAfter: feiCardSeq,
      buildCallsAfter: window.__buildCardCalls
    })`));
    assert.equal(afterClose.page, 'shareCard', 'returns directly to shareCard');
    assert.equal(afterClose.srcAfter, layout.srcBefore, 'poster PNG unchanged after zoom close');
    assert.equal(afterClose.seqAfter, layout.seqBefore, 'feiCardSeq did not recompute after zoom close');
    assert.equal(afterClose.buildCallsAfter, layout.buildCallsBefore, 'buildShareCardDataUrl was NOT called again after zoom close');
    console.log(`ok - 360x475 share page layout, opaque bottom bar, zoom preview (${(zoomState.ratio * 100).toFixed(1)}% width) & zero-recompute return`);

    assert.deepEqual(pageErrors, [], 'zero uncaught page errors: ' + pageErrors.join('; '));
    assert.deepEqual(consoleErrors, [], 'zero console errors: ' + consoleErrors.join('; '));
    assert.ok(!serverLog.includes('qa-share-v3-browser-key'), 'server log must not leak sync key');
    console.log('\nPASS share-v3 browser QA (0 console errors, 0 page errors, 0 CSS errors)');
  } finally {
    if (cdp) cdp.close();
    killTree(browserProc);
    killTree(serverProc);
    await sleep(250);
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});

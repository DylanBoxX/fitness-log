import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const evidenceDir = process.env.SHARE_CARD_EVIDENCE_DIR || path.join(repoRoot, 'qa', 'share', 'evidence');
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

function startStaticServer() {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif'
  };
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'preview/index.html';
      const filePath = path.resolve(repoRoot, rel);
      if (!filePath.startsWith(path.resolve(repoRoot))) {
        res.writeHead(403); res.end('forbidden'); return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      const body = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': types[path.extname(filePath)] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      });
      res.end(body);
    } catch (err) {
      res.writeHead(500); res.end(String(err && err.message || err));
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
    await sleep(100);
  }
  throw new Error('Timed out waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''));
}

function pngInfo(buf) {
  assert.ok(buf.length > 24, 'PNG too small');
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'PNG signature');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

function savePngDataUrl(dataUrl, filename) {
  const match = /^data:image\/png;base64,(.+)$/.exec(dataUrl);
  assert.ok(match, 'share card data URL should be a PNG');
  const buf = Buffer.from(match[1], 'base64');
  const info = pngInfo(buf);
  fs.writeFileSync(path.join(evidenceDir, filename), buf);
  return info;
}

const fewSession = {
  id: 'share-few', kind: 0, startedAt: 1000, completedAt: 601000, durationSeconds: 600,
  notes: {}, samplePhotoId: '',
  sets: [
    { id: 'few-w1', exerciseId: 'plate_iso_shoulder_press', name: '左右独立挂片坐姿推肩机', muscle: '肩', mode: 'plateSide', w: 10, r: 10, warmup: true, side: 'both', plateScope: 'perSide' },
    { id: 'few-1', exerciseId: 'plate_iso_shoulder_press', name: '左右独立挂片坐姿推肩机', muscle: '肩', mode: 'plateSide', w: 15, r: 10, side: 'both', plateScope: 'perSide' },
    { id: 'few-2', exerciseId: 'plate_iso_shoulder_press', name: '左右独立挂片坐姿推肩机', muscle: '肩', mode: 'plateSide', w: 30, r: 10, side: 'total', plateScope: 'total' },
    { id: 'few-3', exerciseId: 'plate_iso_shoulder_press', name: '左右独立挂片坐姿推肩机', muscle: '肩', mode: 'plateSide', w: 30, r: 8, side: 'total', plateScope: 'total' },
    { id: 'few-4', exerciseId: 'plate_iso_shoulder_press', name: '左右独立挂片坐姿推肩机', muscle: '肩', mode: 'plateSide', w: 15, r: 10, side: 'left' },
    { id: 'few-5', exerciseId: 'cable_pushdown', name: '绳索下压', muscle: '肱三头肌', mode: 'raw', w: 15.9, lb: 35, loadUnit: 'lb', r: 12 },
    { id: 'few-6', exerciseId: 'cable_pushdown', name: '绳索下压', muscle: '肱三头肌', mode: 'raw', w: 15.9, lb: 35, loadUnit: 'lb', r: 12 },
    { id: 'few-7', exerciseId: 'cable_pushdown', name: '绳索下压', muscle: '肱三头肌', mode: 'raw', w: 18.1, lb: 40, loadUnit: 'lb', r: 10 }
  ]
};

const manyNames = [
  ['barbell_back_squat', '杠铃深蹲'],
  ['dumbbell_rdl', '哑铃罗马尼亚硬拉'],
  ['selector_leg_extension', '插销腿屈伸'],
  ['selector_leg_curl', '插销腿弯举'],
  ['barbell_hip_thrust', '杠铃臀推'],
  ['plate_calf_raise', '挂片站姿提踵'],
  ['dumbbell_lunge', '哑铃弓步'],
  ['smith_squat', '史密斯深蹲'],
  ['leg_press_plate', '腿举'],
  ['cable_kickback', '绳索后踢'],
  ['dumbbell_sumo_squat', '哑铃相扑深蹲'],
  ['crunch', '卷腹']
];
const manySets = [];
manyNames.forEach(([id, name], idx) => {
  manySets.push({ id: `many-${idx}-w`, exerciseId: id, name, muscle: '腿', mode: 'raw', w: 20 + idx * 2.5, r: 10, warmup: true });
  manySets.push({ id: `many-${idx}-1`, exerciseId: id, name, muscle: '腿', mode: 'raw', w: 60 + idx * 5, r: 8 });
  manySets.push({ id: `many-${idx}-2`, exerciseId: id, name, muscle: '腿', mode: 'raw', w: 60 + idx * 5, r: 8 });
  manySets.push({ id: `many-${idx}-3`, exerciseId: id, name, muscle: '腿', mode: 'raw', w: 62.5 + idx * 5, r: 6 });
  if (idx === 1) {
    manySets.push({ id: `many-${idx}-lb`, exerciseId: id, name, muscle: '腿', mode: 'raw', w: 22.7, lb: 50, loadUnit: 'lb', r: 10 });
  }
});
const manySession = {
  id: 'share-many', kind: 2, startedAt: 1000, completedAt: 3601000, durationSeconds: 3600,
  notes: {}, samplePhotoId: 'plates_glow', sets: manySets
};

const pullSession = {
  id: 'share-pull', kind: 1, startedAt: 1000, completedAt: 601000, durationSeconds: 600,
  notes: {}, samplePhotoId: '',
  sets: [
    { id: 'pull-1', exerciseId: 'selector_lat_pulldown', name: '插销高位下拉', muscle: '背', mode: 'raw', w: 45.5, pin: { level: 7, kg: 45.5, lb: 100 }, r: 10 },
    { id: 'pull-2', exerciseId: 'selector_lat_pulldown', name: '插销高位下拉', muscle: '背', mode: 'raw', w: 45.5, pin: { level: 7, kg: 45.5, lb: 100 }, r: 10 },
    { id: 'pull-3', exerciseId: 'plate_row', name: '挂片划船机', muscle: '背', mode: 'plateSide', w: 20, r: 10, warmup: true, side: 'both', plateScope: 'perSide' },
    { id: 'pull-4', exerciseId: 'plate_row', name: '挂片划船机', muscle: '背', mode: 'plateSide', w: 25, r: 10, side: 'both', plateScope: 'perSide' }
  ]
};

async function main() {
  const httpServer = await startStaticServer();
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-share-card-edge-'));
  const browser = spawn(browserPath, [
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

  let cdp;
  const logs = [];
  try {
    const version = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      return res.ok ? res.json() : null;
    }, 'browser debug endpoint', 20000);
    assert.ok(version.webSocketDebuggerUrl, 'browser debugger url');
    const list = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const pages = await res.json();
      return pages.find(p => p.type === 'page');
    }, 'browser page target', 10000);
    cdp = await CDP.connect(list.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const evalJS = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) {
        const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed';
        throw new Error(desc + '\n' + expression.slice(0, 300));
      }
      return res.result.value;
    };
    const setViewport = async (width, height) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 2, mobile: true, screenWidth: width, screenHeight: height
      });
      await sleep(120);
    };
    const screenshot = async (filename, scrollTo = 0, fullPage = false) => {
      await evalJS(`window.scrollTo(0, ${scrollTo}); true`);
      await sleep(80);
      let clip;
      if (fullPage) {
        const metrics = await cdp.send('Page.getLayoutMetrics');
        const size = metrics.cssContentSize || metrics.contentSize;
        clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
      }
      const params = { format: 'png', fromSurface: true };
      if (clip) { params.clip = clip; params.captureBeyondViewport = true; }
      const shot = await cdp.send('Page.captureScreenshot', params);
      const buf = Buffer.from(shot.data, 'base64');
      fs.writeFileSync(path.join(evidenceDir, filename), buf);
      return buf.length;
    };

    await setViewport(390, 844);
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpServer.port}/preview/index.html?preview=private` });
    await waitFor(async () => {
      try {
        return await evalJS(`document.readyState==='complete' && typeof openShareCard==='function' && typeof shareCardPlan==='function'`);
      } catch { return false; }
    }, 'app boot', 15000);
    await evalJS(`window.addEventListener('error',e=>{window.__pageErrors=(window.__pageErrors||[]).concat(String(e.message||e.error))}); true`);
    await evalJS(`window.__cardTexts=[];(()=>{const proto=CanvasRenderingContext2D.prototype,orig=proto.fillText;proto.fillText=function(text,x,y){window.__cardTexts.push(String(text));return orig.apply(this,arguments)}})();true`);

    const openScenario = async (sess, date = '2026-12-20') => {
      const payload = JSON.stringify({ sess, date });
      const state = await evalJS(`(()=>{
        const p=${payload};
        db.mode='blank';
        db.blank=normalizeSpace(null,false);
        db.demo=null;
        db.guided=true;
        db.realStarted=true;
        S().days[p.date]={sessions:[p.sess],photos:[]};
        selected=p.date;
        saveLocalOnly();
        window.__cardTexts=[];
        openShareCard('history',p.date,p.sess.id);
        return {page,hasShare:!!shareState};
      })()`);
      assert.deepEqual(state, { page: 'shareCard', hasShare: true });
      await waitFor(() => evalJS(`(()=>{
        const img=document.querySelector('#shareCardImg');
        return !!(img&&img.complete&&img.naturalWidth>0&&shareState&&shareState.dataUrl);
      })()`), 'share card image render', 12000);
      const info = JSON.parse(await evalJS(`(()=>{
        const img=document.querySelector('#shareCardImg');
        const sess=findSession(shareState.date,shareState.sessionId);
        const plan=shareCardPlan(sess);
        const metrics=shareCardMetrics(sess);
        return JSON.stringify({
          dataUrl:shareState.dataUrl,
          previewMatchesExport:img.getAttribute('src')===shareState.dataUrl,
          naturalWidth:img.naturalWidth,
          naturalHeight:img.naturalHeight,
          plan:{height:plan.height,empty:plan.empty,count:plan.exercises.length,rows:plan.rows,total:plan.totalExerciseCount,top6:plan.selectedTop6,matrixTop:plan.matrixTop,
            exercises:plan.exercises.map(ex=>({id:ex.id,name:ex.name,warmupCount:ex.warmupCount,formalCount:ex.formalCount,avgWeight:ex.avgWeight,avgWeightUnit:ex.avgWeightUnit,avgReps:ex.avgReps,scopeLabel:ex.scopeLabel,formalVolume:ex.formalVolume,formalReps:ex.formalReps,isPR:ex.isPR}))},
          metrics:{setCount:metrics.setCount,warmupSets:metrics.warmupSets,totalVolume:metrics.totalVolume},
          texts:[...new Set(window.__cardTexts)],
          errors:window.__pageErrors||[]
        });
      })()`));
      return info;
    };

    const mobileGeometry = async (width) => {
      await setViewport(width, width === 360 ? 800 : 844);
      await evalJS(`window.scrollTo(0,0); true`);
      await sleep(120);
      return JSON.parse(await evalJS(`(()=>{
        const img=document.querySelector('#shareCardImg');
        const rect=img.getBoundingClientRect();
        const save=document.querySelector('#saveCardImgBtn').getBoundingClientRect();
        const share=document.querySelector('#shareCardNativeBtn').getBoundingClientRect();
        const style=getComputedStyle(img);
        return JSON.stringify({
          innerWidth:window.innerWidth,
          scrollWidth:document.documentElement.scrollWidth,
          imgWidth:rect.width,imgHeight:rect.height,imgTop:rect.top,
          naturalWidth:img.naturalWidth,naturalHeight:img.naturalHeight,
          previewMatchesExport:img.getAttribute('src')===shareState.dataUrl,
          maxHeight:style.maxHeight,
          saveVisible:save.width>0&&save.height>=44&&save.left>=0&&save.right<=window.innerWidth+0.5,
          shareVisible:share.width>0&&share.height>=44&&share.left>=0&&share.right<=window.innerWidth+0.5,
          tip:document.querySelector('.shareTip')?.textContent||'',
          photoBar:document.querySelector('.sharePhotoBar')?.textContent||''
        });
      })()`));
    };

    // Scenario 1: few actions, mixed warmup/formal, old per-side kg, total kg, single-side, lb; default base.
    const few = await openScenario(fewSession);
    assert.equal(few.errors.length, 0, 'no page errors');
    assert.equal(few.naturalWidth, 900);
    assert.equal(few.naturalHeight, few.plan.height);
    assert.equal(few.plan.height, 1074, '1-2 exercises use 1074 Plan A height');
    assert.equal(few.naturalHeight, 1074);
    assert.equal(few.plan.count, 2);
    assert.equal(few.plan.top6, false);
    assert.equal(few.plan.matrixTop, 828);
    assert.equal(few.previewMatchesExport, true, 'mobile preview must use the exact exported PNG data URL');
    assert.equal(few.metrics.setCount, 7);
    assert.equal(few.metrics.warmupSets, 1);
    assert.deepEqual(few.plan.exercises.map(ex => [ex.id, ex.formalCount, ex.warmupCount, ex.avgWeight, ex.avgWeightUnit, ex.avgReps, ex.scopeLabel]), [
      ['plate_iso_shoulder_press', 4, 1, null, null, 9.5, '单侧/总重'],
      ['cable_pushdown', 3, 0, 36.67, 'lb', 11.33, '']
    ]);
    assert.equal(few.plan.exercises.every(ex => typeof ex.formalVolume === 'number' && typeof ex.formalReps === 'number' && ex.isPR === false), true);
    const fewJoined = few.texts.join('|');
    assert.ok(fewJoined.includes('平均 9.5 次 · 4 组'), 'mixed scope cell falls back to average reps × sets');
    assert.ok(fewJoined.includes('36.67 lb × 11.33'), 'weighted cell shows average load × average reps');
    assert.ok(fewJoined.includes('健身记录  ·  推日'), 'Plan A header');
    assert.ok(fewJoined.includes('目标肌群') && fewJoined.includes('胸 · 肩前束 · 三头'));
    assert.ok(fewJoined.includes('健身记录  ·  推日训练  ·  菲陪你练'), 'Plan A footer');
    assert.ok(!fewJoined.includes('× 10 次') && !fewJoined.includes('× 12 次'), 'real poster must not show per-set rows');
    for (const label of ['总训练量','正式组数','训练时长','平均组休','动作战绩明细','目标肌群']) assert.ok(fewJoined.includes(label), 'real poster label ' + label);
    for (const legacy of ['TOTAL VOLUME','AVG REST','EDITORIAL POSTER','SESSION','NO.','01 SETS','02 TIME','03 AVG REST','CALIBRATED','完成组数','平均休息','平均重量','平均次数','练后海报']) assert.ok(!fewJoined.includes(legacy), 'real poster must not keep ' + legacy);
    const fewPng = savePngDataUrl(few.dataUrl, 'share-few-push-default.png');
    assert.deepEqual({ width: fewPng.width, height: fewPng.height }, { width: 900, height: few.naturalHeight });
    console.log('ok - few actions PNG 900x' + fewPng.height + ' (' + fewPng.bytes + ' bytes)');

    for (const width of [360, 390]) {
      const geo = await mobileGeometry(width);
      assert.equal(geo.innerWidth, width);
      assert.ok(geo.scrollWidth <= width, 'no horizontal overflow at ' + width);
      assert.ok(geo.imgWidth <= width && geo.imgWidth >= width - 40, 'poster uses mobile width at ' + width + ': ' + geo.imgWidth);
      assert.equal(geo.maxHeight, 'none');
      assert.equal(geo.previewMatchesExport, true, 'preview image stays identical to exported PNG at ' + width);
      assert.ok(Math.abs(geo.imgHeight / geo.imgWidth - geo.naturalHeight / geo.naturalWidth) < 0.01, 'poster aspect ratio preserved');
      assert.ok(geo.saveVisible, 'save button visible at ' + width);
      assert.ok(geo.shareVisible, 'share button visible at ' + width);
      assert.ok(!geo.tip.includes('900 宽') && !geo.tip.includes('Canvas'), 'AC3.5: no dev copy in share tip');
      assert.ok(geo.tip.includes('高清运动杂志海报已生成'));
      const bytes = await screenshot(`mobile-${width}-few-default.png`);
      assert.ok(bytes > 1000);
      console.log(`ok - ${width}px mobile preview few/default (${Math.round(geo.imgWidth)}x${Math.round(geo.imgHeight)} CSS px screenshot)`);
    }

    // Save/share interactions on actual share page.
    await evalJS(`window.__downloads=[]; window.__origAnchorClick=HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click=function(){window.__downloads.push({download:this.download,rel:this.rel,href:String(this.href).slice(0,24)});}; true`);
    await evalJS(`document.querySelector('#saveCardImgBtn').click(); true`);
    await waitFor(() => evalJS(`window.__downloads.length>0`), 'save image download trigger', 5000);
    const saveState = JSON.parse(await evalJS(`JSON.stringify({downloads:window.__downloads,status:shareState.statusNote})`));
    await evalJS(`HTMLAnchorElement.prototype.click=window.__origAnchorClick; true`);
    assert.equal(saveState.downloads[0].download, '健身记录-推日-2026-12-20.png');
    assert.ok(saveState.downloads[0].href.startsWith('blob:'));
    assert.ok(saveState.status.includes('已保存 PNG 图片') || saveState.status.includes('已触发保存'));
    console.log('ok - save image button triggers PNG download with expected filename');

    await evalJS(`document.querySelector('#shareCardNativeBtn').click(); true`);
    await sleep(250);
    const shareState = JSON.parse(await evalJS(`JSON.stringify({status:shareState.statusNote,hasSave:!!document.querySelector('#saveCardImgBtn'),hasShare:!!document.querySelector('#shareCardNativeBtn')})`));
    assert.ok(shareState.hasSave && shareState.hasShare);
    assert.ok(shareState.status.includes('请点击左侧「保存图片」') || shareState.status.includes('已唤起系统分享') || shareState.status.includes('已取消分享'));
    console.log('ok - share button invokes share/fallback state');

    // Scenario 2: pull default base + pin + legacy per-side plate.
    const pull = await openScenario(pullSession);
    assert.equal(pull.errors.length, 0);
    assert.equal(pull.naturalWidth, 900);
    assert.equal(pull.naturalHeight, pull.plan.height);
    assert.equal(pull.plan.height, 1074);
    assert.ok(pull.texts.join('|').includes('健身记录  ·  拉日训练  ·  菲陪你练'));
    assert.ok(pull.texts.join('|').includes('45.5 kg × 10'));
    const pullPng = savePngDataUrl(pull.dataUrl, 'share-pull-default.png');
    assert.equal(pullPng.height, pull.naturalHeight);
    await setViewport(360, 800);
    await screenshot('mobile-360-pull-default.png');
    console.log('ok - pull default PNG 900x' + pullPng.height);

    // Scenario 3: many exercises + photo, height extends to fit all rows; mobile 360/390 keep full width.
    const many = await openScenario(manySession);
    assert.equal(many.errors.length, 0);
    assert.equal(many.naturalWidth, 900);
    assert.equal(many.naturalHeight, many.plan.height);
    assert.equal(many.plan.height, 1406, '7+ exercises clamp to 1406 Plan A height');
    assert.equal(many.naturalHeight, 1406);
    assert.equal(many.plan.count, 6, 'Top 6 visible cells');
    assert.equal(many.plan.total, 12);
    assert.equal(many.plan.top6, true);
    assert.equal(many.plan.rows, 6);
    assert.equal(many.plan.exercises.every(ex => ex.avgWeight != null && ex.avgReps != null && ex.formalCount >= 3 && ex.warmupCount === 1), true);
    assert.equal(many.plan.exercises[1].formalCount, 3);
    assert.equal(many.plan.exercises[1].avgWeightUnit, 'kg');
    assert.deepEqual(many.plan.exercises.map(ex => ex.id), ['crunch', 'dumbbell_sumo_squat', 'cable_kickback', 'leg_press_plate', 'smith_squat', 'dumbbell_lunge'], 'Top 6 sorted by formal volume');
    const manyJoined = many.texts.join('|');
    assert.ok(manyJoined.includes('共 12 项动作 · 精选 Top 6'));
    assert.ok(manyJoined.includes('动作战绩明细'));
    assert.ok(manyJoined.includes('健身记录  ·  腿日训练  ·  菲陪你练'));
    assert.ok(!manyJoined.includes('PUSH') && !manyJoined.includes('PULL') && !manyJoined.includes('LEGS'));
    const manyPng = savePngDataUrl(many.dataUrl, 'share-many-legs-photo.png');
    assert.deepEqual({ width: manyPng.width, height: manyPng.height }, { width: 900, height: many.naturalHeight });
    console.log('ok - many actions + photo PNG 900x' + manyPng.height + ' (' + manyPng.bytes + ' bytes)');

    for (const width of [360, 390]) {
      const geo = await mobileGeometry(width);
      assert.equal(geo.innerWidth, width);
      assert.ok(geo.scrollWidth <= width, 'no horizontal overflow many at ' + width);
      assert.ok(geo.imgWidth <= width && geo.imgWidth >= width - 40, 'poster uses mobile width many at ' + width + ': ' + geo.imgWidth);
      assert.equal(geo.maxHeight, 'none');
      assert.equal(geo.previewMatchesExport, true, 'long preview image stays identical to exported PNG at ' + width);
      assert.ok(Math.abs(geo.imgHeight / geo.imgWidth - geo.naturalHeight / geo.naturalWidth) < 0.01, 'many poster aspect ratio preserved');
      assert.ok(geo.photoBar.includes('已叠加练后照片'));
      assert.ok(geo.saveVisible && geo.shareVisible);
      const bytes = await screenshot(`mobile-${width}-many-legs-photo.png`);
      assert.ok(bytes > 1000);
      console.log(`ok - ${width}px mobile preview many/photo (${Math.round(geo.imgWidth)}x${Math.round(geo.imgHeight)} CSS px screenshot)`);
    }

    // Full-page screenshots for visual review of the share sheet at 390.
    await setViewport(390, 844);
    await screenshot('mobile-390-many-legs-photo-full.png', 0, true);

    // Scenario 4: same-day multiple sessions; selected earlier session has a long idle draft before first set and a long finish tail.
    const durationBase = Date.UTC(2026, 11, 21, 10, 0, 0);
    const durationState = await evalJS(`(()=>{
      const base=${durationBase};
      const mkSet=(id,loggedAt,restSec)=>({id,exerciseId:'selector_lat_pulldown',name:'插销高位下拉',muscle:'背',mode:'raw',w:40,r:10,loggedAt,
        rest:{startedAt:loggedAt,plannedSeconds:restSec,addedSeconds:0,actualSeconds:restSec,skipped:false,reason:'natural',endedAt:loggedAt+restSec*1000}});
      const first=base+90*60000,second=first+20*60000,third=second+30*60000;
      const a={id:'duration-a',kind:1,backfill:false,startedAt:base,completedAt:third+120*60000,durationSeconds:99999,
        sets:[mkSet('da1',first,90),mkSet('da2',second,90),mkSet('da3',third,60)],notes:{},samplePhotoId:''};
      const bBase=base+4*3600000;
      const b={id:'duration-b',kind:1,backfill:false,startedAt:bBase,completedAt:bBase+15*60000,durationSeconds:999,
        sets:[mkSet('db1',bBase+60000,60),mkSet('db2',bBase+10*60000,60)],notes:{},samplePhotoId:''};
      db.mode='blank';db.blank=normalizeSpace(null,false);db.demo=null;db.guided=true;db.realStarted=true;
      S().days['2026-12-21']={sessions:[a,b],photos:[]};
      selected='2026-12-21';saveLocalOnly();
      window.__cardTexts=[];
      openShareCard('history','2026-12-21','duration-a');
      return {page,shareId:shareState?.sessionId};
    })()`);
    assert.deepEqual(durationState, { page: 'shareCard', shareId: 'duration-a' });
    await waitFor(() => evalJS(`(()=>{
      const img=document.querySelector('#shareCardImg');
      return !!(img&&img.complete&&img.naturalWidth>0&&shareState&&shareState.dataUrl);
    })()`), 'duration share card image render', 12000);
    const durInfo = JSON.parse(await evalJS(`(()=>{
      const img=document.querySelector('#shareCardImg');
      const sess=findSession(shareState.date,shareState.sessionId);
      const metrics=shareCardMetrics(sess),summary=sessionMetrics(sess);
      return JSON.stringify({
        dataUrl:shareState.dataUrl,previewMatchesExport:img.getAttribute('src')===shareState.dataUrl,
        naturalWidth:img.naturalWidth,naturalHeight:img.naturalHeight,
        selectedId:sess.id,daySessions:sessions('2026-12-21').map(s=>s.id),
        metrics:metrics.durationSeconds,summary:summary.durationSeconds,
        texts:[...new Set(window.__cardTexts)],errors:window.__pageErrors||[]
      });
    })()`));
    assert.equal(durInfo.errors.length, 0);
    assert.equal(durInfo.selectedId, 'duration-a');
    assert.deepEqual(durInfo.daySessions, ['duration-a', 'duration-b']);
    assert.equal(durInfo.metrics, 3060);
    assert.equal(durInfo.summary, 3060);
    assert.equal(durInfo.previewMatchesExport, true);
    assert.ok(durInfo.texts.includes('51 分钟'), 'real canvas should draw active duration');
    assert.ok(durInfo.texts.join('|').includes('40 kg × 10'));
    assert.ok(durInfo.texts.join('|').includes('健身记录  ·  拉日训练  ·  菲陪你练'));
    assert.equal(durInfo.naturalHeight, 1074, 'single exercise uses 1074 Plan A height');
    assert.equal(durInfo.texts.some(t => /PUSH|PULL|LEGS|REST/.test(String(t))), false, 'Plan A poster has no English split watermark');
    for (const label of ['总训练量','正式组数','训练时长','平均组休','动作战绩明细','目标肌群']) assert.ok(durInfo.texts.join('|').includes(label), 'real poster label ' + label);
    for (const legacy of ['完成组数','平均休息','平均重量','平均次数','练后海报']) assert.ok(!durInfo.texts.join('|').includes(legacy), 'real poster drops legacy label ' + legacy);
    assert.ok(!durInfo.texts.join('|').includes('4小时') && !durInfo.texts.join('|').includes('27小时') && !durInfo.texts.includes('10 分钟'), 'selected poster must not draw wrong-session or stale-wall-clock duration');
    const durationPng = savePngDataUrl(durInfo.dataUrl, 'share-same-day-selected-duration.png');
    assert.deepEqual({ width: durationPng.width, height: durationPng.height }, { width: 900, height: durInfo.naturalHeight });
    assert.ok(durationPng.bytes > 50000);
    console.log('ok - same-day selected session real PNG 900x' + durationPng.height + ' draws 51 分钟 (' + durationPng.bytes + ' bytes)');

    console.log('\nAll real-browser share card checks passed. Evidence: ' + evidenceDir);
  } catch (err) {
    if (logs.length) console.error(logs.join('\n'));
    throw err;
  } finally {
    if (cdp) cdp.close();
    try { browser.kill(); } catch {}
    httpServer.server.close();
    await sleep(200);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

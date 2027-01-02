import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const end = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

function readEnvKey(envFile) {
  const text = fs.readFileSync(envFile, 'utf8');
  const line = text.split(/\r?\n/).find((l) => /^\s*SYNC_ACCESS_KEY\s*=/.test(l));
  assert.ok(line, 'SYNC_ACCESS_KEY missing from temp server env');
  return line.slice(line.indexOf('=') + 1).trim();
}

async function startTempServer(dataDir) {
  await fsp.mkdir(dataDir, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const envFile = path.join(dataDir, 'server.env');
  const child = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ORCA_WEBHOOK_URL: '',
      WORKOUT_DONE_WEBHOOK_URL: '',
      SYNC_ACCESS_KEY: '',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      ENV_FILE: envFile,
      SNAPSHOT_SOURCE_FILE: path.join(dataDir, 'sync-state.json'),
      DESKTOP_SANDBOX_DIR: path.join(dataDir, 'desktop-sandbox'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let logs = '';
  child.stdout.on('data', (c) => (logs += c.toString('utf8')));
  child.stderr.on('data', (c) => (logs += c.toString('utf8')));
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`server exited (${child.exitCode}): ${logs}`);
    try {
      const r = await fetch(`${base}/api/health`);
      return r.ok;
    } catch {
      return false;
    }
  }, 'temp server health', 15000);
  return {
    base,
    key: readEnvKey(envFile),
    async stop() {
      if (child.exitCode !== null) return;
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await Promise.race([exited, sleep(2000)]);
    },
  };
}

class MemoryStorage {
  constructor(initial = {}) {
    this.map = new Map(Object.entries(initial));
  }
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    this.map.set(String(k), String(v));
  }
  removeItem(k) {
    this.map.delete(String(k));
  }
}

function makeEl(id) {
  return {
    id,
    innerHTML: '',
    textContent: '',
    className: '',
    value: '',
    open: false,
    hidden: false,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {},
    removeEventListener() {},
    close() { this.open = false; },
    showModal() { this.open = true; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
    select() {},
    setAttribute() {},
    removeAttribute() {},
    getAttribute() { return null; },
    append() {},
    remove() {},
    click() {},
  };
}

function createAppVm(storage = new MemoryStorage()) {
  const html = fs.readFileSync(path.join(repoRoot, 'preview', 'index.html'), 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, 'preview/index.html inline script');
  const marker = 'feiBindInteractive();render();initFeedbackFab();initSelfHostSync();';
  const idx = scriptMatch[1].indexOf(marker);
  assert.ok(idx > 0, 'bootstrap marker found');
  const coreScript = scriptMatch[1].slice(0, idx);
  const els = new Map();
  const getEl = (sel) => {
    if (!els.has(sel)) els.set(sel, makeEl(sel));
    return els.get(sel);
  };
  const document = {
    visibilityState: 'visible',
    body: makeEl('body'),
    querySelector: getEl,
    querySelectorAll: () => [],
    getElementById: (id) => getEl('#' + id),
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
    removeEventListener() {},
    execCommand() { return true; },
  };
  const location = {
    search: '?preview=private',
    pathname: '/preview/index.html',
    href: 'http://localhost/preview/index.html?preview=private',
    protocol: 'http:',
    hostname: 'localhost',
    origin: 'http://localhost',
  };
  const window = {
    __FITNESS_SELFHOST_ONLY__: false,
    innerWidth: 360,
    innerHeight: 475,
    scrollY: 0,
    scrollTo() {},
    addEventListener() {},
    removeEventListener() {},
    isSecureContext: true,
  };
  window.window = window;
  window.self = window;
  window.top = window;
  const ctxObj = {
    console,
    document,
    window,
    location,
    localStorage: storage,
    navigator: { onLine: true, userAgent: 'node-qa' },
    crypto: crypto.webcrypto || crypto,
    structuredClone: globalThis.structuredClone,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', getPropertyValue: () => '' }),
    fetch: async () => { throw new Error('network disabled'); },
    AbortController,
    Blob,
    File: undefined,
    Image: class {},
  };
  ctxObj.globalThis = ctxObj;
  const ctx = vm.createContext(ctxObj);
  vm.runInContext(coreScript, ctx, { filename: 'preview/index.html' });
  vm.runInContext('render=()=>{};refreshLogButton=()=>{};', ctx);
  return { ctx, storage, html };
}

const json = (ctx, expr) => JSON.parse(JSON.stringify(vm.runInContext(expr, ctx)));
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('1. 变焦 0.6x 夹取算法 (clampTargetZoom)', () => {
  const { ctx } = createAppVm();
  const r = json(ctx, `({
    wide05: clampTargetZoom({ zoom: { min: 0.5, max: 10, step: 0.1 } }, 0.6),
    wide06: clampTargetZoom({ zoom: { min: 0.6, max: 8, step: 0.1 } }, 0.6),
    wide07: clampTargetZoom({ zoom: { min: 0.7, max: 5, step: 0.1 } }, 0.6),
    mainOnly: clampTargetZoom({ zoom: { min: 1.0, max: 8.0, step: 0.1 } }, 0.6),
    missing: clampTargetZoom({}, 0.6),
    preset1x: clampTargetZoom({ zoom: { min: 0.5, max: 10, step: 0.1 } }, 1.0)
  })`);
  assert.equal(r.wide05.supported, true);
  assert.equal(r.wide05.canWide, true);
  assert.equal(r.wide05.value, 0.6);
  assert.equal(r.wide06.value, 0.6);
  assert.equal(r.wide07.canWide, true);
  assert.equal(r.wide07.value, 0.7, 'clamps to min when min > 0.6');
  assert.equal(r.mainOnly.supported, true);
  assert.equal(r.mainOnly.canWide, false);
  assert.equal(r.mainOnly.value, 1);
  assert.equal(r.missing.supported, false);
  assert.equal(r.missing.canWide, false);
  assert.equal(r.preset1x.value, 1);
});

test('2. 多颗后置物理镜头优先级、过滤前置与 localStorage 记忆覆盖', () => {
  const { ctx } = createAppVm();
  const r = json(ctx, `(()=>{
    const explicitDevices = [
      { kind: 'audioinput', deviceId: 'mic-1', label: 'Default Mic' },
      { kind: 'videoinput', deviceId: 'front-1', label: 'camera2 1, facing front' },
      { kind: 'videoinput', deviceId: 'main-0', label: 'camera2 0, facing back' },
      { kind: 'videoinput', deviceId: 'tele-3', label: 'Back Telephoto Camera' },
      { kind: 'videoinput', deviceId: 'uw-2', label: 'Back Ultra Wide 0.6x' }
    ];
    const rExplicit = rankRearCameraDevices(explicitDevices, '');

    const androidMulti = [
      { kind: 'videoinput', deviceId: 'f1', label: 'camera2 1, facing front' },
      { kind: 'videoinput', deviceId: 'b0', label: 'camera2 0, facing back' },
      { kind: 'videoinput', deviceId: 'b2', label: 'camera2 2, facing back' }
    ];
    const rAndroid = rankRearCameraDevices(androidMulti, '');
    const rSaved = rankRearCameraDevices(androidMulti, 'b0');

    saveInAppCameraPref({ deviceId: 'uw-2', zoomPreset: 0.6 });
    const loaded = loadSavedInAppCameraPref();

    return { rExplicit, rAndroid, rSaved, loaded };
  })()`);
  assert.equal(r.rExplicit.rearDevices.length, 3, 'front camera and audioinput excluded');
  assert.equal(r.rExplicit.preferredDevice.deviceId, 'uw-2', 'explicit ultra-wide ranked first');
  assert.equal(r.rExplicit.hasExplicitUltraWide, true);
  assert.equal(r.rAndroid.preferredDevice.deviceId, 'b2', 'Chrome Android camera2 2 prioritized over main camera2 0');
  assert.equal(r.rAndroid.hasMultipleRear, true);
  assert.equal(r.rSaved.preferredDevice.deviceId, 'b0', 'saved manual lens selection overrides default rank');
  assert.equal(r.rSaved.usedSavedPreference, true);
  assert.equal(r.loaded.deviceId, 'uw-2');
  assert.equal(r.loaded.zoomPreset, 0.6);
});

test('3. MediaRecorder 低规格码率 (1.35Mbps)、MIME 降级、竖屏 720p 约束与 30 秒体积估算', () => {
  const { ctx } = createAppVm();
  const r = json(ctx, `(()=>{
    const mp4 = selectRecorderMimeType(t => t === 'video/mp4;codecs=avc1.42E01E,mp4a.40.2' || t === 'video/webm');
    const vp9 = selectRecorderMimeType(t => t === 'video/webm;codecs=vp9,opus' || t === 'video/webm;codecs=vp8');
    const vp8 = selectRecorderMimeType(t => t === 'video/webm;codecs=vp8');
    const webm = selectRecorderMimeType(t => t === 'video/webm');
    const none = selectRecorderMimeType(() => false);
    const optsMp4 = buildRecorderOptions(mp4);
    const optsVp8 = buildRecorderOptions(vp8);
    const cons = buildCameraConstraints({ deviceId: 'uw-2', relaxed: false, withAudio: true });
    const est30s = estimateRecordedBytes(30000, 0);
    return { mp4, vp9, vp8, webm, none, optsMp4, optsVp8, cons, est30s };
  })()`);
  assert.equal(r.mp4.baseMime, 'video/mp4');
  assert.equal(r.mp4.ext, '.mp4');
  assert.equal(r.vp9.mimeType, 'video/webm;codecs=vp9,opus');
  assert.equal(r.vp9.baseMime, 'video/webm');
  assert.equal(r.vp8.mimeType, 'video/webm;codecs=vp8');
  assert.equal(r.webm.mimeType, 'video/webm');
  assert.equal(r.none.mimeType, '');
  assert.equal(r.optsMp4.videoBitsPerSecond, 1350000);
  assert.equal(r.optsMp4.audioBitsPerSecond, 64000);
  assert.equal(r.optsVp8.videoBitsPerSecond, 1350000);
  assert.equal(r.optsVp8.mimeType, 'video/webm;codecs=vp8');
  assert.equal(r.cons.video.width.ideal, 720);
  assert.equal(r.cons.video.height.ideal, 1280);
  assert.equal(r.cons.video.frameRate.ideal, 30);
  assert.equal(r.cons.video.deviceId.exact, 'uw-2');
  const mb30s = r.est30s / (1024 * 1024);
  assert.ok(mb30s >= 4.5 && mb30s <= 6.0, `30s video estimated size within 4.5-6 MB (got ${mb30s.toFixed(2)} MB)`);
});

test('4. 大视频 >25MB 轻提示阈值（仅提示不拦截，应用内录像/照片/小视频不提示）', () => {
  const { ctx } = createAppVm();
  const r = json(ctx, `({
    under25: buildLargeVideoHintMessage({ size: 25 * 1024 * 1024 }, 'video/mp4', 'album'),
    over25Album: buildLargeVideoHintMessage({ size: 28 * 1024 * 1024 }, 'video/mp4', 'album'),
    over25Native: buildLargeVideoHintMessage({ size: 42.5 * 1024 * 1024 }, 'video/quicktime', 'native'),
    over25InApp: buildLargeVideoHintMessage({ size: 30 * 1024 * 1024 }, 'video/webm', 'inapp'),
    over25Photo: buildLargeVideoHintMessage({ size: 30 * 1024 * 1024 }, 'image/jpeg', 'album')
  })`);
  assert.equal(r.under25, '', 'exactly 25MB should not show large video hint');
  assert.ok(r.over25Album.includes('28 MB') && r.over25Album.includes('应用内 720p 录像'), 'album >25MB hint: ' + r.over25Album);
  assert.ok(r.over25Native.includes('42.5 MB') && r.over25Native.includes('应用内 720p 录像'), 'native >25MB hint: ' + r.over25Native);
  assert.equal(r.over25InApp, '', 'in-app recording should not trigger album hint');
  assert.equal(r.over25Photo, '', 'images should not trigger video hint');
});

test('5. 服务端 server.mjs /api/media 带 ;codecs=... MIME 规范化与恶意头拦截', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-inapp-cam-srv-'));
  const srv = await startTempServer(path.join(tmpRoot, 'private'));
  try {
    const cases = [
      ['video/webm;codecs=vp8,opus', 'video/webm', '.webm'],
      ['video/webm; codecs="vp9, opus"', 'video/webm', '.webm'],
      ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', '.mp4'],
      ['video/quicktime; codecs=avc1', 'video/quicktime', '.mov'],
      ['video/x-m4v', 'video/mp4', '.mp4'],
    ];
    for (const [rawCt, expectMime, expectExt] of cases) {
      const payload = Buffer.from(`mock-video-${rawCt}`);
      const res = await fetch(`${srv.base}/api/media`, {
        method: 'POST',
        headers: {
          'X-Access-Key': srv.key,
          'Content-Type': rawCt,
          'X-Media-Day-Key': '2027-01-02',
          'X-Media-Exercise-Id': 'barbell_bench_press',
        },
        body: payload,
      });
      const body = await res.json();
      assert.equal(res.status, 201, `upload status 201 for ${rawCt}: ${JSON.stringify(body)}`);
      assert.equal(body.media.mime, expectMime, `normalized mime for ${rawCt}`);
      assert.equal(body.media.ext, expectExt, `normalized ext for ${rawCt}`);
      assert.ok(body.media.relativePath.endsWith(expectExt), `relativePath ends with ${expectExt}`);
      const getRes = await fetch(`${srv.base}/api/media/${encodeURIComponent(body.media.id)}`, {
        headers: { 'X-Access-Key': srv.key },
      });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('content-type'), expectMime);
      assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), payload);
    }

    for (const badCt of ['video/webm, text/html', 'application/octet-stream', 'text/html; charset=utf-8', 'audio/webm']) {
      const badRes = await fetch(`${srv.base}/api/media`, {
        method: 'POST',
        headers: { 'X-Access-Key': srv.key, 'Content-Type': badCt },
        body: Buffer.from('bad'),
      });
      assert.equal(badRes.status, 415, `expected 415 for ${badCt}`);
    }
  } finally {
    await srv.stop();
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('6. 训练完成与每组完成：三分化力量动作菲去转圈 + 组间等待保留旋转眯眼动图', () => {
  const { ctx } = createAppVm();
  const r = json(ctx, `(()=>{
    db.mode='blank';db.guided=true;db.realStarted=true;
    db.blank=normalizeSpace(null,false);db.demo=null;
    const mkSess = (kind, pr) => ({
      id: 'sum-' + kind + (pr ? '-pr' : ''),
      kind,
      startedAt: 1767300000000,
      completedAt: 1767301800000,
      durationSeconds: 1800,
      sets: [{ id: 's1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: 1767300500000, ...(pr ? { pr: 'weight' } : {}) }],
      notes: {},
      samplePhotoId: ''
    });
    const dKey = today();
    db.blank.days[dKey] = { sessions: [mkSess(0, false), mkSess(0, true), mkSess(1, false), mkSess(2, true)], photos: [] };
    saveLocalOnly();
    const renderSum = (sid) => {
      summaryInfo = { date: dKey, sessionId: sid };
      return summaryView();
    };
    return {
      sumPush: renderSum('sum-0'),
      sumPushPR: renderSum('sum-0-pr'),
      sumPull: renderSum('sum-1'),
      sumLegsPR: renderSum('sum-2-pr'),
      celPush: FeiStudioV2.renderRestDepthStage({ state: 'celebrate', split: 'push', clock: '01:28', pct: 98 }),
      celPull: FeiStudioV2.renderRestDepthStage({ state: 'celebrate', split: 'pull', clock: '01:28', pct: 98, isPR: true }),
      celLegs: FeiStudioV2.renderRestDepthStage({ state: 'celebrate', split: 'legs', clock: '01:28', pct: 98 }),
      celRest: FeiStudioV2.renderRestDepthStage({ state: 'celebrate', split: 'rest', clock: '01:28', pct: 98 }),
      zenPush: FeiStudioV2.renderRestDepthStage({ state: 'zen', split: 'push', clock: '01:20', pct: 80 }),
      readyPush: FeiStudioV2.renderRestDepthStage({ state: 'ready', split: 'push', clock: '00:08', pct: 9 }),
      leadPush: FeiStudioV2.renderRestDepthStage({ state: 'lead', split: 'push', clock: '01:15', pct: 75, nextUp: '上斜哑铃卧推' })
    };
  })()`);

  for (const [label, html, file, expectPR] of [
    ['sumPush', r.sumPush, 'fei-action-push.webp', false],
    ['sumPushPR', r.sumPushPR, 'fei-action-push.webp', true],
    ['sumPull', r.sumPull, 'fei-action-pull.webp', false],
    ['sumLegsPR', r.sumLegsPR, 'fei-action-legs.webp', true],
  ]) {
    assert.ok(html.includes('id="summaryFeiHero"') && html.includes('class="fei-action-img"') && html.includes(file), `${label} renders ${file}`);
    assert.ok(!html.includes('fei-3d-actor') && !html.includes('is-spin') && !html.includes('fei-3d-spin-4x4.webp'), `${label} has zero spinning sprite`);
    if (expectPR) assert.ok(html.includes('fei-pr-halo'), `${label} keeps restrained PR gold halo`);
  }

  for (const [label, html, file] of [
    ['celPush', r.celPush, 'fei-action-push.webp'],
    ['celPull', r.celPull, 'fei-action-pull.webp'],
    ['celLegs', r.celLegs, 'fei-action-legs.webp'],
    ['celRest', r.celRest, 'fei-3d-zen-hero.webp'],
  ]) {
    assert.ok(html.includes('class="fei-action-img"') && html.includes(file), `${label} shows ${file}`);
    assert.ok(!html.includes('fei-3d-actor') && !html.includes('is-spin'), `${label} zero spinning sprite`);
  }

  for (const [label, html] of [['zenPush', r.zenPush], ['readyPush', r.readyPush], ['leadPush', r.leadPush]]) {
    assert.ok(!html.includes('fei-action-img'), `${label} no Action Fei during rest waiting`);
    assert.ok(html.includes('fei-rest-spin-squint.gif') && html.includes('fei-rest-spin-squint-static.webp'), `${label} preserves spinning squinting GIF + reduced-motion WebP`);
  }
});

let passed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log('PASS', name);
  } catch (err) {
    console.error('FAIL', name);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}
if (process.exitCode) {
  console.error(`\n${passed}/${tests.length} inapp-camera node tests passed`);
} else {
  console.log(`\nALL PASS (${passed}/${tests.length} inapp-camera node tests)`);
}

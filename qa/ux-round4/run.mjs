import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const htmlPath = fileURLToPath(new URL('../../preview/index.html', import.meta.url));
const html = fs.readFileSync(htmlPath, 'utf8');
const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
assert.ok(scriptMatch, 'preview/index.html should contain an inline script');
const bootstrapMarker = 'render();initFeedbackFab();initSelfHostSync();';
const markerIndex = scriptMatch[1].indexOf(bootstrapMarker);
assert.ok(markerIndex > 0, 'preview script bootstrap marker not found');
const coreScript = scriptMatch[1].slice(0, markerIndex);

class MemoryStorage {
  constructor(initial = {}) { this.map = new Map(Object.entries(initial)); }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(String(key), String(value)); }
  removeItem(key) { this.map.delete(String(key)); }
}

function makeElement(id) {
  return {
    id, innerHTML: '', textContent: '', className: '', value: '', open: false, hidden: false,
    style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, removeEventListener() {},
    close() { this.open = false; }, showModal() { this.open = true; },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
    focus() {}, select() {}, setAttribute() {}, removeAttribute() {}, append() {}, remove() {}, click() {}
  };
}

function responseLike(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => structuredClone(data) };
}

function createFakeBackend() {
  const record = { exists: false, state: null, updatedAt: null, revision: 0, mutationId: null };
  const calls = [];
  let postHold = null;
  let holdNextPost = false;
  let postStartedResolve = null;
  let postStarted = null;
  let postHeldResolve = null;
  let postHeld = null;
  const resetWaiters = () => {
    postStarted = new Promise(resolve => { postStartedResolve = resolve; });
    postHeld = new Promise(resolve => { postHeldResolve = resolve; });
  };
  resetWaiters();
  const fetchImpl = async (url, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    const target = String(url);
    calls.push({ method, url: target });
    if (target.endsWith('/api/health')) {
      return responseLike({ ok: true, hasWebhook: false, authRequired: true, selfHostOnly: true, updatedAt: record.updatedAt });
    }
    if (target.endsWith('/api/state') && method === 'GET') {
      return responseLike({ ok: true, exists: record.exists, state: record.state, updatedAt: record.updatedAt, revision: record.revision });
    }
    if (target.endsWith('/api/state') && method === 'POST') {
      const body = JSON.parse(opts.body);
      if (body.mutationId && record.mutationId === body.mutationId && record.exists) {
        return responseLike({ ok: true, exists: true, updatedAt: record.updatedAt, revision: record.revision, mutationId: record.mutationId });
      }
      if (Number.isInteger(body.baseRevision) && body.baseRevision !== record.revision) {
        return responseLike({ ok: false, error: 'State revision changed' }, 409);
      }
      record.exists = true;
      record.state = structuredClone(body.state);
      record.revision += 1;
      record.updatedAt = new Date().toISOString();
      record.mutationId = body.mutationId || null;
      if (holdNextPost) {
        holdNextPost = false;
        const release = new Promise(resolve => { postHold = resolve; });
        postStartedResolve?.();
        postHeldResolve?.();
        await release;
        postHold = null;
      }
      return responseLike({ ok: true, exists: true, updatedAt: record.updatedAt, revision: record.revision, mutationId: record.mutationId });
    }
    throw new Error(`Unexpected fake API request: ${method} ${target}`);
  };
  return {
    record, calls, fetchImpl,
    snapshot() { return structuredClone(record); },
    holdNextPostResponse() { holdNextPost = true; resetWaiters(); },
    waitForPostInFlight() { return postHeld; },
    releaseHeldPost() { postHold?.(); },
    reset() {
      record.exists = false; record.state = null; record.updatedAt = null;
      record.revision = 0; record.mutationId = null; calls.length = 0;
      postHold = null; holdNextPost = false; resetWaiters();
    }
  };
}

function createApp(storage, opts = {}) {
  const elements = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const addListener = (map, type, fn) => {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  };
  const dispatch = (map, event) => {
    for (const fn of map.get(event.type) || []) fn(event);
  };
  const getElement = selector => {
    if (!elements.has(selector)) elements.set(selector, makeElement(selector));
    return elements.get(selector);
  };
  const search = opts.isolated === false ? '' : '?preview=private';
  const document = {
    visibilityState: 'visible',
    body: Object.assign(makeElement('body'), {
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }, dataset: {}
    }),
    querySelector: getElement,
    querySelectorAll: () => [],
    getElementById: id => getElement('#' + id),
    createElement: tag => makeElement(tag),
    addEventListener(type, fn) { addListener(docListeners, type, fn); },
    removeEventListener() {},
    dispatchEvent(event) { dispatch(docListeners, event); return true; },
    execCommand() { return true; }
  };
  const location = {
    search, pathname: '/preview/index.html',
    href: 'http://localhost/preview/index.html' + search,
    protocol: 'http:', hostname: 'localhost', origin: 'http://localhost'
  };
  const window = {
    __FITNESS_SELFHOST_ONLY__: !!opts.selfHostOnly, innerWidth: 360, innerHeight: 475, scrollY: 0,
    scrollTo() {}, addEventListener(type, fn) { addListener(winListeners, type, fn); }, removeEventListener() {},
    dispatchEvent(event) { dispatch(winListeners, event); return true; }, isSecureContext: false
  };
  window.window = window; window.self = window; window.top = window;
  class SimpleEvent {
    constructor(type, init = {}) { this.type = type; this.cancelable = !!init.cancelable; this.defaultPrevented = false; }
    preventDefault() { this.defaultPrevented = true; }
  }
  const navigator = opts.navigator || { onLine: true, userAgent: 'node-test' };
  const contextObject = {
    console, document, window, location, localStorage: storage, navigator,
    crypto: crypto.webcrypto || crypto,
    structuredClone: globalThis.structuredClone,
    URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', getPropertyValue: () => '' }),
    fetch: opts.fetchImpl || (async () => { throw new Error('network disabled'); }),
    AbortController, Blob, File: undefined, Image: class {}, Event: SimpleEvent
  };
  contextObject.globalThis = contextObject;
  const context = vm.createContext(contextObject);
  vm.runInContext(coreScript, context, { filename: 'preview/index.html' });
  vm.runInContext('render=()=>{};refreshLogButton=()=>{};', context);
  return {
    ctx: context, storage,
    element(selector) { return getElement(selector); },
    dispatchEvent(event) { dispatch(docListeners, event); },
    submit(targetId, dataset = {}) {
      this.dispatchEvent({ type: 'submit', target: { id: targetId, dataset }, preventDefault() {} });
    }
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function run(app, code) { return vm.runInContext('{' + code + '\n}', app.ctx); }
function json(app, expr) { return JSON.parse(JSON.stringify(vm.runInContext(expr, app.ctx))); }
async function waitFor(fn, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value; } catch (err) { lastErr = err; }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

function seedWorkout(app, { flyGroups = 4, benchGroups = 2, skipWarmup = true } = {}) {
  run(app, `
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
    saveLocalOnly();
    newDraft(0,today(),false);
    ${skipWarmup ? `handle('skipWarmup');` : ''}
  `);
}

function logCurrent(app, { w = 20, r = 12 } = {}) {
  run(app, `(()=>{
    let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),idx=activeRowIndex(d,row),rObj=rows[idx];
    rObj.w=${w};rObj.r=${r};rObj.touched=true;syncDraftInput(d,row,rObj);lock=0;handle('log');
  })()`);
}

function skipRest(app) {
  if (json(app, `!!S().draft?.deadline`)) run(app, `handle('skip');`);
}

function formalCount(rows) {
  return (rows || []).filter(r => !r.warmup).length;
}

function deleteSet(app, slot, rowId) {
  run(app, `S().draft.currentSlot=${JSON.stringify(slot)};executeUnifiedSwipeRemove('trainSet',${JSON.stringify(rowId)});`);
}

function submitTargetForm(app, slot, id, { name = '绳索飞鸟', groups, reps = 12, gear = '绳索' } = {}) {
  run(app, `targetForm(${JSON.stringify(slot)});`);
  const formHtml = app.element('#dlg').innerHTML;
  const match = formHtml.match(/id="groups"[^>]*value="(\d+)"/);
  assert.ok(match, 'targetForm should render target group input');
  const shownGroups = Number(match[1]);
  const value = groups == null ? shownGroups : groups;
  app.element('#editMoveName').value = name;
  app.element('#groups').value = String(value);
  app.element('#reps').value = String(reps);
  app.element('#planGear').value = gear;
  app.element('#planRestSeconds').value = '';
  app.element('#planWarmupRestSeconds').value = '';
  app.submit('targetForm', { slot: String(slot), id: String(id) });
  return shownGroups;
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

function addSession(app, date, session) {
  run(app, `(()=>{let sp=S();let t=${JSON.stringify(date)};sp.days[t]??={sessions:[],photos:[]};sp.days[t].sessions.push(${JSON.stringify(session)});saveLocalOnly();})()`);
}

function pastTimestampExpr(offsetDays = -2, hours = 6) {
  return `dateObj(day(${offsetDays})).getTime()+${hours}*3600000`;
}

test('R4-NEW-P1-1 照片操作写入单调 photoEditedAt/同步时间并纳入 sessionLatestTs', () => {
  const app = createApp(new MemoryStorage());
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;S().days={};saveLocalOnly();`);
  const d = json(app, `day(-1)`);
  const t = json(app, pastTimestampExpr(-1, 6));
  addSession(app, d, {
    id: 'sess-photo', kind: 0, startedAt: t - 600000, completedAt: t, durationSeconds: 600,
    sets: [{ id: 'ph1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: t - 500000 }],
    notes: {}, samplePhotoId: ''
  });
  const before = json(app, `(()=>{const s=findSession(${JSON.stringify(d)},'sess-photo');return {latest:sessionLatestTs(s),photo:s.samplePhotoId,photoAt:s.photoEditedAt||0,editedAt:s.editedAt||0}})()`);
  assert.equal(before.photo, '');
  assert.equal(before.photoAt, 0);

  run(app, `handle('attachSamplePhoto',${JSON.stringify(d + '|sess-photo|plates_glow')});`);
  let st = json(app, `(()=>{const s=findSession(${JSON.stringify(d)},'sess-photo');return {photo:s.samplePhotoId,photoAt:s.photoEditedAt||0,editedAt:s.editedAt||0,latest:sessionLatestTs(s)}})()`);
  assert.equal(st.photo, 'plates_glow');
  assert.ok(st.photoAt > before.latest, 'select photo records new photoEditedAt');
  assert.ok(st.editedAt >= st.photoAt, 'session sync edit time also advances');
  assert.ok(st.latest >= st.photoAt);
  const ts1 = st.photoAt;

  run(app, `shareState={origin:'history',date:${JSON.stringify(d)},sessionId:'sess-photo',dataUrl:'',statusNote:''};handle('clearSharePhoto');`);
  st = json(app, `(()=>{const s=findSession(${JSON.stringify(d)},'sess-photo');return {photo:s.samplePhotoId,photoAt:s.photoEditedAt||0,editedAt:s.editedAt||0,latest:sessionLatestTs(s)}})()`);
  assert.equal(st.photo, '', 'explicit clear writes empty samplePhotoId');
  assert.ok(st.photoAt > ts1, 'clear photo advances photoEditedAt monotonically');
  assert.ok(st.editedAt >= st.photoAt);
  assert.ok(st.latest >= st.photoAt);
  const ts2 = st.photoAt;

  // Summary picker reset uses attachSamplePhoto with an empty scene value and also advances the timestamp.
  run(app, `shareState=null;handle('attachSamplePhoto',${JSON.stringify(d + '|sess-photo|')});`);
  st = json(app, `(()=>{const s=findSession(${JSON.stringify(d)},'sess-photo');return {photo:s.samplePhotoId,photoAt:s.photoEditedAt||0,editedAt:s.editedAt||0,latest:sessionLatestTs(s)}})()`);
  assert.equal(st.photo, '');
  assert.ok(st.photoAt > ts2, 'repeated explicit clear still advances photoEditedAt by at least 1ms');
  assert.ok(st.editedAt >= st.photoAt);
  assert.ok(json(app, `sessionLatestTs(findSession(${JSON.stringify(d)},'sess-photo'))`) >= st.photoAt);
});

test('R4-NEW-P1-1 pickBetterSession 按 photoEditedAt 决定照片字段，显式空值胜出且仅旧数据才回填', () => {
  const app = createApp(new MemoryStorage());
  const set = { id: 'p1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: 100 };
  const mkSess = (id, opts = {}) => ({
    id, kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 60,
    sets: opts.sets ?? [set], notes: {}, samplePhotoId: opts.photo ?? '',
    ...(opts.photoEditedAt != null ? { photoEditedAt: opts.photoEditedAt } : {}),
    ...(opts.editedAt != null ? { editedAt: opts.editedAt } : {})
  });
  const runPick = (local, remote, localNewer) => json(app, `pickBetterSession(${JSON.stringify(local)},${JSON.stringify(remote)},${localNewer},new Map())`);

  // Local newer explicit clear beats older remote photo and must not backfill from loser.
  const localClear = mkSess('s', { photo: '', photoEditedAt: 300, editedAt: 300 });
  const remotePhoto = mkSess('s', { photo: 'dumbbell_rack', photoEditedAt: 200, editedAt: 200 });
  let merged = runPick(localClear, remotePhoto, false);
  assert.equal(merged.samplePhotoId, '');
  assert.equal(merged.photoEditedAt, 300);
  assert.ok(json(app, `sessionLatestTs(${JSON.stringify(localClear)})`) >= 300);

  // Remote newer explicit clear beats local old photo.
  merged = runPick(remotePhoto, localClear, true);
  assert.equal(merged.samplePhotoId, '');
  assert.equal(merged.photoEditedAt, 300);

  // Independent photo decision: local side might lose session winner (0 sets vs remote 1 set) but its newer explicit clear still wins photo field.
  const localZeroSetsClear = mkSess('s', { sets: [], photo: '', photoEditedAt: 400, editedAt: 400 });
  const remoteOneSetPhoto = mkSess('s', { sets: [set], photo: 'plates_glow', photoEditedAt: 250, editedAt: 250 });
  merged = runPick(localZeroSetsClear, remoteOneSetPhoto, false);
  assert.equal(merged.samplePhotoId, '', 'explicit clear wins photo field even when other fields pick remote winner');
  assert.equal(merged.photoEditedAt, 400);

  // Newer local photo selection beats remote older empty photo.
  const localPhotoNew = mkSess('s', { photo: 'plates_glow', photoEditedAt: 500, editedAt: 500 });
  const remoteEmptyOld = mkSess('s', { photo: '', photoEditedAt: 450, editedAt: 450 });
  merged = runPick(localPhotoNew, remoteEmptyOld, false);
  assert.equal(merged.samplePhotoId, 'plates_glow');
  assert.equal(merged.photoEditedAt, 500);

  // Legacy compatibility: when neither side has photoEditedAt, keep the old loser photo fallback.
  const localLegacyEmpty = mkSess('s', { photo: '' });
  const remoteLegacyPhoto = mkSess('s', { photo: 'dumbbell_rack' });
  merged = runPick(localLegacyEmpty, remoteLegacyPhoto, true);
  assert.equal(merged.samplePhotoId, 'dumbbell_rack', 'legacy pair without photoEditedAt keeps fallback behavior');
  assert.equal(merged.photoEditedAt, undefined);

  // Legacy winner with photo already present is unchanged.
  const localLegacyPhoto = mkSess('s', { photo: 'plates_glow' });
  merged = runPick(localLegacyPhoto, remoteLegacyPhoto, true);
  assert.equal(merged.samplePhotoId, 'plates_glow');

  // Real mergeRealSpaces path: newer local clear survives newer remote outdated copy in both directions.
  const localSpace = json(app, `(()=>{const sp=normalizeSpace(null,false);sp.days={${JSON.stringify('2026-12-20')}:{sessions:[${JSON.stringify(localClear)}],photos:[]}};return normalizeSpace(sp,false)})()`);
  const remoteSpace = json(app, `(()=>{const sp=normalizeSpace(null,false);sp.days={${JSON.stringify('2026-12-20')}:{sessions:[${JSON.stringify(remotePhoto)}],photos:[]}};return normalizeSpace(sp,false)})()`);
  const spaceMerged = json(app, `((()=>{const out=mergeRealSpaces(${JSON.stringify(localSpace)},${JSON.stringify(remoteSpace)},{localTs:1000,remoteTs:2000});const s=out.days['2026-12-20'].sessions.find(x=>x.id==='s');return {photo:s.samplePhotoId,photoAt:s.photoEditedAt||0}})())`);
  assert.equal(spaceMerged.photo, '', 'space merge keeps explicit empty photo');
  assert.equal(spaceMerged.photoAt, 300);
});

let passed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log('PASS', name);
  } catch (err) {
    console.error('FAIL', name);
    console.error(err && err.stack || err);
    process.exitCode = 1;
  }
}
if (process.exitCode) console.error(`\n${passed}/${tests.length} ux-round4 tests passed`);
else console.log(`\n${passed}/${tests.length} ux-round4 tests passed`);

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

function seedHistorySessions(app) {
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;S().days={};S().preferences.barbell_bench_press={mode:'raw',unit:'kg',stepKg:2.5,stepLb:5};saveLocalOnly();`);
  const d1 = json(app, `day(-1)`), d2 = json(app, `day(-2)`);
  const t1 = json(app, pastTimestampExpr(-1, 6)), t2 = json(app, pastTimestampExpr(-2, 6));
  addSession(app, d1, { id: 'sess-h', kind: 0, startedAt: t1 - 1200000, completedAt: t1, durationSeconds: 1200, sets: [
    { id: 's1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: t1 - 900000 },
    { id: 's2', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: t1 - 600000 },
    { id: 's3', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 50, r: 12, loggedAt: t1 - 300000 }
  ], notes: {}, samplePhotoId: '' });
  addSession(app, d2, { id: 'sess-whole', kind: 0, startedAt: t2 - 600000, completedAt: t2, durationSeconds: 600, sets: [
    { id: 'w1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 50, r: 10, loggedAt: t2 - 500000 }
  ], notes: {}, samplePhotoId: '' });
  return { d1, d2, t1, t2 };
}

test('N-P0-1 同步下历史单组/整场删除墓碑持久化、撤销幂等且撤销后可覆盖旧墓碑', () => {
  const app = createApp(new MemoryStorage());
  const { d1, d2 } = seedHistorySessions(app);
  const stale = json(app, `normalizeSpace(structuredClone(S()),false)`);
  run(app, `selected=${JSON.stringify(d1)};page='history';executeUnifiedSwipeRemove('historySet',${JSON.stringify(d1 + '::sess-h::1')});`);
  const deleted = json(app, `(()=>{let s=sessions(${JSON.stringify(d1)}).find(x=>x.id==='sess-h');return {ids:s.sets.map(x=>x.id),volume:sessionMetrics(s).totalVolume,pending:!!pendingHistoryUndo,toast:$('#live').innerHTML,tomb:(S().deletedSetKeys||[]).map(x=>({key:x.key,at:x.deletedAt})),selected,page}})()`);
  assert.deepEqual(deleted.ids, ['s1', 's3']);
  assert.equal(deleted.volume, 1080);
  assert.equal(deleted.pending, true);
  assert.ok(deleted.toast.includes('撤销'));
  assert.ok(deleted.tomb.some(t => t.key === 'sess-h::s2' && t.at > 0));
  assert.equal(deleted.selected, d1);
  assert.equal(deleted.page, 'history');

  for (const localNewer of [true, false]) {
    const merged = json(app, `(()=>{
      const l=normalizeSpace(structuredClone(S()),false),r=normalizeSpace(${JSON.stringify(stale)},false);
      const out=mergeRealSpaces(l,r,{localTs:${localNewer ? 2000 : 1000},remoteTs:${localNewer ? 1000 : 2000}});
      const s=(out.days[${JSON.stringify(d1)}]?.sessions||[]).find(x=>x.id==='sess-h');
      return {ids:s.sets.map(x=>x.id),tomb:(out.deletedSetKeys||[]).map(x=>x.key)};
    })()`);
    assert.deepEqual(merged.ids, ['s1', 's3'], 'tombstone keeps deleted set removed even when stale remote is newer');
    assert.ok(merged.tomb.includes('sess-h::s2'));
  }

  // Keep the synced tombstone copy before undo, as if the deletion had already been pushed.
  const syncedAfterDelete = json(app, `normalizeSpace(structuredClone(S()),false)`);

  // If the set is already present again (e.g. remote restore), undo must be idempotent and not duplicate it.
  run(app, `(()=>{let s=sessions(${JSON.stringify(d1)}).find(x=>x.id==='sess-h');s.sets.splice(1,0,structuredClone(pendingHistoryUndo.set));handle('undoHistorySetDelete');})()`);
  const dup = json(app, `(()=>{let s=sessions(${JSON.stringify(d1)}).find(x=>x.id==='sess-h');return {ids:s.sets.map(x=>x.id),toast:$('#live').innerHTML,count:s.sets.length}})()`);
  assert.equal(dup.count, 3);
  assert.equal(new Set(dup.ids).size, 3, 'undo never duplicates an existing set id');
  assert.ok(dup.toast.includes('无需重复撤销'));

  // Delete again, then undo after the tombstone has already been synced: restored editedAt must beat the old tombstone.
  const app2 = createApp(new MemoryStorage());
  const s2d = seedHistorySessions(app2);
  run(app2, `selected=${JSON.stringify(s2d.d1)};page='history';executeUnifiedSwipeRemove('historySet',${JSON.stringify(s2d.d1 + '::sess-h::1')});`);
  const syncedTomb = json(app2, `normalizeSpace(structuredClone(S()),false)`);
  run(app2, `handle('undoHistorySetDelete');`);
  const undone = json(app2, `(()=>{let s=sessions(${JSON.stringify(s2d.d1)}).find(x=>x.id==='sess-h');let hit=s.sets.find(x=>x.id==='s2');return {ids:s.sets.map(x=>x.id),editedAt:hit?.editedAt||0,sessEditedAt:s.editedAt||0,tomb:(S().deletedSetKeys||[]).length,toast:$('#live').innerHTML}})()`);
  assert.deepEqual(undone.ids, ['s1', 's2', 's3']);
  assert.ok(undone.editedAt > (syncedTomb.deletedSetKeys?.[0]?.deletedAt || 0), 'undo marks restored set newer than deletion tombstone');
  assert.ok(undone.sessEditedAt > 0);
  assert.equal(undone.tomb, 0);
  const mergedAfterUndo = json(app2, `(()=>{
    const l=normalizeSpace(structuredClone(S()),false),r=normalizeSpace(${JSON.stringify(syncedTomb)},false);
    const out=mergeRealSpaces(l,r,{localTs:1000,remoteTs:2000});
    const s=(out.days[${JSON.stringify(s2d.d1)}]?.sessions||[]).find(x=>x.id==='sess-h');
    return {ids:s.sets.map(x=>x.id),tomb:(out.deletedSetKeys||[]).length};
  })()`);
  assert.deepEqual(mergedAfterUndo.ids, ['s1', 's2', 's3'], 'restored set survives an older synced tombstone');
  assert.equal(mergedAfterUndo.tomb, 0);

  // Whole-session deletion tombstone also survives stale merge, and undo after sync restores it once.
  const app3 = createApp(new MemoryStorage());
  const s3d = seedHistorySessions(app3);
  run(app3, `selected=${JSON.stringify(s3d.d2)};page='history';executeUnifiedSwipeRemove('historySession',${JSON.stringify(s3d.d2 + '::sess-whole')});`);
  const wholeDel = json(app3, `(()=>({sessions:sessions(${JSON.stringify(s3d.d2)}).length,tomb:(S().deletedSessionIds||[]).map(x=>x.id),pending:!!pendingHistoryUndo}))()`);
  assert.equal(wholeDel.sessions, 0);
  assert.ok(wholeDel.tomb.includes('sess-whole'));
  const staleWhole = json(app3, `(()=>{
    const r=normalizeSpace({...structuredClone(S()),days:{${JSON.stringify(s3d.d2)}:{sessions:[{id:'sess-whole',kind:0,startedAt:1,completedAt:2,durationSeconds:60,sets:[{id:'w1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:50,r:10,loggedAt:1}],notes:{},samplePhotoId:''}],photos:[]}},deletedSessionIds:[]},false);
    const l=normalizeSpace(structuredClone(S()),false);
    const out=mergeRealSpaces(l,r,{localTs:1000,remoteTs:2000});
    return (out.days[${JSON.stringify(s3d.d2)}]?.sessions||[]).length;
  })()`);
  assert.equal(staleWhole, 0, 'whole-session tombstone removes stale remote session even when remote is newer');
  const syncedWholeTomb = json(app3, `normalizeSpace(structuredClone(S()),false)`);
  const wholeMerged = json(app3, `(()=>{
    const l=normalizeSpace(structuredClone(S()),false),r=normalizeSpace(${JSON.stringify(syncedWholeTomb)},false);
    const out=mergeRealSpaces(l,r,{localTs:1000,remoteTs:2000});
    return {sessions:(out.days[${JSON.stringify(s3d.d2)}]?.sessions||[]).length,tomb:(out.deletedSessionIds||[]).map(x=>x.id)};
  })()`);
  assert.equal(wholeMerged.sessions, 0, 'whole-session deletion remains after sync merge');
  assert.ok(wholeMerged.tomb.includes('sess-whole'));

  // Deleting the final remaining set removes the session; undo after sync restores it once.
  const app4 = createApp(new MemoryStorage());
  const s4d = seedHistorySessions(app4);
  run(app4, `selected=${JSON.stringify(s4d.d2)};page='history';executeUnifiedSwipeRemove('historySet',${JSON.stringify(s4d.d2 + '::sess-whole::0')});`);
  const lastSetDel = json(app4, `(()=>({sessions:sessions(${JSON.stringify(s4d.d2)}).length,sessionTomb:(S().deletedSessionIds||[]).map(x=>x.id),setTomb:(S().deletedSetKeys||[]).map(x=>x.key),pending:!!pendingHistoryUndo}))()`);
  assert.equal(lastSetDel.sessions, 0);
  assert.ok(lastSetDel.sessionTomb.includes('sess-whole'));
  assert.ok(lastSetDel.setTomb.includes('sess-whole::w1'));
  const syncedLast = json(app4, `normalizeSpace(structuredClone(S()),false)`);
  run(app4, `handle('undoHistorySetDelete');`);
  const lastUndo = json(app4, `(()=>{let s=sessions(${JSON.stringify(s4d.d2)}).find(x=>x.id==='sess-whole');return {sessions:sessions(${JSON.stringify(s4d.d2)}).length,sets:s?.sets?.map(x=>x.id)||[],editedAt:s?.editedAt||0,setEdit:s?.sets?.[0]?.editedAt||0}})()`);
  assert.equal(lastUndo.sessions, 1);
  assert.deepEqual(lastUndo.sets, ['w1']);
  assert.ok(lastUndo.editedAt > 0 && lastUndo.setEdit > 0);
  const mergedLast = json(app4, `(()=>{
    const l=normalizeSpace(structuredClone(S()),false),r=normalizeSpace(${JSON.stringify(syncedLast)},false);
    const out=mergeRealSpaces(l,r,{localTs:1000,remoteTs:2000});
    const s=(out.days[${JSON.stringify(s4d.d2)}]?.sessions||[]).find(x=>x.id==='sess-whole');
    return {sets:s?.sets?.map(x=>x.id)||[],sessionTomb:(out.deletedSessionIds||[]).length,setTomb:(out.deletedSetKeys||[]).length};
  })()`);
  assert.deepEqual(mergedLast.sets, ['w1']);
  assert.equal(mergedLast.sessionTomb, 0);
  assert.equal(mergedLast.setTomb, 0);

  // Remote sync application must preserve a past history selection instead of resetting to today.
  run(app3, `selected=${JSON.stringify(s3d.d1)};page='history';applyRealSpaceSafely(normalizeSpace(structuredClone(S()),false),new Date().toISOString(),1,{});`);
  const kept = json(app3, `(()=>({selected,page}))()`);
  assert.equal(kept.selected, s3d.d1);
  assert.equal(kept.page, 'history');
});

test('N-P1-1 轮换排序快照撤销/重做与移除恢复，重复添加循环日被拦截', () => {
  const app = createApp(new MemoryStorage());
  run(app, `S().order=[0,1,2,3];S().pos=1;`);
  const old = json(app, `orderOf('rotation')`);
  assert.deepEqual(old, ['0', '1', '2', '3']);
  run(app, `orderCommit('rotation','0',['1','2','0','3']);`);
  let st = json(app, `({order:S().order,undo:S().orderUndo?.rotation?.snapshot?.order,redo:S().orderUndo?.rotation?.redo?.order})`);
  assert.deepEqual(st.order, [1, 2, 0, 3]);
  assert.deepEqual(st.undo, [0, 1, 2, 3]);
  assert.deepEqual(st.redo, [1, 2, 0, 3]);
  run(app, `undoOrder('rotation');`);
  st = json(app, `({order:S().order,redo:S().orderRedo?.rotation?.snapshot?.order,undo:S().orderUndo?.rotation?.snapshot})`);
  assert.deepEqual(st.order, [0, 1, 2, 3]);
  assert.deepEqual(st.redo, [1, 2, 0, 3]);
  assert.equal(st.undo, undefined, 'undo stack is consumed until redo restores it');
  run(app, `redoOrder('rotation');`);
  assert.deepEqual(json(app, `S().order`), [1, 2, 0, 3]);
  run(app, `undoOrder('rotation');`);
  assert.deepEqual(json(app, `S().order`), [0, 1, 2, 3]);

  // Remove a rotation day and undo restores the exact previous order.
  run(app, `executeUnifiedSwipeRemove('rotationDay','1');`);
  assert.deepEqual(json(app, `S().order`), [0, 2, 3]);
  run(app, `undoOrder('rotation');`);
  assert.deepEqual(json(app, `S().order`), [0, 1, 2, 3]);
  run(app, `redoOrder('rotation');`);
  assert.deepEqual(json(app, `S().order`), [0, 2, 3]);

  // Adding a missing day works, while re-adding an existing day is blocked with feedback.
  run(app, `S().order=[0,1,2];S().pos=0;openRotationSheet();`);
  let html = json(app, `$('#dlg').innerHTML`);
  assert.ok(html.includes('已含 推日') && html.includes('已含 拉日') && html.includes('已含 腿日'));
  assert.ok(html.includes('data-a="rotAdd"') && html.includes('休息日'));
  run(app, `handle('rotAdd','3');`);
  st = json(app, `({order:S().order,html:$('#dlg').innerHTML,toast:$('#live').innerHTML})`);
  assert.deepEqual(st.order, [0, 1, 2, 3]);
  assert.ok(st.html.includes('已含 休息日') && !st.html.includes('data-a="rotAdd"'));
  assert.ok(st.html.includes('data-a="undoOrder"'));
  run(app, `handle('rotAdd','0');`);
  st = json(app, `({order:S().order,toast:$('#live').textContent||$('#live').innerHTML})`);
  assert.deepEqual(st.order, [0, 1, 2, 3], 'duplicate rotation day add is ignored');
  assert.ok(st.toast.includes('已在循环中'));
  assert.deepEqual(json(app, `[...new Set(S().order)]`).sort(), [0, 1, 2, 3]);
});

test('N-P1-2 冲突草稿多次切换不写 dismissed，忽略才写黑名单，当前草稿副本不重复回灌', () => {
  const app = createApp(new MemoryStorage());
  seedWorkout(app);
  logCurrent(app, { w: 21, r: 12 });
  const localId = json(app, `Object.values(S().draft.entries).flat()[0].id`);
  const remote = json(app, `(()=>{
    let d=structuredClone(S().draft);
    d.startedAt=Number(d.startedAt)-5000;d.date=day(-1);d.updatedAt=Number(d.updatedAt)-1000;
    d.currentSlot='remote-bench';d.ex=[['杠铃卧推','胸',2,8,'barbell_bench_press','remote-bench']];
    d.entries={'remote-bench':[{id:'remote-set',rowId:'remote-row',slotId:'remote-bench',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',loggedAt:Date.now()-4000,groupNumber:1,warmup:false,w:40,r:8,rest:null}]};
    d.setRows={'remote-bench':[{id:'remote-row',warmup:false,w:40,lb:null,pinLevel:null,r:8,feel:'',done:true,loggedSetId:'remote-set',touched:true}]};
    d.inputs={'remote-bench':{w:40,r:8}};d.activeRowIdx={'remote-bench':0};d.archived=[];d.exNotes={};
    delete d.removedSlots;delete d.archivedSlots;delete d.removedSetRowIds;delete d.removedEntryIds;
    return d;
  })()`);
  run(app, `S().draftConflicts=normalizeDraftConflicts([${JSON.stringify(remote)}]);S().dismissedDraftConflictIds=[];save();render();`);
  for (let cycle = 0; cycle < 3; cycle++) {
    run(app, `restoreDraftConflict(0);`);
    const st = json(app, `(()=>{const d=S().draft;return {start:d.startedAt,ids:Object.values(d.entries).flat().map(s=>s.id),conflicts:(S().draftConflicts||[]).map(c=>({start:c.startedAt,ids:Object.values(c.entries).flat().map(s=>s.id)})),dismissed:S().dismissedDraftConflictIds||[]}})()`);
    assert.equal(st.dismissed.length, 0, 'restore never writes permanent dismissal');
    assert.equal(st.conflicts.length, 1);
    const allIds = [...st.ids, ...st.conflicts[0].ids].sort();
    assert.deepEqual(allIds, [localId, 'remote-set'].sort(), 'both drafts survive every switch');
    if (cycle % 2 === 0) {
      assert.equal(st.start, remote.startedAt);
      assert.deepEqual(st.ids, ['remote-set']);
      assert.deepEqual(st.conflicts[0].ids, [localId]);
    } else {
      assert.deepEqual(st.ids, [localId]);
      assert.deepEqual(st.conflicts[0].ids, ['remote-set']);
    }
  }
  // Cycle 3 restored remote, conflict list now holds local. Discard writes dismissal for local.
  const dismissedDraft = json(app, `structuredClone(S().draftConflicts[0])`);
  run(app, `discardDraftConflict(0);`);
  let st = json(app, `({conflicts:(S().draftConflicts||[]).length,dismissed:S().dismissedDraftConflictIds||[],start:S().draft.startedAt})`);
  assert.equal(st.conflicts, 0);
  assert.equal(st.dismissed.length, 1);
  assert.equal(st.start, remote.startedAt);
  const dismissedLocalId = st.dismissed[0];
  // Build spaces containing the dismissed old conflict; merge must keep it filtered out.
  const lateMerge = json(app, `(()=>{
    const next=structuredClone(S());
    const dismissed=${JSON.stringify(dismissedDraft)};
    const l=normalizeSpace(next,false);
    const r=normalizeSpace({...structuredClone(next),draftConflicts:normalizeDraftConflicts([dismissed]),dismissedDraftConflictIds:[]},false);
    const out=mergeRealSpaces(l,r,{localTs:2000,remoteTs:1000});
    return {count:(out.draftConflicts||[]).length,dismissed:out.dismissedDraftConflictIds||[]};
  })()`);
  assert.equal(lateMerge.count, 0, 'only explicitly ignored conflict stays dismissed');
  assert.ok(lateMerge.dismissed.includes(dismissedLocalId));

  // A stale copy of the active draft is filtered as duplicate, while another genuine conflict is retained.
  const filtered = json(app, `(()=>{
    const sp=structuredClone(S());const active=structuredClone(sp.draft);
    const activeCopy=structuredClone(active),other=structuredClone(${JSON.stringify(dismissedDraft)});
    const l=normalizeSpace({...sp,draft:active,draftConflicts:normalizeDraftConflicts([activeCopy,other]),dismissedDraftConflictIds:[]},false);
    const out=mergeRealSpaces(l,l,{localTs:2000,remoteTs:1000});
    return {active:draftConflictId(out.draft),conflicts:(out.draftConflicts||[]).map(c=>c.conflictId)};
  })()`);
  assert.ok(!filtered.conflicts.includes(filtered.active), 'active draft duplicate is not re-added as conflict');
  assert.equal(filtered.conflicts.length, 1, 'other real conflict remains preserved');
});

test('N-P1-3 历史单组编辑记录 editedAt，跨端并发合并不被无关更新覆盖且较新编辑胜出', () => {
  const app = createApp(new MemoryStorage());
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;S().days={};S().preferences.barbell_bench_press={mode:'raw',unit:'kg',stepKg:2.5,stepLb:5};saveLocalOnly();`);
  const d = json(app, `day(-2)`);
  const t = json(app, pastTimestampExpr(-2, 6));
  addSession(app, d, { id: 'sess-edit', kind: 0, startedAt: t - 1200000, completedAt: t, durationSeconds: 1200, sets: [
    { id: 'e1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: t - 600000 },
    { id: 'e2', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: t - 300000 }
  ], notes: {}, samplePhotoId: '' });
  run(app, `handle('editHistorySet',${JSON.stringify(d + '::sess-edit::0')});`);
  app.element('#histEditW').value = '65';
  app.element('#histEditR').value = '9';
  app.element('#histEditFeel').value = 'just';
  app.submit('histSetForm', { date: d, sid: 'sess-edit', idx: '0' });
  const edited = json(app, `(()=>{let s=sessions(${JSON.stringify(d)})[0],x=s.sets[0];return {w:x.w,r:x.r,feel:x.feel,editedAt:x.editedAt||0,sessEditedAt:s.editedAt||0,latest:sessionLatestTs(s)}})()`);
  assert.equal(edited.w, 65);
  assert.equal(edited.r, 9);
  assert.equal(edited.feel, 'just');
  assert.ok(edited.editedAt > 0 && edited.sessEditedAt > 0);
  assert.ok(edited.latest >= edited.editedAt);

  const localSpace = json(app, `normalizeSpace(structuredClone(S()),false)`);
  const remoteOlderNewerSpace = JSON.parse(JSON.stringify(localSpace));
  const remoteSess = remoteOlderNewerSpace.days[d].sessions[0];
  remoteSess.sets[0] = { id: 'e1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: t - 600000 };
  delete remoteSess.editedAt;
  remoteOlderNewerSpace.days[json(app, `today()`)] = { sessions: [], photos: [], kg: 73.5 };
  const merged = json(app, `(()=>{
    const l=normalizeSpace(${JSON.stringify(localSpace)},false),r=normalizeSpace(${JSON.stringify(remoteOlderNewerSpace)},false);
    const out=mergeRealSpaces(l,r,{localTs:1000,remoteTs:2000});
    const s=out.days[${JSON.stringify(d)}].sessions.find(x=>x.id==='sess-edit');
    return {w:s.sets[0].w,r:s.sets[0].r,feel:s.sets[0].feel,editedAt:s.sets[0].editedAt||0,sessEditedAt:s.editedAt||0,ids:s.sets.map(x=>x.id),kg:out.days[${JSON.stringify(json(app, `today()`))}]?.kg,remoteUpdatedAt:2000,localUpdatedAt:1000};
  })()`);
  assert.equal(merged.w, 65, 'offline edit wins despite newer remote unrelated space update');
  assert.equal(merged.r, 9);
  assert.equal(merged.feel, 'just');
  assert.ok(merged.editedAt > 0 && merged.sessEditedAt > 0);
  assert.deepEqual(merged.ids, ['e1', 'e2'], 'other sets remain');
  assert.equal(merged.kg, 73.5, 'remote unrelated body change also preserved');

  // A later remote edit of the same set (higher editedAt) wins field-level.
  const remoteNewer = JSON.parse(JSON.stringify(localSpace));
  const rs = remoteNewer.days[d].sessions[0];
  rs.sets[0] = { ...structuredClone(rs.sets[0]), w: 70, r: 10, feel: 'fail', editedAt: edited.editedAt + 5000 };
  rs.editedAt = edited.sessEditedAt + 5000;
  const merged2 = json(app, `(()=>{
    const l=normalizeSpace(${JSON.stringify(localSpace)},false),r=normalizeSpace(${JSON.stringify(remoteNewer)},false);
    const out=mergeRealSpaces(l,r,{localTs:1000,remoteTs:2000});
    const s=out.days[${JSON.stringify(d)}].sessions.find(x=>x.id==='sess-edit');
    return {w:s.sets[0].w,r:s.sets[0].r,feel:s.sets[0].feel,editedAt:s.sets[0].editedAt||0};
  })()`);
  assert.equal(merged2.w, 70);
  assert.equal(merged2.r, 10);
  assert.equal(merged2.feel, 'fail');
  assert.equal(merged2.editedAt, edited.editedAt + 5000);
});

test('N-P1-4 仅本次替换再同步计划仍替换原计划槽位，不追加第 5 项', () => {
  const app = createApp(new MemoryStorage());
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    let b=db.blank;b.plans[0]=[
      ['杠铃卧推','胸',4,8,'barbell_bench_press','plan-bench'],
      ['上斜哑铃卧推','胸',3,10,'incline_dumbbell_press','plan-incline'],
      ['哑铃肩推','肩',3,10,'dumbbell_shoulder_press','plan-shoulder'],
      ['绳索下压','肱三头肌',3,12,'cable_pushdown','plan-pushdown']
    ];db.blank=normalizeSpace(b,false);saveLocalOnly();newDraft(0,today(),false);handle('skipWarmup');`);
  const oldSlot = json(app, `S().draft.ex[0][5]`);
  run(app, `listScope();`);
  const r1 = json(app, `changeRows(${JSON.stringify(oldSlot)},['cable_chest_fly'],false)`);
  assert.equal(r1.planSynced, false);
  let st = json(app, `(()=>{let d=S().draft,newRow=d.ex[0];return {ex:d.ex.map(r=>r[4]),slots:d.ex.map(r=>r[5]),plan:S().plans[0].map(r=>r[4]),planLen:S().plans[0].length,map:d.replacedFrom?.[newRow[5]]}})()`);
  assert.equal(st.ex[0], 'cable_chest_fly');
  assert.deepEqual(st.plan, ['barbell_bench_press', 'incline_dumbbell_press', 'dumbbell_shoulder_press', 'cable_pushdown']);
  assert.equal(st.planLen, 4);
  assert.equal(st.map?.planSlot, 'plan-bench');
  assert.equal(st.map?.exerciseId, 'barbell_bench_press');
  const tempSlot = st.slots[0];
  const r2 = json(app, `changeRows(${JSON.stringify(tempSlot)},['cable_face_pull'],true)`);
  assert.equal(r2.planSynced, true);
  st = json(app, `(()=>{let d=S().draft,newRow=d.ex[0];return {ex:d.ex.map(r=>r[4]),slots:d.ex.map(r=>r[5]),plan:S().plans[0].map(r=>({id:r[4],slot:r[5]})),map:d.replacedFrom?.[newRow[5]]}})()`);
  assert.equal(st.ex[0], 'cable_face_pull');
  assert.deepEqual(st.plan.map(x => x.id), ['cable_face_pull', 'incline_dumbbell_press', 'dumbbell_shoulder_press', 'cable_pushdown']);
  assert.equal(st.plan[0].slot, 'plan-bench', 'original plan slot preserved');
  assert.equal(st.map?.planSlot, 'plan-bench');
  assert.equal(st.map?.exerciseId, 'cable_face_pull');

  // Replacing an extra temporary action not mapped to the plan must not silently append.
  run(app, `listScope();changeRows('',['crunch']);`);
  const extraSlot = json(app, `S().draft.ex.find(r=>r[4]==='crunch')?.[5]`);
  assert.ok(extraSlot);
  const r3 = json(app, `changeRows(${JSON.stringify(extraSlot)},['hanging_knee_raise'],true)`);
  assert.equal(r3.planSynced, false);
  st = json(app, `({plan:S().plans[0].map(r=>r[4]),hasCrunch:S().draft.ex.some(r=>r[4]==='hanging_knee_raise')})`);
  assert.equal(st.plan.length, 4, 'plan length remains 4; no silent append');
  assert.deepEqual(st.plan, ['cable_face_pull', 'incline_dumbbell_press', 'dumbbell_shoulder_press', 'cable_pushdown']);
  assert.equal(st.hasCrunch, true);
});

test('N-P1-5 并发删组墓碑合并不产生零正式行，空组重建/渲染兜底，rowId 精确绑定', () => {
  const mkDraft = (opts) => {
    const row = (id, warmup = false, done = false, loggedSetId = null) => ({ id, warmup, w: 20, lb: null, pinLevel: null, r: 12, feel: '', done, loggedSetId, touched: true });
    return {
      k: 0, date: '2026-12-20', backfill: false, startedAt: 123456, updatedAt: opts.updatedAt || 2000,
      warmupSlot: opts.warmupSlot ?? 'slot-1',
      ex: [['绳索飞鸟', '胸', opts.target ?? 1, 12, 'cable_chest_fly', 'slot-1']],
      inputs: { 'slot-1': { w: 20, r: 12 } }, entries: opts.entries || { 'slot-1': [] },
      setRows: opts.setRows, activeRowIdx: opts.activeRowIdx || { 'slot-1': 0 }, exNotes: {}, archived: [],
      removedSetRowIds: opts.removedSetRowIds, deadline: 0, activeSet: null, restCollapsed: false, restKind: null, undo: null
    };
  };
  const row = (id, warmup = false, done = false, loggedSetId = null) => ({ id, warmup, w: 20, lb: null, pinLevel: null, r: 12, feel: '', done, loggedSetId, touched: true });
  const rows = [row('warm', true), row('f1'), row('f2'), row('f3'), row('f4')];
  const localA = mkDraft({ setRows: { 'slot-1': [rows[0], rows[4]] }, removedSetRowIds: ['warm', 'f1', 'f2', 'f3'], updatedAt: 3000 });
  const remoteB = mkDraft({ setRows: { 'slot-1': [rows[0], rows[1]] }, removedSetRowIds: ['f2', 'f3', 'f4'], updatedAt: 1000 });
  const app = createApp(new MemoryStorage());
  const merged = json(app, `mergeDraftState(${JSON.stringify(localA)},${JSON.stringify(remoteB)},true)`);
  const mergedRows = merged.setRows['slot-1'];
  assert.ok(mergedRows.length >= 1, 'merged rows never empty');
  assert.ok(mergedRows.filter(r => !r.warmup).length >= 1, 'at least one formal row survives union tombstones');
  assert.ok(mergedRows.some(r => r.id === 'f4'), 'primary surviving row is recovered and its tombstone cancelled');

  // Worst case: union tombstones cover every row (including warmup); merge still creates a pending formal row.
  const localAll = mkDraft({ setRows: { 'slot-1': [rows[0]] }, removedSetRowIds: ['f1', 'f2', 'f3', 'f4'], updatedAt: 4000 });
  const remoteWarm = mkDraft({ setRows: { 'slot-1': [rows[1]] }, removedSetRowIds: ['warm', 'f2', 'f3', 'f4'], updatedAt: 2000 });
  const mergedWorst = json(app, `mergeDraftState(${JSON.stringify(localAll)},${JSON.stringify(remoteWarm)},true)`);
  const worstRows = mergedWorst.setRows['slot-1'];
  assert.ok(worstRows.length >= 1);
  assert.ok(worstRows.filter(r => !r.warmup).length >= 1, 'fallback pending formal row prevents zero-row crash');

  // Missing setRows slot for another exercise must stay lazy (not synthesized as 1 row / target 1).
  const draftMissing = JSON.parse(JSON.stringify(localA));
  draftMissing.ex.push(['杠铃卧推', '胸', 2, 8, 'barbell_bench_press', 'slot-bench']);
  draftMissing.entries['slot-bench'] = [];
  const mergedMissing = json(app, `mergeDraftState(${JSON.stringify(draftMissing)},${JSON.stringify(draftMissing)},true)`);
  assert.ok(!Object.prototype.hasOwnProperty.call(mergedMissing.setRows, 'slot-bench'), 'missing lazy slot is not synthesized during merge');
  assert.equal(mergedMissing.ex.find(r => r[5] === 'slot-bench')[2], 2, 'target groups preserved for unsynthesized slot');

  // ensureSetRows rebuilds empty array and train() renders safely without throwing.
  const app2 = createApp(new MemoryStorage());
  seedWorkout(app2);
  const slotFly = json(app2, `S().draft.ex[0][5]`);
  run(app2, `S().draft.setRows[${JSON.stringify(slotFly)}]=[];`);
  const rebuilt = json(app2, `(()=>{let d=S().draft,row=d.ex[0],list=ensureSetRows(d,row);return {len:list.length,formal:formalRowCount(list),warm:list.filter(x=>x.warmup).length}})()`);
  assert.ok(rebuilt.len >= 2 && rebuilt.formal >= 1 && rebuilt.warm === 1, 'empty arrays rebuild warmup + formal set rows');
  run(app2, `S().draft.setRows[${JSON.stringify(slotFly)}]=[];`);
  const trainHtml = run(app2, `train()`);
  assert.equal(typeof trainHtml, 'string');
  assert.ok(trainHtml.length > 0);

  // Unbound entries link to the exact rowId instead of the first pending row.
  const localRows = mkDraft({ setRows: { 'slot-1': [row('r1'), row('r2')] }, updatedAt: 5000 });
  const remoteRows = mkDraft({
    setRows: { 'slot-1': [row('r1'), row('r2')] },
    entries: { 'slot-1': [{ id: 'e2', rowId: 'r2', slotId: 'slot-1', exerciseId: 'cable_chest_fly', name: '绳索飞鸟', muscle: '胸', mode: 'raw', loggedAt: 300, groupNumber: 1, warmup: false, w: 22, r: 10, rest: null }] },
    updatedAt: 1000
  });
  const linked = json(app, `mergeDraftState(${JSON.stringify(localRows)},${JSON.stringify(remoteRows)},true)`);
  const lr = linked.setRows['slot-1'];
  assert.equal(lr.find(r => r.id === 'r2').done, true);
  assert.equal(lr.find(r => r.id === 'r2').loggedSetId, 'e2');
  assert.equal(lr.find(r => r.id === 'r1').done, false, 'other pending row stays untouched');

  // logRow persists rowId on the logged set.
  const app3 = createApp(new MemoryStorage());
  seedWorkout(app3);
  const flySlot = json(app3, `S().draft.ex[0][5]`);
  logCurrent(app3, { w: 24, r: 12 });
  const logged = json(app3, `(()=>{let d=S().draft,slot=${JSON.stringify(flySlot)},row=d.setRows[slot].find(r=>r.done);let e=d.entries[slot].at(-1);return {rowId:row?.id||null,entryRowId:e?.rowId||null}})()`);
  assert.ok(logged.rowId && logged.rowId === logged.entryRowId, 'logged set carries its source rowId');
});

test('N-P2-2 热身预填提示只输出一次重量与次数', () => {
  const app = createApp(new MemoryStorage());
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;let b=db.blank;b.plans[0]=[['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench']];db.blank=normalizeSpace(b,false);saveLocalOnly();`);
  const d = json(app, `day(-2)`), t = json(app, pastTimestampExpr(-2, 6));
  addSession(app, d, { id: 'prev-w', kind: 0, startedAt: t - 600000, completedAt: t, durationSeconds: 600, sets: [
    { id: 'p1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 40, r: 8, loggedAt: t - 500000 },
    { id: 'p2', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 40, r: 8, loggedAt: t - 400000 }
  ], notes: {}, samplePhotoId: '' });
  run(app, `newDraft(0,today(),false);render();`);
  const out = json(app, `({load:compactLoad({w:40,r:8,mode:'raw'},'kg'),weight:compactWeight({w:40,r:8,mode:'raw'},'kg'),html:train()})`);
  assert.equal(out.load, '40 kg');
  assert.equal(out.weight, '40 kg × 8');
  assert.ok(out.html.includes('正式组已沿用上次成绩：40 kg × 8 次'), 'hint shows load and reps exactly once');
  assert.ok(out.html.includes('（共 2 组）'));
  assert.ok(!out.html.includes('× 8 × 8 次'), 'must not duplicate reps');
});

test('N-P2-3 lb 混合训练的分享卡总训练量与历史/收尾口径一致', () => {
  const app = createApp(new MemoryStorage());
  const out = json(app, `(()=>{
    const lbKg=lb=>lbToKg(lb);
    const sets=[];
    for(let i=0;i<3;i++)sets.push({id:'lb'+i,exerciseId:'cable_pushdown',name:'绳索下压',muscle:'肱三头肌',mode:'raw',loadUnit:'lb',lb:35,w:lbKg(35),r:10,loggedAt:100+i});
    sets.push({id:'side',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',plateScope:'perSide',side:'both',loadUnit:'lb',lb:25,w:lbKg(25),r:10,loggedAt:200});
    const sess={id:'lb-mix',kind:0,startedAt:1,completedAt:2,durationSeconds:300,sets,notes:{},samplePhotoId:''};
    const sm=sessionMetrics(sess),cm=shareCardMetrics(sess),rows=sets.map(s=>({w:s.w,lb:s.lb}));
    return {sessionVol:sm.totalVolume,cardVol:cm.totalVolume,rows,lb35:lbKg(35),lb25:lbKg(25)};
  })()`);
  assert.equal(out.sessionVol, out.cardVol, 'history and share totals use identical ib rounding');
  assert.equal(out.cardVol, 590);
  assert.equal(out.sessionVol, 590);
});

test('N-P2-4 替换/移除正在休息的动作会结束休息，悬空休息可回到原动作或被清理', () => {
  const app = createApp(new MemoryStorage());
  seedWorkout(app, { flyGroups: 2, benchGroups: 1 });
  logCurrent(app, { w: 20, r: 12 });
  let st = json(app, `(()=>{let d=S().draft;return {deadline:d.deadline||0,activeSet:d.activeSet,restKind:d.restKind}})()`);
  assert.ok(st.deadline > 0 && st.activeSet, 'rest is active after logging');
  const slotFly = json(app, `S().draft.ex.find(r=>r[4]==='cable_chest_fly')[5]`);
  run(app, `listScope();changeRows(${JSON.stringify(slotFly)},['cable_face_pull'],false);`);
  st = json(app, `(()=>{let d=S().draft;return {deadline:d.deadline||0,activeSet:d.activeSet,restKind:d.restKind,archived:d.archived.map(r=>r[5]),entries:(d.entries[${JSON.stringify(slotFly)}]||[]).length,cur:d.currentSlot}})()`);
  assert.equal(st.deadline, 0, 'replace ends active rest');
  assert.equal(st.activeSet, null);
  assert.equal(st.restKind, null);
  assert.deepEqual(st.archived, [slotFly], 'archived logged row remains counted');
  assert.equal(st.entries, 1);
  const html = json(app, `train()`);
  assert.ok(!html.includes('restHero') && !html.includes('returnRestOrigin'), 'train page no longer renders rest hero for archived source');

  // Dangling activeRest state is cleaned by train() without throwing.
  const app2 = createApp(new MemoryStorage());
  seedWorkout(app2);
  run(app2, `S().draft.deadline=Date.now()+90000;S().draft.activeSet='missing-set';S().draft.restKind=null;`);
  const cleanHtml = run(app2, `train()`);
  assert.equal(typeof cleanHtml, 'string');
  const cleaned = json(app2, `({deadline:S().draft.deadline||0,activeSet:S().draft.activeSet||null,hasOrigin:${JSON.stringify(cleanHtml.includes('returnRestOrigin'))}})`);
  assert.equal(cleaned.deadline, 0);
  assert.equal(cleaned.activeSet, null);
  assert.equal(cleaned.hasOrigin, false);

  // returnRestOrigin on an archived/missing source ends the dangling rest instead of no-op.
  const app3 = createApp(new MemoryStorage());
  seedWorkout(app3);
  logCurrent(app3, { w: 22, r: 12 });
  const slot3 = json(app3, `S().draft.ex[0][5]`);
  const entryId = json(app3, `S().draft.entries[${JSON.stringify(slot3)}][0].id`);
  run(app3, `(()=>{let d=S().draft;let row=d.ex[0];d.ex.splice(0,1);if(!d.archived)d.archived=[];d.archived.push(row);d.currentSlot=d.ex[0][5];d.activeSet=${JSON.stringify(entryId)};d.deadline=Date.now()+90000;handle('returnRestOrigin');})()`);
  st = json(app3, `(()=>{let d=S().draft;return {deadline:d.deadline||0,activeSet:d.activeSet||null,toast:$('#live').innerHTML}})()`);
  assert.equal(st.deadline, 0);
  assert.equal(st.activeSet, null);
  assert.ok(st.toast.includes('已结束休息'));
});

test('N-P2-5 恢复常用计划动作同步目标组次/次数，并提示目标与顺序差异', () => {
  const app = createApp(new MemoryStorage());
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    let b=db.blank;b.plans[0]=[
      ['绳索飞鸟','胸',2,12,'cable_chest_fly','plan-fly'],
      ['杠铃卧推','胸',3,8,'barbell_bench_press','plan-bench']
    ];db.blank=normalizeSpace(b,false);saveLocalOnly();`);
  const d = json(app, `day(-2)`), t = json(app, pastTimestampExpr(-2, 6));
  addSession(app, d, { id: 'prev-bench-only', kind: 0, startedAt: t - 1800000, completedAt: t, durationSeconds: 1800, sets: [
    { id: 'p1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 40, r: 8, loggedAt: t - 1700000 }
  ], notes: {}, samplePhotoId: '' });
  run(app, `newDraft(0,today(),false);handle('skipWarmup');render();`);
  let diff = json(app, `draftCommonPlanDiff(S().draft)`);
  assert.ok(diff?.missing.some(r => r[4] === 'cable_chest_fly'));
  assert.ok(diff?.targetDiffs?.length >= 1, 'target group/reps mismatch detected');
  let notice = json(app, `draftPlanNotice(S().draft)`);
  assert.ok(notice.includes('目标组次不同'));
  // Complete the seeded bench set so restore must preserve logged progress while expanding to plan 3 groups.
  logCurrent(app, { w: 42.5, r: 8 });
  run(app, `handle('close');`);
  run(app, `restoreCommonPlanActions();`);
  const st = json(app, `(()=>{let d=S().draft,fly=d.ex.find(r=>r[4]==='cable_chest_fly'),bench=d.ex.find(r=>r[4]==='barbell_bench_press');let benchRows=ensureSetRows(d,bench);return {ex:d.ex.map(r=>r[4]),flyTarget:fly?.[2],flyReps:fly?.[3],benchTarget:bench?.[2],benchReps:bench?.[3],benchFormal:formalRowCount(benchRows),benchDone:benchRows.filter(r=>r.done).length,entries:d.entries[bench[5]].length,diff:draftCommonPlanDiff(d),notice:draftPlanNotice(d),replaced:d.replacedFrom||null,toast:$('#live').innerHTML}})()`);
  assert.deepEqual(st.ex, ['cable_chest_fly', 'barbell_bench_press']);
  assert.equal(st.flyTarget, 2);
  assert.equal(st.flyReps, 12);
  assert.equal(st.benchTarget, 3, 'retained bench adopts common plan target groups');
  assert.equal(st.benchReps, 8);
  assert.equal(st.benchFormal, 3, 'rows expanded to plan target');
  assert.equal(st.benchDone, 1, 'already logged set stays completed');
  assert.equal(st.entries, 1);
  assert.equal(st.diff, null);
  assert.equal(st.notice, '');
  assert.ok(st.toast.includes('已恢复常用计划动作'));

  // Order mismatch is also reported and detected.
  const orderDiff = json(app, `(()=>{let d=structuredClone(S().draft);d.ex=[d.ex[1],d.ex[0]];d.seededFrom=d.seededFrom||{date:'x'};d.replacedFrom=null;let diff=draftCommonPlanDiff(d);return {orderMismatch:!!diff?.orderMismatch,notice:draftPlanNotice(d)}})()`);
  assert.equal(orderDiff.orderMismatch, true);
  assert.ok(orderDiff.notice.includes('动作顺序不同'));
});

test('N-P2-6 弹窗打开时间/遮罩按下起点状态记录，点击遮罩关闭需满足守卫条件', () => {
  const app = createApp(new MemoryStorage());
  const before = Date.now();
  run(app, `modal('结束本次训练？','<p>确认</p>','actionSheet');`);
  // Re-opening modal refreshes open time and resets any backdrop press state.
  run(app, `dlgBackdropDownAt=Date.now();const first=dialogOpenedAt;modal('再次确认','<p>确认</p>','actionSheet');window.__dlgFirst=first;`);
  const st = json(app, `({open:$('#dlg').open,openedAt:dialogOpenedAt,backdropAt:dlgBackdropDownAt,first:window.__dlgFirst})`);
  assert.equal(st.open, true);
  assert.ok(st.openedAt >= before && st.openedAt <= Date.now());
  assert.ok(st.openedAt >= st.first, 'opening a fresh modal updates dialogOpenedAt');
  assert.equal(st.backdropAt, 0, 'backdrop press timestamp resets when modal opens');
});

test('N-P2-7 轮换弹层展示已含日禁用、撤销/重做入口与保底提示', () => {
  const app = createApp(new MemoryStorage());
  run(app, `S().order=[0,1,2];S().pos=0;openRotationSheet();`);
  let html = json(app, `$('#dlg').innerHTML`);
  assert.ok(html.includes('添加循环日（已存在的不重复添加）'));
  assert.ok(html.includes('已含 推日') && html.includes('已含 拉日') && html.includes('已含 腿日'));
  assert.ok((html.match(/data-a="rotAdd"/g) || []).length === 1);
  run(app, `handle('rotAdd','3');`);
  html = json(app, `$('#dlg').innerHTML`);
  assert.ok(html.includes('已含 休息日'));
  assert.ok(html.includes('四日循环已完整'));
  assert.ok(!html.includes('data-a="rotAdd"'));
  assert.ok(html.includes('data-a="undoOrder"'));
  // After one reorder, both undo and redo wiring becomes available as appropriate.
  run(app, `orderCommit('rotation','0',['1','2','0','3']);`);
  html = json(app, `$('#dlg').innerHTML`);
  assert.ok(html.includes('data-a="undoOrder"'));
  run(app, `undoOrder('rotation');`);
  html = json(app, `$('#dlg').innerHTML`);
  assert.ok(html.includes('data-a="redoOrder"'), 'redo link appears after undo');
  assert.deepEqual(json(app, `S().order`), [0, 1, 2, 3]);
  // Keep at least one day: removing when only one day remains is blocked.
  run(app, `S().order=[2];S().pos=0;executeUnifiedSwipeRemove('rotationDay','0');`);
  assert.deepEqual(json(app, `S().order`), [2]);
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
if (process.exitCode) console.error(`\n${passed}/${tests.length} ux-round2 tests passed`);
else console.log(`\n${passed}/${tests.length} ux-round2 tests passed`);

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

test('练中删待做组：目标组数立即减少，设置保存不回补，完成剩余最后组进入动作间休息并可整场结束', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  seedWorkout(app);
  const slotFly = json(app, `S().draft.ex[0][5]`);
  const slotBench = json(app, `S().draft.ex[1][5]`);
  logCurrent(app, { w: 20, r: 12 }); skipRest(app);
  logCurrent(app, { w: 22.5, r: 12 });

  const before = json(app, `(()=>{let d=S().draft,rows=d.setRows[${JSON.stringify(slotFly)}];return {
    rows:rows.map(r=>r.id),lastPendingId:rows.at(-1).id,activeId:rows[activeRowIndex(d,d.ex[0])].id,
    entries:d.entries[${JSON.stringify(slotFly)}].length,target:d.ex[0][2],planTarget:S().plans[0][0][2],
    stale:structuredClone(d),deadline:d.deadline,activeSet:d.activeSet
  }})()`);
  const staleRemote = before.stale;
  deleteSet(app, slotFly, before.lastPendingId);

  const deleted = json(app, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);
    let wasCollapsed=d.restCollapsed;d.restCollapsed=true;let railHtml=train();d.restCollapsed=wasCollapsed;
    openSetListSheet();
    return {
      rowIds:rows.map(r=>r.id),formal:formalRowCount(rows),target:row[2],planTarget:S().plans[0][0][2],
      entries:d.entries[${JSON.stringify(slotFly)}].length,removedSetRowIds:d.removedSetRowIds||[],
      removedEntryIds:d.removedEntryIds||[],activeIdx:d.activeRowIdx[${JSON.stringify(slotFly)}],
      activeId:rows[activeRowIndex(d,row)].id,railHtml,sheetHtml:$('#dlg').innerHTML,html:train(),
      deadline:d.deadline,activeSet:d.activeSet
    };
  })()`);
  assert.equal(deleted.deadline, before.deadline, 'deleting a pending set during rest keeps the running rest timer');
  assert.equal(deleted.activeSet, before.activeSet);
  assert.equal(deleted.formal, 3, 'formal set count drops immediately after deleting a pending set');
  assert.equal(deleted.rowIds.length, 4, 'keeps warmup + remaining 3 formal rows');
  assert.ok(!deleted.rowIds.includes(before.lastPendingId));
  assert.equal(deleted.target, 3, 'draft exercise target groups follow remaining set rows');
  assert.equal(deleted.planTarget, 4, 'deleting one in-workout set must not erase the common plan target');
  assert.equal(deleted.entries, 2);
  assert.ok(deleted.removedSetRowIds.includes(before.lastPendingId), 'pending row deletion records a row tombstone');
  assert.equal(deleted.activeId, before.activeId, 'deleting a later row keeps the current row stable');
  assert.ok(deleted.railHtml.includes('2/3 组'));
  assert.ok(deleted.sheetHtml.includes('正式 3 组'), 'set list sheet reflects remaining formal sets');
  assert.ok(!deleted.html.includes('/4 组'));

  // Saving unrelated exercise settings (displayed target groups unchanged) must not readd the removed row.
  const shownGroups = submitTargetForm(app, slotFly, 'cable_chest_fly');
  assert.equal(shownGroups, 3, 'target form shows the reduced current draft target');
  const afterSettings = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    rowIds:rows.map(r=>r.id),formal:formalRowCount(rows),target:row[2],entries:d.entries[${JSON.stringify(slotFly)}].length,
    removedSetRowIds:d.removedSetRowIds||[],dlg:$('#dlg').open
  }})()`);
  assert.equal(afterSettings.formal, 3, 'saving action settings after deletion must not re-add rows up to stale target');
  assert.equal(afterSettings.target, 3);
  assert.equal(afterSettings.entries, 2);
  assert.ok(afterSettings.removedSetRowIds.includes(before.lastPendingId));
  assert.equal(afterSettings.dlg, false);

  // Reload preserves the reduced draft and tombstone.
  const reopened = createApp(storage);
  const reloaded = json(reopened, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    rowIds:rows.map(r=>r.id),formal:formalRowCount(rows),target:row[2],removedSetRowIds:d.removedSetRowIds||[]
  }})()`);
  assert.equal(reloaded.formal, 3);
  assert.ok(!reloaded.rowIds.includes(before.lastPendingId));
  assert.equal(reloaded.target, 3);
  assert.ok(reloaded.removedSetRowIds.includes(before.lastPendingId));

  // Stale remote draft newer or older: union must honor row tombstone and refresh target groups.
  const localDraft = json(app, `structuredClone(S().draft)`);
  const mergedLocalNewer = json(app, `mergeDraftState(${JSON.stringify(localDraft)},${JSON.stringify(staleRemote)},true)`);
  const skewedRemote = JSON.parse(JSON.stringify(staleRemote));
  skewedRemote.updatedAt = Number(localDraft.updatedAt) + 60000;
  const mergedRemoteNewer = json(app, `mergeDraftState(${JSON.stringify(localDraft)},${JSON.stringify(skewedRemote)},false)`);
  for (const [label, merged] of [['local newer', mergedLocalNewer], ['remote newer', mergedRemoteNewer]]) {
    const rows = merged.setRows[slotFly];
    assert.equal(formalCount(rows), 3, `${label}: deleted pending set must stay deleted`);
    assert.ok(!rows.some(r => r.id === before.lastPendingId), `${label}: removed row id must not resurrect`);
    assert.equal(merged.ex[0][2], 3, `${label}: merged target follows merged set rows`);
    assert.ok(merged.removedSetRowIds.includes(before.lastPendingId), `${label}: tombstone carried through merge`);
  }

  // Completing the remaining last formal set must recognize exercise completion -> between-exercise rest.
  logCurrent(app, { w: 25, r: 12 });
  const lastFly = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    entries:d.entries[${JSON.stringify(slotFly)}].length,formal:formalRowCount(rows),done:rows.filter(r=>!r.warmup).every(r=>r.done),
    exerciseDone:isExerciseDone(d,row),restKind:d.restKind,deadline:d.deadline,currentSlot:d.currentSlot,
    dialog:$('#dlg').open,allDonePrompted:d.allDonePrompted,rowIds:rows.map(r=>r.id),target:row[2]
  }})()`);
  assert.equal(lastFly.entries, 3);
  assert.equal(lastFly.formal, 3);
  assert.equal(lastFly.exerciseDone, true);
  assert.equal(lastFly.restKind, 'exercise', 'finishing last remaining set after deletion starts between-exercise rest');
  assert.ok(lastFly.deadline > Date.now());
  assert.equal(lastFly.currentSlot, slotFly);
  assert.equal(lastFly.dialog, false, 'more exercises remain, so no finish confirmation yet');
  assert.equal(lastFly.allDonePrompted, false);
  assert.equal(lastFly.target, 3);
  assert.ok(!lastFly.rowIds.includes(before.lastPendingId));

  // Sync merge after completion must not revive the deleted row.
  const completedDraft = json(app, `structuredClone(S().draft)`);
  const completedMerge = json(app, `mergeDraftState(${JSON.stringify(completedDraft)},${JSON.stringify(skewedRemote)},false)`);
  assert.equal(formalCount(completedMerge.setRows[slotFly]), 3);
  assert.ok(!completedMerge.setRows[slotFly].some(r => r.id === before.lastPendingId));
  assert.equal(completedMerge.entries[slotFly].length, 3);
  assert.equal(json(app, `isExerciseDone(${JSON.stringify(completedMerge)},${JSON.stringify(completedMerge.ex[0])})`), true);

  skipRest(app);
  assert.equal(json(app, `S().draft.currentSlot`), slotBench, 'skip between rest advances to the next exercise');
  logCurrent(app, { w: 40, r: 8 }); skipRest(app);
  logCurrent(app, { w: 42.5, r: 8 });
  const finishPrompt = json(app, `(()=>{let d=S().draft;return {
    dialog:$('#dlg').open,allDone:allFormalSetsDone(d),flag:d.allDonePrompted,total:recorded(d).length,
    flyRows:formalRowCount(d.setRows[${JSON.stringify(slotFly)}]),benchRows:formalRowCount(d.setRows[${JSON.stringify(slotBench)}])
  }})()`);
  assert.equal(finishPrompt.dialog, true, 'all formal sets done across whole session opens finish confirmation');
  assert.equal(finishPrompt.allDone, true);
  assert.equal(finishPrompt.flag, true);
  assert.equal(finishPrompt.total, 5, '2 fly sets before delete + 1 remaining fly + 2 bench');
  assert.equal(finishPrompt.flyRows, 3);
  assert.equal(finishPrompt.benchRows, 2);

  run(app, `handle('close');handle('done');`);
  const finished = json(app, `(()=>{let s=sessions(today())[0],m=sessionMetrics(s);return {
    draft:!!S().draft,sessions:sessions(today()).length,sets:s.sets.length,flySets:s.sets.filter(x=>x.exerciseId==='cable_chest_fly').length,
    metricSets:m.setCount,planTarget:S().plans[0][0][2]
  }})()`);
  assert.equal(finished.draft, false);
  assert.equal(finished.sessions, 1);
  assert.equal(finished.sets, 5);
  assert.equal(finished.flySets, 3, 'saved session contains only the 3 remaining fly sets');
  assert.equal(finished.metricSets, 5);
  assert.equal(finished.planTarget, 3, 'explicit target form save syncs the common plan target as before');
});

test('练中删已完成组：行与记录同时移除、组号重排，完成剩余组后同步/刷新不复活并正确弹出结束确认', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  seedWorkout(app);
  const slotFly = json(app, `S().draft.ex[0][5]`);
  logCurrent(app, { w: 20, r: 12 }); skipRest(app);
  logCurrent(app, { w: 22.5, r: 12 }); skipRest(app);
  const before = json(app, `(()=>{let d=S().draft,rows=d.setRows[${JSON.stringify(slotFly)}];return {
    rowIds:rows.map(r=>r.id),doneRowId:rows[2].id,doneEntryId:d.entries[${JSON.stringify(slotFly)}][1].id,
    activeId:rows[activeRowIndex(d,d.ex[0])].id,nextId:rows[3].id,stale:structuredClone(d)
  }})()`);
  const staleRemote = before.stale;
  deleteSet(app, slotFly, before.doneRowId);

  const deleted = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);let a=d.entries[${JSON.stringify(slotFly)}];return {
    rowIds:rows.map(r=>r.id),formal:formalRowCount(rows),target:row[2],entries:a.map(s=>({id:s.id,groupNumber:s.groupNumber})),
    removedSetRowIds:d.removedSetRowIds||[],removedEntryIds:d.removedEntryIds||[],activeId:rows[activeRowIndex(d,row)].id,
    html:train(),deadline:d.deadline,dialog:$('#dlg').open
  }})()`);
  assert.equal(deleted.formal, 3);
  assert.ok(!deleted.rowIds.includes(before.doneRowId));
  assert.equal(deleted.entries.length, 1);
  assert.ok(!deleted.entries.some(x => x.id === before.doneEntryId));
  assert.equal(deleted.entries[0].groupNumber, 1, 'remaining formal entry group numbers renumber from 1');
  assert.ok(deleted.removedSetRowIds.includes(before.doneRowId), 'deleted completed row has row tombstone');
  assert.ok(deleted.removedEntryIds.includes(before.doneEntryId), 'deleted completed entry has entry tombstone');
  assert.equal(deleted.activeId, before.nextId, 'deleting an earlier completed row keeps the same current row after index shift');
  assert.equal(deleted.target, 3);
  assert.equal(deleted.deadline, 0);
  assert.ok(deleted.html.includes('1/3 组'));

  // Stale remote newer or local newer must not revive either row or entry.
  const localDraft = json(app, `structuredClone(S().draft)`);
  const skewedRemote = JSON.parse(JSON.stringify(staleRemote));
  skewedRemote.updatedAt = Number(localDraft.updatedAt) + 60000;
  for (const merged of [
    json(app, `mergeDraftState(${JSON.stringify(localDraft)},${JSON.stringify(staleRemote)},true)`),
    json(app, `mergeDraftState(${JSON.stringify(localDraft)},${JSON.stringify(skewedRemote)},false)`)
  ]) {
    const rows = merged.setRows[slotFly];
    assert.equal(formalCount(rows), 3);
    assert.ok(!rows.some(r => r.id === before.doneRowId), 'stale remote completed row must stay removed');
    assert.equal(merged.entries[slotFly].length, 1);
    assert.ok(!merged.entries[slotFly].some(x => x.id === before.doneEntryId));
    assert.equal(merged.ex[0][2], 3);
    assert.ok(merged.removedSetRowIds.includes(before.doneRowId));
    assert.ok(merged.removedEntryIds.includes(before.doneEntryId));
  }

  const reopened = createApp(storage);
  const reloadScript = `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    formal:formalRowCount(rows),rowIds:rows.map(r=>r.id),entries:d.entries[${JSON.stringify(slotFly)}].length,target:row[2],
    removedSetRowIds:d.removedSetRowIds||[],removedEntryIds:d.removedEntryIds||[]
  }})()`;
  const reloaded = json(reopened, reloadScript);
  assert.equal(reloaded.formal, 3);
  assert.ok(!reloaded.rowIds.includes(before.doneRowId));
  assert.equal(reloaded.entries, 1);
  assert.equal(reloaded.target, 3);
  assert.ok(reloaded.removedEntryIds.includes(before.doneEntryId));

  // Complete the two remaining fly sets: first normal rest, second completes action -> between rest.
  logCurrent(app, { w: 25, r: 12 });
  let step = json(app, `(()=>{let d=S().draft;return {entries:d.entries[${JSON.stringify(slotFly)}].length,restKind:d.restKind||null,dialog:$('#dlg').open,deadline:d.deadline}})()`);
  assert.equal(step.entries, 2);
  assert.equal(step.restKind, null, 'still one pending formal set, so normal set rest only');
  assert.ok(step.deadline > Date.now());
  assert.equal(step.dialog, false);
  skipRest(app);
  logCurrent(app, { w: 27.5, r: 12 });
  step = json(app, `(()=>{let d=S().draft;return {entries:d.entries[${JSON.stringify(slotFly)}].length,restKind:d.restKind||null,dialog:$('#dlg').open,deadline:d.deadline}})()`);
  assert.equal(step.entries, 3);
  assert.equal(step.restKind, 'exercise');
  assert.ok(step.deadline > Date.now());
  assert.equal(step.dialog, false);
  skipRest(app);
  logCurrent(app, { w: 40, r: 8 }); skipRest(app);
  logCurrent(app, { w: 42.5, r: 8 });
  assert.equal(json(app, `$('#dlg').open && allFormalSetsDone(S().draft)`), true);
  run(app, `handle('close');handle('done');`);
  const saved = json(app, `(()=>{let s=sessions(today())[0];return {sets:s.sets.length,planTarget:S().plans[0][0][2],fly:s.sets.filter(x=>x.exerciseId==='cable_chest_fly').map(x=>({w:x.w,group:x.groupNumber}))}})()`);
  assert.equal(saved.sets, 5);
  assert.equal(saved.planTarget, 4, 'deleting sets alone must not modify the common plan template');
  assert.deepEqual(saved.fly.map(x => x.w), [20, 25, 27.5]);
  assert.deepEqual(saved.fly.map(x => x.group), [1, 2, 3]);
});

test('手动加一组：两个入口都同步目标组数，合并保留新增组，完成后才触发结束确认', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  seedWorkout(app, { flyGroups: 3 });
  const slotFly = json(app, `S().draft.ex[0][5]`);
  logCurrent(app, { w: 20, r: 12 }); skipRest(app);
  logCurrent(app, { w: 22.5, r: 12 }); skipRest(app);
  const staleBeforeAdd = json(app, `structuredClone(S().draft)`);

  // Add via the set-list sheet button.
  run(app, `handle('addSetRowInSheet');`);
  const added = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    formal:formalRowCount(rows),target:row[2],newId:rows.at(-1).id,activeId:rows[activeRowIndex(d,row)].id,
    sheet:$('#dlg').innerHTML,removed:d.removedSetRowIds||null
  }})()`);
  assert.equal(added.formal, 4);
  assert.equal(added.target, 4, 'manual add updates current draft target groups');
  assert.equal(added.activeId, staleBeforeAdd.setRows[slotFly].at(-1).id, 'add set preserves the current pending group');
  assert.ok(added.sheet.includes('正式 4 组'));
  assert.equal(added.removed, null, 'adding rows creates no row tombstones');

  // Stale remote with 3 rows does not erase the manually added row and refreshed target stays 4.
  const localAfterAdd = json(app, `structuredClone(S().draft)`);
  const skewedStale = JSON.parse(JSON.stringify(staleBeforeAdd));
  skewedStale.updatedAt = Number(localAfterAdd.updatedAt) + 60000;
  for (const merged of [
    json(app, `mergeDraftState(${JSON.stringify(localAfterAdd)},${JSON.stringify(staleBeforeAdd)},true)`),
    json(app, `mergeDraftState(${JSON.stringify(localAfterAdd)},${JSON.stringify(skewedStale)},false)`)
  ]) {
    const rows = merged.setRows[slotFly];
    assert.equal(formalCount(rows), 4, 'manual added row survives stale remote merge');
    assert.ok(rows.some(r => r.id === added.newId));
    assert.equal(merged.ex[0][2], 4);
  }

  // Return to third formal row first, complete it: one pending added row remains -> rest only, no finish prompt.
  run(app, `handle('close');handle('selectRow','3');`);
  logCurrent(app, { w: 25, r: 12 });
  let step = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    formal:formalRowCount(rows),done:rows.filter(r=>!r.warmup&&r.done).length,restKind:d.restKind||null,dialog:$('#dlg').open,activeId:rows[activeRowIndex(d,row)].id,newId:rows.at(-1).id
  }})()`);
  assert.equal(step.formal, 4);
  assert.equal(step.done, 3);
  assert.equal(step.restKind, null);
  assert.equal(step.dialog, false, 'added pending set prevents premature finish confirmation');
  assert.equal(step.activeId, step.newId, 'next pending wraps to the added group');
  skipRest(app);
  logCurrent(app, { w: 27.5, r: 12 });
  step = json(app, `(()=>{let d=S().draft;return {restKind:d.restKind||null,dialog:$('#dlg').open,entries:d.entries[${JSON.stringify(slotFly)}].length}})()`);
  assert.equal(step.entries, 4);
  assert.equal(step.restKind, 'exercise', 'completing the added fourth group completes the exercise');
  assert.equal(step.dialog, false);
  skipRest(app);
  logCurrent(app, { w: 40, r: 8 }); skipRest(app);
  logCurrent(app, { w: 42.5, r: 8 });
  assert.equal(json(app, `$('#dlg').open && allFormalSetsDone(S().draft)`), true, 'finish confirmation appears after added group completes');
  run(app, `handle('close');handle('done');`);
  assert.equal(json(app, `sessions(today())[0].sets.length`), 6);

  // Delete a pending group by lowering the target count in the settings form: same tombstone must be recorded.
  const storage2 = new MemoryStorage();
  const app2 = createApp(storage2);
  seedWorkout(app2, { flyGroups: 4 });
  const slot2 = json(app2, `S().draft.ex[0][5]`);
  const pendingBefore = json(app2, `S().draft.setRows[${JSON.stringify(slot2)}].at(-1).id`);
  const stale2 = json(app2, `structuredClone(S().draft)`);
  const shown2 = submitTargetForm(app2, slot2, 'cable_chest_fly', { groups: 3 });
  assert.equal(shown2, 4);
  const lowered = json(app2, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    rowIds:rows.map(r=>r.id),formal:formalRowCount(rows),target:row[2],removedSetRowIds:d.removedSetRowIds||[],
    entries:d.entries[${JSON.stringify(slot2)}].length,planTarget:S().plans[0][0][2]
  }})()`);
  assert.equal(lowered.formal, 3, 'lowering target groups removes trailing pending raw rows');
  assert.ok(!lowered.rowIds.includes(pendingBefore));
  assert.ok(lowered.removedSetRowIds.includes(pendingBefore), 'target-form row removal writes row tombstone');
  assert.equal(lowered.target, 3);
  assert.equal(lowered.planTarget, 3);
  const mergedLowered = json(app2, `mergeDraftState(structuredClone(S().draft),${JSON.stringify(stale2)},false)`);
  assert.equal(formalCount(mergedLowered.setRows[slot2]), 3);
  assert.ok(!mergedLowered.setRows[slot2].some(r => r.id === pendingBefore), 'row removed via target form cannot be revived by stale merge');

  // Second entry: group rail "+ 组" also updates target count and persists.
  const storage3 = new MemoryStorage();
  const app3 = createApp(storage3);
  seedWorkout(app3, { flyGroups: 3 });
  const slot3 = json(app3, `S().draft.ex[0][5]`);
  run(app3, `handle('addSetRow');`);
  const railAdded = json(app3, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {formal:formalRowCount(rows),target:row[2],html:train()}})()`);
  assert.equal(railAdded.formal, 4);
  assert.equal(railAdded.target, 4);
  assert.ok(railAdded.html.includes('0/4 组'));
  const app3Reload = createApp(storage3);
  assert.equal(json(app3Reload, `(()=>{let d=S().draft,row=d.ex[0];return {formal:formalRowCount(ensureSetRows(d,row)),target:row[2]}})()`).formal, 4);
});

test('同步合并：删除墓碑跨端组合并、远端新增组保留、旧数据无墓碑仍兼容', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  seedWorkout(app);
  const slotFly = json(app, `S().draft.ex[0][5]`);
  logCurrent(app, { w: 20, r: 12 }); skipRest(app);
  const before = json(app, `(()=>{let d=S().draft,rows=d.setRows[${JSON.stringify(slotFly)}];return {
    stale:structuredClone(d),pendingId:rows.at(-1).id,doneId:rows[1].id,doneEntryId:d.entries[${JSON.stringify(slotFly)}][0].id
  }})()`);

  // Delete both a completed set and a pending set locally.
  deleteSet(app, slotFly, before.doneId);
  deleteSet(app, slotFly, before.pendingId);
  const local = json(app, `structuredClone(S().draft)`);
  assert.equal(json(app, `formalRowCount(S().draft.setRows[${JSON.stringify(slotFly)}])`), 2);
  assert.equal(json(app, `S().draft.ex[0][2]`), 2);

  // Remote stale draft newer plus a brand-new cross-device logged set.
  const remote = JSON.parse(JSON.stringify(before.stale));
  remote.updatedAt = Number(local.updatedAt) + 90000;
  const remoteEntry = {
    id: 'remote-new-fly-set', slotId: slotFly, exerciseId: 'cable_chest_fly', name: '绳索飞鸟', muscle: '胸',
    mode: 'raw', loggedAt: Date.now() + 20, groupNumber: 2, warmup: false, w: 30, r: 12,
    rest: { startedAt: Date.now(), plannedSeconds: 90, addedSeconds: 0, actualSeconds: null, skipped: false, reason: null, endedAt: null }
  };
  remote.entries[slotFly].push(remoteEntry);
  remote.setRows[slotFly].splice(1, 0, {
    id: 'remote-new-row', warmup: false, w: 30, lb: null, pinLevel: null, r: 12, feel: '', done: true,
    loggedSetId: remoteEntry.id, touched: true
  });
  const merged = json(app, `mergeDraftState(${JSON.stringify(local)},${JSON.stringify(remote)},false)`);
  const rows = merged.setRows[slotFly];
  assert.ok(!rows.some(r => r.id === before.doneId || r.id === before.pendingId), 'both deleted rows stay gone even when remote is newer');
  assert.ok(rows.some(r => r.id === 'remote-new-row'), 'new group logged on another device survives union merge');
  assert.equal(formalCount(rows), 3, '2 remaining local formal rows + 1 remote-new formal row');
  assert.ok(!merged.entries[slotFly].some(x => x.id === before.doneEntryId));
  assert.equal(merged.entries[slotFly].length, 1);
  assert.equal(merged.entries[slotFly][0].id, remoteEntry.id);
  assert.equal(merged.ex[0][2], 3, 'merged target groups match merged formal rows');
  assert.ok(merged.removedSetRowIds.includes(before.doneId) && merged.removedSetRowIds.includes(before.pendingId));
  assert.ok(merged.removedEntryIds.includes(before.doneEntryId));

  // Full real-space merge preserves row tombstones and cross-device set.
  const mergedSpace = json(app, `(()=>{
    const l=normalizeSpace({...S(),draft:${JSON.stringify(local)}},false);
    const r=normalizeSpace({...S(),draft:${JSON.stringify(remote)}},false);
    const out=mergeRealSpaces(l,r,{localTs:1000,remoteTs:2000});
    return {rows:out.draft.setRows[${JSON.stringify(slotFly)}].map(x=>({id:x.id,done:!!x.done})),entries:out.draft.entries[${JSON.stringify(slotFly)}].map(x=>x.id),
      removedSetRowIds:out.draft.removedSetRowIds||[],removedEntryIds:out.draft.removedEntryIds||[],target:out.draft.ex[0][2]};
  })()`);
  assert.ok(!mergedSpace.rows.some(r => r.id === before.doneId || r.id === before.pendingId));
  assert.ok(mergedSpace.rows.some(r => r.id === 'remote-new-row' && r.done));
  assert.equal(mergedSpace.rows.length, 4, 'warmup + 3 formal after merge');
  assert.deepEqual(mergedSpace.entries, [remoteEntry.id]);
  assert.equal(mergedSpace.target, 3);
  assert.ok(mergedSpace.removedSetRowIds.includes(before.doneId) && mergedSpace.removedSetRowIds.includes(before.pendingId));
  assert.ok(mergedSpace.removedEntryIds.includes(before.doneEntryId));

  // Legacy drafts without updatedAt/removedSetRowIds still merge additively without inventing tombstones.
  const legacy = json(app, `(()=>{
    const base={k:0,date:today(),backfill:false,startedAt:424242,warmupSlot:null,ex:[['绳索飞鸟','胸',2,12,'cable_chest_fly','leg']],
      inputs:{leg:{w:20,r:12}},entries:{leg:[]},setRows:{leg:[]},activeRowIdx:{},exNotes:{},archived:[],deadline:0,activeSet:null,
      restCollapsed:false,restKind:null,undo:null};
    const mk=(id,loggedAt)=>({id,slotId:'leg',exerciseId:'cable_chest_fly',name:'绳索飞鸟',muscle:'胸',mode:'raw',loggedAt,groupNumber:1,warmup:false,w:20,r:12,rest:null});
    const row=(i,done,loggedSetId)=>({id:'r'+i,warmup:false,w:20,lb:null,pinLevel:null,r:12,feel:'',done,loggedSetId,touched:true});
    const l={...base,entries:{leg:[mk('old-1',1)]},setRows:{leg:[row(0,true,'old-1'),row(1,false,null)]}};
    const r={...base,entries:{leg:[mk('old-1',1),mk('old-2',2)]},setRows:{leg:[row(0,true,'old-1'),row(1,true,'old-2'),row(2,false,null)]}};
    const out=mergeDraftState(l,r,false);
    return {ids:out.entries.leg.map(x=>x.id).sort(),done:out.setRows.leg.map(x=>x.done),hasRemovedSetRows:Array.isArray(out.removedSetRowIds)};
  })()`);
  assert.deepEqual(legacy.ids, ['old-1', 'old-2']);
  assert.deepEqual(legacy.done, [true, true, false]);
  assert.equal(legacy.hasRemovedSetRows, false);
});

test('离线删除待做组/已完成组后重连：云端清理墓碑，重新拉取与刷新后不复活并仍可正常完成训练', async () => {
  const storage = new MemoryStorage();
  const backend = createFakeBackend();
  const navigator = { onLine: true, userAgent: 'node-test' };
  const app = createApp(storage, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl, navigator });
  seedWorkout(app);
  const slotFly = json(app, `S().draft.ex[0][5]`);
  const slotBench = json(app, `S().draft.ex[1][5]`);
  run(app, `localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();`);
  await waitFor(() => json(app, `!syncInFlight && syncInitialized`), 'initial sync settle');
  logCurrent(app, { w: 20, r: 12 });
  await waitFor(() => {
    const draft = backend.snapshot().state?.blank?.draft;
    return draft && draft.entries?.[slotFly]?.length === 1 && json(app, `!syncInFlight && !syncMeta.pendingPush`);
  }, 'baseline set uploaded');
  const ids = json(app, `(()=>{let d=S().draft,rows=d.setRows[${JSON.stringify(slotFly)}];return {
    doneId:rows[1].id,doneEntryId:d.entries[${JSON.stringify(slotFly)}][0].id,pendingId:rows.at(-1).id
  }})()`);

  navigator.onLine = false;
  run(app, `window.dispatchEvent(new Event('offline'));`);
  deleteSet(app, slotFly, ids.doneId);
  deleteSet(app, slotFly, ids.pendingId);
  await sleep(60);
  const offline = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    formal:formalRowCount(rows),rowIds:rows.map(r=>r.id),entries:d.entries[${JSON.stringify(slotFly)}].length,target:row[2],
    removedSetRowIds:d.removedSetRowIds||[],removedEntryIds:d.removedEntryIds||[],pending:syncMeta.pendingPush,status:syncStatus
  }})()`);
  assert.equal(offline.formal, 2);
  assert.equal(offline.entries, 0);
  assert.equal(offline.target, 2);
  assert.ok(offline.removedSetRowIds.includes(ids.doneId) && offline.removedSetRowIds.includes(ids.pendingId));
  assert.ok(offline.removedEntryIds.includes(ids.doneEntryId));
  assert.equal(offline.pending, true);
  assert.ok(JSON.stringify(backend.snapshot().state).includes(ids.doneEntryId), 'server still holds stale set while offline');
  assert.ok(backend.snapshot().state.blank.draft.setRows[slotFly].some(r => r.id === ids.pendingId));

  navigator.onLine = true;
  run(app, `window.dispatchEvent(new Event('online'));`);
  await waitFor(() => {
    const draft = backend.snapshot().state?.blank?.draft;
    if (!draft) return false;
    const rows = draft.setRows?.[slotFly] || [];
    return rows.length === 3 && !rows.some(r => r.id === ids.doneId || r.id === ids.pendingId)
      && (draft.entries?.[slotFly] || []).length === 0
      && (draft.removedSetRowIds || []).includes(ids.doneId)
      && (draft.removedSetRowIds || []).includes(ids.pendingId)
      && (draft.removedEntryIds || []).includes(ids.doneEntryId);
  }, 'reconnect sync clears stale rows/entry on server', 8000);
  await waitFor(() => json(app, `!syncInFlight && !syncMeta.pendingPush`), 'reconnect sync settle');

  // Pull/resume path must not revive rows.
  run(app, `document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('pageshow'));resumeSelfHostSync('online',true);`);
  await sleep(250);
  run(app, `tick();settle(S().draft);render();save();`);
  let local = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    formal:formalRowCount(rows),rowIds:rows.map(r=>r.id),entries:d.entries[${JSON.stringify(slotFly)}].length,target:row[2],
    removedSetRowIds:d.removedSetRowIds||[]
  }})()`);
  assert.equal(local.formal, 2);
  assert.equal(local.entries, 0);
  assert.equal(local.target, 2);
  assert.ok(!local.rowIds.includes(ids.doneId) && !local.rowIds.includes(ids.pendingId));

  // Reload keeps deletions and still allows completing the remaining sets normally.
  const reopened = createApp(storage, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl, navigator });
  const reloaded = json(reopened, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    formal:formalRowCount(rows),target:row[2],entries:d.entries[${JSON.stringify(slotFly)}].length,removedSetRowIds:d.removedSetRowIds||[]
  }})()`);
  assert.equal(reloaded.formal, 2);
  assert.equal(reloaded.target, 2);
  assert.equal(reloaded.entries, 0);
  assert.ok(reloaded.removedSetRowIds.includes(ids.doneId) && reloaded.removedSetRowIds.includes(ids.pendingId));

  // Continue in original app: two remaining fly sets -> between rest -> bench -> finish confirm.
  run(app, `S().draft.currentSlot=${JSON.stringify(slotFly)};S().draft.activeRowIdx[${JSON.stringify(slotFly)}]=1;syncDraftInput(S().draft,S().draft.ex[0],ensureSetRows(S().draft,S().draft.ex[0])[1]);`);
  logCurrent(app, { w: 24, r: 12 }); skipRest(app);
  logCurrent(app, { w: 26, r: 12 });
  assert.equal(json(app, `S().draft.restKind`), 'exercise');
  assert.equal(json(app, `$('#dlg').open`), false);
  skipRest(app);
  assert.equal(json(app, `S().draft.currentSlot`), slotBench);
  logCurrent(app, { w: 40, r: 8 }); skipRest(app);
  logCurrent(app, { w: 42.5, r: 8 });
  assert.equal(json(app, `$('#dlg').open && allFormalSetsDone(S().draft)`), true);
  run(app, `handle('close');handle('done');`);
  assert.equal(json(app, `sessions(today())[0].sets.length`), 4, 'session contains 2 remaining fly + 2 bench sets only');
  run(app, `handleSyncClearKey();`);
});

test('在途同步竞态：删待做组上传响应未返回时继续同步，云端旧草稿与重拉都不复活该组', async () => {
  const storage = new MemoryStorage();
  const backend = createFakeBackend();
  const app = createApp(storage, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl });
  seedWorkout(app);
  const slotFly = json(app, `S().draft.ex[0][5]`);
  run(app, `localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();`);
  await waitFor(() => json(app, `!syncInFlight && syncInitialized`), 'initial sync settle');
  logCurrent(app, { w: 20, r: 12 }); skipRest(app);
  await waitFor(() => {
    const draft = backend.snapshot().state?.blank?.draft;
    return draft && draft.entries?.[slotFly]?.length === 1 && json(app, `!syncInFlight && !syncMeta.pendingPush`);
  }, 'first set uploaded');
  const pendingId = json(app, `S().draft.setRows[${JSON.stringify(slotFly)}].at(-1).id`);

  // Second logged set POST stays in flight after server stored draft with the still-pending 4th row.
  backend.holdNextPostResponse();
  logCurrent(app, { w: 22.5, r: 12 });
  await backend.waitForPostInFlight();
  const serverDuringFlight = backend.snapshot();
  assert.equal(serverDuringFlight.state.blank.draft.entries[slotFly].length, 2);
  assert.ok(serverDuringFlight.state.blank.draft.setRows[slotFly].some(r => r.id === pendingId), 'server snapshot still holds deleted-later row during POST');
  assert.equal(json(app, `syncInFlight`), true);

  deleteSet(app, slotFly, pendingId);
  const during = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    formal:formalRowCount(rows),rowIds:rows.map(r=>r.id),entries:d.entries[${JSON.stringify(slotFly)}].length,target:row[2],
    removedSetRowIds:d.removedSetRowIds||[],pending:syncMeta.pendingPush
  }})()`);
  assert.equal(during.formal, 3);
  assert.equal(during.entries, 2);
  assert.equal(during.target, 3);
  assert.ok(!during.rowIds.includes(pendingId));
  assert.ok(during.removedSetRowIds.includes(pendingId));
  assert.equal(during.pending, true);

  backend.releaseHeldPost();
  await waitFor(() => {
    const draft = backend.snapshot().state?.blank?.draft;
    if (!draft) return false;
    const rows = draft.setRows?.[slotFly] || [];
    return rows.length === 4 && !rows.some(r => r.id === pendingId)
      && (draft.removedSetRowIds || []).includes(pendingId)
      && (draft.entries?.[slotFly] || []).length === 2;
  }, 'queued sync removes deleted pending group from server', 8000);
  await waitFor(() => json(app, `!syncInFlight && !syncMeta.pendingPush`), 'queued sync settles');
  await sleep(700);
  run(app, `document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('pageshow'));tick();settle(S().draft);render();save();`);
  await sleep(200);
  const afterMerge = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {
    formal:formalRowCount(rows),rowIds:rows.map(r=>r.id),entries:d.entries[${JSON.stringify(slotFly)}].length,target:row[2],
    removedSetRowIds:d.removedSetRowIds||[],serverRows:${JSON.stringify(backend.snapshot().state?.blank?.draft?.setRows?.[slotFly]?.map(r => r.id) || [])}
  }})()`);
  assert.equal(afterMerge.formal, 3, 'in-flight response/merge must not readd deleted pending group');
  assert.ok(!afterMerge.rowIds.includes(pendingId));
  assert.ok(!afterMerge.serverRows.includes(pendingId));
  assert.equal(afterMerge.entries, 2);
  assert.equal(afterMerge.target, 3);
  assert.ok(afterMerge.removedSetRowIds.includes(pendingId));

  // Refresh local storage and complete remaining set: must trigger between-exercise rest, not stale pending.
  const reopened = createApp(storage, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl });
  const reloaded = json(reopened, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {formal:formalRowCount(rows),target:row[2],removedSetRowIds:d.removedSetRowIds||[]}})()`);
  assert.equal(reloaded.formal, 3);
  assert.equal(reloaded.target, 3);
  assert.ok(reloaded.removedSetRowIds.includes(pendingId));
  logCurrent(app, { w: 25, r: 12 });
  assert.equal(json(app, `S().draft.restKind`), 'exercise');
  assert.equal(json(app, `$('#dlg').open`), false);
  run(app, `handleSyncClearKey();`);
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
if (process.exitCode) console.error(`\n${passed}/${tests.length} delete-set tests passed`);
else console.log(`\n${passed}/${tests.length} delete-set tests passed`);

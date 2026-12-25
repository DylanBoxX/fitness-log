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

test('P0-1 草稿动作移除/归档墓碑：同步不回活动 ex、归档只保留 archived、丢弃后不复活、重加新 slot 清理墓碑', () => {
  const app = createApp(new MemoryStorage());
  seedWorkout(app);
  const slotFly = json(app, `S().draft.ex[0][5]`);
  const slotBench = json(app, `S().draft.ex[1][5]`);
  logCurrent(app, { w: 20, r: 12 });
  const loggedEntryId = json(app, `S().draft.entries[${JSON.stringify(slotFly)}][0].id`);
  const staleRemote = json(app, `structuredClone(S().draft)`);

  run(app, `S().draft.currentSlot=${JSON.stringify(slotFly)};executeUnifiedSwipeRemove('trainMove',${JSON.stringify(slotFly)});`);
  const archived = json(app, `(()=>{let d=S().draft;return {exSlots:d.ex.map(r=>r[5]),archivedSlots:d.archived.map(r=>r[5]),tombRemoved:d.removedSlots||[],tombArchived:d.archivedSlots||[],entries:d.entries[${JSON.stringify(slotFly)}]?.length||0,recorded:recorded(d).length,current:d.currentSlot}})()`);
  assert.deepEqual(archived.exSlots, [slotBench], 'removed action leaves active ex');
  assert.deepEqual(archived.archivedSlots, [slotFly], 'logged action is kept once in archived');
  assert.ok(archived.tombArchived.includes(slotFly), 'archived slot tombstone recorded');
  assert.ok(!archived.tombRemoved.includes(slotFly), 'archive tombstone is distinct from discarded removal');
  assert.equal(archived.entries, 1);
  assert.equal(archived.recorded, 1, 'archived sets still count toward this workout');
  assert.equal(archived.current, slotBench);

  const localDraft = json(app, `structuredClone(S().draft)`);
  const skewed = JSON.parse(JSON.stringify(staleRemote));
  skewed.updatedAt = Number(localDraft.updatedAt) + 60000;
  for (const merged of [
    json(app, `mergeDraftState(${JSON.stringify(localDraft)},${JSON.stringify(staleRemote)},true)`),
    json(app, `mergeDraftState(${JSON.stringify(localDraft)},${JSON.stringify(skewed)},false)`)
  ]) {
    assert.ok(!merged.ex.some(r => r[5] === slotFly), 'archived slot never rejoins active ex after merge');
    assert.equal(merged.archived.filter(r => r[5] === slotFly).length, 1, 'archived row appears exactly once');
    assert.equal(merged.entries[slotFly].length, 1, 'archived entries survive merge once');
    assert.ok(merged.archivedSlots.includes(slotFly));
    assert.ok(!merged.removedSlots?.includes(slotFly));
  }

  run(app, `handle('discardArchivedEx',${JSON.stringify(slotFly)});handle('discardArchivedEx',${JSON.stringify(slotFly)});`);
  const discarded = json(app, `(()=>{let d=S().draft;return {archived:d.archived.length,entries:Object.prototype.hasOwnProperty.call(d.entries,${JSON.stringify(slotFly)}),removed:d.removedSlots||[],archivedSlots:d.archivedSlots||[],removedEntries:d.removedEntryIds||[]}})()`);
  assert.equal(discarded.archived, 0);
  assert.equal(discarded.entries, false);
  assert.ok(discarded.removed.includes(slotFly));
  assert.ok(!discarded.archivedSlots.includes(slotFly));
  assert.ok(discarded.removedEntries.includes(loggedEntryId));
  const afterDiscard = json(app, `mergeDraftState(structuredClone(S().draft),${JSON.stringify(staleRemote)},false)`);
  assert.ok(!afterDiscard.ex.some(r => r[5] === slotFly));
  assert.ok(!afterDiscard.archived.some(r => r[5] === slotFly), 'discarded archived action does not resurrect');
  assert.equal((afterDiscard.entries[slotFly] || []).length, 0);
  assert.ok(!afterDiscard.removedSlots?.includes(slotFly) === false);

  // Unlogged removal + re-adding the same exercise from library uses a new slot and clears only its new-slot tombstone.
  const app2 = createApp(new MemoryStorage());
  seedWorkout(app2);
  const oldFly = json(app2, `S().draft.ex[0][5]`);
  const oldBench = json(app2, `S().draft.ex[1][5]`);
  const stale2 = json(app2, `structuredClone(S().draft)`);
  run(app2, `executeUnifiedSwipeRemove('trainMove',${JSON.stringify(oldBench)});`);
  let d2 = json(app2, `(()=>{let d=S().draft;return {ex:d.ex.map(r=>r[5]),archived:d.archived.length,removedSlots:d.removedSlots||[],archivedSlots:d.archivedSlots||[]}})()`);
  assert.deepEqual(d2.ex, [oldFly]);
  assert.equal(d2.archived, 0);
  assert.ok(d2.removedSlots.includes(oldBench));
  run(app2, `listScope();changeRows('',['barbell_bench_press']);`);
  d2 = json(app2, `(()=>{let d=S().draft;return {ex:d.ex.map(r=>({id:r[4],slot:r[5]})),removedSlots:d.removedSlots||[],archivedSlots:d.archivedSlots||[],entries:d.entries}})()`);
  assert.equal(d2.ex.length, 2);
  const newBench = d2.ex.find(r => r.id === 'barbell_bench_press');
  assert.ok(newBench && newBench.slot !== oldBench, 're-added action gets a fresh slot id');
  assert.ok(d2.removedSlots.includes(oldBench), 'old removed slot remains tombstoned');
  assert.ok(!d2.removedSlots.includes(newBench.slot), 'new slot has no stale tombstone');
  const merged2 = json(app2, `mergeDraftState(structuredClone(S().draft),${JSON.stringify(stale2)},false)`);
  assert.ok(!merged2.ex.some(r => r[5] === oldBench), 'old slot cannot resurrect');
  assert.ok(merged2.ex.some(r => r[5] === newBench.slot), 'fresh re-added slot survives merge');
});

test('H-1 双端不同 startedAt 草稿不静默丢失：保留冲突草稿、可切换恢复、忽略后不再同步回灌', () => {
  const app = createApp(new MemoryStorage());
  seedWorkout(app);
  logCurrent(app, { w: 20, r: 12 });
  const local = json(app, `structuredClone(S().draft)`);
  const remote = json(app, `(()=>{
    let d=structuredClone(S().draft);
    d.startedAt=Number(d.startedAt)-5000;d.date=day(-1);d.updatedAt=Number(d.updatedAt)-1000;
    d.currentSlot='remote-bench';d.ex=[['杠铃卧推','胸',2,8,'barbell_bench_press','remote-bench']];
    d.entries={'remote-bench':[{id:'remote-set',slotId:'remote-bench',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',loggedAt:Date.now()-4000,groupNumber:1,warmup:false,w:40,r:8,rest:null}]};
    d.setRows={'remote-bench':[{id:'remote-row',warmup:false,w:40,lb:null,pinLevel:null,r:8,feel:'',done:true,loggedSetId:'remote-set',touched:true}]};
    d.inputs={'remote-bench':{w:40,r:8}};d.activeRowIdx={'remote-bench':0};d.archived=[];d.exNotes={};
    delete d.removedSlots;delete d.archivedSlots;delete d.removedSetRowIds;delete d.removedEntryIds;
    return d;
  })()`);
  const localWinner = json(app, `mergeDraftState(${JSON.stringify(local)},${JSON.stringify(remote)},true)`);
  assert.equal(localWinner.startedAt, local.startedAt);
  assert.equal(Object.values(localWinner.entries).flat().length, 1);
  assert.ok(Array.isArray(localWinner.conflictDrafts) && localWinner.conflictDrafts.length === 1);
  assert.equal(localWinner.conflictDrafts[0].entries['remote-bench'][0].id, 'remote-set');
  const remoteWinner = json(app, `mergeDraftState(${JSON.stringify(local)},${JSON.stringify(remote)},false)`);
  assert.equal(remoteWinner.startedAt, remote.startedAt);
  assert.equal(remoteWinner.conflictDrafts[0].entries[local.currentSlot][0].id, local.entries[local.currentSlot][0].id);

  const mergedSpace = json(app, `(()=>{
    const base=structuredClone(S());base.draft=null;base.days={};base.draftConflicts=[];delete base.dismissedDraftConflictIds;
    const l=normalizeSpace({...structuredClone(base),draft:${JSON.stringify(local)}},false);
    const r=normalizeSpace({...structuredClone(base),draft:${JSON.stringify(remote)}},false);
    const out=mergeRealSpaces(l,r,{localTs:2000,remoteTs:1000});
    return {draftStart:out.draft?.startedAt,activeEntries:Object.values(out.draft?.entries||{}).flat().length,conflicts:(out.draftConflicts||[]).map(c=>({start:c.startedAt,entry:Object.values(c.entries||{}).flat().map(s=>s.id)}))};
  })()`);
  assert.equal(mergedSpace.draftStart, local.startedAt);
  assert.equal(mergedSpace.activeEntries, 1);
  assert.equal(mergedSpace.conflicts.length, 1);
  assert.deepEqual(mergedSpace.conflicts[0].entry, ['remote-set']);

  // UI recovery: restoring swaps drafts while preserving both, and dismissing records a tombstone.
  const ui = createApp(new MemoryStorage());
  seedWorkout(ui);
  logCurrent(ui, { w: 21, r: 12 });
  const uiLocalId = json(ui, `Object.values(S().draft.entries).flat()[0].id`);
  run(ui, `S().draftConflicts=normalizeDraftConflicts([${JSON.stringify(remote)}]);render();`);
  assert.ok(json(ui, `home().includes('发现另一设备的未完成训练草稿')`));
  run(ui, `restoreDraftConflict(0);`);
  let state = json(ui, `(()=>{let d=S().draft;return {startedAt:d.startedAt,remoteEntry:d.entries['remote-bench']?.[0]?.id||null,conflicts:(S().draftConflicts||[]).map(c=>c.startedAt),dismissed:S().dismissedDraftConflictIds||[]}})()`);
  assert.equal(state.remoteEntry, 'remote-set', 'restored conflict becomes active draft with its logged set');
  assert.equal(state.conflicts.length, 1, 'previous active draft is preserved as conflict');
  assert.equal(state.dismissed.length, 0, 'restoring a conflict must not mark it permanently dismissed');
  run(ui, `restoreDraftConflict(0);`);
  state = json(ui, `(()=>{let d=S().draft;return {startedAt:d.startedAt,entries:Object.values(d.entries).flat().map(s=>s.id),conflicts:(S().draftConflicts||[]).map(c=>({start:c.startedAt,entries:Object.values(c.entries).flat().map(s=>s.id)})),dismissed:S().dismissedDraftConflictIds||[]}})()`);
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0], uiLocalId);
  assert.equal(state.conflicts.length, 1, 'first conflict draft remains preserved after switching back');
  assert.equal(state.conflicts[0].start, remote.startedAt);
  assert.equal(state.dismissed.length, 0, 'switching conflict drafts twice must not add dismissed tombstones');
  run(ui, `discardDraftConflict(0);`);
  assert.equal(json(ui, `(S().draftConflicts||[]).length`), 0);
  const lateMerge = json(ui, `(()=>{
    const l=normalizeSpace(structuredClone(S()),false);
    const r=normalizeSpace({...structuredClone(S()),draftConflicts:normalizeDraftConflicts([${JSON.stringify(remote)}]),dismissedDraftConflictIds:[]},false);
    const out=mergeRealSpaces(l,r,{localTs:2000,remoteTs:1000});
    return (out.draftConflicts||[]).length;
  })()`);
  assert.equal(lateMerge, 0, 'dismissed conflict is not re-added by stale remote union');
});

test('P1-2/P1-7 继续训练后加组/改组重置结束确认、唯一正式组禁改热身、下一组不回跳未跳过热身', () => {
  const app = createApp(new MemoryStorage());
  seedWorkout(app, { flyGroups: 2, benchGroups: 2 });
  const slots = json(app, `S().draft.ex.map(r=>r[5])`);
  const [slotFly, slotBench] = slots;
  run(app, `executeUnifiedSwipeRemove('trainMove',${JSON.stringify(slotBench)});`);
  logCurrent(app, { w: 20, r: 12 }); skipRest(app);
  logCurrent(app, { w: 22.5, r: 12 });
  assert.equal(json(app, `$('#dlg').open && S().draft.allDonePrompted`), true);
  run(app, `handle('close');handle('addSetRow');`);
  let state = json(app, `(()=>{let d=S().draft;return {open:$('#dlg').open,flag:d.allDonePrompted,rows:formalRowCount(d.setRows[${JSON.stringify(slotFly)}]),activeId:d.setRows[${JSON.stringify(slotFly)}][activeRowIndex(d,d.ex[0])].id}})()`);
  assert.equal(state.open, false);
  assert.equal(state.flag, false, 'adding pending formal set resets finish prompt state');
  assert.equal(state.rows, 3);
  logCurrent(app, { w: 25, r: 12 });
  state = json(app, `(()=>({open:$('#dlg').open,flag:S().draft.allDonePrompted,allDone:allFormalSetsDone(S().draft)}))()`);
  assert.equal(state.open, true, 'completing new last formal set reopens finish confirmation');
  assert.equal(state.flag, true);
  assert.equal(state.allDone, true);

  // Convert newly added last set to warmup then back to a pending/complete formal set resets prompt state.
  run(app, `handle('close');handle('uncheckSetInSheet','3');handle('selectRow','3');handle('sheetWarmup','1');`);
  state = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=d.setRows[${JSON.stringify(slotFly)}];return {formal:formalRowCount(rows),warmup:rows.filter(r=>r.warmup).length,flag:d.allDonePrompted,open:$('#dlg').open}})()`);
  assert.equal(state.formal, 2);
  assert.equal(state.warmup, 2);
  assert.equal(state.flag, false);

  // P1-7: single remaining formal set cannot be converted to warmup; hint copy adapts dynamically.
  const app2 = createApp(new MemoryStorage());
  seedWorkout(app2, { flyGroups: 1, benchGroups: 1 });
  const slot2 = json(app2, `S().draft.ex[0][5]`);
  run(app2, `executeUnifiedSwipeRemove('trainMove',${JSON.stringify(json(app2, 'S().draft.ex[1][5]'))});`);
  run(app2, `handle('sheetWarmup','1');`);
  let guarded = json(app2, `(()=>{let d=S().draft,row=d.ex[0],rows=d.setRows[${JSON.stringify(slot2)}];return {formal:formalRowCount(rows),curWarmup:!!rows[activeRowIndex(d,row)].warmup,toast:$('#live').innerHTML}})()`);
  assert.equal(guarded.formal, 1, 'last formal set must stay formal');
  assert.ok(guarded.toast.includes('至少保留 1 组正式组'));
  run(app2, `openSetListSheet();`);
  const hint1 = json(app2, `$('#dlg').innerHTML`);
  assert.ok(hint1.includes('当前仅剩 1 组正式组') && hint1.includes('保底不可移除'));
  run(app2, `handle('close');handle('addSetRow');openSetListSheet();`);
  const hint2 = json(app2, `$('#dlg').innerHTML`);
  assert.ok(hint2.includes('至少保留 1 组正式组') && !hint2.includes('当前仅剩 1 组正式组'));

  // nextPending fallback must not jump back to an unskipped warmup row after the last formal set.
  const app3 = createApp(new MemoryStorage());
  seedWorkout(app3, { flyGroups: 1, benchGroups: 1 });
  run(app3, `executeUnifiedSwipeRemove('trainMove',${JSON.stringify(json(app3, 'S().draft.ex[1][5]'))});handle('selectRow','1');`);
  const formalRowId = json(app3, `S().draft.setRows[${JSON.stringify(json(app3, 'S().draft.ex[0][5]'))}][1].id`);
  logCurrent(app3, { w: 30, r: 8 });
  const noJump = json(app3, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),idx=activeRowIndex(d,row);return {idx,activeId:rows[idx].id,warmup:!!rows[idx].warmup,open:$('#dlg').open}})()`);
  assert.equal(noJump.open, true);
  assert.equal(noJump.warmup, false, 'completing final formal set must not make the pending warmup row current');
  assert.equal(noJump.activeId, formalRowId);
});

test('P1-3 休息−15s跨零钳制与结束原因：endedAt>=startedAt、actualSeconds>=0、addedSeconds不失真、时长不含确认等待', () => {
  const app = createApp(new MemoryStorage());
  seedWorkout(app, { flyGroups: 1, benchGroups: 1 });
  run(app, `executeUnifiedSwipeRemove('trainMove',${JSON.stringify(json(app, 'S().draft.ex[1][5]'))});S().preferences.cable_chest_fly={...S().preferences.cable_chest_fly,mode:'raw',seconds:5,warmupSeconds:5};saveLocalOnly();`);
  run(app, `globalThis.__fakeNow=${pastTimestampExpr(-1, 0)};Date.now=()=>globalThis.__fakeNow;lock=0;`);
  logCurrent(app, { w: 20, r: 12 });
  const started = json(app, `(()=>{let d=S().draft,row=d.ex[0],entry=d.entries[row[5]][0];return {startedAt:entry.rest.startedAt,deadline:d.deadline}})()`);
  run(app, `globalThis.__fakeNow+=1000;handle('shorten');`);
  const shortened = json(app, `(()=>{let d=S().draft,row=d.ex[0],entry=d.entries[row[5]][0],r=entry.rest;return {deadline:d.deadline,reason:r.reason,skipped:r.skipped,endedAt:r.endedAt,actualSeconds:r.actualSeconds,addedSeconds:r.addedSeconds,planned:r.plannedSeconds,html:history().includes('手动减时')||restText(entry).includes('手动减时')}})()`);
  assert.equal(shortened.deadline, 0);
  assert.equal(shortened.reason, 'shorten');
  assert.notEqual(shortened.reason, 'natural');
  assert.equal(shortened.endedAt, started.startedAt + 1000);
  assert.ok(shortened.endedAt >= started.startedAt);
  assert.equal(shortened.actualSeconds, 1);
  assert.ok(shortened.actualSeconds >= 0);
  assert.equal(shortened.addedSeconds, -4, 'clamped shorten keeps addedSeconds consistent with planned 5s and 1s elapsed');
  assert.ok(shortened.addedSeconds >= -shortened.planned);
  assert.equal(shortened.html, true);

  // Finish confirmation waiting hours later must not inflate active duration nor use negative rest spans.
  run(app, `handle('close');globalThis.__fakeNow+=3*3600*1000;handle('finish');handle('done');`);
  const done = json(app, `(()=>{let s=sessions(today()).at(-1);return {duration:s.durationSeconds,metric:sessionMetrics(s).durationSeconds,reason:s.sets[0].rest.reason,ended:s.sets[0].rest.endedAt,started:s.sets[0].rest.startedAt}})()`);
  assert.ok(done.duration >= 1 && done.duration <= 10, 'duration excludes three-hour confirmation wait: ' + done.duration);
  assert.equal(done.metric, done.duration);
  assert.ok(done.ended >= done.started);
  assert.equal(done.reason, 'shorten');
});

test('P1-4 过去日期标为休息：不进今日收尾页、不改轮换，summaryView kind=3 按 backfill 区分文案', () => {
  const app = createApp(new MemoryStorage());
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;db.blank.days={};db.blank.todayPlans={};saveLocalOnly();`);
  const past = json(app, `day(-2)`);
  run(app, `S().pos=1;S().override=null;page='home';selected=today();markRestDay(${JSON.stringify(past)});`);
  const state = json(app, `(()=>{let s=sessions(${JSON.stringify(past)})[0];return {page,selected,pos:S().pos,override:S().override,summary:summaryInfo,session:s&&{kind:s.kind,backfill:s.backfill,sets:s.sets.length},toast:$('#live').innerHTML,hasSummary:page==='summary'}})()`);
  assert.equal(state.hasSummary, false);
  assert.equal(state.page, 'home');
  assert.equal(state.pos, 1, 'backfilled rest day must not advance today rotation');
  assert.equal(state.session.kind, 3);
  assert.equal(state.session.backfill, true);
  assert.ok(/已将\s*\d+\s*月\s*\d+\s*日标为休息，不影响今日轮换/.test(state.toast), state.toast);
  const pastSummary = json(app, `(()=>{let s=sessions(${JSON.stringify(past)})[0];summaryInfo={date:${JSON.stringify(past)},sessionId:s.id};let h=summaryView();return {hasPastCopy:h.includes('已标为休息日')&&h.includes('不影响今日轮换'),badToday:h.includes('今日休息已记录')||h.includes('轮换已推进')}})()`);
  assert.equal(pastSummary.hasPastCopy, true);
  assert.equal(pastSummary.badToday, false);
  const todaySummary = json(app, `(()=>{let dt=today(),s={id:'today-rest',kind:3,startedAt:Date.now(),completedAt:Date.now(),durationSeconds:0,sets:[],notes:{},samplePhotoId:''};S().days[dt]??={sessions:[],photos:[]};S().days[dt].sessions.push(s);summaryInfo={date:dt,sessionId:s.id};let h=summaryView();return {today:h.includes('今日休息已记录')&&h.includes('轮换已推进')}})()`);
  assert.equal(todaySummary.today, true);
});

test('P1-5/P2-5/P2-9 分享口径统一：单侧不翻倍、自重训练文案数据、零秒休息不计入平均', () => {
  const app = createApp(new MemoryStorage());
  const r = json(app, `(()=>{
    const load=s=>shareCardSetLoad(s);
    const mixed={id:'mixed',kind:0,startedAt:1,completedAt:2,durationSeconds:600,sets:[
      {id:'p1',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w:15,r:10,side:'both',plateScope:'perSide'},
      {id:'p2',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w:30,r:10,side:'total',plateScope:'total'}
    ],notes:{},samplePhotoId:''};
    const body={id:'body',kind:0,startedAt:1,completedAt:2,durationSeconds:300,sets:[
      {id:'b1',exerciseId:'crunch',name:'卷腹',muscle:'核心',mode:'body',w:0,r:20},
      {id:'b2',exerciseId:'crunch',name:'卷腹',muscle:'核心',mode:'body',w:0,r:15},
      {id:'b3',exerciseId:'hanging_knee_raise',name:'悬垂举膝',muscle:'核心',mode:'body',w:0,r:12}
    ],notes:{},samplePhotoId:''};
    const zeroRest={id:'zero',kind:0,startedAt:1,completedAt:2,durationSeconds:60,sets:[
      {id:'z1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,rest:{startedAt:1,plannedSeconds:90,addedSeconds:0,actualSeconds:0,skipped:true,reason:'next'}},
      {id:'z2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,rest:{startedAt:2,plannedSeconds:90,addedSeconds:0,actualSeconds:0,skipped:true,reason:'skip'}}
    ],notes:{},samplePhotoId:''};
    const validRest={...zeroRest,id:'valid',sets:[zeroRest.sets[0],{...zeroRest.sets[1],rest:{startedAt:2,plannedSeconds:90,addedSeconds:0,actualSeconds:60,skipped:false,reason:'natural'}}]};
    const l=load({w:15,side:'both',plateScope:'perSide',r:10});
    const total=load({w:30,side:'total',plateScope:'total',r:10});
    const mixedList=shareCardExerciseList(mixed);
    return {
      perSide:l,total,
      mixedMetrics:shareCardMetrics(mixed),mixedSession:sessionMetrics(mixed),mixedList,
      bodyMetrics:shareCardMetrics(body),bodyList:shareCardExerciseList(body),
      zeroMetrics:sessionMetrics(zeroRest),zeroNote:restPacingNote(sessionMetrics(zeroRest),null),
      zeroSummary:(()=>{summaryInfo={date:today(),sessionId:'nope'};let s=zeroRest;S().days[today()]??={sessions:[],photos:[]};S().days[today()].sessions=[s];summaryInfo={date:today(),sessionId:'zero'};return summaryView()})(),
      validMetrics:sessionMetrics(validRest)
    };
  })()`);
  assert.equal(r.perSide.value, 15);
  assert.equal(r.perSide.basis, 'perSide');
  assert.equal(r.total.value, 30);
  assert.equal(r.mixedMetrics.totalVolume, 450);
  assert.equal(r.mixedMetrics.totalVolume, r.mixedSession.totalVolume, 'share and history total volume agree');
  assert.equal(r.mixedList[0].scopeLabel, '单侧/总重');
  assert.equal(r.mixedList[0].avgWeight, 22.5);
  assert.equal(r.bodyMetrics.bodyweightOnly, true);
  assert.equal(r.bodyMetrics.totalVolume, 0);
  assert.equal(r.bodyMetrics.totalReps, 47, 'bodyweight main metric exposes completed reps');
  assert.equal(r.bodyList[0].bodyweightOnly, true);
  assert.equal(r.bodyList[0].avgWeight, 0, 'existing numeric avgWeight field remains compatible');
  assert.equal(r.zeroMetrics.avgRestSeconds, null);
  assert.equal(r.zeroMetrics.restSampleCount, 0);
  assert.ok(r.zeroNote.includes('本次未记录有效休息时长'));
  assert.ok(r.zeroSummary.includes('本次未记录有效休息时长'));
  assert.ok(!r.zeroSummary.includes('已建立节奏基线'));
  assert.equal(r.validMetrics.avgRestSeconds, 60);
  assert.equal(r.validMetrics.restSampleCount, 1);
});

test('P1-6/P2-6 趋势默认口径选当前范围最近口径、空范围给可点击历史口径与组数、零历史空态无空引号', () => {
  const app = createApp(new MemoryStorage());
  run(app, `(()=>{
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    let sp=db.blank;sp.days={};
    let old=day(-400),recent=day(-1);
    const mk=(id,date,w,plateScope,side,r,at)=>({id,exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w,plateScope,side,r,loggedAt:at});
    sp.days[old]={sessions:[{id:'old-total',kind:0,startedAt:1,completedAt:2,durationSeconds:60,sets:[mk('o1',old,40,'total','total',8,1)],notes:{},samplePhotoId:''}],photos:[]};
    sp.days[recent]={sessions:[{id:'recent-side',kind:0,startedAt:1,completedAt:2,durationSeconds:60,sets:[mk('r1',recent,15,'perSide','both',10,1),mk('r2',recent,15,'perSide','both',10,2)],notes:{},samplePhotoId:''}],photos:[]};
    saveLocalOnly();
  })()`);
  const tr = json(app, `(()=>{
    page='trend';routes={};trendName='plate_iso_shoulder_press';range=30;
    let h=trend();let basis=route().basis;
    let buttons=[...h.matchAll(/data-a="routeBasis"[^>]*>(.*?)<\\/button>/g)].map(m=>m[1]);
    return {basis,h,basisButtons:buttons,emptyRange:false};
  })()`);
  assert.equal(tr.basis, '单侧挂片', 'default basis should pick the recent in-range basis, not the oldest out-of-range total basis');
  assert.ok(tr.h.includes('单侧挂片 · 当前 2 组'));
  assert.ok(tr.h.includes('挂片总重 · 历史 1 组'));
  const emptyBasis = json(app, `(()=>{
    page='trend';routes={};trendName='plate_iso_shoulder_press';range=30;route().basis='挂片总重';
    let h=trend();
    return {h};
  })()`);
  assert.ok(emptyBasis.h.includes('当前范围暂无记录'));
  assert.ok(emptyBasis.h.includes('可切换其他历史口径'));
  assert.ok(emptyBasis.h.includes('单侧挂片（当前范围 2 组）'));
  assert.ok(emptyBasis.h.includes('挂片总重（历史 1 组）'));

  const emptyApp = createApp(new MemoryStorage());
  run(emptyApp, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;saveLocalOnly();page='trend';routes={};trendName='';trendSearchQ='';`);
  run(emptyApp, `renderTrendExerciseList();`);
  const emptyList = json(emptyApp, `({html:$('#trendExerciseList').innerHTML,clearHidden:$('#clearTrendSearchBtn').hidden})`);
  assert.ok(emptyList.html.includes('完成训练后'));
  assert.ok(!emptyList.html.includes('「」'));
  assert.ok(!emptyList.html.includes('未找到包含'));
  assert.equal(emptyList.clearHidden, true);
  run(emptyApp, `trendSearchQ='zzz';renderTrendExerciseList();`);
  const searchList = json(emptyApp, `({html:$('#trendExerciseList').innerHTML,clearHidden:$('#clearTrendSearchBtn').hidden})`);
  assert.ok(searchList.html.includes('未找到包含「zzz」'));
  assert.equal(searchList.clearHidden, false);
  const emptyPage = json(emptyApp, `trend()`);
  assert.ok(emptyPage.includes('暂无训练记录'));
  assert.ok(!emptyPage.includes('「」'));
});

test('P2-3 跨动作悬浮休息条展开不抢当前动作，并保留回到原动作入口', () => {
  const app = createApp(new MemoryStorage());
  seedWorkout(app);
  const [slotFly, slotBench] = json(app, `S().draft.ex.map(r=>r[5])`);
  logCurrent(app, { w: 20, r: 12 });
  assert.equal(json(app, `S().draft.restKind||null`), null);
  run(app, `handle('jump',${JSON.stringify(slotBench)});`);
  let s = json(app, `(()=>{let d=S().draft;return {current:d.currentSlot,collapsed:d.restCollapsed,html:train()}})()`);
  assert.equal(s.current, slotBench);
  assert.equal(s.collapsed, true, 'switching exercise collapses into floating rest pill');
  assert.ok(s.html.includes('floatRestBar'));
  run(app, `handle('expandRest');`);
  s = json(app, `(()=>{let d=S().draft;return {current:d.currentSlot,collapsed:d.restCollapsed,html:train()}})()`);
  assert.equal(s.current, slotBench, 'expanding rest controls must not switch current exercise');
  assert.equal(s.collapsed, false);
  assert.ok(s.html.includes('class="restHero'));
  assert.ok(s.html.includes('回到原动作'));
  assert.ok(s.html.includes('回到原动作'));
  run(app, `handle('returnRestOrigin');`);
  s = json(app, `(()=>{let d=S().draft;return {current:d.currentSlot,collapsed:d.restCollapsed,html:train()}})()`);
  assert.equal(s.current, slotFly);
  assert.equal(s.collapsed, false);
  assert.ok(s.html.includes('休息'));
});

test('P2-4 首页草稿计数按正式/热身分开且热身首屏提示正式组已沿用上次', () => {
  const app = createApp(new MemoryStorage());
  const old = json(app, `day(-2)`);
  const doneAt = json(app, `dateObj(day(-2)).getTime()+6*3600000`);
  addSession(app, old, { id: 'prev-bench', kind: 0, startedAt: doneAt - 1800000, completedAt: doneAt, durationSeconds: 1800, sets: [
    { id: 'pb1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 40, r: 8, loggedAt: doneAt - 1700000 }
  ], notes: {}, samplePhotoId: '' });
  run(app, `S().days[day(-2)]=S().days[${JSON.stringify(old)}];saveLocalOnly();`);
  // Ensure storage has prior session before creating draft.
  const storage = new MemoryStorage();
  const app2 = createApp(storage);
  run(app2, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;S().days={};S().plans[0]=[['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench']];saveLocalOnly();`);
  addSession(app2, old, { id: 'prev-bench', kind: 0, startedAt: doneAt - 1800000, completedAt: doneAt, durationSeconds: 1800, sets: [
    { id: 'pb1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 40, r: 8, loggedAt: doneAt - 1700000 },
    { id: 'pb2', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 40, r: 8, loggedAt: doneAt - 1690000 },
    { id: 'pb3', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 40, r: 8, loggedAt: doneAt - 1680000 }
  ], notes: {}, samplePhotoId: '' });
  run(app2, `newDraft(0,today(),false);`);
  const first = json(app2, `(()=>{let html=train();return {hint:html.includes('正式组已沿用上次成绩'),html,rowW:S().draft.setRows[S().draft.ex[0][5]][1].w,rowR:S().draft.setRows[S().draft.ex[0][5]][1].r}})()`);
  assert.equal(first.hint, true, 'warmup first screen explains formal sets are prefilled');
  assert.equal(first.rowW, 40);
  assert.equal(first.rowR, 8);
  // Warmup log then home count separates formal/warmup.
  logCurrent(app2, { w: 15, r: 8 });
  run(app2, `go('home');`);
  const homeHtml = json(app2, `home()`);
  assert.ok(homeHtml.includes('正式已记 0 / 3 组'));
  assert.ok(homeHtml.includes('热身 1 / 1 组'));
  assert.ok(!homeHtml.includes('已记录 1 /'));
});

test('P2-7 练中临时从清单加动作：文案说明不影响常用计划，返回并高亮新增动作', () => {
  const app = createApp(new MemoryStorage());
  seedWorkout(app);
  const beforePlan = json(app, `S().plans[0].map(r=>r[4])`);
  run(app, `handle('openTrainChecklist');handle('library');`);
  assert.equal(json(app, `page`), 'library');
  assert.equal(json(app, `editScope`), 'train');
  assert.equal(json(app, `picker.fromChecklist`), true);
  run(app, `handle('toggleMove','cable_face_pull');handle('applyMoves');`);
  const state = json(app, `(()=>{let d=S().draft,newRow=d.ex.find(r=>r[4]==='cable_face_pull');return {page,modal:$('#dlg').open,checklist:checklistSheetOpen,newSlot:newRow?.[5],exIds:d.ex.map(r=>r[4]),planIds:S().plans[0].map(r=>r[4]),toast:$('#live').innerHTML,dlgHtml:$('#dlg').innerHTML}})()`);
  assert.equal(state.page, 'train');
  assert.equal(state.modal, true);
  assert.equal(state.checklist, true);
  assert.ok(state.exIds.includes('cable_face_pull'));
  assert.deepEqual(state.planIds, beforePlan, 'temporary add must not modify common plan');
  assert.ok(state.toast.includes('已加入本次训练（不影响常用计划）'));
  assert.ok(state.dlgHtml.includes(`data-swipe-key="${state.newSlot}"`));
  assert.ok(state.dlgHtml.includes('justAdded'));
  assert.ok(state.dlgHtml.includes('新增'));
});

test('P2-8 沿用上次动作清单与常用计划不同时给出提示并可一键恢复常用计划动作', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;S().days={};
    S().plans[0]=[['绳索飞鸟','胸',2,12,'cable_chest_fly','plan-fly'],['杠铃卧推','胸',2,8,'barbell_bench_press','plan-bench']];
    saveLocalOnly();`);
  const old = json(app, `day(-2)`);
  const doneAt = json(app, `dateObj(day(-2)).getTime()+6*3600000`);
  addSession(app, old, { id: 'prev-only-bench', kind: 0, startedAt: doneAt - 1800000, completedAt: doneAt, durationSeconds: 1800, sets: [
    { id: 'pobo1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 40, r: 8, loggedAt: doneAt - 1700000 }
  ], notes: {}, samplePhotoId: '' });
  run(app, `newDraft(0,today(),false);handle('skipWarmup');`);
  let info = json(app, `(()=>{let d=S().draft;return {exIds:d.ex.map(r=>r[4]),diff:draftCommonPlanDiff(d),html:train(),home:home()}})()`);
  assert.equal(info.exIds.length, 1);
  assert.ok(info.diff && info.diff.missing.some(r => r[4] === 'cable_chest_fly'));
  assert.ok(info.html.includes('已沿用上次训练动作，与常用计划不同'));
  assert.ok(info.html.includes('恢复常用计划动作'));
  assert.ok(info.home.includes('已沿用上次训练动作，与常用计划不同'));
  // Log current bench set, then restore common plan; bench progress stays, fly is added fresh.
  logCurrent(app, { w: 40, r: 8 });
  const benchSlot = json(app, `S().draft.ex[0][5]`);
  run(app, `handle('openTrainChecklist');`);
  assert.ok(json(app, `$('#dlg').innerHTML`).includes('恢复常用计划动作'));
  run(app, `handle('restoreCommonPlanActions');`);
  info = json(app, `(()=>{let d=S().draft;let fly=d.ex.find(r=>r[4]==='cable_chest_fly');return {exIds:d.ex.map(r=>r[4]),diff:draftCommonPlanDiff(d),benchSlot:d.ex.find(r=>r[4]==='barbell_bench_press')?.[5],benchEntries:d.entries[${JSON.stringify(benchSlot)}]?.length||0,flySlot:fly?.[5],flyEntries:fly?d.entries[fly[5]]?.length:null,html:train(),toast:$('#live').innerHTML}})()`);
  assert.deepEqual(info.exIds, ['cable_chest_fly', 'barbell_bench_press']);
  assert.equal(info.diff, null);
  assert.equal(info.benchSlot, benchSlot, 'existing bench progress keeps its slot');
  assert.equal(info.benchEntries, 1);
  assert.equal(info.flyEntries, 0);
  assert.ok(!info.html.includes('恢复常用计划动作'));
  assert.ok(info.toast.includes('已恢复常用计划动作'));
});

test('P2-10 历史单组编辑保留时间重算统计/PR，删除单组可短时撤销', () => {
  const app = createApp(new MemoryStorage());
  const dOld = json(app, `day(-2)`), dTarget = json(app, `day(-1)`);
  const tOld = json(app, `dateObj(day(-2)).getTime()+6*3600000`);
  const tTarget = json(app, `dateObj(day(-1)).getTime()+6*3600000`);
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;S().days={};S().preferences.barbell_bench_press={mode:'raw',unit:'kg',stepKg:2.5,stepLb:5};saveLocalOnly();`);
  addSession(app, dOld, { id: 'old-pr', kind: 0, startedAt: tOld - 1800000, completedAt: tOld, durationSeconds: 1800, sets: [
    { id: 'old1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 50, r: 8, loggedAt: tOld - 1700000 }
  ], notes: {}, samplePhotoId: '' });
  const rest = { startedAt: tTarget - 600000, plannedSeconds: 90, addedSeconds: 0, actualSeconds: 60, skipped: false, reason: 'natural', endedAt: tTarget - 540000 };
  addSession(app, dTarget, { id: 'edit-sess', kind: 0, startedAt: tTarget - 1200000, completedAt: tTarget, durationSeconds: 1200, sets: [
    { id: 'e1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 40, r: 8, loggedAt: tTarget - 600000, rest: {...rest} },
    { id: 'e2', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 40, r: 10, loggedAt: tTarget - 300000, rest: { startedAt: tTarget - 300000, plannedSeconds: 90, addedSeconds: 0, actualSeconds: 60, skipped: false, reason: 'natural', endedAt: tTarget - 240000 } }
  ], notes: {}, samplePhotoId: '' });
  const before = json(app, `(()=>{selected=${JSON.stringify(dTarget)};page='history';let h=history();let s=sessions(${JSON.stringify(dTarget)})[0];return {html:h,volume:sessionMetrics(s).totalVolume,loggedAt:s.sets[0].loggedAt,rest:s.sets[0].rest,pr:s.sets[0].pr||null}})()`);
  assert.ok(before.html.includes('data-a="editHistorySet"') && before.html.includes('编辑'));
  assert.equal(before.pr, null);
  assert.equal(before.volume, 720);
  run(app, `handle('editHistorySet',${JSON.stringify(dTarget + '::edit-sess::0')});`);
  assert.ok(json(app, `$('#dlg').innerHTML`).includes('histSetForm'));
  app.element('#histEditW').value = '55';
  app.element('#histEditR').value = '9';
  app.element('#histEditFeel').value = 'fail';
  app.submit('histSetForm', { date: dTarget, sid: 'edit-sess', idx: '0' });
  const edited = json(app, `(()=>{let s=sessions(${JSON.stringify(dTarget)})[0],x=s.sets[0];return {w:x.w,r:x.r,feel:x.feel,pr:x.pr,loggedAt:x.loggedAt,rest:x.rest,volume:sessionMetrics(s).totalVolume,totalReps:sessionMetrics(s).totalReps,toast:$('#live').innerHTML}})()`);
  assert.equal(edited.w, 55);
  assert.equal(edited.r, 9);
  assert.equal(edited.feel, 'fail');
  assert.equal(edited.pr, 'weight', 'history edit recomputes PR against prior records');
  assert.equal(edited.loggedAt, before.loggedAt, 'loggedAt preserved');
  assert.deepEqual(edited.rest, before.rest, 'rest metadata preserved');
  assert.equal(edited.volume, 55 * 9 + 40 * 10);
  assert.equal(edited.totalReps, 19);
  assert.ok(edited.toast.includes('重算统计'));

  // Delete single set then undo within the short toast window.
  run(app, `selected=${JSON.stringify(dTarget)};page='history';render();executeUnifiedSwipeRemove('historySet',${JSON.stringify(dTarget + '::edit-sess::0')});`);
  let deleted = json(app, `(()=>{let s=sessions(${JSON.stringify(dTarget)})[0];return {sets:s.sets.length,toast:$('#live').innerHTML,pending:!!pendingHistoryUndo}})()`);
  assert.equal(deleted.sets, 1);
  assert.ok(deleted.pending);
  assert.ok(deleted.toast.includes('撤销') && deleted.toast.includes('data-a="undoHistorySetDelete"'));
  run(app, `handle('undoHistorySetDelete');`);
  const undone = json(app, `(()=>{let s=sessions(${JSON.stringify(dTarget)})[0];return {sets:s.sets.length,firstId:s.sets[0].id,secondId:s.sets[1].id,volume:sessionMetrics(s).totalVolume,pending:!!pendingHistoryUndo,toast:$('#live').innerHTML}})()`);
  assert.equal(undone.sets, 2);
  assert.equal(undone.firstId, 'e1');
  assert.equal(undone.secondId, 'e2');
  assert.equal(undone.volume, 55 * 9 + 40 * 10);
  assert.equal(undone.pending, false);
  assert.ok(undone.toast.includes('已撤销删除该组记录'));

  // Delete final remaining set removes session; undo restores session and set.
  run(app, `executeUnifiedSwipeRemove('historySet',${JSON.stringify(dTarget + '::edit-sess::0')});executeUnifiedSwipeRemove('historySet',${JSON.stringify(dTarget + '::edit-sess::0')});`);
  assert.equal(json(app, `sessions(${JSON.stringify(dTarget)}).length`), 0);
  run(app, `handle('undoHistorySetDelete');`);
  const restored = json(app, `(()=>{let s=sessions(${JSON.stringify(dTarget)})[0];return {sessions:sessions(${JSON.stringify(dTarget)}).length,sets:s?.sets?.length||0,id:s?.sets?.[0]?.id||null,sessionId:s?.id||null}})()`);
  assert.equal(restored.sessions, 1);
  assert.equal(restored.sets, 1);
  assert.equal(restored.id, 'e2');
  assert.equal(restored.sessionId, 'edit-sess');
});

test('P0-1/H-1 真实同步流：归档动作同步清理不复活，不同 startedAt 远端草稿保留为冲突并可恢复', async () => {
  const storage = new MemoryStorage();
  const backend = createFakeBackend();
  const app = createApp(storage, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl });
  seedWorkout(app);
  const [slotFly, slotBench] = json(app, `S().draft.ex.map(r=>r[5])`);
  run(app, `localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();`);
  await waitFor(() => json(app, `!syncInFlight && syncInitialized`), 'initial sync settle');
  logCurrent(app, { w: 20, r: 12 });
  await waitFor(() => { const draft = backend.snapshot().state?.blank?.draft; return draft && (draft.entries?.[slotFly] || []).length === 1 && json(app, `!syncInFlight && !syncMeta.pendingPush`); }, 'logged action uploaded');
  run(app, `executeUnifiedSwipeRemove('trainMove',${JSON.stringify(slotFly)});`);
  const syncRes = JSON.parse(await run(app, `(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
  assert.equal(syncRes.ok, true);
  await waitFor(() => {
    const draft = backend.snapshot().state?.blank?.draft;
    if (!draft) return false;
    return draft.ex.length === 1 && draft.ex[0][5] === slotBench
      && draft.archived.length === 1 && draft.archived[0][5] === slotFly
      && (draft.archivedSlots || []).includes(slotFly)
      && (draft.entries?.[slotFly] || []).length === 1;
  }, 'archive tombstones pushed to server', 8000);
  await waitFor(() => json(app, `!syncInFlight && !syncMeta.pendingPush`), 'archive sync settle');
  await sleep(120);
  run(app, `document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('pageshow'));resumeSelfHostSync('online',true);`);
  await sleep(200);
  let localState = json(app, `(()=>{let d=S().draft;return {ex:d.ex.map(r=>r[5]),archived:d.archived.map(r=>r[5]),archivedSlots:d.archivedSlots||[],entries:(d.entries[${JSON.stringify(slotFly)}]||[]).length}})()`);
  assert.deepEqual(localState.ex, [slotBench]);
  assert.deepEqual(localState.archived, [slotFly]);
  assert.equal(localState.entries, 1);

  // Now simulate remote holding a completely different startedAt draft; local newer change must preserve it.
  const localNow = json(app, `structuredClone(S().draft)`);
  const remoteDraft = json(app, `(()=>{
    let d=structuredClone(S().draft);
    d.startedAt=Number(d.startedAt)-9000;d.date=day(-1);d.updatedAt=Number(d.updatedAt)-1000;
    d.ex=[['杠铃卧推','胸',2,8,'barbell_bench_press','remote-only']];d.archived=[];d.currentSlot='remote-only';
    d.entries={'remote-only':[{id:'remote-conflict-set',slotId:'remote-only',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',loggedAt:Date.now()-8000,groupNumber:1,warmup:false,w:42.5,r:8,rest:null}]};
    d.setRows={'remote-only':[{id:'remote-conflict-row',warmup:false,w:42.5,lb:null,pinLevel:null,r:8,feel:'',done:true,loggedSetId:'remote-conflict-set',touched:true}]};
    d.inputs={'remote-only':{w:42.5,r:8}};d.activeRowIdx={'remote-only':0};d.exNotes={};
    delete d.archivedSlots;delete d.removedSlots;delete d.removedSetRowIds;delete d.removedEntryIds;
    return d;
  })()`);
  // Update fake backend record directly (isolated synthetic test backend only).
  backend.record.state = { ...backend.record.state, blank: { ...backend.record.state.blank, draft: remoteDraft, draftConflicts: [], dismissedDraftConflictIds: [] } };
  backend.record.revision += 1;
  backend.record.updatedAt = new Date().toISOString();
  // Local changes after baseline ensure local draft remains primary; remote conflict draft must be preserved.
  run(app, `syncMeta.localUpdatedAt=new Date(Date.now()+2000).toISOString();`);
  const conflictSync = JSON.parse(await run(app, `(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
  assert.equal(conflictSync.ok, true);
  await waitFor(() => {
    const blank = backend.snapshot().state?.blank;
    const conflicts = blank?.draftConflicts || [];
    return conflicts.some(c => c.startedAt === remoteDraft.startedAt && c.entries?.['remote-only']?.[0]?.id === 'remote-conflict-set');
  }, 'different startedAt draft preserved as conflict on server', 8000);
  await waitFor(() => json(app, `!syncInFlight && !syncMeta.pendingPush`), 'conflict sync settle');
  const finalLocal = json(app, `(()=>{let d=S().draft;return {startedAt:d.startedAt,localEntries:Object.values(d.entries).flat().length,conflicts:(S().draftConflicts||[]).map(c=>({start:c.startedAt,entry:Object.values(c.entries).flat().map(s=>s.id)}))}})()`);
  assert.equal(finalLocal.startedAt, localNow.startedAt);
  assert.ok(finalLocal.localEntries >= 1);
  assert.ok(finalLocal.conflicts.some(c => c.start === remoteDraft.startedAt && c.entry.includes('remote-conflict-set')), 'loser draft safely retained in conflicts');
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
if (process.exitCode) console.error(`\n${passed}/${tests.length} ux-round1 tests passed`);
else console.log(`\n${passed}/${tests.length} ux-round1 tests passed`);

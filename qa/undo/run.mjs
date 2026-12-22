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
  removeItem(key) { this.map.delete(key); }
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
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => structuredClone(data)
  };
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
      return responseLike({
        ok: true, exists: record.exists, state: record.state,
        updatedAt: record.updatedAt, revision: record.revision
      });
    }
    if (target.endsWith('/api/state') && method === 'POST') {
      const body = JSON.parse(opts.body);
      if (body.mutationId && record.mutationId === body.mutationId && record.exists) {
        return responseLike({
          ok: true, exists: true, updatedAt: record.updatedAt,
          revision: record.revision, mutationId: record.mutationId
        });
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
      return responseLike({
        ok: true, exists: true, updatedAt: record.updatedAt,
        revision: record.revision, mutationId: record.mutationId
      });
    }
    throw new Error(`Unexpected fake API request: ${method} ${target}`);
  };
  return {
    record, calls, fetchImpl,
    snapshot() { return structuredClone(record); },
    holdNextPostResponse() {
      holdNextPost = true;
      resetWaiters();
    },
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
  const getElement = (selector) => {
    if (!elements.has(selector)) elements.set(selector, makeElement(selector));
    return elements.get(selector);
  };
  const search = opts.isolated === false ? '' : '?preview=private';
  const document = {
    visibilityState: 'visible',
    body: Object.assign(makeElement('body'), {
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      dataset: {}
    }),
    querySelector: getElement,
    querySelectorAll: () => [],
    getElementById: (id) => getElement('#' + id),
    createElement: (tag) => makeElement(tag),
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
    scrollTo() {},
    addEventListener(type, fn) { addListener(winListeners, type, fn); },
    removeEventListener() {},
    dispatchEvent(event) { dispatch(winListeners, event); return true; },
    isSecureContext: false
  };
  window.window = window; window.self = window; window.top = window;
  class SimpleEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.cancelable = !!init.cancelable;
      this.defaultPrevented = false;
    }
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
  return { ctx: context, storage, element(selector) { return getElement(selector); } };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function run(app, code) { return vm.runInContext('{' + code + '\n}', app.ctx); }
function json(app, expr) { return JSON.parse(JSON.stringify(vm.runInContext(expr, app.ctx))); }
async function waitFor(fn, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) { lastErr = err; }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

function useBlankSpace(app) {
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;
    db.blank=normalizeSpace(null,false);
    db.demo=null;
    saveLocalOnly();
  `);
}

function seedLegWorkout(app) {
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;
    db.blank=normalizeSpace(null,false);
    db.demo=null;
    let b=db.blank;
    b.plans[0]=[
      ['坐姿腿屈伸','腿',3,10,'selector_leg_extension','slot-leg'],
      ['杠铃卧推','胸',2,8,'barbell_bench_press','slot-bench']
    ];
    db.blank=normalizeSpace(b,false);
    saveLocalOnly();
    newDraft(0,today(),false);
    handle('skipWarmup');
  `);
}

function logCurrent(app, { w = 60, r = 8 } = {}) {
  run(app, `
    let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    r.w=${w};r.r=${r};r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');
  `);
}

function skipRest(app) {
  if (json(app, `!!S().draft?.deadline`)) run(app, `handle('skip');`);
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('练中撤销：普通组/动作末组/整场末组退回未完成可编辑，清理休息与结束提示且刷新不复活', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  seedLegWorkout(app);
  const slots = json(app, `S().draft.ex.map(r=>r[5])`);
  const [slotLeg, slotBench] = slots;
  assert.equal(json(app, `currentIndex(S().draft)`), 0);

  // 1) Normal set logged during rest -> undo while resting.
  logCurrent(app, { w: 60, r: 10 });
  let first = json(app, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),entry=d.entries[${JSON.stringify(slotLeg)}][0];
    let loggedRow=rows.find(r=>r.loggedSetId===entry.id);
    return {entries:d.entries[${JSON.stringify(slotLeg)}].length,done:loggedRow.done,entryId:entry.id,
      undoEntry:d.undo?.entryId,undoRowIdx:d.undo?.rowIdx,deadline:d.deadline,activeSet:d.activeSet,restKind:d.restKind||null,
      html:train(),toast:$('#live').innerHTML};
  })()`);
  assert.equal(first.entries, 1);
  assert.equal(first.done, true);
  assert.equal(first.undoEntry, first.entryId);
  assert.equal(first.undoRowIdx, 1);
  assert.ok(first.deadline > Date.now());
  assert.equal(first.activeSet, first.entryId);
  assert.ok(first.html.includes('data-a="undo"') && first.html.includes('撤销本组'));
  assert.ok(first.toast.includes('已完成'));

  run(app, `handle('undo');`);
  let undone = json(app, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    let raw=JSON.parse(localStorage.getItem(storageKey));
    return {entries:d.entries[${JSON.stringify(slotLeg)}].length,done:r.done,loggedSetId:r.loggedSetId,row1Done:rows[1].done,
      activeIdx:activeRowIndex(d,row),current:d.currentSlot,deadline:d.deadline,activeSet:d.activeSet,restKind:d.restKind||null,
      undo:d.undo,allDonePrompted:d.allDonePrompted,removed:d.removedEntryIds||[],
      storedEntries:raw.blank.draft.entries[${JSON.stringify(slotLeg)}].length,
      storedDone:raw.blank.draft.setRows[${JSON.stringify(slotLeg)}][1].done,
      html:train(),hasDoneChip:train().includes('class="setChip isDone')};
  })()`);
  assert.equal(undone.entries, 0);
  assert.equal(undone.done, false);
  assert.equal(undone.row1Done, false);
  assert.equal(undone.loggedSetId, null);
  assert.equal(undone.activeIdx, 1);
  assert.equal(undone.current, slotLeg);
  assert.equal(undone.deadline, 0);
  assert.equal(undone.activeSet, null);
  assert.equal(undone.restKind, null);
  assert.equal(undone.undo, null);
  assert.equal(undone.allDonePrompted, false);
  assert.ok(undone.removed.includes(first.entryId));
  assert.equal(undone.storedEntries, 0);
  assert.equal(undone.storedDone, false);
  assert.ok(!undone.html.includes('data-a="undo"'));
  assert.equal(undone.hasDoneChip, false, 'no completed chip remains');
  run(app, `tick();settle(S().draft);render();save();`);
  assert.equal(json(app, `recorded(S().draft).length`), 0);

  // 2) Exercise-last set (3rd set) -> between-exercise rest -> undo.
  logCurrent(app, { w: 60, r: 10 });
  skipRest(app);
  logCurrent(app, { w: 62.5, r: 10 });
  skipRest(app);
  logCurrent(app, { w: 65, r: 10 });
  const lastLeg = json(app, `(()=>{let d=S().draft;return {entries:d.entries[${JSON.stringify(slotLeg)}].length,
    restKind:d.restKind,deadline:d.deadline,current:d.currentSlot,lastId:d.entries[${JSON.stringify(slotLeg)}].at(-1).id,
    undoEntry:d.undo?.entryId,toast:$('#live').innerHTML}})()`);
  assert.equal(lastLeg.entries, 3);
  assert.equal(lastLeg.restKind, 'exercise');
  assert.ok(lastLeg.deadline > Date.now());
  assert.equal(lastLeg.current, slotLeg);
  run(app, `handle('undo');`);
  const afterLastLeg = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];return {
    entries:d.entries[${JSON.stringify(slotLeg)}].length,entriesDone:d.entries[${JSON.stringify(slotLeg)}].map(s=>s.w),
    done:r.done,activeIdx:activeRowIndex(d,row),current:d.currentSlot,deadline:d.deadline,activeSet:d.activeSet,
    restKind:d.restKind||null,undo:d.undo,removed:d.removedEntryIds||[],inputs:d.inputs[${JSON.stringify(slotLeg)}]}})()`);
  assert.equal(afterLastLeg.entries, 2);
  assert.deepEqual(afterLastLeg.entriesDone, [60, 62.5]);
  assert.equal(afterLastLeg.done, false);
  assert.equal(afterLastLeg.activeIdx, 3);
  assert.equal(afterLastLeg.current, slotLeg, 'undoing last exercise set must not auto-advance to next exercise');
  assert.equal(afterLastLeg.deadline, 0);
  assert.equal(afterLastLeg.activeSet, null);
  assert.equal(afterLastLeg.restKind, null);
  assert.equal(afterLastLeg.undo, null);
  assert.ok(afterLastLeg.removed.includes(lastLeg.lastId));
  assert.equal(afterLastLeg.inputs.r, 10);
  run(app, `for(let i=0;i<8;i++){tick();settle(S().draft);render();}`);

  // 3) Complete leg sets again, move to bench, finish entire session -> finish prompt -> close -> undo.
  logCurrent(app, { w: 65, r: 10 });
  skipRest(app);
  assert.equal(json(app, `S().draft.currentSlot`), slotBench);
  logCurrent(app, { w: 40, r: 8 });
  skipRest(app);
  logCurrent(app, { w: 42.5, r: 8 });
  const finishPrompt = json(app, `(()=>{let d=S().draft;return {dlg:$('#dlg').open,allDone:allFormalSetsDone(d),
    flag:d.allDonePrompted,entries:d.entries[${JSON.stringify(slotBench)}].length,lastId:d.entries[${JSON.stringify(slotBench)}].at(-1).id,
    html:$('#dlg').innerHTML}})()`);
  assert.equal(finishPrompt.dlg, true);
  assert.equal(finishPrompt.allDone, true);
  assert.equal(finishPrompt.flag, true);
  assert.equal(finishPrompt.entries, 2);
  assert.ok(finishPrompt.html.includes('结束本次训练？'));
  run(app, `handle('close');`);
  assert.equal(json(app, `$('#dlg').open`), false);
  run(app, `handle('undo');`);
  const afterLastSession = json(app, `(()=>{let d=S().draft,row=d.ex[1],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];return {
    dlg:$('#dlg').open,allDone:allFormalSetsDone(d),flag:d.allDonePrompted,entries:d.entries[${JSON.stringify(slotBench)}].length,
    done:r.done,activeIdx:activeRowIndex(d,row),current:d.currentSlot,deadline:d.deadline,undo:d.undo,
    removed:d.removedEntryIds||[],sessions:sessions(today()).length}})()`);
  assert.equal(afterLastSession.dlg, false);
  assert.equal(afterLastSession.allDone, false);
  assert.equal(afterLastSession.flag, false);
  assert.equal(afterLastSession.entries, 1);
  assert.equal(afterLastSession.done, false);
  assert.equal(afterLastSession.activeIdx, 1);
  assert.equal(afterLastSession.current, slotBench);
  assert.equal(afterLastSession.deadline, 0);
  assert.equal(afterLastSession.undo, null);
  assert.ok(afterLastSession.removed.includes(finishPrompt.lastId));
  assert.equal(afterLastSession.sessions, 0);
  run(app, `for(let i=0;i<6;i++){tick();settle(S().draft);render();save();}`);
  assert.equal(json(app, `$('#dlg').open`), false, 'refresh/tick/save must not re-open finish confirmation');
  assert.equal(json(app, `allFormalSetsDone(S().draft)`), false);

  // Re-logging the final set after undo should prompt finish confirmation again once.
  run(app, `handle('selectRow','1');`);
  logCurrent(app, { w: 42.5, r: 8 });
  assert.equal(json(app, `$('#dlg').open`), true);
  assert.equal(json(app, `S().draft.allDonePrompted`), true);

  // Reload from storage also stays on the pending undone state.
  run(app, `handle('close');handle('undo');save();`);
  const reloaded = createApp(storage);
  const afterReload = json(reloaded, `(()=>{
    let d=S().draft,row=d.ex[1],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    return {entries:d.entries[${JSON.stringify(slotBench)}].length,done:r.done,deadline:d.deadline,dlg:$('#dlg').open,
      allDone:allFormalSetsDone(d),removed:d.removedEntryIds||[]};
  })()`);
  assert.equal(afterReload.entries, 1);
  assert.equal(afterReload.done, false);
  assert.equal(afterReload.deadline, 0);
  assert.equal(afterReload.dlg, false);
  assert.equal(afterReload.allDone, false);
  assert.ok(afterReload.removed.length >= 2);
});

test('撤销完成状态与清空进度同样记录删除墓碑并回退结束提示', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  seedLegWorkout(app);
  const slot = json(app, `S().draft.ex[0][5]`);
  logCurrent(app, { w: 60, r: 10 });
  skipRest(app);
  logCurrent(app, { w: 62.5, r: 10 });
  const ids = json(app, `S().draft.entries[${JSON.stringify(slot)}].map(s=>s.id)`);
  run(app, `handle('uncheckSetInSheet','2');`);
  const unchecked = json(app, `(()=>{let d=S().draft,rows=ensureSetRows(d,d.ex[0]);return {
    entries:d.entries[${JSON.stringify(slot)}].map(s=>s.id),done:rows[2].done,logged:rows[2].loggedSetId,
    removed:d.removedEntryIds||[],undo:d.undo,deadline:d.deadline,allDone:d.allDonePrompted}})()`);
  assert.deepEqual(unchecked.entries, [ids[0]]);
  assert.equal(unchecked.done, false);
  assert.equal(unchecked.logged, null);
  assert.ok(unchecked.removed.includes(ids[1]));
  assert.equal(unchecked.undo, null);
  assert.equal(unchecked.deadline, 0);
  assert.equal(unchecked.allDone, false);

  // Clear the rest of the exercise: both remaining entries become tombstones.
  run(app, `handle('clearExProgress','${slot}');handle('clearExProgress','${slot}');`);
  const cleared = json(app, `(()=>{let d=S().draft,rows=ensureSetRows(d,d.ex[0]);return {
    entries:d.entries[${JSON.stringify(slot)}].length,done:rows.map(r=>r.done),logged:rows.map(r=>r.loggedSetId),
    removed:d.removedEntryIds||[],undo:d.undo,active:d.activeRowIdx[${JSON.stringify(slot)}]}})()`);
  assert.equal(cleared.entries, 0);
  assert.deepEqual(cleared.done, [false, false, false, false]);
  assert.deepEqual(cleared.logged, [null, null, null, null]);
  assert.ok(cleared.removed.includes(ids[0]));
  assert.ok(cleared.removed.includes(ids[1]));
  assert.equal(cleared.undo, null);
  assert.equal(cleared.active, 0);
});

test('训练进度清单清空进度并返回：记录墓碑、清理结束提示，合并旧远端与重载后仍为未完成', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  seedLegWorkout(app);
  const slot = json(app, `S().draft.ex[0][5]`);
  logCurrent(app, { w: 60, r: 10 });
  skipRest(app);
  logCurrent(app, { w: 62.5, r: 10 });
  const staleDraft = json(app, `structuredClone(S().draft)`);
  const ids = json(app, `S().draft.entries[${JSON.stringify(slot)}].map(s=>s.id)`);
  assert.equal(ids.length, 2);

  // Open the in-workout training progress sheet, tap "清空进度" twice (arm + confirm).
  run(app, `handle('openTrainChecklist');handle('checklistClearEx','${slot}');`);
  const armed = json(app, `({dialog:$('#dlg').open,armed:armedSheetConfirm,html:$('#dlg').innerHTML})`);
  assert.equal(armed.dialog, true);
  assert.equal(armed.armed, 'chkClear:' + slot);
  assert.ok(armed.html.includes('确认清空 2 组'));
  run(app, `handle('checklistClearEx','${slot}');`);
  const cleared = json(app, `(()=>{let d=S().draft,rows=ensureSetRows(d,d.ex[0]);return {
    dialog:$('#dlg').open,entries:d.entries[${JSON.stringify(slot)}].length,
    done:rows.map(r=>r.done),logged:rows.map(r=>r.loggedSetId),removed:d.removedEntryIds||[],
    undo:d.undo,deadline:d.deadline,restKind:d.restKind||null,active:d.activeRowIdx[${JSON.stringify(slot)}],
    flag:d.allDonePrompted,stored:JSON.parse(localStorage.getItem(storageKey)).blank.draft.entries[${JSON.stringify(slot)}].length
  }})()`);
  assert.equal(cleared.entries, 0);
  assert.deepEqual(cleared.done, [false, false, false, false]);
  assert.deepEqual(cleared.logged, [null, null, null, null]);
  assert.ok(cleared.removed.includes(ids[0]) && cleared.removed.includes(ids[1]));
  assert.equal(cleared.undo, null);
  assert.equal(cleared.deadline, 0);
  assert.equal(cleared.restKind, null);
  assert.equal(cleared.active, 0);
  assert.equal(cleared.flag, false);
  assert.equal(cleared.stored, 0);

  // Return from the progress sheet to the workout view and run timers/render.
  run(app, `handle('close');go('train');for(let i=0;i<5;i++){tick();settle(S().draft);render();}save();`);
  const returned = json(app, `(()=>{let d=S().draft,rows=ensureSetRows(d,d.ex[0]);return {
    page,entries:d.entries[${JSON.stringify(slot)}].length,done:rows.map(r=>r.done),removed:d.removedEntryIds||[],
    dialog:$('#dlg').open,html:train(),entriesInStored:JSON.parse(localStorage.getItem(storageKey)).blank.draft.entries[${JSON.stringify(slot)}].length
  }})()`);
  assert.equal(returned.page, 'train');
  assert.equal(returned.entries, 0);
  assert.deepEqual(returned.done, [false, false, false, false]);
  assert.equal(returned.dialog, false);
  assert.ok(!returned.html.includes('class="setChip isDone'));
  assert.equal(returned.entriesInStored, 0);

  // Merging stale remote draft (with the old completed sets) keeps them cleared and does not re-mark rows done.
  const merged = json(app, `(()=>{
    let d=S().draft;
    const out=mergeDraftState(structuredClone(d),${JSON.stringify(staleDraft)},false);
    const rows=out.setRows[${JSON.stringify(slot)}];
    return {entries:out.entries[${JSON.stringify(slot)}].length,done:rows.map(r=>r.done),logged:rows.map(r=>r.loggedSetId),
      removed:out.removedEntryIds||[],undo:out.undo,flag:out.allDonePrompted,active:out.activeRowIdx[${JSON.stringify(slot)}]};
  })()`);
  assert.equal(merged.entries, 0);
  assert.deepEqual(merged.done, [false, false, false, false]);
  assert.deepEqual(merged.logged, [null, null, null, null]);
  assert.ok(merged.removed.includes(ids[0]) && merged.removed.includes(ids[1]));
  assert.equal(merged.undo, null);
  assert.equal(merged.flag, false);
  assert.equal(merged.active, 0);

  // Reload from storage keeps the cleared state.
  const reopened = createApp(storage);
  const afterReload = json(reopened, `(()=>{let d=S().draft,rows=ensureSetRows(d,d.ex[0]);return {
    entries:d.entries[${JSON.stringify(slot)}].length,done:rows.map(r=>r.done),removed:d.removedEntryIds||[]}})()`);
  assert.equal(afterReload.entries, 0);
  assert.deepEqual(afterReload.done, [false, false, false, false]);
  assert.ok(afterReload.removed.includes(ids[0]) && afterReload.removed.includes(ids[1]));
});

test('移除误选动作及丢弃归档进度也写入删除墓碑', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  seedLegWorkout(app);
  const slot = json(app, `S().draft.ex[0][5]`);
  logCurrent(app, { w: 60, r: 10 });
  skipRest(app);
  const staleDraft = json(app, `structuredClone(S().draft)`);
  const ids = json(app, `S().draft.entries[${JSON.stringify(slot)}].map(s=>s.id)`);
  run(app, `handle('discardExFromDraft','${slot}','');`);
  assert.equal(json(app, `!!S().draft.ex.find(r=>r[5]===${JSON.stringify(slot)})`), true);
  run(app, `handle('discardExFromDraft','${slot}','');`);
  const discarded = json(app, `(()=>{let d=S().draft;return {hasRow:!!d.ex.find(r=>r[5]===${JSON.stringify(slot)}),
    hasSlot:Object.prototype.hasOwnProperty.call(d.entries,${JSON.stringify(slot)}),removed:d.removedEntryIds||[],undo:d.undo,flag:d.allDonePrompted}})()`);
  assert.equal(discarded.hasRow, false);
  assert.equal(discarded.hasSlot, false);
  assert.ok(ids.every(id => discarded.removed.includes(id)));
  assert.equal(discarded.undo, null);
  assert.equal(discarded.flag, false);
  const merged = json(app, `(()=>{
    const out=mergeDraftState(structuredClone(S().draft),${JSON.stringify(staleDraft)},false);
    return {entries:(out.entries[${JSON.stringify(slot)}]||[]).length,removed:out.removedEntryIds||[],
      rows:(out.setRows[${JSON.stringify(slot)}]||[]).filter(r=>r.done).length};
  })()`);
  assert.equal(merged.entries, 0);
  assert.ok(ids.every(id => merged.removed.includes(id)));
  assert.equal(merged.rows, 0);
});

test('同步合并：撤销墓碑抵抗远端旧草稿、旧 undo 与时钟偏斜，仍合并跨端新增组并兼容旧数据', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  seedLegWorkout(app);
  const slot = json(app, `S().draft.ex[0][5]`);
  logCurrent(app, { w: 60, r: 10 });
  skipRest(app);
  logCurrent(app, { w: 62.5, r: 10 });
  skipRest(app);
  logCurrent(app, { w: 65, r: 10 });
  const staleRemoteDraft = json(app, `structuredClone(S().draft)`);
  const removedId = json(app, `S().draft.entries[${JSON.stringify(slot)}].at(-1).id`);
  run(app, `handle('undo');`);
  const localUndoneDraft = json(app, `structuredClone(S().draft)`);
  assert.ok(localUndoneDraft.removedEntryIds.includes(removedId));
  assert.ok(localUndoneDraft.updatedAt > staleRemoteDraft.updatedAt);

  // Normal merge where local undo is newer; remote still has the completed set and stale undo context.
  const merged = json(app, `mergeDraftState(${JSON.stringify(localUndoneDraft)},${JSON.stringify(staleRemoteDraft)},false)`);
  assert.equal(merged.entries[slot].length, 2);
  assert.ok(!merged.entries[slot].some(s => s.id === removedId));
  assert.equal(merged.setRows[slot][3].done, false);
  assert.equal(merged.setRows[slot][3].loggedSetId, null);
  assert.equal(merged.activeRowIdx[slot], 3);
  assert.equal(merged.currentSlot, slot);
  assert.equal(merged.undo, null);
  assert.equal(merged.allDonePrompted, false);
  assert.ok(merged.removedEntryIds.includes(removedId));

  // Simulate clock skew where stale remote draft stamps newer than local; tombstone still wins.
  const skewedRemote = JSON.parse(JSON.stringify(staleRemoteDraft));
  skewedRemote.updatedAt = (Number(localUndoneDraft.updatedAt) || Date.now()) + 60000;
  const mergedSkewed = json(app, `mergeDraftState(${JSON.stringify(localUndoneDraft)},${JSON.stringify(skewedRemote)},false)`);
  assert.equal(mergedSkewed.entries[slot].length, 2);
  assert.equal(mergedSkewed.setRows[slot][3].done, false);
  assert.equal(mergedSkewed.setRows[slot][3].loggedSetId, null);
  assert.equal(mergedSkewed.undo, null, 'stale undo context referencing removed entry must be cleared');
  assert.ok(mergedSkewed.removedEntryIds.includes(removedId));

  // Another device logged a new bench set in the same draft after the snapshot; union keeps it while removing the undone leg set.
  const remoteWithNewSet = JSON.parse(JSON.stringify(staleRemoteDraft));
  remoteWithNewSet.updatedAt = Number(localUndoneDraft.updatedAt) + 5000;
  const benchSlot = json(app, `S().draft.ex[1][5]`);
  const benchEntry = {
    id: 'remote-new-bench-set', slotId: benchSlot, exerciseId: 'barbell_bench_press',
    name: '杠铃卧推', muscle: '胸', mode: 'raw', loggedAt: Date.now() + 10, groupNumber: 1,
    warmup: false, w: 50, r: 8, rest: { startedAt: Date.now(), plannedSeconds: 90, addedSeconds: 0, actualSeconds: null, skipped: false, reason: null, endedAt: null }
  };
  remoteWithNewSet.entries[benchSlot] = [benchEntry];
  remoteWithNewSet.setRows[benchSlot] = [
    { id: 'remote-bench-row-0', warmup: false, w: 50, lb: null, pinLevel: null, r: 8, feel: '', done: true, loggedSetId: benchEntry.id, touched: true },
    { id: 'remote-bench-row-1', warmup: false, w: 50, lb: null, pinLevel: null, r: 8, feel: '', done: false, loggedSetId: null, touched: false }
  ];
  remoteWithNewSet.activeRowIdx[benchSlot] = 1;
  const mergedRemoteNewer = json(app, `mergeDraftState(${JSON.stringify(localUndoneDraft)},${JSON.stringify(remoteWithNewSet)},false)`);
  assert.equal(mergedRemoteNewer.entries[slot].length, 2, 'undone leg set stays removed even when remote draft is newer');
  assert.ok(!mergedRemoteNewer.entries[slot].some(s => s.id === removedId));
  assert.equal(mergedRemoteNewer.setRows[slot][3].done, false);
  assert.ok(mergedRemoteNewer.entries[benchSlot].some(s => s.id === benchEntry.id), 'new cross-device set survives merge');
  assert.equal(mergedRemoteNewer.setRows[benchSlot][0].done, true);

  // mergeRealSpaces wrapper carries tombstones through the full real-space merge.
  const spaceMerged = json(app, `(()=>{
    const local=normalizeSpace({...S(),draft:${JSON.stringify(localUndoneDraft)}},false);
    const remote=normalizeSpace({...S(),draft:${JSON.stringify(remoteWithNewSet)}},false);
    const out=mergeRealSpaces(local,remote,{localTs:2000,remoteTs:1000});
    return {entryIds:out.draft.entries[${JSON.stringify(slot)}].map(s=>s.id),benchIds:out.draft.entries[${JSON.stringify(benchSlot)}].map(s=>s.id),
      removed:out.draft.removedEntryIds||[],rowDone:out.draft.setRows[${JSON.stringify(slot)}][3].done};
  })()`);
  assert.equal(spaceMerged.entryIds.length, 2);
  assert.ok(!spaceMerged.entryIds.includes(removedId));
  assert.ok(spaceMerged.benchIds.includes(benchEntry.id));
  assert.ok(spaceMerged.removed.includes(removedId));
  assert.equal(spaceMerged.rowDone, false);

  // Old data compatibility: drafts without updatedAt/removedEntryIds still merge additively as before.
  const legacy = json(app, `(()=>{
    const base={k:0,date:today(),backfill:false,startedAt:123456,warmupSlot:null,ex:[['坐姿腿屈伸','腿',3,10,'selector_leg_extension','leg']],
      inputs:{leg:{w:60,r:10}},entries:{leg:[]},setRows:{leg:[]},activeRowIdx:{},exNotes:{},archived:[],deadline:0,activeSet:null,
      restCollapsed:false,restKind:null,undo:null};
    const mk=(id,loggedAt)=>({id,slotId:'leg',exerciseId:'selector_leg_extension',name:'坐姿腿屈伸',muscle:'腿',mode:'raw',loggedAt,groupNumber:loggedAt,warmup:false,w:60,r:10,rest:null});
    const row=(i,done,loggedSetId)=>({id:'r'+i,warmup:false,w:60,lb:null,pinLevel:null,r:10,feel:'',done,loggedSetId,touched:true});
    const local={...base,entries:{leg:[mk('old-1',1),mk('old-2',2)]},setRows:{leg:[row(0,true,'old-1'),row(1,true,'old-2'),row(2,false,null)]}};
    const remote={...base,entries:{leg:[mk('old-1',1),mk('old-3',3)]},setRows:{leg:[row(0,true,'old-1'),row(1,false,null),row(2,true,'old-3')]}};
    const out=mergeDraftState(local,remote,false);
    return {ids:out.entries.leg.map(s=>s.id).sort(),done:out.setRows.leg.map(r=>r.done),hasRemoved:Array.isArray(out.removedEntryIds)};
  })()`);
  assert.deepEqual(legacy.ids, ['old-1', 'old-2', 'old-3']);
  assert.ok(legacy.done.every(Boolean));
  assert.equal(legacy.hasRemoved, false);
});

test('在途同步竞态：记录组上传响应未返回时撤销，随后同步仍保持未完成并清除云端旧组', async () => {
  const storage = new MemoryStorage();
  const backend = createFakeBackend();
  const app = createApp(storage, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl });
  seedLegWorkout(app);
  const slot = json(app, `S().draft.ex[0][5]`);
  run(app, `localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();`);
  await waitFor(() => json(app, `!syncInFlight && syncInitialized`), 'initial sync settle');
  await sleep(50);
  assert.equal(json(app, `syncMeta.pendingPush`), false);

  backend.holdNextPostResponse();
  logCurrent(app, { w: 70, r: 8 });
  await backend.waitForPostInFlight();
  const loggedEntryId = json(app, `S().draft.entries[${JSON.stringify(slot)}].at(-1).id`);
  const serverDuringFlight = backend.snapshot();
  assert.ok(JSON.stringify(serverDuringFlight.state).includes(loggedEntryId), 'server stored completed set before response returned');
  assert.equal(json(app, `syncInFlight`), true);

  // Click undo while the POST is still in flight.
  run(app, `handle('undo');`);
  const localWhileFlight = json(app, `(()=>{let d=S().draft,rows=ensureSetRows(d,d.ex[0]);return {
    entries:d.entries[${JSON.stringify(slot)}].length,done:rows[0].done,removed:d.removedEntryIds||[],pending:syncMeta.pendingPush}})()`);
  assert.equal(localWhileFlight.entries, 0);
  assert.equal(localWhileFlight.done, false);
  assert.ok(localWhileFlight.removed.includes(loggedEntryId));
  assert.equal(localWhileFlight.pending, true);

  backend.releaseHeldPost();
  await waitFor(() => {
    const snap = backend.snapshot();
    if (!snap.exists) return false;
    const draft = snap.state?.blank?.draft;
    const entries = draft?.entries?.[slot] || [];
    return entries.length === 0 && draft?.setRows?.[slot]?.[0]?.done === false;
  }, 'queued sync pass removes undone set on server');
  await waitFor(() => json(app, `!syncInFlight && !syncMeta.pendingPush`), 'sync queue settled');
  await sleep(750);
  run(app, `tick();settle(S().draft);render();save();`);
  const finalSnap = json(app, `(()=>{
    let d=S().draft,rows=ensureSetRows(d,d.ex[0]);
    let raw=localStorage.getItem(storageKey),parsed=JSON.parse(raw);
    return {entries:d.entries[${JSON.stringify(slot)}].length,done:rows[0].done,logged:rows[0].loggedSetId,
      removed:d.removedEntryIds||[],storedEntries:parsed.blank.draft.entries[${JSON.stringify(slot)}].length,
      storedRowDone:parsed.blank.draft.setRows[${JSON.stringify(slot)}][0].done,
      serverDraftDone:${JSON.stringify(backend.snapshot().state?.blank?.draft?.setRows?.[slot]?.[0]?.done)}};
  })()`);
  assert.equal(finalSnap.entries, 0);
  assert.equal(finalSnap.done, false);
  assert.equal(finalSnap.logged, null);
  assert.ok(finalSnap.removed.includes(loggedEntryId));
  assert.equal(finalSnap.storedEntries, 0);
  assert.equal(finalSnap.storedRowDone, false);
  assert.equal(finalSnap.serverDraftDone, false);
  run(app, `handleSyncClearKey();`);
});

test('离线撤销后重连：云端旧完成组被墓碑删除，重连补传与重新拉取不回填完成状态', async () => {
  const storage = new MemoryStorage();
  const backend = createFakeBackend();
  const navigator = { onLine: true, userAgent: 'node-test' };
  const app = createApp(storage, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl, navigator });
  seedLegWorkout(app);
  const slot = json(app, `S().draft.ex[0][5]`);
  run(app, `localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();`);
  await waitFor(() => json(app, `!syncInFlight && syncInitialized`), 'startup sync settle');
  logCurrent(app, { w: 55, r: 10 });
  await waitFor(() => {
    const draft = backend.snapshot().state?.blank?.draft;
    return (draft?.entries?.[slot] || []).length === 1 && json(app, `!syncInFlight && !syncMeta.pendingPush`);
  }, 'baseline logged set uploaded');
  const loggedId = json(app, `S().draft.entries[${JSON.stringify(slot)}][0].id`);

  navigator.onLine = false;
  run(app, `window.dispatchEvent(new Event('offline'));handle('undo');`);
  await sleep(60);
  const offline = json(app, `(()=>{let d=S().draft,rows=ensureSetRows(d,d.ex[0]);return {
    entries:d.entries[${JSON.stringify(slot)}].length,done:rows[0].done,pending:syncMeta.pendingPush,
    removed:d.removedEntryIds||[],status:syncStatus}})()`);
  assert.equal(offline.entries, 0);
  assert.equal(offline.done, false);
  assert.equal(offline.pending, true);
  assert.ok(offline.removed.includes(loggedId));
  assert.ok(JSON.stringify(backend.snapshot().state).includes(loggedId), 'remote still holds stale completed set while offline');

  navigator.onLine = true;
  run(app, `window.dispatchEvent(new Event('online'));`);
  await waitFor(() => {
    const snap = backend.snapshot();
    const draft = snap.state?.blank?.draft;
    return draft?.setRows?.[slot]?.[0]?.done === false && (draft?.entries?.[slot] || []).length === 0;
  }, 'reconnect sync deletes stale completed set');
  await waitFor(() => json(app, `!syncInFlight && !syncMeta.pendingPush`), 'reconnect sync settle');
  // Simulate a visibility/pageshow resume pull: must stay undone.
  run(app, `document.dispatchEvent(new Event('visibilitychange'));resumeSelfHostSync('online',true);`);
  await sleep(250);
  run(app, `tick();settle(S().draft);render();`);
  const final = json(app, `(()=>{let d=S().draft,rows=ensureSetRows(d,d.ex[0]);return {
    entries:d.entries[${JSON.stringify(slot)}].length,done:rows[0].done,logged:rows[0].loggedSetId,undo:d.undo,
    pending:syncMeta.pendingPush}})()`);
  assert.equal(final.entries, 0);
  assert.equal(final.done, false);
  assert.equal(final.logged, null);
  assert.equal(final.undo, null);
  assert.equal(final.pending, false);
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
if (process.exitCode) console.error(`\n${passed}/${tests.length} undo tests passed`);
else console.log(`\n${passed}/${tests.length} undo tests passed`);

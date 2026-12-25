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

async function forceSyncNode(app, label) {
  for (let attempt = 0; attempt < 6; attempt++) {
    await waitFor(async () => { try { return json(app, '!syncInFlight'); } catch { return false; } }, label + ' idle', 8000);
    const res = JSON.parse(await run(app, `(async()=>JSON.stringify(await syncWithServer({trigger:'manual'})))()`));
    if (res.ok) {
      await waitFor(async () => { try { return json(app, '!syncInFlight && !syncMeta.pendingPush'); } catch { return false; } }, label + ' settle', 8000);
      return res;
    }
    if (res.reason === 'in_flight') { await new Promise(r => setTimeout(r, 120)); continue; }
    assert.fail(`${label}: unexpected sync result ${JSON.stringify(res)}`);
  }
  assert.fail(`${label}: sync did not settle`);
}

function seedDraftishApp(app, { warmup = true, target = 4 } = {}) {
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    let b=db.blank;b.plans[0]=[['绳索飞鸟','胸',${target},12,'cable_chest_fly','slot-fly']];
    db.blank=normalizeSpace(b,false);saveLocalOnly();newDraft(0,today(),false);${warmup ? '' : `handle('skipWarmup');`}render();`);
}

test('R3-NEW-P1-1 并发删组后保留行新记组不被旧端墓碑清除（合并/保护/复活+safeguard 清 entry 墓碑）', () => {
  const row = (id, opts = {}) => ({ id, warmup: !!opts.warmup, w: 20, lb: null, pinLevel: null, r: 12, feel: '', done: !!opts.done, loggedSetId: opts.loggedSetId || null, touched: true });
  const draft = (opts) => ({
    k: 0, date: '2026-12-20', backfill: false, startedAt: 123456, updatedAt: opts.updatedAt || 2000,
    warmupSlot: opts.warmupSlot ?? 'slot-1',
    ex: [['绳索飞鸟', '胸', opts.target ?? 1, 12, 'cable_chest_fly', 'slot-1']],
    inputs: { 'slot-1': { w: 20, r: 12 } }, entries: opts.entries || { 'slot-1': [] },
    setRows: opts.setRows, activeRowIdx: { 'slot-1': 0 }, exNotes: {}, archived: [],
    removedSetRowIds: opts.removedSetRowIds || [], removedEntryIds: opts.removedEntryIds || [],
    deadline: 0, activeSet: null, restCollapsed: false, restKind: null, undo: null
  });
  const entry = { id: 'e-f1', rowId: 'f1', slotId: 'slot-1', exerciseId: 'cable_chest_fly', name: '绳索飞鸟', muscle: '胸', mode: 'raw', loggedAt: Date.now() - 1000, groupNumber: 1, warmup: false, w: 25, r: 8, rest: null };
  // A stale draft: removed warmup+f1+f2+f3, kept f4 pending. B merged draft: kept f1 with a freshly logged set; removed warmup+f2+f3+f4 row tombstones.
  const aStale = draft({ setRows: { 'slot-1': [row('f4')] }, removedSetRowIds: ['warm', 'f1', 'f2', 'f3'] });
  const bMerged = draft({
    setRows: { 'slot-1': [row('f1', { done: true, loggedSetId: 'e-f1' })] },
    entries: { 'slot-1': [entry] },
    removedSetRowIds: ['warm', 'f2', 'f3', 'f4']
  });
  const app = createApp(new MemoryStorage());
  for (const [local, remote, newer] of [[aStale, bMerged, true], [aStale, bMerged, false], [bMerged, aStale, true], [bMerged, aStale, false]]) {
    const merged = json(app, `mergeDraftState(${JSON.stringify(local)},${JSON.stringify(remote)},${newer})`);
    const rows = merged.setRows['slot-1'];
    const f1 = rows.find(r => r.id === 'f1');
    assert.ok(f1, 'kept row f1 survives stale tombstone union');
    assert.equal(f1.done, true, 'kept row stays done');
    assert.equal(f1.loggedSetId, 'e-f1');
    assert.equal(merged.entries['slot-1'].length, 1);
    assert.equal(merged.entries['slot-1'][0].id, 'e-f1');
    assert.ok(!(merged.removedSetRowIds || []).includes('f1'), 'stale f1 row tombstone canceled');
    assert.deepEqual(merged.removedEntryIds || [], [], 'no derived entry tombstone for live logged row');
    assert.equal(rows.filter(r => !r.warmup).length, 1);
  }

  // Safeguard reviving a primary candidate row also clears its associated entry tombstone so done/logged data stays intact.
  const localKeep = draft({
    setRows: { 'slot-1': [row('f4', { done: true, loggedSetId: 'e4' })] },
    entries: { 'slot-1': [{ ...entry, id: 'e4', rowId: 'f4' }] },
    removedSetRowIds: ['warm', 'f1', 'f2', 'f3']
  });
  const remoteOther = draft({
    setRows: { 'slot-1': [row('warm', { warmup: true }), row('f1')] },
    removedSetRowIds: ['f4', 'f3', 'f2'],
    removedEntryIds: ['e4']
  });
  const revived = json(app, `mergeDraftState(${JSON.stringify(localKeep)},${JSON.stringify(remoteOther)},true)`);
  const f4 = revived.setRows['slot-1'].find(r => r.id === 'f4');
  assert.ok(f4, 'safeguard restores f4 when union would leave zero formal rows');
  assert.equal(f4.done, true);
  assert.equal(f4.loggedSetId, 'e4');
  assert.ok(revived.entries['slot-1'].some(e => e.id === 'e4'), 'entry tombstone cleared when candidate row is revived');
  assert.ok(!(revived.removedEntryIds || []).includes('e4'));
  assert.ok(!(revived.removedSetRowIds || []).includes('f4'));
  assert.ok(revived.setRows['slot-1'].filter(r => !r.warmup).length >= 1);
});

test('R3-NEW-P1-1 真实假后端双端同步链路：A 删组先同步→B 合并保留 f1 新记组→A 旧草稿再同步→A/B/远端/刷新均保留', async () => {
  const backend = createFakeBackend();
  const navA = { onLine: true, userAgent: 'node-test' }, navB = { onLine: true, userAgent: 'node-test' };
  const optsA = { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl, navigator: navA };
  const A = createApp(new MemoryStorage(), optsA);
  seedDraftishApp(A, { warmup: true, target: 4 });
  const slot = json(A, `S().draft.ex[0][5]`);
  const initRows = json(A, `S().draft.setRows[${JSON.stringify(slot)}].map(r=>r.id)`);
  assert.equal(initRows.length, 5, 'warmup + f1..f4');
  run(A, `localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();`);
  await waitFor(async () => { try { return json(A, 'syncInitialized'); } catch { return false; } }, 'A sync init');
  await forceSyncNode(A, 'A initial upload');
  const remoteBaseline = backend.snapshot();
  assert.ok(remoteBaseline.state?.blank?.draft, 'remote holds baseline draft');

  const B = createApp(new MemoryStorage(), { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl, navigator: navB });
  run(B, `localStorage.setItem('training.selfhost.key.v1','qa-key');initSelfHostSync();`);
  await waitFor(async () => { try { return json(B, 'syncInitialized'); } catch { return false; } }, 'B sync init');
  await forceSyncNode(B, 'B pull baseline');
  assert.equal(json(B, `!!S().draft`), true);
  assert.equal(json(B, `S().draft.startedAt`), json(A, `S().draft.startedAt`));
  assert.deepEqual(json(B, `S().draft.setRows[${JSON.stringify(slot)}].map(r=>r.id)`), initRows);

  navA.onLine = false; run(A, `window.dispatchEvent(new Event('offline'));true`);
  navB.onLine = false; run(B, `window.dispatchEvent(new Event('offline'));true`);
  for (const delId of [initRows[0], initRows[1], initRows[2], initRows[3]]) {
    run(A, `S().draft.currentSlot=${JSON.stringify(slot)};executeUnifiedSwipeRemove('trainSet',${JSON.stringify(delId)});`);
  }
  for (const delId of [initRows[4], initRows[3], initRows[2]]) {
    run(B, `S().draft.currentSlot=${JSON.stringify(slot)};executeUnifiedSwipeRemove('trainSet',${JSON.stringify(delId)});`);
  }
  let aState = json(A, `(()=>{let d=S().draft;return {rows:d.setRows[${JSON.stringify(slot)}].map(r=>r.id),removed:d.removedSetRowIds||[]}})()`);
  assert.deepEqual(aState.rows.map(r => r.id ?? r), [initRows[4]], 'A keeps only f4');
  assert.deepEqual(aState.rows, [initRows[4]]);
  assert.ok([initRows[0], initRows[1], initRows[2], initRows[3]].every(id => aState.removed.includes(id)));
  let bState = json(B, `(()=>{let d=S().draft;return {rows:d.setRows[${JSON.stringify(slot)}].map(r=>r.id),removed:d.removedSetRowIds||[]}})()`);
  assert.deepEqual(bState.rows, [initRows[0], initRows[1]], 'B keeps warmup + f1');
  assert.ok([initRows[2], initRows[3], initRows[4]].every(id => bState.removed.includes(id)));

  navA.onLine = true; run(A, `window.dispatchEvent(new Event('online'));true`);
  await forceSyncNode(A, 'A offline deletions push');
  const afterA = backend.snapshot().state.blank.draft;
  assert.ok(afterA.removedSetRowIds.includes(initRows[1]), 'remote received A tombstone for f1');

  // Ensure B is the newer local primary for the merge and comes online to merge against remote A.
  run(B, `S().draft.updatedAt=Math.max(Date.now(),Number(${JSON.stringify(json(A, `S().draft.updatedAt`))})+5000);true`);
  navB.onLine = true; run(B, `window.dispatchEvent(new Event('online'));true`);
  await forceSyncNode(B, 'B merge A tombstones');
  bState = json(B, `(()=>{let d=S().draft,rows=d.setRows[${JSON.stringify(slot)}]||[];return {rows:rows.map(r=>({id:r.id,done:!!r.done,warmup:!!r.warmup})),removedRows:d.removedSetRowIds||[],removedEntries:d.removedEntryIds||[]}})()`);
  assert.equal(bState.rows.filter(r => !r.warmup).length, 1, 'B merge leaves exactly one formal row');
  assert.ok(bState.rows.some(r => r.id === initRows[1]), 'B merge preserves f1');
  assert.ok(!bState.removedRows.includes(initRows[1]), 'B cleared f1 row tombstone');
  assert.deepEqual(bState.removedEntries, []);

  // B records one set on the surviving f1 row via the real logging path and syncs.
  run(B, `(()=>{let d=S().draft;d.currentSlot=${JSON.stringify(slot)};let rows=ensureSetRows(d,d.ex.find(r=>r[5]===${JSON.stringify(slot)}));let idx=rows.findIndex(r=>r.id===${JSON.stringify(initRows[1])});d.activeRowIdx[${JSON.stringify(slot)}]=idx>=0?idx:0;syncDraftInput(d,d.ex.find(r=>r[5]===${JSON.stringify(slot)}),rows[d.activeRowIdx[${JSON.stringify(slot)}]]);lock=0;})()`);
  logCurrent(B, { w: 22.5, r: 9 });
  const logged = json(B, `(()=>{let d=S().draft,rows=d.setRows[${JSON.stringify(slot)}],f1=rows.find(r=>r.id===${JSON.stringify(initRows[1])}),e=d.entries[${JSON.stringify(slot)}][0];return {entryId:e?.id||null,rowId:e?.rowId||null,f1Done:!!f1?.done,f1Logged:f1?.loggedSetId||null,entries:d.entries[${JSON.stringify(slot)}].length}})()`);
  assert.ok(logged.entryId);
  assert.equal(logged.rowId, initRows[1]);
  assert.equal(logged.f1Done, true);
  assert.equal(logged.f1Logged, logged.entryId);
  await forceSyncNode(B, 'B logged set sync');
  let serverDraft = backend.snapshot().state.blank.draft;
  assert.equal((serverDraft.entries[slot] || []).length, 1);
  assert.equal(serverDraft.entries[slot][0].id, logged.entryId);
  assert.deepEqual(serverDraft.removedEntryIds || [], []);

  // A still has its stale tombstone for f1 in memory; syncing must not kill B's new set.
  await forceSyncNode(A, 'A stale resync');
  const checkDevice = (app, label) => {
    const state = json(app, `(()=>{let d=S().draft,rows=d.setRows[${JSON.stringify(slot)}]||[],f1=rows.find(r=>r.id===${JSON.stringify(initRows[1])}),entries=d.entries[${JSON.stringify(slot)}]||[];return {rows:rows.map(r=>({id:r.id,done:!!r.done,warmup:!!r.warmup,loggedSetId:r.loggedSetId||null})),entryIds:entries.map(e=>e.id),removedRows:d.removedSetRowIds||[],removedEntries:d.removedEntryIds||[],hasF1:!!f1,f1Done:!!f1?.done,f1Logged:f1?.loggedSetId||null,formal:rows.filter(r=>!r.warmup).length}})()`);
    assert.ok(state.hasF1, label + ' keeps f1 row');
    assert.equal(state.f1Done, true, label + ' f1 row stays done');
    assert.equal(state.f1Logged, logged.entryId, label + ' f1 row loggedSetId preserved');
    assert.ok(state.entryIds.includes(logged.entryId), label + ' keeps logged entry');
    assert.ok(!state.removedRows.includes(initRows[1]), label + ' removes stale f1 row tombstone');
    assert.deepEqual(state.removedEntries, [], label + ' removedEntryIds empty');
    assert.ok(state.formal >= 1, label + ' still has formal row');
  };
  checkDevice(A, 'A after stale sync');
  serverDraft = backend.snapshot().state.blank.draft;
  assert.ok((serverDraft.entries[slot] || []).some(e => e.id === logged.entryId), 'remote still keeps logged set');
  assert.equal(serverDraft.setRows[slot].find(r => r.id === initRows[1])?.done, true);
  assert.deepEqual(serverDraft.removedEntryIds || [], []);

  // Refresh both devices from their persisted storage; both must still have the logged set.
  const A2 = createApp(A.storage, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl, navigator: navA });
  const B2 = createApp(B.storage, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl, navigator: navB });
  run(A2, `initSelfHostSync();true`);
  run(B2, `initSelfHostSync();true`);
  for (const [dev, label] of [[A2, 'A refresh'], [B2, 'B refresh']]) {
    await waitFor(async () => { try { return json(dev, 'syncInitialized'); } catch { return false; } }, label + ' sync init');
    await forceSyncNode(dev, label + ' pull');
    checkDevice(dev, label);
  }
});

test('R3-NEW-P1-2 同步应用保留收尾/分享瞬态上下文，仅会话删除时回退，返回收尾页可重建 summaryInfo', () => {
  const app = createApp(new MemoryStorage());
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;S().days={};saveLocalOnly();`);
  const d = json(app, `day(-1)`);
  const t = json(app, pastTimestampExpr(-1, 6));
  const sess = {
    id: 'sum-s', kind: 0, startedAt: t - 1200000, completedAt: t, durationSeconds: 1200,
    sets: [{ id: 'ss1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: t - 600000 }],
    notes: {}, samplePhotoId: ''
  };
  addSession(app, d, sess);
  run(app, `selected=${JSON.stringify(d)};page='summary';summaryInfo={sessionId:'sum-s',date:${JSON.stringify(d)},k:0,prevDate:'2026-01-01',prevSessionId:'prev-x'};shareState=null;`);
  const syncedSpace = json(app, `(()=>{
    const sp=structuredClone(S());
    sp.days[${JSON.stringify(d)}].sessions[0].sets[0].w=62.5;
    sp.days[${JSON.stringify(d)}].sessions[0].samplePhotoId='plates_glow';
    return normalizeSpace(sp,false);
  })()`);
  run(app, `applyRealSpaceSafely(${JSON.stringify(syncedSpace)},new Date().toISOString(),4,{});`);
  let st = json(app, `({page,selected,summaryInfo,shareState,currentW:sessions(${JSON.stringify(d)})[0].sets[0].w})`);
  assert.equal(st.page, 'summary');
  assert.equal(st.selected, d);
  assert.deepEqual(st.summaryInfo, { sessionId: 'sum-s', date: d, k: 0, prevDate: '2026-01-01', prevSessionId: 'prev-x' });
  assert.equal(st.currentW, 62.5, 'merged session data applied');
  assert.equal(st.shareState, null);

  // Share card context survives sync and keeps origin/dataUrl/status metadata while session photo is updated.
  run(app, `page='shareCard';shareState={origin:'summary',date:${JSON.stringify(d)},sessionId:'sum-s',dataUrl:'data:image/png;base64,OLD',statusNote:'旧提示'};summaryInfo=null;`);
  const syncedPhoto = json(app, `(()=>{const sp=structuredClone(S());sp.days[${JSON.stringify(d)}].sessions[0].samplePhotoId='studio_minimal';return normalizeSpace(sp,false)})()`);
  run(app, `applyRealSpaceSafely(${JSON.stringify(syncedPhoto)},new Date().toISOString(),5,{});`);
  st = json(app, `({page,shareState,summaryInfo,photo:sessions(${JSON.stringify(d)})[0].samplePhotoId})`);
  assert.equal(st.page, 'shareCard');
  assert.deepEqual(st.shareState, { origin: 'summary', date: d, sessionId: 'sum-s', dataUrl: 'data:image/png;base64,OLD', statusNote: '旧提示' });
  assert.equal(st.photo, 'studio_minimal');
  assert.ok(json(app, `shareCardView()`).includes('shareCardImg'), 'share view is real card, not empty entry prompt');

  // Summary survives when shareState was not involved.
  run(app, `summaryInfo={sessionId:'sum-s',date:${JSON.stringify(d)},k:0,prevDate:'2026-01-01',prevSessionId:'prev-x'};shareState=null;page='summary';applyRealSpaceSafely(${JSON.stringify(syncedSpace)},new Date().toISOString(),6,{});`);
  st = json(app, `({page,summaryInfo})`);
  assert.equal(st.page, 'summary');
  assert.equal(st.summaryInfo.sessionId, 'sum-s');
  assert.equal(st.summaryInfo.prevSessionId, 'prev-x');
  assert.ok(json(app, `summaryView()`).includes('训练已完成'));

  // When the target session is truly deleted, clean contexts and fall back safely instead of lying.
  const emptySpace = json(app, `(()=>{const sp=structuredClone(S());sp.days={};return normalizeSpace(sp,false)})()`);
  run(app, `page='summary';summaryInfo={sessionId:'sum-s',date:${JSON.stringify(d)},k:0,prevDate:null,prevSessionId:null};shareState=null;applyRealSpaceSafely(${JSON.stringify(emptySpace)},new Date().toISOString(),7,{});`);
  st = json(app, `({page,summaryInfo,shareState,selected})`);
  assert.equal(st.page, 'history');
  assert.equal(st.summaryInfo, null);
  assert.equal(st.selected, d);

  run(app, `page='shareCard';shareState={origin:'summary',date:${JSON.stringify(d)},sessionId:'sum-s',dataUrl:'x',statusNote:''};summaryInfo=null;applyRealSpaceSafely(${JSON.stringify(emptySpace)},new Date().toISOString(),8,{});`);
  st = json(app, `({page,summaryInfo,shareState})`);
  assert.equal(st.page, 'history');
  assert.equal(st.shareState, null);

  // backFromShare with origin summary reconstructs summaryInfo from shareState date/sessionId even if it was cleared.
  addSession(app, d, sess);
  run(app, `page='shareCard';summaryInfo=null;shareState={origin:'summary',date:${JSON.stringify(d)},sessionId:'sum-s',dataUrl:'x',statusNote:''};handle('backFromShare');`);
  st = json(app, `({page,selected,summaryInfo})`);
  assert.equal(st.page, 'summary');
  assert.equal(st.selected, d);
  assert.equal(st.summaryInfo?.sessionId, 'sum-s');
  assert.equal(st.summaryInfo?.date, d);
  assert.equal(st.summaryInfo?.k, 0);
  assert.ok(Object.prototype.hasOwnProperty.call(st.summaryInfo, 'prevDate'));
  assert.ok(Object.prototype.hasOwnProperty.call(st.summaryInfo, 'prevSessionId'));
  run(app, `page='shareCard';shareState={origin:'history',date:${JSON.stringify(d)},sessionId:'sum-s',dataUrl:'x',statusNote:''};handle('backFromShare');`);
  assert.equal(json(app, `page`), 'history');
});

test('R3-NEW-P1-3 覆盖导入携带空间重置语义，合并时完整替换旧远端数据且普通合并导入不受影响', () => {
  const app = createApp(new MemoryStorage());
  run(app, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;S().days={};S().custom=[{id:'custom_old',name:'旧自定义',muscle:'胸',gear:'绳索',aliases:'',mode:'raw'}];S().displayNames={barbell_bench_press:'旧别名'};S().settings={defaultWeightUnit:'kg'};saveLocalOnly();`);
  const dOld = json(app, `day(-1)`), dNew = json(app, `day(-2)`);
  const tOld = json(app, `dateObj(day(-1)).getTime()+6*3600000`), tNew = json(app, `dateObj(day(-2)).getTime()+6*3600000`);
  addSession(app, dOld, { id: 'sess-old-keep', kind: 0, startedAt: tOld - 600000, completedAt: tOld, durationSeconds: 600, sets: [
    { id: 'old1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: tOld - 500000 }
  ], notes: {}, samplePhotoId: '' });
  const staleOld = json(app, `normalizeSpace(structuredClone(S()),false)`);
  const backup = {
    schema: 'fitness-journal-backup', schemaVersion: 1, version: 4, exportedAt: new Date().toISOString(), space: 'real',
    data: {
      schemaVersion: 1, version: 4,
      plans: [
        [['杠铃卧推', '胸', 5, 6, 'barbell_bench_press', 'overwrite-bench'], ['绳索飞鸟', '胸', 2, 12, 'cable_chest_fly', 'overwrite-fly']],
        [['高位下拉', '背', 4, 10, 'selector_lat_pulldown', 'overwrite-pull']], [], []
      ],
      order: [3, 2, 1, 0], pos: 2,
      days: {
        [dNew]: { sessions: [{ id: 'sess-overwrite-new', kind: 0, startedAt: tNew - 600000, completedAt: tNew, durationSeconds: 600, sets: [
          { id: 'new1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 70, r: 6, loggedAt: tNew - 500000 }
        ], notes: {}, samplePhotoId: '' }], kg: 71.2, photos: [] }
      },
      custom: [{ id: 'custom_new', name: '新自定义', muscle: '背', gear:'绳索', aliases:'', mode:'raw' }],
      displayNames: { barbell_bench_press: '覆盖别名', '/ignore': 'x' },
      preferences: { barbell_bench_press: { mode: 'raw', unit: 'lb', stepKg: 2.5, stepLb: 5 } },
      settings: { defaultWeightUnit: 'lb' },
      homeOrder: ['moves', 'today', 'calendar', 'previous']
    }
  };
  run(app, `(()=>{const res=analyzeImportPayload(${JSON.stringify(backup)});pendingImport=res;applyPendingImport('overwrite');})()`);
  let local = json(app, `(()=>{const sp=S();return {days:Object.keys(sp.days||{}),sessions:(sp.days[${JSON.stringify(dNew)}]?.sessions||[]).map(s=>s.id),custom:(sp.custom||[]).map(x=>x.id),display:sp.displayNames,unit:defaultWeightUnit(),order:sp.order,pos:sp.pos,plans:sp.plans[0].map(r=>r[4]),reset:sp.spaceResetAt||0,tombSessions:sp.deletedSessionIds||[],tombSets:sp.deletedSetKeys||[],homeOrder:sp.homeOrder||[],draft:!!sp.draft,todayPlans:sp.todayPlans,conflicts:sp.draftConflicts||[]}})()`);
  assert.deepEqual(local.days, [dNew]);
  assert.deepEqual(local.sessions, ['sess-overwrite-new']);
  assert.deepEqual(local.custom, ['custom_new']);
  assert.equal(local.display['barbell_bench_press'], '覆盖别名');
  assert.equal(local.unit, 'lb');
  assert.deepEqual(local.order, [3, 2, 1, 0]);
  assert.equal(local.pos, 2);
  assert.deepEqual(local.plans, ['barbell_bench_press', 'cable_chest_fly']);
  assert.ok(local.reset > tOld && local.reset > 0);
  assert.deepEqual(local.tombSessions, []);
  assert.deepEqual(local.tombSets, []);
  assert.equal(local.draft, false);
  assert.deepEqual(local.todayPlans, {});
  assert.deepEqual(local.conflicts, []);
  assert.deepEqual(local.homeOrder, ['moves', 'today', 'calendar', 'previous']);

  // Local reset side newer than stale remote -> full replace, no old day/custom resurrection.
  const mergedFromLocal = json(app, `(()=>{
    const l=normalizeSpace(structuredClone(S()),false),r=normalizeSpace(${JSON.stringify(staleOld)},false);
    const out=mergeRealSpaces(l,r,{localTs:${local.reset},remoteTs:${local.reset - 1000}});
    return {days:Object.keys(out.days||{}),custom:(out.custom||[]).map(x=>x.id),unit:out.settings?.defaultWeightUnit,order:out.order,pos:out.pos,reset:out.spaceResetAt||0,plans:(out.plans?.[0]||[]).map(r=>r[4])};
  })()`);
  assert.deepEqual(mergedFromLocal.days, [dNew]);
  assert.deepEqual(mergedFromLocal.custom, ['custom_new']);
  assert.equal(mergedFromLocal.unit, 'lb');
  assert.deepEqual(mergedFromLocal.order, [3, 2, 1, 0]);
  assert.equal(mergedFromLocal.pos, 2);
  assert.equal(mergedFromLocal.reset, local.reset);
  assert.deepEqual(mergedFromLocal.plans, ['barbell_bench_press', 'cable_chest_fly']);

  // Remote reset side newer than stale local -> second device also full-replaces local stale data.
  const mergedFromRemote = json(app, `(()=>{
    const l=normalizeSpace(${JSON.stringify(staleOld)},false),r=normalizeSpace(structuredClone(S()),false);
    const out=mergeRealSpaces(l,r,{localTs:${local.reset - 1000},remoteTs:${local.reset}});
    return {days:Object.keys(out.days||{}),custom:(out.custom||[]).map(x=>x.id),unit:out.settings?.defaultWeightUnit,reset:out.spaceResetAt||0};
  })()`);
  assert.deepEqual(mergedFromRemote.days, [dNew]);
  assert.deepEqual(mergedFromRemote.custom, ['custom_new']);
  assert.equal(mergedFromRemote.unit, 'lb');
  assert.equal(mergedFromRemote.reset, local.reset);

  // A reset older than newer data on the other side does not wipe that newer side (strict newer-than-all-updates guard).
  const resetOlderSpace = json(app, `normalizeSpace({...structuredClone(S()),spaceResetAt:5000},false)`);
  const newerOtherSpace = JSON.parse(JSON.stringify(staleOld));
  newerOtherSpace.spaceResetAt = 0;
  newerOtherSpace.days = {
    [dOld]: { sessions: [{
      id: 'sess-old-keep', kind: 0, startedAt: 9000, completedAt: 9000, durationSeconds: 60,
      sets: [{ id: 'keep', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: 9000 }],
      notes: {}, samplePhotoId: ''
    }], photos: [] }
  };
  const resetOlder = json(app, `(()=>{
    const out=mergeRealSpaces(normalizeSpace(${JSON.stringify(resetOlderSpace)},false),normalizeSpace(${JSON.stringify(newerOtherSpace)},false),{localTs:5000,remoteTs:9000});
    return {hasOld:Object.prototype.hasOwnProperty.call(out.days||{},${JSON.stringify(dOld)}),hasNew:Object.prototype.hasOwnProperty.call(out.days||{},${JSON.stringify(dNew)}),reset:out.spaceResetAt||0};
  })()`);
  assert.equal(resetOlder.hasOld, true, 'newer other-side data is not wiped by an older reset timestamp');
  assert.equal(resetOlder.reset, 5000);

  // Normal merge import keeps existing data additive and never creates a reset epoch.
  const app2 = createApp(new MemoryStorage());
  run(app2, `db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;S().days={};S().custom=[{id:'custom_old',name:'旧自定义',muscle:'胸',gear:'绳索',aliases:'',mode:'raw'}];saveLocalOnly();`);
  addSession(app2, dOld, { id: 'sess-old-keep', kind: 0, startedAt: tOld - 600000, completedAt: tOld, durationSeconds: 600, sets: [
    { id: 'old1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: tOld - 500000 }
  ], notes: {}, samplePhotoId: '' });
  run(app2, `(()=>{const res=analyzeImportPayload(${JSON.stringify(backup)});pendingImport=res;applyPendingImport('merge');})()`);
  const mergedImport = json(app2, `(()=>{const sp=S();return {days:Object.keys(sp.days||{}).sort(),custom:(sp.custom||[]).map(x=>x.id).sort(),reset:sp.spaceResetAt||0}})()`);
  assert.deepEqual(mergedImport.days, [dOld, dNew].sort());
  assert.deepEqual(mergedImport.custom, ['custom_new', 'custom_old']);
  assert.equal(mergedImport.reset, 0);
  const normalSync = json(app2, `(()=>{
    const l=normalizeSpace(structuredClone(S()),false);
    const r=normalizeSpace({...structuredClone(l),days:{...structuredClone(l.days),'2026-12-01':{sessions:[{id:'sess-other',kind:0,startedAt:1,completedAt:2,durationSeconds:60,sets:[{id:'o1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:50,r:10,loggedAt:1}],notes:{},samplePhotoId:''}],photos:[]}},custom:[...l.custom,{id:'custom_remote',name:'远端自定义',muscle:'背',gear:'绳索',aliases:'',mode:'raw'}]},false);
    const out=mergeRealSpaces(l,r,{localTs:1000,remoteTs:2000});
    return {days:Object.keys(out.days||{}).sort(),custom:(out.custom||[]).map(x=>x.id).sort(),reset:out.spaceResetAt||0};
  })()`);
  assert.ok(normalSync.days.includes('2026-12-01') && normalSync.days.includes(dOld) && normalSync.days.includes(dNew));
  assert.ok(normalSync.custom.includes('custom_remote') && normalSync.custom.includes('custom_old') && normalSync.custom.includes('custom_new'));
  assert.equal(normalSync.reset, 0);
});

test('R3-NEW-P2-1 轮换撤销/重做快照同时恢复 order/pos/override（含末位移除与安全 clamp）', () => {
  const app = createApp(new MemoryStorage());
  run(app, `S().order=[0,1,2,3];S().pos=3;S().override=null;`);
  assert.equal(json(app, `current()`), 3);
  run(app, `executeUnifiedSwipeRemove('rotationDay','1');`);
  let st = json(app, `({order:S().order,pos:S().pos,override:S().override,snap:S().orderUndo?.rotation?.snapshot,redo:S().orderUndo?.rotation?.redo,current:current()})`);
  assert.deepEqual(st.order, [0, 2, 3]);
  assert.equal(st.pos, 0, 'pos clamped after removing at end position');
  assert.equal(st.current, 0);
  assert.deepEqual(st.snap?.order, [0, 1, 2, 3]);
  assert.equal(st.snap?.pos, 3);
  assert.equal(st.snap?.override, null);
  assert.deepEqual(st.redo?.order, [0, 2, 3]);
  assert.equal(st.redo?.pos, 0);
  run(app, `S().override={kind:2,date:today()};undoOrder('rotation');`);
  st = json(app, `({order:S().order,pos:S().pos,override:S().override,current:current(),redo:S().orderRedo?.rotation?.snapshot,undo:S().orderUndo?.rotation?.snapshot})`);
  assert.deepEqual(st.order, [0, 1, 2, 3]);
  assert.equal(st.pos, 3, 'undo restores previous position 3');
  assert.equal(st.override, null, 'undo restores previous override state');
  assert.equal(st.current, 3, 'home/current returns to rest day');
  assert.deepEqual(st.redo?.order, [0, 2, 3]);
  assert.equal(st.redo?.pos, 0);
  run(app, `redoOrder('rotation');`);
  st = json(app, `({order:S().order,pos:S().pos,override:S().override,current:current()})`);
  assert.deepEqual(st.order, [0, 2, 3]);
  assert.equal(st.pos, 0);
  assert.equal(st.current, 0);
  run(app, `undoOrder('rotation');`);
  assert.deepEqual(json(app, `({order:S().order,pos:S().pos,current:current()})`), { order: [0, 1, 2, 3], pos: 3, current: 3 });

  // Order drag snapshot also keeps pos/override and restores them.
  run(app, `S().order=[0,1,2,3];S().pos=2;S().override=null;orderCommit('rotation','0',['1','2','0','3']);`);
  st = json(app, `({order:S().order,pos:S().pos,snap:S().orderUndo?.rotation?.snapshot,redo:S().orderUndo?.rotation?.redo})`);
  assert.deepEqual(st.order, [1, 2, 0, 3]);
  assert.equal(st.pos, 2);
  assert.equal(st.snap?.pos, 2);
  assert.equal(st.redo?.pos, 2);
  run(app, `undoOrder('rotation');redoOrder('rotation');undoOrder('rotation');`);
  assert.deepEqual(json(app, `({order:S().order,pos:S().pos})`), { order: [0, 1, 2, 3], pos: 2 });

  // Add day undo/redo keeps pos and override snapshot.
  run(app, `S().order=[0,1,2];S().pos=2;S().override={kind:1,date:today()};handle('rotAdd','3');`);
  st = json(app, `({order:S().order,pos:S().pos,override:S().override,snap:S().orderUndo?.rotation?.snapshot})`);
  assert.deepEqual(st.order, [0, 1, 2, 3]);
  assert.equal(st.pos, 2);
  assert.deepEqual(st.snap?.override, { kind: 1, date: json(app, `today()`) });
  assert.equal(st.snap?.pos, 2);
  run(app, `undoOrder('rotation');`);
  st = json(app, `({order:S().order,pos:S().pos,override:S().override})`);
  assert.deepEqual(st.order, [0, 1, 2]);
  assert.equal(st.pos, 2);
  assert.deepEqual(st.override, { kind: 1, date: json(app, `today()`) });
  run(app, `redoOrder('rotation');`);
  st = json(app, `({order:S().order,pos:S().pos,override:S().override})`);
  assert.deepEqual(st.order, [0, 1, 2, 3]);
  assert.equal(st.pos, 2);
  assert.deepEqual(st.override, { kind: 1, date: json(app, `today()`) });

  // Restoring a stale pos beyond the target order length clamps safely.
  run(app, `S().order=[0,1];S().pos=1;applyRotationOrderState({order:[2,3,0],pos:99,override:null});`);
  st = json(app, `({order:S().order,pos:S().pos})`);
  assert.deepEqual(st.order, [2, 3, 0]);
  assert.equal(st.pos, 2);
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
if (process.exitCode) console.error(`\n${passed}/${tests.length} ux-round3 tests passed`);
else console.log(`\n${passed}/${tests.length} ux-round3 tests passed`);

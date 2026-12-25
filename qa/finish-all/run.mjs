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
    focus() {}, select() {}, setAttribute() {}, append() {}, remove() {}, click() {}
  };
}

function createApp(storage) {
  const elements = new Map();
  const listeners = new Map();
  const getElement = selector => {
    if (!elements.has(selector)) elements.set(selector, makeElement(selector));
    return elements.get(selector);
  };
  const document = {
    visibilityState: 'visible',
    body: Object.assign(makeElement('body'), {
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }, dataset: {}
    }),
    querySelector: getElement,
    querySelectorAll: () => [],
    getElementById: id => getElement('#' + id),
    createElement: tag => makeElement(tag),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener() {}, execCommand() { return true; }
  };
  const location = {
    search: '?preview=private', pathname: '/preview/index.html',
    href: 'http://localhost/preview/index.html?preview=private',
    protocol: 'http:', hostname: 'localhost', origin: 'http://localhost'
  };
  const window = {
    __FITNESS_SELFHOST_ONLY__: false, innerWidth: 390, innerHeight: 844, scrollY: 0,
    scrollTo() {}, addEventListener() {}, removeEventListener() {}, isSecureContext: false
  };
  window.window = window; window.self = window; window.top = window;
  const navigator = { onLine: true, userAgent: 'node-test' };
  const contextObject = {
    console, document, window, location, localStorage: storage, navigator,
    crypto: crypto.webcrypto || crypto,
    structuredClone: globalThis.structuredClone,
    URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', getPropertyValue: () => '' }),
    fetch: async () => { throw new Error('network disabled'); },
    AbortController, Blob, File: undefined, Image: class {}
  };
  contextObject.globalThis = contextObject;
  const context = vm.createContext(contextObject);
  vm.runInContext(coreScript, context, { filename: 'preview/index.html' });
  vm.runInContext('render=()=>{};refreshLogButton=()=>{};', context);
  return {
    ctx: context,
    element(selector) { return getElement(selector); }
  };
}

function useBlankSpace(app) {
  vm.runInContext(`
    db.mode='blank';
    db.blank=normalizeSpace(null,false);
    db.demo=null;
    db.guided=true;
    db.realStarted=true;
    saveLocalOnly();
  `, app.ctx);
}

function run(app, code) { return vm.runInContext('{' + code + '\n}', app.ctx); }
function json(app, expr) { return JSON.parse(JSON.stringify(vm.runInContext(expr, app.ctx))); }

function setPlan(app, counts) {
  run(app, `
    let rows=planRows().slice(0, ${counts.length}).map(r=>r.slice());
    ${counts.map((n, i) => `rows[${i}][2]=${n};`).join('')}
    S().plans[0]=rows;
    saveLocalOnly();
  `);
  return json(app, `planRows().slice(0, ${counts.length}).map(r=>r.slice())`);
}

function startDraft(app, skipWarmup = true) {
  run(app, `newDraft(0,today(),false);`);
  if (skipWarmup) run(app, `handle('skipWarmup');`);
}

function logCurrent(app, { w = 40, r = 8 } = {}) {
  run(app, `
    let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    r.w=${w};r.r=${r};r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');
  `);
}

function skipRest(app) {
  if (json(app, `!!S().draft.deadline`)) run(app, `handle('skip');`);
}

function dialog(app) {
  return json(app, `(()=>{let el=$('#dlg');return {open:!!el.open,html:el.innerHTML}})()`);
}

function completeExercise(app, count, opts = {}) {
  logCurrent(app, opts);
  for (let i = 1; i < count; i++) {
    skipRest(app);
    logCurrent(app, opts);
  }
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('整场最后待做正式组完成自动打开现有结束确认，确认才结束保存且只保存一次', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = setPlan(app, [2, 2]);
  startDraft(app);
  const [slotA, slotB] = rows.map(r => r[5]);

  logCurrent(app);
  skipRest(app);
  logCurrent(app);
  let between = json(app, `(()=>{let d=S().draft;return {restKind:d.restKind,current:d.currentSlot,flag:d.allDonePrompted||false,dlg:$('#dlg').open}})()`);
  assert.equal(between.restKind, 'exercise', 'non-last exercise still triggers between-exercise rest');
  assert.equal(between.current, slotA);
  assert.equal(between.flag, false);
  assert.equal(between.dlg, false, 'between-exercise rest must not open finish confirmation');
  run(app, `handle('skip');`);
  assert.equal(json(app, `S().draft.currentSlot`), slotB);

  logCurrent(app);
  skipRest(app);
  const beforeLast = json(app, `(()=>({dlg:$('#dlg').open,flag:S().draft.allDonePrompted||false,recorded:recorded(S().draft).length,sessions:sessions(today()).length}))()`);
  assert.equal(beforeLast.dlg, false);
  assert.equal(beforeLast.flag, false);
  assert.equal(beforeLast.recorded, 3);

  logCurrent(app);
  const prompted = json(app, `(()=>{let d=S().draft;return {dlg:$('#dlg').open,html:$('#dlg').innerHTML,flag:d.allDonePrompted,current:d.currentSlot,restKind:d.restKind||null,deadline:d.deadline,recorded:recorded(d).length,formal:recorded(d).filter(x=>!x.warmup).length,sessions:sessions(today()).length,draft:!!d}})()`);
  assert.equal(prompted.dlg, true, 'finishing all pending formal sets opens the existing finish confirmation');
  assert.equal(prompted.flag, true);
  assert.equal(prompted.current, slotB);
  assert.equal(prompted.restKind, null, 'last pending exercise does not start between-exercise rest');
  assert.ok(prompted.deadline > Date.now());
  assert.equal(prompted.recorded, 4);
  assert.equal(prompted.formal, 4);
  assert.equal(prompted.sessions, 0, 'session must not be saved before confirmation');
  assert.equal(prompted.draft, true);
  assert.ok(prompted.html.includes('结束本次训练？'));
  assert.ok(prompted.html.includes('确认结束'));
  assert.ok(prompted.html.includes('继续训练'));
  assert.ok(prompted.html.includes('4'));

  run(app, `handle('done');`);
  const saved = json(app, `(()=>({draft:S().draft,page,sessions:sessions(today()).length,sets:sessions(today())[0]?.sets?.length||0}))()`);
  assert.equal(saved.draft, null);
  assert.equal(saved.page, 'summary');
  assert.equal(saved.sessions, 1);
  assert.equal(saved.sets, 4);

  run(app, `handle('done');`);
  assert.equal(json(app, `sessions(today()).length`), 1, 'confirming finish again must not create another session');
});

test('继续训练保留同一草稿，可改组和再加组，关闭后刷新或其他事件不重复弹窗', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = setPlan(app, [1, 1]);
  startDraft(app);
  run(app, `S().draft.exNotes={barbell_bench_press:'KEEP_NOTE'};save();`);
  const startedAt = json(app, `S().draft.startedAt`);
  logCurrent(app, { w: 45 });
  skipRest(app);
  logCurrent(app, { w: 35 });
  const opened = dialog(app);
  assert.equal(opened.open, true);
  assert.equal(json(app, `S().draft.allDonePrompted`), true);
  const beforeClose = json(app, `(()=>({sets:recorded(S().draft).length,current:S().draft.currentSlot,note:S().draft.exNotes.barbell_bench_press}))()`);
  assert.equal(beforeClose.sets, 2);

  run(app, `handle('close');`);
  const continued = json(app, `(()=>({open:$('#dlg').open,draft:!!S().draft,startedAt:S().draft.startedAt,sets:recorded(S().draft).length,current:S().draft.currentSlot,flag:S().draft.allDonePrompted,note:S().draft.exNotes.barbell_bench_press}))()`);
  assert.equal(continued.open, false);
  assert.equal(continued.draft, true);
  assert.equal(continued.startedAt, startedAt);
  assert.equal(continued.sets, beforeClose.sets);
  assert.equal(continued.current, beforeClose.current);
  assert.equal(continued.flag, true);
  assert.equal(continued.note, 'KEEP_NOTE');

  // Reload/refresh with the persisted all-done draft: no automatic re-open.
  const app2 = createApp(storage);
  assert.equal(json(app2, `(()=>({open:$('#dlg').open,draft:!!S().draft,flag:S().draft.allDonePrompted,startedAt:S().draft.startedAt,note:S().draft.exNotes.barbell_bench_press}))()`).open, false);
  assert.equal(json(app2, `S().draft.allDonePrompted`), true);
  assert.equal(json(app2, `S().draft.startedAt`), startedAt);
  assert.equal(json(app2, `S().draft.exNotes.barbell_bench_press`), 'KEEP_NOTE');
  run(app2, `render();tick();settle(S().draft);save();`);
  assert.equal(dialog(app2).open, false, 'render/tick/refresh must not re-open finish confirmation');

  // Edit an old completed set: no auto dialog, same draft, weight persists.
  const slotB = rows[1][5];
  run(app2, `handle('selectRow','0');handle('adjust','w+');lock=0;handle('log');`);
  const edited = json(app2, `(()=>{let d=S().draft,e=d.entries[${JSON.stringify(slotB)}];return {open:$('#dlg').open,startedAt:d.startedAt,entries:e.length,w:e[0].w,flag:d.allDonePrompted}})()`);
  assert.equal(edited.open, false);
  assert.equal(edited.startedAt, startedAt);
  assert.equal(edited.entries, 1);
  assert.equal(edited.w, 37.5);
  assert.equal(edited.flag, true);

  // Continue exercising: add a set row, then log it; completing the newly added last set prompts again.
  run(app2, `handle('addSetRow');`);
  const added = json(app2, `(()=>{let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row);return {open:$('#dlg').open,rows:rows.length,startedAt:d.startedAt,allDone:allFormalSetsDone(d),pending:completedExercisesInfo(d).pending.length,flag:d.allDonePrompted}})()`);
  assert.equal(added.open, false);
  assert.equal(added.rows, 2);
  assert.equal(added.startedAt, startedAt);
  assert.equal(added.allDone, false);
  assert.equal(added.pending, 1);
  assert.equal(added.flag, false, 'adding a pending formal set resets the finish prompt trigger');
  logCurrent(app2, { w: 32.5 });
  const relogged = json(app2, `(()=>{let d=S().draft,e=d.entries[${JSON.stringify(slotB)}];return {open:$('#dlg').open,startedAt:d.startedAt,entries:e.length,allDone:allFormalSetsDone(d),flag:d.allDonePrompted}})()`);
  assert.equal(relogged.open, true, 'completing the newly added final formal set opens finish confirmation again');
  assert.equal(relogged.startedAt, startedAt);
  assert.equal(relogged.entries, 2);
  assert.equal(relogged.allDone, true);
  assert.equal(relogged.flag, true);

  // Manual finish still works and saves the same draft exactly once.
  run(app2, `handle('close');handle('finish');`);
  assert.equal(dialog(app2).open, true);
  run(app2, `handle('done');handle('done');`);
  const finished = json(app2, `(()=>({draft:S().draft,page,sessions:sessions(today()).length,sets:sessions(today())[0]?.sets?.length||0}))()`);
  assert.equal(finished.draft, null);
  assert.equal(finished.sessions, 1);
  assert.equal(finished.sets, 3);
});

test('编辑旧组、热身、刷新与同步回填不触发，单动作结束仍走动作间倒计时', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = setPlan(app, [2, 2, 2]);
  startDraft(app);

  // Two non-last exercises finish with between-exercise rest only.
  completeExercise(app, 2);
  let state = json(app, `(()=>{let d=S().draft;return {restKind:d.restKind,open:$('#dlg').open,flag:d.allDonePrompted||false,current:d.currentSlot}})()`);
  assert.equal(state.restKind, 'exercise');
  assert.equal(state.open, false);
  assert.equal(state.flag, false);
  run(app, `handle('skip');`);
  completeExercise(app, 2);
  state = json(app, `(()=>{let d=S().draft;return {restKind:d.restKind,open:$('#dlg').open,flag:d.allDonePrompted||false,current:d.currentSlot}})()`);
  assert.equal(state.restKind, 'exercise');
  assert.equal(state.open, false);
  assert.equal(state.flag, false);
  run(app, `handle('skip');`);
  logCurrent(app);
  skipRest(app);

  // Before the final formal set, editing an old completed set must not trigger finish confirmation.
  run(app, `handle('selectRow','0');handle('adjust','w+');lock=0;handle('log');`);
  let editState = json(app, `(()=>({open:$('#dlg').open,flag:S().draft.allDonePrompted||false,entries:S().draft.entries[${JSON.stringify(rows[2][5])}].length,allDone:allFormalSetsDone(S().draft)}))()`);
  assert.equal(editState.open, false);
  assert.equal(editState.flag, false);
  assert.equal(editState.entries, 1);
  assert.equal(editState.allDone, false);
  run(app, `handle('selectRow','1');`);
  logCurrent(app);
  assert.equal(dialog(app).open, true, 'final pending formal set still opens finish confirmation once');
  run(app, `handle('close');`);

  // Warmup completion must not trigger even if every formal set is already done.
  const appWarm = createApp(new MemoryStorage());
  useBlankSpace(appWarm);
  setPlan(appWarm, [1]);
  run(appWarm, `newDraft(0,today(),false);`);
  run(appWarm, `handle('selectRow','1');let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),r=rows[1];r.w=40;r.r=8;r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');`);
  assert.equal(dialog(appWarm).open, true);
  run(appWarm, `handle('close');S().draft.allDonePrompted=false;save();`);
  run(appWarm, `handle('selectRow','0');let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),r=rows[0];r.w=20;r.r=10;r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');`);
  const warm = json(appWarm, `(()=>({open:$('#dlg').open,warm:recorded(S().draft).filter(x=>x.warmup).length,flag:S().draft.allDonePrompted||false,allDone:allFormalSetsDone(S().draft)}))()`);
  assert.equal(warm.warm, 1);
  assert.equal(warm.open, false, 'warmup completion never triggers finish confirmation');
  assert.equal(warm.allDone, true);

  // Refresh/reload with all-done draft and flag cleared must not trigger.
  const storageSync = new MemoryStorage();
  const appSync = createApp(storageSync);
  useBlankSpace(appSync);
  setPlan(appSync, [1]);
  startDraft(appSync);
  logCurrent(appSync);
  assert.equal(dialog(appSync).open, true);
  run(appSync, `handle('close');S().draft.allDonePrompted=false;save();`);
  const reloaded = createApp(storageSync);
  run(reloaded, `render();tick();settle(S().draft);save();`);
  assert.equal(dialog(reloaded).open, false, 'refresh/reopen does not auto-open finish confirmation');

  // Sync backfill of an all-done draft (without prompt flag) does not trigger.
  run(reloaded, `
    let sp=normalizeSpace(S(),false);
    sp.draft=structuredClone(S().draft);
    delete sp.draft.allDonePrompted;
    applyRealSpaceSafely(sp,new Date().toISOString(),11,{});
  `);
  const synced = json(reloaded, `(()=>({open:$('#dlg').open,hasDraft:!!S().draft,allDone:allFormalSetsDone(S().draft),flag:S().draft.allDonePrompted||false}))()`);
  assert.equal(synced.hasDraft, true);
  assert.equal(synced.allDone, true);
  assert.equal(synced.open, false, 'sync backfill must not trigger finish confirmation');
  assert.equal(synced.flag, false);

  // Merge keeps the one-shot marker from either side for the same draft.
  const mergedFlag = json(reloaded, `(()=>{
    let d=structuredClone(S().draft);d.allDonePrompted=true;
    let remote=structuredClone(S().draft);delete remote.allDonePrompted;
    let out=mergeDraftState(remote,d,true);
    return !!(out&&out.allDonePrompted);
  })()`);
  assert.equal(mergedFlag, true);
});

test('离线连续确认路径只保存一次且后续合并补传保留唯一会话', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  setPlan(app, [1, 1]);
  run(app, `navigator.onLine=false;`);
  startDraft(app);
  logCurrent(app, { w: 40 });
  skipRest(app);
  logCurrent(app, { w: 30 });
  assert.equal(dialog(app).open, true);
  const draftStarted = json(app, `S().draft.startedAt`);
  const todayStr = json(app, `today()`);
  const offlineRaw = json(app, `JSON.parse(localStorage.getItem('training.journal.private-preview'))`);
  assert.equal(offlineRaw.blank.draft.startedAt, draftStarted, 'newly logged final set and draft persist locally offline');
  assert.equal((offlineRaw.blank.days[todayStr]?.sessions || []).length, 0);
  run(app, `handle('done');`);
  const offlineSaved = json(app, `(()=>{let raw=JSON.parse(localStorage.getItem('training.journal.private-preview'));return {draft:raw.blank.draft,sessions:raw.blank.days[${JSON.stringify(todayStr)}].sessions.length,sets:raw.blank.days[${JSON.stringify(todayStr)}].sessions[0].sets.length,page}})()`);
  assert.equal(offlineSaved.draft, null);
  assert.equal(offlineSaved.sessions, 1);
  assert.equal(offlineSaved.sets, 2);

  // Reopen offline-completed state: session exists once, no modal and no duplicate on stale done.
  const app2 = createApp(storage);
  run(app2, `handle('done');`);
  const reopened = json(app2, `(()=>{let raw=JSON.parse(localStorage.getItem('training.journal.private-preview'));return {sessions:raw.blank.days[${JSON.stringify(todayStr)}].sessions.length,draft:raw.blank.draft,open:$('#dlg').open}})()`);
  assert.equal(reopened.sessions, 1);
  assert.equal(reopened.draft, null);
  assert.equal(reopened.open, false);

  // Later sync merge with an older remote copy keeps exactly one completed session.
  const merged = json(app2, `(()=>{
    const base=normalizeSpace(null,false);
    const local=normalizeSpace(S(),false);
    const remote=structuredClone(base);
    remote.days[today()]={sessions:[],photos:[]};
    local.days[today()]={sessions:[...local.days[today()].sessions],photos:[]};
    const out=mergeRealSpaces(local,remote,{localTs:2000,remoteTs:1000});
    return {sessions:out.days[today()].sessions.length,sets:out.days[today()].sessions[0]?.sets?.length||0,id:out.days[today()].sessions[0]?.id||''};
  })()`);
  assert.equal(merged.sessions, 1);
  assert.equal(merged.sets, 2);
  assert.ok(merged.id);
});

let passed = 0;
for (const [name, fn] of tests) {
  try {
    fn();
    passed++;
    console.log('PASS', name);
  } catch (err) {
    console.error('FAIL', name);
    console.error(err && err.stack || err);
    process.exitCode = 1;
  }
}
console.log(`\n${passed}/${tests.length} all-sets finish confirmation tests passed`);

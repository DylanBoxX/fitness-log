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
  constructor(initial = {}) {
    this.map = new Map(Object.entries(initial));
  }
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
  const getElement = (selector) => {
    if (!elements.has(selector)) elements.set(selector, makeElement(selector));
    return elements.get(selector);
  };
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
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener() {},
    execCommand() { return true; }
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
  const contextObject = {
    console, document, window, location, localStorage: storage,
    navigator: { onLine: true, userAgent: 'node-test' },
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

function run(app, code) {
  return vm.runInContext('{' + code + '\n}', app.ctx);
}

function json(app, expr) {
  return JSON.parse(JSON.stringify(vm.runInContext(expr, app.ctx)));
}

function planThree(app, counts = [2, 3, 2]) {
  run(app, `
    let rows=planRows().slice(0,3).map(r=>r.slice());
    ${counts.map((n, i) => `rows[${i}][2]=${n};`).join('')}
    S().plans[0]=rows;
    saveLocalOnly();
  `);
  return json(app, `planRows().slice(0,3).map(r=>r.slice())`);
}

function configureRest(app, rows, formal, warmup) {
  run(app, `
    let rows=${JSON.stringify(rows)};
    rows.forEach((row,idx)=>{
      let p=preferences(row[4]);
      p.seconds=${JSON.stringify(formal)}[idx];
      p.warmupSeconds=${JSON.stringify(warmup)}[idx];
    });
    saveLocalOnly();
  `);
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

function logMany(app, count, opts = {}) {
  for (let i = 0; i < count; i++) logCurrent(app, opts);
}

function clearActiveRest(app) {
  if (json(app, `!!S().draft.deadline`)) run(app, `handle('skip');`);
}

function completeCurrentExercise(app, count, opts = {}) {
  logCurrent(app, opts);
  for (let i = 1; i < count; i++) {
    clearActiveRest(app);
    logCurrent(app, opts);
  }
}

function tickToExpiry(app) {
  run(app, `S().draft.deadline=Date.now()-1;save();page='train';tick();`);
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('完成动作最后一组触发动作间休息，沿用该动作正式休息并只保留一个倒计时，跳过进入下个动作', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = planThree(app, [2, 2, 2]);
  configureRest(app, rows, [60, 120, 180], [30, 45, 90]);
  startDraft(app);

  logCurrent(app, { w: 45 });
  let first = json(app, `(()=>{let d=S().draft;return {kind:d.restKind||null,planned:activeRest(d).rest.plannedSeconds,html:train()}})()`);
  assert.equal(first.kind, null, 'first of several sets stays normal group rest');
  assert.equal(first.planned, 60);
  assert.ok(first.html.includes('组间休息'));
  assert.ok(!first.html.includes('动作间休息'));

  clearActiveRest(app);
  const [slotA, slotB] = rows.map(r => r[5]);
  logCurrent(app, { w: 45 });
  const between = json(app, `(()=>{
    let d=S().draft,set=activeRest(d),html=train();
    return {kind:d.restKind,current:d.currentSlot,slotA:${JSON.stringify(slotA)},slotB:${JSON.stringify(slotB)},
      activeSet:d.activeSet,setId:set.id,planned:set.rest.plannedSeconds,delta:d.deadline-set.rest.startedAt,
      html,entriesA:d.entries[${JSON.stringify(slotA)}].length,entriesB:d.entries[${JSON.stringify(slotB)}].length,
      doneA:ensureSetRows(d,d.ex[0]).every(x=>x.warmup||x.done)};
  })()`);
  assert.equal(between.kind, 'exercise');
  assert.equal(between.current, between.slotA, 'stay on completed exercise during between-exercise rest');
  assert.equal(between.setId, between.activeSet, 'reuse the same set rest deadline and activeSet');
  assert.equal(between.planned, 60, 'use formal rest of completed exercise, not warmup rest');
  assert.equal(between.delta, 60000);
  assert.equal(between.entriesA, 2);
  assert.equal(between.entriesB, 0);
  assert.ok(between.html.includes('动作间休息'));
  assert.ok(between.html.includes('卧推 · 杠铃 已完成'));
  assert.ok(between.html.includes('接下来'));
  assert.ok(between.html.includes('上斜卧推'));
  assert.ok(between.html.includes('下一动作'));
  assert.ok(!between.html.includes('组间休息 ·'), 'no duplicate group-rest hero');

  run(app, `handle('skip');`);
  const skipped = json(app, `(()=>{
    let d=S().draft,set=d.entries[${JSON.stringify(slotA)}].at(-1),html=train();
    return {kind:d.restKind||null,deadline:d.deadline,active:d.activeSet,current:d.currentSlot,
      reason:set.rest.reason,skipped:set.rest.skipped,html,
      targetRows:ensureSetRows(d,d.ex[1]).map(x=>({done:x.done,skipped:!!x.skipped})),
      activeIdx:d.activeRowIdx[${JSON.stringify(slotB)}]};
  })()`);
  assert.equal(skipped.kind, null);
  assert.equal(skipped.deadline, 0);
  assert.equal(skipped.active, null);
  assert.equal(skipped.current, between.slotB, 'skip continues to next exercise');
  assert.equal(skipped.reason, 'skip');
  assert.equal(skipped.skipped, true);
  assert.ok(skipped.html.includes('上斜卧推'));
  assert.ok(!skipped.html.includes('restHero'));
  assert.ok(skipped.targetRows.every(x => !x.done), 'next exercise pending sets untouched');
  assert.equal(skipped.activeIdx, 0, 'next exercise active row points at first pending set');
});

test('不同动作分别沿用各自正式休息，自然到点自动进入下个动作，最后动作不触发动作间休息也不挡结束', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = planThree(app, [2, 2, 2]);
  configureRest(app, rows, [25, 75, 140], [10, 25, 40]);
  startDraft(app);
  const [slotA, slotB, slotC] = rows.map(r => r[5]);

  logCurrent(app);
  clearActiveRest(app);
  logCurrent(app);
  let aRest = json(app, `(()=>{let d=S().draft,set=activeRest(d);return {kind:d.restKind,planned:set.rest.plannedSeconds,delta:d.deadline-set.rest.startedAt}})()`);
  assert.equal(aRest.kind, 'exercise');
  assert.equal(aRest.planned, 25);
  assert.equal(aRest.delta, 25000);
  tickToExpiry(app);
  let afterA = json(app, `(()=>{let d=S().draft,set=d.entries[${JSON.stringify(slotA)}].at(-1);return {current:d.currentSlot,kind:d.restKind||null,deadline:d.deadline,reason:set.rest.reason,actual:set.rest.actualSeconds}})()`);
  assert.equal(afterA.current, slotB, 'natural expiry auto-continues to next exercise');
  assert.equal(afterA.kind, null);
  assert.equal(afterA.deadline, 0);
  assert.equal(afterA.reason, 'natural');
  assert.ok(afterA.actual >= 0);

  logCurrent(app);
  clearActiveRest(app);
  logCurrent(app);
  let bRest = json(app, `(()=>{let d=S().draft,set=activeRest(d);return {kind:d.restKind,planned:set.rest.plannedSeconds,delta:d.deadline-set.rest.startedAt}})()`);
  assert.equal(bRest.kind, 'exercise');
  assert.equal(bRest.planned, 75, 'second exercise uses its own formal rest');
  assert.equal(bRest.delta, 75000);
  run(app, `handle('skip');`);
  assert.equal(json(app, `S().draft.currentSlot`), slotC);

  logCurrent(app);
  clearActiveRest(app);
  logCurrent(app);
  const last = json(app, `(()=>{
    let d=S().draft,set=activeRest(d),html=train();
    return {kind:d.restKind||null,planned:set.rest.plannedSeconds,current:d.currentSlot,html,deadline:d.deadline};
  })()`);
  assert.equal(last.current, slotC);
  assert.equal(last.kind, null, 'last exercise never starts between-exercise rest');
  assert.equal(last.planned, 140);
  assert.ok(last.deadline > Date.now());
  assert.ok(last.html.includes('组间休息 · 第 2 组已完成') || last.html.includes('组间休息 ·'));
  assert.ok(!last.html.includes('动作间休息'));
  assert.ok(!last.html.includes('下一动作'));

  run(app, `handle('finish');`);
  assert.equal(json(app, `$('#dlg').open`), true, 'finish dialog still opens while last-set rest runs');
  run(app, `handle('done');`);
  const finished = json(app, `(()=>{
    let sess=S().days[today()].sessions.at(-1);
    return {draft:S().draft,page,lastReason:sess.sets.at(-1).rest.reason,lastPlanned:sess.sets.at(-1).rest.plannedSeconds};
  })()`);
  assert.equal(finished.draft, null);
  assert.equal(finished.page, 'summary');
  assert.equal(finished.lastReason, 'finish');
  assert.equal(finished.lastPlanned, 140);
});

test('返回首页续练与离线重开复用同一绝对截止和持久化状态', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = planThree(app, [2, 2, 2]);
  configureRest(app, rows, [80, 90, 100], [20, 25, 30]);
  startDraft(app);
  const [slotA, slotB] = rows.map(r => r[5]);
  logCurrent(app);
  clearActiveRest(app);
  logCurrent(app);
  const timing = json(app, `(()=>{let d=S().draft,set=activeRest(d);return {deadline:d.deadline,setId:set.id,planned:set.rest.plannedSeconds,k:set.rest.reason}})()`);
  assert.equal(timing.planned, 80);
  assert.equal(timing.k, null);

  run(app, `handle('trainHome');`);
  const home = json(app, `(()=>{let d=S().draft,h=home();return {page,deadline:d.deadline,kind:d.restKind,current:d.currentSlot,setId:d.activeSet,hasResume:h.includes('isResume')&&h.includes('继续')}})()`);
  assert.equal(home.page, 'home');
  assert.equal(home.deadline, timing.deadline);
  assert.equal(home.kind, 'exercise');
  assert.equal(home.current, slotA);
  assert.equal(home.setId, timing.setId);
  assert.equal(home.hasResume, true);

  // Reopen while rest is still running (offline storage only).
  const app2 = createApp(storage);
  const reopened = json(app2, `(()=>{let d=S().draft,html=train();return {page,deadline:d.deadline,kind:d.restKind,current:d.currentSlot,setId:d.activeSet,html}})()`);
  assert.equal(reopened.page, 'train');
  assert.equal(reopened.deadline, timing.deadline, 'absolute deadline preserved across reopen');
  assert.equal(reopened.kind, 'exercise');
  assert.equal(reopened.current, slotA);
  assert.equal(reopened.setId, timing.setId);
  assert.ok(reopened.html.includes('动作间休息'));

  run(app2, `handle('start');`);
  const resumed = json(app2, `(()=>{let d=S().draft;return {page,deadline:d.deadline,kind:d.restKind,current:d.currentSlot}})()`);
  assert.equal(resumed.page, 'train');
  assert.equal(resumed.deadline, timing.deadline);
  assert.equal(resumed.kind, 'exercise');
  assert.equal(resumed.current, slotA);

  // Expire while on home, then reopen: next exercise is ready without another rest.
  run(app2, `handle('trainHome');S().draft.deadline=Date.now()-1;save();tick();`);
  const afterHomeExpiry = json(app2, `(()=>{let d=S().draft,set=d.entries[${JSON.stringify(slotA)}].at(-1);return {page,current:d.currentSlot,kind:d.restKind||null,deadline:d.deadline,reason:set.rest.reason}})()`);
  assert.equal(afterHomeExpiry.page, 'home');
  assert.equal(afterHomeExpiry.current, slotB);
  assert.equal(afterHomeExpiry.kind, null);
  assert.equal(afterHomeExpiry.deadline, 0);
  assert.equal(afterHomeExpiry.reason, 'natural');
  const app3 = createApp(storage);
  const reopenedAfterExpiry = json(app3, `(()=>{let d=S().draft,set=d.entries[${JSON.stringify(slotA)}].at(-1);return {page,current:d.currentSlot,kind:d.restKind||null,deadline:d.deadline,reason:set.rest.reason,active:d.activeSet,html:train()}})()`);
  assert.equal(reopenedAfterExpiry.page, 'train');
  assert.equal(reopenedAfterExpiry.current, slotB);
  assert.equal(reopenedAfterExpiry.kind, null);
  assert.equal(reopenedAfterExpiry.deadline, 0);
  assert.equal(reopenedAfterExpiry.reason, 'natural');
  assert.equal(reopenedAfterExpiry.active, null);
  assert.ok(reopenedAfterExpiry.html.includes('上斜卧推'));
  assert.ok(!reopenedAfterExpiry.html.includes('动作间休息'));
});

test('手动切换不被抢回，编辑旧组不重复触发或覆盖计时，跳过仍进入下个动作', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = planThree(app, [2, 3, 2]);
  configureRest(app, rows, [60, 90, 120], [20, 30, 40]);
  startDraft(app);
  const [slotA, slotB, slotC] = rows.map(r => r[5]);

  logCurrent(app, { w: 50, r: 8 });
  clearActiveRest(app);
  logCurrent(app, { w: 50, r: 8 });
  const between = json(app, `(()=>{let d=S().draft;return {deadline:d.deadline,setId:d.activeSet}})()`);
  assert.equal(json(app, `S().draft.restKind`), 'exercise');

  run(app, `handle('jump',${JSON.stringify(slotC)});`);
  const jumped = json(app, `(()=>{let d=S().draft,html=train();return {current:d.currentSlot,deadline:d.deadline,setId:d.activeSet,kind:d.restKind,html}})()`);
  assert.equal(jumped.current, slotC);
  assert.equal(jumped.deadline, between.deadline, 'manual switch keeps the same absolute deadline');
  assert.equal(jumped.setId, between.setId);
  assert.equal(jumped.kind, 'exercise');
  assert.ok(jumped.html.includes('floatRestBar'));
  assert.ok(jumped.html.includes('动作间休息'));
  run(app, `handle('skip');`);
  const jumpedSkip = json(app, `(()=>{let d=S().draft;return {current:d.currentSlot,deadline:d.deadline,kind:d.restKind||null}})()`);
  assert.equal(jumpedSkip.current, slotC, 'skip after manual switch does not yank back to auto path');
  assert.equal(jumpedSkip.deadline, 0);
  assert.equal(jumpedSkip.kind, null);

  // Manual next to B then natural expiry: B is already current, do not jump further to C.
  run(app, `S().draft=null;saveLocalOnly();`);
  startDraft(app);
  logCurrent(app);
  clearActiveRest(app);
  logCurrent(app);
  assert.equal(json(app, `S().draft.restKind`), 'exercise');
  run(app, `handle('next');`);
  assert.equal(json(app, `S().draft.currentSlot`), slotB);
  tickToExpiry(app);
  const manualNextExpiry = json(app, `(()=>{let d=S().draft;return {current:d.currentSlot,kind:d.restKind||null,deadline:d.deadline}})()`);
  assert.equal(manualNextExpiry.current, slotB, 'expiry after manual switch stays where user went');
  assert.equal(manualNextExpiry.kind, null);
  assert.equal(manualNextExpiry.deadline, 0);

  // Editing an already logged old set keeps the between-exercise timer and does not start another one.
  run(app, `S().draft=null;saveLocalOnly();`);
  startDraft(app);
  logCurrent(app, { w: 40, r: 8 });
  clearActiveRest(app);
  logCurrent(app, { w: 40, r: 8 });
  const oldTiming = json(app, `(()=>{
    let d=S().draft,entries=d.entries[${JSON.stringify(slotA)}],first=entries[0],last=entries[1];
    return {deadline:d.deadline,setId:d.activeSet,firstId:first.id,lastId:last.id,firstReason:first.rest.reason,firstStarted:first.rest.startedAt,lastStarted:last.rest.startedAt,lastReason:last.rest.reason,entries:entries.length};
  })()`);
  run(app, `handle('selectRow','1');`);
  assert.equal(json(app, `S().draft.restCollapsed`), true);
  run(app, `handle('adjust','w+');lock=0;handle('log');`);
  const edited = json(app, `(()=>{
    let d=S().draft,entries=d.entries[${JSON.stringify(slotA)}],first=entries[0],last=entries[1],html=train();
    return {current:d.currentSlot,deadline:d.deadline,setId:d.activeSet,kind:d.restKind,entries:entries.length,
      firstW:first.w,firstReason:first.rest.reason,firstStarted:first.rest.startedAt,
      lastStarted:last.rest.startedAt,lastReason:last.rest.reason,lastPlanned:last.rest.plannedSeconds,
      html,hasFloat:html.includes('floatRestBar')};
  })()`);
  assert.equal(edited.current, slotA);
  assert.equal(edited.deadline, oldTiming.deadline, 'editing old set keeps deadline');
  assert.equal(edited.setId, oldTiming.setId, 'editing old set keeps activeSet');
  assert.equal(edited.kind, 'exercise');
  assert.equal(edited.entries, oldTiming.entries, 'editing old set does not append a set');
  assert.equal(edited.firstW, 42.5);
  assert.equal(edited.firstReason, oldTiming.firstReason);
  assert.equal(edited.firstStarted, oldTiming.firstStarted);
  assert.equal(edited.lastStarted, oldTiming.lastStarted);
  assert.equal(edited.lastReason, null);
  assert.equal(edited.lastPlanned, 60);
  assert.ok(edited.html.includes('动作间休息'));
  assert.equal(edited.hasFloat, true);

  run(app, `handle('skip');`);
  const editedSkip = json(app, `(()=>{let d=S().draft;return {current:d.currentSlot,kind:d.restKind||null,deadline:d.deadline,lastId:d.entries[${JSON.stringify(slotA)}][1].id}})()`);
  assert.equal(editedSkip.current, slotB);
  assert.equal(editedSkip.kind, null);
  assert.equal(editedSkip.deadline, 0);
  assert.equal(editedSkip.lastId, oldTiming.lastId);
});

test('取消旧组或清空进度不会误跳转，后续动作已完成时最后待完成动作不启动动作间休息并可结束', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = planThree(app, [2, 2, 2]);
  configureRest(app, rows, [60, 90, 100], [20, 30, 40]);
  startDraft(app);
  const [slotA, slotB, slotC] = rows.map(r => r[5]);

  // Uncheck the active last set during between-exercise rest: cancel rest, stay on A.
  logCurrent(app);
  clearActiveRest(app);
  logCurrent(app);
  assert.equal(json(app, `S().draft.restKind`), 'exercise');
  run(app, `handle('uncheckCurrentSet');`);
  const unchecked = json(app, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {current:d.currentSlot,kind:d.restKind||null,deadline:d.deadline,active:d.activeSet,entries:d.entries[${JSON.stringify(slotA)}].length,doneCount:rows.filter(x=>!x.warmup&&x.done).length}})()`);
  assert.equal(unchecked.current, slotA);
  assert.equal(unchecked.kind, null);
  assert.equal(unchecked.deadline, 0);
  assert.equal(unchecked.active, null);
  assert.equal(unchecked.entries, 1);
  assert.equal(unchecked.doneCount, 1);

  // Re-log last set, then uncheck an earlier set; expiry must not auto-jump while A is incomplete.
  logCurrent(app);
  assert.equal(json(app, `S().draft.restKind`), 'exercise');
  run(app, `handle('selectRow','1');handle('uncheckCurrentSet');`);
  assert.equal(json(app, `S().draft.restKind`), 'exercise', 'unchecking an older set keeps current timer');
  tickToExpiry(app);
  const incompleteExpiry = json(app, `(()=>{let d=S().draft;return {current:d.currentSlot,kind:d.restKind||null,deadline:d.deadline}})()`);
  assert.equal(incompleteExpiry.current, slotA);
  assert.equal(incompleteExpiry.kind, null);
  assert.equal(incompleteExpiry.deadline, 0);

  // Finish B first, then finish A (the last unfinished action): no between rest blocks ending.
  run(app, `S().draft=null;S().plans[0]=S().plans[0].slice(0,2);saveLocalOnly();`);
  startDraft(app);
  run(app, `handle('jump',${JSON.stringify(slotB)});`);
  completeCurrentExercise(app, 2, { w: 30 });
  assert.equal(json(app, `S().draft.restKind||null`), null, 'last action B does not start between rest');
  clearActiveRest(app);
  run(app, `handle('jump',${JSON.stringify(slotA)});`);
  logCurrent(app);
  clearActiveRest(app);
  logCurrent(app);
  const lastPending = json(app, `(()=>{let d=S().draft,html=train();return {current:d.currentSlot,kind:d.restKind||null,html}})()`);
  assert.equal(lastPending.current, slotA);
  assert.equal(lastPending.kind, null, 'no pending subsequent action means no between-exercise rest');
  assert.ok(!lastPending.html.includes('动作间休息'));
  run(app, `handle('finish');`);
  assert.equal(json(app, `$('#dlg').open`), true, 'finish still available after last unfinished exercise');
  run(app, `handle('done');`);
  assert.equal(json(app, `S().draft`), null);
  assert.equal(json(app, `page`), 'summary');
  assert.equal(json(app, `S().days[today()].sessions.at(-1).sets.length`), 4);
});

test('动作间休息自动续练保留后续动作已有进度与待练组状态', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = planThree(app, [2, 3, 2]);
  configureRest(app, rows, [60, 90, 100], [20, 30, 40]);
  startDraft(app);
  const [slotA, slotB, slotC] = rows.map(r => r[5]);

  // Partially train B (1 of 3 sets), then select that done row so activeRowIdx is stale before leaving.
  run(app, `handle('jump',${JSON.stringify(slotB)});`);
  logCurrent(app, { w: 35, r: 10 });
  clearActiveRest(app);
  run(app, `handle('selectRow','0');`);
  assert.equal(json(app, `S().draft.activeRowIdx[${JSON.stringify(slotB)}]`), 0);
  run(app, `handle('jump',${JSON.stringify(slotA)});`);

  completeCurrentExercise(app, 2, { w: 45 });
  assert.equal(json(app, `S().draft.restKind`), 'exercise');
  tickToExpiry(app);
  const next = json(app, `(()=>{
    let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),idx=activeRowIndex(d,row),act=activeRest(d),html=train();
    return {current:d.currentSlot,slotB:${JSON.stringify(slotB)},entriesB:d.entries[${JSON.stringify(slotB)}].length,
      doneB:rows.map(x=>x.done),activeIdx:idx,activeRow:rows[idx],rest:d.deadline,kind:d.restKind||null,
      activeRest:!!act,html};
  })()`);
  assert.equal(next.current, next.slotB);
  assert.equal(next.entriesB, 1, 'B prior logged set preserved');
  assert.deepEqual(next.doneB, [true, false, false]);
  assert.equal(next.activeIdx, 1, 'stale done active row normalized to first pending set');
  assert.equal(next.activeRow.done, false);
  assert.equal(next.rest, 0);
  assert.equal(next.kind, null);
  assert.equal(next.activeRest, false);
  assert.ok(next.html.includes('上斜卧推'));
  assert.ok(next.html.includes('1/3 组'));

  logCurrent(app, { w: 35, r: 10 });
  const afterSecondB = json(app, `(()=>{
    let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),set=activeRest(d),html=train();
    return {entriesB:d.entries[${JSON.stringify(slotB)}].length,doneB:rows.map(x=>x.done),kind:d.restKind||null,
      planned:set.rest.plannedSeconds,current:d.currentSlot,html};
  })()`);
  assert.equal(afterSecondB.entriesB, 2);
  assert.deepEqual(afterSecondB.doneB, [true, true, false]);
  assert.equal(afterSecondB.current, slotB);
  assert.equal(afterSecondB.kind, null, 'B still has pending sets, so this is ordinary group rest');
  assert.equal(afterSecondB.planned, 90);
  assert.ok(afterSecondB.html.includes('组间休息'));
  assert.ok(!afterSecondB.html.includes('动作间休息'));
  assert.equal(json(app, `ensureSetRows(S().draft,S().draft.ex[2]).every(x=>!x.done)`), true);
});

test('旧草稿无动作间字段时仍按组间休息处理，不自动切换动作', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = planThree(app, [2, 2, 2]);
  configureRest(app, rows, [60, 90, 100], [20, 30, 40]);
  startDraft(app);
  const [slotA, slotB] = rows.map(r => r[5]);
  logCurrent(app);
  clearActiveRest(app);
  logCurrent(app);
  run(app, `delete S().draft.restKind;save();`);
  const legacy = json(app, `(()=>{let d=S().draft,html=train();return {kind:d.restKind||null,html,current:d.currentSlot}})()`);
  assert.equal(legacy.kind, null);
  assert.ok(legacy.html.includes('组间休息 ·'));
  assert.ok(!legacy.html.includes('动作间休息'));
  run(app, `handle('skip');`);
  const after = json(app, `(()=>{let d=S().draft;return {current:d.currentSlot,deadline:d.deadline,kind:d.restKind||null}})()`);
  assert.equal(after.current, slotA, 'legacy rest skip stays on same exercise');
  assert.equal(after.deadline, 0);
  assert.equal(after.kind, null);
  assert.notEqual(slotA, slotB);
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
console.log(`\n${passed}/${tests.length} between-exercise rest tests passed`);

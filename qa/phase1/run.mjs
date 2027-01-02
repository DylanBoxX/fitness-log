import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const isBaseline = process.argv.includes('--baseline');
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const htmlPath = path.join(repoRoot, 'preview', 'index.html');
const swPath = path.join(repoRoot, 'preview', 'sw.js');
const evidenceDir = path.join(repoRoot, 'qa', 'phase1', 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

const html = fs.readFileSync(htmlPath, 'utf8');
const swSource = fs.readFileSync(swPath, 'utf8');
const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
assert.ok(scriptMatch, 'preview/index.html should contain inline script');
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
      return responseLike({ ok: true, exists: true, updatedAt: record.updatedAt, revision: record.revision, mutationId: record.mutationId });
    }
    throw new Error(`Unexpected fake API request: ${method} ${target}`);
  };
  return {
    record, calls, fetchImpl,
    reset() {
      record.exists = false; record.state = null; record.updatedAt = null;
      record.revision = 0; record.mutationId = null; calls.length = 0;
    }
  };
}

function createApp(storage = new MemoryStorage(), opts = {}) {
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
  const search = opts.search ?? (opts.isolated === false ? '' : '?preview=private');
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

const sleep = ms => new Promise(r => setTimeout(r, ms));
function run(app, code) { return vm.runInContext('{' + code + '\n}', app.ctx); }
function json(app, expr) { return JSON.parse(JSON.stringify(vm.runInContext(expr, app.ctx))); }
async function waitFor(fn, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

function extractFunctionBody(src, fnName) {
  const idx = src.indexOf(`function ${fnName}(`);
  if (idx < 0) return '';
  let depth = 0, started = false, start = idx;
  for (let i = idx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') { depth--; if (started && depth === 0) return src.slice(start, i + 1); }
  }
  return '';
}

const metrics = {
  mode: isBaseline ? 'v22-baseline' : 'phase1-final',
  recordedAt: new Date().toISOString(),
  node: {}
};
const checks = [];
function check(id, label, fn) { checks.push({ id, label, fn }); }

// =========================================================================
// AC1.1: No #draftPlanNotice, [data-a=restoreCommonPlanActions], [data-a=promptTemplate]
// =========================================================================
check('AC1.1', 'DOM & source absence of draftPlanNotice / restoreCommonPlanActions / promptTemplate', () => {
  const srcDraftNotice = (html.match(/draftPlanNotice/g) || []).length;
  const srcRestoreCommon = (html.match(/restoreCommonPlanActions/g) || []).length;
  const srcPromptTemplate = (html.match(/promptTemplate/g) || []).length;

  const app = createApp();
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    let b=db.blank;
    b.plans[0]=[
      ['绳索飞鸟','胸',3,12,'cable_chest_fly','slot-fly'],
      ['杠铃卧推','胸',4,8,'barbell_bench_press','slot-bench']
    ];
    const y=day(-2),t=dateObj(y).getTime()+6*3600000;
    b.days[y]={sessions:[{id:'prev-partial',kind:0,startedAt:t-1800000,completedAt:t,durationSeconds:1800,sets:[
      {id:'s1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t-1500000}
    ],notes:{},samplePhotoId:''}],photos:[]};
    db.blank=normalizeSpace(b,false);saveLocalOnly();
  `);
  const homeNoDraftHtml = json(app, `page='home';home()`);
  run(app, `newDraft(0,today(),false);`);
  const homeWithDraftHtml = json(app, `page='home';home()`);
  const trainHtml = json(app, `page='train';train()`);
  run(app, `page='train';openTrainChecklist();`);
  const checklistHtml = app.element('#dlg').innerHTML;
  const planEditorHtml = json(app, `page='planEditor';planEditorKind=0;planEditor()`);

  const allDom = [homeNoDraftHtml, homeWithDraftHtml, trainHtml, checklistHtml, planEditorHtml].join('\n');
  const domDraftNotice = (allDom.match(/id="draftPlanNotice"/g) || []).length;
  const domRestoreCommon = (allDom.match(/data-a="restoreCommonPlanActions"/g) || []).length;
  const domPromptTemplate = (allDom.match(/data-a="promptTemplate"/g) || []).length;

  metrics.node.ac1_1 = {
    srcDraftNotice, srcRestoreCommon, srcPromptTemplate,
    domDraftNotice, domRestoreCommon, domPromptTemplate,
    pass: srcDraftNotice === 0 && srcRestoreCommon === 0 && srcPromptTemplate === 0 &&
          domDraftNotice === 0 && domRestoreCommon === 0 && domPromptTemplate === 0
  };
  assert.equal(domDraftNotice, 0, 'DOM must not contain #draftPlanNotice');
  assert.equal(domRestoreCommon, 0, 'DOM must not contain [data-a="restoreCommonPlanActions"]');
  assert.equal(domPromptTemplate, 0, 'DOM must not contain [data-a="promptTemplate"]');
  assert.equal(srcDraftNotice, 0, 'Source must not contain dead draftPlanNotice');
  assert.equal(srcRestoreCommon, 0, 'Source must not contain dead restoreCommonPlanActions');
  assert.equal(srcPromptTemplate, 0, 'Source must not contain dead promptTemplate');
});

// =========================================================================
// AC1.4: Single unified main workout move list renderer across home/train/planEditor
// =========================================================================
check('AC1.4', 'home/train/planEditor share 1 workout list renderer with 1 renderSwipeRow call site', () => {
  const sharedBody = extractFunctionBody(coreScript, 'sharedList');
  const checklistBody = extractFunctionBody(coreScript, 'openTrainChecklist');
  const planEditorBody = extractFunctionBody(coreScript, 'planEditor');
  const unifiedBody = extractFunctionBody(coreScript, 'renderWorkoutMoveList');

  const countSwipe = s => (s.match(/renderSwipeRow\s*\(/g) || []).length;
  const swipeCallsInListRenderers = {
    sharedList: countSwipe(sharedBody),
    openTrainChecklist: countSwipe(checklistBody),
    planEditor: countSwipe(planEditorBody),
    renderWorkoutMoveList: countSwipe(unifiedBody)
  };
  const totalMoveListSwipeCalls = Object.values(swipeCallsInListRenderers).reduce((a, b) => a + b, 0);
  const allThreeCallUnified = !!unifiedBody &&
    sharedBody.includes('renderWorkoutMoveList(') &&
    checklistBody.includes('renderWorkoutMoveList(') &&
    planEditorBody.includes('renderWorkoutMoveList(');

  metrics.node.ac1_4 = {
    hasUnifiedRenderer: !!unifiedBody,
    allThreeCallUnified,
    swipeCallsInListRenderers,
    totalMoveListSwipeCalls,
    pass: allThreeCallUnified && totalMoveListSwipeCalls === 1 && swipeCallsInListRenderers.renderWorkoutMoveList === 1
  };
  assert.ok(unifiedBody, 'renderWorkoutMoveList unified renderer must exist');
  assert.ok(allThreeCallUnified, 'home (sharedList), train (openTrainChecklist), and planEditor must all call renderWorkoutMoveList');
  assert.equal(totalMoveListSwipeCalls, 1, 'workout exercise lists must have exactly 1 renderSwipeRow call site');
});

// =========================================================================
// AC1.3 & Prefill Semantics: Default write-back + Toast undo to today-only + Plan structure preserved
// =========================================================================
check('AC1.3', 'Default plan write-back, toast undo to today-only, and prefill weights/reps only', () => {
  const app = createApp();
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    let b=db.blank;
    b.plans[0]=[
      ['绳索飞鸟','胸',3,12,'cable_chest_fly','plan-fly'],
      ['杠铃卧推','胸',3,8,'barbell_bench_press','plan-bench'],
      ['哑铃侧平举','肩',3,15,'dumbbell_lateral_raise','plan-lat']
    ];
    const y=day(-2),t=dateObj(y).getTime()+6*3600000;
    // Previous push session ONLY trained bench press (2 sets of 60kg x 9), skipped fly and lateral raise
    b.days[y]={sessions:[{id:'prev-bench-partial',kind:0,startedAt:t-1800000,completedAt:t,durationSeconds:1800,sets:[
      {id:'s1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:9,loggedAt:t-1700000},
      {id:'s2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:62.5,r:8,loggedAt:t-1600000}
    ],notes:{},samplePhotoId:''}],photos:[]};
    db.blank=normalizeSpace(b,false);saveLocalOnly();
    newDraft(0,today(),false);
  `);

  // Check 1: "沿用上次" keeps ALL 3 exercises in plan order & plan target groups, prefilling weight & reps for matching bench
  const prefillCheck = json(app, `(()=>{
    let d=S().draft;
    let bench=d.ex.find(r=>r[4]==='barbell_bench_press');
    let benchRows=(d.setRows?.[bench?.[5]]||[]).filter(x=>!x.warmup);
    return {
      exIds: d.ex.map(r=>r[4]),
      exGroups: d.ex.map(r=>r[2]),
      benchFormalCount: benchRows.length,
      benchWeights: benchRows.map(x=>x.w),
      benchReps: benchRows.map(x=>x.r)
    };
  })()`);

  const prefillStructureFromPlan =
    JSON.stringify(prefillCheck.exIds) === JSON.stringify(['cable_chest_fly', 'barbell_bench_press', 'dumbbell_lateral_raise']) &&
    JSON.stringify(prefillCheck.exGroups) === JSON.stringify([3, 3, 3]) &&
    prefillCheck.benchFormalCount === 3 &&
    prefillCheck.benchWeights[0] === 60 && prefillCheck.benchReps[0] === 9 &&
    prefillCheck.benchWeights[1] === 62.5 && prefillCheck.benchReps[1] === 8;

  // Check 2: In-train checklist inline target adjustment writes back to S().plans[0] and shows undo toast
  let hasInlineAdjust = json(app, `typeof handle==='function' && typeof adjustMoveTargetInline==='function'`);
  let syncBackPass = false, undoTodayOnlyPass = false, nextSessionAfterSync = null, nextSessionAfterUndo = null;
  let toastTextAfterSync = '';

  if (hasInlineAdjust) {
    run(app, `
      page='train';
      let slot=S().draft.ex[0][5];
      handle('adjustMoveTarget', slot+'|groups|+1');
    `);
    toastTextAfterSync = app.element('#live').innerHTML;
    const afterSync = json(app, `({
      draftGroups: S().draft.ex[0][2],
      planGroups: S().plans[0][0][2],
      hasUndoBtn: $('#live').innerHTML.includes('undoPlanSyncBack')
    })`);
    // Log 1 set and finish workout, then start next Push workout
    run(app, `
      handle('skipWarmup');
      let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),idx=activeRowIndex(d,row),rObj=rows[idx];
      rObj.w=25;rObj.r=12;rObj.touched=true;syncDraftInput(d,row,rObj);lock=0;handle('log');
      handle('done');
      newDraft(0,today(),false);
    `);
    nextSessionAfterSync = json(app, `({ nextDraftGroups: S().draft.ex[0][2], planGroups: S().plans[0][0][2] })`);
    syncBackPass = afterSync.draftGroups === 4 && afterSync.planGroups === 4 && afterSync.hasUndoBtn &&
      nextSessionAfterSync.nextDraftGroups === 4 && nextSessionAfterSync.planGroups === 4;

    // Now test Undo -> today only!
    run(app, `
      page='train';
      let slot=S().draft.ex[0][5];
      handle('adjustMoveTarget', slot+'|groups|+1'); // 4 -> 5
      handle('undoPlanSyncBack'); // revert plan to 4, keep draft at 5
    `);
    const afterUndo = json(app, `({
      draftGroups: S().draft.ex[0][2],
      planGroups: S().plans[0][0][2]
    })`);
    run(app, `
      handle('skipWarmup');
      let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),idx=activeRowIndex(d,row),rObj=rows[idx];
      rObj.w=25;rObj.r=12;rObj.touched=true;syncDraftInput(d,row,rObj);lock=0;handle('log');
      handle('done');
      newDraft(0,today(),false);
    `);
    nextSessionAfterUndo = json(app, `({ nextDraftGroups: S().draft.ex[0][2], planGroups: S().plans[0][0][2] })`);
    undoTodayOnlyPass = afterUndo.draftGroups === 5 && afterUndo.planGroups === 4 &&
      nextSessionAfterUndo.nextDraftGroups === 4 && nextSessionAfterUndo.planGroups === 4;
  }

  metrics.node.ac1_3 = {
    prefillCheck,
    prefillStructureFromPlan,
    hasInlineAdjust,
    syncBackPass,
    undoTodayOnlyPass,
    toastHasSyncCopy: toastTextAfterSync.includes('已同步到推日计划') && toastTextAfterSync.includes('撤销'),
    nextSessionAfterSync,
    nextSessionAfterUndo,
    pass: prefillStructureFromPlan && syncBackPass && undoTodayOnlyPass
  };
  assert.ok(prefillStructureFromPlan, `Prefill must keep plan structure & prefill matching weights/reps: ${JSON.stringify(prefillCheck)}`);
  assert.ok(hasInlineAdjust, 'adjustMoveTargetInline must exist');
  assert.ok(syncBackPass, `Default sync-back must persist into plan & next session: ${JSON.stringify(nextSessionAfterSync)}`);
  assert.ok(undoTodayOnlyPass, `Undo toast must revert plan while keeping today draft: ${JSON.stringify(nextSessionAfterUndo)}`);
});

// =========================================================================
// R1: Real-time sync consistency + default write-back & undo stay stable after sync
// =========================================================================
check('R1', 'Sync: log set -> refresh -> remote pull consistent; sync-back & undo do not bounce back', async () => {
  const backend = createFakeBackend();
  const storageA = new MemoryStorage({ 'training.selfhost.key.v1': 'qa-phase1-sync-key' });
  const appA = createApp(storageA, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl });
  run(appA, `initSelfHostSync();`);
  await waitFor(() => json(appA, `syncInitialPullDone`), 'appA initial pull');
  run(appA, `
    newDraft(0,today(),false);
    handle('skipWarmup');
    let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),idx=activeRowIndex(d,row),rObj=rows[idx];
    rObj.w=50;rObj.r=10;rObj.touched=true;syncDraftInput(d,row,rObj);lock=0;handle('log');
  `);
  await waitFor(() => backend.record.exists && backend.record.revision >= 1, 'appA logged set synced');

  // Fresh client B pulls from backend
  const storageB = new MemoryStorage({ 'training.selfhost.key.v1': 'qa-phase1-sync-key' });
  const appB = createApp(storageB, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl });
  run(appB, `initSelfHostSync();`);
  await waitFor(() => json(appB, `syncInitialPullDone`), 'appB initial pull');
  const setCountB = json(appB, `recorded(S().draft).length`);

  // Test default plan write-back + undo to today-only surviving sync pull (no bounce-back even when reverting to default plan!)
  let syncUndoStable = false;
  const canInline = json(appA, `typeof adjustMoveTargetInline==='function'`);
  if (canInline) {
    const origGroups = json(appA, `S().plans[0][0][2]`);
    const revBeforeSyncBack = backend.record.revision;
    run(appA, `page='train';handle('adjustMoveTarget', S().draft.ex[0][5]+'|groups|+1');`);
    await waitFor(() => backend.record.revision > revBeforeSyncBack, 'sync-back pushed');
    const remoteGroupsAfterWriteBack = backend.record.state.blank.plans[0][0][2];

    const revBeforeUndo = backend.record.revision;
    run(appA, `handle('undoPlanSyncBack');`);
    await waitFor(() => backend.record.revision > revBeforeUndo, 'undo-to-today pushed');

    // Simulate a merge against the pre-undo remote state (where plan was non-default!)
    const storageC = new MemoryStorage({ 'training.selfhost.key.v1': 'qa-phase1-sync-key' });
    const appC = createApp(storageC, { selfHostOnly: true, isolated: false, fetchImpl: backend.fetchImpl });
    run(appC, `initSelfHostSync();`);
    await waitFor(() => json(appC, `syncInitialPullDone`), 'appC pull after undo');
    const stateC = json(appC, `({ planGroups: S().plans[0][0][2], draftGroups: S().draft.ex[0][2] })`);
    syncUndoStable = remoteGroupsAfterWriteBack === origGroups + 1 &&
      stateC.planGroups === origGroups && stateC.draftGroups === origGroups + 1;
  }

  metrics.node.r1 = { setCountB, syncUndoStable, pass: setCountB === 1 && syncUndoStable };
  assert.equal(setCountB, 1, 'Remote pull must preserve logged set');
  assert.ok(syncUndoStable, 'Default write-back and undo-to-today must remain stable across sync without bounce-back');
});

// =========================================================================
// R2: /desktop sandbox isolation
// =========================================================================
check('R2', 'Desktop sandbox uses isolated storage keys and never touches production keys', () => {
  const storage = new MemoryStorage({
    'training.selfhost.key.v1': 'prod-secret-must-not-be-read',
    'training.selfhost.meta.v1': JSON.stringify({ lastRevision: 99 })
  });
  const app = createApp(storage, { search: '?desktop=1', selfHostOnly: false, isolated: false });
  const deskInfo = json(app, `({
    isDesk: isDesktopSandbox(),
    keyStorage: SYNC_KEY_STORAGE,
    metaStorage: SYNC_META_STORAGE,
    hasProdKeyInToken: desktopSandbox.token === 'prod-secret-must-not-be-read'
  })`);
  metrics.node.r2 = {
    ...deskInfo,
    pass: deskInfo.isDesk && deskInfo.keyStorage.startsWith('training.desktopSandbox.') &&
          deskInfo.metaStorage.startsWith('training.desktopSandbox.') && !deskInfo.hasProdKeyInToken
  };
  assert.equal(deskInfo.isDesk, true);
  assert.ok(deskInfo.keyStorage.startsWith('training.desktopSandbox.'));
  assert.equal(deskInfo.hasProdKeyInToken, false);
});

// =========================================================================
// R5: Legacy data compatibility + JSON export -> migrate -> re-export diff
// =========================================================================
check('R5', 'Legacy draft/plateScope/pin compatibility & JSON export -> upgrade -> re-export consistency', () => {
  const app = createApp();
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;
    const d1=day(-5), t1=dateObj(d1).getTime()+8*3600000;
    const legacySpace={
      version:3,
      plans:[
        [['杠铃卧推','胸',3,8,'barbell-bench','legacy-slot-1'],['左右独立挂片坐姿推肩机','肩',3,10,'iso-shoulder','legacy-slot-2']],
        [['插销高位下拉','背',4,10,'lat-pulldown','legacy-slot-3']],
        [['杠铃深蹲','腿',4,6,'barbell-squat','legacy-slot-4']],
        []
      ],
      order:[0,1,2,3],pos:0,
      custom:[{id:'custom-legacy-1',name:'自建窄距卧推',muscle:'胸',gear:'杠铃',aliases:'窄推',mode:'raw'}],
      displayNames:{barbell_bench_press:'平板杠铃卧推'},
      preferences:{
        plate_iso_shoulder_press:{mode:'plateSide',plateScope:'perSide',plateUnit:'kg',stepKg:2.5},
        selector_lat_pulldown:{mode:'pin',unit:'kg',level:10}
      },
      settings:{defaultWeightUnit:'kg',feiCompanion:true},
      days:{
        [d1]:{
          kg:72.5,cm:80.5,photos:[],
          sessions:[{
            id:'legacy-sess-1',kind:0,startedAt:t1-2400000,completedAt:t1,durationSeconds:2400,
            sets:[
              {id:'ls1',exerciseId:'barbell-bench',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t1-2000000},
              {id:'ls2',exerciseId:'iso-shoulder',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',side:'both',plateScope:'perSide',w:20,r:10,loggedAt:t1-1500000},
              {id:'ls3',exerciseId:'lat-pulldown',name:'插销高位下拉',muscle:'背',mode:'raw',w:65,r:10,pin:{level:10,kg:65,lb:143},loggedAt:t1-1000000}
            ],
            notes:{barbell_bench_press:'稳'}
          }]
        }
      },
      draft:{
        k:0,date:today(),backfill:false,startedAt:Date.now()-600000,
        ex:[['杠铃卧推','胸',3,8,'barbell-bench','legacy-slot-1']],
        archived:[['绳索夹胸','胸',3,12,'cable-fly','legacy-arch-1']],
        removedSlots:['legacy-removed-1'],
        currentSlot:'legacy-slot-1',
        entries:{
          'legacy-slot-1':[{id:'dset-1',exerciseId:'barbell-bench',name:'杠铃卧推',muscle:'胸',mode:'raw',w:62.5,r:8,loggedAt:Date.now()-300000}],
          'legacy-arch-1':[{id:'dset-a1',exerciseId:'cable-fly',name:'绳索夹胸',muscle:'胸',mode:'raw',w:15,r:12,loggedAt:Date.now()-400000}]
        },
        inputs:{'legacy-slot-1':{w:62.5,r:8}},
        seededFrom:{date:d1,id:'legacy-sess-1'}
      }
    };
    db.blank=normalizeSpace(legacySpace,false);
    saveLocalOnly();
  `);

  const draftCheck = json(app, `(()=>{
    let d=S().draft;
    let trainHtml=(page='train',train());
    return {
      canContinue: !!d && d.ex.length===1 && d.ex[0][4]==='barbell_bench_press',
      loggedKept: (d.entries['legacy-slot-1']||[]).length===1,
      archivedKept: (d.archived||[]).length===1 && (d.entries['legacy-arch-1']||[]).length===1,
      tombstoneKept: (d.removedSlots||[]).includes('legacy-removed-1'),
      noPlanDiffNotice: !trainHtml.includes('draftPlanNotice'),
      legacySessionVol: sessionMetrics(S().days[day(-5)].sessions[0]).totalVolume
    };
  })()`);

  // Export JSON -> load into fresh app via import/upgrade -> re-export JSON -> diff
  const export1 = json(app, `buildBackupPayload()`);
  const app2 = createApp();
  run(app2, `
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    openImportPreview(${JSON.stringify(export1)});
    applyPendingImport('overwrite');
  `);
  const export2 = json(app2, `buildBackupPayload()`);
  const stripMeta = p => ({
    plans: p.data.plans,
    order: p.data.order,
    pos: p.data.pos,
    days: p.data.days,
    custom: p.data.custom,
    displayNames: p.data.displayNames,
    preferences: p.data.preferences,
    settings: p.data.settings
  });
  const diffEqual = JSON.stringify(stripMeta(export1)) === JSON.stringify(stripMeta(export2));
  const expectedVol = 60 * 8 + 20 * 10 + 65 * 10; // 480 + 200 + 650 = 1330

  metrics.node.r5 = {
    ...draftCheck,
    expectedVol,
    volExact: draftCheck.legacySessionVol === expectedVol,
    exportRoundTripEqual: diffEqual,
    pass: draftCheck.canContinue && draftCheck.loggedKept && draftCheck.archivedKept &&
          draftCheck.tombstoneKept && draftCheck.noPlanDiffNotice &&
          draftCheck.legacySessionVol === expectedVol && diffEqual
  };
  assert.ok(draftCheck.canContinue, 'Legacy draft must remain resumable');
  assert.ok(draftCheck.loggedKept && draftCheck.archivedKept && draftCheck.tombstoneKept, 'Draft entries, archived & tombstones must survive');
  assert.ok(draftCheck.noPlanDiffNotice, 'Legacy seeded draft must not trigger draftPlanNotice');
  assert.equal(draftCheck.legacySessionVol, expectedVol, 'Legacy plateScope/pin volume must calculate accurately');
  assert.ok(diffEqual, 'Export JSON -> upgrade -> re-export JSON must match cleanly');
});

// =========================================================================
// R6: PWA SW v29 cache & 13 Fei assets (9 studio WebP + 3 action WebP + rest spin GIF/static) & no install skipWaiting
// =========================================================================
check('R6', 'Service Worker cache version is fitness-log-v29 with 13 Fei assets and no install skipWaiting', () => {
  const cacheMatch = swSource.match(/const\s+CACHE_NAME\s*=\s*['"]([^'"]+)['"]/);
  const cacheName = cacheMatch ? cacheMatch[1] : '';
  const feiAssets = (swSource.match(/\.\/assets\/fei\/[^'"]+\.(?:webp|gif)/g) || []);
  const installBlock = (swSource.match(/addEventListener\(\s*['"]install['"][\s\S]*?\}\);/) || [''])[0];
  const hasInstallSkipWaiting = /skipWaiting\s*\(/.test(installBlock);

  metrics.node.r6 = {
    cacheName,
    feiAssetCount: feiAssets.length,
    hasInstallSkipWaiting,
    pass: cacheName === 'fitness-log-v29' && feiAssets.length === 13 && !hasInstallSkipWaiting
  };
  assert.equal(cacheName, 'fitness-log-v29', `SW CACHE_NAME must be fitness-log-v29 (got ${cacheName})`);
  assert.equal(feiAssets.length, 13, 'SW must precache all 13 Fei assets (9 studio WebP + 3 action WebP + rest spin GIF + static WebP)');
  assert.equal(hasInstallSkipWaiting, false, 'SW install must not auto-skipWaiting');
});

// =========================================================================
// R7: Owner baselines (nav, 4-day cycle, default rest backfill, fuzzy search, share C only)
// =========================================================================
check('R7', 'Owner baselines: 2-tab nav, 4-day split, default rest backfill, fuzzy search, share C only', () => {
  const app = createApp();
  const r7 = json(app, `(()=>{
    db.mode='blank';db.blank=normalizeSpace(null,false);
    const pastStatus=calendarStatus(day(-3));
    const fuzzy1=fuzzySearchExercises(builtin,'wt').map(x=>x.item.id);
    const fuzzy2=fuzzySearchExercises(builtin,'练胸').map(x=>x.item.id);
    const navItems=typeof navs==='object'&&navs?Object.values(navs):[];
    return {
      navItems,
      splitCount: splitFull.length,
      splitLabels: splitFull,
      pastDefaultRest: !!pastStatus.defaultRest && pastStatus.state==='rest',
      fuzzyPinyinHits: fuzzy1.length,
      fuzzySynonymHits: fuzzy2.length
    };
  })()`);
  const bottomNavButtons = r7.navItems.length;
  const shareDirOptions = (html.match(/data-a="shareStyle"|data-a="shareDir"/g) || []).length;

  metrics.node.r7 = {
    bottomNavButtons,
    ...r7,
    shareDirOptions,
    pass: bottomNavButtons === 2 && r7.splitCount === 4 && r7.pastDefaultRest &&
          r7.fuzzyPinyinHits > 0 && r7.fuzzySynonymHits > 0 && shareDirOptions === 0
  };
  assert.equal(bottomNavButtons, 2, 'Bottom nav must have only 开练 & 记录');
  assert.equal(r7.splitCount, 4, '4-day split cycle required');
  assert.equal(r7.pastDefaultRest, true, 'Past empty day defaults to rest');
  assert.ok(r7.fuzzyPinyinHits > 0 && r7.fuzzySynonymHits > 0, 'Fuzzy search pinyin & synonym required');
  assert.equal(shareDirOptions, 0, 'Share card must only keep Direction C');
});

let passed = 0;
let failed = 0;
for (const c of checks) {
  try {
    await c.fn();
    passed++;
    console.log(`PASS [${c.id}] ${c.label}`);
  } catch (err) {
    failed++;
    if (isBaseline) {
      console.log(`BASELINE-DIFF [${c.id}] ${c.label}: ${err.message}`);
    } else {
      console.error(`FAIL [${c.id}] ${c.label}: ${err.message}`);
      process.exitCode = 1;
    }
  }
}

const outFile = path.join(evidenceDir, isBaseline ? 'v22-baseline-metrics.json' : 'phase1-final-metrics.json');
let existing = {};
if (fs.existsSync(outFile)) {
  try { existing = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch {}
}
const merged = { ...existing, ...metrics, node: metrics.node };
fs.writeFileSync(outFile, JSON.stringify(merged, null, 2), 'utf8');
console.log(`\nPhase 1 node checks (${metrics.mode}): ${passed}/${checks.length} passed, ${failed} diff/fail -> ${outFile}`);

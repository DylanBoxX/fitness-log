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
const evidenceDir = path.join(repoRoot, 'qa', 'phase2', 'evidence');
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

function createApp(storage = new MemoryStorage(), opts = {}) {
  const elements = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const addListener = (map, type, fn) => { if (!map.has(type)) map.set(type, []); map.get(type).push(fn); };
  const dispatch = (map, event) => { for (const fn of map.get(event.type) || []) fn(event); };
  const getElement = selector => { if (!elements.has(selector)) elements.set(selector, makeElement(selector)); return elements.get(selector); };
  const search = opts.search ?? (opts.isolated === false ? '' : '?preview=private');
  const document = {
    visibilityState: 'visible',
    body: Object.assign(makeElement('body'), {
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }, dataset: {}
    }),
    querySelector: getElement, querySelectorAll: () => [],
    getElementById: id => getElement('#' + id), createElement: tag => makeElement(tag),
    addEventListener(type, fn) { addListener(docListeners, type, fn); }, removeEventListener() {},
    dispatchEvent(event) { dispatch(docListeners, event); return true; }, execCommand() { return true; }
  };
  const location = {
    search, pathname: '/preview/index.html', href: 'http://localhost/preview/index.html' + search,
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
    crypto: crypto.webcrypto || crypto, structuredClone: globalThis.structuredClone,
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
    dispatchEvent(event) { dispatch(docListeners, event); }
  };
}

function run(app, code) { return vm.runInContext('{' + code + '\n}', app.ctx); }
function json(app, expr) { return JSON.parse(JSON.stringify(vm.runInContext(expr, app.ctx))); }

const metrics = {
  mode: isBaseline ? 'phase2-baseline' : 'phase2-final',
  recordedAt: new Date().toISOString(),
  node: {}
};
const checks = [];
function check(id, label, fn) { checks.push({ id, label, fn }); }

// =========================================================================
// AC2.4: renderGlobalSettingsSection has exactly 1 caller; no dataManageBtn in records
// =========================================================================
check('AC2.4', 'renderGlobalSettingsSection has exactly 1 caller and global settings unified', () => {
  const allMatches = coreScript.match(/\brenderGlobalSettingsSection\s*\(/g) || [];
  const defMatches = coreScript.match(/function\s+renderGlobalSettingsSection\s*\(/g) || [];
  const callerCount = allMatches.length - defMatches.length;
  const hasRecordsDataManageBtn = /id="dataManageBtn"/.test(coreScript);
  const hasGlobalRestSetting = /setDefaultRestSeconds/.test(coreScript);

  metrics.node.ac2_4 = {
    renderGlobalSettingsCallers: callerCount,
    hasRecordsDataManageBtn,
    hasGlobalRestSetting,
    pass: callerCount === 1 && !hasRecordsDataManageBtn && hasGlobalRestSetting
  };
  assert.equal(callerCount, 1, `renderGlobalSettingsSection must have exactly 1 caller (got ${callerCount})`);
  assert.equal(hasRecordsDataManageBtn, false, 'Records page must not render #dataManageBtn');
  assert.equal(hasGlobalRestSetting, true, 'Global settings must include global default rest duration');
});

// =========================================================================
// AC2.5: Equipment modes strictly 4; lbPlate losslessly migrated to raw + lb; no gear dropdowns
// =========================================================================
check('AC2.5', '4 equipment modes, no gear dropdowns, and lossless lbPlate -> raw lb migration', () => {
  const app = createApp();
  const equipHtml = json(app, `renderEquipmentConfigHTML({mode:'raw',p:{mode:'raw',unit:'kg',stepKg:2.5,stepLb:5,plateScope:'perSide',plateUnit:'kg'},prefix:'equip'})`);
  const modeBtns = (equipHtml.match(/data-a="equipMode"/g) || []).length;
  const hasLbPlateBtn = equipHtml.includes('data-v="lbPlate"');
  const hasGearDropdowns = /id="(settingsGear|planGear|customGear)"/.test(coreScript);

  // Test lossless migration of legacy lbPlate preference & historical lb sets
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;
    const d1=day(-2),t1=dateObj(d1).getTime()+8*3600000;
    const legacy={
      version:4,
      plans:[[['绳索下压','三头',3,12,'cable_pushdown','slot-pd']],[],[],[]],
      order:[0,1,2,3],pos:0,
      preferences:{cable_pushdown:{mode:'lbPlate',unit:'lb',level:null,seconds:60,stepKg:2.5,stepLb:5}},
      settings:{defaultWeightUnit:'kg',feiCompanion:true},
      days:{[d1]:{photos:[],sessions:[{
        id:'legacy-lb-1',kind:0,startedAt:t1-1200000,completedAt:t1,durationSeconds:1200,
        sets:[
          {id:'lb1',exerciseId:'cable_pushdown',name:'绳索下压',muscle:'三头',mode:'raw',loadUnit:'lb',lb:35,w:lbToKg(35),r:12,loggedAt:t1-900000},
          {id:'lb2',exerciseId:'cable_pushdown',name:'绳索下压',muscle:'三头',mode:'raw',loadUnit:'lb',lb:40,w:lbToKg(40),r:10,loggedAt:t1-600000}
        ],notes:{}
      }]}}
    };
    db.blank=normalizeSpace(legacy,false);
    saveLocalOnly();
    newDraft(0,today(),false);
    handle('skipWarmup');
  `);
  const mig = json(app, `(()=>{
    let p=S().preferences.cable_pushdown;
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row).filter(x=>!x.warmup);
    let sessVol=sessionMetrics(S().days[day(-2)].sessions[0]).totalVolume;
    let expectedVol=Math.round((lbToKg(35)*12+lbToKg(40)*10)*10)/10;
    return {
      prefMode:p?.mode,prefUnit:p?.unit,
      draftUsesLb:rowUsesLb('cable_pushdown',preferences('cable_pushdown'),rows[0]),
      firstLb:rows[0]?.lb,firstW:rows[0]?.w,firstR:rows[0]?.r,
      secondLb:rows[1]?.lb,
      sessVol,expectedVol
    };
  })()`);

  const pass = modeBtns === 4 && !hasLbPlateBtn && !hasGearDropdowns &&
    mig.prefMode === 'raw' && mig.prefUnit === 'lb' && mig.draftUsesLb === true &&
    mig.firstLb === 35 && mig.firstR === 12 && mig.secondLb === 40 && mig.sessVol === mig.expectedVol;

  metrics.node.ac2_5 = { modeBtns, hasLbPlateBtn, hasGearDropdowns, mig, pass };
  assert.equal(modeBtns, 4, `Equipment mode buttons must be 4 (got ${modeBtns})`);
  assert.equal(hasLbPlateBtn, false, 'lbPlate mode button must be removed');
  assert.equal(hasGearDropdowns, false, 'Redundant gear dropdowns (settingsGear/planGear/customGear) must be removed');
  assert.equal(mig.prefMode, 'raw', 'Legacy lbPlate preference must migrate to raw');
  assert.equal(mig.prefUnit, 'lb', 'Legacy lbPlate preference must preserve unit lb');
  assert.equal(mig.firstLb, 35, 'Migrated lbPlate draft must prefill exact 35 lb');
  assert.equal(mig.sessVol, mig.expectedVol, 'Historical volume must remain exact after migration');
});

// =========================================================================
// AC2.1-logic: Slim train top bar, smart prev chip, default auto-sync subsequent + undo + detach
// =========================================================================
check('AC2.1-logic', 'Slim top bar (3 targets), smart prev->+1 chip, default auto-sync subsequent with undo & detach', () => {
  const app = createApp();
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    let b=db.blank;
    b.plans[0]=[['杠铃卧推','胸',3,8,'barbell_bench_press','slot-b'],['绳索夹胸','胸',3,12,'cable_chest_fly','slot-f']];
    const y=day(-2),t=dateObj(y).getTime()+8*3600000;
    b.days[y]={photos:[],sessions:[{
      id:'prev-sync-1',kind:0,startedAt:t-1200000,completedAt:t,durationSeconds:1200,
      sets:[{id:'ps1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:t-900000}],notes:{}
    }]};
    db.blank=normalizeSpace(b,false);saveLocalOnly();
    newDraft(0,today(),false);handle('skipWarmup');
  `);

  const htmlBefore = json(app, `train()`);
  const hasOldCompletedBtn = htmlBefore.includes('id="completedMovesBtn"');
  const hasOldSettingsTrigger = htmlBefore.includes('id="exerciseSettingsTrigger"');
  const hasOldSyncBtn = htmlBefore.includes('id="syncSubsequentBtn"');
  const hasOldMicroGuide = htmlBefore.includes('id="trainGuide"');
  const hasOldWarmupHint = htmlBefore.includes('warmupPrefillHint');
  const hasEquipSubTrigger = htmlBefore.includes('data-a="openEquipSheet"');
  const hasMergedChecklistTop = htmlBefore.includes('清单 0/2');

  // Auto-sync subsequent sets test: adjust set 1 weight +2.5kg -> sets 2 & 3 auto-sync!
  run(app, `handle('adjust','w+');`);
  const afterWPlus = json(app, `(()=>{
    let d=S().draft,rows=d.setRows['slot-b'].filter(x=>!x.warmup);
    return {ws:rows.map(x=>x.w),hasUndoToast:$('#live').innerHTML.includes('undoAutoSyncSubsequent')};
  })()`);

  // Undo auto-sync -> sets 2 & 3 revert while set 1 keeps 62.5kg
  let afterUndoAuto = null, afterDetach = null;
  if (afterWPlus.hasUndoToast) {
    run(app, `handle('undoAutoSyncSubsequent');`);
    afterUndoAuto = json(app, `S().draft.setRows['slot-b'].filter(x=>!x.warmup).map(x=>x.w)`);
    // Select set 3 directly and edit -> detaches set 3; then edit set 1 -> set 2 syncs, detached set 3 stays untouched!
    run(app, `
      let d=S().draft,rows=d.setRows['slot-b'];
      let idx3=rows.findIndex((x,i)=>!x.warmup&&rows.slice(0,i+1).filter(y=>!y.warmup).length===3);
      handle('selectRow',String(idx3));
      handle('adjust','w+'); // set 3 becomes 62.5 and detached
      let idx1=rows.findIndex(x=>!x.warmup);
      handle('selectRow',String(idx1));
      handle('adjust','w+'); // set 1 becomes 65 -> set 2 syncs to 65, detached set 3 stays 62.5!
    `);
    afterDetach = json(app, `S().draft.setRows['slot-b'].filter(x=>!x.warmup).map(x=>x.w)`);
  }

  // Smart chip transition: modify row away from 60 -> shows 上次 60×8 -> tap applyRef copy -> becomes ＋一档
  run(app, `
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),idx=activeRowIndex(d,row);
    rows[idx].w=50;rows[idx].r=8;rows[idx].touched=true;
  `);
  const htmlDifferent = json(app, `train()`);
  const showsPrevChip = htmlDifferent.includes('上次 60') && htmlDifferent.includes('data-v="copy"');
  run(app, `handle('applyRef','copy');`);
  const htmlApplied = json(app, `train()`);
  const switchesToPlusStep = htmlApplied.includes('＋一档') && htmlApplied.includes('data-v="load"');

  const pass = !hasOldCompletedBtn && !hasOldSettingsTrigger && !hasOldSyncBtn &&
    !hasOldMicroGuide && !hasOldWarmupHint && hasEquipSubTrigger && hasMergedChecklistTop &&
    JSON.stringify(afterWPlus.ws) === JSON.stringify([62.5, 62.5, 62.5]) && afterWPlus.hasUndoToast &&
    JSON.stringify(afterUndoAuto) === JSON.stringify([62.5, 60, 60]) &&
    JSON.stringify(afterDetach) === JSON.stringify([65, 65, 62.5]) &&
    showsPrevChip && switchesToPlusStep;

  metrics.node.ac2_1_logic = {
    hasOldCompletedBtn, hasOldSettingsTrigger, hasOldSyncBtn, hasOldMicroGuide, hasOldWarmupHint,
    hasEquipSubTrigger, hasMergedChecklistTop, afterWPlus, afterUndoAuto, afterDetach,
    showsPrevChip, switchesToPlusStep, pass
  };
  assert.equal(hasOldCompletedBtn, false, '#completedMovesBtn must be removed');
  assert.equal(hasOldSettingsTrigger, false, '#exerciseSettingsTrigger must be removed');
  assert.equal(hasOldSyncBtn, false, '#syncSubsequentBtn must be removed');
  assert.equal(hasOldMicroGuide, false, '#trainGuide must be removed');
  assert.equal(hasOldWarmupHint, false, 'warmupPrefillHint must be removed');
  assert.equal(hasEquipSubTrigger, true, 'Weight subtitle must trigger openEquipSheet');
  assert.equal(hasMergedChecklistTop, true, 'Top bar must show merged 清单 X/Y');
  assert.deepEqual(afterWPlus.ws, [62.5, 62.5, 62.5], 'Editing current set auto-syncs pending subsequent sets');
  assert.equal(afterWPlus.hasUndoToast, true, 'Auto-sync must offer undo toast');
  assert.deepEqual(afterUndoAuto, [62.5, 60, 60], 'Undo auto-sync reverts subsequent sets only');
  assert.deepEqual(afterDetach, [65, 65, 62.5], 'Individually edited later set detaches from auto-sync');
  assert.equal(showsPrevChip, true, 'Smart chip shows 上次 value when different from prev');
  assert.equal(switchesToPlusStep, true, 'Smart chip switches to ＋一档 after applying prev');
});

// =========================================================================
// AC2.2 & AC2.3-logic: Clickable rest clock -> pick preset persists exercise pref & updates deadline
// =========================================================================
check('AC2.3-rest', 'Rest clock clickable to pick 45/60/90/120/180s and writes back exercise rest preference', () => {
  const app = createApp();
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    let b=db.blank;b.plans[0]=[['杠铃卧推','胸',3,8,'barbell_bench_press','slot-b']];
    db.blank=normalizeSpace(b,false);saveLocalOnly();
    newDraft(0,today(),false);handle('skipWarmup');
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),idx=activeRowIndex(d,row);
    rows[idx].w=60;rows[idx].r=8;rows[idx].touched=true;syncDraftInput(d,row,rows[idx]);lock=0;handle('log');
  `);
  const restHtml = json(app, `train()`);
  const clockClickable = restHtml.includes('data-a="openRestTimerSheet"');
  const noFeelGuide = !restHtml.includes('选一下本组体感');
  let presetSaved = false, plannedSec = null, prefSec = null;
  if (clockClickable) {
    run(app, `handle('openRestTimerSheet');handle('pickRestPreset','120');`);
    const st = json(app, `({prefSec:preferences('barbell_bench_press').seconds,plannedSec:activeRest(S().draft)?.rest?.plannedSeconds})`);
    prefSec = st.prefSec; plannedSec = st.plannedSec;
    presetSaved = prefSec === 120 && plannedSec === 120;
  }
  const pass = clockClickable && noFeelGuide && presetSaved;
  metrics.node.ac2_3_rest = { clockClickable, noFeelGuide, prefSec, plannedSec, presetSaved, pass };
  assert.equal(clockClickable, true, 'Rest clock must be clickable via openRestTimerSheet');
  assert.equal(noFeelGuide, true, 'Verbose feel guide text must be removed');
  assert.equal(presetSaved, true, 'Picking rest preset must update active rest & write back exercise preference');
});

// =========================================================================
// R6: SW v28 with 13 Fei assets (9 studio WebP + 3 action WebP + rest spin GIF + static WebP)
// =========================================================================
check('R6', 'Service Worker is fitness-log-v28 with 13 Fei assets and no install skipWaiting', () => {
  const cacheName = (swSource.match(/const\s+CACHE_NAME\s*=\s*['"]([^'"]+)['"]/) || [])[1] || '';
  const feiAssets = (swSource.match(/\.\/assets\/fei\/[^'"]+\.(?:webp|gif)/g) || []).length;
  const installBlock = (swSource.match(/addEventListener\(\s*['"]install['"][\s\S]*?\}\);/) || [''])[0];
  const hasInstallSkipWaiting = /skipWaiting\s*\(/.test(installBlock);
  const pass = cacheName === 'fitness-log-v28' && feiAssets === 13 && !hasInstallSkipWaiting;
  metrics.node.r6 = { cacheName, feiAssets, hasInstallSkipWaiting, pass };
  assert.equal(cacheName, 'fitness-log-v28');
  assert.equal(feiAssets, 13);
  assert.equal(hasInstallSkipWaiting, false);
});

let passed = 0, failed = 0;
for (const c of checks) {
  try {
    await c.fn();
    passed++;
    console.log(`PASS [${c.id}] ${c.label}`);
  } catch (err) {
    failed++;
    if (isBaseline) console.log(`BASELINE-DIFF [${c.id}] ${c.label}: ${err.message}`);
    else { console.error(`FAIL [${c.id}] ${c.label}: ${err.message}`); process.exitCode = 1; }
  }
}

const outFile = path.join(evidenceDir, isBaseline ? 'phase2-baseline-metrics.json' : 'phase2-final-metrics.json');
let existing = {};
if (fs.existsSync(outFile)) { try { existing = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch {} }
fs.writeFileSync(outFile, JSON.stringify({ ...existing, ...metrics, node: metrics.node }, null, 2), 'utf8');
console.log(`\nPhase 2 node checks (${metrics.mode}): ${passed}/${checks.length} passed, ${failed} diff/fail -> ${outFile}`);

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
    addEventListener() {}, removeEventListener() {}, close() { this.open = false; }, showModal() { this.open = true; },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
    focus() {}, select() {}, setAttribute() {}, removeAttribute() {}, append() {}, remove() {}, click() {}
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
  return { ctx: context, element(selector) { return getElement(selector); } };
}

function run(app, code) { return vm.runInContext('{' + code + '\n}', app.ctx); }
function json(app, expr) { return JSON.parse(JSON.stringify(vm.runInContext(expr, app.ctx))); }

function seedTraining(app) {
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;
    db.blank=normalizeSpace(null,false);
    let b=db.blank;
    b.preferences={
      barbell_bench_press:{mode:'raw',unit:'kg',stepKg:2.5,stepLb:5,seconds:90,warmupSeconds:45},
      selector_chest_press:{mode:'pin',unit:'kg',level:7,seconds:90,warmupSeconds:45,stepKg:2.5,stepLb:5},
      plate_iso_shoulder_press:{mode:'plateSide',modeExplicit:true,unit:'kg',level:null,seconds:90,warmupSeconds:45,stepKg:2.5,stepLb:5,plateScope:'perSide',plateUnit:'kg'},
      plate_chest_press:{mode:'plateSide',modeExplicit:true,unit:'kg',level:null,seconds:90,warmupSeconds:45,stepKg:2.5,stepLb:5,plateScope:'total',plateUnit:'kg'}
    };
    b.plans[0]=[
      ['杠铃卧推','胸',4,8],
      ['插销坐姿推胸','胸',3,10],
      ['左右独立挂片坐姿推肩机','肩',3,10],
      ['挂片推胸机','胸',3,10]
    ];
    db.blank=normalizeSpace(b,false);
    saveLocalOnly();
    newDraft(0,today(),true);
  `);
}

function selectExercise(app, index) {
  run(app, `
    let d=S().draft,slot=d.ex[${index}][5];
    d.currentSlot=slot;
    if(d.deadline){d.restCollapsed=true;}
    render();
  `);
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('视口与练中结构：支持 Android 安全区/键盘缩放，并保留加载控件容器', () => {
  assert.match(html, /<meta name="viewport" content="[^"]*viewport-fit=cover[^"]*interactive-widget=resizes-content[^"]*">/);
  assert.ok(html.includes('function syncVisualViewport()'), 'viewport sync helper exists for keyboard/safe bounds');
  assert.ok(html.includes('function centerCurrentSetChip()'), 'current set chip centering helper exists');
  const app = createApp(new MemoryStorage());
  seedTraining(app);
  const structure = json(app, `(()=>{
    let out=train();
    return {
      page,
      hasAux:out.includes('class="heroAuxStrip"'),
      hasWeight:out.includes('class="heroReadoutBlock"')&&out.includes('id="heroWeightTrigger"'),
      hasReps:out.includes('id="heroRepsTrigger"'),
      hasRail:out.includes('class="setRail"')&&out.includes('id="openSetListBtn"')&&out.includes('data-a="addSetRow"'),
      hasCta:out.includes('class="trainPrimaryBtn" data-a="log"'),
      hasSettings:out.includes('id="exerciseSettingsTrigger"')&&out.includes('data-a="openExerciseSettings"'),
      subtitle:exerciseSubtitle(S().draft.ex[0],ensureSetRows(S().draft,S().draft.ex[0])[0])
    };
  })()`);
  assert.equal(structure.page, 'train');
  assert.equal(structure.hasAux, true);
  assert.equal(structure.hasWeight, true);
  assert.equal(structure.hasReps, true);
  assert.equal(structure.hasRail, true, 'bottom current/completed set rail remains rendered');
  assert.equal(structure.hasCta, true, 'primary complete button remains rendered');
  assert.equal(structure.hasSettings, true);
  assert.equal(structure.subtitle, '设置 ›');
});

test('重量档位与次数：自由重量/插销/挂片总重与单侧均保留联动入口和大字号', () => {
  const app = createApp(new MemoryStorage());
  seedTraining(app);
  const free = json(app, `(()=>{let html=train();return {
    weight:html.includes('id="heroWeightTrigger"')&&html.includes('自由公斤 · ±2.5 kg')&&html.includes('data-v="w-"')&&html.includes('data-v="w+"'),
    reps:html.includes('id="heroRepsTrigger"')&&html.includes('data-v="r-"')&&html.includes('data-v="r+"'),
    warmupSkip:html.includes('data-a="skipWarmup"')&&html.includes('跳过热身 · 直达第1组'),
    warmupChip:html.includes('class="setChip isPending isCurrent"'),
    cta:html.includes('完成热身组')
  }})()`);
  assert.deepEqual(free, { weight: true, reps: true, warmupSkip: true, warmupChip: true, cta: true });

  const formal = json(app, `(()=>{handle('skipWarmup');let html=train();return {
    cta:html.includes('完成第 1 组'),sync:html.includes('id="syncSubsequentBtn"'),skip:html.includes('data-a="skipWarmup"')
  }})()`);
  assert.deepEqual(formal, { cta: true, sync: true, skip: false });

  const pin = json(app, `(()=>{S().draft.currentSlot=S().draft.ex[1][5];render();let html=train();return {
    readout:html.includes('id="heroWeightReadout"')&&html.includes('data-a="pinPick"'),
    steps:html.includes('data-a="pinDown"')&&html.includes('data-a="pinUp"'),
    value:html.includes('45.5')&&html.includes('插销第 7 档 · 100 lb'),
    noPlateTag:!html.includes('id="heroWeightScopeTag"')
  }})()`);
  assert.deepEqual(pin, { readout: true, steps: true, value: true, noPlateTag: true });

  const plateSide = json(app, `(()=>{S().draft.currentSlot=S().draft.ex[2][5];render();let before=train();handle('togglePlateView');let after=train();return {
    before:before.includes('id="heroWeightScopeTag"')&&before.includes('<span>总重</span>')&&before.includes('总重 0 kg · 单侧 0 kg')&&before.includes('data-a="togglePlateView"'),
    after:after.includes('<span>单侧</span>')&&after.includes('单侧重量')
  }})()`);
  assert.equal(plateSide.before, true);
  assert.equal(plateSide.after, true);

  const plateTotal = json(app, `(()=>{S().draft.currentSlot=S().draft.ex[3][5];render();let html=train();return {
    tag:html.includes('id="heroWeightScopeTag"')&&html.includes('总重'),
    linked:html.includes('总重 0 kg · 单侧 0 kg')&&html.includes('id="heroWeightTrigger"'),
    longClass:(()=>{let d=S().draft,row=d.ex[3],rows=ensureSetRows(d,row);rows[activeRowIndex(d,row)].w=999.5;return train().includes('isLong')})()
  }})()`);
  assert.equal(plateTotal.tag, true);
  assert.equal(plateTotal.linked, true);
  assert.equal(plateTotal.longClass, true, 'large values switch to a no-clip long-number size');
});

test('组间与动作间休息入口：呼吸休息、折叠计时和跨动作浮条都保留', () => {
  const app = createApp(new MemoryStorage());
  seedTraining(app);
  const breathing = json(app, `(()=>{handle('log');let html=train();return {
    hero:html.includes('class="restHero"')&&html.includes('id="restbox"'),
    clock:html.includes('id="clock"')&&html.includes('id="restProgress"'),
    controls:html.includes('data-a="shorten"')&&html.includes('data-a="extend"')&&html.includes('data-a="skip"'),
    feel:html.includes('data-a="setLastFeel"')&&html.includes('feelPill feelOpt-easy'),
    cta:html.includes('data-a="collapseRest"')&&html.includes('下一组 · 第 1 组')&&html.includes('0 kg')&&html.includes('× 8')
  }})()`);
  assert.deepEqual(breathing, { hero: true, clock: true, controls: true, feel: true, cta: true });

  const collapsed = json(app, `(()=>{handle('collapseRest');let html=train(),d=S().draft,nm=displayLabel(d.ex[0][4],d.ex[0][0]);return {
    hasFloat:html.includes('class="floatRestBar"')&&html.includes('data-a="expandRest"')&&html.includes('data-a="skip"'),
    label:html.includes('休息中 · '+nm+' 热身组'),
    noHero:!html.includes('class="restHero"'),
    weight:html.includes('id="heroWeightTrigger"')&&html.includes('id="heroRepsTrigger"')&&html.includes('data-a="log"')
  }})()`);
  assert.deepEqual(collapsed, { hasFloat: true, label: true, noHero: true, weight: true });

  const cross = json(app, `(()=>{S().draft.currentSlot=S().draft.ex[1][5];render();let html=train(),d=S().draft,act=activeRest(d),nm=displayLabel(act.exerciseId,act.name),nextNm=displayLabel(d.ex[1][4],d.ex[1][0]);return {
    float:html.includes('class="floatRestBar"')&&html.includes('休息中 · '+nm+' 热身组')&&html.includes('floatRestSkip'),
    nextTitle:html.includes(esc(nextNm)),
    nextWeight:html.includes('id="heroWeightReadout"')&&html.includes('45.5')
  }})()`);
  assert.deepEqual(cross, { float: true, nextTitle: true, nextWeight: true });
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
if (process.exitCode) console.error(`\n${passed}/${tests.length} centered-set-input tests passed`);
else console.log(`\n${passed}/${tests.length} centered-set-input tests passed`);

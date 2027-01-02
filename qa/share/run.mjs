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
    id,
    innerHTML: '',
    textContent: '',
    className: '',
    value: '',
    open: false,
    hidden: false,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {},
    removeEventListener() {},
    close() { this.open = false; },
    showModal() { this.open = true; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
    select() {},
    setAttribute() {},
    append() {},
    remove() {},
    click() {}
  };
}

function createFakeCanvas() {
  const texts = [];
  const ctx = {
    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: '', textAlign: 'left', lineJoin: '',
    measureText(text) {
      const match = String(this.font).match(/(\d+(?:\.\d+)?)px/);
      const size = match ? Number(match[1]) : 16;
      let width = 0;
      for (const ch of String(text)) width += ch.charCodeAt(0) > 255 ? size : size * 0.58;
      return { width };
    },
    fillText(text, x, y) {
      texts.push({ text: String(text), x, y, font: this.font, fillStyle: this.fillStyle, textAlign: this.textAlign });
    },
    strokeText() {},
    fillRect() {}, strokeRect() {},
    beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {}, arcTo() {},
    bezierCurveTo() {}, quadraticCurveTo() {}, ellipse() {}, rect() {}, rotate() {},
    fill() {}, stroke() {}, save() {}, restore() {}, translate() {}, scale() {}, clip() {},
    createLinearGradient() { return { addColorStop() {} }; },
    createRadialGradient() { return { addColorStop() {} }; },
    setLineDash() {}
  };
  return {
    texts,
    canvas: {
      width: 0,
      height: 0,
      getContext(kind) { assert.equal(kind, '2d'); return ctx; },
      toDataURL(mime) {
        assert.equal(mime, 'image/png');
        return 'data:image/png;base64,FAKE';
      }
    }
  };
}

function createApp(storage) {
  const elements = new Map();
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
    createElement(tag) {
      if (tag === 'canvas') {
        const fake = createFakeCanvas();
        contextObject.__lastCanvas = fake;
        return fake.canvas;
      }
      return makeElement(tag);
    },
    addEventListener() {},
    removeEventListener() {},
    execCommand() { return true; }
  };
  const location = {
    search: '?preview=private',
    pathname: '/preview/index.html',
    href: 'http://localhost/preview/index.html?preview=private',
    protocol: 'http:',
    hostname: 'localhost',
    origin: 'http://localhost'
  };
  const window = {
    __FITNESS_SELFHOST_ONLY__: false,
    innerWidth: 390,
    innerHeight: 844,
    scrollY: 0,
    scrollTo() {},
    addEventListener() {},
    removeEventListener() {},
    isSecureContext: false
  };
  window.window = window;
  window.self = window;
  window.top = window;
  const contextObject = {
    console,
    document,
    window,
    location,
    localStorage: storage,
    navigator: { onLine: true, userAgent: 'node-test' },
    crypto: crypto.webcrypto || crypto,
    structuredClone: globalThis.structuredClone,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', getPropertyValue: () => '' }),
    fetch: async () => { throw new Error('network disabled'); },
    AbortController,
    Blob,
    File: undefined,
    Image: class {}
  };
  contextObject.globalThis = contextObject;
  const context = vm.createContext(contextObject);
  vm.runInContext(coreScript, context, { filename: 'preview/index.html' });
  vm.runInContext('render=()=>{};refreshLogButton=()=>{};', context);
  return context;
}

function useBlankSpace(ctx) {
  vm.runInContext(`
    db.mode='blank';
    db.blank=normalizeSpace(null,false);
    db.demo=null;
    db.guided=true;
    db.realStarted=true;
    saveLocalOnly();
  `, ctx);
}

function run(ctx, code) {
  return vm.runInContext('{' + code + '\n}', ctx);
}

function json(ctx, expr) {
  return JSON.parse(JSON.stringify(vm.runInContext(expr, ctx)));
}

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

function newCtx() {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  useBlankSpace(ctx);
  return ctx;
}

test('每个动作只汇总体数、平均重量和平均次数，保留原顺序', () => {
  const ctx = newCtx();
  const result = json(ctx, `(()=>{
    const sets=[
      {id:'a1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8},
      {id:'a2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8},
      {id:'a3',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:6},
      {id:'a4',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:62.5,r:8},
      {id:'b1',exerciseId:'cable_pushdown',name:'绳索下压',muscle:'肱三头肌',mode:'raw',w:15.9,lb:35,loadUnit:'lb',r:12},
      {id:'b2',exerciseId:'cable_pushdown',name:'绳索下压',muscle:'肱三头肌',mode:'raw',w:15.9,lb:35,loadUnit:'lb',r:12},
      {id:'c1',exerciseId:'crunch',name:'卷腹',muscle:'核心',mode:'body',w:0,r:12}
    ];
    const sess={id:'s1',kind:0,startedAt:1,completedAt:2,durationSeconds:600,sets,notes:{},samplePhotoId:''};
    return {list:shareCardExerciseList(sess),plan:shareCardPlan(sess),metrics:shareCardMetrics(sess)};
  })()`);
  assert.deepEqual(result.list.map(x => x.id), ['barbell_bench_press', 'cable_pushdown', 'crunch']);
  const bench = result.list[0];
  assert.equal('lines' in bench, false, 'per-set detail lines must be removed');
  assert.equal(bench.formalCount, 4);
  assert.equal(bench.warmupCount, 0);
  assert.equal(bench.avgWeight, 60.63);
  assert.equal(bench.avgWeightUnit, 'kg');
  assert.equal(bench.avgReps, 7.5);
  assert.equal(result.list[1].formalCount, 2);
  assert.equal(result.list[1].avgWeight, 35);
  assert.equal(result.list[1].avgWeightUnit, 'lb');
  assert.equal(result.list[1].avgReps, 12);
  assert.equal(result.list[2].formalCount, 1);
  assert.equal(result.list[2].avgWeight, 0);
  assert.equal(result.list[2].avgWeightUnit, 'kg');
  assert.equal(result.list[2].avgReps, 12);
  assert.equal(result.list[0].formalVolume, 1820);
  assert.equal(result.list[0].formalReps, 30);
  assert.equal(result.list[0].isPR, false);
  assert.equal(result.plan.exercises.length, 3);
  assert.equal(result.plan.height, 1240);
  assert.equal(result.plan.matrixTop, 828);
  assert.equal(result.plan.exercises.every(x => !('lines' in x) && x.formalVolume != null && x.formalReps != null && typeof x.isPR === 'boolean'), true);
  assert.deepEqual(result.plan.exercises.map(x => x.id), ['barbell_bench_press', 'cable_pushdown', 'crunch']);
  assert.equal(result.metrics.exerciseCount, 3);
});

test('真实负重：单侧按填入重量记录不翻倍，总重不乘，左右不同求和，单边/不明不臆算', () => {
  const ctx = newCtx();
  const result = json(ctx, `(()=>{
    const load=s=>shareCardSetLoad(s);
    return {
      legacyKg:load({w:15,side:'both',plateScope:'perSide',r:10}),
      legacySideOnlyKg:load({w:12.5,side:'both',r:8}),
      legacyLb:load({w:11.3,lb:25,loadUnit:'lb',side:'both',plateScope:'perSide',r:10}),
      totalKg:load({w:30,side:'total',plateScope:'total',r:10}),
      totalScopeOnly:load({w:30,plateScope:'total',r:10}),
      totalLb:load({w:22.7,lb:50,loadUnit:'lb',side:'total',plateScope:'total',r:10}),
      explicitKg:load({w:22.5,side:'both',plateScope:'perSide',leftKg:10,rightKg:12.5,r:8}),
      explicitLb:load({w:20.4,lb:45,loadUnit:'lb',side:'both',leftLb:20,rightLb:25,r:8}),
      nestedKg:load({w:22.5,leftKg:10,rightKg:12.5,sides:{unit:'kg',left:10,right:12.5},r:8}),
      equalSides:load({w:15,sides:{unit:'kg',left:15,right:15},r:10}),
      singleLeft:load({w:15,side:'left',plateScope:'perSide',r:10}),
      singleRight:load({w:15,side:'right',r:10}),
      singleField:load({w:15,side:'left',left:15,r:10}),
      unknownMode:load({w:15,mode:'plateSide',r:10}),
      conflict1:load({w:15,side:'both',plateScope:'total',r:10}),
      conflict2:load({w:15,side:'total',plateScope:'perSide',r:10}),
      pin:load({w:45.5,pin:{level:7,kg:45.5,lb:100},r:10})
    };
  })()`);
  assert.deepEqual([result.legacyKg.value, result.legacyKg.unit], [15, 'kg']);
  assert.deepEqual([result.legacySideOnlyKg.value, result.legacySideOnlyKg.unit], [12.5, 'kg']);
  assert.deepEqual([result.legacyLb.value, result.legacyLb.unit], [25, 'lb']);
  assert.deepEqual([result.totalKg.value, result.totalKg.unit], [30, 'kg']);
  assert.deepEqual([result.totalScopeOnly.value, result.totalScopeOnly.unit], [30, 'kg']);
  assert.deepEqual([result.totalLb.value, result.totalLb.unit], [50, 'lb']);
  assert.deepEqual([result.explicitKg.value, result.explicitKg.unit], [22.5, 'kg']);
  assert.deepEqual([result.explicitLb.value, result.explicitLb.unit], [45, 'lb']);
  assert.deepEqual([result.nestedKg.value, result.nestedKg.unit], [22.5, 'kg']);
  assert.deepEqual([result.equalSides.value, result.equalSides.unit], [30, 'kg']);
  assert.deepEqual([result.singleLeft.value, result.singleLeft.unit], [15, 'kg']);
  assert.deepEqual([result.singleRight.value, result.singleRight.unit], [15, 'kg']);
  assert.deepEqual([result.singleField.value, result.singleField.unit], [15, 'kg']);
  assert.deepEqual([result.unknownMode.value, result.unknownMode.unit], [15, 'kg']);
  assert.deepEqual([result.conflict1.value, result.conflict1.unit], [15, 'kg']);
  assert.deepEqual([result.conflict2.value, result.conflict2.unit], [15, 'kg']);
  assert.deepEqual([result.pin.value, result.pin.unit], [45.5, 'kg']);

  const grouped = json(ctx, `(()=>{
    const sets=[
      {id:'p1',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w:15,r:10,side:'both',plateScope:'perSide'},
      {id:'p2',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w:30,r:10,side:'total',plateScope:'total'},
      {id:'p3',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w:30,r:8,side:'total',plateScope:'total'},
      {id:'p4',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w:12.5,r:10,side:'both',plateScope:'perSide'},
      {id:'p5',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w:15,r:10,side:'left'}
    ];
    return shareCardExerciseList({id:'plate',kind:0,sets,notes:{},samplePhotoId:''});
  })()`);
  assert.equal('lines' in grouped[0], false);
  assert.equal(grouped[0].formalCount, 5);
  assert.equal(grouped[0].avgWeight, null);
  assert.equal(grouped[0].avgWeightUnit, null);
  assert.equal(grouped[0].avgReps, 9.6);
  assert.equal(grouped[0].scopeLabel, '单侧/总重');
});

test('平均重量与平均次数：重量次数分别算术平均，混合单位统一，热身排除，自重为0，缺失不填0', () => {
  const ctx = newCtx();
  const result = json(ctx, `(()=>{
    const sets=[
      {id:'m1',exerciseId:'cable_row',name:'绳索坐姿划船',muscle:'背',mode:'raw',w:40,r:10},
      {id:'m2',exerciseId:'cable_row',name:'绳索坐姿划船',muscle:'背',mode:'raw',w:60,r:9},
      {id:'m3',exerciseId:'cable_row',name:'绳索坐姿划船',muscle:'背',mode:'raw',w:45.4,lb:100,loadUnit:'lb',r:6},
      {id:'l1',exerciseId:'cable_pushdown',name:'绳索下压',muscle:'肱三头肌',mode:'raw',w:15.9,lb:35,loadUnit:'lb',r:12},
      {id:'l2',exerciseId:'cable_pushdown',name:'绳索下压',muscle:'肱三头肌',mode:'raw',w:18.1,lb:40,loadUnit:'lb',r:10},
      {id:'bw1',exerciseId:'crunch',name:'卷腹',muscle:'核心',mode:'body',w:0,r:12},
      {id:'bw2',exerciseId:'crunch',name:'卷腹',muscle:'核心',mode:'body',w:0,r:10},
      {id:'wo1',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w:10,r:12,warmup:true,side:'both',plateScope:'perSide'},
      {id:'warm1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:100,r:5,warmup:true},
      {id:'f1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:50,r:10},
      {id:'f2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:50,r:8}
    ];
    const sess={id:'avg',kind:0,startedAt:1,completedAt:2,durationSeconds:600,sets,notes:{},samplePhotoId:''};
    const list=shareCardExerciseList(sess);
    const data=buildShareCardV2Data(sess,'2026-12-20','');
    buildShareCardDataUrl(sess,'2026-12-20','');
    return {list,data,texts:__lastCanvas.texts.map(t=>t.text)};
  })()`);
  const row = id => result.list.find(x => x.id === id);
  const mixed = row('cable_row');
  assert.equal(mixed.formalCount, 3);
  assert.equal(mixed.avgWeight, 48.45, 'mixed kg/lb averages in kg using true load');
  assert.equal(mixed.avgWeightUnit, 'kg');
  assert.equal(mixed.avgReps, 8.33, 'average reps is independent from average weight');
  const allLb = row('cable_pushdown');
  assert.equal(allLb.avgWeight, 37.5);
  assert.equal(allLb.avgWeightUnit, 'lb');
  assert.equal(allLb.avgReps, 11);
  const bodyweight = row('crunch');
  assert.equal(bodyweight.avgWeight, 0);
  assert.equal(bodyweight.avgWeightUnit, 'kg');
  assert.equal(bodyweight.avgReps, 11);
  const warmupOnly = row('plate_iso_shoulder_press');
  assert.equal(warmupOnly.formalCount, 0);
  assert.equal(warmupOnly.warmupCount, 1);
  assert.equal(warmupOnly.avgWeight, null);
  assert.equal(warmupOnly.avgWeightUnit, null);
  assert.equal(warmupOnly.avgReps, null);
  const bench = row('barbell_bench_press');
  assert.equal(bench.warmupCount, 1);
  assert.equal(bench.formalCount, 2);
  assert.equal(bench.avgWeight, 50, 'warmup must not affect formal average');
  assert.equal(bench.avgReps, 9);
  const cell = key => result.data.exercises.find(x => x.name.includes(key));
  assert.equal(cell('划船').loadText, '48.45 kg × 8.33');
  assert.equal(cell('下压').loadText, '37.5 lb × 11');
  assert.equal(cell('卷腹').loadText, '自重 × 11', 'bodyweight row should render as 自重 instead of 0 kg');
  assert.equal(cell('卷腹').bodyweightOnly, true);
  assert.equal(cell('卧推').loadText, '50 kg × 9');
  assert.equal(cell('推肩机').loadText, '—');
  assert.equal(cell('推肩机').setsText, '热身 1 组');
  const joined = result.texts.join('|');
  assert.ok(joined.includes('48.45 kg × 8.33'));
  assert.ok(joined.includes('37.5 lb × 11'));
  assert.ok(joined.includes('自重 × 11'));
  assert.ok(joined.includes('50 kg × 9'));
  assert.ok(joined.includes('—'));
  assert.ok(!result.texts.some(t => t.includes('× 10 次') || t.includes('× 8 次')), 'poster must not draw per-set detail rows');
});

test('明确区分热身与正式组，热身不计入正式组汇总和训练量', () => {
  const ctx = newCtx();
  const result = json(ctx, `(()=>{
    const sets=[
      {id:'w1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:10,warmup:true},
      {id:'w2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:10,warmup:true},
      {id:'f1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8},
      {id:'f2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8},
      {id:'f3',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:65,r:6},
      {id:'w3',exerciseId:'plate_iso_shoulder_press',name:'左右独立挂片坐姿推肩机',muscle:'肩',mode:'plateSide',w:10,r:12,warmup:true,side:'both',plateScope:'perSide'}
    ];
    const sess={id:'warm',kind:0,startedAt:1,completedAt:2,durationSeconds:900,sets,notes:{},samplePhotoId:''};
    return {
      list:shareCardExerciseList(sess),
      metrics:shareCardMetrics(sess),
      url:buildShareCardDataUrl(sess,'2026-12-20',''),
      canvas:{width:__lastCanvas.canvas.width,height:__lastCanvas.canvas.height},
      texts:__lastCanvas.texts.map(t=>t.text)
    };
  })()`);
  const bench = result.list[0];
  assert.equal(bench.warmupCount, 2);
  assert.equal(bench.formalCount, 3);
  assert.equal(bench.avgWeight, 61.67);
  assert.equal(bench.avgWeightUnit, 'kg');
  assert.equal(bench.avgReps, 7.33);
  const plate = result.list[1];
  assert.equal(plate.warmupCount, 1);
  assert.equal(plate.formalCount, 0);
  assert.equal(plate.avgWeight, null);
  assert.equal(plate.avgReps, null);
  assert.equal(result.metrics.setCount, 3);
  assert.equal(result.metrics.warmupSets, 3);
  assert.equal(result.metrics.totalVolume, 1350);
  assert.equal(result.url, 'data:image/png;base64,FAKE');
  assert.equal(result.canvas.width, 900);
  assert.equal(result.canvas.height, 1074);
  const joined = result.texts.join('|');
  assert.ok(joined.includes('61.67 kg × 7.33'));
  assert.ok(joined.includes('热身 1 组'), 'warmup-only cell header shows warmup count');
  assert.ok(joined.includes('—'), 'warmup-only cell load is missing, not zero');
  assert.ok(joined.includes('正式组数'));
  assert.ok(!joined.includes('单侧'), 'plain sets must not contain per-side labels');
  assert.ok(!joined.includes('40 kg × 10 次') && !joined.includes('60 kg × 8 次') && !joined.includes('20 kg × 12 次'), 'per-set detail rows are removed');
});

test('动态高度与 Top 6：0/1-2/3-4/5+/7+ 动作自适应画幅，7+ 按正式单量取前六', () => {
  const ctx = newCtx();
  const result = json(ctx, `(()=>{
    const one={id:'one',kind:1,startedAt:1,completedAt:2,durationSeconds:300,sets:[
      {id:'1',exerciseId:'selector_lat_pulldown',name:'插销高位下拉',muscle:'背',mode:'raw',w:45.5,pin:{level:7,kg:45.5,lb:100},r:10}
    ],notes:{},samplePhotoId:''};
    const p1=shareCardPlan(one);
    const u1=buildShareCardDataUrl(one,'2026-12-20','');
    const c1={width:__lastCanvas.canvas.width,height:__lastCanvas.canvas.height};
    const names=['卧推 · 杠铃','上斜卧推','坐姿推胸','左右独立坐姿推肩机','下压','深蹲 · 杠铃','罗马尼亚硬拉','坐姿腿屈伸','高位下拉','坐姿划船','锤式弯举','卷腹'];
    const sets=[];
    names.forEach((name,i)=>{
      const id=['barbell_bench_press','incline_dumbbell_press','selector_chest_press','plate_iso_shoulder_press','cable_pushdown','barbell_back_squat','dumbbell_rdl','selector_leg_extension','selector_lat_pulldown','cable_row','dumbbell_hammer_curl','crunch'][i];
      sets.push({id:id+'-w',exerciseId:id,name,muscle:'其他',mode:'raw',w:20+i,r:10,warmup:true});
      sets.push({id:id+'-1',exerciseId:id,name,muscle:'其他',mode:'raw',w:40+i,r:8});
      sets.push({id:id+'-2',exerciseId:id,name,muscle:'其他',mode:'raw',w:42.5+i,r:8});
      sets.push({id:id+'-3',exerciseId:id,name,muscle:'其他',mode:'raw',w:45+i,r:6});
    });
    const many={id:'many',kind:2,startedAt:1,completedAt:2,durationSeconds:3000,sets,notes:{},samplePhotoId:''};
    const pm=shareCardPlan(many);
    const um=buildShareCardDataUrl(many,'2026-12-20','plates_glow');
    const cm={width:__lastCanvas.canvas.width,height:__lastCanvas.canvas.height};
    const texts=__lastCanvas.texts.map(t=>t.text);
    const two={id:'two',kind:0,startedAt:1,completedAt:2,durationSeconds:300,sets:sets.slice(0,8),notes:{},samplePhotoId:''};
    const pTwo=shareCardPlan(two);
    const four={id:'four',kind:0,startedAt:1,completedAt:2,durationSeconds:300,sets:sets.slice(0,16),notes:{},samplePhotoId:''};
    const pFour=shareCardPlan(four);
    const six={id:'six',kind:0,startedAt:1,completedAt:2,durationSeconds:300,sets:sets.slice(0,24),notes:{},samplePhotoId:''};
    const pSix=shareCardPlan(six);
    const longSets=[];
    for(let i=0;i<24;i++){
      const id='long_exercise_'+i;
      longSets.push({id:id+'-1',exerciseId:id,name:'超长动作名称测试'+i,muscle:'其他',mode:'raw',w:20+i,r:8});
      longSets.push({id:id+'-2',exerciseId:id,name:'超长动作名称测试'+i,muscle:'其他',mode:'raw',w:25+i,r:10});
    }
    const long={id:'long',kind:1,startedAt:1,completedAt:2,durationSeconds:1800,sets:longSets,notes:{},samplePhotoId:''};
    const pl=shareCardPlan(long);
    const ul=buildShareCardDataUrl(long,'2026-12-20','');
    const cl={width:__lastCanvas.canvas.width,height:__lastCanvas.canvas.height};
    return {
      p1: {height:p1.height,empty:p1.empty,count:p1.exercises.length},
      c1,u1,
      pTwo: {height:pTwo.height,count:pTwo.exercises.length},
      pFour: {height:pFour.height,count:pFour.exercises.length},
      pSix: {height:pSix.height,count:pSix.exercises.length},
      pm:{height:pm.height,empty:pm.empty,count:pm.exercises.length,rows:pm.rows,total:pm.totalExerciseCount,top6:pm.selectedTop6,names:pm.exercises.map(x=>x.name)},
      cm,umValid:um.startsWith('data:image/png;base64,'),
      pl:{height:pl.height,count:pl.exercises.length,total:pl.totalExerciseCount,top6:pl.selectedTop6},
      cl,ulValid:ul.startsWith('data:image/png;base64,'),texts
    };
  })()`);
  assert.equal(result.p1.empty, false);
  assert.equal(result.p1.count, 1);
  assert.equal(result.p1.height, 1074);
  assert.equal(result.c1.width, 900);
  assert.equal(result.c1.height, 1074);
  assert.equal(result.pTwo.height, 1074);
  assert.equal(result.pTwo.count, 2);
  assert.equal(result.pFour.height, 1240);
  assert.equal(result.pFour.count, 4);
  assert.equal(result.pSix.height, 1406);
  assert.equal(result.pSix.count, 6);
  assert.equal(result.pm.empty, false);
  assert.equal(result.pm.count, 6);
  assert.equal(result.pm.total, 12);
  assert.equal(result.pm.top6, true);
  assert.equal(result.pm.height, 1406);
  assert.equal(result.pm.rows, 6);
  assert.deepEqual(result.pm.names, ['卷腹','锤式弯举','坐姿划船','高位下拉','坐姿腿屈伸','罗马尼亚硬拉']);
  assert.equal(result.cm.width, 900);
  assert.equal(result.cm.height, result.pm.height);
  assert.equal(result.umValid, true);
  assert.equal(result.pl.count, 6);
  assert.equal(result.pl.total, 24);
  assert.equal(result.pl.top6, true);
  assert.equal(result.pl.height, 1406);
  assert.equal(result.cl.width, 900);
  assert.equal(result.cl.height, result.pl.height);
  assert.equal(result.ulValid, true);
  const joined = result.texts.join('|');
  for (const name of ['罗马尼亚硬拉','坐姿腿屈伸','高位下拉','坐姿划船','锤式弯举','卷腹']) {
    assert.ok(joined.includes(name), 'poster should include top-6 exercise ' + name);
  }
  assert.ok(joined.includes('共 12 项动作 · 精选 Top 6'));
  assert.ok(joined.includes('53.5 kg × 7.33'), 'top exercise load should be drawn in full');
  assert.ok(!joined.includes('× 6 次'), 'old per-set rows must be absent');
  assert.ok(!joined.includes('单侧'));

  const empty = json(ctx, `(()=>{
    const sess={id:'empty',kind:0,startedAt:1,completedAt:2,durationSeconds:60,sets:[],notes:{},samplePhotoId:''};
    const plan=shareCardPlan(sess);
    buildShareCardDataUrl(sess,'2026-12-20','');
    return {height:plan.height,empty:plan.empty,texts:__lastCanvas.texts.map(t=>t.text)};
  })()`);
  assert.equal(empty.height, 980);
  assert.equal(empty.empty, true);
  assert.ok(empty.texts.some(t => t === '本次训练已完成 · 暂无已完成正式组明细'));
});

test('保留方案 A 推拉腿固定视觉、默认底图、自选照片、保存图片与分享入口', () => {
  const ctx = newCtx();
  const result = json(ctx, `(()=>{
    const base={id:'ui',kind:0,startedAt:1,completedAt:2,durationSeconds:600,sets:[
      {id:'1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8}
    ],notes:{},samplePhotoId:''};
    const focuses=['胸 · 肩前束 · 三头','背 · 肩后束 · 二头','股四头 · 臀腿 · 腘绳肌'];
    const fulls=['推日训练','拉日训练','腿日训练'];
    const sessionsByKind={};
    for(const kind of [0,1,2]){
      const sess={...base,kind};
      const data=buildShareCardV2Data(sess,'2026-12-20','');
      buildShareCardDataUrl(sess,'2026-12-20','');
      const texts=__lastCanvas.texts.map(t=>t.text);
      sessionsByKind[kind]={split:data.split,splitFull:data.splitFull,focus:data.focus,
        hasFocus:texts.includes(focuses[kind]),hasFullFooter:texts.includes('健身记录  ·  '+fulls[kind]+'  ·  菲'),
        hasLegacyCopy:texts.some(t=>/推完收工|拉完收工|腿日幸存|视觉特刊|PUSH|PULL|LEGS|REST|练后海报/.test(t)),
        texts,height:__lastCanvas.canvas.height};
    }
    const photo={...base,samplePhotoId:'plates_glow'};
    const photoData=buildShareCardV2Data(photo,'2026-12-20',photo.samplePhotoId);
    buildShareCardDataUrl(photo,'2026-12-20',photo.samplePhotoId);
    const photoHeight=__lastCanvas.canvas.height;
    const photoTexts=__lastCanvas.texts.map(t=>t.text);
    rec('2026-12-20').sessions.push(base);
    shareState={origin:'history',date:'2026-12-20',sessionId:'ui',dataUrl:'',statusNote:''};
    const defaultHtml=shareCardView();
    rec('2026-12-20').sessions[0].samplePhotoId='plates_glow';
    const photoHtml=shareCardView();
    const bgCalls=__lastCanvas.texts.length;
    return {sessionsByKind,photoData,photoHeight,photoTexts,defaultHtml,photoHtml,bgCalls};
  })()`);
  for (const kind of [0, 1, 2]) {
    const card = result.sessionsByKind[kind];
    assert.equal(card.split, kind);
    assert.equal(card.hasFocus, true);
    assert.equal(card.hasFullFooter, true);
    assert.equal(card.hasLegacyCopy, false, 'old cross-split English/legacy copy removed');
    assert.equal(card.height, 1074);
    const joined = card.texts.join('|');
    for (const label of ['总训练量','正式组数','训练时长','平均组休','动作战绩明细','目标肌群','健身记录','·  菲']) {
      assert.ok(joined.includes(label), 'poster should use Chinese label ' + label);
    }
    for (const legacy of ['TOTAL VOLUME','AVG REST','EDITORIAL POSTER','SESSION','NO.','01 SETS','02 TIME','03 AVG REST','CALIBRATED','平均重量','平均次数','练后海报','练后分享']) {
      assert.ok(!joined.includes(legacy), 'poster must not keep legacy label ' + legacy);
    }
  }
  assert.equal(result.photoData.hasPhoto, true);
  assert.equal(result.photoHeight, 1074);
  const photoJoined = result.photoTexts.join('|');
  assert.ok(photoJoined.includes('目标肌群') && photoJoined.includes('健身记录  ·  推日训练  ·  菲'), 'photo poster keeps anatomy badge and footer');
  assert.ok(!photoJoined.includes('CALIBRATED') && !photoJoined.includes('SAMPLE'));
  assert.ok(result.defaultHtml.includes('id="shareCardImg"'));
  assert.ok(result.defaultHtml.includes('id="saveCardImgBtn"'));
  assert.ok(result.defaultHtml.includes('id="shareCardNativeBtn"'));
  assert.ok(result.defaultHtml.includes('保存图片'));
  assert.ok(result.defaultHtml.includes('分享'));
  assert.ok(result.defaultHtml.includes('选择练后照片'));
  assert.ok(!result.defaultHtml.includes('900 宽') && !result.defaultHtml.includes('Canvas'), 'AC3.5: share DOM hides developer copy');
  assert.ok(result.defaultHtml.includes('正在生成分享卡片'));
  assert.ok(result.photoHtml.includes('更换照片'));
  assert.ok(result.photoHtml.includes('还原默认视觉'));
  assert.ok(result.bgCalls > 0);
});

test('练后收尾个人纪录文案中文化，底层纪录字段与历史明细不改', () => {
  const ctx = newCtx();
  const result = json(ctx, `(()=>{
    const sets=[
      {id:'r1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,pr:'weight'},
      {id:'r2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:10,pr:'reps'}
    ];
    const sess={id:'record-labels',kind:0,startedAt:1,completedAt:2,durationSeconds:600,sets,notes:{},samplePhotoId:''};
    rec('2026-12-20').sessions.push(sess);selected='2026-12-20';
    summaryInfo={date:'2026-12-20',sessionId:sess.id};
    const html=summaryView();
    return {html,prs:sessionMetrics(sess).prs.map(x=>x.pr),setFlags:sets.map(x=>x.pr)};
  })()`);
  assert.deepEqual(result.prs, ['weight', 'reps']);
  assert.deepEqual(result.setFlags, ['weight', 'reps']);
  assert.ok(result.html.includes('本次刷新个人纪录'));
  assert.ok(result.html.includes('最重纪录') && result.html.includes('最多次纪录'));
  assert.ok(!result.html.includes('PR 最重') && !result.html.includes('刷新 PR'));
});

test('时长口径：闲置草稿与结束拖延不污染统计，收尾和方向 C Canvas 共用活动时长', () => {
  const ctx = newCtx();
  const result = json(ctx, `(()=>{
    const base=Date.UTC(2026,11,21,10,0,0);
    const first=base+90*60*1000,second=first+20*60*1000,third=second+30*60*1000;
    const mk=(id,loggedAt,restSec)=>({id,exerciseId:'selector_lat_pulldown',name:'插销高位下拉',muscle:'背',mode:'raw',w:40,r:10,loggedAt,
      rest:{startedAt:loggedAt,plannedSeconds:restSec,addedSeconds:0,actualSeconds:restSec,skipped:false,reason:'natural',endedAt:loggedAt+restSec*1000}});
    const sess={id:'stale-idle',kind:1,backfill:false,startedAt:base,completedAt:third+120*60*1000,durationSeconds:12345,sets:[
      mk('s1',first,90),mk('s2',second,90),mk('s3',third,60)
    ],notes:{},samplePhotoId:''};
    const sm=sessionMetrics(sess),cm=shareCardMetrics(sess);
    buildShareCardDataUrl(sess,'2026-12-21','');
    const texts=__lastCanvas.texts.map(t=>t.text);
    rec('2026-12-21').sessions.push(sess);selected='2026-12-21';
    summaryInfo={date:'2026-12-21',sessionId:'stale-idle'};
    const summaryHtml=summaryView();
    return {sm:sm.durationSeconds,cm:cm.durationSeconds,helper:sessionDurationSeconds(sess),stored:sess.durationSeconds,texts,summaryHtml};
  })()`);
  assert.equal(result.sm, 3060);
  assert.equal(result.cm, 3060);
  assert.equal(result.helper, 3060);
  assert.equal(result.stored, 12345, '读取旧记录时长不能改写原记录字段');
  assert.ok(result.texts.includes('51 分钟'), 'Canvas TIME must use the active set-to-rest span');
  assert.ok(!result.texts.join('|').includes('3小时'), 'stale idle tail must not leak into poster time');
  assert.ok(result.summaryHtml.includes('51 分钟'), 'post-workout summary and poster must use one duration');
});

test('完整流程与离线重开：开练、记组、切页、后台恢复、结束只记活动时长', () => {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  useBlankSpace(ctx);
  const t0 = json(ctx, `dateObj(today()).getTime()+12*3600000`);
  const t1 = t0 + 90 * 60000;
  const t2 = t1 + 30 * 60000;
  const t3 = t2 + 20 * 60000;
  run(ctx, `
    globalThis.__fakeNow=${t0};Date.now=()=>globalThis.__fakeNow;
    newDraft(0,today(),false);
    page='home';render();page='train';
    globalThis.__fakeNow=${t1};lock=0;handle('log');
  `);
  assert.ok(storage.getItem('training.journal.private-preview'), 'draft should be saved locally');

  const reopened = createApp(storage);
  vm.runInContext(`globalThis.__fakeNow=${t2};Date.now=()=>globalThis.__fakeNow;`, reopened);
  const afterReopen = json(reopened, `(()=>{
    let d=S().draft;
    return {hasDraft:!!d,startedAt:d?.startedAt,entries:d?recorded(d).length:0,firstLoggedAt:d?recorded(d)[0]?.loggedAt:null,page};
  })()`);
  assert.equal(afterReopen.hasDraft, true);
  assert.equal(afterReopen.startedAt, t0);
  assert.equal(afterReopen.entries, 1);
  assert.equal(afterReopen.firstLoggedAt, t1);

  run(reopened, `
    lock=0;handle('log');
    globalThis.__fakeNow=${t3};Date.now=()=>globalThis.__fakeNow;
    let d=S().draft;settle(d);endRest(d,'finish');complete(d.k,recorded(d),d.date,d.backfill);
  `);
  const done = json(reopened, `(()=>{
    let d=today(),sess=S().days[d].sessions.at(-1);
    const sm=sessionMetrics(sess),cm=shareCardMetrics(sess);
    buildShareCardDataUrl(sess,d,'');
    return {sets:sess.sets.length,durationSeconds:sess.durationSeconds,metrics:sm.durationSeconds,card:cm.durationSeconds,startedAt:sess.startedAt,
      texts:__lastCanvas.texts.map(t=>t.text),wedges:!!S().draft,elapsedKey:d};
  })()`);
  assert.equal(done.wedges, false);
  assert.equal(done.sets, 2);
  assert.equal(done.durationSeconds, 1890, 'first set to last set rest end = 30m + 90s');
  assert.equal(done.metrics, 1890);
  assert.equal(done.card, 1890);
  assert.equal(done.startedAt, t0, 'startedAt stays the draft sync identity');
  assert.ok(done.texts.includes('32 分钟'), 'reopened session poster must keep active duration after offline restore');
});

test('同日多场按选中场次精确查找，缺失场次 id 不落到最后一场', () => {
  const ctx = newCtx();
  const result = json(ctx, `(()=>{
    const date='2026-12-21',base=Date.UTC(2026,11,21,9,0,0);
    const mk=(id,loggedAt,restSec)=>({id,exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt,
      rest:{startedAt:loggedAt,plannedSeconds:restSec,addedSeconds:0,actualSeconds:restSec,skipped:false,reason:'natural',endedAt:loggedAt+restSec*1000}});
    const a={id:'same-a',kind:1,backfill:false,startedAt:base,completedAt:base+60*60000,durationSeconds:9999,
      sets:[mk('a1',base+10*60000,90),mk('a2',base+20*60000,60)],notes:{},samplePhotoId:''};
    const b={id:'same-b',kind:1,backfill:false,startedAt:base+60*60000,completedAt:base+120*60000,durationSeconds:8888,
      sets:[mk('b1',base+60*60000,90),mk('b2',base+90*60000,60)],notes:{},samplePhotoId:''};
    rec(date).sessions.push(a,b);selected=date;
    const fa=findSession(date,'same-a'),fb=findSession(date,'same-b'),fallback=findSession(date);
    const missing=findSession(date,'missing-id');
    page='history';shareState=null;openShareCard('history',date,'missing-id');
    const stale={page,share:!!shareState};
    summaryInfo={date,sessionId:'same-a'};
    const summaryHtml=summaryView();
    openShareCard('history',date,'same-a');
    const chosen=findSession(shareState.date,shareState.sessionId);
    buildShareCardDataUrl(chosen,shareState.date,'');
    const texts=__lastCanvas.texts.map(t=>t.text);
    return {fa:fa?.id,fb:fb?.id,fallback:fallback?.id,missingNull:missing===null,stale,shareId:shareState?.sessionId,chosen:chosen?.id,
      aDur:sessionMetrics(a).durationSeconds,bDur:sessionMetrics(b).durationSeconds,texts,summaryHtml};
  })()`);
  assert.equal(result.fa, 'same-a');
  assert.equal(result.fb, 'same-b');
  assert.equal(result.fallback, 'same-b');
  assert.equal(result.missingNull, true);
  assert.deepEqual(result.stale, { page: 'history', share: false });
  assert.equal(result.shareId, 'same-a');
  assert.equal(result.chosen, 'same-a');
  assert.equal(result.aDur, 660);
  assert.equal(result.bDur, 1860);
  assert.ok(result.texts.includes('11 分钟'));
  assert.ok(!result.texts.includes('31 分钟'), 'selected earlier session must not borrow the later session duration');
  assert.ok(result.summaryHtml.includes('11 分钟'));
});

test('补录、缺失时长、旧版数据与取整单位行为一致', () => {
  const ctx = newCtx();
  const result = json(ctx, `(()=>{
    const base=Date.UTC(2026,11,21,11,0,0);
    const mkSet=(id,t)=>({id,exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:t});
    const backfillNew={id:'bf-new',kind:0,backfill:true,startedAt:base,completedAt:base+180000,durationSeconds:0,
      sets:[mkSet('b1',base),mkSet('b2',base+60000),mkSet('b3',base+180000)],notes:{},samplePhotoId:''};
    const backfillLegacy={id:'bf-old',kind:0,backfill:true,startedAt:base,completedAt:base+180000,durationSeconds:900,
      sets:[mkSet('o1',base),mkSet('o2',base+180000)],notes:{},samplePhotoId:''};
    const missingFromStamps={id:'miss-stamps',kind:0,startedAt:base,completedAt:base+1500000,sets:[],notes:{},samplePhotoId:''};
    const missingFromSets={id:'miss-sets',kind:0,startedAt:base,completedAt:base+900000,sets:[mkSet('m1',base+300000),mkSet('m2',base+900000)],notes:{},samplePhotoId:''};
    const legacyString={id:'legacy-str',kind:0,startedAt:base,completedAt:base+1,durationSeconds:'600',sets:[],notes:{},samplePhotoId:''};
    const legacyFloat={id:'legacy-float',kind:0,startedAt:base,completedAt:base+1,durationSeconds:89.6,sets:[],notes:{},samplePhotoId:''};
    const legacyBad={id:'legacy-bad',kind:0,startedAt:base,completedAt:base+420000,durationSeconds:'oops',sets:[],notes:{},samplePhotoId:''};
    const oldStale={id:'old-stale',kind:2,startedAt:base,completedAt:base+72*3600000,durationSeconds:259200,
      sets:[mkSet('u1',base+33*3600000),mkSet('u2',base+33*3600000+55*60000)],notes:{},samplePhotoId:''};
    const singleSetNoRest={id:'single-old',kind:0,startedAt:base,completedAt:base+300000,durationSeconds:0,sets:[mkSet('one',base+60000)],notes:{},samplePhotoId:''};
    buildShareCardDataUrl(backfillNew,'2026-12-21','');
    const bfTexts=__lastCanvas.texts.map(t=>t.text);
    buildShareCardDataUrl(oldStale,'2026-12-21','');
    const oldTexts=__lastCanvas.texts.map(t=>t.text);
    const formats=[0,0.4,59,59.6,60,89,90,3599,3600,3660,9000].map(v=>[v,formatDuration(v)]);
    const d0='2026-12-20',d1='2026-12-21';
    rec(d0).sessions.push({id:'prev',kind:0,backfill:false,startedAt:base-86400000,completedAt:base-86400000+1800000,durationSeconds:1500,
      sets:[mkSet('p1',base-86400000+60000),mkSet('p2',base-86400000+1560000)],notes:{},samplePhotoId:''});
    rec(d1).sessions.push(backfillNew);
    summaryInfo={date:d1,sessionId:'bf-new'};
    const bfSummary=summaryView();
    return {
      durations:{bfNew:sessionDurationSeconds(backfillNew),bfOld:sessionDurationSeconds(backfillLegacy),s1:sessionDurationSeconds(missingFromStamps),
        s2:sessionDurationSeconds(missingFromSets),str:sessionDurationSeconds(legacyString),flt:sessionDurationSeconds(legacyFloat),
        bad:sessionDurationSeconds(legacyBad),old:sessionDurationSeconds(oldStale),single:sessionDurationSeconds(singleSetNoRest)},
      metrics:{bf:sessionMetrics(backfillNew).durationSeconds,old:sessionMetrics(oldStale).durationSeconds},
      bfTexts,oldTexts,formats,bfSummary
    };
  })()`);
  assert.equal(result.durations.bfNew, 0, 'new backfill must not fabricate duration from data-entry time');
  assert.equal(result.durations.bfOld, 900, 'legacy backfill with an explicit stored duration remains readable');
  assert.equal(result.durations.s1, 1500);
  assert.equal(result.durations.s2, 600);
  assert.equal(result.durations.str, 600);
  assert.equal(result.durations.flt, 90);
  assert.equal(result.durations.bad, 420);
  assert.equal(result.durations.old, 3300, 'legacy stale wall-clock record falls back to active set span');
  assert.equal(result.durations.single, 240, 'single set without rest metadata may use completion time');
  assert.equal(result.metrics.bf, 0);
  assert.equal(result.metrics.old, 3300);
  assert.ok(result.bfTexts.includes('—'), 'backfill poster should show missing duration rather than entry time');
  assert.ok(result.oldTexts.includes('55 分钟'));
  assert.ok(result.bfSummary.includes('本次未记时长'));
  const expectedFormats = new Map([[0, '—'], [0.4, '—'], [59, '59 秒'], [59.6, '1 分钟'], [60, '1 分钟'], [89, '1 分钟'], [90, '2 分钟'], [3599, '1小时'], [3600, '1小时'], [3660, '1小时1分'], [9000, '2小时30分']]);
  for (const [value, text] of result.formats) assert.equal(text, expectedFormats.get(value), 'formatDuration(' + value + ')');
});

test('结合最后正式组结束确认：开练前闲置与确认后等待均不计入分享时长，同日多场选中正确场次', () => {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  useBlankSpace(ctx);
  const base = json(ctx, `dateObj(today()).getTime()+10*3600000`);
  const result = json(ctx, `(()=>{
    globalThis.__fakeNow=${base};Date.now=()=>globalThis.__fakeNow;
    let rows=planRows().slice(0,2).map(r=>r.slice());
    rows.forEach(r=>r[2]=1);
    rows.forEach((row,i)=>{let p=preferences(row[4]);p.seconds=i?90:60;p.warmupSeconds=5;});
    S().plans[0]=rows;saveLocalOnly();
    newDraft(0,today(),false);handle('skipWarmup');
    // Idle 2 hours after starting the draft before the first formal set.
    globalThis.__fakeNow+=120*60*1000;lock=0;handle('log');
    // Skip between-exercise rest after 30 seconds and log the final pending formal set.
    globalThis.__fakeNow+=30*1000;handle('skip');
    lock=0;handle('log');
    let d=S().draft;
    const prompt={open:$('#dlg').open,restKind:d.restKind||null,flag:d.allDonePrompted===true,sets:recorded(d).length,sessions:sessions(today()).length};
    // Leave the finish confirmation open for 3 hours before confirming.
    globalThis.__fakeNow+=180*60*1000;handle('done');
    const sess=S().days[today()].sessions.at(-1),sessId=sess.id;
    const sm=sessionMetrics(sess),cm=shareCardMetrics(sess);
    buildShareCardDataUrl(sess,today(),'');
    const texts=__lastCanvas.texts.map(t=>t.text);
    summaryInfo={date:today(),sessionId:sessId};
    const summaryHtml=summaryView();
    // Add a later same-day session and open the earlier finished session's share card explicitly.
    const laterAt=Date.now()+3600000;
    rec(today()).sessions.push({id:'later-share-session',kind:0,backfill:false,startedAt:laterAt,completedAt:laterAt+600000,durationSeconds:600,
      sets:[{id:'later-1',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:50,r:8,loggedAt:laterAt+60000,
        rest:{startedAt:laterAt+60000,plannedSeconds:90,addedSeconds:0,actualSeconds:90,skipped:false,reason:'natural',endedAt:laterAt+150000}},
        {id:'later-2',exerciseId:'barbell_bench_press',name:'卧推',muscle:'胸',mode:'raw',w:50,r:8,loggedAt:laterAt+300000,
        rest:{startedAt:laterAt+300000,plannedSeconds:90,addedSeconds:0,actualSeconds:90,skipped:false,reason:'natural',endedAt:laterAt+390000}}],
      notes:{},samplePhotoId:''});
    openShareCard('history',today(),sessId);
    const chosen=findSession(shareState.date,shareState.sessionId);
    return {prompt,sessId,startedAt:sess.startedAt,firstLoggedAt:sess.sets[0].loggedAt,lastLoggedAt:sess.sets.at(-1).loggedAt,
      completedAt:sess.completedAt,stored:sess.durationSeconds,sm:sm.durationSeconds,cm:cm.durationSeconds,texts,summaryHtml,
      shareId:shareState.sessionId,chosenId:chosen?.id,chosenDuration:chosen?shareCardMetrics(chosen).durationSeconds:null,
      dayOrder:sessions(today()).map(s=>s.id),dayCount:sessions(today()).length};
  })()`);
  assert.deepEqual(result.prompt, { open: true, restKind: null, flag: true, sets: 2, sessions: 0 });
  assert.equal(result.startedAt, base);
  assert.equal(result.firstLoggedAt - result.startedAt, 120 * 60 * 1000, 'draft was idle two hours before the first set');
  assert.equal(result.completedAt - result.lastLoggedAt, 180 * 60 * 1000, 'confirmation was confirmed three hours after the final set');
  assert.equal(result.stored, 120, 'stored duration covers active 30s between-rest + 90s final rest only');
  assert.equal(result.sm, 120);
  assert.equal(result.cm, 120);
  assert.ok(result.texts.includes('2 分钟'), 'real share canvas draws active duration, not idle or confirmation wait');
  assert.ok(!result.texts.join('|').includes('5小时') && !result.texts.join('|').includes('3小时'), 'poster must not include pre-workout idle or post-prompt wait');
  assert.ok(result.summaryHtml.includes('2 分钟'), 'post-workout summary uses the same active duration');
  assert.equal(result.shareId, result.sessId);
  assert.equal(result.chosenId, result.sessId);
  assert.equal(result.chosenDuration, 120);
  assert.deepEqual(result.dayOrder, [result.sessId, 'later-share-session']);
  assert.equal(result.dayCount, 2);
});

let passed = 0;
for (const [name, fn] of tests) {
  try {
    fn();
    passed++;
    console.log('ok - ' + name);
  } catch (err) {
    console.error('not ok - ' + name);
    throw err;
  }
}
console.log(`\n${passed}/${tests.length} share card tests passed`);

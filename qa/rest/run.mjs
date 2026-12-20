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
    element(selector) { return getElement(selector); },
    dispatch(type, event) {
      for (const fn of (listeners.get(type) || [])) fn(event);
    },
    submit(targetId, dataset = {}) {
      const target = { id: targetId, dataset };
      this.dispatch('submit', { target, preventDefault() {} });
    }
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

function setFormValues(app, values) {
  for (const [selector, value] of Object.entries(values)) app.element(selector).value = String(value);
}

function submitTargetForm(app, slot, row, values) {
  vm.runInContext(`page='home';editScope='today';S().draft=null;`, app.ctx);
  app.element('#editMoveName').value = row[0];
  app.element('#groups').value = String(row[2]);
  app.element('#reps').value = String(row[3]);
  setFormValues(app, values);
  run(app, `targetForm(${JSON.stringify(slot)})`);
  app.submit('targetForm', { slot: String(slot), id: String(row[4]) });
}

function submitCustomForm(app, values, direct = true) {
  run(app, `customForm(${direct})`);
  setFormValues(app, values);
  app.submit('customForm', { direct: String(direct) });
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('添加或编辑动作时可选设置组间休息，按动作独立保存，留空沿用默认', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const ctx = app.ctx;

  // 编辑已有动作：表单有可选休息字段，初始未设置时为空并显示默认提示
  const rows = json(app, `(()=>{listScope();return planRows().map(r=>r)})()`);
  const bench = rows[0], incline = rows[1];
  run(app, `targetForm(${JSON.stringify(bench[5])})`);
  const formHtml = app.element('#dlg').innerHTML;
  assert.ok(formHtml.includes('planRestSeconds') && formHtml.includes('正式组间休息'));
  assert.ok(formHtml.includes('planWarmupRestSeconds') && formHtml.includes('热身后休息'));
  assert.ok(formHtml.includes('placeholder="默认 90"') && formHtml.includes('placeholder="默认 45"'));
  assert.equal(app.element('#planRestSeconds').value, '');
  assert.equal(app.element('#planWarmupRestSeconds').value, '');

  submitTargetForm(app, bench[5], bench, { '#planRestSeconds': '60', '#planWarmupRestSeconds': '30' });
  let saved = json(app, `(()=>({a:S().preferences[${JSON.stringify(bench[4])}],b:S().preferences[${JSON.stringify(incline[4])}]}))()`);
  assert.equal(saved.a.seconds, 60);
  assert.equal(saved.a.warmupSeconds, 30);
  assert.ok(!saved.b || saved.b.seconds == null, 'other exercise remains unset');
  assert.equal(json(app, `restSecondsFor(${JSON.stringify(bench[4])},false)`), 60);
  assert.equal(json(app, `restSecondsFor(${JSON.stringify(bench[4])},true)`), 30);
  assert.equal(json(app, `restSecondsFor(${JSON.stringify(incline[4])},false)`), 90);
  assert.equal(json(app, `restSecondsFor(${JSON.stringify(incline[4])},true)`), 45);

  // 第二个动作单独保存不同休息，不影响第一个
  submitTargetForm(app, incline[5], incline, { '#planRestSeconds': '120', '#planWarmupRestSeconds': '' });
  saved = json(app, `(()=>({a:S().preferences[${JSON.stringify(bench[4])}],b:S().preferences[${JSON.stringify(incline[4])}]}))()`);
  assert.equal(saved.a.seconds, 60);
  assert.equal(saved.a.warmupSeconds, 30);
  assert.equal(saved.b.seconds, 120);
  assert.ok(saved.b.warmupSeconds == null, 'blank warmup rest stays unset instead of copying another exercise');
  assert.equal(json(app, `restSecondsFor(${JSON.stringify(incline[4])},true)`), 45);

  // 重新打开编辑表单显示已存值；清空后恢复继承默认
  run(app, `targetForm(${JSON.stringify(bench[5])})`);
  const reopenedHtml = app.element('#dlg').innerHTML;
  assert.ok(reopenedHtml.includes('id="planRestSeconds" type="number" value="60"'));
  assert.ok(reopenedHtml.includes('id="planWarmupRestSeconds" type="number" value="30"'));
  submitTargetForm(app, bench[5], bench, { '#planRestSeconds': '', '#planWarmupRestSeconds': '45' });
  assert.equal(json(app, `restSecondsFor(${JSON.stringify(bench[4])},false)`), 90);
  assert.equal(json(app, `restSecondsFor(${JSON.stringify(bench[4])},true)`), 45);

  // 添加自定义动作时同样可设置
  submitCustomForm(app, {
    '#customName': '测试绳索动作', '#aliases': '测试', '#customMuscle': '背', '#customGear': '绳索',
    '#customRestSeconds': '75', '#customWarmupRestSeconds': '25'
  }, true);
  const customInfo = json(app, `(()=>{
    let c=S().custom.find(x=>x.name==='测试绳索动作');
    let inPlan=planRows().some(r=>r[4]===c.id);
    return {id:c.id,inPlan,p:S().preferences[c.id],formal:restSecondsFor(c.id,false),warm:restSecondsFor(c.id,true)};
  })()`);
  assert.equal(customInfo.inPlan, true);
  assert.equal(customInfo.p.seconds, 75);
  assert.equal(customInfo.p.warmupSeconds, 25);
  assert.equal(customInfo.formal, 75);
  assert.equal(customInfo.warm, 25);

  // 非法值不保存
  submitTargetForm(app, bench[5], bench, { '#planRestSeconds': '0', '#planWarmupRestSeconds': '30' });
  assert.equal(json(app, `restSecondsFor(${JSON.stringify(bench[4])},false)`), 90, 'invalid rest input must not overwrite saved value');
  // 清空自定义动作的休息设置后走默认
  run(app, `(()=>{let c=S().custom.find(x=>x.name==='测试绳索动作');let p=preferences(c.id);applyRestPrefs(p,'','');return true})()`);
  assert.equal(json(app, `(()=>{let c=S().custom.find(x=>x.name==='测试绳索动作');return restSecondsFor(c.id,false)})()`), 90);
});

test('完成组后按刚完成动作开始倒计时，两个动作与热身独立，切换动作保留计时且可跳过', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = json(app, `(()=>{listScope();return planRows().map(r=>r)})()`);
  const bench = rows[0], incline = rows[1];
  submitTargetForm(app, bench[5], bench, { '#planRestSeconds': '60', '#planWarmupRestSeconds': '30' });
  submitTargetForm(app, incline[5], incline, { '#planRestSeconds': '120', '#planWarmupRestSeconds': '' });
  run(app, `newDraft(0,today(),false);`);

  // 首动作热身：30 秒
  run(app, `
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    r.w=20;r.r=10;r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');
  `);
  let state = json(app, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),warm=rows.find(x=>x.warmup),entry=d.entries[row[5]].find(s=>s.warmup);
    return {planned:warm&&entry.rest.plannedSeconds,deadlineDelta:d.deadline-entry.rest.startedAt,activeId:d.activeSet,setId:entry.id,current:d.currentSlot,slot:row[5]};
  })()`);
  assert.equal(state.planned, 30);
  assert.equal(state.deadlineDelta, 30000);
  assert.equal(state.activeId, state.setId);

  // 跳过热身休息 -> 结束计时
  run(app, `settle(S().draft);handle('skip');`);
  let skipped = json(app, `(()=>{
    let d=S().draft,row=d.ex[0],entry=d.entries[row[5]].find(s=>s.warmup);
    return {deadline:d.deadline,active:d.activeSet,reason:entry.rest.reason,skipped:entry.rest.skipped,actual:entry.rest.actualSeconds};
  })()`);
  assert.equal(skipped.deadline, 0);
  assert.equal(skipped.active, null);
  assert.equal(skipped.reason, 'skip');
  assert.equal(skipped.skipped, true);
  assert.ok(skipped.actual >= 0);

  // 首动作正式组：60 秒；随后切到第二个动作，计时保留
  run(app, `
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    r.w=40;r.r=8;r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');
  `);
  const beforeSwitch = json(app, `(()=>{
    let d=S().draft,row=d.ex[0],entry=d.entries[row[5]].find(s=>!s.warmup);
    return {deadline:d.deadline,active:d.activeSet,setId:entry.id,planned:entry.rest.plannedSeconds,slot0:row[5],slot1:d.ex[1][5],startedAt:entry.rest.startedAt};
  })()`);
  assert.equal(beforeSwitch.planned, 60);
  run(app, `handle('next');`);
  let afterSwitch = json(app, `(()=>{
    let d=S().draft;
    return {deadline:d.deadline,active:d.activeSet,current:d.currentSlot,activeStill:activeRest(d)?.id};
  })()`);
  assert.equal(afterSwitch.current, beforeSwitch.slot1);
  assert.equal(afterSwitch.deadline, beforeSwitch.deadline);
  assert.equal(afterSwitch.active, beforeSwitch.active);
  assert.equal(afterSwitch.activeStill, beforeSwitch.setId);
  // 浮动休息条仍可跳过
  assert.equal(json(app, `train().includes('floatRestBar')&&train().includes('跳过')`), true);
  run(app, `handle('skip');`);
  assert.equal(json(app, `S().draft.deadline`), 0);

  // 第二个动作没有预置热身，直接记正式组：120 秒
  run(app, `
    let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    r.w=20;r.r=10;r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');
  `);
  const bFormal = json(app, `(()=>{
    let d=S().draft,row=d.ex[currentIndex(d)],entry=d.entries[row[5]].find(s=>!s.warmup);
    return {planned:entry.rest.plannedSeconds,setId:entry.id,deadline:d.deadline};
  })()`);
  assert.equal(bFormal.planned, 120);

  // 回到第一个动作记录下一组：完成组后按当前（第一）动作 60 秒重新开始，旧的第二动作计时以提前记组结束
  run(app, `handle('prev');`);
  run(app, `
    let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    r.w=45;r.r=6;r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');
  `);
  const crossCompleted = json(app, `(()=>{
    let d=S().draft,row=d.ex[currentIndex(d)],curSet=d.entries[row[5]].at(-1),bSet=d.entries[d.ex[1][5]].find(s=>!s.warmup);
    return {planned:curSet.rest.plannedSeconds,active:d.activeSet,curId:curSet.id,bReason:bSet.rest.reason,deadlineDelta:d.deadline-curSet.rest.startedAt};
  })()`);
  assert.equal(crossCompleted.planned, 60);
  assert.equal(crossCompleted.active, crossCompleted.curId);
  assert.equal(crossCompleted.bReason, 'next');
  assert.equal(crossCompleted.deadlineDelta, 60000);
});

test('编辑已记录旧组保留已开始的计时，另一动作计时运行中也不被中断，跳过仍有效', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = json(app, `(()=>{listScope();return planRows().map(r=>r)})()`);
  const bench = rows[0], incline = rows[1];
  submitTargetForm(app, bench[5], bench, { '#planRestSeconds': '60', '#planWarmupRestSeconds': '30' });
  submitTargetForm(app, incline[5], incline, { '#planRestSeconds': '120', '#planWarmupRestSeconds': '45' });
  run(app, `newDraft(0,today(),false);`);
  // 第一动作：跳过默认热身、记正式组 -> 60 秒计时
  run(app, `handle('skipWarmup');`);
  run(app, `
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    r.w=50;r.r=8;r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');
  `);
  const timing = json(app, `(()=>{
    let d=S().draft,row=d.ex[0],entries=d.entries[row[5]],set=entries[entries.length-1];
    return {deadline:d.deadline,activeSet:d.activeSet,setId:set.id,startedAt:set.rest.startedAt,planned:set.rest.plannedSeconds,row0Slot:row[5],row1Slot:d.ex[1][5],rowCount:ensureSetRows(d,row).length};
  })()`);
  assert.equal(timing.planned, 60);
  // 选中刚才已完成的第一组（旧组），改重量后更新记录，不重启/不清空计时
  run(app, `handle('selectRow','1');`);
  run(app, `handle('adjust','w+');lock=0;handle('log');`);
  const edited = json(app, `(()=>{
    let d=S().draft,row=d.ex[0],entries=d.entries[row[5]],set=entries.find(s=>s.id===${JSON.stringify(timing.setId)});
    return {deadline:d.deadline,activeSet:d.activeSet,startedAt:set.rest.startedAt,planned:set.rest.plannedSeconds,reason:set.rest.reason,w:set.w,r:set.r};
  })()`);
  assert.equal(edited.deadline, timing.deadline, 'editing logged set must keep running deadline');
  assert.equal(edited.activeSet, timing.activeSet);
  assert.equal(edited.startedAt, timing.startedAt);
  assert.equal(edited.planned, 60);
  assert.equal(edited.reason, null);
  assert.equal(edited.w, 52.5);

  // 跳过仍结束该计时
  run(app, `handle('skip');`);
  assert.equal(json(app, `S().draft.deadline`), 0);
  assert.equal(json(app, `S().draft.entries[S().draft.ex[0][5]].find(s=>s.id===${JSON.stringify(timing.setId)}).rest.reason`), 'skip');

  // 切到第二动作记一组（120 秒计时），再切回第一动作编辑旧组：第二动作的计时保持
  run(app, `handle('next');`);
  run(app, `handle('skipWarmup');`);
  run(app, `
    let d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    r.w=20;r.r=10;r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');
  `);
  const bTiming = json(app, `(()=>{
    let d=S().draft,row=d.ex[currentIndex(d)],entries=d.entries[row[5]],set=entries[entries.length-1];
    return {deadline:d.deadline,activeSet:d.activeSet,setId:set.id,startedAt:set.rest.startedAt,planned:set.rest.plannedSeconds,current:d.currentSlot};
  })()`);
  assert.equal(bTiming.planned, 120);
  run(app, `handle('jump',${JSON.stringify(timing.row0Slot)});`);
  run(app, `handle('selectRow','1');handle('adjust','w-');lock=0;handle('log');`);
  const editedCross = json(app, `(()=>{
    let d=S().draft,row=d.ex[0],entries=d.entries[row[5]],set=entries.find(s=>s.id===${JSON.stringify(timing.setId)});
    let bSet=d.entries[d.ex[1][5]].find(s=>s.id===${JSON.stringify(bTiming.setId)});
    return {deadline:d.deadline,activeSet:d.activeSet,bStarted:bSet.rest.startedAt,bPlanned:bSet.rest.plannedSeconds,bReason:bSet.rest.reason,setW:set.w,current:row[5]};
  })()`);
  assert.equal(editedCross.deadline, bTiming.deadline);
  assert.equal(editedCross.activeSet, bTiming.activeSet);
  assert.equal(editedCross.bStarted, bTiming.startedAt);
  assert.equal(editedCross.bPlanned, 120);
  assert.equal(editedCross.bReason, null);
  assert.equal(editedCross.setW, 50);
  assert.equal(editedCross.current, timing.row0Slot);
  // 当前正在第二动作的计时仍可通过浮动栏跳过
  run(app, `handle('skip');`);
  assert.equal(json(app, `S().draft.deadline`), 0);
  assert.equal(json(app, `(()=>{let d=S().draft;let set=d.entries[d.ex[1][5]].find(s=>s.id===${JSON.stringify(bTiming.setId)});return set.rest.reason})()`), 'skip');
});

test('旧记录与旧休息设置兼容，同步合并保留按动作休息设置与清除后的默认回退', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  // 旧数据：没有 seconds/warmupSeconds 的 preferences 与旧 session rest 记录
  run(app, `
    let dOld=day(-2),at=dateObj(dOld).getTime()+18*3600000;
    rec(dOld).sessions.push({id:'old-rest',kind:0,startedAt:at-1800000,completedAt:at,durationSeconds:1800,
      sets:[{id:'or-1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:at-1700000,
        rest:{startedAt:at-1700000,plannedSeconds:90,addedSeconds:0,actualSeconds:85,skipped:false,reason:'natural',endedAt:at-1615000}}],
      notes:{},samplePhotoId:''});
    S().preferences={barbell_bench_press:{mode:'raw',unit:'kg',level:null,stepKg:2.5,stepLb:5,plateScope:'perSide',pushStyle:'simultaneous',plateUnit:'kg'}};
    saveLocalOnly();
  `);
  const oldCompat = json(app, `(()=>{
    let sess=S().days[day(-2)].sessions[0],set=sess.sets[0];
    return {formal:restSecondsFor('barbell_bench_press',false),warm:restSecondsFor('barbell_bench_press',true),
      rest:set.rest,metrics:sessionMetrics(sess).avgRestSeconds};
  })()`);
  assert.equal(oldCompat.formal, 90);
  assert.equal(oldCompat.warm, 45);
  assert.deepEqual(oldCompat.rest, {startedAt: oldCompat.rest.startedAt, plannedSeconds: 90, addedSeconds: 0, actualSeconds: 85, skipped: false, reason: 'natural', endedAt: oldCompat.rest.endedAt});
  assert.equal(oldCompat.metrics, 85);

  // 同步合并：本地 A=60，远端 B=120 独立保留；旧的无休息字段偏好也不被写坏
  const merged = json(app, `(()=>{
    const base=normalizeSpace(null,false);
    const local=structuredClone(base),remote=structuredClone(base);
    local.preferences={barbell_bench_press:{mode:'raw',unit:'kg',level:null,seconds:60,warmupSeconds:30,stepKg:2.5,stepLb:5,plateScope:'perSide',pushStyle:'simultaneous',plateUnit:'kg'}};
    remote.preferences={incline_dumbbell_press:{mode:'raw',unit:'kg',level:null,seconds:120,warmupSeconds:0,stepKg:2.5,stepLb:5,plateScope:'perSide',pushStyle:'simultaneous',plateUnit:'kg'}};
    local.days[day(-1)]={sessions:[],photos:[],kg:70};
    remote.days[day(-3)]={sessions:[],photos:[],kg:71};
    const out=mergeRealSpaces(local,remote,{localTs:1000,remoteTs:500});
    return {prefs:out.preferences,a:effectiveRestSeconds(out.preferences.barbell_bench_press,false),aw:effectiveRestSeconds(out.preferences.barbell_bench_press,true),
      b:effectiveRestSeconds(out.preferences.incline_dumbbell_press,false),bw:effectiveRestSeconds(out.preferences.incline_dumbbell_press,true),
      c:effectiveRestSeconds(out.preferences.cable_pushdown,false)};
  })()`);
  assert.equal(merged.a, 60);
  assert.equal(merged.aw, 30);
  assert.equal(merged.b, 120);
  assert.equal(merged.bw, 45, 'invalid/zero warmup rest falls back to default');
  assert.equal(merged.c, 90);
  assert.ok(merged.prefs.barbell_bench_press && merged.prefs.incline_dumbbell_press);

  // 清除后的同步：显式 null 在较新一侧覆盖远端旧值，回退默认
  const cleared = json(app, `(()=>{
    const base=normalizeSpace(null,false);
    const local=structuredClone(base),remote=structuredClone(base);
    local.preferences={barbell_bench_press:{mode:'raw',unit:'kg',level:null,seconds:null,warmupSeconds:null,stepKg:2.5,stepLb:5,plateScope:'perSide',pushStyle:'simultaneous',plateUnit:'kg'}};
    remote.preferences={barbell_bench_press:{mode:'raw',unit:'kg',level:null,seconds:60,warmupSeconds:30,stepKg:2.5,stepLb:5,plateScope:'perSide',pushStyle:'simultaneous',plateUnit:'kg'}};
    local.days[day(-1)]={sessions:[],photos:[],kg:70};
    remote.days[day(-3)]={sessions:[],photos:[],kg:71};
    const out=mergeRealSpaces(local,remote,{localTs:2000,remoteTs:1000});
    return {seconds:out.preferences.barbell_bench_press.seconds,warmup:out.preferences.barbell_bench_press.warmupSeconds,
      formal:effectiveRestSeconds(out.preferences.barbell_bench_press,false),warm:effectiveRestSeconds(out.preferences.barbell_bench_press,true)};
  })()`);
  assert.equal(cleared.seconds, null);
  assert.equal(cleared.warmup, null);
  assert.equal(cleared.formal, 90);
  assert.equal(cleared.warm, 45);
});

test('休息设置与计时状态持久化：重开后按动作计时配置保留，旧记录不变', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  useBlankSpace(app);
  const rows = json(app, `(()=>{listScope();return planRows().map(r=>r)})()`);
  submitTargetForm(app, rows[0][5], rows[0], { '#planRestSeconds': '75', '#planWarmupRestSeconds': '35' });
  run(app, `newDraft(0,today(),false);`);
  run(app, `
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    r.w=20;r.r=10;r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');
  `);
  // 重开应用
  const app2 = createApp(storage);
  const reloaded = json(app2, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),entries=d.entries[row[5]],entry=entries[0];
    return {formalPref:S().preferences[${JSON.stringify(rows[0][4])}].seconds,warmPref:S().preferences[${JSON.stringify(rows[0][4])}].warmupSeconds,
      planned:entry.rest.plannedSeconds,deadlineDelta:d.deadline-entry.rest.startedAt,
      active:d.activeSet===entry.id,other:restSecondsFor(${JSON.stringify(rows[1][4])},false)};
  })()`);
  assert.equal(reloaded.formalPref, 75);
  assert.equal(reloaded.warmPref, 35);
  assert.equal(reloaded.planned, 35);
  assert.equal(reloaded.deadlineDelta, 35000);
  assert.equal(reloaded.active, true);
  assert.equal(reloaded.other, 90);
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
console.log(`\n${passed}/${tests.length} rest tests passed`);

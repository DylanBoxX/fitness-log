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
  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  setItem(key, value) {
    this.map.set(String(key), String(value));
  }
  removeItem(key) {
    this.map.delete(String(key));
  }
  snapshot() {
    return Object.fromEntries(this.map.entries());
  }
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
    createElement: (tag) => makeElement(tag),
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

test('首动作：新训练只在首个动作预置 1 组热身，重量次数可编辑，正式组从上次正式组预填', () => {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  useBlankSpace(ctx);
  // 昨天完成一次正式训练（旧数据格式，无 warmup 字段）
  run(ctx, `
    let d1=day(-1),doneAt=dateObj(d1).getTime()+6*3600000;
    rec(d1).sessions.push({id:'old-formal',kind:0,startedAt:doneAt-1800000,completedAt:doneAt,durationSeconds:1800,
      sets:[
        {id:'old-a',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:doneAt-1700000},
        {id:'old-b',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:42.5,r:8,loggedAt:doneAt-1690000},
        {id:'old-c',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:45,r:8,loggedAt:doneAt-1680000},
        {id:'old-d',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:45,r:8,loggedAt:doneAt-1670000},
        {id:'old-e',exerciseId:'incline_dumbbell_press',name:'上斜哑铃卧推',muscle:'胸',mode:'raw',w:20,r:10,loggedAt:doneAt-1660000},
        {id:'old-f',exerciseId:'incline_dumbbell_press',name:'上斜哑铃卧推',muscle:'胸',mode:'raw',w:20,r:10,loggedAt:doneAt-1650000},
        {id:'old-g',exerciseId:'incline_dumbbell_press',name:'上斜哑铃卧推',muscle:'胸',mode:'raw',w:20,r:10,loggedAt:doneAt-1640000}
      ],notes:{},samplePhotoId:''});
    saveLocalOnly();
  `);
  run(ctx, `newDraft(0,today(),false)`);
  const first = json(ctx, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),row2=d.ex[1],rows2=ensureSetRows(d,row2),cur=rows[activeRowIndex(d,row)];
    return {
      exCount:d.ex.length,
      warmupSlotMatches:d.warmupSlot===row[5],
      rows:rows.map(x=>({warmup:!!x.warmup,w:x.w,r:x.r,done:!!x.done})),
      secondWarmups:rows2.filter(x=>x.warmup).length,
      secondCount:rows2.length,
      activeIdx:activeRowIndex(d,row),
      curWarmup:!!cur.warmup,
      curLabel:train().includes('热身组'),
      hasSkipBtn:train().includes('跳过热身')
    };
  })()`);
  assert.equal(first.warmupSlotMatches, true);
  assert.equal(first.rows.length, 5, 'first exercise should have 1 warmup + 4 target working sets');
  assert.equal(first.rows[0].warmup, true);
  assert.equal(first.rows[0].w, 0, 'warmup starts without a previous warmup baseline');
  assert.equal(first.rows[0].r, 8);
  assert.equal(first.rows.slice(1).filter(x => x.warmup).length, 0);
  assert.equal(first.rows[1].w, 40, 'first working set prefilled from last formal set, not warmup');
  assert.equal(first.rows[1].r, 8);
  assert.equal(first.secondWarmups, 0, 'second action must not get a preset warmup');
  assert.equal(first.secondCount, 3);
  assert.equal(first.activeIdx, 0);
  assert.equal(first.curWarmup, true);
  assert.equal(first.curLabel, true);
  assert.equal(first.hasSkipBtn, true);

  // 编辑热身重量与次数
  run(ctx, `handle('adjust','w+');handle('adjust','r+');`);
  const edited = json(ctx, `(()=>{let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);return {w:rows[0].w,r:rows[0].r}})()`);
  assert.equal(edited.w, 2.5);
  assert.equal(edited.r, 9);
});

test('跳过：直接到第1正式组，进度只算正式组，并持久化跳过状态', () => {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  useBlankSpace(ctx);
  run(ctx, `newDraft(0,today(),false);handle('skipWarmup');`);
  const state = json(ctx, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),idx=activeRowIndex(d,row),html=train();
    return {
      idx,curWarmup:!!rows[idx].warmup,warmupSkipped:!!rows[0].skipped,
      cta:html.includes('完成第 1 组')&&!html.includes('完成热身组'),
      progress:html.includes('0/4 组'),
      skippedTag:html.includes('isSkipped'),
      warmupRows:rows.filter(x=>x.warmup).length
    };
  })()`);
  assert.equal(state.idx, 1);
  assert.equal(state.curWarmup, false);
  assert.equal(state.warmupSkipped, true);
  assert.equal(state.cta, true);
  assert.equal(state.progress, true);
  assert.equal(state.skippedTag, true);
  assert.equal(state.warmupRows, 1);

  // 重开应用：同一份 localStorage 恢复，不重复插热身
  const ctx2 = createApp(storage);
  const reloaded = json(ctx2, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),idx=activeRowIndex(d,row);
    return {idx,curWarmup:!!rows[idx].warmup,warmupSkipped:!!rows[0].skipped,warmupRows:rows.filter(x=>x.warmup).length,rows:rows.length};
  })()`);
  assert.equal(reloaded.idx, 1);
  assert.equal(reloaded.curWarmup, false);
  assert.equal(reloaded.warmupSkipped, true);
  assert.equal(reloaded.warmupRows, 1);
  assert.equal(reloaded.rows, 5);

  // 跳过热身并完成一次只含正式组的训练
  run(ctx2, `
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),r=rows[activeRowIndex(d,row)];
    r.w=50;r.r=8;r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');
  `);
  run(ctx2, `handle('done')`);
  const saved = json(ctx2, `(()=>{
    let days=S().days,dt=today(),sess=days[dt].sessions[days[dt].sessions.length-1],m=sessionMetrics(sess);
    return {setCount:sess.sets.length,warmupFlags:sess.sets.map(s=>!!s.warmup),metricSets:m.setCount,metricWarmup:m.warmupSets,volume:m.totalVolume};
  })()`);
  assert.equal(saved.setCount, 1);
  assert.deepEqual(saved.warmupFlags, [false]);
  assert.equal(saved.metricSets, 1);
  assert.equal(saved.metricWarmup, 0);
  assert.equal(saved.volume, 400);
});

test('正式组计数/进度/PR/训练量/上次预填只读正式组，保存的热身历史可看', () => {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  useBlankSpace(ctx);
  // 先完成一次正式基线 40x8 × 4 组
  run(ctx, `
    let d1=day(-1),doneAt=dateObj(d1).getTime()+6*3600000;
    rec(d1).sessions.push({id:'base',kind:0,startedAt:doneAt-1800000,completedAt:doneAt,durationSeconds:1800,
      sets:[
        {id:'base-1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:doneAt-1700000},
        {id:'base-2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:42.5,r:8,loggedAt:doneAt-1690000},
        {id:'base-3',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:45,r:8,loggedAt:doneAt-1680000},
        {id:'base-4',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:47.5,r:8,loggedAt:doneAt-1670000}
      ],notes:{},samplePhotoId:''});
    newDraft(0,today(),false);
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);
    // 热身故意比正式基线重很多：不能刷新 PR，也不能作为正式组预填
    rows[0].w=100;rows[0].r=10;rows[0].touched=true;syncDraftInput(d,row,rows[0]);lock=0;handle('log');
  `);
  const afterWarmup = json(ctx, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),entries=d.entries[row[5]];
    return {
      entries:entries.map(s=>({warmup:!!s.warmup,w:s.w,r:s.r,pr:s.pr})),
      nextW:rows[1].w,nextR:rows[1].r,nextWarmup:!!rows[1].warmup,
      progress:(()=>{d.restCollapsed=true;let h=train();d.restCollapsed=false;return h.includes('0/4 组')&&h.includes('isDone')})(),
      completed:completedExercisesInfo(d).done.length,
      info:completedExercisesInfo(d).pending.find(x=>x.slot===row[5])
    };
  })()`);
  assert.equal(afterWarmup.entries.length, 1);
  assert.equal(afterWarmup.entries[0].warmup, true);
  assert.equal(afterWarmup.entries[0].pr, null, 'warmup must never be a PR');
  assert.equal(afterWarmup.nextW, 40, 'next formal set keeps previous formal prefill, not warmup weight');
  assert.equal(afterWarmup.nextR, 8);
  assert.equal(afterWarmup.nextWarmup, false);
  assert.equal(afterWarmup.progress, true);
  assert.equal(afterWarmup.completed, 0);
  assert.equal(afterWarmup.info.logged, 0);
  assert.equal(afterWarmup.info.totalRows, 4);

  // 记两组正式组（第二组同重多 1 次刷新次数 PR），然后结束训练
  run(ctx, `
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);
    rows[1].w=40;rows[1].r=9;rows[1].touched=true;syncDraftInput(d,row,rows[1]);lock=0;handle('log');
    lock=0;
    let cur=rows[activeRowIndex(d,row)];cur.w=45;cur.r=6;cur.touched=true;syncDraftInput(d,row,cur);handle('log');
    settle(d);complete(0,recorded(d),d.date,d.backfill);
  `);
  const savedInfo = json(ctx, `(()=>{
    let dt=today(),sess=S().days[dt].sessions.at(-1),m=sessionMetrics(sess);
    return {
      totalSets:sess.sets.length,
      sets:sess.sets.map(s=>({warmup:!!s.warmup,w:s.w,r:s.r,pr:s.pr,groupNumber:s.groupNumber})),
      metricSets:m.setCount,metricWarmup:m.warmupSets,metricVolume:m.totalVolume,metricReps:m.totalReps,
      prs:m.prs.map(s=>({warmup:!!s.warmup,w:s.w,r:s.r,pr:s.pr})),
      highlights:m.highlights.map(h=>({sets:h.sets,bestW:h.best?.w})),
      historyHtml:history().includes('warmBadge')||history().includes('热身'),
      summaryHtml:summaryView().includes('热身')
    };
  })()`);
  assert.equal(savedInfo.totalSets, 3);
  assert.equal(savedInfo.sets.filter(s => s.warmup).length, 1);
  assert.equal(savedInfo.sets[0].warmup, true);
  assert.equal(savedInfo.sets.filter(s => !s.warmup).map(s => s.groupNumber).join(','), '1,2');
  assert.equal(savedInfo.metricSets, 2);
  assert.equal(savedInfo.metricWarmup, 1);
  assert.equal(savedInfo.metricVolume, 40 * 9 + 45 * 6);
  assert.equal(savedInfo.metricReps, 15);
  assert.ok(savedInfo.prs.every(x => !x.warmup), 'PR list must not contain warmup');
  assert.ok(savedInfo.prs.some(x => x.w === 40 && x.r === 9 && x.pr === 'reps'));
  assert.equal(savedInfo.highlights[0].sets, 2);
  assert.equal(savedInfo.highlights[0].bestW, 45);
  assert.equal(savedInfo.historyHtml, true);
  assert.equal(savedInfo.summaryHtml, true);

  // 下次同类训练：热身可参考上次热身，但正式组仍只预填上次正式组
  run(ctx, `newDraft(0,today(),false)`);
  const prefill = json(ctx, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);
    let ref=previousSession(d.k,d.date),wref=previousSession(d.k,d.date,null,isWarmupSet);
    return {warmup:{w:rows[0].w,r:rows[0].r,warmup:rows[0].warmup},
      formal:rows.slice(1).map(x=>({w:x.w,r:x.r,warmup:x.warmup})),
      refRows:ref.rows.length,wrefRows:wref.rows.length,
      strip:previousStrip(d.k,d.ex,previousSession(d.k))};
  })()`);
  assert.equal(prefill.refRows, 2, 'previousSession for prefill must only contain formal sets');
  assert.equal(prefill.wrefRows, 1);
  assert.equal(prefill.warmup.w, 100);
  assert.equal(prefill.warmup.r, 10);
  assert.equal(prefill.warmup.warmup, true);
  assert.equal(prefill.formal[0].w, 40);
  assert.equal(prefill.formal[0].r, 9);
  assert.equal(prefill.formal[1].w, 45);
  assert.ok(prefill.strip.includes('2 组'), 'previous strip counts only formal sets');
  assert.ok(prefill.strip.includes('630 kg'), 'previous strip volume counts only formal sets');
});

test('旧训练、旧进行中训练与旧热身标记保持兼容，补录也预置热身', () => {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  // 写入旧版结构：旧训练无 warmup 字段；旧草稿无 warmupSlot 且 setRows 为旧格式
  run(ctx, `
    db.mode='blank';db.blank=normalizeSpace(null,false);db.demo=null;db.guided=true;db.realStarted=true;
    let sp=db.blank,d1=day(-1),doneAt=dateObj(d1).getTime()+6*3600000;
    let dOld=day(-4),oldDone=dateObj(dOld).getTime()+6*3600000;
    sp.days[dOld]={sessions:[
      {id:'old-older',kind:0,startedAt:oldDone-1800000,completedAt:oldDone,durationSeconds:1800,
       sets:[{id:'old-older-1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:42.5,r:8,loggedAt:oldDone-1700000}],notes:{},samplePhotoId:''}
    ],photos:[]};
    sp.days[d1]={sessions:[
      {id:'old-1',kind:0,startedAt:doneAt-1800000,completedAt:doneAt,durationSeconds:1800,
       sets:[
         {id:'old-1-1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:doneAt-1700000},
         {id:'old-1-2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:45,r:6,loggedAt:doneAt-1600000}
       ],notes:{},samplePhotoId:''},
      {id:'old-manual-warm',kind:0,startedAt:doneAt+100000,completedAt:doneAt+200000,durationSeconds:800,
       sets:[
         {id:'old-mw-1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:100,r:10,warmup:true,loggedAt:doneAt+120000},
         {id:'old-mw-2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:42.5,r:8,loggedAt:doneAt+150000}
       ],notes:{},samplePhotoId:''}
    ],photos:[]};
    let rows=structuredClone(sp.plans[0]);
    let slot0=rows[0][5];
    sp.draft={k:0,date:today(),backfill:false,startedAt:Date.now(),ex:rows,currentSlot:slot0,
      entries:{[slot0]:[]},inputs:{[slot0]:inputFor(rows[0])},setRows:{},activeRowIdx:{[slot0]:0},
      exNotes:{},archived:[],deadline:0,activeSet:null,restCollapsed:false,undo:null};
    delete sp.draft.warmupSlot;
    saveLocalOnly();
  `);
  // 旧草稿在更新后继续：不补造热身、不破坏旧行
  const oldDraft = json(ctx, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);
    return {hasWarmupSlot:Object.prototype.hasOwnProperty.call(d,'warmupSlot'),
      warmups:rows.filter(x=>x.warmup).length,rows:rows.length,activeWarmup:!!rows[activeRowIndex(d,row)].warmup,
      metricsOld:(()=>{let s=sessionMetrics(S().days[day(-1)].sessions[0]);return {sets:s.setCount,volume:s.totalVolume,warmup:s.warmupSets}})(),
      metricsManual:(()=>{let s=sessionMetrics(S().days[day(-1)].sessions[1]);return {sets:s.setCount,volume:s.totalVolume,warmup:s.warmupSets}})(),
      prev:(()=>{let p=previousSession(0);return {rows:p.rows.length,w:p.rows[0].w}})()
    };
  })()`);
  assert.equal(oldDraft.hasWarmupSlot, false);
  assert.equal(oldDraft.warmups, 0, 'old in-progress draft must not gain a warmup row');
  assert.equal(oldDraft.rows, 4);
  assert.equal(oldDraft.activeWarmup, false);
  assert.deepEqual(oldDraft.metricsOld, { sets: 2, volume: 590, warmup: 0 });
  assert.deepEqual(oldDraft.metricsManual, { sets: 1, volume: 340, warmup: 1 });
  assert.deepEqual(oldDraft.prev, { rows: 1, w: 42.5 });

  // 放弃旧草稿后新开训练，以及补录到过去日期，均只在首动作预置 1 组热身
  run(ctx, `S().draft=null;save();newDraft(0,day(-2),true);`);
  const backfill = json(ctx, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);
    return {backfill:d.backfill,date:d.date,warmupSlotMatches:d.warmupSlot===row[5],
      warmups:rows.filter(x=>x.warmup).length,formalW:rows[1].w,formalR:rows[1].r,dateOk:d.date===day(-2)};
  })()`);
  assert.equal(backfill.backfill, true);
  assert.equal(backfill.dateOk, true);
  assert.equal(backfill.warmupSlotMatches, true);
  assert.equal(backfill.warmups, 1);
  assert.equal(backfill.formalW, 42.5, 'backfill prefills from last formal before that date, skipping warmup');
  assert.equal(backfill.formalR, 8);

  // 补录完成并持久化，历史可看热身
  run(ctx, `
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);
    rows[0].w=20;rows[0].r=10;rows[0].touched=true;syncDraftInput(d,row,rows[0]);lock=0;handle('log');
    lock=0;
    let cur=rows[activeRowIndex(d,row)];cur.w=50;cur.r=8;cur.touched=true;syncDraftInput(d,row,cur);handle('log');
    settle(d);complete(0,recorded(d),d.date,d.backfill);
  `);
  const ctx2 = createApp(storage);
  const persistedBackfill = json(ctx2, `(()=>{
    let d=S().draft,dt=day(-2),sess=S().days[dt].sessions.at(-1),m=sessionMetrics(sess);
    return {draft:!!d,backfill:sess.backfill,flags:sess.sets.map(s=>!!s.warmup),setCount:m.setCount,warmupSets:m.warmupSets,volume:m.totalVolume,
      historyHasWarm:(()=>{selected=dt;return history().includes('热身')})()};
  })()`);
  assert.equal(persistedBackfill.draft, false);
  assert.equal(persistedBackfill.backfill, true);
  assert.deepEqual(persistedBackfill.flags, [true, false]);
  assert.equal(persistedBackfill.setCount, 1);
  assert.equal(persistedBackfill.warmupSets, 1);
  assert.equal(persistedBackfill.volume, 400);
  assert.equal(persistedBackfill.historyHasWarm, true);
});

test('同步合并兼容：旧数据、热身训练与进行中草稿不丢数据、不丢热身状态', () => {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  useBlankSpace(ctx);
  const result = json(ctx, `(()=>{
    const d0=day(-3),d1=day(-2);
    const at=dateObj(d1).getTime()+6*3600000;
    const base=normalizeSpace(null,false);
    const local=structuredClone(base),remote=structuredClone(base);
    local.days[d1]={sessions:[{id:'local-warm',kind:0,startedAt:at-1800000,completedAt:at,durationSeconds:1800,
      sets:[
        {id:'lw-1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:20,r:10,warmup:true,loggedAt:at-1700000},
        {id:'lw-2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:45,r:8,loggedAt:at-1600000}
      ],notes:{},samplePhotoId:''}],photos:[]};
    remote.days[d0]={sessions:[{id:'remote-old',kind:1,startedAt:dateObj(d0).getTime()+6*3600000-1000000,completedAt:dateObj(d0).getTime()+6*3600000,durationSeconds:1000,
      sets:[{id:'ro-1',exerciseId:'selector_lat_pulldown',name:'插销高位下拉',muscle:'背',mode:'raw',w:60,r:10,loggedAt:dateObj(d0).getTime()+5*3600000}],notes:{},samplePhotoId:''}],photos:[]};
    let merged=mergeRealSpaces(local,remote,{localTs:at,remoteTs:at-100000});
    let sess=merged.days[d1].sessions[0],m=sessionMetrics(sess);
    let okSessions=!!(merged.days[d0]&&merged.days[d0].sessions.some(s=>s.id==='remote-old'))&&merged.days[d1].sessions.some(s=>s.id==='local-warm');
    let okWarm=sess.sets.some(s=>s.warmup===true)&&m.setCount===1&&m.warmupSets===1&&m.totalVolume===360;

    // 同一次进行中训练：远端补记了热身后合并到本地（主侧较旧）
    const startedAt=Date.now()-600000;
    const planRows=structuredClone(base.plans[0]);
    const slot0=planRows[0][5];
    const mkDraft=(withEntries)=>({k:0,date:today(),backfill:false,startedAt,warmupSlot:slot0,ex:planRows,currentSlot:slot0,
      entries:{[slot0]:withEntries||[]},inputs:{[slot0]:{w:0,r:8}},setRows:{[slot0]:[
        {id:'rw-1',warmup:true,w:0,lb:null,pinLevel:null,r:8,feel:'',done:false,loggedSetId:null,touched:false,skipped:true},
        {id:'rw-2',warmup:false,w:40,lb:null,pinLevel:null,r:8,feel:'',done:false,loggedSetId:null,touched:false}
      ]},activeRowIdx:{[slot0]:1},exNotes:{},archived:[],deadline:0,activeSet:null,restCollapsed:false,undo:null});
    const localDraft=mkDraft([]);
    const remoteDraft=mkDraft([
      {id:'entry-w',slotId:slot0,exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',loggedAt:startedAt+1000,groupNumber:0,warmup:true,w:20,r:10,rest:null},
      {id:'entry-f',slotId:slot0,exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',loggedAt:startedAt+2000,groupNumber:1,warmup:false,w:40,r:8,rest:null}
    ]);
    const mergedDraft=mergeDraftState(localDraft,remoteDraft,false);
    const dSlot=mergedDraft.entries[slot0]||[];
    const dRows=mergedDraft.setRows[slot0]||[];
    const okDraft=mergedDraft.warmupSlot===slot0&&dSlot.length===2&&
      dRows.filter(r=>r.warmup).length===1&&dRows.filter(r=>!r.warmup).length===1&&
      dRows.find(r=>r.warmup).done===true&&dRows.find(r=>r.warmup).loggedSetId==='entry-w'&&
      dRows.find(r=>!r.warmup).done===true&&dRows.find(r=>!r.warmup).loggedSetId==='entry-f';
    return {okSessions,okWarm,okDraft,dRows:dRows.map(r=>({warmup:r.warmup,done:r.done,loggedSetId:r.loggedSetId})),dSlot:dSlot.map(s=>({id:s.id,warmup:!!s.warmup}))};
  })()`);
  assert.equal(result.okSessions, true);
  assert.equal(result.okWarm, true);
  assert.equal(result.okDraft, true, JSON.stringify(result));
  assert.equal(result.dRows.filter(r => r.warmup).length, 1);
  assert.equal(result.dRows.filter(r => !r.warmup).length, 1);
  assert.equal(result.dSlot.length, 2);
});

test('持久化：热身编辑/记录/跳过与完成记录在重开后完整恢复', () => {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  useBlankSpace(ctx);
  // 第一次训练：编辑热身并记录，完成
  run(ctx, `
    newDraft(0,today(),false);
    handle('adjust','w+');handle('adjust','w+');handle('adjust','r+');
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row);
    rows[0].w=30;rows[0].r=12;rows[0].touched=true;syncDraftInput(d,row,rows[0]);lock=0;handle('log');
    lock=0;
    let cur=rows[activeRowIndex(d,row)];cur.w=50;cur.r=8;cur.touched=true;syncDraftInput(d,row,cur);handle('log');
    settle(d);complete(0,recorded(d),d.date,d.backfill);
  `);
  // 重开：上次训练记录仍在，且只计正式组
  const ctx2 = createApp(storage);
  const firstReload = json(ctx2, `(()=>{
    let dt=today(),sess=S().days[dt].sessions.at(-1),m=sessionMetrics(sess);
    return {draftNull:S().draft===null,flags:sess.sets.map(s=>({warmup:!!s.warmup,w:s.w,r:s.r})),sets:m.setCount,warmup:m.warmupSets,volume:m.totalVolume};
  })()`);
  assert.equal(firstReload.draftNull, true);
  assert.deepEqual(firstReload.flags, [{ warmup: true, w: 30, r: 12 }, { warmup: false, w: 50, r: 8 }]);
  assert.equal(firstReload.sets, 1);
  assert.equal(firstReload.warmup, 1);
  assert.equal(firstReload.volume, 400);

  // 新训练先跳过热身再重新打开草稿，跳过状态与首动作热身持久化
  run(ctx2, `newDraft(0,today(),false);handle('skipWarmup');`);
  const ctx3 = createApp(storage);
  const secondReload = json(ctx3, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),idx=activeRowIndex(d,row);
    return {idx,curWarmup:!!rows[idx].warmup,skipped:!!rows[0].skipped,warmupRows:rows.filter(x=>x.warmup).length,formalRows:rows.filter(x=>!x.warmup).length,planGroups:S().plans[0][0][2],firstFormalW:rows.find(x=>!x.warmup)?.w,firstFormalR:rows.find(x=>!x.warmup)?.r};
  })()`);
  assert.equal(secondReload.idx, 1);
  assert.equal(secondReload.curWarmup, false);
  assert.equal(secondReload.skipped, true);
  assert.equal(secondReload.warmupRows, 1);
  assert.equal(secondReload.formalRows, secondReload.planGroups, 'Phase 1: new draft formal row count follows plan structure');
  assert.equal(secondReload.firstFormalW, 50, 'Phase 1: matching exercise prefills weight from last completed workout');
  assert.equal(secondReload.firstFormalR, 8, 'Phase 1: matching exercise prefills reps from last completed workout');
  // 旧训练没有被新草稿覆盖
  const both = json(ctx3, `(()=>{let sess=S().days[today()].sessions[0];return sessionMetrics(sess).setCount})()`);
  assert.equal(both, 1);
});

test('与最新 main 预填整合：沿用上次正式组计划，但只在首动作补 1 组热身，纯热身记录不充当正式基线', () => {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  useBlankSpace(ctx);
  run(ctx, `
    let dOld=day(-1),oldAt=dateObj(dOld).getTime()+6*3600000;
    rec(dOld).sessions.push({id:'formal-baseline',kind:0,startedAt:oldAt-1800000,completedAt:oldAt,durationSeconds:1800,
      sets:[
        {id:'fb-1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:40,r:8,loggedAt:oldAt-1700000},
        {id:'fb-2',exerciseId:'incline_dumbbell_press',name:'上斜哑铃卧推',muscle:'胸',mode:'raw',w:20,r:10,loggedAt:oldAt-1600000}
      ],notes:{},samplePhotoId:''});
    let now=Date.now();
    rec(today()).sessions.push({id:'warm-only',kind:0,startedAt:now-300000,completedAt:now-100000,durationSeconds:200,
      sets:[
        {id:'wo-1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:110,r:10,warmup:true,loggedAt:now-250000}
      ],notes:{},samplePhotoId:''});
    saveLocalOnly();
    newDraft(0,today(),false);
  `);
  const seeded = json(ctx, `(()=>{
    let d=S().draft,ref=previousSession(0);
    let r1=ensureSetRows(d,d.ex[0]),r2=ensureSetRows(d,d.ex[1]);
    return {
      exCount:d.ex.length,planCount:S().plans[0].length,refIds:ref.rows.map(s=>s.id),
      warmupSlotMatches:d.warmupSlot===d.ex[0][5],
      first:r1.map(x=>({warmup:!!x.warmup,w:x.w,r:x.r})),
      secondWarmups:r2.filter(x=>x.warmup).length,second:r2.map(x=>({warmup:!!x.warmup,w:x.w,r:x.r})),
      activeIdx:activeRowIndex(d,d.ex[0])
    };
  })()`);
  assert.equal(seeded.exCount, seeded.planCount, 'Phase 1: seeded draft follows current plan exercise structure');
  assert.deepEqual(seeded.refIds, ['fb-1', 'fb-2']);
  assert.equal(seeded.warmupSlotMatches, true);
  assert.deepEqual(seeded.first.slice(0, 2), [
    { warmup: true, w: 110, r: 10 },
    { warmup: false, w: 40, r: 8 }
  ]);
  assert.ok(seeded.first.filter(x => !x.warmup).every(x => x.w === 40 && x.r === 8), 'all planned formal sets prefill weight/reps from last formal session');
  assert.equal(seeded.secondWarmups, 0, 'other exercises from seeded plan never get preset warmup');
  assert.ok(seeded.second.length >= 1 && seeded.second.every(x => !x.warmup && x.w === 20 && x.r === 10), 'second exercise prefills weight/reps without warmup');
  assert.equal(seeded.activeIdx, 0);
});

test('练中精简提示：副标题仅留设置入口，普通正式组无徽标，仅热身保留热身标签', () => {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  useBlankSpace(ctx);
  run(ctx, `
    newDraft(0,today(),false);
    S().preferences.barbell_bench_press={mode:'pin',unit:'kg',level:7,seconds:120,stepKg:2.5,stepLb:5,plateScope:'perSide',plateUnit:'kg'};
  `);
  const warm = json(ctx, `(()=>{
    let d=S().draft,row=d.ex[0],rows=ensureSetRows(d,row),html=train(),sub=exerciseSubtitle(row,rows[0]);
    return {sub,warmLabel:html.includes('<span class="warmDot">热身</span>'),
      topCount:(html.match(/class="setChipTop mono"/g)||[]).length,
      oldSubtitle:html.includes('6.5kg/档 · 正式组')||html.includes('· 休 120s · 设置')||html.includes('自由公斤 ±2.5kg · 热身组'),
      emptySep:sub.includes('·'),
      weightSub:html.includes('插销第 7 档'),equipSheet:html.includes('data-a="openEquipSheet"')};
  })()`);
  assert.equal(warm.sub, '设置 ›');
  assert.equal(warm.warmLabel, true);
  assert.equal(warm.topCount, 1, 'only warmup chip renders a top label without PR');
  assert.equal(warm.oldSubtitle, false);
  assert.equal(warm.emptySep, false);
  assert.equal(warm.weightSub, true, 'actual pin level remains visible for weight adjustment');
  assert.equal(warm.equipSheet, true, 'Phase 2: weight subtitle opens 4-mode equipment sheet directly');
  run(ctx, `handle('skipWarmup');`);
  const formal = json(ctx, `(()=>{
    let html=train();
    return {topCount:(html.match(/class="setChipTop mono"/g)||[]).length,
      cta:html.includes('完成第 1 组'),oldSubtitle:html.includes('正式组 · 休'),
      weightSub:html.includes('插销第 7 档')};
  })()`);
  assert.equal(formal.topCount, 1, 'ordinary working-set chips have no badge');
  assert.equal(formal.cta, true);
  assert.equal(formal.oldSubtitle, false);
  assert.equal(formal.weightSub, true);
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
if (process.exitCode) {
  console.error(`\n${passed}/${tests.length} warmup tests passed`);
} else {
  console.log(`\n${passed}/${tests.length} warmup tests passed`);
}

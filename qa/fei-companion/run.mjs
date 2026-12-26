import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const htmlPath = fileURLToPath(new URL('../../preview/index.html', import.meta.url));
const swPath = fileURLToPath(new URL('../../preview/sw.js', import.meta.url));
const html = fs.readFileSync(htmlPath, 'utf8');
const sw = fs.readFileSync(swPath, 'utf8');
const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
assert.ok(scriptMatch, 'preview/index.html should contain an inline script');
assert.equal((html.match(/<script>/g) || []).length, 1, 'preview/index.html keeps a single inline script for QA extractors');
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
    strokeText() {}, fillRect() {}, strokeRect() {},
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
      width: 0, height: 0,
      getContext(kind) { assert.equal(kind, '2d'); return ctx; },
      toDataURL(mime) { assert.equal(mime, 'image/png'); return 'data:image/png;base64,FAKE'; }
    }
  };
}

function createApp(storage) {
  const elements = new Map();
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
    createElement(tag) {
      if (tag === 'canvas') {
        const fake = createFakeCanvas();
        contextObject.__lastCanvas = fake;
        return fake.canvas;
      }
      return makeElement(tag);
    },
    addEventListener() {}, removeEventListener() {}, execCommand() { return true; }
  };
  const location = {
    search: '?preview=private', pathname: '/preview/index.html',
    href: 'http://localhost/preview/index.html?preview=private', protocol: 'http:', hostname: 'localhost', origin: 'http://localhost'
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
  return context;
}

function useBlankSpace(ctx) {
  vm.runInContext(`
    db.mode='blank';db.guided=true;db.realStarted=true;
    db.blank=normalizeSpace(null,false);db.demo=null;
    saveLocalOnly();
  `, ctx);
}

function json(ctx, expr) {
  return JSON.parse(JSON.stringify(vm.runInContext(expr, ctx)));
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('官方「菲」资产内联完整：零外链、身份锚点保留、无镜像翻转、SW 顺延 v22', () => {
  assert.ok(html.includes('fei-companion-assets-inline'), 'fei-assets.js should be inlined');
  assert.ok(html.includes('window.FeiCompanion') || html.includes('root.FeiCompanion'), 'FeiCompanion export retained');
  const blockStart = html.indexOf('/* === fei-companion-assets-inline === */');
  const blockEnd = html.indexOf('/* === end fei-companion-assets-inline === */');
  assert.ok(blockStart > 0 && blockEnd > blockStart, 'inline asset markers present');
  const asset = html.slice(blockStart, blockEnd);
  assert.ok(asset.includes("#262322"), 'pure black nose #262322 must stay');
  assert.ok(asset.includes('#DFA7A3') && asset.includes('#2A2524'), 'pink + black mottled paw pad colors must stay');
  assert.ok(asset.includes('prefers-reduced-motion'), 'reduced motion safeguard stays');
  assert.ok(asset.includes('walk-right') && asset.includes('walk-left'), 'both true facing walk SVGs stay');
  assert.ok(!/scaleX\(\s*-1\s*\)/.test(html), 'no scaleX(-1) flip anywhere');
  assert.ok(!/ctx\.scale\(\s*-1\s*,\s*1\s*\)/.test(asset), 'no dead Canvas horizontal flip branch remains');
  assert.ok(!/side\s*===\s*['"]left['"]\s*\)\s*ctx\.scale/.test(asset), 'drawCanvasRingedTail left mirror branch removed');
  const externalRefs = asset.match(/https?:\/\/[^\s"'<>)]+/g) || [];
  const nonNamespace = externalRefs.filter(u => u !== 'http://www.w3.org/2000/svg');
  assert.deepEqual(nonNamespace, [], 'no external network URLs in Fei asset');
  assert.ok(/CACHE_NAME\s*=\s*['"]fitness-log-v22['"]/.test(sw), 'service worker cache is fitness-log-v22');
  const installBlock = sw.slice(sw.indexOf("addEventListener('install'"), sw.indexOf("addEventListener('message'"));
  assert.ok(installBlock.length > 20, 'install handler located');
  assert.ok(!/self\.skipWaiting\s*\(/.test(installBlock) && !/\bskipWaiting\s*\(\s*\)/.test(installBlock.replace(/\/\/[^\n]*/g, '')), 'install must not auto skipWaiting');
});

test('资产 API 与舞台结构：练中三态、休息三态、24px 头像、无镜像', () => {
  const ctx = createApp(new MemoryStorage());
  const r = json(ctx, `(()=>{
    const F=FeiCompanion;
    const pace=F.renderTrainStage({mode:'pace',split:'push'});
    const warm=F.renderTrainStage({mode:'warmup',split:'pull'});
    const cel=F.renderTrainStage({mode:'celebrate',split:'legs',isPR:true});
    const loaf=F.renderRestStage({state:'loaf',split:'push'});
    const ready=F.renderRestStage({state:'ready',split:'pull'});
    const lead=F.renderRestStage({state:'lead',split:'legs'});
    const restCelPR=F.renderRestStage({state:'celebrate',split:'legs',isPR:true});
    const restCel=F.renderRestStage({state:'celebrate',split:'push'});
    const mini=F.renderMiniAvatar({split:'push'});
    return {
      pace:(pace.includes('is-pace')&&pace.includes('fei-walker-right')&&pace.includes('fei-walker-left')&&pace.includes('菲在场边陪练')),
      warm:(warm.includes('is-warmup')&&warm.includes('菲热身伸懒腰')),
      cel:(cel.includes('is-celebrate')&&cel.includes('is-pr')&&cel.includes('★ 新纪录达成')),
      loaf:(loaf.includes('fei-rest-stage')&&loaf.includes('data-fei-rest="loaf"')&&loaf.includes('歇一会儿')),
      ready:(ready.includes('data-fei-rest="ready"')&&ready.includes('准备上场')),
      lead:(lead.includes('data-fei-rest="lead"')&&lead.includes('带路换项')),
      restCelPR:(restCelPR.includes('fei-rest-stage is-celebrate is-pr')&&restCelPR.includes('data-fei-rest="celebrate"')&&restCelPR.includes('新纪录 · 击掌')&&restCelPR.includes('fei-anim-cheer')&&restCelPR.includes('#262322')),
      restCel:(restCel.includes('fei-rest-stage is-celebrate')&&!restCel.includes('is-pr')&&restCel.includes('本组拿下')&&restCel.includes('fei-anim-cheer')),
      mini:(mini.includes('fei-mini-avatar')&&mini.includes('avatar-mini')===false&&mini.includes('#F2A365')),
      mirrored:pace.includes('scaleX(-1)')||cel.includes('scaleX(-1)')||ready.includes('scaleX(-1)'),
      noseOk:pace.includes('#262322')||cel.includes('#262322'),
      styles:F.getStyles().includes('feiPatrolX')&&F.getStyles().includes('@media(prefers-reduced-motion:reduce)')
    };
  })()`);
  assert.equal(r.pace, true);
  assert.equal(r.warm, true);
  assert.equal(r.cel, true);
  assert.equal(r.loaf, true);
  assert.equal(r.ready, true);
  assert.equal(r.lead, true);
  assert.equal(r.restCelPR, true);
  assert.equal(r.restCel, true);
  assert.equal(r.mini, true);
  assert.equal(r.mirrored, false);
  assert.equal(r.noseOk, true);
  assert.equal(r.styles, true);
});

test('单屏一只菲：展开休息仅保留 restStage（celebrate 1.5s -> loaf/lead/ready），非休息态使用顶部舞台', () => {
  const ctx = createApp(new MemoryStorage());
  useBlankSpace(ctx);
  const r = json(ctx, `(()=>{
    const base={id:'p1',kind:0,startedAt:Date.now()-3600000,completedAt:Date.now()-3000000,durationSeconds:600,sets:[
      {id:'p1a',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:Date.now()-3500000,completedAt:Date.now()-3000000}
    ],notes:{},samplePhotoId:''};
    S().days[day(-1)]={sessions:[base],photos:[]};
    newDraft(0,today(),false);
    const warmHtml=train();
    const warmMode=feiTrainStageMode({warmup:true,done:false});
    handle('skipWarmup');
    const paceHtml=train();
    const paceMode=feiTrainStageMode({warmup:false,done:false});
    {const d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),rObj=rows[activeRowIndex(d,row)];rObj.w=62.5;rObj.r=8;syncDraftInput(d,row,rObj);}
    handle('log');
    const d=S().draft;
    const loggedSetId=d.entries[d.currentSlot].at(-1).id;
    const celHtml=train();
    const celMode=feiTrainStageMode({warmup:false,done:false});
    const prFlag=feiCelebratePR;
    const restCelebrate=(!celHtml.includes('fei-train-stage')&&celHtml.includes('fei-rest-stage is-celebrate is-pr')&&celHtml.includes('data-fei-rest="celebrate"')&&celHtml.includes('新纪录 · 击掌'));
    handle('collapseRest');
    const topCelHtml=train();
    const topCel=(topCelHtml.includes('fei-train-stage is-celebrate')&&topCelHtml.includes('is-pr')&&topCelHtml.includes('★ 新纪录达成')&&!topCelHtml.includes('fei-rest-stage'));
    d.restCollapsed=false;d.deadline=0;d.activeSet=null;
    const topCelNoRestHtml=train();
    const topCelNoRest=(topCelNoRestHtml.includes('fei-train-stage is-celebrate')&&!topCelNoRestHtml.includes('fei-rest-stage'));
    feiCelebrateUntil=Date.now()-1;
    d.restCollapsed=false;d.deadline=Date.now()+30000;d.activeSet=loggedSetId;d.restKind=null;
    const restLoaf=train();
    const restLoafOnly=(!restLoaf.includes('fei-train-stage')&&restLoaf.includes('data-fei-rest="loaf"')&&restLoaf.includes('歇一会儿'));
    d.restCollapsed=true;
    const after=train();
    const afterMode=feiTrainStageMode({warmup:false,done:false});
    const afterPace=(after.includes('fei-train-stage is-pace')&&!after.includes('fei-train-stage is-celebrate')&&!after.includes('fei-rest-stage'));
    S().settings={feiCompanion:false,feiCompanionAt:12345};
    d.restCollapsed=true;
    const offTrain=train();
    d.restCollapsed=false;d.deadline=Date.now()+30000;
    const offRest=train();
    return {
      warmHtml:(warmHtml.includes('fei-train-stage is-warmup')&&warmHtml.includes('data-a="feiTap"')&&warmHtml.includes('菲热身伸懒腰')),
      warmMode,
      paceHtml:(paceHtml.includes('fei-train-stage is-pace')&&paceHtml.includes('fei-walker-right')&&paceHtml.includes('fei-walker-left')),
      paceMode, celMode, prFlag, restCelebrate, topCel, topCelNoRest, restLoafOnly, afterMode, afterPace,
      offTrainHasNoStage:!offTrain.includes('fei-train-stage'),
      offTrainHasNoMini:!offTrain.includes('fei-mini-avatar'),
      offRestHasNoStage:!offRest.includes('fei-rest-stage')&&!offRest.includes('fei-train-stage')
    };
  })()`);
  assert.equal(r.warmMode, 'warmup');
  assert.equal(r.warmHtml, true);
  assert.equal(r.paceMode, 'pace');
  assert.equal(r.paceHtml, true);
  assert.equal(r.celMode, 'celebrate');
  assert.equal(r.prFlag, true);
  assert.equal(r.restCelebrate, true, 'expanded rest shows only the single celebrate rest stage');
  assert.equal(r.topCel, true, 'collapsed rest keeps celebrate on top train stage');
  assert.equal(r.topCelNoRest, true, 'zero-second rest keeps celebrate on top train stage');
  assert.equal(r.restLoafOnly, true, 'expanded rest after celebration shows only rest loaf stage');
  assert.equal(r.afterMode, 'pace');
  assert.equal(r.afterPace, true);
  assert.equal(r.offTrainHasNoStage, true);
  assert.equal(r.offTrainHasNoMini, true);
  assert.equal(r.offRestHasNoStage, true);
});

test('休息舞台三态规则与 HTML 联动：>10s 组间 loaf / 动作间 lead，<=10s 统一 ready', () => {
  const ctx = createApp(new MemoryStorage());
  useBlankSpace(ctx);
  const r = json(ctx, `(()=>{
    const states=[
      feiRestState(60,false),feiRestState(11,false),feiRestState(10,false),feiRestState(0,false),
      feiRestState(60,true),feiRestState(11,true),feiRestState(10,true),feiRestState(3,true)
    ];
    newDraft(0,today(),false);
    handle('log');
    const celExpanded=train();
    const celRestOnly=(!celExpanded.includes('fei-train-stage')&&celExpanded.includes('data-fei-rest="celebrate"')&&celExpanded.includes('本组拿下'));
    feiCelebrateUntil=Date.now()-1;
    const d=S().draft;
    const act=activeRest(d);
    d.restKind=null;d.deadline=Date.now()+30000;d.restCollapsed=false;d.activeSet=act.id;
    const loaf=train();
    d.restKind='exercise';d.deadline=Date.now()+30000;
    const lead=train();
    d.deadline=Date.now()+8000;
    const ready=train();
    const off=setFeiCompanionEnabled(false);
    const offHtml=train();
    setFeiCompanionEnabled(true);
    return {
      states, celRestOnly,
      loaf:(loaf.includes('data-fei-rest="loaf"')&&loaf.includes('歇一会儿')&&loaf.includes('restEyebrow')&&loaf.indexOf('fei-rest-stage')<loaf.indexOf('restBigClock')&&!loaf.includes('fei-train-stage')),
      lead:(lead.includes('data-fei-rest="lead"')&&lead.includes('带路换项')&&!lead.includes('fei-train-stage')),
      ready:(ready.includes('data-fei-rest="ready"')&&ready.includes('准备上场')&&!ready.includes('fei-train-stage')),
      off, offHidden:!offHtml.includes('fei-rest-stage')&&!offHtml.includes('fei-train-stage')
    };
  })()`);
  assert.deepEqual(r.states, ['loaf', 'loaf', 'ready', 'ready', 'lead', 'lead', 'ready', 'ready']);
  assert.equal(r.celRestOnly, true);
  assert.equal(r.loaf, true);
  assert.equal(r.lead, true);
  assert.equal(r.ready, true);
  assert.equal(r.off, false);
  assert.equal(r.offHidden, true);
});

test('分享卡 Canvas：纯中文短句、无英文微标签、无照 hero / 带照 badge / 关闭无菲层', () => {
  const ctx = createApp(new MemoryStorage());
  useBlankSpace(ctx);
  const r = json(ctx, `(()=>{
    const capDefault=FeiCompanion.getShareCaption({split:0});
    const capPR=FeiCompanion.getShareCaption({split:1,isPR:true,prDetail:'高位下拉 刷新个人纪录'});
    const capBW=FeiCompanion.getShareCaption({split:2,bodyweightOnly:true});
    const caps=[capDefault,capPR,capBW];
    let calls=[];
    const orig=FeiCompanion.drawShareCardFei;
    FeiCompanion.drawShareCardFei=function(ctx,opts){calls.push({mode:opts.mode,split:opts.split,isPR:!!opts.isPR});return orig.apply(this,arguments)};
    const baseSets=[
      {id:'s1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:1000},
      {id:'s2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:62.5,r:8,loggedAt:2000}
    ];
    const push={id:'push',kind:0,startedAt:1,completedAt:2,durationSeconds:600,sets:baseSets,notes:{},samplePhotoId:''};
    buildShareCardDataUrl(push,'2026-12-20','');
    const pushTexts=__lastCanvas.texts.map(t=>t.text);
    const pushCalls=calls.slice();calls=[];
    const pull=JSON.parse(JSON.stringify(push));pull.id='pull';pull.kind=1;
    pull.sets=[{id:'p1',exerciseId:'selector_lat_pulldown',name:'高位下拉',muscle:'背',mode:'raw',w:60,r:10,loggedAt:1000,pr:'weight'}];
    buildShareCardDataUrl(pull,'2026-12-20','');
    const pullTexts=__lastCanvas.texts.map(t=>t.text);
    calls=[];
    const legs={id:'legs',kind:2,startedAt:1,completedAt:2,durationSeconds:600,sets:[{id:'l1',exerciseId:'barbell_back_squat',name:'杠铃深蹲',muscle:'腿',mode:'raw',w:80,r:8,loggedAt:1000}],notes:{},samplePhotoId:''};
    buildShareCardDataUrl(legs,'2026-12-20','');
    const legsTexts=__lastCanvas.texts.map(t=>t.text);
    calls=[];
    const bw={id:'bw',kind:2,startedAt:1,completedAt:2,durationSeconds:300,sets:[{id:'b1',exerciseId:'crunch',name:'卷腹',muscle:'核心',mode:'body',w:0,r:12,loggedAt:1000}],notes:{},samplePhotoId:''};
    buildShareCardDataUrl(bw,'2026-12-20','');
    const bwTexts=__lastCanvas.texts.map(t=>t.text);
    calls=[];
    const photo={id:'photo',kind:0,startedAt:1,completedAt:2,durationSeconds:600,sets:[{id:'ph1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:1000}],notes:{},samplePhotoId:'plates_glow'};
    buildShareCardDataUrl(photo,'2026-12-20','plates_glow');
    const photoTexts=__lastCanvas.texts.map(t=>t.text);
    const photoCalls=calls.slice();calls=[];
    S().settings={feiCompanion:false,feiCompanionAt:55555};
    buildShareCardDataUrl(pull,'2026-12-20','');
    const offTexts=__lastCanvas.texts.map(t=>t.text);
    const offCalls=calls.slice();calls=[];
    S().settings={};
    return {caps,pushTexts,pullTexts,legsTexts,bwTexts,photoTexts,offTexts,pushCalls,photoCalls,offCalls};
  })()`);
  // Pure Chinese copy returned by getShareCaption.
  for (const cap of r.caps) {
    for (const v of Object.values(cap)) assert.ok(!/[A-Za-z]/.test(v), 'caption must be Chinese-only: ' + v);
  }
  assert.equal(r.caps[1].eyebrow, '★ 新纪录达成');
  assert.equal(r.caps[2].eyebrow, '自重打卡 · 菲陪你练');
  assert.equal(r.caps[0].eyebrow, '菲陪你练');
  // Hero + badge modes used, hidden cleanly when switch is off.
  assert.deepEqual(r.pushCalls, [{ mode: 'hero', split: 'push', isPR: false }]);
  assert.deepEqual(r.photoCalls, [{ mode: 'badge', split: 'push', isPR: false }]);
  assert.equal(r.offCalls.length, 0);
  // Every visible share-card text obeys the Chinese-only rule (only split watermark + kg/lb units allowed).
  const checkChineseOnly = (texts, label) => {
    for (const text of texts) {
      const stripped = text.replace(/PUSH|PULL|LEGS/g, '').replace(/kg|lb/g, '');
      assert.ok(!/[A-Za-z]/.test(stripped), `${label}: English micro-label leaked into poster: ${text}`);
    }
  };
  checkChineseOnly(r.pushTexts, 'push');
  checkChineseOnly(r.pullTexts, 'pull-pr');
  checkChineseOnly(r.legsTexts, 'legs');
  checkChineseOnly(r.bwTexts, 'bodyweight');
  checkChineseOnly(r.photoTexts, 'photo');
  checkChineseOnly(r.offTexts, 'off');
  for (const forbidden of ['NEW PR', 'FEI COMPANION', 'CALICO', 'BODYWEIGHT', 'FEI EDITION', 'FEI ·']) {
    for (const list of [r.pushTexts, r.pullTexts, r.legsTexts, r.bwTexts, r.photoTexts]) {
      assert.ok(!list.join('|').includes(forbidden), 'forbidden English phrase: ' + forbidden);
    }
  }
  assert.ok(r.pushTexts.includes('菲陪你练') && r.pushTexts.includes('推完收工 · 撑过来了') && r.pushTexts.includes('三花陪练 · 菲'));
  assert.ok(r.pullTexts.includes('★ 新纪录达成') && r.pullTexts.includes('拉背很稳 · 全拿捏了'));
  assert.ok(r.pullTexts.some(t => t.includes('高位下拉 刷新个人纪录')), 'PR detail should name exercise in Chinese');
  assert.ok(r.legsTexts.includes('腿日幸存 · 今天没逃腿') && r.legsTexts.includes('蹲完还在，值得纪念'));
  assert.ok(r.bwTexts.includes('自重打卡 · 菲陪你练') && r.bwTexts.includes('一张垫子就能开练'));
  assert.ok(r.photoTexts.includes('三花陪练 · 推日') && r.photoTexts.includes('推完收工'));
  assert.ok(!r.photoTexts.includes('推完收工 · 撑过来了'), 'photo mode must not draw hero left caption');
  assert.ok(!r.offTexts.includes('菲陪你练') && !r.offTexts.includes('三花陪练 · 菲') && !r.offTexts.includes('推完收工 · 撑过来了'));
  assert.ok(r.offTexts.includes('健身记录 · 练后分享'), 'off mode keeps original colophon');
});

test('菲陪你练开关：默认开启、持久化、设置区开关 UI 与时间戳优先的同步合并', () => {
  const storage = new MemoryStorage();
  const ctx = createApp(storage);
  useBlankSpace(ctx);
  const r = json(ctx, `(()=>{
    const def=feiCompanionEnabled();
    const htmlOn=renderGlobalSettingsSection();
    const off=setFeiCompanionEnabled(false);
    const savedAt=Number(S().settings.feiCompanionAt)||0;
    const htmlOff=renderGlobalSettingsSection();
    saveLocalOnly();
    const stored=JSON.parse(localStorage.getItem('training.journal.private-preview'));
    setFeiCompanionEnabled(true);
    const savedAt2=Number(S().settings.feiCompanionAt)||0;
    const savedTrue=S().settings.feiCompanion;
    return {
      def,off,savedAt,htmlOn,htmlOff,storedOn:stored.blank?.settings?.feiCompanion === undefined ? null : stored.blank.settings.feiCompanion,
      savedAt2,savedTrue
    };
  })()`);
  assert.equal(r.def, true);
  assert.equal(r.off, false);
  assert.ok(r.savedAt > 0);
  assert.equal(r.savedTrue, true);
  assert.ok(r.savedAt2 > r.savedAt, 'toggle timestamp is monotonic');
  assert.equal(r.storedOn, false, 'off state persisted');
  assert.ok(r.htmlOn.includes('菲陪你练（练中动画与分享卡形象）') && r.htmlOn.includes('role="switch"') && r.htmlOn.includes('aria-checked="true"'));
  assert.ok(r.htmlOff.includes('aria-checked="false"') && r.htmlOff.includes('已关闭'));

  // New app instance reading the same storage keeps the persisted off value.
  const ctx2 = createApp(storage);
  assert.equal(json(ctx2, `feiCompanionEnabled()`), false, 'persisted off survives reload');
  json(ctx2, `setFeiCompanionEnabled(true);saveLocalOnly();`);

  const merge = json(ctx2, `(()=>{
    const mk=(fei,at,dayId)=>({days:{'2026-12-20':{sessions:[{id:dayId,kind:0,startedAt:1,completedAt:2,durationSeconds:60,sets:[{id:dayId+'1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:50,r:8,loggedAt:1}],notes:{},samplePhotoId:''}],photos:[]}},settings:fei==null?{}:{feiCompanion:fei,feiCompanionAt:at}});
    const lOff=mk(false,2000,'s1'), rOldTrue=mk(true,1000,'s1');
    const a=mergeFeiCompanionSetting(lOff,rOldTrue,false);
    const mA=mergeRealSpaces(lOff,rOldTrue,{localTs:100,remoteTs:999999});
    const rNewTrue=mk(true,3000,'s1');
    const mB=mergeRealSpaces(lOff,rNewTrue,{localTs:999999,remoteTs:100});
    const lNone=mk(null,0,'s1'),rNone=mk(null,0,'s1');
    const mNone=mergeRealSpaces(lNone,rNone,{localTs:10,remoteTs:20});
    const norm=normalizeSpace(JSON.parse(JSON.stringify(mA)),false);
    const mA2=mergeRealSpaces(norm,rOldTrue,{localTs:0,remoteTs:999999});
    return {
      a, mA:{fei:mA.settings.feiCompanion,at:mA.settings.feiCompanionAt,sess:mA.days['2026-12-20'].sessions[0].id},
      mB:{fei:mB.settings.feiCompanion,at:mB.settings.feiCompanionAt},
      mNone:{has:Object.prototype.hasOwnProperty.call(mNone.settings,'feiCompanion'),keys:Object.keys(mNone.settings)},
      mA2:{fei:mA2.settings.feiCompanion,at:mA2.settings.feiCompanionAt}
    };
  })()`);
  assert.deepEqual(merge.a, { explicit: true, value: false, at: 2000 });
  assert.deepEqual(merge.mA, { fei: false, at: 2000, sess: 's1' });
  assert.deepEqual(merge.mB, { fei: true, at: 3000 });
  assert.deepEqual(merge.mNone, { has: false, keys: [] });
  assert.deepEqual(merge.mA2, { fei: false, at: 2000 }, 'stale remote true@1000 must not overwrite local false@2000');
});

test('Canvas 引擎全姿态渲染无报错（真实执行 hero 推/拉/腿/自重 与 badge 带照）', () => {
  const ctx = createApp(new MemoryStorage());
  const r = json(ctx, `(()=>{
    const out=[];
    for(const split of ['push','pull','legs','rest']){
      for(const isPR of [false,true]){
        for(const bodyweightOnly of [false,true]){
          const canvas={width:0,height:0,getContext(){return __ctx},toDataURL(){return 'data:image/png;base64,FAKE'}};
          const c=document.createElement('canvas');const cx=c.getContext('2d');
          FeiCompanion.drawShareCardFei(cx,{mode:'hero',split,isPR,bodyweightOnly,x:682,y:358,scale:1.06});
          FeiCompanion.drawShareCardFei(cx,{mode:'badge',split,isPR,bodyweightOnly,x:743,y:583,scale:0.49});
          out.push(split+':'+isPR+':'+bodyweightOnly);
        }
      }
    }
    return {count:out.length,allOk:out.length===16};
  })()`.replace('__ctx', '({font:"",fillStyle:"",strokeStyle:"",lineWidth:1,textAlign:"left",lineJoin:"",measureText(t){return {width:String(t).length*10}},fillText(){},strokeText(){},fillRect(){},strokeRect(){},beginPath(){},closePath(){},moveTo(){},lineTo(){},arc(){},arcTo(){},bezierCurveTo(){},quadraticCurveTo(){},ellipse(){},rect(){},rotate(){},fill(){},stroke(){},save(){},restore(){},translate(){},scale(){},clip(){},setLineDash(){},createLinearGradient(){return {addColorStop(){}}},createRadialGradient(){return {addColorStop(){}}}})'));
  assert.equal(r.allOk, true);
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
if (process.exitCode) console.error(`\n${passed}/${tests.length} fei-companion tests passed`);
else console.log(`\n${passed}/${tests.length} fei-companion tests passed`);

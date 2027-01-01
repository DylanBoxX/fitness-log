import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const htmlPath = fileURLToPath(new URL('../../preview/index.html', import.meta.url));
const swPath = fileURLToPath(new URL('../../preview/sw.js', import.meta.url));
const assetDir = fileURLToPath(new URL('../../preview/assets/fei/', import.meta.url));
const html = fs.readFileSync(htmlPath, 'utf8');
const sw = fs.readFileSync(swPath, 'utf8');
const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
assert.ok(scriptMatch, 'preview/index.html should contain an inline script');
assert.equal((html.match(/<script>/g) || []).length, 1, 'preview/index.html keeps a single inline script for QA extractors');
const bootstrapMarker = 'feiBindInteractive();render();initFeedbackFab();initSelfHostSync();';
const markerIndex = scriptMatch[1].indexOf(bootstrapMarker);
assert.ok(markerIndex > 0, 'preview script V2 bootstrap marker not found');
const coreScript = scriptMatch[1].slice(0, markerIndex);

const STUDIO_WEBP_ASSETS = [
  'fei-front-sit.webp',
  'fei-side-left.webp',
  'fei-side-right.webp',
  'fei-3d-zen-hero.webp',
  'fei-3d-spin-4x4.webp',
  'fei-face-hd.webp',
  'fei-avatar-128.webp',
  'fei-paw-hd.webp'
];
const EXPECTED_ASSETS = [
  ...STUDIO_WEBP_ASSETS,
  'fei-rest-spin-squint.gif',
  'fei-rest-spin-squint-static.webp'
];
const ASSET_DIMS = {
  'fei-front-sit.webp': [432, 560],
  'fei-side-left.webp': [620, 550],
  'fei-side-right.webp': [620, 484],
  'fei-3d-zen-hero.webp': [319, 491],
  'fei-3d-spin-4x4.webp': [768, 768],
  'fei-face-hd.webp': [357, 360],
  'fei-avatar-128.webp': [128, 128],
  'fei-paw-hd.webp': [144, 300],
  'fei-rest-spin-squint.gif': [400, 400],
  'fei-rest-spin-squint-static.webp': [400, 400]
};

class MemoryStorage {
  constructor(initial = {}) { this.map = new Map(Object.entries(initial)); }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(String(key), String(value)); }
  removeItem(key) { this.map.delete(key); }
}

function makeElement(id) {
  return {
    id, innerHTML: '', textContent: '', className: '', value: '', open: false, hidden: false,
    style: {}, dataset: {}, width: 0, height: 0,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, removeEventListener() {},
    close() { this.open = false; }, showModal() { this.open = true; },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
    focus() {}, select() {}, setAttribute() {}, getAttribute() { return null; }, append() {}, remove() {}, click() {}
  };
}

function createFakeCanvas(contextObject) {
  const texts = [];
  const ctx = {
    canvas: null,
    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: '', textAlign: 'left', textBaseline: 'alphabetic', lineJoin: '',
    globalAlpha: 1, globalCompositeOperation: 'source-over', filter: 'none',
    measureText(text) {
      const match = String(this.font).match(/(\d+(?:\.\d+)?)px/);
      const size = match ? Number(match[1]) : 16;
      let width = 0;
      for (const ch of String(text)) width += ch.charCodeAt(0) > 255 ? size : size * 0.58;
      return { width };
    },
    fillText(text, x, y) {
      const record = { text: String(text), x, y, font: this.font, fillStyle: this.fillStyle, textAlign: this.textAlign };
      texts.push(record);
      if (Array.isArray(contextObject.__allTexts)) contextObject.__allTexts.push(String(text));
    },
    strokeText() {}, fillRect() {}, strokeRect() {},
    beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arcTo() {},
    arc(x, y, r) {
      if (Array.isArray(contextObject.__arcs)) contextObject.__arcs.push({ x, y, r });
    },
    bezierCurveTo() {}, quadraticCurveTo() {}, ellipse() {}, rect() {}, rotate() {},
    fill() {}, stroke() {}, save() {}, restore() {}, translate() {}, scale() {}, clip() {},
    createLinearGradient() { return { addColorStop() {} }; },
    createRadialGradient() { return { addColorStop() {} }; },
    setLineDash() {}
  };
  if (contextObject.__canvasDrawImage) {
    ctx.drawImage = function drawImage(img) {
      if (img && img.src && Array.isArray(contextObject.__drawnImages)) contextObject.__drawnImages.push(String(img.src));
    };
  }
  const canvas = {
    width: 0, height: 0,
    getContext(kind) { assert.equal(kind, '2d'); return ctx; },
    toDataURL(mime) {
      assert.equal(mime, 'image/png');
      if (contextObject.__taintNext) {
        contextObject.__taintNext = false;
        const err = new Error('Tainted canvases may not be exported.');
        err.name = 'SecurityError';
        throw err;
      }
      return 'data:image/png;base64,FAKE';
    }
  };
  ctx.canvas = canvas;
  return { canvas, texts, ctx };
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
        const fake = createFakeCanvas(contextObject);
        contextObject.__lastCanvas = fake.canvas;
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
    AbortController, Blob, File: undefined,
    __allTexts: [], __imageSrcs: [], __drawnImages: [], __arcs: [], __canvasDrawImage: false, __taintNext: false,
    __lastCanvas: null
  };
  contextObject.Image = class FakeImage {
    constructor() {
      this.naturalWidth = 0; this.naturalHeight = 0; this.onload = null; this.onerror = null; this._src = '';
    }
    set src(value) {
      this._src = String(value);
      contextObject.__imageSrcs.push(this._src);
      const file = this._src.split('/').pop();
      const dims = ASSET_DIMS[file] || [1, 1];
      this.naturalWidth = dims[0]; this.naturalHeight = dims[1];
      if (typeof this.onload === 'function') this.onload();
    }
    get src() { return this._src; }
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

async function runAsync(ctx, expr) {
  const res = await vm.runInContext(expr, ctx);
  return JSON.parse(JSON.stringify(res));
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('V2 内联引擎与 8 枚 WebP 资产：零外链、SW v22 预缓存、保留 reduced-motion', () => {
  assert.ok(html.includes('fei-studio-v2-styles-inline'), 'V2 inline styles marker present');
  assert.ok(html.includes('fei-studio-v2-assets-inline'), 'V2 inline assets marker present');
  assert.ok(html.includes('/* === end fei-studio-v2-assets-inline === */'), 'V2 end marker present');
  assert.ok(html.includes("const DEFAULT_ASSET_BASE = './assets/fei/';"), 'DEFAULT_ASSET_BASE points to ./assets/fei/');
  assert.ok(html.includes('root.FeiStudioV2 = FeiStudioV2;') || html.includes('window.FeiStudioV2'), 'FeiStudioV2 export retained');
  for (const forbidden of ['fei-train-stage', 'fei-rest-stage', 'fei-mini-avatar', 'fei-walker', 'feiPatrol', 'drawShareCardFei', 'window.FeiCompanion', 'root.FeiCompanion']) {
    assert.ok(!html.includes(forbidden), 'V1 Fei identifier removed from integrated app: ' + forbidden);
  }
  assert.ok(!/\bFeiCompanion\b/.test(html.replace(/[A-Za-z]FeiCompanion[A-Za-z]/g, '')), 'no legacy FeiCompanion engine symbol remains');
  const start = html.indexOf('/* === fei-studio-v2-assets-inline === */');
  const end = html.indexOf('/* === end fei-studio-v2-assets-inline === */');
  assert.ok(start > 0 && end > start, 'inline V2 asset block bounds');
  const block = html.slice(start, end);
  assert.ok(!/https?:\/\//.test(block), 'V2 engine block has zero external URLs');
  assert.ok(block.includes('prefers-reduced-motion'), 'reduced motion safeguard stays');
  assert.ok(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/.test(block), 'reduced-motion media query stays');
  assert.ok(!/scaleX\(\s*-1\s*\)/.test(block), 'no mirror flip in V2 engine');

  // Physical asset pack: exact 10 files (8 studio WebP + rest spin GIF + static WebP).
  const files = fs.readdirSync(assetDir).sort();
  assert.deepEqual(files, [...EXPECTED_ASSETS].sort(), 'preview/assets/fei contains 8 studio WebP + rest spin GIF + static WebP');
  let studioWebpTotal = 0;
  for (const file of EXPECTED_ASSETS) {
    const stat = fs.statSync(assetDir + file);
    assert.ok(stat.size > 3000, `${file} has real bytes (${stat.size})`);
    const fd = fs.openSync(assetDir + file, 'r');
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    fs.closeSync(fd);
    if (file.endsWith('.gif')) {
      assert.equal(head.subarray(0, 6).toString('ascii'), 'GIF89a', `${file} GIF89a header`);
    } else {
      assert.equal(head.subarray(0, 4).toString('ascii'), 'RIFF', `${file} RIFF header`);
      assert.equal(head.subarray(8, 12).toString('ascii'), 'WEBP', `${file} WEBP header`);
      if (STUDIO_WEBP_ASSETS.includes(file)) studioWebpTotal += stat.size;
    }
  }
  assert.ok(studioWebpTotal > 200 * 1024 && studioWebpTotal <= 400 * 1024, `studio 8 WebP size within budget (${studioWebpTotal} bytes)`);

  assert.ok(/CACHE_NAME\s*=\s*['"]fitness-log-v25['"]/.test(sw), 'service worker cache is fitness-log-v25');
  for (const file of EXPECTED_ASSETS) {
    const rel = `'./assets/fei/${file}'`;
    assert.ok(sw.includes(rel), 'SW precache includes ' + rel);
    const urlsBlock = sw.slice(sw.indexOf('PRECACHE_URLS'), sw.indexOf('];', sw.indexOf('PRECACHE_URLS')));
    assert.equal(countOccurrences(urlsBlock, rel), 1);
  }
  const installBlock = sw.slice(sw.indexOf("addEventListener('install'"), sw.indexOf("addEventListener('message'"));
  assert.ok(installBlock.length > 20, 'install handler located');
  assert.ok(!/self\.skipWaiting\s*\(/.test(installBlock) && !/\bskipWaiting\s*\(\s*\)/.test(installBlock.replace(/\/\/[^\n]*/g, '')), 'install must not auto skipWaiting');

  // Key V2 CSS tokens.
  assert.ok(/\.fei-perch\{[\s\S]*?margin-top:auto;/.test(html), 'perch uses margin-top:auto');
  assert.ok(/\.fei-float-avatar\{[\s\S]*?width:28px;[\s\S]*?height:28px;/.test(html), 'float avatar 28x28 CSS');
  const spinStart = html.indexOf('@keyframes fei3dSpin16{');
  const spinEnd = html.indexOf('@media(prefers-reduced-motion:reduce){', spinStart);
  assert.ok(spinStart > 0 && spinEnd > spinStart, 'spin keyframes block bounds');
  const spinBlock = html.slice(spinStart, spinEnd);
  assert.ok(spinBlock.includes('6.25%') && spinBlock.includes('93.75%') && spinBlock.includes('background-position:100% 100%'), '16-frame spin keyframes present');
  assert.equal(new Set(spinBlock.match(/background-position:[^;}]+/g) || []).size, 16, '16 sprite frames on 4x4 grid');
  assert.ok(html.includes('fei-front-sit.webp') && html.includes('fei-avatar-128.webp') && html.includes('fei-face-hd.webp'), 'WebP asset filenames wired');
  const rmOverrides = html.match(/@media\(prefers-reduced-motion:reduce\)\{[\s\S]*?\.fei-perch-actor\.is-nod \.fei-studio-img,\.fei-perch-actor\.is-nod \.fei-3d-actor\{animation:none!important\}/g) || [];
  assert.ok(rmOverrides.length >= 2, 'reduced-motion explicitly disables .is-nod approval animation with matching/higher specificity in both inline CSS copies');
  assert.ok(html.includes("actor.__feiNodTimer=setTimeout(()=>{actor.classList.remove('is-nod');actor.__feiNodTimer=null},460);"), '.is-nod auto-clears after ~460ms');
});

test('FeiStudioV2 API 与渲染：perch 三态、rest 四态、28px 头像、16 帧精灵与中文 tap 微语', () => {
  const ctx = createApp(new MemoryStorage());
  const r = json(ctx, `(()=>{
    const F=FeiStudioV2;
    const perchActive=F.renderTrainPerch({mode:'active',split:'push'});
    const perchWarm=F.renderTrainPerch({mode:'warmup',split:'pull'});
    const perchCel=F.renderTrainPerch({mode:'celebrate',split:'legs'});
    const perchPR=F.renderTrainPerch({mode:'celebrate',split:'legs',isPR:true});
    const restCel=F.renderRestDepthStage({state:'celebrate',split:'push',clock:'01:20',pct:50,eyebrow:'组间休息 · 第 1 组已完成'});
    const restCelPR=F.renderRestDepthStage({state:'celebrate',split:'pull',clock:'01:20',pct:50,nextUp:'上斜哑铃卧推',isPR:true,prLabel:'最重纪录'});
    const restZen=F.renderRestDepthStage({state:'zen',split:'legs',clock:'01:20',pct:50});
    const restReady=F.renderRestDepthStage({state:'ready',split:'pull',clock:'00:08',pct:8});
    const restLead=F.renderRestDepthStage({state:'lead',split:'pull',clock:'01:20',pct:50,nextUp:'上斜哑铃卧推'});
    const avatar=F.renderFloatAvatar({split:'push'});
    const styles=F.getStyles();
    return {
      version:F.version,
      assetKeys:Object.keys(F.ASSET_FILES).sort(),
      assetUrl:F.assetUrl('pawHd'),
      quips:Array.from(F.TAP_QUIPS),
      perchActive, perchWarm, perchCel, perchPR,
      restCel, restCelPR, restZen, restReady, restLead, avatar,
      styles,
      stylesLen:styles.length
    };
  })()`);
  assert.equal(r.version, '2.0.0');
  assert.deepEqual(r.assetKeys, ['avatar128', 'faceHd', 'frontSit', 'pawHd', 'restSpinGif', 'restSpinStatic', 'sideLeft', 'sideRight', 'spin3dSprite', 'zen3dHero']);
  assert.equal(r.assetUrl, './assets/fei/fei-paw-hd.webp');
  assert.equal(r.quips.length, 5);
  for (const q of r.quips) assert.ok(!/[A-Za-z]/.test(q) && q.length >= 5, 'tap quip is Chinese: ' + q);

  assert.ok(r.perchActive.includes('class="fei-perch is-active"') && r.perchActive.includes('data-fei-perch="active"'));
  assert.ok(r.perchActive.includes('src="./assets/fei/fei-front-sit.webp"') && r.perchActive.includes('class="fei-3d-actor fei-spin-egg"'));
  assert.ok(r.perchActive.includes('菲陪你练') && r.perchActive.includes('fei-perch-copy'));

  assert.ok(r.perchWarm.includes('class="fei-perch is-warmup"') && r.perchWarm.includes('data-fei-perch="warmup"'));
  assert.ok(r.perchWarm.includes('fei-3d-actor is-sway') && !r.perchWarm.includes('<img'));
  assert.ok(r.perchWarm.includes('热身阶段'));

  assert.ok(r.perchCel.includes('fei-perch is-celebrate"') && !r.perchCel.includes('is-pr') && !r.perchCel.includes('fei-pr-halo'));
  assert.ok(r.perchCel.includes('fei-3d-actor is-spin') && r.perchCel.includes('完成本组'));
  assert.ok(r.perchPR.includes('fei-perch is-celebrate is-pr"') && r.perchPR.includes('fei-pr-halo') && r.perchPR.includes('★ 新纪录达成'));

  const assertRestSpinMarkup = (markup, label) => {
    assert.ok(markup.includes('<picture class="fei-rest-spin-picture">'), `${label}: uses spin picture element`);
    assert.ok(markup.includes('media="(prefers-reduced-motion: reduce)" srcset="./assets/fei/fei-rest-spin-squint-static.webp"'), `${label}: reduced-motion static WebP source`);
    assert.ok(markup.includes('class="fei-rest-spin-img" src="./assets/fei/fei-rest-spin-squint.gif"'), `${label}: animated spinning squinting GIF`);
    assert.ok(!markup.includes('fei-3d-actor') && !markup.includes('fei-studio-img') && !markup.includes('fei-front-sit.webp') && !markup.includes('fei-side-right.webp'), `${label}: rest depth never falls back to legacy sprite or static WebP`);
  };

  assert.ok(r.restCel.includes('class="fei-rest-depth is-celebrate"') && r.restCel.includes('data-fei-rest="celebrate"') && r.restCel.includes('data-fei-pr="0"'));
  assert.ok(r.restCel.includes('fei-rest-halo"') && !r.restCel.includes('fei-rest-halo is-pr'));
  assertRestSpinMarkup(r.restCel, 'restCel');
  assert.ok(r.restCel.includes('本组拿下 · 菲在庆祝') && r.restCel.includes('>01:20<'));
  assert.ok(r.restCel.includes('fei-rest-rail-fill" style="width:50%"'));
  assert.ok(r.restCel.includes('id="restProgress"') && r.restCel.includes('class="fei-rest-progress-sr"'));

  assert.ok(r.restCelPR.includes('fei-rest-depth is-celebrate is-pr"') && r.restCelPR.includes('data-fei-pr="1"'));
  assert.ok(r.restCelPR.includes('fei-rest-halo is-pr'));
  assertRestSpinMarkup(r.restCelPR, 'restCelPR');
  assert.ok(r.restCelPR.includes('新纪录 · 菲来庆祝') && r.restCelPR.includes('<span class="restNextUp">接下来 · <b>上斜哑铃卧推</b></span>'));
  assert.ok(r.restCelPR.includes('<span class="fei-rest-pr-chip prBadge">最重纪录</span>'));

  assert.ok(r.restZen.includes('fei-rest-depth is-zen"') && r.restZen.includes('data-fei-rest="zen"'));
  assert.ok(!r.restZen.includes('fei-rest-halo'));
  assertRestSpinMarkup(r.restZen, 'restZen');
  assert.ok(r.restZen.includes('闭眼蓄力中 · 轻点转圈'));

  assert.ok(r.restReady.includes('fei-rest-depth is-ready"') && r.restReady.includes('data-fei-rest="ready"'));
  assertRestSpinMarkup(r.restReady, 'restReady');
  assert.ok(r.restReady.includes('睁眼盯你 · 准备上场'));

  assert.ok(r.restLead.includes('fei-rest-depth is-lead"') && r.restLead.includes('data-fei-rest="lead"'));
  assertRestSpinMarkup(r.restLead, 'restLead');
  assert.ok(r.restLead.includes('fei-rest-whisper restNextUp') && r.restLead.includes('接下来 · <b>上斜哑铃卧推</b>'));

  assert.ok(r.avatar.includes('class="fei-float-avatar"') && r.avatar.includes('src="./assets/fei/fei-avatar-128.webp"'));
  assert.ok(r.avatar.includes('--fei-accent-rgb:232,122,69') && r.avatar.includes('alt="菲"'));

  assert.ok(r.styles.includes('.fei-perch{') && r.styles.includes('.fei-rest-depth{') && r.styles.includes('.fei-float-avatar{'));
  assert.ok(r.styles.includes('fei-3d-spin-4x4.webp') && r.styles.includes('background-size:400% 400%'));
  assert.ok(r.styles.includes('@media(prefers-reduced-motion:reduce)'));
  assert.ok(r.styles.includes('fei3dZenSway') && r.styles.includes('fei3dZenFrame') && r.styles.includes('fei3dSpin16') && r.styles.includes('feiApproveNod'));
  assert.ok(r.styles.includes('.fei-3d-actor.is-sway{animation:fei3dZenSway 4.2s ease-in-out infinite,fei3dZenFrame 4.2s steps(1,end) infinite}'), 'zen frame snaps remain discrete steps (no cross-frame bleed)');
  assert.ok(r.styles.includes('background-size:400% 400%') && r.styles.includes('aspect-ratio:1/1'));
  assert.ok(r.styles.includes('fei-rest-depth.is-ready') && r.styles.includes('fei-rest-depth.is-lead'));
});

test('单屏唯一菲：练中 perch 无框栖于 heroStage 底部；展开休息仅 rest-depth；celebrate 跨折叠/零休息保留', () => {
  const ctx = createApp(new MemoryStorage());
  useBlankSpace(ctx);
  const r = json(ctx, `(()=>{
    db.blank.plans[0]=[['杠铃卧推','胸',1,8],['上斜哑铃卧推','胸',2,10]];
    db.blank=normalizeSpace(db.blank,false);
    saveLocalOnly();
    newDraft(0,today(),false);
    const warm=train();
    handle('skipWarmup');
    const active=train();
    const d=S().draft,row=d.ex[currentIndex(d)],rows=ensureSetRows(d,row),rObj=rows[activeRowIndex(d,row)];
    rObj.w=62.5;rObj.r=8;syncDraftInput(d,row,rObj);lock=0;
    handle('log');
    d.deadline=Date.now()+60000;
    const loggedSetId=d.entries[d.currentSlot].at(-1).id;
    const cel=train();
    feiCelebrateUntil=Date.now()+1600;feiCelebratePR=!!d.entries[d.currentSlot].at(-1).pr;
    handle('collapseRest');
    const ccel=train();
    d.restCollapsed=false;d.deadline=0;d.activeSet=null;
    const zcel=train();
    feiCelebrateUntil=Date.now()+1600;feiCelebratePR=true;
    const zcelPR=train();
    feiCelebrateUntil=Date.now()-1;feiCelebratePR=false;
    d.restCollapsed=false;d.deadline=Date.now()+30000;d.activeSet=loggedSetId;d.restKind=null;
    const zen=train();
    d.restKind='exercise';
    const lead=train();
    d.restKind=null;d.deadline=Date.now()+8000;
    const ready=train();
    d.restKind=null;d.deadline=Date.now()+30000;
    setFeiCompanionEnabled(false);
    const offRest=train();
    d.restCollapsed=true;
    const offFloat=train();
    d.restCollapsed=false;d.deadline=0;d.activeSet=null;
    const offActive=train();
    setFeiCompanionEnabled(true);
    d.deadline=Date.now()+30000;d.activeSet=loggedSetId;d.restCollapsed=false;d.restKind=null;
    const backZen=train();
    const states=[feiRestState(60,false),feiRestState(11,false),feiRestState(10,false),feiRestState(0,false),feiRestState(60,true),feiRestState(11,true),feiRestState(10,true),feiRestState(3,true)];
    return {
      warm, active, cel, ccel, zcel, zcelPR, zen, lead, ready, offRest, offFloat, offActive, backZen,
      leadSnippet:lead.slice(lead.indexOf('fei-rest-whisper'), lead.indexOf('fei-rest-whisper')+220),
      states, clock1:feiClockText(90), clock2:feiClockText(9)
    };
  })()`);
  assert.equal(r.clock1, '01:30');
  assert.equal(r.clock2, '00:09');
  assert.deepEqual(r.states, ['zen', 'zen', 'ready', 'ready', 'lead', 'lead', 'ready', 'ready']);

  // Warmup: perch inside heroStage after reps/doneFeel; no rest depth / V1 stage.
  assert.ok(r.warm.includes('<div class="heroStage has-fei-perch">'));
  assert.equal(countOccurrences(r.warm, 'class="fei-perch '), 1);
  assert.ok(r.warm.includes('class="fei-perch is-warmup"'));
  assert.equal(countOccurrences(r.warm, 'fei-rest-depth'), 0);
  assert.ok(r.warm.indexOf('class="heroStage') < r.warm.indexOf('class="fei-perch '));
  assert.ok(r.warm.indexOf('class="fei-perch ') < r.warm.indexOf('class="setRailWrap"'));
  assert.ok(r.warm.indexOf('doneFeelPill') < r.warm.indexOf('class="fei-perch '), 'perch mounts after reps/doneFeel blocks');

  // Active: front-sit image + tap spin egg.
  assert.equal(countOccurrences(r.active, 'class="fei-perch '), 1);
  assert.ok(r.active.includes('class="fei-perch is-active"') && r.active.includes('fei-spin-egg'));
  assert.ok(r.active.includes('src="./assets/fei/fei-front-sit.webp"'));
  assert.equal(countOccurrences(r.active, 'fei-rest-depth'), 0);

  // Expanded rest celebrate: only one full visual (rest depth), perch hidden.
  assert.ok(r.cel.includes('data-fei-rest="celebrate"') && r.cel.includes('fei-rest-depth is-celebrate'));
  assert.equal(countOccurrences(r.cel, 'class="fei-perch '), 0, 'expanded rest hides perch');
  assert.equal(countOccurrences(r.cel, 'fei-rest-depth'), 1, 'expanded rest shows single rest depth');
  assert.ok(r.cel.includes('本组拿下 · 菲在庆祝'));

  // Collapsed rest during celebrate keeps 28px avatar + top celebrate perch.
  assert.ok(r.ccel.includes('class="floatRestBar"') && r.ccel.includes('fei-float-avatar'));
  assert.ok(r.ccel.includes('src="./assets/fei/fei-avatar-128.webp"'));
  assert.ok(r.ccel.includes('class="fei-perch is-celebrate"'));
  assert.equal(countOccurrences(r.ccel, 'fei-rest-depth'), 0);

  // Zero-second rest keeps celebrate on top perch; PR adds gold halo.
  assert.ok(r.zcel.includes('class="fei-perch is-celebrate"') && r.zcel.includes('fei-rest-depth') === false);
  assert.ok(r.zcelPR.includes('class="fei-perch is-celebrate is-pr"') && r.zcelPR.includes('fei-pr-halo') && r.zcelPR.includes('★ 新纪录达成'));
  assert.ok(!r.zcelPR.includes('restHero'), 'zero-second celebrate renders active hero, not rest hero');

  // After celebrate: zen >10s group rest, lead >10s between rest, ready <=10s — all use spinning squinting GIF + reduced-motion static WebP.
  assert.ok(r.zen.includes('class="fei-rest-depth is-zen"') && r.zen.includes('data-fei-rest="zen"'));
  assert.ok(r.zen.includes('src="./assets/fei/fei-rest-spin-squint.gif"') && r.zen.includes('srcset="./assets/fei/fei-rest-spin-squint-static.webp"') && r.zen.includes('闭眼蓄力中 · 轻点转圈'));
  assert.equal(countOccurrences(r.zen, 'class="fei-perch '), 0);
  assert.ok(r.lead.includes('class="fei-rest-depth is-lead"') && r.lead.includes('src="./assets/fei/fei-rest-spin-squint.gif"') && !r.lead.includes('fei-side-right.webp') && r.lead.includes('接下来 · <b>上斜卧推</b>'), 'lead whisper snippet: '+r.leadSnippet);
  assert.ok(r.ready.includes('class="fei-rest-depth is-ready"') && r.ready.includes('src="./assets/fei/fei-rest-spin-squint.gif"') && !r.ready.includes('fei-front-sit.webp') && r.ready.includes('睁眼盯你 · 准备上场'));
  assert.ok(r.backZen.includes('class="fei-rest-depth is-zen"'), 'toggling back on restores V2 rest depth');

  // Setting off: zero Fei DOM in rest/float/active and legacy rest readout remains.
  for (const [label, htmlStr] of [['offRest', r.offRest], ['offFloat', r.offFloat], ['offActive', r.offActive]]) {
    for (const needle of ['fei-perch', 'fei-rest-depth', 'fei-float-avatar', 'has-fei-perch', 'has-fei']) {
      assert.ok(!htmlStr.includes(needle), `${label}: no ${needle} when switch off`);
    }
  }
  assert.ok(r.offRest.includes('class="restBigClock num restClockBtn" id="clock"') && r.offRest.includes('class="restEyebrow"'), 'off rest keeps legacy readout with clickable timer');
  assert.ok(r.offRest.includes('id="restProgress"') && r.offRest.includes('data-a="openRestTimerSheet"') && r.offRest.includes('data-a="skip"'));
  assert.ok(r.offFloat.includes('class="floatRestBar"') && r.offFloat.includes('class="floatRestMain"') && r.offFloat.includes('floatRestSkip'));
  assert.ok(r.offActive.includes('class="heroStage"') && !r.offActive.includes('class="heroStage has-fei-perch"'));
});

test('分享卡 V2：WebP 预加载映射、PR 箔印 (442,214)、腿日柔光、照片徽记、纯中文与关闭/污染回退', async () => {
  const ctx = createApp(new MemoryStorage());
  useBlankSpace(ctx);
  const r = await runAsync(ctx, `(async()=>{
    __canvasDrawImage=true;
    async function build(sess,date,scene){
      __allTexts.length=0;__drawnImages.length=0;__arcs.length=0;
      const ret=buildShareCardDataUrl(sess,date,scene||'');
      const isPromise=!!(ret&&typeof ret.then==='function');
      const url=await ret;
      return {
        url,isPromise,
        texts:__allTexts.slice(),
        images:[...new Set(__drawnImages.map(s=>s.split('/').pop()))].sort(),
        sealArc:__arcs.some(a=>a.x===442&&a.y===214&&a.r===48)
      };
    }
    const pushSets=[
      {id:'s1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:1766200100000},
      {id:'s2',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:1766200200000}
    ];
    const push={id:'push',kind:0,startedAt:1766200000000,completedAt:1766200600000,durationSeconds:600,sets:pushSets,notes:{},samplePhotoId:''};
    const pullPR={id:'pull',kind:1,startedAt:1766200000000,completedAt:1766200600000,durationSeconds:600,notes:{},samplePhotoId:'',sets:[
      {id:'p1',exerciseId:'selector_lat_pulldown',name:'高位下拉',muscle:'背',mode:'raw',w:60,r:10,loggedAt:1766200100000,pr:'weight'},
      {id:'p2',exerciseId:'dumbbell_hammer_curl',name:'哑铃锤式弯举',muscle:'二头',mode:'raw',w:15,r:12,loggedAt:1766200200000}
    ]};
    const legs={id:'legs',kind:2,startedAt:1766200000000,completedAt:1766200600000,durationSeconds:600,notes:{},samplePhotoId:'',sets:[
      {id:'l1',exerciseId:'barbell_back_squat',name:'杠铃深蹲',muscle:'腿',mode:'raw',w:80,r:8,loggedAt:1766200100000}
    ]};
    const bw={id:'bw',kind:2,startedAt:1766200000000,completedAt:1766200600000,durationSeconds:300,notes:{},samplePhotoId:'',sets:[
      {id:'b1',exerciseId:'crunch',name:'卷腹',muscle:'核心',mode:'body',w:0,r:15,loggedAt:1766200100000}
    ]};
    const photo={id:'photo',kind:0,startedAt:1766200000000,completedAt:1766200600000,durationSeconds:600,notes:{},samplePhotoId:'plates_glow',sets:[
      {id:'ph1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:60,r:8,loggedAt:1766200100000}
    ]};
    const photoPR={id:'photoPR',kind:0,startedAt:1766200000000,completedAt:1766200600000,durationSeconds:600,notes:{},samplePhotoId:'plates_glow',sets:[
      {id:'pr1',exerciseId:'barbell_bench_press',name:'杠铃卧推',muscle:'胸',mode:'raw',w:70,r:8,loggedAt:1766200100000,pr:'reps'}
    ]};
    const custom={id:'custom',kind:0,startedAt:1766200000000,completedAt:1766200600000,durationSeconds:600,notes:{},samplePhotoId:'',sets:[
      {id:'cu1',exerciseId:'custom_bss',name:'Bulgarian Split Squat',muscle:'腿',mode:'raw',w:20,r:10,loggedAt:1766200100000}
    ]};
    const cards={
      push:await build(push,'2026-12-20',''),
      pullPR:await build(pullPR,'2026-12-20',''),
      legs:await build(legs,'2026-12-20',''),
      bw:await build(bw,'2026-12-20',''),
      photo:await build(photo,'2026-12-20','plates_glow'),
      photoPR:await build(photoPR,'2026-12-20','plates_glow'),
      custom:await build(custom,'2026-12-20','')
    };
    const imageSrcs=__imageSrcs.slice();
    setFeiCompanionEnabled(false);
    const off=await build(pullPR,'2026-12-20','');
    setFeiCompanionEnabled(true);
    __taintNext=true;
    const taint=await build(push,'2026-12-20','');
    return {cards,imageSrcs,off,taint,assetFiles:Object.values(FeiStudioV2.ASSET_FILES)};
  })()`);

  const auditChineseOnly = (texts, label, allowUserNames = []) => {
    for (const raw of texts) {
      let text = String(raw);
      for (const nm of allowUserNames) text = text.split(nm).join('');
      const stripped = text.replace(/PUSH|PULL|LEGS|REST/g, '').replace(/kg|lb/g, '');
      assert.ok(!/[A-Za-z]/.test(stripped), `${label}: leaked English text "${raw}"`);
    }
    for (const forbidden of ['NEW PR', 'FEI COMPANION', 'CALICO', 'BODYWEIGHT', 'FEI EDITION', 'FEI ·', 'EDITORIAL', 'CALIBRATED', 'SAMPLE']) {
      assert.ok(!texts.join('|').includes(forbidden), `${label}: forbidden ${forbidden}`);
    }
  };
  const basename = src => String(src || '').split('/').pop();

  // Preload covers all 10 Fei assets exactly once (share cards still only draw the studio WebP assets).
  const loadedFiles = [...new Set(r.imageSrcs.map(s => s.split('/').pop()))].sort();
  assert.deepEqual(loadedFiles, [...EXPECTED_ASSETS].sort(), 'preload covers all 10 Fei assets');
  assert.equal(r.imageSrcs.length, 10, 'asset cache loads each Fei asset once');

  const spec = [
    { key: 'push', asset: 'fei-front-sit.webp', isPR: false, seal: null, expect: ['健身记录', '菲陪你练 · 视觉特刊', '推完收工', '撑过来了', '稳推每一组，胸肩在线', '总训练量', '完成组数', '训练明细', '健身记录 · 菲陪你练', '推日 · 练后海报'] },
    { key: 'pullPR', asset: 'fei-side-left.webp', isPR: true, seal: { cx: 442, cy: 214, label: '新纪录' }, expect: ['健身记录', '新纪录达成', '拉背很稳', '全拿捏了', '高位下拉 刷新个人纪录', '★ 高位下拉 · 最重纪录', '新纪录', '拉日 · 练后海报'] },
    { key: 'legs', asset: 'fei-3d-zen-hero.webp', isPR: false, seal: null, expect: ['腿日幸存', '今天没逃腿', '蹲完还在，值得纪念', '腿日 · 练后海报'] },
    { key: 'bw', asset: 'fei-side-right.webp', isPR: false, seal: null, expect: ['菲陪你练 · 自重特刊', '自重打卡', '稳扎稳打', '无需器械，节奏同样在线', '自重训练', '完成 15 次', '腿日 · 练后海报'] },
    { key: 'photo', asset: 'fei-face-hd.webp', isPR: false, seal: null, expect: ['菲陪你练 · 推完收工', '推日 · 练后海报'] },
    { key: 'photoPR', asset: 'fei-face-hd.webp', isPR: true, seal: null, expect: ['★ 新纪录 · 菲认证', '推日 · 练后海报'] }
  ];
  for (const s of spec) {
    const card = r.cards[s.key];
    assert.equal(card.isPromise, true, `${s.key}: enabled buildShareCardDataUrl returns a Promise`);
    assert.ok(card.url.startsWith('data:image/png;base64,'), `${s.key}: PNG data URL`);
    assert.deepEqual(card.images, [s.asset], `${s.key}: hero asset mapping`);
    const joined = card.texts.join('|');
    for (const e of s.expect) assert.ok(joined.includes(e), `${s.key}: expected Chinese text ${e}`);
    if (s.seal) {
      assert.equal(card.sealArc, true, `${s.key}: gold foil seal ring drawn at (442,214)`);
      assert.ok(joined.includes('新纪录'), `${s.key}: seal label 新纪录`);
    } else {
      assert.equal(card.sealArc, false, `${s.key}: no PR foil seal`);
    }
    if (s.isPR) assert.ok(joined.includes('新纪录'), `${s.key}: PR Chinese label`);
    auditChineseOnly(card.texts, s.key);
  }
  // Static poster composition constants: asset mapping sizes, seal coords, softened legs rim.
  const heroCfgStart = html.indexOf("const heroCfg = heroKey === 'sideLeft'");
  const heroCfgEnd = html.indexOf('// Subtle foreground Swiss architectural accent bar', heroCfgStart);
  assert.ok(heroCfgStart > 0 && heroCfgEnd > heroCfgStart, 'V2 poster hero config block located');
  const posterBlock = html.slice(heroCfgStart, heroCfgEnd);
  assert.ok(posterBlock.includes("? { cx: 640, bottomY: 542, height: 378, rimDirX: -6, rimDirY: -5, bottomFade: 0.06 }"), 'pull sideLeft composition');
  assert.ok(posterBlock.includes("? { cx: 644, bottomY: 536, height: 356, rimDirX: 6, rimDirY: -5, bottomFade: 0.06 }"), 'bodyweight sideRight composition');
  assert.ok(posterBlock.includes("? { cx: 668, bottomY: 544, height: 404, rimDirX: 6, rimDirY: -5, bottomFade: 0.05 }"), 'legs zen hero composition');
  assert.ok(posterBlock.includes(": { cx: 664, bottomY: 544, height: 406, rimDirX: 6, rimDirY: -5, bottomFade: 0.05 }"), 'push frontSit composition');
  assert.ok(posterBlock.includes("const isSoftRim = isZenHero || (bodyweightOnly && split.key === 'legs');"), 'legs zen hero and bodyweight legs share soft rim branch');
  assert.ok(posterBlock.includes('const rimSoft = isSoftRim ? 0.65 : 1;'), 'legs/bodyweight-legs rim alpha softened to 65% (~35% less)');
  assert.ok(posterBlock.includes('rimStrength: (isPR ? 0.78 : 0.70) * rimSoft,'), 'rim strength multiplied by rimSoft');
  assert.ok(posterBlock.includes('rimBloom: isSoftRim ? 0.13 : 0.20,'), 'legs/bodyweight-legs rim bloom softened to 0.13 from 0.20');
  assert.ok(posterBlock.includes('rimBlur: isSoftRim ? 2.2 : 3.2,'), 'legs/bodyweight-legs rim blur softened to 2.2 from 3.2');
  assert.ok(posterBlock.includes('bloomBlur: isSoftRim ? 3.6 : 5.5,'), 'legs/bodyweight-legs bloom blur softened to 3.6 from 5.5');
  assert.ok(posterBlock.includes('backGlowAlpha: isSoftRim ? 0.17 : 0.26,'), 'legs/bodyweight-legs back glow alpha softened to 0.17 from 0.26');
  assert.ok(html.includes("const sealX = heroKey === 'sideLeft' ? 442 : (W - M - 48);") && html.includes("const sealY = heroKey === 'sideLeft' ? 214 : 212;"), 'PR seal pulled to (442,214) avoiding tail');
  assert.ok(html.includes("drawEditorialPrSeal(ctx, sealX, sealY, '新纪录');"), 'PR seal label 新纪录');
  assert.ok(html.includes('const px = W - M - 96; // 740') && html.includes('const py = 582;') && html.includes('const rad = 82;'), 'photo mode dark glass medallion at (740,582) r=82');
  assert.ok(html.includes("const badgeTxt = d.badgeTag || (isPR ? '★ 新纪录 · 菲认证' : '菲陪你练 · ' + split.badgeTag);"), 'photo Chinese badge');

  // PR photo uses Chinese PR badge and no hero cover caption; non-PR photo likewise.
  assert.ok(r.cards.photoPR.texts.some(t => t.includes('★ 新纪录 · 菲认证')));
  assert.ok(!r.cards.photoPR.texts.some(t => t.includes('菲陪你练 · 推完收工')));
  for (const key of ['photo', 'photoPR']) {
    assert.ok(!r.cards[key].texts.some(t => t === '撑过来了' || t === '稳推每一组，胸肩在线'), `${key}: photo mode must not draw hero captions`);
  }
  // Check Chinese-only watermark: only one PUSH / PULL / LEGS token allowed.
  for (const [key, token] of [['push', 'PUSH'], ['pullPR', 'PULL'], ['legs', 'LEGS'], ['bw', 'LEGS']]) {
    const matches = r.cards[key].texts.filter(t => t === token);
    assert.equal(matches.length, 1, `${key}: only oversized ${token} watermark remains English`);
  }
  // User-defined English action name is allowed (only user content carries Latin letters).
  const custom = r.cards.custom;
  assert.deepEqual(custom.images, ['fei-front-sit.webp']);
  assert.ok(custom.texts.some(t => String(t).includes('Bulgarian Split Squat')), 'user-defined action name preserved');
  auditChineseOnly(custom.texts, 'custom', ['Bulgarian Split Squat']);

  // Switch off: direct legacy poster, no Fei draw/seal, Chinese-only legacy copy.
  assert.equal(r.off.isPromise, false, 'off buildShareCardDataUrl falls back to legacy sync result');
  assert.ok(r.off.url.startsWith('data:image/png;base64,'));
  assert.deepEqual(r.off.images, [], 'off: no Fei drawImage');
  assert.equal(r.off.sealArc, false, 'off: no PR seal');
  const offJoined = r.off.texts.join('|');
  assert.ok(offJoined.includes('健身记录 · 练后分享'), 'off keeps legacy colophon');
  for (const v2 of ['菲陪你练', '★ 新纪录达成', '三花陪练 · 菲', '推完收工 · 撑过来了', '菲陪你练 · 视觉特刊']) {
    assert.ok(!offJoined.includes(v2), 'off: V2 caption removed: ' + v2);
  }
  auditChineseOnly(r.off.texts, 'off');

  // Canvas taint (file:// / CORS): rejects toDataURL but falls back gracefully to legacy PNG.
  assert.ok(r.taint.url.startsWith('data:image/png;base64,'), 'taint fallback returns PNG data URL');
  assert.ok(r.taint.texts.includes('健身记录 · 练后分享'), 'taint fallback renders legacy poster');
  assert.equal(r.taint.isPromise, true);
});

test('菲陪你练开关：默认开启、持久化、设置区 UI 与时间戳优先的同步合并', () => {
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
  assert.ok(r.htmlOn.includes('已开启') && r.htmlOn.includes('三花菲陪你练与练后分享卡'));
  assert.ok(r.htmlOff.includes('aria-checked="false"') && r.htmlOff.includes('已关闭') && r.htmlOff.includes('极简无猫界面'));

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
    const lNoStamp=mk(false,0,'s1'), rNoStamp=mk(true,0,'s1');
    const mNoStampLocalNewer=mergeFeiCompanionSetting(lNoStamp,rNoStamp,true);
    const mNoStampRemoteNewer=mergeFeiCompanionSetting(lNoStamp,rNoStamp,false);
    return {
      a, mA:{fei:mA.settings.feiCompanion,at:mA.settings.feiCompanionAt,sess:mA.days['2026-12-20'].sessions[0].id},
      mB:{fei:mB.settings.feiCompanion,at:mB.settings.feiCompanionAt},
      mNone:{has:Object.prototype.hasOwnProperty.call(mNone.settings,'feiCompanion'),keys:Object.keys(mNone.settings)},
      mA2:{fei:mA2.settings.feiCompanion,at:mA2.settings.feiCompanionAt},
      mNoStampLocalNewer, mNoStampRemoteNewer
    };
  })()`);
  assert.deepEqual(merge.a, { explicit: true, value: false, at: 2000 });
  assert.deepEqual(merge.mA, { fei: false, at: 2000, sess: 's1' });
  assert.deepEqual(merge.mB, { fei: true, at: 3000 });
  assert.deepEqual(merge.mNone, { has: false, keys: [] });
  assert.deepEqual(merge.mA2, { fei: false, at: 2000 }, 'stale remote true@1000 must not overwrite local false@2000');
  assert.deepEqual(merge.mNoStampLocalNewer, { explicit: true, value: false, at: 0 });
  assert.deepEqual(merge.mNoStampRemoteNewer, { explicit: true, value: true, at: 0 });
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
if (process.exitCode) console.error(`\n${passed}/${tests.length} fei-companion tests passed`);
else console.log(`\n${passed}/${tests.length} fei-companion tests passed`);

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const previewRoot = path.join(repoRoot, 'preview');
const feiDir = path.join(previewRoot, 'assets', 'fei');
const htmlPath = path.join(previewRoot, 'index.html');
const swPath = path.join(previewRoot, 'sw.js');
const html = fs.readFileSync(htmlPath, 'utf8');
const swSource = fs.readFileSync(swPath, 'utf8');

const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
assert.ok(scriptMatch, 'preview/index.html should contain an inline script');
const bootstrapMarker = 'render();initFeedbackFab();initSelfHostSync();';
const markerIndex = scriptMatch[1].indexOf(bootstrapMarker);
assert.ok(markerIndex > 0, 'preview script bootstrap marker not found');
const coreScript = scriptMatch[1].slice(0, markerIndex);

const ASSET_DIMS = {
  'fei-front-sit.webp': [432, 560],
  'fei-side-left.webp': [620, 550],
  'fei-side-right.webp': [620, 484],
  'fei-3d-zen-hero.webp': [319, 491],
  'fei-3d-spin-4x4.webp': [768, 768],
  'fei-face-hd.webp': [357, 360],
  'fei-avatar-128.webp': [128, 128],
  'fei-paw-hd.webp': [144, 300],
  'fei-action-push.webp': [743, 760],
  'fei-action-pull.webp': [760, 692],
  'fei-action-legs.webp': [760, 680],
  'fei-ink-push.webp': [744, 758],
  'fei-ink-pull.webp': [760, 691],
  'fei-ink-legs.webp': [760, 644],
  'fei-bauhaus-push.webp': [744, 754],
  'fei-bauhaus-pull.webp': [760, 674],
  'fei-bauhaus-legs.webp': [760, 672],
  'fei-vinyl-push.webp': [744, 759],
  'fei-vinyl-pull.webp': [760, 658],
  'fei-vinyl-legs.webp': [760, 636],
  'fei-rest-spin-squint.gif': [400, 400],
  'fei-rest-spin-squint-static.webp': [400, 400]
};
const ALL_FEI_FILES = Object.keys(ASSET_DIMS).sort();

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

function pathBBox(ops) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const add = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const op of ops || []) {
    if (op.op === 'moveTo' || op.op === 'lineTo') add(op.x, op.y);
    if (op.op === 'arcTo') { add(op.x1, op.y1); add(op.x2, op.y2); }
    if (op.op === 'rect' || op.op === 'quad') add(op.x, op.y);
    if (op.op === 'arc' || op.op === 'ellipse') { add(op.x - op.r, op.y - op.r); add(op.x + op.r, op.y + op.r); }
  }
  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function createFakeCanvas(contextObject) {
  const texts = [];
  const fillRects = [];
  const fills = [];
  const strokes = [];
  const ellipses = [];
  const arcs = [];
  const drawImages = [];
  const gradients = [];
  const lineDashes = [];
  const measureCalls = [];
  const stack = [];
  let pathOps = [];

  const ctx = {
    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: '', lineJoin: '',
    textAlign: 'left', textBaseline: 'alphabetic', globalAlpha: 1,
    globalCompositeOperation: 'source-over', filter: 'none',
    imageSmoothingEnabled: true, imageSmoothingQuality: '',
    _tx: 0, _ty: 0, _sx: 1, _sy: 1,
    save() {
      stack.push({
        font: this.font, fillStyle: this.fillStyle, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth,
        lineCap: this.lineCap, lineJoin: this.lineJoin, textAlign: this.textAlign, textBaseline: this.textBaseline,
        globalAlpha: this.globalAlpha, globalCompositeOperation: this.globalCompositeOperation, filter: this.filter,
        _tx: this._tx, _ty: this._ty, _sx: this._sx, _sy: this._sy
      });
    },
    restore() {
      const s = stack.pop();
      if (s) Object.assign(this, s);
    },
    translate(x, y) { this._tx += x * this._sx; this._ty += y * this._sy; },
    scale(x, y) { this._sx *= x; this._sy *= y; },
    rotate() {},
    setLineDash(arr) { lineDashes.push(Array.isArray(arr) ? arr.slice() : []); },
    measureText(text) {
      const match = String(this.font).match(/(\d+(?:\.\d+)?)px/);
      const size = match ? Number(match[1]) : 16;
      let width = 0;
      for (const ch of String(text)) width += ch.charCodeAt(0) > 255 ? size : size * 0.58;
      measureCalls.push({ text: String(text), font: this.font, size, width });
      return { width };
    },
    fillText(text, x, y) {
      texts.push({
        text: String(text), x, y, font: this.font, fillStyle: this.fillStyle,
        textAlign: this.textAlign, globalAlpha: this.globalAlpha, filter: this.filter
      });
    },
    strokeText(text, x, y) {
      texts.push({ text: String(text), x, y, font: this.font, fillStyle: this.strokeStyle, textAlign: this.textAlign, stroked: true });
    },
    fillRect(x, y, w, h) {
      fillRects.push({
        x, y, w, h, fillStyle: this.fillStyle, globalAlpha: this.globalAlpha,
        filter: this.filter, tx: this._tx, ty: this._ty
      });
    },
    strokeRect() {},
    beginPath() { pathOps = []; },
    closePath() { pathOps.push({ op: 'close' }); },
    moveTo(x, y) { pathOps.push({ op: 'moveTo', x: this._tx + x * this._sx, y: this._ty + y * this._sy }); },
    lineTo(x, y) { pathOps.push({ op: 'lineTo', x: this._tx + x * this._sx, y: this._ty + y * this._sy }); },
    arc(x, y, r, start, end) {
      const rec = { x: this._tx + x * this._sx, y: this._ty + y * this._sy, r: r * Math.abs(this._sx), start, end };
      const arcIndex = arcs.length;
      pathOps.push({ op: 'arc', ...rec, arcIndex });
      arcs.push({ ...rec, strokeStyle: '', lineWidth: 0, fillStyle: '', globalAlpha: 1 });
    },
    arcTo(x1, y1, x2, y2, r) {
      pathOps.push({
        op: 'arcTo', r,
        x1: this._tx + x1 * this._sx, y1: this._ty + y1 * this._sy,
        x2: this._tx + x2 * this._sx, y2: this._ty + y2 * this._sy
      });
    },
    ellipse(x, y, rx, ry, rotation, start, end) {
      const rec = {
        x: this._tx + x * this._sx, y: this._ty + y * this._sy,
        rx: rx * Math.abs(this._sx), ry: ry * Math.abs(this._sy), rotation, start, end
      };
      const ellipseIndex = ellipses.length;
      pathOps.push({ op: 'ellipse', ...rec, ellipseIndex });
      ellipses.push({ ...rec, fillStyle: '', strokeStyle: '', filter: this.filter, globalAlpha: this.globalAlpha });
    },
    rect(x, y, w, h) {
      pathOps.push({ op: 'rect', x: this._tx + x * this._sx, y: this._ty + y * this._sy, w: w * this._sx, h: h * this._sy });
    },
    bezierCurveTo() { pathOps.push({ op: 'bezier' }); },
    quadraticCurveTo(x1, y1, x2, y2) {
      pathOps.push({
        op: 'quad', x1: this._tx + x1 * this._sx, y1: this._ty + y1 * this._sy,
        x: this._tx + x2 * this._sx, y: this._ty + y2 * this._sy
      });
    },
    fill() {
      for (const op of pathOps) {
        if (op.op === 'arc' && op.arcIndex != null) {
          arcs[op.arcIndex].fillStyle = this.fillStyle;
          arcs[op.arcIndex].globalAlpha = this.globalAlpha;
        }
        if (op.op === 'ellipse' && op.ellipseIndex != null) {
          ellipses[op.ellipseIndex].fillStyle = this.fillStyle;
          ellipses[op.ellipseIndex].globalAlpha = this.globalAlpha;
        }
      }
      fills.push({
        kind: 'fill', fillStyle: this.fillStyle, strokeStyle: this.strokeStyle,
        globalAlpha: this.globalAlpha, filter: this.filter, path: pathOps.slice(),
        bbox: pathBBox(pathOps), tx: this._tx, ty: this._ty,
        globalCompositeOperation: this.globalCompositeOperation
      });
    },
    stroke() {
      for (const op of pathOps) {
        if (op.op === 'arc' && op.arcIndex != null) {
          arcs[op.arcIndex].strokeStyle = this.strokeStyle;
          arcs[op.arcIndex].lineWidth = this.lineWidth;
          arcs[op.arcIndex].globalAlpha = this.globalAlpha;
        }
        if (op.op === 'ellipse' && op.ellipseIndex != null) {
          ellipses[op.ellipseIndex].strokeStyle = this.strokeStyle;
          ellipses[op.ellipseIndex].lineWidth = this.lineWidth;
          ellipses[op.ellipseIndex].globalAlpha = this.globalAlpha;
        }
      }
      strokes.push({
        kind: 'stroke', strokeStyle: this.strokeStyle, lineWidth: this.lineWidth,
        globalAlpha: this.globalAlpha, filter: this.filter, path: pathOps.slice(),
        bbox: pathBBox(pathOps), tx: this._tx, ty: this._ty
      });
    },
    clip() {},
    drawImage(img, x, y, w, h) {
      const iw = img && (img.naturalWidth || img.width) || 0;
      const ih = img && (img.naturalHeight || img.height) || 0;
      drawImages.push({
        src: img && (img.src || img.__src) ? String(img.src || img.__src) : '',
        isCanvas: !!(img && img.__fakeCanvas),
        x, y, w: w === undefined ? iw : w, h: h === undefined ? ih : h,
        nw: iw,
        nh: ih,
        filter: this.filter, globalAlpha: this.globalAlpha,
        globalCompositeOperation: this.globalCompositeOperation,
        tx: this._tx, ty: this._ty
      });
    },
    createLinearGradient(x0, y0, x1, y1) {
      const g = { type: 'linear', x0, y0, x1, y1, stops: [] };
      g.addColorStop = (offset, color) => { g.stops.push({ offset, color }); };
      gradients.push(g);
      return g;
    },
    createRadialGradient(x0, y0, r0, x1, y1, r1) {
      const g = { type: 'radial', x0, y0, r0, x1, y1, r1, stops: [] };
      g.addColorStop = (offset, color) => { g.stops.push({ offset, color }); };
      gradients.push(g);
      return g;
    }
  };
  if (!contextObject.__withDrawImage) ctx.drawImage = undefined;
  if (contextObject.__withCreatePattern) {
    ctx.createPattern = () => ({ __pattern: true });
    ctx.createImageData = (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
    ctx.putImageData = () => {};
  }

  const canvas = {
    __fakeCanvas: true,
    width: 0,
    height: 0,
    getContext(kind) { assert.equal(kind, '2d'); return ctx; },
    toDataURL(mime) {
      assert.equal(mime, 'image/png');
      return canvas.__toDataURLResult || 'data:image/png;base64,FAKE';
    }
  };
  if (contextObject.__toBlobNull) {
    canvas.toBlob = (cb, mime) => {
      assert.equal(mime, 'image/png');
      setTimeout(() => cb(null), 0);
    };
  } else if (contextObject.__withToBlob) {
    canvas.toBlob = (cb, mime) => {
      assert.equal(mime, 'image/png');
      setTimeout(() => cb({ type: 'image/png', __dataUrl: 'data:image/png;base64,FAKEBLOB' }), 0);
    };
  }
  return {
    canvas, ctx, texts, fillRects, fills, strokes, ellipses, arcs, drawImages, gradients, lineDashes, measureCalls,
    fillsByBBox(h, w, fillStyle) {
      return fills.filter(f => f.bbox && Math.abs(f.bbox.h - h) <= 0.75 && (w == null || Math.abs(f.bbox.w - w) <= 1) && (fillStyle == null || f.fillStyle === fillStyle));
    }
  };
}

class FakeImage {
  constructor() {
    this.naturalWidth = 0; this.naturalHeight = 0;
    this.width = 0; this.height = 0;
    this.complete = false; this._src = '';
    this.onload = null; this.onerror = null;
  }
  set src(value) {
    this._src = String(value);
    const file = this._src.split('/').pop().split('?')[0];
    const dims = ASSET_DIMS[file] || [1600, 1200];
    this.naturalWidth = dims[0]; this.naturalHeight = dims[1];
    this.width = dims[0]; this.height = dims[1];
    setTimeout(() => { this.complete = true; if (typeof this.onload === 'function') this.onload(); }, 0);
  }
  get src() { return this._src; }
}

class FakeFileReader {
  constructor() { this.result = null; this.error = null; this.onload = null; this.onerror = null; this.onabort = null; }
  readAsDataURL(blob) {
    setTimeout(() => {
      const type = (blob && blob.type) || 'image/png';
      this.result = (blob && blob.__dataUrl) || ('data:' + type + ';base64,FILEBLOB');
      if (typeof this.onload === 'function') this.onload();
    }, 0);
  }
}

function createApp(storage, options = {}) {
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
        const fake = createFakeCanvas(contextObject);
        contextObject.__canvases.push(fake);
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
    Image: FakeImage,
    FileReader: options.noFileReader ? undefined : FakeFileReader,
    __withDrawImage: false,
    __withCreatePattern: false,
    __toBlobNull: false,
    __withToBlob: false,
    __canvases: [],
    __lastCanvas: null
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

function newCtx(options) {
  const storage = new MemoryStorage({ fitness_share_theme_v1: 'iron' });
  const ctx = createApp(storage, options);
  useBlankSpace(ctx);
  return ctx;
}

function buildSyncInfo(ctx, session, date, sceneId = '') {
  return json(ctx, `(()=>{
    const sess=${JSON.stringify(session)};
    __lastCanvas=null;
    __canvases.length=0;
    const url=buildShareCardDataUrl(sess,${JSON.stringify(date)},${JSON.stringify(sceneId)});
    const c=__canvases.find(x=>x.canvas.width===900)||__lastCanvas;
    return {url,isPromise:!!(url&&typeof url.then==='function'),height:c.canvas.height,width:c.canvas.width,
      texts:c.texts,fillRects:c.fillRects,fills:c.fills,strokes:c.strokes,ellipses:c.ellipses,arcs:c.arcs,
      drawImages:c.drawImages,gradients:c.gradients,lineDashes:c.lineDashes,canvases:__canvases.length,
      data:buildShareCardV2Data(sess,${JSON.stringify(date)},${JSON.stringify(sceneId)}),
      plan:shareCardPlan(sess)};
  })()`);
}

function renderDirect(ctx, session, date, sceneId, imgSpec) {
  const res = json(ctx, `(()=>{
    __withDrawImage=true;
    __canvases.length=0;__lastCanvas=null;
    const sess=${JSON.stringify(session)};
    const data=buildShareCardV2Data(sess,${JSON.stringify(date)},${JSON.stringify(sceneId)});
    const imgs={};
    const spec=${JSON.stringify(imgSpec || {})};
    for(const [k,v] of Object.entries(spec)){
      imgs[k]={src:v.src,naturalWidth:v.nw,naturalHeight:v.nh,width:v.nw,height:v.nh};
    }
    const canvas=document.createElement('canvas');
    window.__mainFake=__lastCanvas;
    FeiStudioV2.renderPlanAPosterSync(canvas,data,imgs);
    const main=window.__mainFake;
    const off=__canvases.slice(1);
    const out={data,main:{width:main.canvas.width,height:main.canvas.height,texts:main.texts,fillRects:main.fillRects,
      fills:main.fills,strokes:main.strokes,ellipses:main.ellipses,arcs:main.arcs,drawImages:main.drawImages,gradients:main.gradients},
      off:off.map(f=>({w:f.canvas.width,h:f.canvas.height,drawImages:f.drawImages,fillRects:f.fillRects})),
      canvasCount:__canvases.length};
    __withDrawImage=false;
    return out;
  })()`);
  return res;
}

function findText(texts, pred) {
  return texts.find(t => (typeof pred === 'string' ? t.text === pred : pred(t)));
}

function allTextsJoined(info) {
  return info.texts.map(t => t.text).join('|');
}

function assertChinesePlanA(info, label) {
  for (const raw of info.texts) {
    const text = String(raw.text);
    const stripped = text.replace(/Top 6/g, '').replace(/kg|lb/g, '');
    assert.ok(!/[A-Za-z]/.test(stripped), `${label}: Chinese-only poster leaked English text "${text}"`);
  }
  const joined = allTextsJoined(info);
  for (const forbidden of ['TOTAL VOLUME', 'AVG REST', 'EDITORIAL', 'CALIBRATED', 'SAMPLE', 'NEW PR', 'FEI', 'PUSH', 'PULL', 'LEGS', 'REST', 'BODYWEIGHT', 'EDITORIAL POSTER', '练后海报', '完成组数', '平均休息', '平均重量', '平均次数']) {
    assert.ok(!joined.includes(forbidden), `${label}: must not keep legacy copy ${forbidden}`);
  }
}

test('Plan A 动态高度与空状态：980 / 1074 / 1240 / 1406 与空文案、分区标题', () => {
  const ctx = newCtx();
  const mkSet = (id, exId, name, w, r) => ({ id, exerciseId: exId, name, muscle: '胸', mode: 'raw', w, r });
  const sess = (id, sets) => ({ id, kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 600, sets, notes: {}, samplePhotoId: '' });
  const r0 = buildSyncInfo(ctx, sess('h0', []), '2026-12-20');
  assert.equal(r0.plan.height, 980);
  assert.equal(r0.plan.empty, true);
  assert.equal(r0.height, 980);
  assert.equal(r0.width, 900);
  assert.ok(r0.texts.some(t => t.text === '本次训练已完成 · 暂无已完成正式组明细'));
  assert.ok(allTextsJoined(r0).includes('动作战绩明细  ·  0 项核心动作'));
  assert.ok(r0.data.empty && r0.data.emptyText === '本次训练已完成 · 暂无已完成正式组明细');
  assert.ok(!r0.texts.some(t => /^\d{2}$/.test(t.text) && t.x >= 56 && t.x < 100), 'empty poster has no cell index numbers');
  assert.equal(r0.data.selectedTop6, false);

  const mkExercises = n => {
    const sets = [];
    for (let i = 0; i < n; i++) {
      sets.push(mkSet('s' + i, 'exercise_' + i, '动作' + i, 30 + i, 10));
    }
    return sets;
  };
  const expected = [[1, 1074], [2, 1074], [3, 1240], [4, 1240], [5, 1406], [6, 1406]];
  for (const [n, h] of expected) {
    const r = buildSyncInfo(ctx, sess('h' + n, mkExercises(n)), '2026-12-20');
    assert.equal(r.plan.height, h, `${n} exercises plan height`);
    assert.equal(r.height, h, `${n} exercises canvas height`);
    assert.equal(r.plan.empty, false);
    assert.equal(r.plan.count, undefined);
    assert.equal(r.plan.exercises.length, n);
    assert.equal(r.plan.selectedTop6, false);
    assert.ok(allTextsJoined(r).includes(`动作战绩明细  ·  ${n} 项核心动作`), `${n} exercises matrix title`);
    const footer = `健身记录  ·  推日训练  ·  菲`;
    const footerText = r.texts.find(t => t.text === footer);
    assert.ok(footerText, 'footer drawn');
    assert.ok(Math.abs(footerText.y - (h - 30)) < 0.01, 'footer pinned to dynamic height');
    for (let i = 0; i < n; i++) assert.ok(r.texts.some(t => t.text === '动作' + i), 'exercise cell ' + i);
    assert.ok(r.texts.some(t => t.text === '总训练量'));
    assert.ok(r.texts.some(t => t.text === '正式组数') && r.texts.some(t => t.text === '训练时长') && r.texts.some(t => t.text === '平均组休'));
    assertChinesePlanA(r, 'height ' + n);
  }

  const r7 = buildSyncInfo(ctx, sess('h7', mkExercises(7)), '2026-12-20');
  assert.equal(r7.plan.height, 1406);
  assert.equal(r7.plan.exercises.length, 6);
  assert.equal(r7.plan.totalExerciseCount, 7);
  assert.equal(r7.plan.selectedTop6, true);
  assert.equal(r7.height, 1406);
  const joined7 = allTextsJoined(r7);
  assert.ok(joined7.includes('动作战绩明细'));
  assert.ok(joined7.includes('共 7 项动作 · 精选 Top 6'));
  assert.ok(!joined7.includes('动作战绩明细  ·  6 项核心动作'), 'top6 uses suffix instead of core count title');
});

test('Top 6 排序：正式训练量降序、PR 强制置顶、热身排除、自重按次数与并列稳定', () => {
  const ctx = newCtx();
  const mk = (id, name, w, r, extra = {}) => ({ id, exerciseId: 'ex_' + id, name, muscle: '胸', mode: 'raw', w, r, ...extra });
  // A has huge warmup volume that must be excluded; B has a PR and lower formal volume.
  const sets = [
    { ...mk('a0', 'A 动作', 200, 10, { warmup: true }), exerciseId: 'ex_a1' },
    mk('a1', 'A 动作', 100, 8),            // A formal volume 800
    mk('b1', 'B 动作', 150, 5, { pr: 'weight' }), // B 750 + PR -> top
    mk('c1', 'C 动作', 50, 10),           // C 500
    mk('d1', 'D 动作', 40, 10),           // D 400
    mk('e1', 'E 动作', 30, 10),           // E 300
    mk('f1', 'F 动作', 20, 10),           // F 200
    mk('g1', 'G 动作', 10, 10),           // G 100
    mk('h1', 'H 动作', 5, 10)             // H 50
  ];
  const sess = { id: 'top6', kind: 1, startedAt: 1, completedAt: 2, durationSeconds: 1800, sets, notes: {}, samplePhotoId: '' };
  const r = buildSyncInfo(ctx, sess, '2026-12-20');
  assert.equal(r.plan.selectedTop6, true);
  assert.equal(r.plan.totalExerciseCount, 8);
  assert.equal(r.plan.height, 1406);
  assert.equal(r.plan.exercises.length, 6);
  assert.deepEqual(r.plan.exercises.map(e => e.name), ['B 动作', 'A 动作', 'C 动作', 'D 动作', 'E 动作', 'F 动作']);
  const exA = r.plan.exercises.find(e => e.name === 'A 动作');
  assert.equal(exA.formalVolume, 800, 'warmup excluded from formal volume');
  assert.equal(exA.formalReps, 8);
  assert.equal(exA.warmupCount, 1);
  const exB = r.plan.exercises[0];
  assert.equal(exB.isPR, true);
  assert.equal(exB.formalVolume, 750);
  assert.equal(r.data.exercises[0].isPR, true);
  assert.equal(r.data.exercises[0].loadText, '150 kg × 5');
  assert.ok(allTextsJoined(r).includes('共 8 项动作 · 精选 Top 6'));
  const joined = allTextsJoined(r);
  for (const name of ['B 动作', 'A 动作', 'C 动作', 'D 动作', 'E 动作', 'F 动作']) assert.ok(joined.includes(name));
  assert.ok(!joined.includes('G 动作') && !joined.includes('H 动作'), 'excluded exercises are not drawn');
  assert.ok(joined.includes('★  新纪录 · B 动作 150 kg × 5'));
  assert.ok(joined.includes('新纪录'));

  // Ties keep original order.
  const tieSets = [];
  const tieVols = [100, 200, 200, 100, 50, 100, 50];
  tieVols.forEach((v, i) => tieSets.push(mk('t' + i, '并列' + i, v, 10)));
  const tieSess = { id: 'tie', kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 600, sets: tieSets, notes: {}, samplePhotoId: '' };
  const rt = buildSyncInfo(ctx, tieSess, '2026-12-20');
  assert.deepEqual(rt.plan.exercises.map(e => e.name), ['并列1', '并列2', '并列0', '并列3', '并列5', '并列4']);

  // Bodyweight-only session (>6 exercises) sorts by formal reps, warmup reps excluded.
  const bwSets = [];
  const reps = [30, 20, 25, 10, 20, 5, 15];
  reps.forEach((n, i) => {
    bwSets.push({ id: 'bw-w' + i, exerciseId: 'bw_' + i, name: '自重' + i, muscle: '核心', mode: 'body', w: 0, r: 99, warmup: true });
    bwSets.push({ id: 'bw-' + i, exerciseId: 'bw_' + i, name: '自重' + i, muscle: '核心', mode: 'body', w: 0, r: n });
  });
  const bwSess = { id: 'bw-top6', kind: 2, startedAt: 1, completedAt: 2, durationSeconds: 900, sets: bwSets, notes: {}, samplePhotoId: '' };
  const rb = buildSyncInfo(ctx, bwSess, '2026-12-20');
  assert.equal(rb.data.bodyweightOnly, true);
  assert.deepEqual(rb.plan.exercises.map(e => e.name), ['自重0', '自重2', '自重1', '自重4', '自重6', '自重3']);
  assert.equal(rb.plan.exercises[0].formalReps, 30);
  assert.equal(rb.plan.exercises[0].formalVolume, 0);
  assert.equal(rb.plan.exercises[1].formalReps, 25);
  assert.equal(rb.plan.exercises[2].formalReps, 20);
  assert.ok(rb.texts.some(t => t.text === '完成总次数'));
  const bwData = rb.data;
  assert.equal(bwData.volStr, '125');
  assert.equal(bwData.deltaText.startsWith('完成 125 次'), true);
  assert.ok(rb.texts.some(t => t.text === '125'));
  assert.ok(rb.texts.some(t => t.text === '次' && t.font.includes('24px')));
  assert.ok(rb.texts.some(t => t.text === '自重 × 30'));
  assert.ok(rb.texts.some(t => t.text === '自重 × 25'));
  const joinedBw = allTextsJoined(rb);
  assert.ok(joinedBw.includes('共 7 项动作 · 精选 Top 6'));
  assertChinesePlanA(rb, 'bw top6');

  // Mixed session with some weighted sets: bodyweight exercises rank by formal volume (0), not reps.
  const mixedSets = reps.map((n, i) => ({ id: 'mx' + i, exerciseId: 'mx_' + i, name: '混' + i, muscle: '核心', mode: 'body', w: 0, r: n }));
  mixedSets.push(mk('m-w', '配重', 10, 5));
  const mixedSess = { id: 'mixed-rank', kind: 2, startedAt: 1, completedAt: 2, durationSeconds: 900, sets: mixedSets, notes: {}, samplePhotoId: '' };
  const rm = buildSyncInfo(ctx, mixedSess, '2026-12-20');
  assert.equal(rm.data.bodyweightOnly, false);
  assert.deepEqual(rm.plan.exercises.map(e => e.name), ['配重', '混0', '混1', '混2', '混3', '混4']);
});

test('真实数据规则：单侧/总重/混合单位、长名与长负重缩放、热身仅组、缺失时长组休、正向差值', () => {
  const ctx = newCtx();
  const set = (id, exId, name, w, r, extra = {}) => ({ id, exerciseId: exId, name, muscle: '胸', mode: 'raw', w, r, ...extra });
  const loadSets = [
    set('p1', 'per_ex', '单侧哑铃推举', 26, 10, { side: 'both', plateScope: 'perSide' }),
    set('p2', 'per_ex', '单侧哑铃推举', 26, 10, { side: 'both', plateScope: 'perSide' }),
    set('t1', 'total_ex', '总重杠铃推举', 60, 8, { side: 'total', plateScope: 'total' }),
    set('t2', 'total_ex', '总重杠铃推举', 60, 8, { side: 'total', plateScope: 'total' }),
    set('m1', 'mixed_ex', '混合挂片推举', 15, 10, { side: 'both', plateScope: 'perSide' }),
    set('m2', 'mixed_ex', '混合挂片推举', 30, 8, { side: 'total', plateScope: 'total' })
  ];
  const loadSess = { id: 'loads', kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 900, sets: loadSets, notes: {}, samplePhotoId: '' };
  const rl = buildSyncInfo(ctx, loadSess, '2026-12-20');
  const byId = Object.fromEntries(rl.data.exercises.map(e => [e.formalCount + ':' + e.loadText, e]));
  const per = rl.data.exercises.find(e => e.loadText === '单侧 26 kg × 10');
  const tot = rl.data.exercises.find(e => e.loadText === '总重 60 kg × 8');
  const mix = rl.data.exercises.find(e => e.loadText === '平均 9 次 · 2 组');
  assert.ok(per && tot && mix, 'single/total/mixed load cells present');
  assert.equal(per.scopeLabel, '单侧'); assert.equal(per.avgWeight, 26); assert.equal(per.avgReps, 10); assert.equal(per.setsText, '2 组');
  assert.equal(tot.scopeLabel, '总重'); assert.equal(tot.avgWeight, 60); assert.equal(tot.avgReps, 8);
  assert.equal(mix.scopeLabel, '单侧/总重'); assert.equal(mix.avgWeight, null); assert.equal(mix.avgReps, 9); assert.equal(mix.setsText, '2 组');
  assert.equal(rl.data.volStr, '1,870');
  assert.equal(rl.data.totalVolume, 1870);
  assert.equal(byId[undefined], undefined);
  const joinedLoads = allTextsJoined(rl);
  assert.ok(joinedLoads.includes('单侧 26 kg × 10'));
  assert.ok(joinedLoads.includes('总重 60 kg × 8'));
  assert.ok(joinedLoads.includes('平均 9 次 · 2 组'));
  assert.ok(joinedLoads.includes('动作战绩明细  ·  3 项核心动作'));
  assert.ok(!joinedLoads.includes('单侧/总重 ·'), 'mixed poster uses average reps fallback, not per-side average weight');
  assert.ok(!joinedLoads.includes('23.5') && !joinedLoads.includes('45'), 'mixed load never averages single-side with total');
  assertChinesePlanA(rl, 'loads');

  // Warmup-only exercise cell shows em dash and warmup count, winning against the dropout copy.
  const warmSets = [
    set('w1', 'warm_only', '只热身动作', 20, 10, { warmup: true }),
    set('f1', 'formal_ex', '正式动作', 40, 8)
  ];
  const warmSess = { id: 'warm-cell', kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 600, sets: warmSets, notes: {}, samplePhotoId: '' };
  const rw = buildSyncInfo(ctx, warmSess, '2026-12-20');
  const warmCell = rw.data.exercises.find(e => e.name === '只热身动作');
  assert.equal(warmCell.formalCount, 0);
  assert.equal(warmCell.warmupCount, 1);
  assert.equal(warmCell.loadText, '—');
  assert.equal(warmCell.setsText, '热身 1 组');
  assert.equal(warmCell.vol, 0);
  assert.ok(rw.texts.some(t => t.text === '—' && t.fillStyle === 'rgba(204, 212, 222, 0.55)'), 'warmup-only load is drawn as muted em dash');
  assert.ok(rw.texts.some(t => t.text === '热身 1 组'));
  assert.equal(rw.data.totalExerciseCount, 2);
  assert.equal(rw.data.volStr, '320');
  assert.equal(rw.plan.exercises[0].warmupCount, 1);

  // Long exercise name shrinks to 15px and ellipsizes; load text over 320px shrinks to 24px without ellipsis.
  const longName = '超长动作名称测试'.repeat(5);
  const shrinkSets = [
    set('ln1', 'long_name_ex', longName, 30, 10),
    set('sh1', 'short_name_ex', '短名', 20, 10),
    set('lg1', 'long_load_ex', '超长负重', 999.99, 999, { side: 'both', plateScope: 'perSide' }),
    set('lg2', 'long_load_ex', '超长负重', 999.99, 998, { side: 'both', plateScope: 'perSide' })
  ];
  const shrinkSess = { id: 'shrink', kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 600, sets: shrinkSets, notes: {}, samplePhotoId: '' };
  const rs = buildSyncInfo(ctx, shrinkSess, '2026-12-20');
  const longNameText = rs.texts.find(t => t.text.startsWith('超长动作名称测试') && t.text.endsWith('…'));
  assert.ok(longNameText, 'long name is ellipsized');
  assert.ok(longNameText.font.includes('700 15px'), 'long name shrinks to 15px: ' + longNameText.font);
  assert.equal(Array.from(longNameText.text).length, 17, '15px ellipsis keeps 16 chars + ellipsis: ' + Array.from(longNameText.text).length);
  const shortNameText = rs.texts.find(t => t.text === '短名');
  assert.ok(shortNameText && shortNameText.font.includes('700 22px'), 'short name stays 22px');
  const longLoadText = rs.texts.find(t => t.text === '单侧 999.99 kg × 998.5');
  assert.ok(longLoadText, 'long load drawn in full');
  assert.ok(longLoadText.font.includes('700 24px'), 'long load shrinks to 24px: ' + longLoadText.font);
  const longCell = rs.data.exercises.find(e => e.name === '超长负重');
  assert.equal(longCell.loadText, '单侧 999.99 kg × 998.5');
  assert.equal(longCell.avgWeight, 999.99);
  assert.equal(longCell.avgReps, 998.5);

  // Missing duration/rest.
  const missSess = { id: 'missing', kind: 0, startedAt: 1, completedAt: 1, durationSeconds: 0, sets: [set('ms1', 'barbell_bench_press', '杠铃卧推', 40, 8)], notes: {}, samplePhotoId: '' };
  const rmiss = buildSyncInfo(ctx, missSess, '2026-12-20');
  assert.equal(rmiss.data.durationStr, '—');
  assert.equal(rmiss.data.avgRestStr, '—');
  assert.deepEqual(rmiss.data.cols, [['正式组数', '1 组'], ['训练时长', '—'], ['平均组休', '—']]);
  assert.ok(rmiss.texts.some(t => t.text === '—'), 'missing duration/rest rendered as dash');

  // Lower than previous volume: no negative sign / drop percentage, neutral color; first-ever session also neutral.
  const prevSess = { id: 'prev-hi', kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 600, sets: [set('ph1', 'barbell_bench_press', '杠铃卧推', 100, 10)], notes: {}, samplePhotoId: '' };
  const curLow = { id: 'cur-low', kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 600, sets: [set('cl1', 'barbell_bench_press', '杠铃卧推', 50, 10)], notes: {}, samplePhotoId: '' };
  run(ctx, `rec('2026-12-19').sessions.push(${JSON.stringify(prevSess)}); true`);
  const rDown = buildSyncInfo(ctx, curLow, '2026-12-20');
  assert.equal(rDown.data.deltaPositive, false);
  assert.ok(!/[-−%]|下降|减少|低于/.test(rDown.data.deltaText), 'lower volume delta must not be negative or percentage: ' + rDown.data.deltaText);
  const downText = rDown.texts.find(t => t.text === rDown.data.deltaText);
  assert.ok(downText, 'delta text drawn');
  assert.equal(downText.fillStyle, 'rgba(210, 218, 228, 0.74)', 'lower/first volume uses neutral delta color');
  assert.ok(rDown.data.deltaText.includes('本周第') && rDown.data.deltaText.includes('kg'));

  const ctxFirst = newCtx();
  const rFirst = buildSyncInfo(ctxFirst, curLow, '2026-12-25');
  assert.equal(rFirst.data.deltaPositive, false);
  assert.ok(!/[-−%]|下降|减少|低于/.test(rFirst.data.deltaText), 'first session delta has no negative/drop copy: ' + rFirst.data.deltaText);
  assert.equal(rFirst.texts.find(t => t.text === rFirst.data.deltaText).fillStyle, 'rgba(210, 218, 228, 0.74)');

  const ctxUp = newCtx();
  const prevLow = { id: 'prev-lo', kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 600, sets: [set('pl1', 'barbell_bench_press', '杠铃卧推', 50, 10)], notes: {}, samplePhotoId: '' };
  const curHigh = { id: 'cur-hi', kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 600, sets: [set('ch1', 'barbell_bench_press', '杠铃卧推', 100, 10)], notes: {}, samplePhotoId: '' };
  run(ctxUp, `rec('2026-12-21').sessions.push(${JSON.stringify(prevLow)}); true`);
  const rUp = buildSyncInfo(ctxUp, curHigh, '2026-12-22');
  assert.equal(rUp.data.deltaPositive, true);
  assert.ok(rUp.data.deltaText.includes('较上次 +') && rUp.data.deltaText.includes('%'), 'improved volume shows positive delta + percentage: ' + rUp.data.deltaText);
  assert.equal(rUp.texts.find(t => t.text === rUp.data.deltaText).fillStyle, '#E08A45', 'positive delta uses split accent');
});

test('自重训练模式：完成总次数、自重 × 次数、正式次数进度条；混合场次自重动作独立显示', () => {
  const ctx = newCtx();
  const bw = (id, exId, name, r, extra = {}) => ({ id, exerciseId: exId, name, muscle: '核心', mode: 'body', w: 0, r, ...extra });
  const bwSess = {
    id: 'bw-bars', kind: 2, startedAt: 1, completedAt: 2, durationSeconds: 600, notes: {}, samplePhotoId: '',
    sets: [
      bw('bw-w', 'crunch', '卷腹', 100, { warmup: true }),
      bw('bw-1', 'crunch', '卷腹', 15),
      bw('bw-2', 'crunch', '卷腹', 15),
      bw('bw-3', 'hanging_leg_raise', '悬垂举腿', 10),
      bw('bw-4', 'plank', '平板支撑', 1)
    ]
  };
  const r = buildSyncInfo(ctx, bwSess, '2026-12-20');
  assert.equal(r.plan.height, 1240);
  assert.equal(r.data.bodyweightOnly, true);
  assert.equal(r.data.totalReps, 41, 'warmup reps excluded from totalReps');
  assert.equal(r.data.volStr, '41');
  assert.equal(r.data.deltaText.startsWith('完成 41 次 · 热身 1 组'), true, 'bodyweight delta shows total reps + warmup: ' + r.data.deltaText);
  assert.equal(r.data.deltaPositive, false);
  const joined = allTextsJoined(r);
  assert.ok(joined.includes('完成总次数'));
  assert.ok(!joined.includes('总训练量'));
  assert.ok(r.texts.some(t => t.text === '41' && t.font.includes('700 84px')));
  const unitText = r.texts.find(t => t.text === '次' && t.font.includes('24px'));
  assert.ok(unitText && unitText.fillStyle === '#5BB588', 'bodyweight unit 次 in split accent');
  assert.ok(r.texts.some(t => t.text === '自重 × 15'));
  assert.ok(r.texts.some(t => t.text === '自重 × 10'));
  assert.ok(r.texts.some(t => t.text === '自重 × 1'));
  assert.ok(!joined.includes('kg'), 'bodyweight-only poster has no kg unit');
  const cells = r.data.exercises.map(e => [e.name, e.loadText, e.setsText, e.vol, e.formalReps]);
  assert.deepEqual(cells, [
    ['卷腹', '自重 × 15', '2 组', 30, 30],
    ['悬垂举腿', '自重 × 10', '1 组', 10, 10],
    ['平板支撑', '自重 × 1', '1 组', 1, 1]
  ]);
  // Matrix bars: row0 y=954, row1 y=1120; cellW=382 -> barW=342; accent = #5BB588 (legs).
  const barY0 = 828 + 148 - 22;
  const track0 = r.fills.find(f => f.bbox && Math.abs(f.bbox.y - barY0) < 0.5 && Math.abs(f.bbox.x - 76) < 0.5 && Math.abs(f.bbox.w - 342) < 0.6 && f.fillStyle === 'rgba(255, 255, 255, 0.09)');
  const track1 = r.fills.find(f => f.bbox && Math.abs(f.bbox.y - barY0) < 0.5 && Math.abs(f.bbox.x - 482) < 0.5 && Math.abs(f.bbox.w - 342) < 0.6 && f.fillStyle === 'rgba(255, 255, 255, 0.09)');
  assert.ok(track0 && track1, 'track bars drawn in both columns');
  const bars0 = r.fills.filter(f => f.bbox && Math.abs(f.bbox.y - barY0) < 0.5 && Math.abs(f.bbox.h - 4) < 0.5 && f.fillStyle === '#5BB588').sort((a, b) => a.bbox.x - b.bbox.x);
  assert.equal(bars0.length, 2, 'two accent bars in row 0');
  assert.ok(Math.abs(bars0[0].bbox.x - 76) < 0.5 && Math.abs(bars0[0].bbox.w - 342) < 0.6, 'max formal reps -> full bar');
  assert.ok(Math.abs(bars0[1].bbox.x - 482) < 0.5 && Math.abs(bars0[1].bbox.w - 114) < 0.6, 'formal reps ratio bar 10/30: ' + bars0[1].bbox.w);
  const barY1 = 828 + 148 + 18 + 148 - 22;
  const bar1 = r.fills.find(f => f.bbox && Math.abs(f.bbox.y - barY1) < 0.5 && Math.abs(f.bbox.h - 4) < 0.5 && f.fillStyle === '#5BB588');
  assert.ok(bar1 && Math.abs(bar1.bbox.x - 76) < 0.5, 'row 1 col 0 bar');
  assert.ok(Math.abs(bar1.bbox.w - 342 * 0.18) < 0.6, 'tiny ratio clamps to 0.18 minimum: ' + bar1.bbox.w);
  assertChinesePlanA(r, 'bodyweight bars');

  // Same session with a weighted exercise: top stays 总训练量 and bodyweight exercise cell still shows 自重 × N.
  const mixSess = {
    id: 'bw-mixed', kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 600, notes: {}, samplePhotoId: '',
    sets: [
      { id: 'wm1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 20, r: 10 },
      bw('wm2', 'pushup', '俯卧撑', 12)
    ]
  };
  const rm = buildSyncInfo(ctx, mixSess, '2026-12-20');
  assert.equal(rm.data.bodyweightOnly, false);
  assert.equal(rm.data.volStr, '200');
  assert.equal(rm.data.deltaText.includes('完成总次数') || rm.texts.some(t => t.text === '完成总次数'), false);
  assert.ok(rm.texts.some(t => t.text === '总训练量'));
  assert.ok(rm.texts.some(t => t.text === 'kg' && t.font.includes('24px')));
  const bwCell = rm.data.exercises.find(e => e.name === '俯卧撑');
  assert.equal(bwCell.loadText, '自重 × 12');
  assert.equal(bwCell.setsText, '1 组');
  assert.equal(bwCell.vol, 0, 'bodyweight exercise volume in mixed poster uses formalVolume (0)');
  assert.equal(bwCell.formalReps, 12);
  assert.ok(rm.texts.some(t => t.text === '自重 × 12'));
  const zeroBar = rm.fills.find(f => f.bbox && Math.abs(f.bbox.y - 954) < 0.5 && Math.abs(f.bbox.x - 482) < 0.5 && Math.abs(f.bbox.w) < 0.6 && f.fillStyle === '#E08A45');
  assert.ok(zeroBar, 'zero-volume bodyweight cell gets zero-width accent bar');
});

test('方案 A 视觉基线：深色锻铁底、网格、Eleiko 环、推拉腿主题色、徽章、遥测、钢矩阵与中文标签', () => {
  const ctx = newCtx();
  const themes = [
    { split: 0, name: '推日', full: '推日训练', focus: '胸 · 肩前束 · 三头', acc: '#E08A45', accRgb: '224, 138, 69', rim: '#F2C094', px: 560 },
    { split: 1, name: '拉日', full: '拉日训练', focus: '背 · 肩后束 · 二头', acc: '#6AAED6', accRgb: '106, 174, 214', rim: '#B8DCF2', px: 556 },
    { split: 2, name: '腿日', full: '腿日训练', focus: '股四头 · 臀腿 · 腘绳肌', acc: '#5BB588', accRgb: '91, 181, 136', rim: '#ACE2C6', px: 564 }
  ];
  for (const th of themes) {
    const sess = { id: 'visual-' + th.split, kind: th.split, startedAt: 1, completedAt: 2, durationSeconds: 600, sets: [
      { id: 'v1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8 }
    ], notes: {}, samplePhotoId: '' };
    const r = buildSyncInfo(ctx, sess, '2026-12-20');
    assert.equal(r.width, 900);
    assert.equal(r.height, 1074);
    assert.equal(r.data.split, th.split);
    assert.equal(r.data.splitName, th.name);
    assert.equal(r.data.splitFull, th.full);
    assert.equal(r.data.focus, th.focus);
    assert.equal(r.data.dateDot, '2026.12.20');
    assert.equal(r.data.weekday, '周日');
    assert.equal(r.data.volStr, '480');
    assert.equal(r.data.deltaText.startsWith('本周第 1 练  ·  本周累计'), true);
    assert.deepEqual(r.data.cols, [['正式组数', '1 组'], ['训练时长', '10 分钟'], ['平均组休', '—']]);

    // Base forged background + stage radial gradient (#1C2028 -> #12151A -> #0C0E12).
    const base = r.fillRects.find(x => x.x === 0 && x.y === 0 && x.w === 900 && x.h === 1074 && x.fillStyle === '#0E1014');
    assert.ok(base, th.name + ' forged base #0E1014');
    const stageGrad = r.gradients.find(g => g.type === 'radial' && g.stops.length === 3 && g.stops[0].color === '#1C2028' && g.stops[1].color === '#12151A' && g.stops[2].color === '#0C0E12');
    assert.ok(stageGrad, th.name + ' stage radial gradient stops');
    assert.ok(Math.abs(stageGrad.x1 - 504) < 0.5 && Math.abs(stageGrad.y1 - 305) < 0.5 && Math.abs(stageGrad.r1 - 666) < 0.5);
    assert.ok(r.fillRects.find(x => x.x === 0 && x.y === 0 && x.w === 900 && x.h === 610 && x.fillStyle && x.fillStyle.type === 'radial' && x.fillStyle.stops[0].color === '#1C2028'), th.name + ' stage gradient fills stage 610h');

    // 3.2% engineering grid.
    const grid = r.strokes.filter(s => s.strokeStyle === 'rgba(255, 255, 255, 0.032)' && s.lineWidth === 1);
    assert.equal(grid.length, 17, th.name + ' grid lines (11 vertical + 6 horizontal)');
    const verticalXs = grid.map(s => s.path[0].x).filter((x, i) => grid[i].path[0].x === grid[i].path[1].x);
    assert.equal(verticalXs[0], 56);
    assert.equal(verticalXs.length, 11);
    assert.ok(Math.abs(verticalXs[10] - 844) < 0.01);
    const horizontalYs = grid.filter(s => s.path[0].y === s.path[1].y).map(s => s.path[0].y);
    assert.deepEqual(horizontalYs, [148, 226, 304, 382, 460, 538]);

    // Eleiko ring R=256 at px ~ 560/556/564, py=610*0.51=311.1.
    const py = 610 * 0.51;
    const disc = r.arcs.find(a => a.r === 256);
    assert.ok(disc, th.name + ' R=256 ring arc');
    assert.ok(Math.abs(disc.x - th.px) < 0.01 && Math.abs(disc.y - py) < 0.01);
    assert.equal(disc.fillStyle.stops[0].color, '#22262E');
    assert.equal(disc.fillStyle.stops[3].color, '#0B0D11');
    assert.ok(r.arcs.find(a => a.r === 254.5 && a.strokeStyle === 'rgba(220, 232, 244, 0.22)' && a.lineWidth === 2));
    assert.ok(r.arcs.find(a => a.r === 244 && a.strokeStyle === `rgba(${th.accRgb}, 0.20)` && a.lineWidth === 4));
    assert.ok(r.arcs.find(a => a.r === 244 && a.strokeStyle === `rgba(${th.accRgb}, 0.74)` && a.lineWidth === 4));
    assert.ok(r.arcs.find(a => Math.abs(a.r - 204.8) < 0.01 && a.strokeStyle === 'rgba(255,255,255,0.075)' && a.lineWidth === 1.2));
    const majorTicks = r.strokes.filter(s => s.strokeStyle === 'rgba(255,255,255,0.22)' && s.lineWidth === 1.4).length;
    const minorTicks = r.strokes.filter(s => s.strokeStyle === 'rgba(255,255,255,0.07)' && s.lineWidth === 0.9).length;
    assert.equal(majorTicks, 8, th.name + ' 8 major calibration ticks');
    assert.equal(minorTicks, 40, th.name + ' 40 minor calibration ticks');

    // Platform datum rail + accent split color.
    assert.ok(r.fillRects.find(x => x.x === 56 && x.y === 610 && x.w === 788 && x.h === 1.5 && x.fillStyle === 'rgba(255, 255, 255, 0.14)'));
    assert.ok(r.fillRects.find(x => x.x === 56 && x.y === 609 && x.w === 72 && x.h === 3.5 && x.fillStyle === th.acc), th.name + ' accent rail ' + th.acc);

    // Header + date + divider.
    const header = r.texts.find(t => t.text === `健身记录  ·  ${th.name}`);
    assert.ok(header && header.x === 56 && header.y === 60 && header.font.includes('700 22px') && header.font.includes('Noto Sans SC') && header.fillStyle === '#F4F6F8');
    const date = r.texts.find(t => t.text === '2026.12.20  周日');
    assert.ok(date && date.y === 59 && date.font.includes('500 17px') && date.font.includes('Cascadia Mono') && date.fillStyle === 'rgba(220, 226, 234, 0.62)');
    assert.ok(date.x < 844 && date.x > 620, 'date right-aligned near right margin: ' + date.x);
    assert.ok(r.fillRects.find(x => x.x === 56 && x.y === 80 && x.w === 788 && x.h === 1 && x.fillStyle === 'rgba(255, 255, 255, 0.12)'));

    // Target anatomy badge.
    const anaW = th.split === 2 ? 168 : 136;
    const badge = r.fills.find(f => f.bbox && f.bbox.x === 56 && f.bbox.y === 104 && Math.abs(f.bbox.w - anaW) < 0.01 && f.bbox.h === 224);
    assert.ok(badge && badge.fillStyle === 'rgba(14, 17, 22, 0.76)', 'anatomy badge box');
    assert.ok(r.strokes.find(s => s.strokeStyle === 'rgba(255, 255, 255, 0.16)' && s.lineWidth === 1 && s.bbox && s.bbox.x === 56 && s.bbox.y === 104));
    assert.ok(r.fillRects.find(x => x.x === 56 && x.y === 104 && x.w === anaW && x.h === 2.5 && x.fillStyle === th.acc));
    const anaCenter = 56 + anaW / 2;
    const targetLabel = r.texts.find(t => t.text === '目标肌群');
    assert.ok(targetLabel && targetLabel.fillStyle === th.acc && targetLabel.y === 128 && targetLabel.font.includes('600 12px'));
    const targetW = 4 * 12 + 2 * 3;
    assert.ok(Math.abs(targetLabel.x - (anaCenter - targetW / 2)) < 0.01, '目标肌群 centered in badge');
    const focusBadge = r.texts.find(t => t.text === th.focus);
    assert.ok(focusBadge && focusBadge.x === anaCenter && focusBadge.y === 315 && focusBadge.textAlign === 'center' && focusBadge.font.includes('500 11.5px') && focusBadge.fillStyle === 'rgba(235, 240, 245, 0.84)');
    if (th.split === 2) {
      const heads = r.ellipses.filter(e => e.fillStyle === 'rgba(255, 255, 255, 0.055)' && Math.abs(e.rx / e.ry - 0.125 / 0.152) < 0.001);
      assert.equal(heads.length, 2, 'legs badge has two anatomy figures');
      const legsHeadRy = 0.152 * (148 * 0.94 / 2.52);
      assert.ok(heads.every(h => Math.abs(h.ry - legsHeadRy) < 0.02), 'legs badge head size');
    } else {
      const heads = r.ellipses.filter(e => e.fillStyle === 'rgba(255, 255, 255, 0.055)' && Math.abs(e.rx / e.ry - 0.125 / 0.152) < 0.001);
      assert.equal(heads.length, 1, th.name + ' badge has one anatomy figure');
      assert.ok(Math.abs(heads[0].x - anaCenter) < 0.01);
      assert.ok(Math.abs(heads[0].ry - 0.152 * (148 / 2.52)) < 0.02);
      assert.ok(Math.abs(heads[0].y - (139 + 0.17 * (148 / 2.52))) < 0.02);
    }
    // Accent-tinted highlight fills + glows on anatomy.
    assert.ok(r.fills.some(f => f.fillStyle === `rgba(${th.accRgb}, 0.86)`), th.name + ' anatomy highlight accent');
    assert.ok(r.strokes.some(s => s.strokeStyle === th.acc), th.name + ' anatomy highlight stroke');

    // Telemetry band.
    const teleLabel = r.texts.find(t => t.text === '总训练量');
    assert.ok(teleLabel && teleLabel.x === 56 && teleLabel.y === 650 && teleLabel.font.includes('600 14px') && teleLabel.fillStyle === 'rgba(204, 212, 222, 0.58)');
    const vol = r.texts.find(t => t.text === '480');
    assert.ok(vol && vol.x === 54 && vol.y === 726 && vol.font.includes('700 84px') && vol.fillStyle === '#FFFFFF');
    const kg = r.texts.find(t => t.text === 'kg');
    assert.ok(kg && Math.abs(kg.x - (56 + 3 * 84 * 0.58 + 10)) < 0.01 && kg.y === 722 && kg.fillStyle === th.acc && kg.font.includes('700 24px'));
    const delta = r.texts.find(t => t.text === r.data.deltaText);
    assert.ok(delta && delta.x === 56 && delta.y === 758 && delta.font.includes('600 16px') && delta.fillStyle === 'rgba(210, 218, 228, 0.74)');
    const metrics = [['正式组数', '1 组'], ['训练时长', '10 分钟'], ['平均组休', '—']];
    metrics.forEach(([lbl, val], i) => {
      const mx = 430 + i * 138;
      const l = r.texts.find(t => t.text === lbl);
      assert.ok(l && l.x === mx && l.y === 684 && l.font.includes('500 14px') && l.fillStyle === 'rgba(204, 212, 222, 0.54)', th.name + ' metric label ' + lbl);
      const v = r.texts.find(t => t.text === val && t.x === mx && Math.abs(t.y - 724) < 0.01);
      assert.ok(v && v.fillStyle === '#F4F6F8' && v.font.includes('700 '), th.name + ' metric value ' + val);
    });

    // Matrix title + cell.
    const title = r.texts.find(t => t.text === '动作战绩明细  ·  1 项核心动作');
    assert.ok(title && title.x === 56 && title.y === 806 && title.font.includes('600 13px') && title.fillStyle === 'rgba(204, 212, 222, 0.58)');
    const cell = r.fills.find(f => f.bbox && f.bbox.x === 56 && f.bbox.y === 828 && Math.abs(f.bbox.w - 382) < 0.01 && f.bbox.h === 148);
    assert.ok(cell && cell.fillStyle === 'rgba(255, 255, 255, 0.036)', th.name + ' matrix cell fill');
    assert.ok(r.strokes.find(s => s.strokeStyle === 'rgba(255, 255, 255, 0.11)' && s.lineWidth === 1 && s.bbox && s.bbox.x === 56 && s.bbox.y === 828 && Math.abs(s.bbox.w - 382) < 0.01));
    assert.ok(r.fillRects.find(x => x.x === 56 && x.y === 828 && x.w === 44 && x.h === 2.5 && x.fillStyle === `rgba(${th.accRgb}, 0.68)`));
    const idx = r.texts.find(t => t.text === '01');
    assert.ok(idx && idx.x === 76 && idx.y === 864 && idx.fillStyle === th.acc && idx.font.includes('700 14px') && idx.font.includes('Cascadia Mono'));
    assert.equal(r.data.exercises[0].name, '卧推 · 杠铃');
    const name = r.texts.find(t => t.text === '卧推 · 杠铃');
    assert.ok(name && name.x === 106 && name.y === 866 && name.font.includes('700 22px') && name.fillStyle === '#F5F7FA', 'name text: ' + JSON.stringify(name));
    const sets = r.texts.find(t => t.text === '1 组' && t.x === 418 && t.y === 864);
    assert.ok(sets && sets.textAlign === 'right' && sets.font.includes('600 15px') && sets.fillStyle === 'rgba(204, 212, 222, 0.56)');
    const load = r.texts.find(t => t.text === '60 kg × 8');
    assert.ok(load && load.x === 76 && load.y === 922 && load.font.includes('700 32px') && load.fillStyle === '#FFFFFF');
    const track = r.fills.find(f => f.bbox && Math.abs(f.bbox.x - 76) < 0.01 && Math.abs(f.bbox.y - 954) < 0.01 && Math.abs(f.bbox.w - 342) < 0.01 && Math.abs(f.bbox.h - 4) < 0.01 && f.fillStyle === 'rgba(255, 255, 255, 0.09)');
    assert.ok(track, th.name + ' progress track');
    const bar = r.fills.find(f => f.bbox && Math.abs(f.bbox.x - 76) < 0.01 && Math.abs(f.bbox.y - 954) < 0.01 && Math.abs(f.bbox.w - 342) < 0.01 && Math.abs(f.bbox.h - 4) < 0.01 && f.fillStyle === th.acc);
    assert.ok(bar, th.name + ' progress accent');

    // Footer + focus + Chinese-only.
    const footer = r.texts.find(t => t.text === `健身记录  ·  ${th.full}  ·  菲`);
    assert.ok(footer && footer.x === 56 && footer.y === 1044 && footer.font.includes('500 14px') && footer.fillStyle === 'rgba(204, 212, 222, 0.42)');
    const footFocus = r.texts.find(t => t.text === th.focus && Math.abs(t.y - 1044) < 0.01);
    assert.ok(footFocus && footFocus.x < 844 && footFocus.font.includes('600 14px') && footFocus.fillStyle === `rgba(${th.accRgb}, 0.72)`);
    assert.ok(r.fillRects.find(x => x.x === 556 && x.y === 670 && x.w === 1 && x.h === 64 && x.fillStyle === 'rgba(255, 255, 255, 0.12)'), 'metric column divider 1');
    assert.ok(r.fillRects.find(x => x.x === 694 && x.y === 670 && x.w === 1 && x.h === 64 && x.fillStyle === 'rgba(255, 255, 255, 0.12)'), 'metric column divider 2');
    assertChinesePlanA(r, th.name + ' visual');
  }
});

function fakeWidth(text, size) {
  let width = 0;
  for (const ch of String(text)) width += ch.charCodeAt(0) > 255 ? size : size * 0.58;
  return width;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

async function waitFor(fn, label, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; } catch (err) { lastErr = err; }
    await new Promise(r => setTimeout(r, 70));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

function killTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    else proc.kill('SIGTERM');
  } catch {}
}

test('PR 新纪录：黄铜徽章停靠矩阵标题右侧、PR 卡片金色边框/进度条/标签、Top 6 后缀让位', () => {
  const ctx = newCtx();
  const prSess = {
    id: 'pull-pr', kind: 1, startedAt: 1, completedAt: 2, durationSeconds: 900, notes: {}, samplePhotoId: '',
    sets: [
      { id: 'p1', exerciseId: 'selector_lat_pulldown', name: '高位下拉', muscle: '背', mode: 'raw', w: 60, r: 10, pr: 'weight' },
      { id: 'p2', exerciseId: 'dumbbell_hammer_curl', name: '哑铃锤式弯举', muscle: '二头', mode: 'raw', w: 15, r: 12 }
    ]
  };
  const r = buildSyncInfo(ctx, prSess, '2026-12-20');
  assert.equal(r.height, 1074);
  assert.equal(r.data.isPR, true);
  assert.equal(r.data.prBanner, '新纪录 · 高位下拉 60 kg × 10');
  assert.equal(r.data.prDetail, '高位下拉 刷新个人纪录');
  assert.equal(r.data.prBadgeText, '高位下拉 · 最重纪录');
  assert.equal(r.data.exercises[0].isPR, true);
  assert.equal(r.data.exercises[0].loadText, '60 kg × 10');
  assert.equal(r.data.exercises[0].vol, 600);
  assert.equal(r.data.exercises[0].setsText, '1 组');
  assert.equal(r.data.exercises[1].isPR, false);
  assert.equal(r.data.exercises[1].loadText, '15 kg × 12');
  assert.equal(r.data.exercises[1].vol, 180);

  // Title (2 exercises, no suffix) -> badge right edge docks at W-M=844, y=gridTop-6=788, h=28.
  const title = r.texts.find(t => t.text === '动作战绩明细  ·  2 项核心动作');
  assert.ok(title && title.x === 56 && title.y === 806);
  const badgeFill = r.fills.find(f => f.bbox && Math.abs(f.bbox.y - 788) < 0.01 && Math.abs(f.bbox.h - 28) < 0.01 && f.fillStyle === 'rgba(230, 195, 110, 0.16)');
  assert.ok(badgeFill, 'PR brass badge box present');
  assert.ok(Math.abs(badgeFill.bbox.x + badgeFill.bbox.w - 844) < 0.01, 'PR badge right edge docked at W-M when no Top 6 suffix');
  assert.ok(badgeFill.bbox.w > 120);
  assert.ok(r.strokes.find(s => s.strokeStyle === 'rgba(230, 195, 110, 0.68)' && s.lineWidth === 1.2 && Math.abs(s.bbox.y - 788) < 0.01 && Math.abs(s.bbox.h - 28) < 0.01));
  const banner = r.texts.find(t => t.text.startsWith('★  新纪录 · 高位下拉 60 kg × 10'));
  assert.ok(banner, 'PR banner text drawn');
  assert.equal(banner.fillStyle, '#E6C36E');
  assert.equal(banner.textAlign, 'center');
  assert.equal(banner.y, 807);
  assert.ok(banner.font.includes('700 13.5px'));
  assert.ok(Math.abs(banner.x - (844 - badgeFill.bbox.w / 2)) < 0.01, 'PR banner centered in badge');

  // PR exercise cell gold treatment (first cell 56,828 382x148).
  const prCell = r.fills.find(f => f.bbox && f.bbox.x === 56 && f.bbox.y === 828 && Math.abs(f.bbox.w - 382) < 0.01 && f.bbox.h === 148 && f.fillStyle === 'rgba(230, 195, 110, 0.085)');
  assert.ok(prCell, 'PR cell gold tint');
  assert.ok(r.strokes.find(s => s.strokeStyle === 'rgba(230, 195, 110, 0.48)' && s.bbox && s.bbox.x === 56 && s.bbox.y === 828));
  assert.ok(r.fillRects.find(x => x.x === 56 && x.y === 828 && x.w === 44 && x.h === 2.5 && x.fillStyle === '#E6C36E'));
  const tag = r.fills.find(f => f.bbox && Math.abs(f.bbox.x - 368) < 0.01 && Math.abs(f.bbox.y - 846) < 0.01 && Math.abs(f.bbox.w - 52) < 0.01 && Math.abs(f.bbox.h - 24) < 0.01 && f.fillStyle === '#E6C36E');
  assert.ok(tag, 'PR cell gold 新纪录 tag');
  const tagText = r.texts.find(t => t.text === '新纪录');
  assert.ok(tagText && tagText.x === 394 && tagText.y === 862 && tagText.textAlign === 'center' && tagText.fillStyle === '#121316' && tagText.font.includes('700 12px'));
  const prSets = r.texts.find(t => t.text === '1 组' && t.x === 418 && t.y === 920);
  assert.ok(prSets && prSets.textAlign === 'right' && prSets.fillStyle === 'rgba(230, 195, 110, 0.85)' && prSets.font.includes('600 16px'));
  const load1 = r.texts.find(t => t.text === '60 kg × 10' && t.y === 922);
  assert.ok(load1 && load1.fillStyle === '#FFFFFF');
  const secondCell = r.fills.find(f => f.bbox && Math.abs(f.bbox.x - 462) < 0.01 && f.bbox.y === 828 && f.fillStyle === 'rgba(255, 255, 255, 0.036)');
  assert.ok(secondCell, 'non-PR cell keeps neutral fill');

  // PR gold accents at telemetry/rail/platform glow; ring remains split accent.
  const goldDelta = r.texts.find(t => t.text === r.data.deltaText);
  assert.ok(goldDelta && goldDelta.fillStyle === '#E6C36E', 'PR delta uses gold');
  const goldUnit = r.texts.find(t => t.text === 'kg');
  assert.ok(goldUnit && goldUnit.fillStyle === '#E6C36E', 'PR unit uses gold');
  assert.ok(r.fillRects.find(x => x.x === 56 && x.y === 609 && x.w === 72 && x.h === 3.5 && x.fillStyle === '#E6C36E'), 'PR accent rail gold');
  assert.ok(r.gradients.find(g => g.type === 'radial' && g.stops[0].color === 'rgba(230, 195, 110, 0.2)'), 'PR platform glow gold');
  assert.ok(r.arcs.find(a => a.r === 244 && a.strokeStyle === 'rgba(106, 174, 214, 0.74)'), 'Eleiko ring keeps pull accent even on PR');

  // Progress bars: PR cell full gold 342; second cell 180/600=0.3 -> 102.6 pull accent.
  const prBar = r.fills.find(f => f.bbox && Math.abs(f.bbox.x - 76) < 0.01 && Math.abs(f.bbox.y - 954) < 0.01 && Math.abs(f.bbox.w - 342) < 0.01 && f.fillStyle === '#E6C36E');
  assert.ok(prBar, 'PR bar gold full width');
  const secondBar = r.fills.find(f => f.bbox && Math.abs(f.bbox.x - 482) < 0.01 && Math.abs(f.bbox.y - 954) < 0.01 && Math.abs(f.bbox.w - 102.6) < 0.06 && f.fillStyle === '#6AAED6');
  assert.ok(secondBar, 'non-PR bar uses pull accent ratio');
  assertChinesePlanA(r, 'PR pull');

  // Top 6 + PR: suffix right-aligned at W-M; PR badge docks to the left of suffix with 18px gap.
  const sevenSets = [];
  for (let i = 0; i < 6; i++) {
    sevenSets.push({ id: 's' + i, exerciseId: 'normal_' + i, name: '普通' + i, muscle: '背', mode: 'raw', w: 100 - i * 10, r: 10 });
  }
  sevenSets.push({ id: 's-pr', exerciseId: 'pr_last', name: '末位新纪录', muscle: '背', mode: 'raw', w: 10, r: 5, pr: 'reps' });
  const sevenSess = { id: 'pr-top6', kind: 1, startedAt: 1, completedAt: 2, durationSeconds: 900, sets: sevenSets, notes: {}, samplePhotoId: '' };
  const r7 = buildSyncInfo(ctx, sevenSess, '2026-12-20');
  assert.equal(r7.height, 1406);
  assert.equal(r7.data.isPR, true);
  assert.equal(r7.data.prBanner, '新纪录 · 末位新纪录 10 kg × 5');
  assert.equal(r7.data.prBadgeText, '末位新纪录 · 最多次纪录');
  assert.deepEqual(r7.data.exercises.map(e => e.name), ['末位新纪录', '普通0', '普通1', '普通2', '普通3', '普通4']);
  assert.equal(r7.data.exercises[0].isPR, true);
  const suffix = '共 7 项动作 · 精选 Top 6';
  const suffixText = r7.texts.find(t => t.text === suffix);
  assert.ok(suffixText, 'Top 6 suffix drawn');
  assert.equal(suffixText.x, 844);
  assert.equal(suffixText.y, 806);
  assert.equal(suffixText.textAlign, 'right');
  assert.equal(suffixText.fillStyle, 'rgba(204, 212, 222, 0.62)');
  assert.ok(suffixText.font.includes('600 13px'));
  const suffixW = fakeWidth(suffix, 13);
  const expectedPrRight = 844 - suffixW - 18;
  const top6Title = r7.texts.find(t => t.text === '动作战绩明细');
  assert.ok(top6Title && top6Title.x === 56 && top6Title.y === 806);
  const badge7 = r7.fills.find(f => f.bbox && Math.abs(f.bbox.y - 788) < 0.01 && Math.abs(f.bbox.h - 28) < 0.01 && f.fillStyle === 'rgba(230, 195, 110, 0.16)');
  assert.ok(badge7, 'Top 6 PR badge present');
  assert.ok(Math.abs(badge7.bbox.x + badge7.bbox.w - expectedPrRight) < 0.05, `PR badge right edge ${badge7.bbox.x + badge7.bbox.w} expected ${expectedPrRight}`);
  assert.ok(badge7.bbox.x >= 56 + fakeWidth('动作战绩明细', 13) + 1.5 * 5 + 16 - 0.05, 'PR badge stays right of matrix title');
  const banner7 = r7.texts.find(t => t.text.startsWith('★  新纪录 · 末位新纪录 10 kg × 5'));
  assert.ok(banner7 && banner7.y === 807);
  assert.equal(banner7.textAlign, 'center');
  const prCell7 = r7.fills.find(f => f.bbox && f.bbox.x === 56 && f.bbox.y === 828 && f.fillStyle === 'rgba(230, 195, 110, 0.085)');
  assert.ok(prCell7, 'forced-top PR exercise occupies cell 1');
  const goldTag7 = r7.texts.find(t => t.text === '新纪录' && t.x === 394 && t.y === 862);
  assert.ok(goldTag7);
  assertChinesePlanA(r7, 'PR top6');
});

test('动作菲映射与重打光：推/拉/腿取对应 WebP、绘制尺寸与站位、脚掌阴影、PR 金色轮廓、胶片颗粒 0.24', () => {
  const ctx = newCtx();
  const specs = [
    { split: 0, key: 'actionPush', file: 'fei-action-push.webp', nw: 743, nh: 760, drawW: 504, drawH: 516, cx: 560, bottomY: 608, rim: '#F2C094', accRgb: '224, 138, 69', glowA: 0.24, pawCount: 4 },
    { split: 1, key: 'actionPull', file: 'fei-action-pull.webp', nw: 760, nh: 692, drawW: 540, drawH: 492, cx: 556, bottomY: 604, rim: '#B8DCF2', accRgb: '106, 174, 214', glowA: 0.20, pawCount: 5 },
    { split: 2, key: 'actionLegs', file: 'fei-action-legs.webp', nw: 760, nh: 680, drawW: 524, drawH: 469, cx: 564, bottomY: 604, rim: '#ACE2C6', accRgb: '91, 181, 136', glowA: 0.20, pawCount: 3 }
  ];
  for (const sp of specs) {
    const sess = { id: 'pose-' + sp.split, kind: sp.split, startedAt: 1, completedAt: 2, durationSeconds: 600, sets: [
      { id: 'a1', exerciseId: 'pose_ex', name: '姿态测试', muscle: '胸', mode: 'raw', w: 60, r: 8 }
    ], notes: {}, samplePhotoId: '' };
    // Provide all three action assets; renderer must pick the split-matching key.
    const imgSpec = {
      actionPush: { src: './assets/fei/fei-action-push.webp', nw: 743, nh: 760 },
      actionPull: { src: './assets/fei/fei-action-pull.webp', nw: 760, nh: 692 },
      actionLegs: { src: './assets/fei/fei-action-legs.webp', nw: 760, nh: 680 }
    };
    const r = renderDirect(ctx, sess, '2026-12-20', '', imgSpec);
    assert.equal(r.canvasCount, 3, 'main + relit canvas + rim canvas');
    assert.equal(r.off.length, 2);
    const pad = 26;
    const ow = sp.drawW + pad * 2, oh = sp.drawH + pad * 2;
    assert.equal(r.off[0].w, ow, 'relit canvas width');
    assert.equal(r.off[0].h, oh, 'relit canvas height');
    assert.equal(r.off[1].w, ow);
    assert.equal(r.off[1].h, oh);
    const expectedSrc = './assets/fei/' + sp.file;
    const mainDraws = r.main.drawImages;
    assert.equal(mainDraws.length, 1, 'main canvas draws only the relit action canvas');
    assert.equal(mainDraws[0].isCanvas, true);
    const ex = sp.cx - sp.drawW / 2 - pad;
    const ey = sp.bottomY - sp.drawH - pad;
    assert.ok(Math.abs(mainDraws[0].x - ex) < 0.01 && Math.abs(mainDraws[0].y - ey) < 0.01, `action placement ${mainDraws[0].x},${mainDraws[0].y} expected ${ex},${ey}`);
    assert.equal(mainDraws[0].w, ow);
    assert.equal(mainDraws[0].h, oh);
    assert.equal(r.off[0].drawImages[0].src, expectedSrc, 'split maps to action WebP ' + sp.file);
    assert.equal(r.off[0].drawImages[0].x, pad);
    assert.equal(r.off[0].drawImages[0].y, pad);
    assert.equal(r.off[0].drawImages[0].w, sp.drawW);
    assert.equal(r.off[0].drawImages[0].h, sp.drawH);
    assert.equal(r.off[0].drawImages[0].filter, 'contrast(1.06) saturate(0.98)');
    assert.equal(r.off[1].drawImages.length, 2);
    assert.equal(r.off[1].drawImages[0].src, expectedSrc);
    assert.equal(r.off[1].drawImages[1].src, expectedSrc);
    assert.equal(r.off[1].drawImages[1].globalCompositeOperation, 'destination-out');
    assert.ok(Math.abs(r.off[1].drawImages[1].x - (pad + 5)) < 0.01 && Math.abs(r.off[1].drawImages[1].y - (pad + 6)) < 0.01, 'rim offset opposite rim direction');
    assert.ok(r.off[1].fillRects.find(x => x.w === ow && x.h === oh && x.fillStyle === sp.rim), 'rim color ' + sp.rim);
    // Platform glow under hero uses split accent or gold on PR.
    const platGlow = r.main.gradients.find(g => g.type === 'radial' && g.stops.length === 2 && g.stops[0].color === `rgba(${sp.accRgb}, ${sp.glowA})` && g.stops[1].color === 'rgba(0,0,0,0)');
    assert.ok(platGlow, 'platform glow gradient ' + sp.accRgb);
    // Stance paw shadow ellipses (blurred black fills).
    const paws = r.main.ellipses.filter(e => typeof e.fillStyle === 'string' && e.fillStyle.startsWith('rgba(0, 0, 0, ') && typeof e.filter === 'string' && e.filter.startsWith('blur('));
    assert.equal(paws.length, sp.pawCount, sp.key + ' paw shadow ellipses');
    assert.ok(paws.some(e => e.filter === 'blur(26px)' || e.filter === 'blur(20px)' || e.filter === 'blur(18px)' || e.filter === 'blur(16px)'), 'ambient stance shadow present');
    // Badge + badge head remain in normal mode.
    assert.ok(r.main.texts.some(t => t.text === '目标肌群'));
    assert.equal(r.main.texts.some(t => /力量训练档案/.test(t.text)), false);
  }

  // PR pull pose uses gold rim + gold platform glow.
  const prSess = {
    id: 'pose-pr', kind: 1, startedAt: 1, completedAt: 2, durationSeconds: 600, notes: {}, samplePhotoId: '',
    sets: [{ id: 'pr1', exerciseId: 'selector_lat_pulldown', name: '高位下拉', muscle: '背', mode: 'raw', w: 60, r: 10, pr: 'weight' }]
  };
  const rp = renderDirect(ctx, prSess, '2026-12-20', '', {
    actionPush: { src: './assets/fei/fei-action-push.webp', nw: 743, nh: 760 },
    actionPull: { src: './assets/fei/fei-action-pull.webp', nw: 760, nh: 692 },
    actionLegs: { src: './assets/fei/fei-action-legs.webp', nw: 760, nh: 680 }
  });
  assert.equal(rp.off[0].drawImages[0].src, './assets/fei/fei-action-pull.webp');
  assert.ok(rp.off[1].fillRects.find(x => x.fillStyle === '#E6C36E' && x.w === rp.off[0].w && x.h === rp.off[0].h), 'PR rim is brass gold');
  assert.ok(rp.main.gradients.find(g => g.type === 'radial' && g.stops[0].color === 'rgba(230, 195, 110, 0.2)'), 'PR platform glow gold');

  // Film grain 0.24 applied when pattern-capable canvas is available.
  const ctxGrain = newCtx();
  vm.runInContext('__withCreatePattern=true;true', ctxGrain);
  const grainSess = { id: 'grain', kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 600, sets: [
    { id: 'g1', exerciseId: 'grain_ex', name: '颗粒测试', muscle: '胸', mode: 'raw', w: 40, r: 10 }
  ], notes: {}, samplePhotoId: '' };
  const rg = buildSyncInfo(ctxGrain, grainSess, '2026-12-20');
  assert.equal(rg.canvases, 2, 'grain pattern canvas created once with main canvas');
  const grainFill = rg.fillRects.find(x => x.x === 0 && x.y === 0 && x.w === 900 && x.h === 1074 && x.globalAlpha === 0.24 && x.fillStyle && x.fillStyle.__pattern === true);
  assert.ok(grainFill, 'film grain fillRect 0.24 over full poster');
});

test('关闭菲陪你练：Plan A 极简模式保留网格与 Eleiko 环、放大解剖图、分区标题、聚焦与中性页脚', () => {
  const ctx = newCtx();
  run(ctx, 'S().settings.feiCompanion=false;true');
  const trackedWidth = (text, size, tracking) => fakeWidth(text, size) + tracking * Math.max(0, Array.from(String(text)).length - 1);
  const splits = [
    { split: 0, name: '推日', full: '推日训练', focus: '胸 · 肩前束 · 三头', cx: 450, acc: '#E08A45', accRgb: '224, 138, 69' },
    { split: 1, name: '拉日', full: '拉日训练', focus: '背 · 肩后束 · 二头', cx: 450, acc: '#6AAED6', accRgb: '106, 174, 214' },
    { split: 2, name: '腿日', full: '腿日训练', focus: '股四头 · 臀腿 · 腘绳肌', cx: 450, acc: '#5BB588', accRgb: '91, 181, 136' }
  ];
  for (const th of splits) {
    const sess = {
      id: 'feioff-' + th.split, kind: th.split, startedAt: 1, completedAt: 2, durationSeconds: 600, notes: {}, samplePhotoId: '',
      sets: [{ id: 'off1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8 }]
    };
    // Even when action assets are supplied, Fei-off must not draw them or create relit canvases.
    const r = renderDirect(ctx, sess, '2026-12-20', '', {
      actionPush: { src: './assets/fei/fei-action-push.webp', nw: 743, nh: 760 },
      actionPull: { src: './assets/fei/fei-action-pull.webp', nw: 760, nh: 692 },
      actionLegs: { src: './assets/fei/fei-action-legs.webp', nw: 760, nh: 680 }
    });
    assert.equal(r.data.feiEnabled, false, th.name + ' feiEnabled false');
    assert.equal(r.canvasCount, 1, th.name + ' no offscreen relit canvases');
    assert.equal(r.off.length, 0);
    assert.equal(r.main.drawImages.length, 0, th.name + ' no action Fei image drawn');
    assert.equal(r.main.width, 900);
    assert.equal(r.main.height, 1074);
    const texts = r.main.texts;
    const joined = texts.map(t => t.text).join('|');
    assert.ok(!joined.includes('目标肌群'), th.name + ' no anatomy badge label');
    assert.ok(!joined.includes('菲陪你练'), th.name + ' no Fei companion footer');
    assert.ok(!r.main.fills.some(f => f.bbox && f.bbox.x === 56 && f.bbox.y === 104 && f.bbox.h === 224), 'no badge panel');

    const title = texts.find(t => t.text === th.full);
    assert.ok(title, th.name + ' split title drawn');
    assert.equal(title.y, 311.1 + 158);
    assert.ok(title.font.includes('800 42px') && title.font.includes('Noto Sans SC'), 'title font ' + title.font);
    assert.equal(title.fillStyle, '#F4F6F8');
    assert.equal(title.textAlign, 'left');
    assert.ok(Math.abs(title.x - (th.cx - trackedWidth(th.full, 42, 4) / 2)) < 0.01, th.name + ' title centered in ring: ' + title.x);
    const focus = texts.find(t => t.text === th.focus && Math.abs(t.y - (311.1 + 198)) < 0.01);
    assert.ok(focus, th.name + ' focus line centered in ring');
    assert.equal(focus.fillStyle, th.acc);
    assert.ok(focus.font.includes('600 17px'));
    assert.ok(Math.abs(focus.x - (th.cx - trackedWidth(th.focus, 17, 2) / 2)) < 0.01, th.name + ' focus centered: ' + focus.x);

    const footer = texts.find(t => t.text === `健身记录  ·  ${th.full}  ·  力量训练档案`);
    assert.ok(footer, th.name + ' neutral footer');
    assert.equal(footer.y, 1044);
    assert.ok(footer.font.includes('500 14px') && footer.fillStyle === 'rgba(204, 212, 222, 0.42)');

    // Enlarged anatomy (height 270) centered around the ring; heads are ~16px ry vs ~8.9px badge.
    const heads = r.main.ellipses.filter(e => e.fillStyle === 'rgba(255, 255, 255, 0.045)' && Math.abs(e.rx / e.ry - 0.125 / 0.152) < 0.001);
    if (th.split === 2) {
      assert.equal(heads.length, 2, 'legs minimal hero has two anatomy figures');
      const ry = 0.152 * (270 * 0.94 / 2.52);
      assert.ok(heads.every(h => Math.abs(h.ry - ry) < 0.02), 'legs enlarged head ry ' + heads.map(h => h.ry));
      assert.ok(heads[0].ry > 15);
    } else {
      assert.equal(heads.length, 1, th.name + ' minimal hero has one anatomy figure');
      assert.ok(Math.abs(heads[0].x - th.cx) < 0.01, 'anatomy centered at ring cx');
      assert.ok(Math.abs(heads[0].ry - 0.152 * (270 / 2.52)) < 0.02, 'minimal head ry ≈16.29: ' + heads[0].ry);
      assert.ok(Math.abs(heads[0].y - ((311.1 - 160) + 0.17 * (270 / 2.52))) < 0.02);
    }
    // Grid + Eleiko ring still rendered in minimal mode.
    const grid = r.main.strokes.filter(s => s.strokeStyle === 'rgba(255, 255, 255, 0.032)' && s.lineWidth === 1);
    assert.equal(grid.length, 17, 'background grid preserved');
    const disc = r.main.arcs.find(a => a.r === 256 && Math.abs(a.x - th.cx) < 0.01 && Math.abs(a.y - 311.1) < 0.01);
    assert.ok(disc, 'Eleiko ring preserved');
    assert.ok(r.main.arcs.find(a => Math.abs(a.r - 244) < 0.01 && a.strokeStyle === `rgba(${th.accRgb}, 0.74)`), 'split ring accent preserved');
    assert.ok(r.main.fillRects.find(x => x.x === 56 && x.y === 609 && x.w === 72 && x.h === 3.5 && x.fillStyle === th.acc));
    assertChinesePlanA({ texts }, th.name + ' fei-off');
  }
});

test('照片叠加模式：全出血封面裁切、底部渐隐、顶部压暗、半透明徽章与动作菲匹配；无场景图时程序化暗调铁馆兜底', () => {
  const ctx = newCtx();
  const sess = {
    id: 'photo-sess', kind: 1, startedAt: 1, completedAt: 2, durationSeconds: 900, notes: {}, samplePhotoId: 'plates_glow',
    sets: [{ id: 'ph1', exerciseId: 'selector_lat_pulldown', name: '高位下拉', muscle: '背', mode: 'raw', w: 60, r: 10 }]
  };
  const paint = g => g && Array.isArray(g.stops) ? g.stops.map(s => s.color).join('|') : '';
  const rectFill = (rects, x, y, w, h, stops) => rects.find(r => r.x === x && r.y === y && r.w === w && r.h === h && paint(r.fillStyle) === stops);

  // Sync fake-canvas path: no ctx.drawImage, so the procedural moody-gym scene is painted.
  const r = buildSyncInfo(ctx, sess, '2026-12-20', 'plates_glow');
  assert.equal(r.data.hasPhoto, true);
  assert.equal(r.data.feiEnabled, true);
  assert.equal(r.height, 1074);
  const gymBg = r.gradients.find(g => g.type === 'linear' && paint(g) === '#1C2026|#13161B|#0C0E12|#07080B');
  assert.ok(gymBg, 'procedural moody gym gradient');
  assert.ok(r.fillRects.find(x => x.x === 0 && x.y === 0 && x.w === 900 && x.h === 680 && paint(x.fillStyle) === '#1C2026|#13161B|#0C0E12|#07080B'), 'moody gym fills full stage+70');
  assert.ok(r.gradients.find(g => g.type === 'linear' && Math.abs(g.y0 - 680 * 0.72) < 0.01 && g.y1 === 680 && paint(g) === '#171A20|#0F1115|#07080A'), 'moody gym floor gradient');
  const vig = r.gradients.find(g => g.type === 'radial' && paint(g) === 'rgba(0,0,0,0)|rgba(0,0,0,0.62)');
  assert.ok(vig, 'moody gym vignette');
  assert.ok(r.fillRects.find(x => x.x === 0 && x.y === 0 && x.w === 900 && x.h === 680 && paint(x.fillStyle) === 'rgba(0,0,0,0)|rgba(0,0,0,0.62)'));

  // Fade to #0E1014 from stageH-165 (445) to stageH+70 (680), and top scrim over 0..150.
  const fade = r.gradients.find(g => g.type === 'linear' && g.y0 === 445 && g.y1 === 680 && g.stops.length === 3
    && g.stops[0].color === 'rgba(14, 16, 20, 0)' && g.stops[1].offset === 0.65 && g.stops[1].color === 'rgba(14, 16, 20, 0.86)' && g.stops[2].color === 'rgba(14, 16, 20, 1)');
  assert.ok(fade, 'dark fade gradient stageH-165 -> stageH+70');
  assert.ok(rectFill(r.fillRects, 0, 445, 900, 235, 'rgba(14, 16, 20, 0)|rgba(14, 16, 20, 0.86)|rgba(14, 16, 20, 1)'), 'fade fills 0,445,900,235');
  const scrim = r.gradients.find(g => g.type === 'linear' && g.y0 === 0 && g.y1 === 150 && g.stops.length === 2
    && g.stops[0].color === 'rgba(8, 10, 12, 0.56)' && g.stops[1].color === 'rgba(8, 10, 12, 0)');
  assert.ok(scrim, 'top vignette scrim gradient');
  assert.ok(rectFill(r.fillRects, 0, 0, 900, 150, 'rgba(8, 10, 12, 0.56)|rgba(8, 10, 12, 0)'), 'top scrim fills 0,0,900,150');
  const badge = r.fills.find(f => f.bbox && f.bbox.x === 56 && f.bbox.y === 104 && Math.abs(f.bbox.w - 136) < 0.01 && f.bbox.h === 224);
  assert.ok(badge && badge.fillStyle === 'rgba(12, 14, 18, 0.78)', 'translucent photo anatomy badge fill');
  assert.ok(!r.fills.some(f => f.fillStyle === 'rgba(14, 17, 22, 0.76)'), 'default opaque-ish badge fill not used in photo mode');
  assert.ok(r.texts.some(t => t.text === '目标肌群' && t.fillStyle === '#6AAED6'));
  assert.ok(!r.gradients.some(g => paint(g) === '#1C2028|#12151A|#0C0E12'), 'default stage radial backdrop replaced by photo');
  assertChinesePlanA(r, 'photo fallback');

  // Real scene image path: cover crop 1600x1200 into 900x680 -> x≈-3.33, w≈906.67, h=680; action Fei pull drawn above.
  const r2 = renderDirect(ctx, sess, '2026-12-20', 'plates_glow', {
    __scene: { src: 'data:image/svg+xml;base64,SCENE', nw: 1600, nh: 1200 },
    actionPush: { src: './assets/fei/fei-action-push.webp', nw: 743, nh: 760 },
    actionPull: { src: './assets/fei/fei-action-pull.webp', nw: 760, nh: 692 },
    actionLegs: { src: './assets/fei/fei-action-legs.webp', nw: 760, nh: 680 }
  });
  assert.equal(r2.data.hasPhoto, true);
  const sceneDraw = r2.main.drawImages.find(d => !d.isCanvas);
  assert.ok(sceneDraw, 'scene image drawn');
  assert.equal(sceneDraw.src, 'data:image/svg+xml;base64,SCENE');
  assert.ok(Math.abs(sceneDraw.x - (-3.3333)) < 0.01, 'cover crop x: ' + sceneDraw.x);
  assert.equal(sceneDraw.y, 0);
  assert.ok(Math.abs(sceneDraw.w - 906.6667) < 0.01, 'cover crop w: ' + sceneDraw.w);
  assert.equal(sceneDraw.h, 680);
  assert.equal(r2.main.drawImages.length, 2, 'scene + relit action canvas');
  assert.equal(r2.canvasCount, 3);
  assert.equal(r2.off[0].drawImages[0].src, './assets/fei/fei-action-pull.webp', 'pull split maps to pull action asset in photo mode');
  assert.ok(rectFill(r2.main.fillRects, 0, 445, 900, 235, 'rgba(14, 16, 20, 0)|rgba(14, 16, 20, 0.86)|rgba(14, 16, 20, 1)'), 'photo fade over real scene');
  assert.ok(rectFill(r2.main.fillRects, 0, 0, 900, 150, 'rgba(8, 10, 12, 0.56)|rgba(8, 10, 12, 0)'), 'top scrim over real scene');
  assert.ok(!r2.main.gradients.some(g => paint(g) === '#1C2026|#13161B|#0C0E12|#07080B'), 'procedural fallback skipped when scene draws');
  assert.ok(r2.main.fills.find(f => f.fillStyle === 'rgba(12, 14, 18, 0.78)' && f.bbox && f.bbox.x === 56 && f.bbox.y === 104));
  assertChinesePlanA({ texts: r2.main.texts }, 'photo scene');

  // Portrait scene also covers 900x680 without letterboxing (draw width >= 900 and height = 680 or wider crop).
  const portraitSess = Object.assign({}, sess, { id: 'photo-portrait' });
  const r3 = renderDirect(ctx, portraitSess, '2026-12-20', 'dumbbell_rack', {
    __scene: { src: 'data:image/svg+xml;base64,PORTRAIT', nw: 600, nh: 1200 },
    actionPush: { src: './assets/fei/fei-action-push.webp', nw: 743, nh: 760 }
  });
  const portraitDraw = r3.main.drawImages.find(d => !d.isCanvas);
  assert.ok(portraitDraw);
  assert.ok(portraitDraw.h >= 680 - 0.01 && portraitDraw.w >= 900 - 0.01, 'portrait scene covers full frame');
  assert.ok(Math.abs(portraitDraw.h - 680 * Math.max(900 / 600, 680 / 1200) / (680 / 1200)) < 0.01);
});

test('海报编码与异步生成：优先 toBlob→FileReader dataURL、空 Blob 拒绝、无 FileReader 同步降级、异步加载 13 项菲资产与编码失败传播', async () => {
  const sess = {
    id: 'encode-sess', kind: 0, startedAt: 1, completedAt: 2, durationSeconds: 600, notes: {}, samplePhotoId: '',
    sets: [{ id: 'e1', exerciseId: 'barbell_bench_press', name: '杠铃卧推', muscle: '胸', mode: 'raw', w: 60, r: 8 }]
  };
  // Default canvas lacks toBlob -> synchronous toDataURL, and buildShareCardDataUrl is synchronous too.
  const ctxSync = newCtx();
  const urlSync = run(ctxSync, "encodePoster(document.createElement('canvas'))");
  assert.equal(typeof urlSync, 'string');
  assert.equal(urlSync, 'data:image/png;base64,FAKE');
  const syncInfo = buildSyncInfo(ctxSync, sess, '2026-12-20');
  assert.equal(syncInfo.isPromise, false);
  assert.equal(syncInfo.url, 'data:image/png;base64,FAKE');

  // toBlob + FileReader path resolves asynchronously to data URL.
  const ctxBlob = newCtx();
  run(ctxBlob, '__withToBlob=true;true');
  const blobPromise = run(ctxBlob, "encodePoster(document.createElement('canvas'))");
  assert.ok(blobPromise && typeof blobPromise.then === 'function', 'encodePoster prefers async toBlob when available');
  assert.equal(await blobPromise, 'data:image/png;base64,FAKEBLOB');
  const blobCardUrl = run(ctxBlob, `buildShareCardDataUrl(${JSON.stringify(sess)},'2026-12-20','')`);
  assert.ok(blobCardUrl && typeof blobCardUrl.then === 'function', 'buildShareCardDataUrl returns Promise when toBlob encoding is used');
  assert.equal(await blobCardUrl, 'data:image/png;base64,FAKEBLOB');

  // Missing FileReader falls back to synchronous toDataURL even when toBlob exists.
  const ctxNoFR = newCtx({ noFileReader: true });
  run(ctxNoFR, '__withToBlob=true;true');
  const urlNoFR = run(ctxNoFR, "encodePoster(document.createElement('canvas'))");
  assert.equal(typeof urlNoFR, 'string');
  assert.equal(urlNoFR, 'data:image/png;base64,FAKE');

  // Null blob rejects with PNG encoding failed.
  const ctxNull = newCtx();
  run(ctxNull, '__toBlobNull=true;true');
  const nullPromise = run(ctxNull, "encodePoster(document.createElement('canvas'))");
  await assert.rejects(Promise.resolve(nullPromise), /PNG encoding failed/);

  // Async Plan A path (drawImage available): lazy-loads theme asset via preloadThemeAssets, and preloadAll loads all 22 Fei assets.
  const ctxAsync = newCtx();
  run(ctxAsync, '__withDrawImage=true;true');
  const asyncUrl = run(ctxAsync, `buildShareCardDataUrl(${JSON.stringify(sess)},'2026-12-20','')`);
  assert.ok(asyncUrl && typeof asyncUrl.then === 'function', 'drawImage-capable path returns Promise');
  assert.equal(await asyncUrl, 'data:image/png;base64,FAKE');
  await run(ctxAsync, 'FeiStudioV2.preloadAll(FEI_ASSET_BASE)');
  const loadedKeys = json(ctxAsync, 'Object.keys(FeiStudioV2.getLoadedAssets(FEI_ASSET_BASE)||{}).sort()');
  assert.equal(loadedKeys.length, 22, 'preloaded all 22 Fei assets: ' + loadedKeys.join(','));
  for (const key of ['actionPush', 'actionPull', 'actionLegs', 'inkPush', 'bauhausPush', 'vinylLegs']) assert.ok(loadedKeys.includes(key), 'preloaded ' + key);
  const assetCount = json(ctxAsync, 'Object.keys(FeiStudioV2.ASSET_FILES).length');
  assert.equal(assetCount, 22);

  // Global encoding failure propagates as rejection (for retry UI) instead of silently resolving.
  const ctxFail = newCtx();
  run(ctxFail, '__withDrawImage=true;__toBlobNull=true;true');
  const failUrl = run(ctxFail, `buildShareCardDataUrl(${JSON.stringify(sess)},'2026-12-20','')`);
  await assert.rejects(Promise.resolve(failUrl), /PNG encoding failed/);
});

test('资源、Service Worker 与真实服务器：13 项菲资产/3 新 WebP 尺寸与 VP8X 头、缓存 v27、预缓存 19 项、安装不 skipWaiting、HTTP 200 image/webp', async () => {
  const diskFiles = fs.readdirSync(feiDir).filter(f => fs.statSync(path.join(feiDir, f)).isFile()).sort();
  assert.deepEqual(diskFiles, ALL_FEI_FILES, 'preview/assets/fei contains exactly 22 assets');
  const expectedSizes = {
    'fei-action-push.webp': 83634,
    'fei-action-pull.webp': 95068,
    'fei-action-legs.webp': 96080
  };
  const expectedDims = {
    'fei-action-push.webp': [743, 760],
    'fei-action-pull.webp': [760, 692],
    'fei-action-legs.webp': [760, 680]
  };
  const expectedVp8x = {
    'fei-action-push.webp': 'e60200f70200',
    'fei-action-pull.webp': 'f70200b30200',
    'fei-action-legs.webp': 'f70200a70200'
  };
  for (const file of Object.keys(expectedSizes)) {
    const full = path.join(feiDir, file);
    const buf = fs.readFileSync(full);
    assert.equal(buf.length, expectedSizes[file], file + ' byte size');
    assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(buf.subarray(8, 12).toString('ascii'), 'WEBP');
    assert.equal(buf.subarray(12, 16).toString('ascii'), 'VP8X', file + ' VP8X extended header');
    const hex = buf.subarray(24, 30).toString('hex');
    assert.equal(hex, expectedVp8x[file], file + ' VP8X canvas size bytes');
    const w = buf[24] + (buf[25] << 8) + (buf[26] << 16) + 1;
    const h = buf[27] + (buf[28] << 8) + (buf[29] << 16) + 1;
    assert.deepEqual([w, h], expectedDims[file], file + ' decoded dimensions');
  }

  // Service Worker: v30 with 22 Fei precache entries (28 total), install never skipWaiting, message triggers skipWaiting.
  assert.match(swSource, /const CACHE_NAME = 'fitness-log-v30';/, 'cache bumped to v30');
  assert.ok(!/fitness-log-v29/.test(swSource), 'stale v29 cache name removed');
  const precacheMatch = swSource.match(/const PRECACHE_URLS = \[([\s\S]*?)\];/);
  assert.ok(precacheMatch, 'PRECACHE_URLS present');
  const entries = [...precacheMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  assert.equal(entries.length, 28, '6 shell + 22 Fei precache entries');
  const feiEntries = entries.filter(e => e.startsWith('./assets/fei/'));
  assert.equal(feiEntries.length, 22);
  for (const f of ALL_FEI_FILES) assert.ok(entries.includes('./assets/fei/' + f), 'precache includes ' + f);
  for (const f of ['fei-action-push.webp', 'fei-action-pull.webp', 'fei-action-legs.webp']) assert.ok(entries.includes('./assets/fei/' + f));
  const installStart = swSource.indexOf("addEventListener('install'");
  const messageStart = swSource.indexOf("addEventListener('message'");
  const activateStart = swSource.indexOf("addEventListener('activate'");
  assert.ok(installStart >= 0 && messageStart > installStart && activateStart > messageStart);
  const installBlock = swSource.slice(installStart, messageStart);
  assert.ok(!/skipWaiting\s*\(/.test(installBlock), 'install block must not call skipWaiting()');
  assert.match(installBlock, /caches\.open\(CACHE_NAME\)/);
  assert.match(installBlock, /cache\.addAll\(PRECACHE_URLS/);
  const messageBlock = swSource.slice(messageStart, activateStart);
  assert.match(messageBlock, /SKIP_WAITING/);
  assert.match(messageBlock, /self\.skipWaiting\(\)/);

  // Spawn an isolated temp data server (never port 8787), verify it serves the new assets with image/webp.
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fitness-share-v3-server-qa-'));
  const dataDir = path.join(tmpRoot, 'data');
  await fs.promises.mkdir(dataDir, { recursive: true });
  const port = await freePort();
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    ENV_FILE: path.join(dataDir, 'server.env'),
    DESKTOP_SANDBOX_DIR: path.join(tmpRoot, 'desktop-sandbox'),
    SNAPSHOT_SOURCE_FILE: path.join(tmpRoot, 'missing-snapshot.json'),
    HOST: '127.0.0.1',
    PORT: String(port),
    SYNC_ACCESS_KEY: 'qa-share-v3-server-key-' + 'x'.repeat(32),
    MAX_BACKUPS: '2',
    CORS_ORIGIN: ''
  };
  delete env.ORCA_WEBHOOK_URL;
  let proc = null;
  let log = '';
  try {
    proc = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
      cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe']
    });
    proc.stdout.on('data', d => { log += d.toString('utf8'); });
    proc.stderr.on('data', d => { log += d.toString('utf8'); });
    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => { try { const res = await fetch(`${base}/api/health`); return res.ok; } catch { return false; } }, 'share-v3 temp server health', 20000);
    const indexRes = await fetch(`${base}/preview/index.html`);
    assert.equal(indexRes.status, 200, 'server serves preview/index.html');
    const indexHtml = await indexRes.text();
    assert.ok(indexHtml.includes('renderPlanAPosterSync'), 'served app contains Plan A renderer');
    const swRes = await fetch(`${base}/preview/sw.js`);
    assert.equal(swRes.status, 200, 'server serves preview/sw.js');
    const servedSw = await swRes.text();
    assert.ok(servedSw.includes("const CACHE_NAME = 'fitness-log-v30';"), 'served SW is v30');
    for (const file of Object.keys(expectedSizes)) {
      const res = await fetch(`${base}/preview/assets/fei/${file}`);
      assert.equal(res.status, 200, `server status for ${file}`);
      assert.match(res.headers.get('content-type') || '', /^image\/webp\b/i, `server content-type for ${file}: ${res.headers.get('content-type')}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const disk = fs.readFileSync(path.join(feiDir, file));
      assert.equal(buf.length, disk.length, `${file} served byte length matches disk`);
      assert.ok(buf.equals(disk), `${file} served bytes match disk`);
    }
    assert.ok(!log.includes('qa-share-v3-server-key'), 'server log must not leak sync key');
  } finally {
    killTree(proc);
    await new Promise(resolve => setTimeout(resolve, 250));
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

// __TESTS__

async function main() {
  let passed = 0;
  const failures = [];
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
      console.log('ok - ' + name);
    } catch (err) {
      failures.push({ name, err });
      console.error('FAIL - ' + name + '\n' + (err && err.stack ? err.stack : String(err)));
    }
  }
  console.log(`\n${passed}/${tests.length} share-v3 tests passed`);
  if (failures.length) {
    console.error(`\n${failures.length} failing test(s):`);
    for (const f of failures) console.error(' - ' + f.name);
    process.exit(1);
  }
}

main().catch(err => { console.error(err); process.exit(1); });

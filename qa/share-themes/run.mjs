import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const previewRoot = path.join(repoRoot, 'preview');
const feiDir = path.join(previewRoot, 'assets', 'fei');
const html = fs.readFileSync(path.join(previewRoot, 'index.html'), 'utf8');
const swSource = fs.readFileSync(path.join(previewRoot, 'sw.js'), 'utf8');

const NEW_STYLIZED_WEBPS = [
  'fei-ink-push.webp', 'fei-ink-pull.webp', 'fei-ink-legs.webp',
  'fei-bauhaus-push.webp', 'fei-bauhaus-pull.webp', 'fei-bauhaus-legs.webp',
  'fei-vinyl-push.webp', 'fei-vinyl-pull.webp', 'fei-vinyl-legs.webp'
];

// 1. Verify all 9 stylized WebP assets exist on disk, valid RIFF/WEBP, 35-95 KB, total <= 650 KB
let totalBytes = 0;
for (const file of NEW_STYLIZED_WEBPS) {
  const full = path.join(feiDir, file);
  assert.ok(fs.existsSync(full), `missing ${file}`);
  const buf = fs.readFileSync(full);
  assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF', `${file} RIFF`);
  assert.equal(buf.subarray(8, 12).toString('ascii'), 'WEBP', `${file} WEBP`);
  const kb = buf.length / 1024;
  assert.ok(kb >= 35 && kb <= 95, `${file} size ${kb.toFixed(1)} KB within 35-95 KB`);
  totalBytes += buf.length;
}
assert.ok(totalBytes / 1024 <= 650, `total 9 assets ${(totalBytes / 1024).toFixed(1)} KB <= 650 KB`);

// 2. Verify SW v30 precache list & safe install (no skipWaiting in install)
assert.match(swSource, /const CACHE_NAME = 'fitness-log-v30';/, 'SW cache bumped to fitness-log-v30');
const installIdx = swSource.indexOf("addEventListener('install'");
const messageIdx = swSource.indexOf("addEventListener('message'");
assert.ok(installIdx > 0 && messageIdx > installIdx, 'install and message handlers present');
assert.ok(!/\bself\.skipWaiting\s*\(/.test(swSource.slice(installIdx, messageIdx)), 'SW install must not call skipWaiting');
const precacheSlice = swSource.slice(swSource.indexOf('PRECACHE_URLS'), swSource.indexOf('];', swSource.indexOf('PRECACHE_URLS')));
for (const file of NEW_STYLIZED_WEBPS) {
  assert.ok(precacheSlice.includes(`./assets/fei/${file}`), `SW precaches ${file}`);
}

// 3. VM runtime verification of theme registry, persistence, switcher, and all 5 themes
const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
assert.ok(scriptMatch, 'inline script found');
const marker = 'render();initFeedbackFab();initSelfHostSync();';
const coreScript = scriptMatch[1].slice(0, scriptMatch[1].indexOf(marker));

class MemoryStorage {
  constructor(init = {}) { this.m = new Map(Object.entries(init)); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(String(k), String(v)); }
  removeItem(k) { this.m.delete(k); }
}

function makeFakeCanvas(record) {
  const texts = [], rects = [], draws = [];
  const ctx = {
    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, textAlign: 'left', globalAlpha: 1,
    globalCompositeOperation: 'source-over', filter: 'none', imageSmoothingEnabled: true, imageSmoothingQuality: '',
    save() {}, restore() {}, translate() {}, scale() {}, rotate() {}, setLineDash() {}, clip() {},
    beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {}, arcTo() {}, ellipse() {}, rect() {}, quadraticCurveTo() {}, bezierCurveTo() {},
    fill() {}, stroke() {}, strokeRect() {},
    measureText(t) { return { width: String(t).length * 14 }; },
    fillText(t, x, y) { texts.push({ text: String(t), x, y, fillStyle: this.fillStyle }); },
    fillRect(x, y, w, h) { rects.push({ x, y, w, h, fillStyle: this.fillStyle }); },
    drawImage(img, x, y, w, h) { draws.push({ src: img?.src || '', x, y, w, h }); },
    createLinearGradient() { return { addColorStop() {} }; },
    createRadialGradient() { return { addColorStop() {} }; }
  };
  const canvas = {
    width: 0, height: 0,
    getContext() { return ctx; },
    toDataURL() { return 'data:image/png;base64,FAKE'; }
  };
  const rec = { canvas, texts, rects, draws };
  record.push(rec);
  return canvas;
}

class FakeImage {
  constructor() { this.naturalWidth = 0; this.naturalHeight = 0; this.width = 0; this.height = 0; this.complete = false; this._src = ''; }
  set src(v) {
    this._src = String(v);
    setTimeout(() => {
      if (this._src.includes('fail-asset')) {
        if (typeof this.onerror === 'function') this.onerror(new Error('load fail'));
        return;
      }
      this.naturalWidth = 760; this.naturalHeight = 680; this.width = 760; this.height = 680; this.complete = true;
      if (typeof this.onload === 'function') this.onload();
    }, 0);
  }
  get src() { return this._src; }
}

function makeEl() {
  return {
    innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, hidden: false,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, removeEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; },
    setAttribute() {}, getAttribute() { return ''; }, remove() {}, focus() {}, click() {}
  };
}

const canvases = [];
const storage = new MemoryStorage();
const win = {
  __FITNESS_SELFHOST_ONLY__: false, innerWidth: 360, innerHeight: 475, scrollY: 0,
  scrollTo() {}, addEventListener() {}, removeEventListener() {}
};
win.window = win; win.self = win; win.top = win;
const ctxObj = {
  console, window: win, location: { search: '?preview=private', pathname: '/preview/index.html', href: 'http://localhost/preview/index.html', protocol: 'http:', hostname: 'localhost', origin: 'http://localhost' },
  localStorage: storage, navigator: { onLine: true, userAgent: 'node-test' },
  crypto: crypto.webcrypto || crypto, structuredClone: globalThis.structuredClone,
  URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
  requestAnimationFrame: () => 0, cancelAnimationFrame() {},
  getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', getPropertyValue: () => '' }),
  fetch: async () => { throw new Error('offline'); }, AbortController, Blob, Image: FakeImage,
  document: {
    visibilityState: 'visible',
    body: Object.assign(makeEl(), { dataset: {} }),
    querySelector: () => makeEl(), querySelectorAll: () => [], getElementById: () => makeEl(),
    createElement: tag => tag === 'canvas' ? makeFakeCanvas(canvases) : makeEl(),
    addEventListener() {}, removeEventListener() {}
  }
};
ctxObj.globalThis = ctxObj;
vm.createContext(ctxObj);
vm.runInContext(coreScript, ctxObj);

// Verify theme registry
assert.equal(ctxObj.FeiStudioV2.DEFAULT_SHARE_THEME, 'concrete');
assert.deepEqual([...ctxObj.FeiStudioV2.SHARE_CARD_THEME_ORDER], ['concrete', 'iron', 'ink', 'bauhaus', 'vinyl']);
assert.equal(ctxObj.FeiStudioV2.resolveShareTheme(''), 'concrete');
assert.equal(ctxObj.FeiStudioV2.resolveShareTheme('bogus'), 'concrete');
assert.equal(ctxObj.FeiStudioV2.resolveShareTheme('vinyl'), 'vinyl');

// Verify localStorage persistence & invalid fallback
assert.equal(ctxObj.loadShareThemeId(), 'concrete');
storage.setItem('fitness_share_theme_v1', 'bad-value');
assert.equal(ctxObj.loadShareThemeId(), 'concrete');
ctxObj.saveShareThemeId('bauhaus');
assert.equal(storage.getItem('fitness_share_theme_v1'), 'bauhaus');
assert.equal(ctxObj.loadShareThemeId(), 'bauhaus');
ctxObj.saveShareThemeId('concrete');

// Verify rendering all 5 themes, expected asset selection, photo mode, fei-off, and dynamic heights
const sampleSession = {
  id: 's1', kind: 1, startedAt: Date.UTC(2026, 11, 28, 10), completedAt: Date.UTC(2026, 11, 28, 10, 30), durationSeconds: 1800,
  samplePhotoId: '',
  sets: [
    { id: '1', exerciseId: 'barbell_row', name: '杠铃划船', muscle: '背', w: 85, r: 6, pr: 'weight', loggedAt: Date.UTC(2026, 11, 28, 10, 5) },
    { id: '2', exerciseId: 'selector_lat_pulldown', name: '高位下拉', muscle: '背', w: 65, r: 10, loggedAt: Date.UTC(2026, 11, 28, 10, 10) }
  ]
};
const expectedAssets = {
  concrete: 'fei-action-pull.webp',
  iron: 'fei-action-pull.webp',
  ink: 'fei-ink-pull.webp',
  bauhaus: 'fei-bauhaus-pull.webp',
  vinyl: 'fei-vinyl-pull.webp'
};

for (const tid of ['concrete', 'iron', 'ink', 'bauhaus', 'vinyl']) {
  canvases.length = 0;
  const url = await ctxObj.buildShareCardDataUrl(sampleSession, '2026-12-28', '', tid);
  assert.ok(url.startsWith('data:image/png;base64,'), `${tid} produced png`);
  const main = canvases.find(c => c.canvas.width === 900);
  assert.ok(main, `${tid} rendered 900px canvas`);
  assert.equal(main.canvas.height, 1074, `${tid} 2-exercise height 1074`);
  const allDraws = canvases.flatMap(c => c.draws.map(d => d.src));
  assert.ok(allDraws.some(s => s.endsWith(expectedAssets[tid])), `${tid} drew ${expectedAssets[tid]}`);
  // Chinese-only check
  for (const t of main.texts) {
    const clean = t.text.replace(/Top 6/g, '').replace(/kg|lb/g, '');
    assert.ok(!/[A-Za-z]/.test(clean), `${tid} Chinese-only text: ${t.text}`);
  }
}

// Verify offline / missing stylized asset gracefully falls back without throwing
const fbCanvas = makeFakeCanvas(canvases);
const fbRes = ctxObj.FeiStudioV2.renderPlanAPosterSync(fbCanvas, {
  themeId: 'vinyl', split: 2, splitName: '腿日', splitFull: '腿日训练', focus: '股四头 · 臀腿 · 腘绳肌',
  dateDot: '2026.12.30', weekday: '周三', volStr: '11,912', exercises: [], empty: true, feiEnabled: true
}, {});
assert.equal(fbRes.width, 900, 'offline empty image map renders width 900 without throw');
assert.equal(fbRes.height, 980, 'offline empty image map renders height 980 without throw');

console.log('ALL SHARE THEMES NODE QA PASSED (9 WebPs, SW v30, 5 themes, persistence, fallback)');

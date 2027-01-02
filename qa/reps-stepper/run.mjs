import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const htmlPath = path.join(repoRoot, 'preview', 'index.html');
const swPath = path.join(repoRoot, 'preview', 'sw.js');

const html = fs.readFileSync(htmlPath, 'utf8');
const swSource = fs.readFileSync(swPath, 'utf8');
const cssText = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] || '';
const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
assert.ok(scriptMatch, 'preview/index.html must contain inline script');
const bootstrapMarker = 'render();initFeedbackFab();initSelfHostSync();';
const markerIndex = scriptMatch[1].indexOf(bootstrapMarker);
assert.ok(markerIndex > 0, 'bootstrap marker not found');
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
    disabled: false, style: {}, dataset: {}, _attrs: {},
    classList: {
      _set: new Set(),
      add(...xs) { xs.forEach(x => this._set.add(x)); },
      remove(...xs) { xs.forEach(x => this._set.delete(x)); },
      toggle(x, f) { if (f === undefined) this._set.has(x) ? this._set.delete(x) : this._set.add(x); else if (f) this._set.add(x); else this._set.delete(x); },
      contains(x) { return this._set.has(x); }
    },
    addEventListener() {}, removeEventListener() {},
    close() { this.open = false; }, showModal() { this.open = true; },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
    focus() {}, select() {}, setCustomValidity() {}, reportValidity() { return true; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    getAttribute(k) { return this._attrs[k] ?? null; },
    removeAttribute(k) { delete this._attrs[k]; },
    append() {}, remove() {}, click() {}
  };
}

function createApp(storage = new MemoryStorage(), opts = {}) {
  const elements = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const addListener = (map, type, fn) => { if (!map.has(type)) map.set(type, []); map.get(type).push(fn); };
  const dispatch = (map, event) => { for (const fn of map.get(event.type) || []) fn(event); };
  const getElement = selector => { if (!elements.has(selector)) elements.set(selector, makeElement(selector)); return elements.get(selector); };
  const search = opts.search ?? '?preview=private';
  const document = {
    visibilityState: 'visible',
    body: Object.assign(makeElement('body'), { dataset: {} }),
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
  const contextObject = {
    console, document, window, location, localStorage: storage,
    navigator: { onLine: true, userAgent: 'node-test' },
    crypto: crypto.webcrypto || crypto,
    structuredClone: globalThis.structuredClone,
    URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', getPropertyValue: () => '' }),
    fetch: opts.fetchImpl || (async () => { throw new Error('network disabled'); }),
    AbortController, Blob, File: undefined, Image: class {}, Event: SimpleEvent
  };
  contextObject.globalThis = contextObject;
  const ctx = vm.createContext(contextObject);
  vm.runInContext(coreScript, ctx, { filename: 'preview/index.html' });
  vm.runInContext('render=()=>{};refreshLogButton=()=>{};', ctx);
  return { ctx, storage, element: getElement };
}

const run = (app, code) => vm.runInContext('{' + code + '\n}', app.ctx);
const json = (app, expr) => JSON.parse(JSON.stringify(vm.runInContext(expr, app.ctx)));

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`PASS [reps-stepper:node] ${name}`);
}

// 1. Static CSS, token, ARIA, and SW guardrails
check('SW v29 + 13 Fei assets + no install skipWaiting', () => {
  const cacheName = swSource.match(/const\s+CACHE_NAME\s*=\s*['"]([^'"]+)['"]/)?.[1] || '';
  const feiAssets = (swSource.match(/\.\/assets\/fei\/[^'"]+\.(?:webp|gif)/g) || []).length;
  const installBlock = swSource.match(/addEventListener\(\s*['"]install['"][\s\S]*?\}\);/)?.[0] || '';
  assert.equal(cacheName, 'fitness-log-v29');
  assert.equal(feiAssets, 13);
  assert.equal(/skipWaiting\s*\(/.test(installBlock), false);
});

check('CSS token guardrails (4 radii, 2 border colors, 0 syntax/duplicate errors, 0 raw px font-size)', () => {
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const radii = new Set([...stripped.matchAll(/border-radius\s*:\s*([^;}\n]+)/gi)].map(m => m[1].replace(/!important/i, '').trim()).filter(v => v !== '0'));
  assert.ok(radii.size <= 4, `expected <=4 border-radius tokens, got ${[...radii].join(', ')}`);
  const borderColors = new Set();
  for (const m of stripped.matchAll(/border(?:-(?:top|right|bottom|left))?(?:-color)?\s*:\s*([^;}\n]+)/gi)) {
    const v = m[1].trim();
    if (/^(?:0|none|transparent|inherit)$/i.test(v)) continue;
    const cm = v.match(/var\(--[a-z0-9-]+\)|rgba?\([^)]+\)|#[0-9a-f]{3,8}/i);
    if (cm && cm[0] !== 'transparent' && !cm[0].includes('accent') && !cm[0].includes('warn') && !cm[0].includes('danger')) borderColors.add(cm[0]);
  }
  assert.ok(borderColors.size <= 2, `expected <=2 border stroke colors, got ${[...borderColors].join(', ')}`);
  assert.doesNotMatch(html, /font-size:\s*[\d.]+px|font-weight:\s*(?:650|750)/);
  const ruleRe = /([^{}@]+)\{([^{}]+)\}/g;
  let rm;
  const dupes = [];
  while ((rm = ruleRe.exec(stripped))) {
    const seen = new Map();
    for (const decl of rm[2].split(';')) {
      const t = decl.trim(); if (!t) continue;
      const ci = t.indexOf(':'); if (ci < 0) continue;
      const prop = t.slice(0, ci).trim().toLowerCase(), val = t.slice(ci + 1).trim();
      if (seen.has(prop)) {
        const isVp = (prop === 'min-height' || prop === 'max-height') && /(100vh|100dvh|86vh|var\(--app-vh|calc\()/i.test(seen.get(prop) + ' ' + val);
        if (!isVp) dupes.push(`${rm[1].trim()} -> ${prop}`);
      }
      seen.set(prop, val);
    }
  }
  assert.equal(dupes.length, 0, 'duplicate CSS properties: ' + dupes.join('; '));
});

check('Reps stepper markup, ARIA labels, and tabular-nums present', () => {
  const app = createApp();
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    db.blank.plans[0]=[['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench']];
    db.blank=normalizeSpace(db.blank,false);saveLocalOnly();
    newDraft(0,today(),false);handle('skipWarmup');
  `);
  const out = json(app, `page='train';train()`);
  assert.ok(out.includes('class="heroMetricRow heroRepsRow"'), 'reps sits inside .heroMetricRow.heroRepsRow');
  assert.ok(out.includes('data-a="adjust" data-v="r-" aria-label="减少 1 次"'), 'reps minus button has exact aria-label');
  assert.ok(out.includes('data-a="adjust" data-v="r+" aria-label="增加 1 次"'), 'reps plus button has exact aria-label');
  assert.ok(out.includes('id="heroRepsTrigger" data-a="quickNum" data-v="r"'), 'direct input trigger preserved');
  assert.ok(out.includes('class="heroRepsNum num"'), 'tabular-nums class on reps number');
});

// 2. +1 / -1 step, auto-sync subsequent sets, lower bound 1 & upper bound 999
check('+1 / -1 stepping, boundary protection (min=1, max=999), disabled attrs, subsequent auto-sync', () => {
  const app = createApp();
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    db.blank.plans[0]=[['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench']];
    db.blank=normalizeSpace(db.blank,false);saveLocalOnly();
    newDraft(0,today(),false);handle('skipWarmup');
  `);
  run(app, `handle('adjust','r+');`);
  let st = json(app, `({
    rs: S().draft.setRows['slot-bench'].filter(x=>!x.warmup).map(x=>x.r),
    inputR: S().draft.inputs['slot-bench'].r
  })`);
  assert.deepEqual(st.rs, [9, 9, 9], '+1 increments current set and auto-syncs pending subsequent sets');
  assert.equal(st.inputR, 9, 'draft input synced');

  run(app, `handle('adjust','r-');handle('adjust','r-');`);
  st = json(app, `S().draft.setRows['slot-bench'].filter(x=>!x.warmup).map(x=>x.r)`);
  assert.deepEqual(st, [7, 7, 7], '-1 decrements cleanly');

  // Lower bound 1
  run(app, `
    let d=S().draft,rows=ensureSetRows(d,d.ex[0]),idx=activeRowIndex(d,d.ex[0]);
    rows[idx].r=2;handle('adjust','r-');
  `);
  let curR = json(app, `ensureSetRows(S().draft,S().draft.ex[0])[activeRowIndex(S().draft,S().draft.ex[0])].r`);
  assert.equal(curR, 1);
  let htmlAt1 = json(app, `train()`);
  assert.ok(/data-v="r-" aria-label="减少 1 次" disabled>−/.test(htmlAt1), 'minus button disabled when reps=1');
  let updatedBefore = json(app, `S().draft.updatedAt`);
  run(app, `handle('adjust','r-');`);
  curR = json(app, `ensureSetRows(S().draft,S().draft.ex[0])[activeRowIndex(S().draft,S().draft.ex[0])].r`);
  let updatedAfter = json(app, `S().draft.updatedAt`);
  assert.equal(curR, 1, 'r- at 1 stays 1');
  assert.equal(updatedAfter, updatedBefore, 'r- at 1 is a clean no-op');

  // Upper bound 999
  run(app, `
    let d=S().draft,rows=ensureSetRows(d,d.ex[0]),idx=activeRowIndex(d,d.ex[0]);
    rows[idx].r=998;handle('adjust','r+');
  `);
  curR = json(app, `ensureSetRows(S().draft,S().draft.ex[0])[activeRowIndex(S().draft,S().draft.ex[0])].r`);
  assert.equal(curR, 999);
  let htmlAt999 = json(app, `train()`);
  assert.ok(/data-v="r\+" aria-label="增加 1 次" disabled>＋/.test(htmlAt999), 'plus button disabled when reps=999');
  run(app, `handle('adjust','r+');`);
  curR = json(app, `ensureSetRows(S().draft,S().draft.ex[0])[activeRowIndex(S().draft,S().draft.ex[0])].r`);
  assert.equal(curR, 999, 'r+ at 999 stays 999');
});

// 3. Direct input override + Astra v24 validation
check('Direct quickNum input override and Astra v24 validation (0, 1000, 1.5 rejected; 12 accepted)', () => {
  const app = createApp();
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    db.blank.plans[0]=[['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench']];
    db.blank=normalizeSpace(db.blank,false);saveLocalOnly();
    newDraft(0,today(),false);handle('skipWarmup');
    openQuickNumSheet('r');
  `);
  const form = app.element('#quickNumForm');
  const inp = app.element('#quickNumInput');
  form.dataset = { field: 'r' };

  for (const bad of ['0', '-3', '1000', '12.5', '']) {
    inp.value = bad;
    run(app, `commitQuickNum();`);
    const curR = json(app, `ensureSetRows(S().draft,S().draft.ex[0])[activeRowIndex(S().draft,S().draft.ex[0])].r`);
    assert.equal(curR, 8, `invalid reps "${bad}" must be rejected`);
  }
  inp.value = '14';
  run(app, `commitQuickNum();`);
  const after = json(app, `ensureSetRows(S().draft,S().draft.ex[0])[activeRowIndex(S().draft,S().draft.ex[0])].r`);
  assert.equal(after, 14, 'valid direct reps input 14 accepted');
});

// 4. Warmup set, bodyweight exercise, completed set review/edit, and pin/plate alternating with weight
check('Warmup, bodyweight, pin/plate alternating, completed set edit, and localStorage reload persistence', () => {
  const storage = new MemoryStorage();
  const app = createApp(storage);
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    let b=db.blank;
    b.plans[0]=[
      ['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench'],
      ['自重引体向上','背',3,10,'pull_up','slot-pullup'],
      ['插销坐姿推胸','胸',3,10,'selector_chest_press','slot-pin']
    ];
    b.preferences={
      pull_up:{mode:'body',modeExplicit:true,unit:'kg',seconds:90,warmupSeconds:45,stepKg:2.5,stepLb:5},
      selector_chest_press:{mode:'pin',modeExplicit:true,unit:'kg',level:7,seconds:90,warmupSeconds:45,stepKg:2.5,stepLb:5}
    };
    db.blank=normalizeSpace(b,false);saveLocalOnly();
    newDraft(0,today(),false);
  `);

  // Warmup set step +1
  const warmBefore = json(app, `({warmup:ensureSetRows(S().draft,S().draft.ex[0])[0].warmup,r:ensureSetRows(S().draft,S().draft.ex[0])[0].r})`);
  assert.equal(warmBefore.warmup, true);
  run(app, `handle('adjust','r+');`);
  const warmAfter = json(app, `({warmR:ensureSetRows(S().draft,S().draft.ex[0])[0].r,formalR:ensureSetRows(S().draft,S().draft.ex[0])[1].r})`);
  assert.equal(warmAfter.warmR, warmBefore.r + 1, 'warmup reps incremented');
  assert.equal(warmAfter.formalR, 8, 'warmup reps adjustment does not corrupt formal set reps');

  // Skip warmup, alternate weight & reps, log set 1, then review & update completed set 1
  run(app, `
    handle('skipWarmup');
    handle('adjust','w+');handle('adjust','r+');handle('adjust','w+');handle('adjust','r-');
  `);
  let formal1 = json(app, `(()=>{let r=ensureSetRows(S().draft,S().draft.ex[0])[activeRowIndex(S().draft,S().draft.ex[0])];return {w:r.w,r:r.r};})()`);
  assert.deepEqual(formal1, { w: 5, r: 8 }, 'alternating weight and reps stepping works cleanly');

  // Log formal set 1, skip rest, select completed set 1, step r+, update
  run(app, `
    lock=0;handle('log');handle('skip');
    let d=S().draft,rows=ensureSetRows(d,d.ex[0]);
    let doneIdx=rows.findIndex(x=>!x.warmup&&x.done);
    handle('selectRow',String(doneIdx));
    handle('adjust','r+');
    lock=0;handle('log');
  `);
  const loggedEntryR = json(app, `S().draft.entries['slot-bench'][0].r`);
  assert.equal(loggedEntryR, 9, 'completed set review + r+ + update updates logged entry');

  // Bodyweight exercise
  run(app, `handle('jump','slot-pullup');handle('skipWarmup');handle('adjust','r+');handle('adjust','r+');`);
  const bodySt = json(app, `(()=>{let d=S().draft,row=d.ex[currentIndex(d)],r=ensureSetRows(d,row)[activeRowIndex(d,row)];return {mode:activeLoadMode(row[4],preferences(row[4])),r:r.r};})()`);
  assert.equal(bodySt.mode, 'body');
  assert.equal(bodySt.r, 12, 'bodyweight exercise reps incremented to 12');

  // Pin exercise
  run(app, `handle('jump','slot-pin');handle('skipWarmup');handle('pinUp');handle('adjust','r-');`);
  const pinSt = json(app, `(()=>{let d=S().draft,row=d.ex[currentIndex(d)],r=ensureSetRows(d,row)[activeRowIndex(d,row)];return {lv:r.pinLevel,r:r.r};})()`);
  assert.deepEqual(pinSt, { lv: 8, r: 9 }, 'pin mode alternating pinUp + r- works cleanly');

  // Reload into fresh VM with same storage -> persisted draft preserves exact reps!
  const app2 = createApp(storage);
  const restored = json(app2, `(()=>{
    let d=S().draft;
    let bodyRow=d.ex.find(x=>x[5]==='slot-pullup');
    let pinRow=d.ex.find(x=>x[5]==='slot-pin');
    return {
      bodyR: ensureSetRows(d,bodyRow).filter(x=>!x.warmup)[0].r,
      pinR: ensureSetRows(d,pinRow).filter(x=>!x.warmup)[0].r,
      loggedBenchR: d.entries['slot-bench'][0].r
    };
  })()`);
  assert.deepEqual(restored, { bodyR: 12, pinR: 9, loggedBenchR: 9 }, 'reload preserves stepped reps across all exercises');
});

// 5. Debounced sync triggered on reps adjust
check('Reps +/- triggers save(true) and schedules debounced self-host sync', () => {
  const app = createApp(new MemoryStorage(), { selfHostOnly: true, search: '' });
  run(app, `
    db.mode='blank';db.guided=true;db.realStarted=true;db.blank=normalizeSpace(null,false);db.demo=null;
    db.blank.plans[0]=[['杠铃卧推','胸',3,8,'barbell_bench_press','slot-bench']];
    db.blank=normalizeSpace(db.blank,false);saveLocalOnly();
    newDraft(0,today(),false);handle('skipWarmup');
    window.__syncCalled = [];
    syncInitialized = true;
    const origSaveHook = onLocalStateSaved;
    onLocalStateSaved = (adjustOnly) => { window.__syncCalled.push(!!adjustOnly); };
    handle('adjust','r+');
    handle('adjust','r-');
  `);
  const calls = json(app, `window.__syncCalled`);
  assert.deepEqual(calls, [true, true], 'r+ and r- both trigger save(true) -> onLocalStateSaved(true)');
});

console.log(`\nAll reps-stepper Node checks passed (${passed}/${passed}).`);

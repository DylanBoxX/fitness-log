import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const htmlPath = path.join(repoRoot, 'preview', 'index.html');
const swPath = path.join(repoRoot, 'preview', 'sw.js');
const serverPath = path.join(repoRoot, 'server', 'server.mjs');

let passed = 0;
function pass(label) {
  passed += 1;
  console.log(`PASS ${label}`);
}

function createHarness(opts = {}) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'preview/index.html main script found');

  const storage = new Map();
  const winListeners = new Map();
  const xhrInstances = [];
  const fetchCalls = [];
  const toasts = [];

  const makeEl = (id = '') => {
    const classes = new Set();
    const attrs = new Map();
    const children = [];
    return {
      id,
      innerHTML: '',
      textContent: '',
      value: '',
      hidden: id === 'bgMediaUploadBar',
      open: false,
      dataset: {},
      style: { setProperty() {}, removeProperty() {}, width: '' },
      classList: {
        toggle(c, force) {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (force) classes.add(c);
          else classes.delete(c);
        },
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
      getAttribute(k) { return attrs.get(k) || ''; },
      contains() { return false; },
      closest() { return null; },
      addEventListener() {},
      removeEventListener() {},
      querySelector(sel) {
        if (sel === '.mediaCountBadge') return children.find((c) => c.className?.includes('mediaCountBadge')) || null;
        return null;
      },
      querySelectorAll() { return []; },
      append(...nodes) { children.push(...nodes); },
      appendChild(node) { children.push(node); return node; },
      remove() {},
      focus() {},
      click() {},
      close() {
        this.open = false;
        if (this._onClose) this._onClose();
      },
      showModal() { this.open = true; },
      scrollIntoView() {},
      getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    };
  };

  const elementsById = new Map();
  const getOrCreateEl = (id) => {
    if (!elementsById.has(id)) elementsById.set(id, makeEl(id));
    return elementsById.get(id);
  };
  const dlgEl = getOrCreateEl('dlg');
  const bgBarEl = getOrCreateEl('bgMediaUploadBar');
  const liveEl = getOrCreateEl('live');
  const trainMediaBtnEl = getOrCreateEl('trainMediaBtn');
  const restMediaBtnEl = getOrCreateEl('restMediaBtn');
  const movementSheetEl = getOrCreateEl('movementMediaSheet');

  const doc = {
    body: makeEl('body'),
    documentElement: makeEl('html'),
    hidden: false,
    visibilityState: 'visible',
    querySelector(sel) {
      if (sel === '#dlg') return dlgEl;
      if (sel === '#bgMediaUploadBar') return bgBarEl;
      if (sel === '#live') return liveEl;
      if (sel === '#trainMediaBtn') return trainMediaBtnEl;
      if (sel === '#restMediaBtn') return restMediaBtnEl;
      if (sel === '#movementMediaSheet') return dlgEl.open ? movementSheetEl : null;
      if (sel.startsWith('#')) return getOrCreateEl(sel.slice(1));
      return makeEl();
    },
    querySelectorAll() { return []; },
    getElementById(id) { return getOrCreateEl(id); },
    createElement(tag) { return makeEl(tag); },
    addEventListener() {},
    removeEventListener() {},
  };

  class MockXHR {
    constructor() {
      this.method = '';
      this.url = '';
      this.headers = {};
      this.body = null;
      this.status = 0;
      this.responseText = '';
      this.timeout = 0;
      this.aborted = false;
      this.sent = false;
      this.upload = { onprogress: null };
      this.onload = null;
      this.onerror = null;
      this.ontimeout = null;
      this.onabort = null;
      xhrInstances.push(this);
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(k, v) {
      this.headers[k] = v;
    }
    send(body) {
      this.sent = true;
      this.body = body;
    }
    abort() {
      this.aborted = true;
      if (typeof this.onabort === 'function') this.onabort();
    }
    emitProgress(loaded, total) {
      if (typeof this.upload.onprogress === 'function') {
        this.upload.onprogress({ lengthComputable: true, loaded, total });
      }
    }
    succeed(mediaOverrides = {}) {
      this.status = 201;
      const mime = this.headers['Content-Type'] || 'video/mp4';
      const isVid = mime.startsWith('video/');
      const ext = isVid ? '.mp4' : '.png';
      const dayKey = this.headers['X-Media-Day-Key'] || '2027-01-02';
      const id = mediaOverrides.id || `med_${Date.now()}_${xhrInstances.indexOf(this) + 1}`;
      const media = {
        id,
        kind: isVid ? 'video' : 'image',
        mime,
        ext,
        size: this.body?.size || 1024,
        dayKey,
        sessionId: this.headers['X-Media-Session-Id'] || null,
        exerciseId: this.headers['X-Media-Exercise-Id'] || '',
        exerciseName: this.headers['X-Media-Exercise-Name'] ? decodeURIComponent(this.headers['X-Media-Exercise-Name']) : '',
        setIndex: this.headers['X-Media-Set-Index'] ? Number(this.headers['X-Media-Set-Index']) : null,
        note: this.headers['X-Media-Note'] ? decodeURIComponent(this.headers['X-Media-Note']) : '',
        relativePath: `${dayKey}/${id}${ext}`,
        createdAt: new Date().toISOString(),
        ...mediaOverrides,
      };
      this.responseText = JSON.stringify({ ok: true, media });
      if (typeof this.onload === 'function') this.onload();
      return media;
    }
    failHttp(status, error = `HTTP ${status}`) {
      this.status = status;
      this.responseText = JSON.stringify({ ok: false, error });
      if (typeof this.onload === 'function') this.onload();
    }
    failNetwork() {
      this.status = 0;
      if (typeof this.onerror === 'function') this.onerror();
    }
    failTimeout() {
      this.status = 0;
      if (typeof this.ontimeout === 'function') this.ontimeout();
    }
  }

  const win = {
    document: doc,
    location: {
      href: `http://127.0.0.1:8787/preview/index.html${opts.search || ''}`,
      origin: 'http://127.0.0.1:8787',
      pathname: '/preview/index.html',
      protocol: 'http:',
      hostname: '127.0.0.1',
      search: opts.search || '',
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
      clear: () => storage.clear(),
    },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { userAgent: 'node-vm', onLine: true, locks: null },
    XMLHttpRequest: MockXHR,
    URL,
    URLSearchParams,
    Blob,
    Event: class {},
    CustomEvent: class {},
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    scrollTo() {},
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchWindowEvent(type, ev) {
      for (const fn of winListeners.get(type) || []) fn(ev);
    },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    fetch: async (url, opts = {}) => {
      fetchCalls.push({ url: String(url), method: opts.method || 'GET', body: opts.body || null });
      return { ok: true, status: 200, json: async () => ({ ok: true, revision: fetchCalls.length, updatedAt: new Date().toISOString() }) };
    },
    structuredClone,
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Promise,
    encodeURIComponent,
    decodeURIComponent,
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;

  const ctx = vm.createContext(win);
  vm.runInContext(scriptMatch[1], ctx);

  // Hook mediaToast capture while keeping real toast execution
  vm.runInContext(`
    const __origToast = toast;
    window.__capturedToasts = [];
    toast = function(s){ window.__capturedToasts.push(String(s)); return __origToast(s); };
    localStorage.setItem('training.selfhost.key.v1', 'qa-bg-media-upload-secret-key-0123456789');
    db.mode = 'blank'; db.guided = true; db.realStarted = true;
    db.blank = normalizeSpace(null, false);
    db.blank.plans[0] = [
      ['杠铃卧推', '胸', 3, 8, 'barbell_bench_press', 'slot-bench'],
      ['上斜哑铃卧推', '胸', 3, 10, 'incline_dumbbell_press', 'slot-incline']
    ];
    syncInitialized = true;
    syncInitialPullDone = true;
  `, ctx);

  dlgEl._onClose = () => vm.runInContext(`mediaSheetState = null;`, ctx);

  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };

  return {
    ctx,
    win,
    storage,
    dlgEl,
    bgBarEl,
    xhrInstances,
    fetchCalls,
    winListeners,
    flushMicrotasks,
    getToasts: () => vm.runInContext(`window.__capturedToasts.slice()`, ctx),
    clearToasts: () => vm.runInContext(`window.__capturedToasts.length = 0;`, ctx),
  };
}

// 1. Static parity + SW v29 + CSS guardrails check
{
  const html = fs.readFileSync(htmlPath, 'utf8');
  const swSrc = fs.readFileSync(swPath, 'utf8');
  const serverSrc = fs.readFileSync(serverPath, 'utf8');

  assert.match(swSrc, /const CACHE_NAME = 'fitness-log-v30';/, 'SW cache bumped to fitness-log-v30');
  const feiAssets = swSrc.match(/\.\/assets\/fei\/[^'"]+\.(?:webp|gif)/g) || [];
  assert.equal(feiAssets.length, 22, 'SW precaches all 22 Fei assets');
  const installBlock = swSrc.match(/addEventListener\('install'[\s\S]*?\}\);/)?.[0] || '';
  assert.ok(!/skipWaiting\s*\(/.test(installBlock), 'SW install never skipWaiting');
  assert.ok(swSrc.includes('/api/media') && swSrc.includes('/\\/api(?:\\/|$)/'), 'SW bypasses /api and /api/media/*');

  const vjHtml = html.match(/function validJournal\(state\)\{[\s\S]*?\n\}/)?.[0];
  const vjServer = serverSrc.match(/function validJournal\(state\)\{[\s\S]*?\n\}/)?.[0];
  assert.ok(vjHtml && vjServer && vjHtml === vjServer, 'validJournal identical in preview and server');

  const scriptText = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] || '';
  const toastCalls = [...scriptText.matchAll(/(?<!function\s)\btoast\s*\(/g)].length;
  assert.ok(toastCalls <= 79, `toast( call count <= 79 (got ${toastCalls})`);
  pass('1. static parity: SW fitness-log-v30, validJournal identical, toast budget intact');
}

// 2. Serial queue (concurrency = 1), auto-close drawer, live progress, beforeunload lifecycle
{
  const h = createHarness();
  vm.runInContext(`
    newDraft(0, '2027-01-02', false);
    page = 'train';
    openMovementMediaSheet('draft');
    mediaSheetState.setIndex = 2;
    mediaSheetState.note = '底部稳住';
  `, h.ctx);
  assert.equal(h.dlgEl.open, true, 'sheet open before file pick');

  const f1 = { name: 'bench_set2.mp4', type: 'video/mp4', size: 4096 };
  const f2 = { name: 'bench_form.png', type: 'image/png', size: 2048 };
  h.ctx.__files = [f1, f2];
  vm.runInContext(`handleMovementMediaFiles(__files);`, h.ctx);
  await h.flushMicrotasks();

  assert.equal(h.dlgEl.open, false, 'drawer auto-closed immediately on enqueue');
  assert.equal(h.xhrInstances.length, 1, 'strict concurrency = 1: only first XHR opened');
  assert.equal(h.xhrInstances[0].headers['X-Media-Exercise-Id'], 'barbell_bench_press');
  assert.equal(h.xhrInstances[0].headers['X-Media-Set-Index'], '2');

  const q1 = vm.runInContext(`window.__fitnessMediaUploadQueue()`, h.ctx);
  assert.equal(q1.hasActive, true);
  assert.equal(q1.beforeUnloadBound, true, 'beforeunload bound while uploading');
  assert.equal(q1.tasks.length, 2);
  assert.equal(q1.tasks[0].status, 'uploading');
  assert.equal(q1.tasks[1].status, 'queued');
  assert.equal(h.bgBarEl.hidden, false, 'background upload bar visible');
  assert.ok(h.getToasts().some((t) => t.includes('已转入后台上传')));

  // Verify beforeunload event triggers preventDefault while active
  let prevented = false;
  const ev = { preventDefault() { prevented = true; }, returnValue: '' };
  h.win.dispatchWindowEvent('beforeunload', ev);
  assert.equal(prevented, true, 'beforeunload prevents accidental close during active upload');
  assert.ok(ev.returnValue.length > 0);

  // Progress event updates percentage
  h.xhrInstances[0].emitProgress(2048, 4096);
  const qMid = vm.runInContext(`window.__fitnessMediaUploadQueue()`, h.ctx);
  assert.equal(qMid.tasks[0].progressPct, 50);

  // Complete task 1 -> task 2 starts serially
  h.xhrInstances[0].succeed();
  await h.flushMicrotasks();
  assert.equal(h.xhrInstances.length, 2, 'second XHR starts only after first finishes');
  assert.equal(vm.runInContext(`(S().draft?.media||[]).length`, h.ctx), 1);

  // Complete task 2 -> queue idle, beforeunload unbound, completion toast shown
  h.clearToasts();
  h.xhrInstances[1].succeed();
  await h.flushMicrotasks();

  const qEnd = vm.runInContext(`window.__fitnessMediaUploadQueue()`, h.ctx);
  assert.equal(qEnd.hasActive, false);
  assert.equal(qEnd.beforeUnloadBound, false, 'beforeunload unbound when queue idle');
  assert.equal(qEnd.tasks.length, 0);
  assert.equal(h.bgBarEl.hidden, true, 'background upload bar auto-hidden when idle');
  assert.equal(vm.runInContext(`(S().draft?.media||[]).length`, h.ctx), 2);
  assert.ok(h.getToasts().some((t) => t.includes('2 项动作影像已上传')));
  pass('2. serial queue (concurrency=1), immediate drawer close, progress, beforeunload lifecycle');
}

// 3. Cancel active upload (xhr.abort()) and queued upload
{
  const h = createHarness();
  vm.runInContext(`newDraft(0, '2027-01-02', false); page = 'train'; openMovementMediaSheet('draft');`, h.ctx);
  h.ctx.__files = [
    { name: 'c1.mp4', type: 'video/mp4', size: 1000 },
    { name: 'c2.mp4', type: 'video/mp4', size: 2000 },
  ];
  vm.runInContext(`handleMovementMediaFiles(__files);`, h.ctx);
  await h.flushMicrotasks();

  const tasksBefore = vm.runInContext(`window.__fitnessMediaUploadQueue().tasks`, h.ctx);
  assert.equal(tasksBefore.length, 2);

  // Cancel active task 1 -> XHR 1 aborted, task 2 starts
  vm.runInContext(`cancelMediaUploadTask(${JSON.stringify(tasksBefore[0].id)});`, h.ctx);
  await h.flushMicrotasks();
  assert.equal(h.xhrInstances[0].aborted, true, 'cancelling active task aborts XHR');
  assert.equal(h.xhrInstances.length, 2, 'next queued task starts after cancelling first');

  // Cancel task 2 -> queue empty, beforeunload unbound
  vm.runInContext(`cancelMediaUploadTask(${JSON.stringify(tasksBefore[1].id)});`, h.ctx);
  await h.flushMicrotasks();
  assert.equal(h.xhrInstances[1].aborted, true);
  const qAfter = vm.runInContext(`window.__fitnessMediaUploadQueue()`, h.ctx);
  assert.equal(qAfter.tasks.length, 0);
  assert.equal(qAfter.beforeUnloadBound, false);
  assert.equal(vm.runInContext(`(S().draft?.media||[]).length`, h.ctx), 0);
  pass('3. cancelling uploading & queued tasks aborts XHR and cleanly clears queue');
}

// 4. Failure retention (500 / timeout / network) & one-tap retry preserving original File reference
{
  const h = createHarness();
  vm.runInContext(`
    newDraft(0, '2027-01-02', false); page = 'train'; openMovementMediaSheet('draft');
    mediaSheetState.setIndex = 3; mediaSheetState.note = '第3组失败重试';
  `, h.ctx);
  const origFile = { name: 'retry_clip.mp4', type: 'video/mp4', size: 8192 };
  h.ctx.__files = [origFile];
  vm.runInContext(`handleMovementMediaFiles(__files);`, h.ctx);
  await h.flushMicrotasks();

  // Fail with HTTP 500
  h.xhrInstances[0].failHttp(500, 'Internal Server Error');
  await h.flushMicrotasks();

  const qFailed = vm.runInContext(`window.__fitnessMediaUploadQueue()`, h.ctx);
  assert.equal(qFailed.tasks.length, 1, 'failed task retained in queue');
  assert.equal(qFailed.tasks[0].status, 'failed');
  assert.equal(qFailed.tasks[0].errorStatus, 500);
  assert.equal(qFailed.tasks[0].hasFile, true, 'original File/Blob reference preserved');
  assert.equal(qFailed.beforeUnloadBound, false, 'beforeunload unbound when no active upload');
  assert.equal(h.bgBarEl.hidden, false, 'upload bar remains visible for failed task');
  assert.ok(h.bgBarEl.innerHTML.includes('1 项上传失败'));

  // Retry once -> uses exact same File reference -> succeeds!
  vm.runInContext(`retryMediaUploadTask(${JSON.stringify(qFailed.tasks[0].id)});`, h.ctx);
  await h.flushMicrotasks();
  assert.equal(h.xhrInstances.length, 2, 'retry opens a fresh XHR');
  assert.equal(h.xhrInstances[1].body, origFile, 'retry reuses original in-memory File object');
  assert.equal(h.xhrInstances[1].headers['X-Media-Set-Index'], '3');
  h.xhrInstances[1].succeed();
  await h.flushMicrotasks();

  assert.equal(vm.runInContext(`window.__fitnessMediaUploadQueue().tasks.length`, h.ctx), 0);
  assert.equal(h.bgBarEl.hidden, true);
  assert.equal(vm.runInContext(`(S().draft?.media||[]).length`, h.ctx), 1);
  assert.equal(vm.runInContext(`S().draft.media[0].note`, h.ctx), '第3组失败重试');
  pass('4. failure retains original File in queue and one-tap retry succeeds');
}

// 5. Boundary A: Switching exercises mid-upload preserves locked exercise & set attribution
{
  const h = createHarness();
  vm.runInContext(`
    newDraft(0, '2027-01-02', false); page = 'train';
    openMovementMediaSheet('draft');
    mediaSheetState.setIndex = 2;
    mediaSheetState.note = '卧推锁定归属';
  `, h.ctx);
  h.ctx.__files = [{ name: 'bench_locked.mp4', type: 'video/mp4', size: 3000 }];
  vm.runInContext(`handleMovementMediaFiles(__files);`, h.ctx);
  await h.flushMicrotasks();

  // Switch active exercise on screen to Exercise 2 (incline_dumbbell_press) mid-upload!
  vm.runInContext(`handle('next');`, h.ctx);
  assert.equal(vm.runInContext(`S().draft.currentSlot`, h.ctx), 'slot-incline', 'screen switched to second exercise');

  // Complete upload now -> must still bind to barbell_bench_press set 2!
  h.xhrInstances[0].succeed();
  await h.flushMicrotasks();

  const savedItem = vm.runInContext(`S().draft.media[0]`, h.ctx);
  assert.equal(savedItem.exerciseId, 'barbell_bench_press', 'exerciseId locked to enqueue-time exercise');
  assert.equal(savedItem.exerciseName, '卧推 · 杠铃', 'exerciseName locked to enqueue-time exercise');
  assert.equal(savedItem.setIndex, 2, 'setIndex locked to enqueue-time set');
  assert.equal(savedItem.note, '卧推锁定归属');
  pass('5. Boundary A: switching exercises mid-upload locks attribution to original exercise & set');
}

// 6. Boundary B: Finishing workout mid-upload re-binds delayed completion to finalized session + persists + triggers sync
{
  const h = createHarness();
  vm.runInContext(`
    newDraft(0, '2027-01-02', false); page = 'train';
    const d = S().draft;
    const row = d.ex[0];
    d.entries[row[5]] = [{ id: 's-b1', exerciseId: row[4], name: row[0], muscle: row[1], mode: 'raw', w: 70, r: 8, feel: 'just', warmup: false, loggedAt: Date.now() }];
    openMovementMediaSheet('draft');
    mediaSheetState.setIndex = 2;
    mediaSheetState.note = '结束训练后回绑测试';
  `, h.ctx);
  h.ctx.__files = [{ name: 'finish_race.mp4', type: 'video/mp4', size: 5000 }];
  vm.runInContext(`handleMovementMediaFiles(__files);`, h.ctx);
  await h.flushMicrotasks();

  // Finish workout IMMEDIATELY while upload is still in-flight!
  h.fetchCalls.length = 0;
  vm.runInContext(`handle('done');`, h.ctx);
  await h.flushMicrotasks();

  assert.equal(vm.runInContext(`S().draft`, h.ctx), null, 'finish workout not blocked and cleared draft immediately');
  assert.equal(vm.runInContext(`page`, h.ctx), 'summary', 'navigated immediately to summary');
  const sid = vm.runInContext(`S().days['2027-01-02'].sessions[0].id`, h.ctx);
  assert.ok(sid, 'finalized session exists');
  assert.equal(vm.runInContext(`(S().days['2027-01-02'].sessions[0].media||[]).length`, h.ctx), 0, 'media not attached yet before XHR finishes');

  // Now delayed XHR finishes AFTER workout already finalized!
  h.fetchCalls.length = 0;
  h.xhrInstances[0].succeed();
  await h.flushMicrotasks();

  assert.equal(vm.runInContext(`S().draft`, h.ctx), null, 'draft was NOT resurrected');
  const sessMedia = vm.runInContext(`S().days['2027-01-02'].sessions[0].media`, h.ctx);
  assert.equal(sessMedia.length, 1, 'delayed media bound directly to finalized session');
  assert.equal(sessMedia[0].exerciseId, 'barbell_bench_press');
  assert.equal(sessMedia[0].setIndex, 2);
  assert.equal(sessMedia[0].note, '结束训练后回绑测试');

  // Persisted to localStorage
  const storedRaw = h.storage.get('training.journal.v1') || '';
  assert.ok(storedRaw.includes(sessMedia[0].id), 'finalized session media persisted to localStorage');

  // Immediate /api/state sync triggered
  assert.ok(h.fetchCalls.some((c) => c.url.includes('/api/state')), 'delayed finalized session attachment triggered /api/state sync');
  pass('6. Boundary B: finish workout mid-upload re-binds delayed completion to finalized session & syncs');
}

// 7. Boundary C: Discarding draft mid-upload cancels queue & refuses orphan/resurrected draft writeback
{
  const h = createHarness();
  vm.runInContext(`
    newDraft(0, '2027-01-02', false); page = 'train';
    openMovementMediaSheet('draft');
  `, h.ctx);
  const draftId = vm.runInContext(`String(S().draft.startedAt)`, h.ctx);
  h.ctx.__files = [
    { name: 'disc1.mp4', type: 'video/mp4', size: 1200 },
    { name: 'disc2.mp4', type: 'video/mp4', size: 1300 },
  ];
  vm.runInContext(`handleMovementMediaFiles(__files);`, h.ctx);
  await h.flushMicrotasks();

  // Discard empty draft while upload 1 is active and upload 2 is queued
  vm.runInContext(`handle('discard');`, h.ctx);
  await h.flushMicrotasks();

  assert.equal(h.xhrInstances[0].aborted, true, 'active XHR aborted on draft discard');
  assert.equal(vm.runInContext(`window.__fitnessMediaUploadQueue().tasks.length`, h.ctx), 0, 'all tasks for discarded draft removed');
  assert.equal(vm.runInContext(`window.__fitnessMediaUploadQueue().beforeUnloadBound`, h.ctx), false);
  assert.equal(vm.runInContext(`S().draft`, h.ctx), null);

  // Race guard: direct writeback attempt for discarded draft must be ignored without creating/resurrecting draft
  const raceRes = vm.runInContext(`attachUploadedMediaToDestination({
    targetType: 'draft', draftId: ${JSON.stringify(draftId)}, dayKey: '2027-01-02',
    exerciseId: 'barbell_bench_press', exerciseName: '杠铃卧推', setIndex: 1, note: ''
  }, {
    id: 'med_race_discard', kind: 'video', mime: 'video/mp4', size: 999,
    dayKey: '2027-01-02', relativePath: '2027-01-02/med_race_discard.mp4', createdAt: new Date().toISOString()
  })`, h.ctx);
  assert.equal(raceRes.attached, false);
  assert.equal(raceRes.reason, 'discarded');
  assert.equal(vm.runInContext(`S().draft`, h.ctx), null, 'discarded draft never resurrected');
  pass('7. Boundary C: discarding draft cancels in-flight/queued uploads & blocks orphan writeback');
}

// 8. Boundary E: Desktop sandbox & static mode isolation
{
  const h = createHarness({ search: '?desktop=1' });
  vm.runInContext(`
    newDraft(0, '2027-01-02', false); page = 'train';
    openMovementMediaSheet('draft');
  `, h.ctx);
  assert.equal(vm.runInContext(`isDesktopSandbox()`, h.ctx), true, 'desktop=1 activates desktop sandbox');
  h.ctx.__files = [{ name: 'blocked.mp4', type: 'video/mp4', size: 1000 }];
  const res = vm.runInContext(`enqueueMovementMediaFiles(__files)`, h.ctx);
  assert.equal(res.enqueued.length, 0, 'desktop sandbox blocks queueing');
  assert.equal(h.xhrInstances.length, 0, 'desktop sandbox never hits /api/media');
  pass('8. Boundary E: desktop sandbox strictly isolated from /api/media');
}

console.log(`ALL PASS (${passed} bg-media-upload node unit suites)`);

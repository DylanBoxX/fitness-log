import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const htmlPath = path.join(repoRoot, 'preview', 'index.html');
const swPath = path.join(repoRoot, 'preview', 'sw.js');
const evidenceDir = path.join(repoRoot, 'qa', 'phase3', 'evidence');
const isBaseline = process.argv.includes('--baseline');

const html = fs.readFileSync(htmlPath, 'utf8');
const swCode = fs.readFileSync(swPath, 'utf8');
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
assert.ok(scriptMatch, 'preview/index.html inline script not found');
const appScript = scriptMatch[1];

function createEl(id = '', tag = 'div') {
  const classes = new Set();
  const el = {
    id, tagName: tag.toUpperCase(),
    innerHTML: '', textContent: '', value: '', open: false, hidden: false,
    dataset: {}, style: { setProperty() {}, removeProperty() {} },
    classList: {
      add: (...cs) => cs.forEach(c => classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      toggle: (c, f) => { const on = f == null ? !classes.has(c) : !!f; on ? classes.add(c) : classes.delete(c); return on; },
      contains: c => classes.has(c)
    },
    attributes: {},
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    removeAttribute(k) { delete this.attributes[k]; },
    addEventListener() {}, removeEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; }, focus() {}, blur() {}, scrollIntoView() {},
    showModal() { this.open = true; }, close() { this.open = false; },
    appendChild(c) { return c; }, remove() {},
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  };
  return el;
}

function makeFakeCanvas(capturedTexts) {
  const ctx = {
    save() {}, restore() {}, translate() {}, scale() {}, rotate() {},
    beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {}, arcTo() {},
    fill() {}, stroke() {}, clip() {}, fillRect() {}, strokeRect() {}, clearRect() {},
    drawImage() {},
    createLinearGradient() { return { addColorStop() {} }; },
    createRadialGradient() { return { addColorStop() {} }; },
    measureText(s) { return { width: String(s || '').length * 12 }; },
    fillText(text) { capturedTexts.push(String(text || '')); },
    strokeText(text) { capturedTexts.push(String(text || '')); }
  };
  return {
    width: 900, height: 1406,
    getContext() { return ctx; },
    toDataURL() { return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='; }
  };
}

function createHarness() {
  const storage = new Map();
  const elements = new Map();
  const capturedTexts = [];
  const getEl = id => {
    if (!elements.has(id)) elements.set(id, createEl(id));
    return elements.get(id);
  };
  ['app', 'brand', 'mobileBrand', 'space', 'notice', 'context', 'pageHeadAction',
    'dlg', 'feedbackFab', 'feedbackFabBadge', 'feedbackDlg', 'live', 'desktopTestBar', 'pwaUpdateBar'
  ].forEach(id => getEl(id));
  const navEl = createEl('', 'nav');
  const titleEl = createEl('', 'h1');
  const bodyEl = createEl('', 'body');
  const headEl = createEl('', 'head');
  const docEl = createEl('', 'html');

  const doc = {
    body: bodyEl, head: headEl, documentElement: docEl,
    visibilityState: 'visible', hidden: false,
    getElementById: id => getEl(id),
    querySelector: sel => {
      if (sel === 'nav') return navEl;
      if (sel === '.title') return titleEl;
      if (sel === 'meta[name="theme-color"]') return getEl('__themeColor');
      if (sel.startsWith('#')) return getEl(sel.slice(1));
      return null;
    },
    querySelectorAll: () => [],
    createElement: tag => tag === 'canvas' ? makeFakeCanvas(capturedTexts) : createEl('', tag),
    addEventListener() {}, removeEventListener() {}
  };
  const win = {
    document: doc,
    location: { protocol: 'http:', hostname: '127.0.0.1', pathname: '/preview/index.html', search: '?preview=private&mobile=1', hash: '', href: 'http://127.0.0.1/preview/index.html?preview=private&mobile=1' },
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)', maxTouchPoints: 5, clipboard: { writeText: async () => {} } },
    localStorage: {
      getItem: k => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
      clear: () => storage.clear()
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    innerWidth: 360, innerHeight: 475,
    scrollTo() {}, addEventListener() {}, removeEventListener() {},
    requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: id => clearTimeout(id),
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', paddingTop: '0px', paddingBottom: '0px' }),
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    crypto: { randomUUID: () => 'uuid-' + Math.random().toString(36).slice(2, 10) },
    URL, URLSearchParams, console, structuredClone, atob, btoa, TextEncoder, TextDecoder, Intl,
    Blob, Image: class MockImage { set src(v) { this._src = v; } get src() { return this._src; } },
    confirm: () => true, alert() {},
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) })
  };
  win.window = win;
  win.self = win;
  win.top = win;
  win.globalThis = win;
  const ctx = vm.createContext(win);
  vm.runInContext(appScript, ctx, { filename: 'preview/index.html' });
  return { ctx, win, doc, getEl, capturedTexts };
}

const results = {};
const failures = [];
function record(name, pass, detail) {
  results[name] = { ...detail, pass };
  if (pass) console.log(`PASS [${name}]`, JSON.stringify(detail));
  else {
    console.log(`${isBaseline ? 'BASELINE-FAIL' : 'FAIL'} [${name}]`, JSON.stringify(detail));
    failures.push(`${name}: ${JSON.stringify(detail)}`);
  }
}

// 1. AC3.3: Greeting Copy Engine (6 situations x >=3 variants + same-day determinism)
{
  const h = createHarness();
  const hasEngine = vm.runInContext(`typeof getFeiHomeGreeting === 'function'`, h.ctx);
  if (!hasEngine) {
    record('ac3_3_greeting', false, { hasEngine: false, reason: 'getFeiHomeGreeting not implemented' });
  } else {
    const check = vm.runInContext(`(() => {
      const situations = [
        { key: 'pending', ctx: { splitKind: 0, splitName: '推日', streakDays: 1, daysSinceLast: 1, hasDraft: false, moveCount: 4, totalSets: 14, lastSessionSets: 12, lastSessionVol: 4800 } },
        { key: 'streak', ctx: { splitKind: 1, splitName: '拉日', streakDays: 4, daysSinceLast: 1, hasDraft: false, moveCount: 4, totalSets: 14 } },
        { key: 'restDay', ctx: { splitKind: 3, splitName: '休息日', streakDays: 3, daysSinceLast: 1, hasDraft: false, moveCount: 0, totalSets: 0 } },
        { key: 'unfinishedDraft', ctx: { splitKind: 0, splitName: '推日', streakDays: 2, daysSinceLast: 0, hasDraft: true, draftDoneSets: 5, draftTotalSets: 14, moveCount: 4, totalSets: 14 } },
        { key: 'longAbsence', ctx: { splitKind: 2, splitName: '腿日', streakDays: 0, daysSinceLast: 6, hasDraft: false, moveCount: 4, totalSets: 12 } },
        { key: 'recentPr', ctx: { splitKind: 0, splitName: '推日', streakDays: 2, daysSinceLast: 1, hasDraft: false, recentPrName: '杠铃卧推', recentPrWeight: '65 kg', recentPrDaysAgo: 1, moveCount: 4, totalSets: 14 } }
      ];
      const dates = Array.from({ length: 24 }, (_, i) => '2026-12-' + String(i + 1).padStart(2, '0'));
      const summary = {};
      let allPass = true;
      for (const s of situations) {
        const seen = new Set();
        let sameDayStable = true;
        let sitMatch = true;
        for (const d of dates) {
          const r1 = getFeiHomeGreeting({ ...s.ctx, date: d });
          const r2 = getFeiHomeGreeting({ ...s.ctx, date: d });
          if (!r1 || !r2 || r1.text !== r2.text || r1.situation !== r2.situation) sameDayStable = false;
          if (r1.situation !== s.key) sitMatch = false;
          if (r1 && r1.text) seen.add(r1.text);
        }
        const ok = sitMatch && sameDayStable && seen.size >= 3;
        if (!ok) allPass = false;
        summary[s.key] = { variants: seen.size, sameDayStable, sitMatch, sample: [...seen].slice(0, 3) };
      }
      return { allPass, summary };
    })()`, h.ctx);
    record('ac3_3_greeting', check.allPass, check);
  }
}

// 2. AC3.4: Volume-drop protection in Summary default view & Share Card (V2 + Legacy)
{
  const h = createHarness();
  const check = vm.runInContext(`(() => {
    db.mode = 'blank'; db.guided = true; db.realStarted = true;
    db.blank = normalizeSpace(null, false);
    const sp = S();
    const dPrev = day(-3), dCur = today();
    sp.days[dPrev] = {
      photos: [],
      sessions: [{
        id: 'sess-prev', kind: 0, startedAt: Date.now() - 3 * 86400000, completedAt: Date.now() - 3 * 86400000 + 2400000, durationSeconds: 2400,
        sets: [
          { id: 'p1', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 100, r: 10, feel: 'just', loggedAt: Date.now() - 3 * 86400000 + 600000 },
          { id: 'p2', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 100, r: 10, feel: 'just', loggedAt: Date.now() - 3 * 86400000 + 900000 },
          { id: 'p3', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 100, r: 10, feel: 'just', loggedAt: Date.now() - 3 * 86400000 + 1200000 },
          { id: 'p4', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 100, r: 10, feel: 'just', loggedAt: Date.now() - 3 * 86400000 + 1500000 }
        ]
      }]
    };
    const curSess = {
      id: 'sess-cur', kind: 0, startedAt: Date.now() - 1800000, completedAt: Date.now(), durationSeconds: 1800,
      sets: [
        { id: 'c1', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 80, r: 8, feel: 'just', loggedAt: Date.now() - 1200000 },
        { id: 'c2', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 80, r: 8, feel: 'just', loggedAt: Date.now() - 900000 },
        { id: 'c3', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 80, r: 8, feel: 'just', loggedAt: Date.now() - 600000 }
      ]
    };
    sp.days[dCur] = { photos: [], sessions: [curSess] };
    summaryInfo = { date: dCur, sessionId: 'sess-cur', k: 0, prevDate: dPrev, prevSessionId: 'sess-prev' };
    const sumHtml = summaryView();
    const withoutDetails = sumHtml.replace(/<details[\\s\\S]*?<\\/details>/gi, '');
    const defaultText = withoutDetails.replace(/<[^>]+>/g, ' ').replace(/\\s+/g, ' ').trim();
    const negRe = /([-−]\\s*\\d+\\s*(kg|%|组|分钟|秒)|↓|比上次少|下降)/i;
    const summaryDefaultHasNeg = negRe.test(defaultText);
    const hasDetailCompare = /<details[^>]*id="summaryDetailCompare"/i.test(sumHtml);

    const v2Data = buildShareCardV2Data(curSess, dCur, '');
    const v2DeltaHasNeg = negRe.test(String(v2Data.deltaText || ''));

    // Also test legacy canvas text
    const beforeLen = 0;
    buildLegacyShareCardDataUrl(curSess, dCur, '');

    // Positive session still shows positive delta
    const gainSess = {
      id: 'sess-gain', kind: 0, startedAt: Date.now() - 1200000, completedAt: Date.now(), durationSeconds: 1200,
      sets: [
        { id: 'g1', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 120, r: 10, feel: 'just', loggedAt: Date.now() - 600000 },
        { id: 'g2', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 120, r: 10, feel: 'just', loggedAt: Date.now() - 500000 },
        { id: 'g3', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 120, r: 10, feel: 'just', loggedAt: Date.now() - 400000 },
        { id: 'g4', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 120, r: 10, feel: 'just', loggedAt: Date.now() - 300000 }
      ]
    };
    const v2Gain = buildShareCardV2Data(gainSess, dCur, '');
    const gainShowsPlus = /\\+/.test(String(v2Gain.deltaText || ''));

    return {
      summaryDefaultHasNeg,
      hasDetailCompare,
      v2DeltaText: v2Data.deltaText,
      v2DeltaHasNeg,
      v2GainDeltaText: v2Gain.deltaText,
      gainShowsPlus,
      defaultSample: defaultText.slice(0, 260)
    };
  })()`, h.ctx);
  const legacyJoined = h.capturedTexts.join(' | ');
  const legacyHasNeg = /([-−]\s*\d+\s*(kg|%|组|分钟|秒)|↓|比上次少|下降)/i.test(legacyJoined);
  const pass = !check.summaryDefaultHasNeg && check.hasDetailCompare && !check.v2DeltaHasNeg && !legacyHasNeg && check.gainShowsPlus;
  record('ac3_4_drop_protection', pass, { ...check, legacyHasNeg });
}

// 3. AC3.5: Share page DOM contains zero developer copy
{
  const h = createHarness();
  const check = vm.runInContext(`(() => {
    db.mode = 'blank'; db.guided = true; db.realStarted = true;
    db.blank = normalizeSpace(null, false);
    const dCur = today();
    S().days[dCur] = { photos: [], sessions: [{ id: 's1', kind: 0, startedAt: Date.now() - 600000, completedAt: Date.now(), durationSeconds: 600, sets: [{ id: 'x1', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, loggedAt: Date.now() }] }] };
    shareState = { origin: 'summary', date: dCur, sessionId: 's1', dataUrl: '', statusNote: '' };
    const viewHtml = shareCardView();
    const viewText = viewHtml.replace(/<[^>]+>/g, ' ').replace(/\\s+/g, ' ').trim();
    const devRe = /(Canvas|900\\s*宽|900px|离屏|PNG\\s*引擎|toDataURL)/i;
    const match = viewText.match(devRe);
    return { hasDevCopy: !!match, matched: match ? match[0] : null, sample: viewText.slice(0, 200) };
  })()`, h.ctx);
  record('ac3_5_no_dev_copy', !check.hasDevCopy, check);
}

// 4. Train Fei data linkage (last formal set + consecutive >=2 fail sets fatigue bubble)
{
  const h = createHarness();
  const check = vm.runInContext(`(() => {
    db.mode = 'blank'; db.guided = true; db.realStarted = true;
    db.blank = normalizeSpace(null, false);
    S().plans[0] = [['卧推', '胸', 3, 8, 'barbell_bench_press', 'slot-b']];
    newDraft(0, today(), false);
    handle('skipWarmup');
    const d = S().draft, row = d.ex[0], rows = ensureSetRows(d, row);
    // Complete first 2 formal sets with 'just'
    const formal = rows.filter(x => !x.warmup);
    formal[0].done = true; formal[0].feel = 'just'; formal[0].loggedSetId = 'e1';
    formal[1].done = true; formal[1].feel = 'just'; formal[1].loggedSetId = 'e2';
    d.entries[row[5]] = [
      { id: 'e1', exerciseId: row[4], name: row[0], w: 60, r: 8, feel: 'just', warmup: false },
      { id: 'e2', exerciseId: row[4], name: row[0], w: 60, r: 8, feel: 'just', warmup: false }
    ];
    d.activeRowIdx[row[5]] = rows.indexOf(formal[2]);
    const lastSetHtml = feiPerchHTML(d, formal[2], row);
    const hasLastSetMode = /data-fei-perch="lastSet"/.test(lastSetHtml);

    // Mark both formal sets as 'fail' -> fatigue state
    formal[0].feel = 'fail'; formal[1].feel = 'fail';
    d.entries[row[5]][0].feel = 'fail'; d.entries[row[5]][1].feel = 'fail';
    const fatigueHtml = feiPerchHTML(d, formal[2], row);
    const hasFatigueMode = /data-fei-perch="fatigue"/.test(fatigueHtml);
    const hasDropHint = /(降|减|档|轻松|保护)/.test(fatigueHtml);
    const extraButtons = /<button\\b|data-a="/.test(fatigueHtml);

    return { hasLastSetMode, hasFatigueMode, hasDropHint, extraButtons };
  })()`, h.ctx);
  const pass = check.hasLastSetMode && check.hasFatigueMode && check.hasDropHint && !check.extraButtons;
  record('train_fei_linkage', pass, check);
}

// 5. R6: SW v28 with 13 Fei assets and no install skipWaiting
{
  const cacheMatch = swCode.match(/CACHE_NAME\s*=\s*['"]([^'"]+)['"]/);
  const cacheName = cacheMatch ? cacheMatch[1] : null;
  const feiAssets = (swCode.match(/\.\/assets\/fei\/[^'"]+\.(?:webp|gif)/g) || []).length;
  const installBlock = swCode.match(/addEventListener\('install'[\s\S]*?\}\);/)?.[0] || '';
  const hasInstallSkipWaiting = /skipWaiting\s*\(/.test(installBlock);
  const pass = cacheName === 'fitness-log-v28' && feiAssets === 13 && !hasInstallSkipWaiting;
  record('r6', pass, { cacheName, feiAssets, hasInstallSkipWaiting });
}

fs.mkdirSync(evidenceDir, { recursive: true });
const outFile = path.join(evidenceDir, isBaseline ? 'phase3-baseline-metrics.json' : 'phase3-final-metrics.json');
let existing = {};
try { existing = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch {}
existing.mode = isBaseline ? 'phase3-baseline' : 'phase3-final';
existing.recordedAt = new Date().toISOString();
existing.node = results;
fs.writeFileSync(outFile, JSON.stringify(existing, null, 2));

console.log(`\nPhase 3 Node checks (${isBaseline ? 'BASELINE' : 'FINAL'}): ${Object.values(results).filter(x => x.pass).length}/${Object.keys(results).length} passed.`);
if (!isBaseline && failures.length > 0) {
  console.error('FAILURES:\n' + failures.join('\n'));
  process.exit(1);
}

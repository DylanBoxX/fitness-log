import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const htmlPath = path.join(repoRoot, 'preview', 'index.html');
const swPath = path.join(repoRoot, 'preview', 'sw.js');
const evidenceDir = path.join(repoRoot, 'qa', 'phase4', 'evidence');
const isBaseline = process.argv.includes('--baseline');

const html = fs.readFileSync(htmlPath, 'utf8');
const swCode = fs.readFileSync(swPath, 'utf8');
const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
assert.ok(styleMatch && scriptMatch, 'preview/index.html style/script not found');
const cssText = styleMatch[1];
const appScript = scriptMatch[1];

function createEl(id = '', tag = 'div') {
  const classes = new Set();
  return {
    id, tagName: tag.toUpperCase(),
    innerHTML: '', textContent: '', value: '', content: '', open: false, hidden: false,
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
}

function createHarness() {
  const storage = new Map();
  const elements = new Map();
  const getEl = id => { if (!elements.has(id)) elements.set(id, createEl(id)); return elements.get(id); };
  ['app', 'brand', 'mobileBrand', 'space', 'notice', 'context', 'pageHeadAction',
    'dlg', 'feedbackFab', 'feedbackFabBadge', 'feedbackDlg', 'live', 'desktopTestBar', 'pwaUpdateBar',
    'homeTopMeta', 'homeTopMetaDot', 'homeTopMetaText'
  ].forEach(id => getEl(id));
  const navEl = createEl('', 'nav');
  const titleEl = createEl('', 'h1');
  const themeEl = getEl('__themeColor');
  themeEl.content = (html.match(/<meta\s+name="theme-color"\s+content="([^"]+)"/i)?.[1]) || '';

  const doc = {
    body: createEl('', 'body'), head: createEl('', 'head'), documentElement: createEl('', 'html'),
    visibilityState: 'visible', hidden: false,
    getElementById: id => getEl(id),
    querySelector: sel => {
      if (sel === 'nav') return navEl;
      if (sel === '.title') return titleEl;
      if (sel === 'meta[name="theme-color"]') return themeEl;
      if (sel.startsWith('#')) return getEl(sel.slice(1));
      return null;
    },
    querySelectorAll: () => [],
    createElement: tag => createEl('', tag),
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
  win.window = win; win.self = win; win.top = win; win.globalThis = win;
  const ctx = vm.createContext(win);
  vm.runInContext(appScript, ctx, { filename: 'preview/index.html' });
  return { ctx, win, doc, getEl, themeEl };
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

// 1. AC4.1: Quick Backfill bottom sheet (prefill 3x3 + one-click save + preserve flow entry)
{
  const h = createHarness();
  const hasFn = vm.runInContext(`typeof openQuickBackfillSheet === 'function' && typeof saveQuickBackfill === 'function'`, h.ctx);
  if (!hasFn) {
    record('ac4_1_quick_backfill', false, { hasFn: false });
  } else {
    const check = vm.runInContext(`(() => {
      db.mode = 'blank'; db.guided = true; db.realStarted = true;
      db.blank = normalizeSpace(null, false);
      const sp = S();
      sp.plans[0] = [
        ['卧推', '胸', 3, 8, 'barbell_bench_press', 's1'],
        ['夹胸', '胸', 3, 12, 'cable_chest_fly', 's2'],
        ['下压', '三头', 3, 12, 'cable_pushdown', 's3']
      ];
      const dHist = day(-6), dTarget = day(-3);
      sp.days[dHist] = { photos: [], sessions: [{
        id: 'hist-qb', kind: 0, startedAt: Date.now() - 6 * 86400000, completedAt: Date.now() - 6 * 86400000 + 1800000, durationSeconds: 1800,
        sets: [
          { id: 'q1', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 62.5, r: 8, loggedAt: Date.now() - 6 * 86400000 + 300000 },
          { id: 'q2', exerciseId: 'cable_chest_fly', name: '夹胸', muscle: '胸', mode: 'raw', w: 15, r: 12, loggedAt: Date.now() - 6 * 86400000 + 600000 },
          { id: 'q3', exerciseId: 'cable_pushdown', name: '下压', muscle: '三头', mode: 'raw', w: 25, r: 12, loggedAt: Date.now() - 6 * 86400000 + 900000 }
        ]
      }] };
      sp.pos = 1;
      openQuickBackfillSheet(dTarget, 0);
      const sheetHtml = $('#dlg').innerHTML;
      const hasFlowBtn = sheetHtml.includes('按训练流程补录') && sheetHtml.includes('data-a="qbStartFlow"');
      const hasSaveBtn = sheetHtml.includes('保存补录') && sheetHtml.includes('data-a="qbSave"');
      saveQuickBackfill();
      const saved = sessions(dTarget);
      const sess = saved[0] || null;
      const sets = sess ? sess.sets.filter(isFormalSet) : [];
      const benchSets = sets.filter(x => x.exerciseId === 'barbell_bench_press');
      return {
        hasFlowBtn, hasSaveBtn,
        sessionCount: saved.length,
        backfillFlag: !!sess?.backfill,
        totalSets: sets.length,
        benchFirstW: benchSets[0]?.w ?? null,
        benchFirstR: benchSets[0]?.r ?? null,
        posUnchanged: S().pos === 1,
        calState: calendarStatus(dTarget).state
      };
    })()`, h.ctx);
    const pass = check.hasFlowBtn && check.hasSaveBtn && check.sessionCount === 1 && check.backfillFlag && check.totalSets === 9 && check.benchFirstW === 62.5 && check.benchFirstR === 8 && check.posUnchanged && check.calState === 'done';
    record('ac4_1_quick_backfill', pass, check);
  }
}

// 2. AC4.2: History inline single-set edit (no modal dialog) + swipe delete undo
{
  const h = createHarness();
  const check = vm.runInContext(`(() => {
    db.mode = 'blank'; db.guided = true; db.realStarted = true;
    db.blank = normalizeSpace(null, false);
    const dPast = day(-2);
    S().days[dPast] = { photos: [], sessions: [{
      id: 'sess-inline', kind: 0, startedAt: Date.now() - 2 * 86400000, completedAt: Date.now() - 2 * 86400000 + 1200000, durationSeconds: 1200,
      sets: [
        { id: 'hi1', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, feel: 'just', loggedAt: Date.now() - 2 * 86400000 + 300000 },
        { id: 'hi2', exerciseId: 'barbell_bench_press', name: '卧推', muscle: '胸', mode: 'raw', w: 60, r: 8, feel: 'just', loggedAt: Date.now() - 2 * 86400000 + 600000 }
      ]
    }] };
    selected = dPast; page = 'history'; render();
    $('#dlg').open = false;
    handle('editHistorySet', dPast + '::sess-inline::0');
    const html = history();
    const dlgOpened = !!$('#dlg').open;
    const inlineFormInHistory = html.includes('id="histSetForm"') && html.includes('id="histEditW"') && html.includes('id="histEditR"');
    // Swipe delete & undo still clean
    executeUnifiedSwipeRemove('historySet', dPast + '::sess-inline::hi2');
    const afterDel = sessions(dPast)[0].sets.length;
    handle('undoHistorySetDelete');
    const afterUndo = sessions(dPast)[0].sets.length;
    const ids = sessions(dPast)[0].sets.map(s => s.id);
    return { dlgOpened, inlineFormInHistory, afterDel, afterUndo, uniqueIds: new Set(ids).size === ids.length };
  })()`, h.ctx);
  const pass = !check.dlgOpened && check.inlineFormInHistory && check.afterDel === 1 && check.afterUndo === 2 && check.uniqueIds;
  record('ac4_2_inline_history', pass, check);
}

// 3. AC4.3: Consistent dark theme-color across all pages + static <head>
{
  const h = createHarness();
  const staticTheme = (html.match(/<meta\s+name="theme-color"\s+content="([^"]+)"/i)?.[1] || '').toUpperCase();
  const pages = vm.runInContext(`(() => {
    db.mode = 'blank'; db.guided = true; db.realStarted = true;
    db.blank = normalizeSpace(null, false);
    const out = {};
    for (const p of ['home', 'history', 'trend', 'report', 'body', 'settings', 'planEditor', 'summary', 'shareCard']) {
      page = p; render();
      out[p] = (document.querySelector('meta[name="theme-color"]')?.content || '').toUpperCase();
    }
    return out;
  })()`, h.ctx);
  const allDark = staticTheme === '#0B0D0F' && Object.values(pages).every(v => v === '#0B0D0F');
  record('ac4_3_theme_color', allDark, { staticTheme, pages });
}

// 4. AC4.4: CSS border-radius <= 4, CSS border colors <= 2, toast() calls <= 79 (vs v22 133, >=40% reduction)
{
  // Parse :root custom properties so var(--r-*) / var(--hairline*) resolve accurately
  const rootVars = {};
  const rootBlock = cssText.match(/:root\s*\{([^}]+)\}/)?.[1] || '';
  for (const m of rootBlock.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+)/gi)) {
    rootVars[m[1].trim()] = m[2].trim();
  }
  const resolveVar = v => {
    let cur = v.trim();
    const vm2 = cur.match(/^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/i);
    if (vm2) cur = rootVars[vm2[1]] || (vm2[2] || cur);
    return cur.toLowerCase().replace(/\s+/g, '');
  };

  // Non-zero border-radius distinct values
  const radiusSet = new Set();
  for (const m of cssText.matchAll(/border-radius\s*:\s*([^;{}]+)/gi)) {
    const raw = m[1].trim().replace(/\s*!important$/i, '');
    if (/^(0|0px)$/i.test(raw)) continue;
    radiusSet.add(resolveVar(raw));
  }

  // Non-transparent border colors
  const borderColorSet = new Set();
  for (const m of cssText.matchAll(/border(?:-(?:top|right|bottom|left))?(?:-color)?\s*:\s*([^;{}]+)/gi)) {
    const raw = m[1].trim().replace(/\s*!important$/i, '');
    if (/^(0|none|0px)$/i.test(raw)) continue;
    const cm = raw.match(/(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)|var\([^)]+\)|transparent|currentColor)/i);
    if (!cm) continue;
    const resolved = resolveVar(cm[1]);
    if (resolved === 'transparent' || resolved === 'currentcolor') continue;
    borderColorSet.add(resolved);
  }

  // Count toast( call sites (excluding function toast( declaration)
  const toastCalls = [...appScript.matchAll(/(?<!function\s)\btoast\s*\(/g)].length;
  const v22Baseline = 133;
  const reductionPct = +(((v22Baseline - toastCalls) / v22Baseline) * 100).toFixed(1);
  const pass = radiusSet.size <= 4 && borderColorSet.size <= 2 && toastCalls <= 79;
  record('ac4_4_css_and_toast', pass, {
    radiusCount: radiusSet.size,
    radii: [...radiusSet].sort(),
    borderColorCount: borderColorSet.size,
    borderColors: [...borderColorSet].sort(),
    toastCalls,
    v22Baseline,
    reductionPct
  });
}

// 5. P1-1 & P2-3: Strict CSS syntax validity (no bare vars, truncated props, duplicate overwrites, or loose 2px radius)
{
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const brokenLines = [];
  cssText.split(/\r?\n/).forEach((line, idx) => {
    if (/(?:^|[\{;\s])\(--/.test(line) || /(?:^|[\{;\s])-(?!-)(?!webkit-|moz-|ms-)[a-z-]+:/.test(line)) {
      brokenLines.push({ line: idx + 1, text: line.trim() });
    }
  });
  const duplicateOverwrites = [];
  const ruleRe = /([^{}@]+)\{([^{}]+)\}/g;
  let rm;
  while ((rm = ruleRe.exec(stripped))) {
    const sel = rm[1].trim();
    const seen = new Map();
    for (const decl of rm[2].split(';')) {
      const t = decl.trim();
      if (!t) continue;
      const ci = t.indexOf(':');
      if (ci < 0) continue;
      const prop = t.slice(0, ci).trim().toLowerCase();
      const val = t.slice(ci + 1).trim();
      if (seen.has(prop)) {
        const prevVal = seen.get(prop);
        const isViewportFallback = (prop === 'min-height' || prop === 'max-height') && /(100vh|100dvh|86vh|var\(--app-vh|calc\()/i.test(prevVal + ' ' + val);
        if (!isViewportFallback) duplicateOverwrites.push({ sel, prop, prevVal, val });
      }
      seen.set(prop, val);
    }
  }
  const looseRadius2px = (html.match(/border-radius\s*:\s*2px\b/gi) || []).length;
  const pass = brokenLines.length === 0 && duplicateOverwrites.length === 0 && looseRadius2px === 0;
  record('p1_1_css_syntax_and_p2_3', pass, {
    brokenCount: brokenLines.length,
    brokenLines: brokenLines.slice(0, 5),
    duplicateCount: duplicateOverwrites.length,
    duplicateOverwrites: duplicateOverwrites.slice(0, 5),
    looseRadius2px
  });
}

// 6. P1-2: Discarded empty draft tombstone prevents sync resurrection without blocking new drafts
{
  const h = createHarness();
  const check = vm.runInContext(`(() => {
    db.mode = 'blank'; db.guided = true; db.realStarted = true;
    db.blank = normalizeSpace(null, false);
    newDraft(0, today(), false);
    const t1 = S().draft.startedAt;
    const remoteWithEmptyDraft = structuredClone(S());
    // Local discards empty draft
    handle('discard');
    const localAfterDiscard = structuredClone(S());
    const hasTombstone = !!(localAfterDiscard.discardedDraftIds && localAfterDiscard.discardedDraftIds[String(t1)] > 0);
    // Merge against remote still holding the same empty draft (even if remote timestamp is newer)
    const mergedSame = mergeRealSpaces(localAfterDiscard, remoteWithEmptyDraft, Date.now(), Date.now() + 5000);
    // Merge against remote holding a brand-new workout with a different startedAt
    const remoteWithNewDraft = structuredClone(remoteWithEmptyDraft);
    const t2 = t1 + 60000;
    remoteWithNewDraft.draft.startedAt = t2;
    remoteWithNewDraft.draft.updatedAt = t2;
    const mergedNew = mergeRealSpaces(localAfterDiscard, remoteWithNewDraft, Date.now(), Date.now() + 10000);
    return {
      localDraftNull: localAfterDiscard.draft === null,
      hasTombstone,
      mergedSameDraftNull: mergedSame.draft === null,
      mergedSameKeepsTombstone: !!(mergedSame.discardedDraftIds && mergedSame.discardedDraftIds[String(t1)] > 0),
      mergedNewStartedAt: mergedNew.draft?.startedAt ?? null,
      expectedT2: t2
    };
  })()`, h.ctx);
  const pass = check.localDraftNull && check.hasTombstone && check.mergedSameDraftNull && check.mergedSameKeepsTombstone && check.mergedNewStartedAt === check.expectedT2;
  record('p1_2_discard_draft_tombstone', pass, check);
}

// 7. P2-1 & P2-2: Quick backfill reject invalid weights then accept exact limits + rest-day dedup & placeholder cleanup
{
  const h = createHarness();
  const check = vm.runInContext(`(() => {
    db.mode = 'blank'; db.guided = true; db.realStarted = true;
    db.blank = normalizeSpace(null, false);
    const dTest = day(-4);
    // Save rest day twice on same date -> must remain 1 rest session
    openQuickBackfillSheet(dTest, 3);
    saveQuickBackfill();
    openQuickBackfillSheet(dTest, 3);
    saveQuickBackfill();
    const restCountAfterTwo = sessions(dTest).length;
    const restSessId = sessions(dTest)[0]?.id || '';
    // Now backfill Push day with extreme weights (kg & lb) -> reject, then clear pure rest placeholder
    openQuickBackfillSheet(dTest, 0);
    qbState.items[0].useLb = false; qbState.items[0].isPin = false; qbState.items[0].w = 999999;
    qbState.items[1].useLb = true; qbState.items[1].isPin = false; qbState.items[1].lb = 999999;
    saveQuickBackfill();
    const rejectedKg = !!qbState && sessions(dTest)[0]?.kind === 3;
    qbState.items[0].w = 1000;
    saveQuickBackfill();
    const rejectedLb = !!qbState && sessions(dTest)[0]?.kind === 3;
    qbState.items[1].lb = 2204.62;
    saveQuickBackfill();
    const ss = sessions(dTest);
    const hasRestLeft = ss.some(s => s.kind === 3);
    const tombstonedRest = (S().deletedSessionIds || []).some(t => (typeof t === 'string' ? t : t.id) === restSessId);
    const kgSet = ss[0]?.sets?.find(x => x.exerciseId === qbState?.items?.[0]?.id || !x.loadUnit);
    const lbSet = ss[0]?.sets?.find(x => x.loadUnit === 'lb');
    return {
      restCountAfterTwo,
      sessionCountAfterPush: ss.length,
      hasRestLeft,
      tombstonedRest,
      rejectedKg, rejectedLb, acceptedKg: kgSet?.w ?? null,
      acceptedLb: lbSet?.lb ?? null
    };
  })()`, h.ctx);
  const pass = check.restCountAfterTwo === 1 && check.sessionCountAfterPush === 1 && !check.hasRestLeft && check.tombstonedRest && check.rejectedKg && check.rejectedLb && check.acceptedKg === 1000 && check.acceptedLb === 2204.62;
  record('p2_1_p2_2_quick_backfill_edges', pass, check);
}

// 8. R6: SW v25 with 10 Fei assets and no install skipWaiting
{
  const cacheName = swCode.match(/CACHE_NAME\s*=\s*['"]([^'"]+)['"]/)?.[1] || null;
  const feiAssets = (swCode.match(/\.\/assets\/fei\/[^'"]+\.(?:webp|gif)/g) || []).length;
  const installBlock = swCode.match(/addEventListener\('install'[\s\S]*?\}\);/)?.[0] || '';
  const hasInstallSkipWaiting = /skipWaiting\s*\(/.test(installBlock);
  record('r6', cacheName === 'fitness-log-v25' && feiAssets === 10 && !hasInstallSkipWaiting, { cacheName, feiAssets, hasInstallSkipWaiting });
}

fs.mkdirSync(evidenceDir, { recursive: true });
const outFile = path.join(evidenceDir, isBaseline ? 'phase4-baseline-metrics.json' : 'phase4-final-metrics.json');
let existing = {};
try { existing = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch {}
existing.mode = isBaseline ? 'phase4-baseline' : 'phase4-final';
existing.recordedAt = new Date().toISOString();
existing.node = results;
fs.writeFileSync(outFile, JSON.stringify(existing, null, 2));

console.log(`\nPhase 4 Node checks (${isBaseline ? 'BASELINE' : 'FINAL'}): ${Object.values(results).filter(x => x.pass).length}/${Object.keys(results).length} passed.`);
if (!isBaseline && failures.length > 0) {
  console.error('FAILURES:\n' + failures.join('\n'));
  process.exit(1);
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const edgeCandidates = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const browserPath = edgeCandidates.find((p) => fs.existsSync(p));
assert.ok(browserPath, 'No Chromium browser (Edge/Chrome) found; set EDGE_PATH');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, label, timeoutMs = 15000) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await sleep(100);
  }
  throw new Error('Timed out waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''));
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const fn of this.handlers.get(msg.method) || []) fn(msg.params);
      }
    });
    ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('CDP socket closed'));
      this.pending.clear();
    });
  }
  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new CDP(ws)), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP websocket error')), { once: true });
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchBrowser(profileDir) {
  const debugPort = await freePort();
  const proc = spawn(browserPath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--remote-debugging-port=' + debugPort,
    '--user-data-dir=' + profileDir,
    'about:blank',
  ], { stdio: 'ignore' });
  const version = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    return res.ok ? res.json() : null;
  }, 'browser debug endpoint', 20000);
  assert.ok(version.webSocketDebuggerUrl);
  const target = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const pages = await res.json();
    return pages.find((p) => p.type === 'page');
  }, 'browser page target', 10000);
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const pageErrors = [];
  cdp.on('Runtime.exceptionThrown', (p) => {
    pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'error');
  });
  const evalJS = async (expression) => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval failed');
    }
    return res.result?.value;
  };
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l',
  });
  const setWidth = async (width) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height: 844, deviceScaleFactor: 2, mobile: true, screenWidth: width, screenHeight: 844,
    });
  };
  const navigate = async (url) => {
    pageErrors.length = 0;
    await cdp.send('Page.navigate', { url });
    await waitFor(async () => {
      try {
        return await evalJS(`document.readyState==='complete' && typeof S==='function' && !!document.querySelector('#app')`);
      } catch { return false; }
    }, 'page load ' + url);
    if (pageErrors.length) throw new Error('page error: ' + pageErrors[0]);
  };
  return {
    cdp, evalJS, setWidth, navigate, pageErrors,
    close: async () => {
      cdp.close();
      try { proc.kill(); } catch {}
      await sleep(250);
    },
  };
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-action-name-qa-'));
const profileDir = path.join(tmpRoot, 'profile');
await fsp.mkdir(profileDir, { recursive: true });
let server = null;
let browser = null;

try {
  const previewRoot = path.join(repoRoot, 'preview');
  server = http.createServer((req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'preview/index.html';
      const probe = path.resolve(tmpRoot, 'site', rel);
      // Serve the workspace preview directory directly, read-only.
      const file = path.join(previewRoot, path.basename(rel) === 'index.html' ? 'index.html' : path.basename(rel));
      if (!fs.existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
      const ext = path.extname(file).toLowerCase();
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
      res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(file));
    } catch (err) {
      res.writeHead(500); res.end(String(err));
    }
  });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${port}/preview/index.html?preview=private&mobile=1`;

  browser = await launchBrowser(profileDir);
  await browser.setWidth(360);
  await browser.navigate(url);
  const today = await browser.evalJS(`today()`);
  const rawState = {
    schemaVersion: 2,
    mode: 'blank',
    guided: true,
    realStarted: true,
    blank: {
      version: 4,
      plans: [
        [['杠铃卧推', '胸', 4, 8, 'barbell_bench_press', 'slot-bench']],
        [
          ['插销高位下拉', '背', 4, 10, 'selector_lat_pulldown', 'slot-lat'],
          ['绳索坐姿划船', '背', 3, 10, 'cable_row', 'slot-row'],
          ['哑铃锤式弯举', '二头', 3, 12, 'dumbbell_hammer_curl', 'slot-hammer'],
          ['插销高位下拉（我的）', '背', 3, 8, 'custom-manual', 'slot-custom'],
        ],
        [['插销腿屈伸', '腿', 3, 12, 'selector_leg_extension', 'slot-leg']],
        [],
      ],
      order: [0, 1, 2, 3],
      pos: 0,
      override: null,
      days: {
        [today]: {
          sessions: [{
            id: 'old-history-session',
            kind: 1,
            startedAt: 1797700000000,
            completedAt: 1797703600000,
            durationSeconds: 3600,
            sets: [
              { id: 'old-lat-set', exerciseId: 'selector_lat_pulldown', name: '插销高位下拉', muscle: '背', mode: 'raw', w: 110.5, pin: { level: 17, kg: 110.5, lb: 243 }, r: 10, feel: 'just', loggedAt: 1797701000000 },
              { id: 'old-custom-set', exerciseId: 'custom-manual', name: '插销高位下拉（我的）', muscle: '背', mode: 'raw', w: 40, r: 8, feel: 'just', loggedAt: 1797702000000 },
            ],
            notes: { selector_lat_pulldown: '旧历史备注保留', 'custom-manual': '自定义备注保留' },
            samplePhotoId: '',
          }],
          photos: [],
        },
      },
      draft: null,
      custom: [
        { id: 'custom-manual', name: '插销高位下拉（我的）', muscle: '背', gear: '插销', aliases: '', mode: 'raw' },
        { id: 'custom-exact', name: '插销坐姿推胸', muscle: '胸', gear: '插销', aliases: '', mode: 'raw' },
      ],
      displayNames: { dumbbell_hammer_curl: '我的锤式弯举' },
      preferences: {
        selector_lat_pulldown: { mode: 'pin', unit: 'kg', level: 17, seconds: 90, warmupSeconds: 45, stepKg: 2.5, stepLb: 5 },
        cable_row: { mode: 'raw', unit: 'kg', level: null, seconds: 90, warmupSeconds: 45, stepKg: 2.5, stepLb: 5 },
      },
      settings: {},
      todayPlans: {},
    },
    demo: null,
  };
  await browser.evalJS(`localStorage.setItem('training.journal.private-preview', ${JSON.stringify(JSON.stringify(rawState))})`);
  await browser.navigate(url);

  // 1) Legacy preset cleanup preserves ids, actual gear, manual names, custom names and history ownership.
  const migrated = await browser.evalJS(`(()=>{
    const sp=S();
    const pull=sp.plans[1], hist=sp.days[${JSON.stringify(today)}].sessions[0];
    return {
      planNames:pull.map(r=>r[0]),
      planIds:pull.map(r=>r[4]),
      custom:sp.custom.map(x=>({id:x.id,name:x.name,gear:x.gear})),
      displayName:displayName('dumbbell_hammer_curl'),
      historySets:hist.sets.map(s=>({exerciseId:s.exerciseId,name:s.name,pin:s.pin||null,loggedAt:s.loggedAt})),
      notes:hist.notes,
      pinPref:sp.preferences.selector_lat_pulldown,
      gearOfBuiltin:exerciseGear('selector_lat_pulldown'),
      labels:pull.map(r=>displayLabel(r[4],r[0])),
      storedNames:{lat:sp.plans[1][0][0],row:sp.plans[1][1][0],leg:sp.plans[2][0][0],histLat:hist.sets[0].name,histCustom:hist.sets[1].name},
    };
  })()`);
  assert.deepEqual(migrated.planNames, ['高位下拉', '坐姿划船', '锤式弯举', '插销高位下拉（我的）']);
  assert.deepEqual(migrated.labels, ['高位下拉', '坐姿划船', '我的锤式弯举', '插销高位下拉（我的）']);
  assert.deepEqual(migrated.planIds, ['selector_lat_pulldown', 'cable_row', 'dumbbell_hammer_curl', 'custom-manual']);
  assert.deepEqual(migrated.custom, [
    { id: 'custom-manual', name: '插销高位下拉（我的）', gear: '插销' },
    { id: 'custom-exact', name: '插销坐姿推胸', gear: '插销' },
  ]);
  assert.equal(migrated.displayName, '我的锤式弯举');
  assert.equal(migrated.historySets[0].exerciseId, 'selector_lat_pulldown');
  assert.equal(migrated.historySets[0].name, '高位下拉');
  assert.deepEqual(migrated.historySets[0].pin, { level: 17, kg: 110.5, lb: 243 });
  assert.equal(migrated.historySets[0].loggedAt, 1797701000000);
  assert.equal(migrated.historySets[1].exerciseId, 'custom-manual');
  assert.equal(migrated.historySets[1].name, '插销高位下拉（我的）');
  assert.deepEqual(migrated.notes, { selector_lat_pulldown: '旧历史备注保留', 'custom-manual': '自定义备注保留' });
  assert.equal(migrated.pinPref.mode, 'pin');
  assert.equal(migrated.pinPref.level, 17);
  assert.equal(migrated.gearOfBuiltin, '插销');
  assert.equal(migrated.storedNames.lat, '高位下拉');
  assert.equal(migrated.storedNames.row, '坐姿划船');
  assert.equal(migrated.storedNames.leg, '坐姿腿屈伸');
  assert.equal(migrated.storedNames.histLat, '高位下拉');
  assert.equal(migrated.storedNames.histCustom, '插销高位下拉（我的）');

  const pullList = async (width) => {
    await browser.setWidth(width);
    return browser.evalJS(`(()=>{
      S().override={date:today(),kind:1}; page='home'; render();
      const titles=[...document.querySelectorAll('#moveList .itemName b')].map(e=>e.textContent);
      const subs=[...document.querySelectorAll('#moveList .itemName small')].map(e=>e.textContent);
      return {titles,subs,badge:document.querySelector('#homeSplitBadge')?.innerText||'',scrollWidth:document.documentElement.scrollWidth,innerWidth:window.innerWidth};
    })()`);
  };

  // 2) 360 / 390 start list: pull-day names do not auto-concatenate gear labels; layout stays inside viewport.
  for (const width of [360, 390]) {
    const list = await pullList(width);
    assert.ok(list.badge.includes('拉日'), 'should show pull day');
    assert.deepEqual(list.titles, ['高位下拉', '坐姿划船', '我的锤式弯举', '插销高位下拉（我的）']);
    assert.ok(list.subs[0].includes('插销'), 'pin load hint remains available');
    assert.ok(!list.titles[0].includes('插销') && !list.titles[1].includes('绳索'), 'gear labels must not be prefixed into names');
    assert.ok(list.scrollWidth <= list.innerWidth + 1, `no horizontal overflow at ${width}px`);
  }

  // 3) Shared name entry points: in-workout, library picker, history and share.
  const shared = await browser.evalJS(`(()=>{
    S().override={date:today(),kind:1}; page='home'; render();
    const latSlot=S().plans[1][0][5];
    // Picker / library
    openPicker(); render();
    const libTitles=[...document.querySelectorAll('.librow b')].map(e=>e.textContent);
    const latRow=[...document.querySelectorAll('.librow')].find(b=>b.dataset.v==='selector_lat_pulldown');
    const libLat=latRow?{title:latRow.querySelector('b').textContent,meta:latRow.querySelector('small').textContent}:null;
    go('home');
    // Start workout from pull day
    newDraft(1,today(),false);
    const trainTitle=document.querySelector('.trainExTitle')?.textContent||'';
    // History view
    page='history'; render();
    const histText=document.querySelector('#app')?.innerText||'';
    // Share card plan
    const sess=S().days[${JSON.stringify(today)}].sessions[0];
    const shareNames=shareCardPlan(sess).exercises.map(x=>x.name);
    return {libTitles,libLat,trainTitle,histText,shareNames,currentSlot:S().draft?.currentSlot};
  })()`);
  assert.ok(shared.libTitles.includes('高位下拉'), 'picker uses shared display name');
  assert.ok(shared.libLat && shared.libLat.title === '高位下拉' && shared.libLat.meta.includes('插销'), 'picker shows gear as metadata only');
  assert.equal(shared.trainTitle, '高位下拉');
  assert.ok(shared.histText.includes('高位下拉'), 'history shows cleaned preset name');
  assert.ok(shared.histText.includes('第 17 档 · 110.5 kg / 243 lb'), 'old pin load hint preserved in history');
  assert.ok(shared.histText.includes('插销高位下拉（我的）'), 'custom name preserved in history');
  assert.deepEqual(shared.shareNames, ['高位下拉', '插销高位下拉（我的）']);

  // 4) Gear type is selectable in action settings without renaming the exercise, and pin/load hints stay intact.
  await browser.evalJS(`(()=>{if(document.querySelector('#dlg').open)document.querySelector('#dlg').close();S().draft=null;S().override={date:today(),kind:1};page='home';render();targetForm('slot-lat')})()`);
  await waitFor(() => browser.evalJS(`!!document.querySelector('#planGear')`), 'plan gear select');
  const gearSelect = await browser.evalJS(`(()=>{const s=document.querySelector('#planGear');return {value:s.value,options:[...s.options].map(o=>o.value),title:displayLabel('selector_lat_pulldown',S().plans[1][0][0])}})()`);
  assert.equal(gearSelect.value, '插销');
  assert.ok(gearSelect.options.includes('哑铃'));
  await browser.evalJS(`(()=>{
    const s=document.querySelector('#planGear'); s.value='哑铃';
    document.querySelector('#saveTargetBtn').click();
  })()`);
  await waitFor(() => browser.evalJS(`!document.querySelector('#dlg').open`), 'target form save');
  const afterPlanGear = await browser.evalJS(`(()=>{
    const sp=S();
    const res={
      pref:sp.preferences.selector_lat_pulldown,
      gear:exerciseGear('selector_lat_pulldown'),
      title:displayLabel('selector_lat_pulldown',sp.plans[1][0][0]),
      storedName:sp.plans[1][0][0],
      planRows:sp.plans[0].map(r=>displayLabel(r[4],r[0])),
    };
    openPicker();render();
    const row=[...document.querySelectorAll('.librow')].find(b=>b.dataset.v==='selector_lat_pulldown');
    res.pickerMeta=row?.querySelector('small')?.textContent||'';
    return res;
  })()`);
  assert.equal(afterPlanGear.pref.gear, '哑铃');
  assert.equal(afterPlanGear.pref.mode, 'pin');
  assert.equal(afterPlanGear.pref.level, 17);
  assert.equal(afterPlanGear.gear, '哑铃');
  assert.equal(afterPlanGear.title, '高位下拉');
  assert.equal(afterPlanGear.storedName, '高位下拉');
  assert.ok(afterPlanGear.pickerMeta.includes('哑铃'), 'picker reflects saved gear override');

  // In-workout settings sheet select also persists gear and keeps the name clean.
  await browser.evalJS(`(()=>{page='home';newDraft(1,today(),false);openSettingsSheet()})()`);
  await waitFor(() => browser.evalJS(`!!document.querySelector('#settingsGear')`), 'settings gear select');
  await browser.evalJS(`(()=>{const s=document.querySelector('#settingsGear');s.value='绳索';s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await waitFor(() => browser.evalJS(`preferences('selector_lat_pulldown').gear==='绳索' && document.querySelector('#dlg').open && document.querySelector('.trainExTitle')?.textContent==='高位下拉'`), 'settings gear change applied');
  const afterSheetGear = await browser.evalJS(`(()=>{
    const draftTitle=document.querySelector('.trainExTitle')?.textContent||'';
    const gear=exerciseGear('selector_lat_pulldown'),p=preferences('selector_lat_pulldown'),mode=p.mode,level=p.level;
    const sheetGear=document.querySelector('#settingsGear')?.value||'';
    if(document.querySelector('#dlg').open)document.querySelector('#dlg').close();
    return {gear,mode,level,sheetGear,draftTitle};
  })()`);
  assert.equal(afterSheetGear.gear, '绳索');
  assert.equal(afterSheetGear.mode, 'pin');
  assert.equal(afterSheetGear.level, 17);
  assert.equal(afterSheetGear.sheetGear, '绳索');
  assert.equal(afterSheetGear.draftTitle, '高位下拉');

  // Custom exercise gear remains editable too and its manual name stays unchanged.
  const customGear = await browser.evalJS(`(()=>{
    S().draft=null;S().override={date:today(),kind:1};page='home';render();
    const before=spec('custom-manual').name;
    targetForm('slot-custom');
    const sel=document.querySelector('#planGear');
    sel.value='杠铃';
    document.querySelector('#saveTargetBtn').click();
    return {before,name:spec('custom-manual').name,gear:spec('custom-manual').gear,actualGear:exerciseGear('custom-manual')};
  })()`);
  await waitFor(() => browser.evalJS(`!document.querySelector('#dlg').open`), 'custom target save');
  assert.equal(customGear.before, '插销高位下拉（我的）');
  assert.equal(customGear.name, '插销高位下拉（我的）');
  assert.equal(customGear.actualGear, '杠铃');

  assert.deepEqual(browser.pageErrors, [], 'page should have no runtime errors');
  console.log('ok - action names stay free of auto-concatenated gear labels, shared entry points reuse displayName logic, gear selection persists, old presets/custom names and pin history stay intact at 360/390');
} finally {
  try { await browser?.close(); } catch {}
  try { await new Promise((resolve) => server ? server.close(resolve) : resolve()); } catch {}
  try { await fsp.rm(tmpRoot, { recursive: true, force: true }); } catch {}
}

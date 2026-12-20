import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function sha256File(file) {
  const buf = await fsp.readFile(file);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function waitHealth(base) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {}
    await sleep(120);
  }
  throw new Error('server did not become healthy');
}

async function jsonFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data, headers: res.headers };
}

function readEnvKey(envFile) {
  const text = fs.readFileSync(envFile, 'utf8');
  const line = text.split(/\r?\n/).find((l) => /^\s*SYNC_ACCESS_KEY\s*=/.test(l));
  assert.ok(line, 'generated synthesis key missing');
  return line.slice(line.indexOf('=') + 1).trim();
}

function makeSyntheticState(sessionId, sessionName) {
  const date = '2026-12-20';
  const day = {};
  day[date] = {
    sessions: [
      {
        id: sessionId,
        kind: 0,
        startedAt: 1797700000000,
        completedAt: 1797703600000,
        durationSeconds: 3600,
        sets: [
          {
            id: `${sessionId}-set-1`,
            exerciseId: 'barbell_bench_press',
            name: '杠铃卧推',
            muscle: '胸',
            mode: 'raw',
            w: 60,
            r: 8,
            feel: 'just',
            loggedAt: 1797701000000,
          },
        ],
        notes: { barbell_bench_press: sessionName },
        samplePhotoId: '',
      },
    ],
    photos: [],
    kg: 72.3,
  };
  return {
    schemaVersion: 2,
    mode: 'blank',
    guided: true,
    realStarted: true,
    blank: {
      version: 4,
      plans: [
        [['杠铃卧推', '胸', 4, 8]],
        [['高位下拉', '背', 4, 10]],
        [['杠铃深蹲', '腿', 4, 8]],
        [],
      ],
      order: [0, 1, 2, 3],
      pos: 0,
      override: null,
      days: day,
      draft: null,
      custom: [],
      displayNames: {},
      preferences: {},
      settings: {},
      todayPlans: {},
    },
    demo: null,
  };
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-desktop-qa-'));
const dataDir = path.join(tmpRoot, 'private');
const envFile = path.join(dataDir, 'server.env');
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
let child = null;

try {
  await fsp.mkdir(dataDir, { recursive: true });
  child = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      ENV_FILE: envFile,
      SNAPSHOT_SOURCE_FILE: path.join(dataDir, 'sync-state.json'),
      DESKTOP_SANDBOX_DIR: path.join(dataDir, 'desktop-sandbox'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => (serverLog += d.toString('utf8')));
  child.stderr.on('data', (d) => (serverLog += d.toString('utf8')));
  await waitHealth(base);

  const prodKey = readEnvKey(envFile);
  const stateFile = path.join(dataDir, 'sync-state.json');
  const feedbackFile = path.join(dataDir, 'feedback.jsonl');
  const sandboxDir = path.join(dataDir, 'desktop-sandbox');
  const snapshotFile = path.join(sandboxDir, 'real-snapshot.json');
  const sandboxStateFile = path.join(sandboxDir, 'state.json');
  const sandboxFeedbackFile = path.join(sandboxDir, 'feedback.jsonl');

  // Isolated synthetic "mobile" writes via the existing production API.
  const mobileState1 = makeSyntheticState('real-mobile-1', '手机最新真实训练 隔离样本');
  const put1 = await jsonFetch(`${base}/api/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Access-Key': prodKey },
    body: JSON.stringify({ state: mobileState1, baseRevision: 0, mutationId: 'qa-mobile-1' }),
  });
  assert.equal(put1.status, 200);
  assert.equal(put1.data.revision, 1);
  const prodHashBefore = await sha256File(stateFile);

  // Static entry behavior: production preview keeps mobile behavior; /desktop gets sandbox flag.
  const desktopRedirect = await fetch(`${base}/desktop`, { redirect: 'manual' });
  assert.equal(desktopRedirect.status, 302);
  assert.equal(desktopRedirect.headers.get('location'), '/preview/index.html?desktop=1');
  const desktopHtml = await (await fetch(`${base}/preview/index.html?desktop=1`)).text();
  assert.ok(desktopHtml.includes('window.__FITNESS_DESKTOP_SANDBOX__=true'));
  assert.ok(desktopHtml.includes('window.__FITNESS_SELFHOST_ONLY__=true'));
  const mobileHtml = await (await fetch(`${base}/preview/index.html`)).text();
  assert.ok(mobileHtml.includes('window.__FITNESS_SELFHOST_ONLY__=true'));
  assert.ok(!mobileHtml.includes('window.__FITNESS_DESKTOP_SANDBOX__=true'));

  // Auth boundaries.
  const noAuthSnapshot = await jsonFetch(`${base}/api/desktop/snapshot`);
  assert.equal(noAuthSnapshot.status, 401);
  const wrongPair = await jsonFetch(`${base}/api/desktop/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Access-Key': 'wrong-key' },
    body: '{}',
  });
  assert.equal(wrongPair.status, 401);
  const pair = await jsonFetch(`${base}/api/desktop/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Access-Key': prodKey },
    body: '{}',
  });
  assert.equal(pair.status, 200);
  assert.equal(pair.data.ok, true);
  const desktopToken = pair.data.token;
  assert.ok(typeof desktopToken === 'string' && desktopToken.length >= 32);
  assert.notEqual(desktopToken, prodKey);

  const prodKeyOnDesktop = await jsonFetch(`${base}/api/desktop/snapshot`, {
    headers: { 'X-Access-Key': prodKey },
  });
  assert.equal(prodKeyOnDesktop.status, 401);
  const desktopTokenOnProd = await jsonFetch(`${base}/api/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Access-Key': desktopToken },
    body: JSON.stringify({ state: mobileState1, baseRevision: 1 }),
  });
  assert.equal(desktopTokenOnProd.status, 401);
  const desktopTokenOnProdFb = await jsonFetch(`${base}/api/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Access-Key': desktopToken },
    body: JSON.stringify({ content: 'should not write' }),
  });
  assert.equal(desktopTokenOnProdFb.status, 401);

  // Read-only real snapshot contains the mobile record.
  const snap1 = await jsonFetch(`${base}/api/desktop/snapshot`, {
    headers: { 'X-Desktop-Token': desktopToken },
  });
  assert.equal(snap1.status, 200);
  assert.equal(snap1.data.exists, true);
  assert.equal(snap1.data.readOnly, true);
  assert.equal(snap1.data.sourceRevision, 1);
  assert.ok(JSON.stringify(snap1.data.state).includes('real-mobile-1'));
  assert.ok(JSON.stringify(snap1.data.state).includes('手机最新真实训练 隔离样本'));
  assert.ok(fs.existsSync(snapshotFile), 'snapshot file should be stored in private sandbox dir');
  const snapStat = await fsp.stat(snapshotFile);
  assert.equal(snapStat.mode & 0o222, 0, 'snapshot file should be read-only');
  // Snapshot creation/read must not touch production state.
  assert.equal(await sha256File(stateFile), prodHashBefore);

  // Desktop test state writes only into desktop-sandbox/state.json.
  const desktopTestState = makeSyntheticState('desktop-test-session', '桌面测试空间演练（合成）');
  desktopTestState.blank.days['2026-12-20'].sessions.push({
    id: 'desktop-test-extra',
    kind: 0,
    startedAt: 1797800000000,
    completedAt: 1797801000000,
    durationSeconds: 1000,
    sets: [],
    notes: { barbell_bench_press: '桌面测试新增，不应出现在真实记录' },
  });
  const dsPost = await jsonFetch(`${base}/api/desktop/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Desktop-Token': desktopToken },
    body: JSON.stringify({ state: desktopTestState, clientId: 'qa-desktop', mutationId: 'qa-ds-1' }),
  });
  assert.equal(dsPost.status, 200);
  assert.equal(dsPost.data.sandbox, true);
  assert.ok(fs.existsSync(sandboxStateFile));
  // Production state remains byte-identical.
  assert.equal(await sha256File(stateFile), prodHashBefore);
  const prodNow = await jsonFetch(`${base}/api/state`, { headers: { 'X-Access-Key': prodKey } });
  assert.equal(prodNow.data.revision, 1);
  assert.ok(JSON.stringify(prodNow.data.state).includes('real-mobile-1'));
  assert.ok(!JSON.stringify(prodNow.data.state).includes('desktop-test-extra'));

  // Desktop test feedback goes only to sandbox feedback, never production/webhook.
  const dsFb = await jsonFetch(`${base}/api/desktop/feedback`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Desktop-Token': desktopToken,
      'Idempotency-Key': 'qa-ds-fb-1',
    },
    body: JSON.stringify({ content: '桌面测试反馈（隔离）', dataMode: '桌面测试空间' }),
  });
  assert.equal(dsFb.status, 200);
  assert.equal(dsFb.data.sandbox, true);
  assert.equal(dsFb.data.forwarded, false);
  const dsFbDup = await jsonFetch(`${base}/api/desktop/feedback`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Desktop-Token': desktopToken,
      'Idempotency-Key': 'qa-ds-fb-1',
    },
    body: JSON.stringify({ content: '桌面测试反馈（隔离）', dataMode: '桌面测试空间' }),
  });
  assert.equal(dsFbDup.data.duplicate, true);
  assert.ok(fs.existsSync(sandboxFeedbackFile));
  assert.ok(fs.readFileSync(sandboxFeedbackFile, 'utf8').includes('桌面测试反馈（隔离）'));
  assert.equal(fs.existsSync(feedbackFile), false, 'production feedback file must not be created by test feedback');
  const prodFb = await jsonFetch(`${base}/api/feedback`, { headers: { 'X-Access-Key': prodKey } });
  assert.equal(prodFb.status, 200);
  assert.equal(prodFb.data.total, 0);

  // Mobile writes a newer real record; explicit desktop refresh sees it while sandbox test state stays untouched.
  const mobileState2 = makeSyntheticState('real-mobile-1', '手机最新真实训练 隔离样本');
  mobileState2.blank.days['2026-12-20'].sessions.push({
    id: 'real-mobile-2',
    kind: 1,
    startedAt: 1797900000000,
    completedAt: 1797902000000,
    durationSeconds: 2000,
    sets: [],
    notes: { selector_lat_pulldown: '手机第二条最新记录（隔离）' },
  });
  const put2 = await jsonFetch(`${base}/api/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Access-Key': prodKey },
    body: JSON.stringify({ state: mobileState2, baseRevision: 1, mutationId: 'qa-mobile-2' }),
  });
  assert.equal(put2.status, 200);
  assert.equal(put2.data.revision, 2);
  const prodHash2 = await sha256File(stateFile);
  const sandboxStateHashBefore = await sha256File(sandboxStateFile);
  const snap2 = await jsonFetch(`${base}/api/desktop/snapshot/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Desktop-Token': desktopToken },
    body: '{}',
  });
  assert.equal(snap2.status, 200);
  assert.equal(snap2.data.sourceRevision, 2);
  assert.ok(JSON.stringify(snap2.data.state).includes('real-mobile-2'));
  assert.equal(await sha256File(stateFile), prodHash2, 'snapshot refresh must not write production state');
  assert.equal(await sha256File(sandboxStateFile), sandboxStateHashBefore, 'snapshot refresh must not overwrite test state');
  const snapStat2 = await fsp.stat(snapshotFile);
  assert.equal(snapStat2.mode & 0o222, 0, 'refreshed snapshot should remain read-only');

  // Sandbox state readable back and still isolated.
  const dsGet = await jsonFetch(`${base}/api/desktop/state`, {
    headers: { 'X-Desktop-Token': desktopToken },
  });
  assert.equal(dsGet.status, 200);
  assert.ok(JSON.stringify(dsGet.data.state).includes('desktop-test-extra'));

  // Server log must not contain the synthetic passwords/tokens.
  assert.ok(!serverLog.includes(prodKey), 'server log must not include access key');
  assert.ok(!serverLog.includes(desktopToken), 'server log must not include desktop token');
  console.log('ok - desktop sandbox API isolation, read-only snapshot, mobile snapshot refresh, feedback isolation');
} finally {
  if (child) {
    try { child.kill(); } catch {}
  }
  await sleep(300);
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

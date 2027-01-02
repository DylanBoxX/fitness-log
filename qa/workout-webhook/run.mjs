import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function waitFor(fn, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

function readEnvKey(envFile) {
  const text = fs.readFileSync(envFile, 'utf8');
  const line = text.split(/\r?\n/).find((l) => /^\s*SYNC_ACCESS_KEY\s*=/.test(l));
  assert.ok(line, 'SYNC_ACCESS_KEY missing from temp server env');
  return line.slice(line.indexOf('=') + 1).trim();
}

async function jsonFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
}

async function startMockWebhook({ status = 200, delayMs = 0 } = {}) {
  const requests = [];
  const state = { status, delayMs };
  const secretToken = crypto.randomBytes(12).toString('hex');
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {}
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      raw,
      body,
      receivedAt: Date.now(),
    });
    if (state.delayMs > 0) await sleep(state.delayMs);
    res.writeHead(state.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: state.status >= 200 && state.status < 300 }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/hook/${secretToken}`,
    port,
    secretToken,
    requests,
    setStatus(nextStatus) {
      state.status = nextStatus;
    },
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    },
  };
}

async function startServer({ dataDir, webhookUrl }) {
  await fsp.mkdir(dataDir, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const envFile = path.join(dataDir, 'server.env');
  const child = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ORCA_WEBHOOK_URL: '',
      WORKOUT_DONE_WEBHOOK_URL: webhookUrl || '',
      SYNC_ACCESS_KEY: '',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      ENV_FILE: envFile,
      SNAPSHOT_SOURCE_FILE: path.join(dataDir, 'sync-state.json'),
      DESKTOP_SANDBOX_DIR: path.join(dataDir, 'desktop-sandbox'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let logs = '';
  child.stdout.on('data', (chunk) => (logs += chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => (logs += chunk.toString('utf8')));

  await waitFor(async () => {
    if (child.exitCode !== null) {
      throw new Error(`server exited early (${child.exitCode}): ${logs}`);
    }
    try {
      const res = await fetch(`${base}/api/health`);
      return res.ok;
    } catch {
      return false;
    }
  }, 'isolated server health', 15000);

  return {
    base,
    dataDir,
    envFile,
    stateFile: path.join(dataDir, 'sync-state.json'),
    sentFile: path.join(dataDir, 'workout-webhook-sent.json'),
    key: readEnvKey(envFile),
    getLogs: () => logs,
    async stop() {
      if (child.exitCode !== null) return;
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await Promise.race([exited, sleep(2000)]);
    },
  };
}

function makeSet({
  exerciseId = 'barbell_bench_press',
  name = '卧推·杠铃',
  w = 60,
  r = 8,
  feel = 'just',
  warmup = false,
  pr = null,
  plateScope = null,
  side = null,
  pin = null,
  id = null,
  loggedAt = 1797702000000,
} = {}) {
  const set = {
    id: id || `set-${crypto.randomBytes(4).toString('hex')}`,
    exerciseId,
    name,
    muscle: '胸',
    mode: 'raw',
    w,
    r,
    feel,
    warmup,
    loggedAt,
  };
  if (pr) set.pr = pr;
  if (plateScope) set.plateScope = plateScope;
  if (side) set.side = side;
  if (pin) set.pin = pin;
  return set;
}

function makeSession({
  id,
  kind = 0,
  backfill = false,
  startedAt = 1797701800000,
  completedAt = 1797703600000,
  durationSeconds = 1800,
  sets = [],
  extra = {},
} = {}) {
  return {
    id,
    kind,
    backfill,
    startedAt,
    completedAt,
    durationSeconds,
    sets,
    notes: {},
    samplePhotoId: '',
    ...extra,
  };
}

function makeState(days = {}, extraBlank = {}) {
  return {
    schemaVersion: 2,
    mode: 'blank',
    guided: true,
    realStarted: true,
    blank: {
      version: 4,
      plans: [[], [], [], []],
      order: [0, 1, 2, 3],
      pos: 0,
      override: null,
      days,
      draft: null,
      custom: [],
      displayNames: {},
      preferences: {},
      settings: {},
      todayPlans: {},
      ...extraBlank,
    },
    demo: null,
  };
}

function dayRecord(sessions = []) {
  return { sessions, photos: [] };
}

async function postState(server, state, extra = {}) {
  return jsonFetch(`${server.base}/api/state`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Access-Key': server.key,
    },
    body: JSON.stringify({ state, ...extra }),
  });
}

function makePushTrainingSession(id = 'qa-push-session-1', overrides = {}) {
  return makeSession({
    id,
    kind: 0,
    sets: [
      makeSet({ exerciseId: 'barbell_bench_press', name: '卧推·杠铃', w: 40, r: 10, feel: '', warmup: true }),
      makeSet({ exerciseId: 'barbell_bench_press', name: '卧推·杠铃', w: 60, r: 8, feel: 'just', pr: 'weight' }),
      makeSet({ exerciseId: 'barbell_bench_press', name: '卧推·杠铃', w: 60, r: 8, feel: 'just' }),
      makeSet({ exerciseId: 'barbell_bench_press', name: '卧推·杠铃', w: 60, r: 8, feel: 'fail' }),
      makeSet({
        exerciseId: 'plate_iso_shoulder_press',
        name: '片杠推举',
        w: 15,
        r: 10,
        feel: 'easy',
        plateScope: 'perSide',
        side: 'both',
      }),
      makeSet({
        exerciseId: 'plate_iso_shoulder_press',
        name: '片杠推举',
        w: 15,
        r: 10,
        feel: 'just',
        plateScope: 'perSide',
        side: 'both',
      }),
    ],
    ...overrides,
  });
}

const tmpRoots = [];
async function makeDataDir(prefix = 'fitness-workout-webhook-qa-') {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(tmpRoot, 'private');
  tmpRoots.push(tmpRoot);
  return dataDir;
}

let passed = 0;
function pass(label) {
  passed += 1;
  console.log(`PASS ${label}`);
}

let mock = null;
try {
  // ---------------------------------------------------------------------------
  // 1) Disabled by default: health flag false and normal sync still works.
  // ---------------------------------------------------------------------------
  {
    const disabledMock = await startMockWebhook();
    const server = await startServer({
      dataDir: await makeDataDir(),
      webhookUrl: '',
    });
    try {
      const health = await jsonFetch(`${server.base}/api/health`);
      assert.equal(health.status, 200);
      assert.equal(health.data.ok, true);
      assert.equal(health.data.hasWorkoutWebhook, false);
      const state = makeState({
        '2026-12-20': dayRecord([makePushTrainingSession('qa-disabled-session')]),
      });
      const saved = await postState(server, state);
      assert.equal(saved.status, 200);
      assert.equal(saved.data.ok, true);
      const read = await jsonFetch(`${server.base}/api/state`, {
        headers: { 'X-Access-Key': server.key },
      });
      assert.equal(read.status, 200);
      assert.equal(read.data.exists, true);
      assert.equal(read.data.state.blank.days['2026-12-20'].sessions[0].id, 'qa-disabled-session');
      await sleep(250);
      assert.equal(disabledMock.requests.length, 0);
      assert.ok(!fs.existsSync(server.sentFile));
      pass('1. disabled config: hasWorkoutWebhook=false and sync unaffected');
    } finally {
      await server.stop();
      await disabledMock.close();
    }
  }

  // ---------------------------------------------------------------------------
  // 2-6) Enabled server with local mock: health flag, exact payload, idempotency,
  //      restart persistence, rest/draft no-op, desktop isolation.
  // ---------------------------------------------------------------------------
  mock = await startMockWebhook();
  const mainDataDir = await makeDataDir();
  let server = await startServer({ dataDir: mainDataDir, webhookUrl: mock.url });
  try {
    // 2) Health true and no URL/secret leak in health or logs.
    const healthRes = await fetch(`${server.base}/api/health`);
    const healthText = await healthRes.text();
    assert.equal(healthRes.status, 200);
    const health = JSON.parse(healthText);
    assert.equal(health.ok, true);
    assert.equal(health.hasWorkoutWebhook, true);
    assert.equal(health.hasWebhook, false);
    assert.ok(!healthText.includes(mock.url), 'health must not leak full webhook URL');
    assert.ok(!healthText.includes(mock.secretToken), 'health must not leak webhook secret path');
    assert.ok(!healthText.includes('/hook/'), 'health must not leak webhook path');
    assert.ok(!server.getLogs().includes(mock.url), 'server logs must not leak webhook URL');
    assert.ok(!server.getLogs().includes(mock.secretToken), 'server logs must not leak webhook secret');
    pass('2. enabled config: hasWorkoutWebhook=true without leaking URL');

    // 3) First sync with one new completed push session -> exactly one webhook.
    const pushSession = makePushTrainingSession('qa-push-session-1');
    const state1 = makeState({
      '2026-12-20': dayRecord([pushSession]),
    });
    const saved1 = await postState(server, state1, { mutationId: 'qa-new-push-1' });
    assert.equal(saved1.status, 200);
    assert.equal(saved1.data.ok, true);
    await waitFor(() => mock.requests.length >= 1, 'first workout webhook');
    await sleep(150);
    assert.equal(mock.requests.length, 1, 'exactly one webhook for one completed session');
    const req1 = mock.requests[0];
    assert.equal(req1.method, 'POST');
    assert.match(String(req1.headers['content-type'] || ''), /application\/json/i);
    const payload = req1.body;
    assert.ok(payload && typeof payload === 'object');
    assert.deepEqual(Object.keys(payload).sort(), [
      'completedAt',
      'dayKey',
      'durationSeconds',
      'event',
      'exercises',
      'formalSetsCount',
      'isBackfill',
      'kind',
      'mediaCount',
      'mediaItems',
      'prCount',
      'sessionId',
      'source',
      'splitName',
      'triggeredAt',
      'volume',
      'warmupSetsCount',
    ].sort());
    assert.equal(payload.event, 'workout_completed');
    assert.equal(payload.source, 'fitness-log-selfhost');
    assert.ok(Number.isFinite(Date.parse(payload.triggeredAt)), 'triggeredAt should be ISO time');
    assert.ok(Math.abs(Date.parse(payload.triggeredAt) - Date.now()) < 60000);
    assert.equal(payload.dayKey, '2026-12-20');
    assert.equal(payload.sessionId, 'qa-push-session-1');
    assert.equal(payload.kind, 0);
    assert.equal(payload.splitName, '推日');
    assert.equal(payload.isBackfill, false);
    assert.equal(payload.completedAt, new Date(1797703600000).toISOString());
    assert.equal(payload.formalSetsCount, 5);
    assert.equal(payload.warmupSetsCount, 1);
    assert.equal(payload.volume, 1740);
    assert.equal(payload.durationSeconds, 1800);
    assert.equal(payload.prCount, 1);
    assert.equal(payload.mediaCount, 0);
    assert.deepEqual(payload.mediaItems, []);
    assert.deepEqual(payload.exercises, [
      {
        name: '卧推·杠铃',
        sets: 3,
        maxWeight: 60,
        repsList: [8, 8, 8],
        feels: ['just', 'just', 'fail'],
        unit: 'kg',
        plateScope: null,
      },
      {
        name: '片杠推举',
        sets: 2,
        maxWeight: 15,
        repsList: [10, 10],
        feels: ['easy', 'just'],
        unit: 'kg',
        plateScope: 'perSide',
      },
    ]);
    const rawPayload = JSON.stringify(payload);
    assert.ok(!rawPayload.includes('data:image'), 'payload must not include base64 photos');
    assert.ok(!rawPayload.includes('samplePhotoId'), 'payload must not include photo ids');
    assert.ok(!rawPayload.includes(server.key), 'payload must not include access key');
    assert.ok(!rawPayload.includes(mock.url), 'payload must not include webhook url');

    await waitFor(async () => {
      try {
        const parsed = JSON.parse(await fsp.readFile(server.sentFile, 'utf8'));
        return Array.isArray(parsed.sessionIds) && parsed.sessionIds.includes('qa-push-session-1');
      } catch {
        return false;
      }
    }, 'dedupe file persisted');
    pass('3. first completed session triggers one exact payload');

    // 4) Modified/resubmitted session, mutation replay and server restart are idempotent.
    const modifiedSession = makePushTrainingSession('qa-push-session-1', {
      notes: { barbell_bench_press: '修改备注' },
    });
    modifiedSession.sets.push(
      makeSet({ exerciseId: 'barbell_bench_press', name: '卧推·杠铃', w: 62.5, r: 6, feel: 'fail' })
    );
    const stateModified = makeState({
      '2026-12-20': dayRecord([modifiedSession]),
    });
    const savedModified = await postState(server, stateModified, { mutationId: 'qa-modify-1' });
    assert.equal(savedModified.status, 200);
    const savedReplay = await postState(server, stateModified, { mutationId: 'qa-modify-1' });
    assert.equal(savedReplay.status, 200);
    await sleep(450);
    assert.equal(mock.requests.length, 1, 'modified/replayed same session must not resend');

    await server.stop();
    server = await startServer({ dataDir: mainDataDir, webhookUrl: mock.url });
    const restartedHealth = await jsonFetch(`${server.base}/api/health`);
    assert.equal(restartedHealth.data.hasWorkoutWebhook, true);
    const savedAfterRestart = await postState(server, stateModified, {
      mutationId: 'qa-after-restart-1',
    });
    assert.equal(savedAfterRestart.status, 200);
    await sleep(450);
    assert.equal(mock.requests.length, 1, 'duplicate after restart must not resend');

    // Simulate state rollback / re-import: dedupe file must still block same session.id.
    const stateEmpty = makeState({});
    const savedEmpty = await postState(server, stateEmpty, { mutationId: 'qa-rollback-empty' });
    assert.equal(savedEmpty.status, 200);
    await sleep(250);
    assert.equal(mock.requests.length, 1);
    const savedReimport = await postState(server, stateModified, {
      mutationId: 'qa-rollback-reimport',
    });
    assert.equal(savedReimport.status, 200);
    await sleep(500);
    assert.equal(mock.requests.length, 1, 'persisted dedupe record must block re-import');
    pass('4. session id idempotency including restart and state rollback');

    // 5) Rest day / draft / warmup-only / incomplete session must not trigger.
    const restState = makeState({
      '2026-12-20': dayRecord([makePushTrainingSession('qa-push-session-1')]),
      '2026-12-21': dayRecord([
        makeSession({
          id: 'qa-rest-day-1',
          kind: 3,
          completedAt: 1797786400000,
          startedAt: 1797786400000,
          durationSeconds: 0,
          sets: [],
        }),
      ]),
    });
    assert.equal((await postState(server, restState, { mutationId: 'qa-rest-1' })).status, 200);

    const draftOnlyState = makeState(
      {
        '2026-12-20': dayRecord([makePushTrainingSession('qa-push-session-1')]),
      },
      {
        draft: {
          k: 0,
          date: '2026-12-22',
          backfill: false,
          startedAt: 1797900000000,
          ex: [['卧推·杠铃', '胸', 3, 8, 'barbell_bench_press']],
          entries: {
            barbell_bench_press: [
              { id: 'draft-set-1', exerciseId: 'barbell_bench_press', w: 60, r: 8 },
            ],
          },
          inputs: {},
          setRows: {},
        },
      }
    );
    assert.equal((await postState(server, draftOnlyState, { mutationId: 'qa-draft-1' })).status, 200);

    const noFormalState = makeState({
      '2026-12-20': dayRecord([makePushTrainingSession('qa-push-session-1')]),
      '2026-12-23': dayRecord([
        makeSession({
          id: 'qa-warmup-only-1',
          kind: 0,
          completedAt: 1798000000000,
          startedAt: 1797999000000,
          sets: [
            makeSet({ exerciseId: 'barbell_bench_press', name: '卧推·杠铃', w: 40, r: 10, feel: '', warmup: true }),
          ],
        }),
        makeSession({
          id: 'qa-incomplete-1',
          kind: 0,
          completedAt: 1798001000000,
          startedAt: 1798000000000,
          sets: [
            makeSet({ exerciseId: 'barbell_bench_press', name: '卧推·杠铃', w: 60, r: 8, feel: 'just' }),
          ],
          extra: { completed: false },
        }),
      ]),
    });
    assert.equal((await postState(server, noFormalState, { mutationId: 'qa-no-formal-1' })).status, 200);
    await sleep(500);
    assert.equal(mock.requests.length, 1, 'rest/draft/warmup-only/incomplete must not send');
    assert.ok(!mock.requests.some((r) => r.body && r.body.sessionId === 'qa-rest-day-1'));
    pass('5. rest day, draft, warmup-only and incomplete sessions send 0 webhooks');

    // 6) Desktop sandbox writes never trigger workout webhook.
    const pair = await jsonFetch(`${server.base}/api/desktop/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Access-Key': server.key },
      body: '{}',
    });
    assert.equal(pair.status, 200);
    const desktopToken = pair.data.token;
    const desktopDay = '2026-12-24';
    const desktopState = makeState({
      [desktopDay]: dayRecord([
        makePushTrainingSession('qa-desktop-session-1', {
          startedAt: 1798081000000,
          completedAt: 1798082000000,
          durationSeconds: 1000,
        }),
      ]),
    });
    const desktopPost = await jsonFetch(`${server.base}/api/desktop/state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Desktop-Token': desktopToken,
      },
      body: JSON.stringify({ state: desktopState }),
    });
    assert.equal(desktopPost.status, 200);
    assert.equal(desktopPost.data.sandbox, true);
    await sleep(500);
    assert.equal(mock.requests.length, 1, 'desktop sandbox must never trigger workout webhook');
    assert.ok(!mock.requests.some((r) => r.body && r.body.sessionId === 'qa-desktop-session-1'));
    pass('6. desktop sandbox writes send 0 webhooks');

    // 8b) Burst protection: >3 historical completed sessions in one sync -> only newest 1.
    // (separate server/data dir below)
  } finally {
    await server.stop();
  }
  pass('2-6. enabled server lifecycle complete');

  // ---------------------------------------------------------------------------
  // 7) Network failure / HTTP 500 never breaks POST /api/state or persistence.
  // ---------------------------------------------------------------------------
  {
    const failingMock = await startMockWebhook({ status: 500 });
    const server500 = await startServer({
      dataDir: await makeDataDir(),
      webhookUrl: failingMock.url,
    });
    try {
      const state = makeState({
        '2026-12-20': dayRecord([makePushTrainingSession('qa-fail-500')]),
      });
      const saved = await postState(server500, state, { mutationId: 'qa-fail-500' });
      assert.equal(saved.status, 200);
      assert.equal(saved.data.ok, true);
      assert.equal(saved.data.revision, 1);
      await waitFor(() => failingMock.requests.length >= 1, '500 mock received request');
      const onDisk = JSON.parse(await fsp.readFile(server500.stateFile, 'utf8'));
      assert.equal(onDisk.state.blank.days['2026-12-20'].sessions[0].id, 'qa-fail-500');
      await sleep(350);
      const health = await jsonFetch(`${server500.base}/api/health`);
      assert.equal(health.status, 200);
      assert.equal(health.data.hasWorkoutWebhook, true);
      assert.ok(!server500.getLogs().includes(failingMock.url), 'error logs must not leak URL');
      assert.ok(!server500.getLogs().includes(failingMock.secretToken), 'error logs must not leak secret');
      let sentContains = false;
      try {
        const sent = JSON.parse(await fsp.readFile(server500.sentFile, 'utf8'));
        sentContains = Array.isArray(sent.sessionIds) && sent.sessionIds.includes('qa-fail-500');
      } catch {}
      assert.equal(sentContains, false, 'failed delivery should not be recorded as sent');
      pass('7a. mock 500: /api/state 200 and full persistence, no URL in logs');
    } finally {
      await server500.stop();
      await failingMock.close();
    }

    const closedPort = await freePort();
    const refusedUrl = `http://127.0.0.1:${closedPort}/closed-${crypto.randomBytes(8).toString('hex')}`;
    const serverRefused = await startServer({
      dataDir: await makeDataDir(),
      webhookUrl: refusedUrl,
    });
    try {
      const state = makeState({
        '2026-12-20': dayRecord([makePushTrainingSession('qa-fail-refused')]),
      });
      const started = Date.now();
      const saved = await postState(serverRefused, state, { mutationId: 'qa-fail-refused' });
      const elapsed = Date.now() - started;
      assert.equal(saved.status, 200);
      assert.equal(saved.data.ok, true);
      assert.ok(elapsed < 3000, 'POST /api/state should not block on webhook network failure');
      const onDisk = JSON.parse(await fsp.readFile(serverRefused.stateFile, 'utf8'));
      assert.equal(onDisk.state.blank.days['2026-12-20'].sessions[0].id, 'qa-fail-refused');
      await sleep(500);
      const health = await jsonFetch(`${serverRefused.base}/api/health`);
      assert.equal(health.status, 200);
      assert.ok(!serverRefused.getLogs().includes(refusedUrl), 'error logs must not leak refused URL');
      assert.ok(!serverRefused.getLogs().includes('/closed-'), 'error logs must not leak closed path');
      pass('7b. connection refused: /api/state 200 non-blocking and persisted');
    } finally {
      await serverRefused.stop();
    }
  }

  // ---------------------------------------------------------------------------
  // Extra: burst import protection (>3 new completed sessions in one sync).
  // ---------------------------------------------------------------------------
  {
    const burstMock = await startMockWebhook();
    const server = await startServer({
      dataDir: await makeDataDir(),
      webhookUrl: burstMock.url,
    });
    try {
      const baseMs = 1797000000000;
      const days = {};
      const ids = [];
      for (let i = 0; i < 7; i++) {
        const dayKey = `2026-11-${String(10 + i).padStart(2, '0')}`;
        const sessionId = `qa-burst-${i + 1}`;
        ids.push(sessionId);
        days[dayKey] = dayRecord([
          makePushTrainingSession(sessionId, {
            completedAt: baseMs + i * 86400000,
            startedAt: baseMs + i * 86400000 - 1800000,
            durationSeconds: 1800,
            backfill: true,
          }),
        ]);
      }
      const saved = await postState(server, makeState(days), { mutationId: 'qa-burst-import' });
      assert.equal(saved.status, 200);
      await waitFor(() => burstMock.requests.length >= 1, 'burst protected webhook');
      await sleep(500);
      assert.equal(burstMock.requests.length, 1, 'burst import must send at most one webhook');
      const payload = burstMock.requests[0].body;
      assert.equal(payload.sessionId, 'qa-burst-7', 'burst should trigger newest session only');
      assert.equal(payload.isBackfill, true);
      assert.equal(payload.dayKey, '2026-11-16');
      pass('extra. >3 new sessions in one sync triggers only newest 1 (no storm)');
    } finally {
      await server.stop();
      await burstMock.close();
    }
  }

  // ---------------------------------------------------------------------------
  // Extra: dedupe record keeps at most latest 200 session ids.
  // ---------------------------------------------------------------------------
  {
    const trimMock = await startMockWebhook();
    const trimDataDir = await makeDataDir();
    await fsp.mkdir(trimDataDir, { recursive: true });
    const seedIds = Array.from({ length: 200 }, (_, i) => `old-${String(i).padStart(3, '0')}`);
    await fsp.writeFile(
      path.join(trimDataDir, 'workout-webhook-sent.json'),
      `${JSON.stringify({ version: 1, sessionIds: seedIds }, null, 2)}\n`,
      'utf8'
    );
    const server = await startServer({ dataDir: trimDataDir, webhookUrl: trimMock.url });
    try {
      const state = makeState({
        '2026-12-20': dayRecord([makePushTrainingSession('qa-trim-new')]),
      });
      assert.equal((await postState(server, state, { mutationId: 'qa-trim' })).status, 200);
      await waitFor(() => trimMock.requests.length >= 1, 'trim mock received');
      await waitFor(async () => {
        try {
          const parsed = JSON.parse(await fsp.readFile(server.sentFile, 'utf8'));
          return Array.isArray(parsed.sessionIds) && parsed.sessionIds.includes('qa-trim-new');
        } catch {
          return false;
        }
      }, 'trim dedupe file updated');
      const sent = JSON.parse(await fsp.readFile(server.sentFile, 'utf8'));
      assert.equal(sent.sessionIds.length, 200);
      assert.equal(sent.sessionIds.includes('old-000'), false);
      assert.equal(sent.sessionIds.includes('old-001'), true);
      assert.equal(sent.sessionIds[sent.sessionIds.length - 1], 'qa-trim-new');
      pass('extra. dedupe record retains latest 200 session ids');
    } finally {
      await server.stop();
      await trimMock.close();
    }
  }

  console.log(`ALL PASS (${passed} scenarios)`);
} finally {
  if (mock) await mock.close().catch(() => {});
  for (const root of tmpRoots) {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

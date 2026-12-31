import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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
    } catch (err) { lastErr = err; }
    await sleep(100);
  }
  throw new Error('Timed out waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''));
}

function readEnvKey(envFile) {
  const text = fs.readFileSync(envFile, 'utf8');
  const line = text.split(/\r?\n/).find(l => /^\s*SYNC_ACCESS_KEY\s*=/.test(l));
  assert.ok(line, 'SYNC_ACCESS_KEY missing from temp server env');
  return line.slice(line.indexOf('=') + 1).trim();
}

async function jsonFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

export async function withServer(test) {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fitness-v24-qa-'));
  const dataDir = path.join(tmpRoot, 'private');
  const envFile = path.join(dataDir, 'server.env');
  let server = null;
  try {
    await fsp.mkdir(dataDir, { recursive: true });
    const serverPort = await freePort();
    const base = `http://127.0.0.1:${serverPort}`;
    server = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.mjs')], {
      cwd: repoRoot,
      env: {
        ...process.env, ORCA_WEBHOOK_URL: '', SYNC_ACCESS_KEY: '',
        HOST: '127.0.0.1',
        PORT: String(serverPort),
        DATA_DIR: dataDir,
        ENV_FILE: envFile,
        SNAPSHOT_SOURCE_FILE: path.join(dataDir, 'sync-state.json'),
        DESKTOP_SANDBOX_DIR: path.join(dataDir, 'desktop-sandbox')
      },
      stdio: 'ignore', windowsHide: true
    });
    await waitFor(async () => {
      try { const r = await fetch(`${base}/api/health`); return r.ok; } catch { return false; }
    }, 'temp server health', 15000);
    const prodKey = readEnvKey(envFile);

    return await test(base, prodKey);
  } finally {
    server?.kill();
    await fsp.rm(tmpRoot,{recursive:true,force:true,maxRetries:5});
  }
}
export { freePort, waitFor, sleep };

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
 const shapeGuard = name => fs.readFileSync(path.join(repoRoot,name),'utf8').match(/function validJournal\(state\)\{[\s\S]*?\n\}/)[0];
 assert.equal(shapeGuard('preview/index.html'),shapeGuard('server/server.mjs'));
 await withServer(async (base,key)=>{
  const headers={'Content-Type':'application/json','X-Access-Key':key};
  const read=async()=> (await jsonFetch(base+'/api/state',{headers})).data;
  const post=state=>jsonFetch(base+'/api/state',{method:'POST',headers,body:JSON.stringify({state})});
  const good={blank:{days:{},plans:[[],[],[],[]],extension:{future:[1]}}};
  assert.equal((await post(good)).status,200);
  const before=await read();
  for(const space of [{days:[]},{days:null},{plans:{}},{plans:[{}]},{days:{x:{sessions:{}}}},
   {days:{x:{sessions:[{sets:{}}]}}},{days:{x:{sessions:[{sets:[null]}]}}},{draft:{ex:[],entries:{a:1},inputs:{}}}]){
   for(const invalid of [space,{blank:space}]){
    assert.equal((await post(invalid)).status,400);
    assert.deepEqual(await read(),before);
   }
  }
  assert.deepEqual(before.state,good);
  console.log('PASS nested structures, revision stability and extension compatibility');
 });
}

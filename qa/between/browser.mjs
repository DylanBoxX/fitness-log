import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const evidenceDir = process.env.BETWEEN_EVIDENCE_DIR || path.join(repoRoot, '.tools', 'qa', 'between-evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

const edgeCandidates = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
].filter(Boolean);
const browserPath = edgeCandidates.find(p => fs.existsSync(p));
assert.ok(browserPath, 'No Chromium browser (Edge/Chrome) found; set EDGE_PATH');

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

function startStaticServer() {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png'
  };
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'preview/index.html';
      else if (rel.endsWith('/')) rel += 'index.html';
      const filePath = path.resolve(repoRoot, rel);
      if (!filePath.startsWith(path.resolve(repoRoot))) {
        res.writeHead(403); res.end('forbidden'); return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      const body = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': types[path.extname(filePath)] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      });
      res.end(body);
    } catch (err) {
      res.writeHead(500); res.end(String(err && err.message || err));
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', event => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method) for (const fn of this.handlers.get(msg.method) || []) fn(msg.params);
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
  close() { try { this.ws.close(); } catch {} }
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

async function main() {
  const httpServer = await startStaticServer();
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitness-between-rest-edge-'));
  const browser = spawn(browserPath, [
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
    'about:blank'
  ], { stdio: 'ignore' });
  let cdp;
  const pageErrors = [];
  try {
    const version = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      return res.ok ? res.json() : null;
    }, 'browser debug endpoint', 20000);
    assert.ok(version.webSocketDebuggerUrl);
    const list = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const pages = await res.json();
      return pages.find(p => p.type === 'page');
    }, 'browser page target', 10000);
    cdp = await CDP.connect(list.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Runtime.addBinding', { name: '__qaNoop' }).catch(() => {});
    cdp.on('Runtime.exceptionThrown', p => {
      pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'error');
    });
    cdp.send('Runtime.evaluate', { expression: "window.addEventListener('error',e=>console.error(String(e.message||e.error)));true" }).catch(() => {});

    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l'
    });
    const setViewport = async (width, height) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 2, mobile: true, screenWidth: width, screenHeight: height
      });
      await sleep(140);
    };
    const evalJS = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) {
        const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed';
        throw new Error(desc + '\n' + expression.slice(0, 300));
      }
      return res.result.value;
    };
    const waitBoot = () => waitFor(async () => {
      try {
        return await evalJS(`document.readyState==='complete' && typeof newDraft==='function' && typeof handle==='function' && typeof train==='function'`);
      } catch { return false; }
    }, 'app boot', 15000);
    const screenshot = async (filename) => {
      await evalJS(`window.scrollTo(0,0);true`);
      await sleep(80);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const buf = Buffer.from(shot.data, 'base64');
      fs.writeFileSync(path.join(evidenceDir, filename), buf);
      return buf.length;
    };
    const setOffline = async (offline) => {
      await cdp.send('Network.emulateNetworkConditions', {
        offline,
        latency: 0,
        downloadThroughput: offline ? 0 : -1,
        uploadThroughput: offline ? 0 : -1
      });
    };

    const seedBetween = async (rests, counts) => {
      const payload = JSON.stringify({ rests, counts });
      const state = JSON.parse(await evalJS(`(()=>{
        const cfg=${payload};
        db.mode='blank';
        db.blank=normalizeSpace(null,false);
        db.demo=null;
        db.guided=true;
        db.realStarted=true;
        let rows=S().plans[0].slice(0,3).map(r=>r.slice());
        cfg.counts.forEach((n,i)=>rows[i][2]=n);
        rows.forEach((row,i)=>{let p=preferences(row[4]);p.seconds=cfg.rests[i];p.warmupSeconds=cfg.rests[i]-10});
        S().plans[0]=rows;
        saveLocalOnly();
        newDraft(0,today(),false);
        handle('skipWarmup');
        function log(w){
          let d=S().draft,row=d.ex[currentIndex(d)],rs=ensureSetRows(d,row),r=rs[activeRowIndex(d,row)];
          r.w=w;r.r=8;r.touched=true;syncDraftInput(d,row,r);lock=0;handle('log');
        }
        log(45);
        handle('skip');
        log(45);
        let d=S().draft;
        return JSON.stringify({
          page,slotA:d.ex[0][5],slotB:d.ex[1][5],slotC:d.ex[2][5],
          nextName:d.ex[1][0],deadline:d.deadline,kind:d.restKind,current:d.currentSlot,
          title:document.querySelector('.trainExTitle')?.textContent||'',
          doneChips:document.querySelectorAll('.setChip.isDone').length,
          bodyText:document.body.innerText
        });
      })()`));
      return state;
    };

    await setViewport(390, 844);
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpServer.port}/preview/index.html?preview=private` });
    await waitBoot();

    // Live in-workout between-exercise rest: visible clock progresses while screen stays on.
    let state = await seedBetween([60, 90, 120], [2, 3, 2]);
    assert.equal(state.page, 'train');
    assert.equal(state.kind, 'exercise');
    assert.equal(state.current, state.slotA);
    assert.equal(state.title, '杠铃卧推');
    assert.equal(state.doneChips, 2, 'bottom completed set chips remain visible during between rest');
    assert.ok(state.bodyText.includes('动作间休息'));
    assert.ok(state.bodyText.includes('接下来'));
    assert.ok(state.bodyText.includes('上斜哑铃卧推'));
    assert.ok(state.bodyText.includes('下一动作'));
    const firstTick = JSON.parse(await evalJS(`JSON.stringify({
      clock:document.querySelector('#clock')?.textContent||'',
      progress:Number(document.querySelector('#restProgress')?.value||0),
      deadline:S().draft.deadline,kind:S().draft.restKind,
      hero:document.querySelector('.restHero')?.innerText||''
    })`));
    assert.equal(firstTick.kind, 'exercise');
    assert.ok(firstTick.hero.includes('动作间休息'));
    assert.match(firstTick.clock, /^\d{2}:\d{2}$/);
    await sleep(1250);
    const secondTick = JSON.parse(await evalJS(`JSON.stringify({
      clock:document.querySelector('#clock')?.textContent||'',
      deadline:S().draft.deadline,kind:S().draft.restKind,
      hero:document.querySelector('.restHero')?.innerText||''
    })`));
    assert.equal(secondTick.deadline, firstTick.deadline, 'visible countdown uses the same absolute deadline');
    assert.equal(secondTick.kind, 'exercise');
    assert.notEqual(secondTick.clock, firstTick.clock, 'visible clock ticks down without interaction');
    console.log(`ok - live between-rest clock ticks on screen (${firstTick.clock} -> ${secondTick.clock})`);
    await waitFor(() => evalJS(`!document.querySelector('.toast')`), 'toast clear', 4000);

    // Geometry and screenshots at 320/360/390 widths.
    const viewports = [[320, 568], [360, 800], [390, 844]];
    for (const [width, height] of viewports) {
      await setViewport(width, height);
      await evalJS(`S().draft.deadline=Date.now()+60000;save();render();true`);
      await sleep(180);
      const geo = JSON.parse(await evalJS(`(()=>{
        const rect=s=>{const el=document.querySelector(s);if(!el)return null;const b=el.getBoundingClientRect();return {left:b.left,right:b.right,top:b.top,bottom:b.bottom,width:b.width,height:b.height}};
        const inView=r=>!!r&&r.width>0&&r.height>0&&r.left>=-0.5&&r.right<=window.innerWidth+0.5;
        const hero=rect('.restHero'),clock=rect('.restBigClock'),eyebrow=rect('.restEyebrow'),next=rect('.restNextUp'),
          controls=rect('.restControlRow'),skip=rect('.restCtrlBtn.skipBtn'),cta=rect('.trainCtaBar'),preview=rect('.trainRestPreviewBtn'),
          rail=rect('.setRail');
        return JSON.stringify({
          innerWidth:window.innerWidth,innerHeight:window.innerHeight,scrollWidth:document.documentElement.scrollWidth,scrollHeight:document.documentElement.scrollHeight,
          hero,clock,eyebrow,next,controls,skip,cta,preview,rail,
          eyebrowText:document.querySelector('.restEyebrow')?.innerText||'',
          nextText:document.querySelector('.restNextUp')?.innerText||'',
          clockText:document.querySelector('#clock')?.textContent||'',
          previewText:document.querySelector('.trainRestPreviewBtn')?.innerText||'',
          doneChips:document.querySelectorAll('.setChip.isDone').length,
          inView:{hero:inView(hero),clock:inView(clock),eyebrow:inView(eyebrow),next:inView(next),controls:inView(controls),skip:inView(skip),preview:inView(preview)},
          skipAboveCta:!!skip&&!!cta&&skip.bottom<=cta.top+0.5,
          previewAboveCta:!!preview&&!!cta&&preview.top>=cta.top-0.5&&preview.bottom<=window.innerHeight+0.5
        });
      })()`));
      assert.equal(geo.innerWidth, width);
      assert.ok(geo.scrollWidth <= width, `no horizontal overflow at ${width}`);
      assert.ok(geo.inView.hero && geo.inView.clock && geo.inView.eyebrow && geo.inView.next && geo.inView.controls && geo.inView.skip && geo.inView.preview,
        `hero/controls/preview inside viewport at ${width}x${height}: ${JSON.stringify(geo)}`);
      assert.ok(geo.skipAboveCta, `skip control not covered by fixed bottom bar at ${width}x${height}`);
      assert.ok(geo.previewAboveCta, `bottom preview button visible above viewport bottom at ${width}x${height}`);
      assert.ok(geo.skip.height >= 44 && geo.preview.height >= 44, `touch targets usable at ${width}`);
      assert.ok(geo.eyebrowText.includes('动作间休息'), `eyebrow label at ${width}`);
      assert.ok(geo.nextText.includes('上斜哑铃卧推'), `next exercise hint at ${width}`);
      assert.ok(geo.previewText.includes('下一动作') && geo.previewText.includes('×'), `bottom preview shows next action load at ${width}`);
      assert.match(geo.clockText, /^\d{2}:\d{2}$/);
      assert.equal(geo.doneChips, 2, `bottom completed chips intact at ${width}`);
      const bytes = await screenshot(`between-${width}x${height}.png`);
      assert.ok(bytes > 1000);
      console.log(`ok - ${width}x${height} between-rest layout, screenshot ${bytes} bytes`);
    }

    // Skip from the main rest control continues to the next exercise.
    await setViewport(390, 844);
    state = await seedBetween([60, 90, 120], [2, 3, 2]);
    await evalJS(`document.querySelector('.restCtrlBtn.skipBtn').click();true`);
    await sleep(180);
    const afterSkip = JSON.parse(await evalJS(`JSON.stringify((()=>{let d=S().draft,set=d.entries[${JSON.stringify(state.slotA)}].at(-1);return {current:d.currentSlot,slotB:${JSON.stringify(state.slotB)},kind:d.restKind||null,deadline:d.deadline,title:document.querySelector('.trainExTitle')?.textContent||'',hasHero:!!document.querySelector('.restHero'),reason:set.rest.reason,chips:document.querySelectorAll('.setChip.isDone').length,body:document.body.innerText}})())`));
    assert.equal(afterSkip.current, afterSkip.slotB);
    assert.equal(afterSkip.kind, null);
    assert.equal(afterSkip.deadline, 0);
    assert.equal(afterSkip.title, '上斜哑铃卧推');
    assert.equal(afterSkip.hasHero, false);
    assert.equal(afterSkip.reason, 'skip');
    assert.equal(afterSkip.chips, 0, 'next exercise starts with its own pending sets');
    assert.ok(!afterSkip.body.includes('动作间休息'));
    console.log('ok - browser skip continues to next exercise without duplicate timer');

    // Collapse to floating rest pill: still labeled between-exercise rest, bottom completed sets stay visible.
    await setViewport(320, 568);
    state = await seedBetween([60, 90, 120], [2, 3, 2]);
    await evalJS(`document.querySelector('.trainRestPreviewBtn').click();true`);
    await sleep(160);
    const collapsed = JSON.parse(await evalJS(`(()=>{
      const bar=document.querySelector('.floatRestBar');const skip=document.querySelector('.floatRestSkip');const b=skip?.getBoundingClientRect();
      return JSON.stringify({hasHero:!!document.querySelector('.restHero'),hasBar:!!bar,barText:bar?.innerText||'',skipInView:!!b&&b.left>=0&&b.right<=window.innerWidth&&b.height>=38,
        doneChips:document.querySelectorAll('.setChip.isDone').length,doneChipTexts:[...document.querySelectorAll('.setChip.isDone')].map(x=>x.innerText),
        kind:S().draft.restKind,current:S().draft.currentSlot});
    })()`));
    assert.equal(collapsed.hasHero, false);
    assert.equal(collapsed.hasBar, true);
    assert.ok(collapsed.barText.includes('动作间休息'));
    assert.ok(collapsed.barText.includes('杠铃卧推 已完成'));
    assert.equal(collapsed.skipInView, true);
    assert.equal(collapsed.doneChips, 2);
    assert.equal(collapsed.kind, 'exercise');
    assert.equal(collapsed.current, state.slotA);
    await screenshot('between-320x568-collapsed.png');
    await evalJS(`document.querySelector('.floatRestSkip').click();true`);
    await sleep(160);
    const collapsedSkip = JSON.parse(await evalJS(`(()=>{let d=S().draft;return JSON.stringify({current:d.currentSlot,slotB:${JSON.stringify(state.slotB)},kind:d.restKind||null,deadline:d.deadline,hasBar:!!document.querySelector('.floatRestBar')})})()`));
    assert.equal(collapsedSkip.current, collapsedSkip.slotB);
    assert.equal(collapsedSkip.kind, null);
    assert.equal(collapsedSkip.deadline, 0);
    assert.equal(collapsedSkip.hasBar, false);
    console.log('ok - collapsed floating rest keeps label, skip, and bottom completed chips');

    // Real 5-second natural countdown auto-continues to next exercise while screen stays on.
    state = await seedBetween([5, 90, 120], [2, 3, 2]);
    const naturalStart = JSON.parse(await evalJS(`JSON.stringify({deadline:S().draft.deadline,kind:S().draft.restKind,current:S().draft.currentSlot,clock:document.querySelector('#clock')?.textContent||''})`));
    assert.equal(naturalStart.kind, 'exercise');
    await sleep(1200);
    const naturalMid = JSON.parse(await evalJS(`JSON.stringify({deadline:S().draft.deadline,kind:S().draft.restKind||null,current:S().draft.currentSlot,clock:document.querySelector('#clock')?.textContent||'',hero:!!document.querySelector('.restHero')})`));
    assert.equal(naturalMid.deadline, naturalStart.deadline);
    assert.equal(naturalMid.kind, 'exercise');
    assert.equal(naturalMid.current, state.slotA);
    assert.notEqual(naturalMid.clock, naturalStart.clock);
    await waitFor(() => evalJS(`(()=>{let d=S().draft;return d.currentSlot===${JSON.stringify(state.slotB)}&&!d.deadline})()`), 'natural countdown auto-advance', 9000);
    const naturalEnd = JSON.parse(await evalJS(`(()=>{let d=S().draft,set=d.entries[${JSON.stringify(state.slotA)}].at(-1);return JSON.stringify({current:d.currentSlot,slotB:${JSON.stringify(state.slotB)},kind:d.restKind||null,deadline:d.deadline,reason:set.rest.reason,actual:set.rest.actualSeconds,title:document.querySelector('.trainExTitle')?.textContent||'',hasHero:!!document.querySelector('.restHero'),body:document.body.innerText})})()`));
    assert.equal(naturalEnd.current, naturalEnd.slotB);
    assert.equal(naturalEnd.kind, null);
    assert.equal(naturalEnd.deadline, 0);
    assert.equal(naturalEnd.reason, 'natural');
    assert.ok(naturalEnd.actual >= 4);
    assert.equal(naturalEnd.title, '上斜哑铃卧推');
    assert.equal(naturalEnd.hasHero, false);
    assert.ok(!naturalEnd.body.includes('动作间休息'));
    console.log(`ok - 5s live countdown naturally advances (${naturalStart.clock} -> ${naturalMid.clock} -> next exercise, rest ${naturalEnd.actual}s)`);

    // Offline reopen: service worker cached shell, same persisted deadline and between-rest state.
    state = await seedBetween([60, 90, 120], [2, 3, 2]);
    await waitFor(() => evalJS(`Promise.race([navigator.serviceWorker.ready.then(reg=>!!(reg.active&&navigator.serviceWorker.controller)).catch(()=>false),new Promise(r=>setTimeout(()=>r(false),4000))])`), 'service worker control', 15000);
    const beforeOffline = JSON.parse(await evalJS(`JSON.stringify({deadline:S().draft.deadline,kind:S().draft.restKind,current:S().draft.currentSlot,slotA:${JSON.stringify(state.slotA)}})`));
    await setOffline(true);
    await cdp.send('Page.reload', { ignoreCache: false });
    await waitBoot();
    await waitFor(() => evalJS(`!!document.querySelector('.restHero')||S().draft.currentSlot===${JSON.stringify(state.slotB)}`), 'offline app state', 15000);
    const offline = JSON.parse(await evalJS(`(()=>{let d=S().draft;const clock=document.querySelector('#clock')?.textContent||'';return JSON.stringify({online:navigator.onLine,kind:d.restKind||null,deadline:d.deadline,current:d.currentSlot,page,hero:document.querySelector('.restHero')?.innerText||'',clock,body:document.body.innerText})})()`));
    assert.equal(offline.online, false);
    assert.equal(offline.kind, 'exercise');
    assert.equal(offline.current, beforeOffline.slotA);
    assert.equal(offline.deadline, beforeOffline.deadline, 'offline reopen keeps the same absolute deadline');
    assert.ok(offline.hero.includes('动作间休息'));
    assert.ok(offline.hero.includes('接下来'));
    assert.match(offline.clock, /^\d{2}:\d{2}$/);
    await screenshot('between-390x844-offline-reopen.png');
    await setOffline(false);
    console.log('ok - offline reopen restores same between-rest deadline and UI');

    assert.deepEqual(pageErrors, [], 'no page errors');
    console.log('\nAll real-browser between-exercise rest checks passed. Evidence: ' + evidenceDir);
  } finally {
    if (cdp) cdp.close();
    try { browser.kill(); } catch {}
    httpServer.server.close();
    await sleep(200);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch(err => {
  console.error(err && err.stack || err);
  process.exit(1);
});

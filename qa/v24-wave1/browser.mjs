import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { withServer, freePort, waitFor, sleep } from './run.mjs';
const edgeCandidates = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
].filter(Boolean);
const browserPath = edgeCandidates.find(p => fs.existsSync(p));
assert.ok(browserPath, 'No Chromium browser (Edge/Chrome) found; set EDGE_PATH');

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', event => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (!msg.id) return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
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
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch {} }
}


await withServer(async (base,key)=>{
 const profileDir=await fsp.mkdtemp(path.join(os.tmpdir(),'wave1-browser-'));
 let browser,cdp,peer;
 try{
  const debugPort = await freePort();
  browser = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profileDir, 'about:blank'
  ], { stdio: 'ignore', windowsHide: true });
  await waitFor(async () => {
    try { const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`); return r.ok; } catch { return false; }
  }, 'browser debug endpoint', 20000);
  const target = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    return (await r.json()).find(p => p.type === 'page');
  }, 'browser page target', 10000);
  cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:profileDir});
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l'
  });
  const setViewport = async (width, height) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true, screenWidth: width, screenHeight: height });
    await sleep(140);
  };
  await setViewport(390, 844);
  const pageErrors = [];
  cdp.ws.addEventListener('message', event => {
    const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
    if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'page error');
  });
  const evalJS = async expression => {
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed') + '\n' + expression.slice(0, 260));
    return res.result.value;
  };
  const waitExpr = (expr, label, timeoutMs = 15000) => waitFor(async () => {
    try { return await evalJS(expr); } catch { return false; }
  }, label, timeoutMs);

 let url=base+'/preview/index.html?preview=private&mobile=1';
 const navigate=async()=>{
  const marker=await evalJS('performance.timeOrigin');
  await cdp.send('Page.navigate',{url});
  await waitExpr("performance.timeOrigin!=="+marker+"&&document.readyState==='complete'&&typeof handle==='function'",'app ready');
 };
 await navigate();
 const check=async(label,expr)=>{
  const result=await evalJS(' (async()=>{'+expr+'})()');
  assert.equal(result,true,label+': '+JSON.stringify(result));console.log('PASS',label);
 };
 const seed=`
  $('#dlg').close();db.mode='blank';db.guided=true;db.realStarted=true;
  db.blank=normalizeSpace(null,false);db.demo=null;qbState=null;
  const sp=S(),id='barbell_bench_press',date=today();
  sp.plans[0]=[['卧推','胸',3,8,id,'bench']];
  const make=(key,w)=>({id:key,exerciseId:id,name:'卧推',mode:'raw',w,r:8,loggedAt:Date.now()-1000});
  const start=()=>{newDraft(0,date,false);handle('skipWarmup');return S().draft};
  const type=(el,v)=>{el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}))};
 `;
 await check('three entry points, validation and 20 unit round trips',seed+`
  const d=start(),row=d.ex[0],p=preferences(id),cur=ensureSetRows(d,row)[activeRowIndex(d,row)];
  for(const n of [.25,40,1000,51.25]){
   handle('quickNum','w');type($('#quickNumInput'),n);commitQuickNum();
   for(let i=0;i<20;i++){
    p.unit='lb';p.unitExplicit=true;applyModeToSetRows(d,row,p,'raw');
    if(rowValuesFor(row,cur).values?.w!==n)return [n,cur];
    p.unit='kg';applyModeToSetRows(d,row,p,'raw');
   }
   if(cur.w!==n)return cur;
  }
  for(const [field,v] of [['w',''],['w',51.251],['w',1001],['r',0],['r',1.5]]){
   openQuickNumSheet(field);type($('#quickNumInput'),v);commitQuickNum();
   if(!$('#dlg').open||!$('#quickNumInput').validationMessage)return [field,v];
   $('#dlg').close();
  }
  sp.draft=null;openQuickBackfillSheet(date,0);
  const w=$('[data-qb-field=w]'),r=$('[data-qb-field=r]');
  type(w,'51.25');type(r,'0');saveQuickBackfill();
  if(!qbState||!r.validationMessage)return 'zero reps';
  type(r,'9');saveQuickBackfill();const s=sessions(date)[0];
  if(s.sets[0].w!==51.25||s.sets[0].r!==9)return s;
  selected=date;go('history');openEditHistorySet(date,s.id,0);
  for(const [field,v] of [['#histEditR','0'],['#histEditW',''],['#histEditW','0.001']]){
   type($(field),v);$('#histSetForm').requestSubmit();
   if(!$(field)?.validationMessage||s.sets[0].w!==51.25||s.sets[0].r!==9)return field;
   type($(field),field==='#histEditR'?9:51.25);
  }
  type($('#histEditR'),'10');$('#histSetForm').requestSubmit();
  return s.sets[0].r===10&&s.sets[0].w===51.25;
 `);
 await check('plate scope, units, calendar boundaries, untimed poster and pin limits',seed+`
  const first=make('heaviest',80),lighter=make('recent',60);
  rec(day(-5)).sessions.push({id:'max',kind:0,sets:[first]});
  rec(day(-4)).sessions.push({id:'recent',kind:0,sets:[lighter]});
  const goal=computeTodayPrHighlight(0,sp.plans[0],{rows:[lighter]});
  if(!goal.includes('82.5 kg'))return goal;
  const plate='leg_press_plate',pin='selector_lat_pulldown';
  sp.plans[0]=[['腿举','腿',1,8,plate,'leg']];
  sp.preferences[plate]={mode:'plateSide',modeExplicit:true,plateScope:'total',plateUnit:'lb'};
  rec(day(-3)).sessions.push({id:'p',kind:0,sets:[{...make('old',15),exerciseId:plate,mode:'plateSide',plateScope:'perSide',side:'both'}]});
  openQuickBackfillSheet(day(-1),0);let it=qbState.items[0];
  if(it.plateScope!=='perSide'||!$('#quickBackfillSheet').textContent.includes('单侧'))return it;
  for(let i=0;i<20;i++){
   handle('qbScope','0');if(it.w!==30||it.plateScope!=='total')return it;
   handle('qbUnit','0');handle('qbScope','0');handle('qbUnit','0');
  }
  saveQuickBackfill();
  const past=sessions(day(-1))[0];
  if(sessionDurationSeconds({...past,durationSeconds:90})!==0)return 'legacy estimate';
  if(past.sets[0].w!==15||past.sets[0].plateScope!=='perSide'||day(0,new Date(past.completedAt))!==day(-1))return past;
  const now=Date.now;
  try{
   for(const time of ['00:01','11:59','23:59']){
    Date.now=()=>new Date(date+'T'+time).getTime();
    openQuickBackfillSheet(date,0);type($('[data-qb-field=w]'),40+sessions(date).length);saveQuickBackfill();const sess=sessions(date).at(-1);
    if(sess.sets[0].pr!=='weight'||reportTotals(date,date).sets!==sessions(date).length||!trendCandidateItems().some(x=>x.id===plate)||!completed(sess)||sess.completedAt>Date.now()||!recordedRows(date).includes(sess.sets[0])||
     sess.durationSeconds!==null||buildShareCardV2Data(sess,date,'').cols[1][1]!=='—')return [time,sess];
   }
  }finally{Date.now=now}
  sp.plans[1]=[['下拉','背',1,10,pin,'pull']];
  sp.preferences[pin]={mode:'pin',modeExplicit:true,level:19};
  openQuickBackfillSheet(date,1);const el=$('[data-qb-field=w]');type(el,'20');saveQuickBackfill();
  if(!qbState||!el.validationMessage)return 'invalid pin';
  type(el,'19');saveQuickBackfill();
  const ref={rows:[{...make('lighter',65),exerciseId:pin,pin:{level:10,kg:65}}]};
  const highlight=computeTodayPrHighlight(1,sp.plans[1],ref);
  return highlight.includes('19 档')&&!highlight.includes('可冲')||highlight;
 `);
 await check('history replay, whole session undo, tombstones and PR',seed+`
  rec(day(-1)).sessions.push({id:'base',kind:0,sets:[make('old',30)]});
  rec(date).sessions.push({id:'a',kind:0,sets:[make('one',40),make('two',45),make('three',60)]},
   {id:'b',kind:0,sets:[make('four',55)]});
  selected=date;go('history');
  const cmd=document.querySelectorAll('.historySetSwipe .swipeDelBtn')[1].dataset.v.split('|');
  for(let i=0;i<10;i++)executeUnifiedSwipeRemove(...cmd);
  if(sessions(date)[0].sets.map(s=>s.id).join()!=='one,three')return cmd;
  executeUnifiedSwipeRemove('historySession',date+'::a');
  if(sessions(date)[0].sets[0].pr!=='weight')return 'missing PR';
  undoHistorySetDelete();
  return sessions(date).length===2&&!sessions(date)[1].sets[0].pr&&!sp.deletedSessionIds?.length;
 `);
 await check('draft backups, 1–20 sets, overwrite, legacy import and secrets',seed+`
  const d=start();localStorage.setItem(SYNC_KEY_STORAGE,'qa-only-secret');
  for(let i=1;i<=20;i++){
   d.entries.bench.push(make('d'+i,30));
   sp.settings.syncKey='qa-only-secret';const backup=buildBackupPayload();
   if(JSON.stringify(backup).includes('qa-only-secret')||analyzeImportPayload(backup).stats.draftSets!==i)return i;
   openImportPreview({days:{}});applyPendingImport('overwrite');$('#dlg').close();
   if(draftLoggedSetCount(sp.draft)!==i)return 'lost '+i;
   sp.draft=null;openImportPreview(backup);applyPendingImport('merge');$('#dlg').close();
   if(draftLoggedSetCount(sp.draft)!==i)return 'import '+i;
   sp.draft=d;
  }
  openExportPreview('json');
  if(!$('#dlg').textContent.includes('20 组')||pendingExport.text.includes('qa-only-secret'))return 'export';
  $('#dlg').close();
  const backup=buildBackupPayload();backup.data.draft.startedAt-=50000;
  openImportPreview(backup);
  if(!$('#dlg').textContent.includes('20 组'))return 'preview';
  applyPendingImport('overwrite');$('#dlg').close();
  if(!sp.draftConflicts?.length)return 'conflict';
  restoreDraftConflict(0);
  localStorage.removeItem(SYNC_KEY_STORAGE);return draftLoggedSetCount(sp.draft)===20;

 `);
 await check('live removal undo, clear undo, rest classification and final wait',seed+`
  sp.plans[0][0][2]=2;
  sp.plans[0].push(['夹胸','胸',1,10,'cable_chest_fly','fly']);
  const d=start(),log=()=>{lock=0;handle('log')};
  log();
  const first=d.entries.bench[0],firstId=first.id;
  if(first.rest.kind!=='set')return first;
  executeUnifiedSwipeRemove('trainSet',first.rowId);
  const stale=structuredClone(d);
  handle('undoDraftRemoval');
  if(d.entries.bench[0]?.id!==firstId||d.deadline||d.removedEntryIds?.includes(firstId)||
     !mergeDraftState(d,stale,true).entries.bench.length)return 'undo';
  clearExerciseProgressInDraft(d,'bench');handle('undoDraftRemoval');
  if(d.entries.bench[0]?.id!==firstId||d.deadline)return 'clear';
  log();const between=d.entries.bench.at(-1);
  if(between.rest.kind!=='between')return between;
  handle('skip');handle('skipWarmup');log();$('#dlg').close();
  if(!allFormalSetsDone(d)||$('#app').innerText.includes('下一组 ·'))return $('#app').innerText;
  const last=d.entries.fly[0];
  between.rest.actualSeconds=79;between.rest.reason='skip';between.loggedAt=1;
  last.rest.actualSeconds=7;last.rest.reason='skip';last.loggedAt=2;
  const sess={id:'rest',kind:0,sets:[between,last]};
  if(sessionMetrics(sess).avgRestSeconds!==79||shareCardMetrics(sess).avgRestSeconds!==79)return 'average';
  sp.draft=null;rec(date).sessions.push(sess);selected=date;go('history');
  if(!$('#app').innerText.includes('均休 79s'))return 'history';
  sp.days={};handle('restDone');handle('restDone');return sessions(date).length===1;
 `);
 await check('clipboard denial, mixed plate loads, PNG failure and retry',seed+`
  let rejected=0;window.addEventListener('unhandledrejection',()=>rejected++);
  const sess={id:'share',kind:0,sets:[{...make('a',15),plateScope:'perSide'},{...make('b',30),plateScope:'total'}]};
  if(shareCardExerciseList(sess)[0].avgWeight!==null)return 'mixed';
  rec(date).sessions.push(sess);
  Object.defineProperty(navigator,'clipboard',{value:null,configurable:true});
  document.execCommand=()=>false;
  modal('test','<pre id="exportPreviewBox"></pre>');pendingExport={text:'abc'.repeat(3000)};
  await copyPendingExport();
  if($('#exportPreviewBox textarea')?.value!==pendingExport.text||$('#live').textContent.includes('已复制'))return 'clipboard';
  $('#dlg').close();const proto=HTMLCanvasElement.prototype,orig=proto.toBlob;
  proto.toBlob=()=>{throw Error('denied')};
  openShareCard('history',date,sess.id);await refreshShareCardPreview();
  if(!$('[data-a=retryPoster]'))return 'no retry';
  const syncEncode=proto.toDataURL;
  proto.toBlob=undefined;proto.toDataURL=()=>{throw Error('tainted')};
  await refreshShareCardPreview();
  if(!$('.shareTip').textContent.includes('重试'))return 'missing synchronous fallback';
  proto.toDataURL=syncEncode;proto.toBlob=orig;await refreshShareCardPreview();
  return rejected===0&&shareState.dataUrl.startsWith('data:image/png');
 `);
 url=base+'/preview/index.html?mobile=1';
 await navigate();
 assert.equal(await evalJS('storageKey'),'training.journal.v1');
 const perf=await evalJS(`(async()=>{${seed}
  const ids=[id,'incline_dumbbell_press','cable_chest_fly','cable_pushdown'];
  sp.custom=Array.from({length:50},(_,i)=>({id:'custom-'+i,name:'动作'+i,gear:'杠铃',muscle:'胸',mode:'raw'}));
  for(let i=1;i<=300;i++){
   const when=day(-i),t=dateObj(when).getTime();
   const sets=Array.from({length:12},(_,j)=>({...make(i+'-'+j,40),exerciseId:ids[j%4],loggedAt:t+j,
    rest:{plannedSeconds:90,actualSeconds:79,reason:'skip',startedAt:t,endedAt:t+79000}}));
   rec(when).sessions.push({id:'s'+i,kind:0,startedAt:t,completedAt:t+3600000,durationSeconds:3600,sets});
  }
  // Each hot sample starts on a fresh frame. Keep raw times for repeatability.
  const measure=async(fn,n=30)=>{
   const times=[];
   for(let i=-4;i<n;i++){
    await new Promise(requestAnimationFrame);const t=performance.now();fn(i);
    if(i>=0)times.push(performance.now()-t);
   }
   const sorted=times.slice().sort((a,b)=>a-b);
   return {median:sorted[Math.floor(n/2)],p95:sorted[Math.ceil(n*.95)-1],times};
  };
  const bytes=new Blob([JSON.stringify(sp)]).size;
  go('trend');const trendTime=await measure(i=>{trendName=ids[Math.abs(i%4)];render()});
  const merge=await measure(()=>{if(Object.keys(mergeRealSpaces(sp,sp).days).length!==300)throw Error('merge')},5);
  start();const plus=$('[data-a=adjust][data-v="w+"]');plus.focus();
  let big=0;const orig=JSON.stringify;
  JSON.stringify=(...args)=>{const text=orig(...args);if(text?.length>20000)big++;return text};
  const initial=Number($('.heroWeightNum').textContent);
  const adjust=await measure(()=>plus.click());
  if(Number($('.heroWeightNum').textContent)<=initial)throw Error('no increase');
  const minus=$('[data-a=adjust][data-v="w-"]');
  const decrease=await measure(()=>minus.click());JSON.stringify=orig;
  if(Number($('.heroWeightNum').textContent)!==initial)throw Error('weight drift');
  return {bytes,trendTime,adjust,decrease,merge,big,focused:document.activeElement===plus,weight:$('#heroWeightTrigger').innerText};
 })()`);
 console.log(JSON.stringify(perf,(_,v)=>typeof v==='number'?Math.round(v*100)/100:v));
 assert.equal(perf.big,0);assert.equal(perf.focused,true);
 assert.ok(perf.trendTime.p95<32);assert.ok(perf.adjust.p95<=16);assert.ok(perf.decrease.p95<=16);
 await check('quota error and recovery',seed+`
  const original=Storage.prototype.setItem;
  Storage.prototype.setItem=()=>{throw new DOMException('full','QuotaExceededError')};
  const failed=!saveLocalOnly()&&warning.includes('失败');
  Storage.prototype.setItem=original;
  return failed&&saveLocalOnly()&&!warning;
 `);
 await check('late rows respect newer edits, draft removals, history tombstones and PR',seed+`
  const draft=start();
  const first=make('first',40),late=make('late',70),deleted=make('deleted',100);
  late.loggedAt++;draft.entries.bench=[first,late,deleted,make('removed',101)];
  draft.removedEntryIds=['removed'];
  const completedSpace=normalizeSpace(null,false),sid=draftSessionId(draft);
  const done={id:sid,kind:0,startedAt:draft.startedAt,draftStartedAt:draft.startedAt,completedAt:Date.now(),sets:[{...first,w:50,editedAt:Date.now()}]};
  completedSpace.days[date]={sessions:[done]};
  markHistorySetDeleted(completedSpace,sid,deleted.id);
  for(const args of [[completedSpace,sp],[sp,completedSpace]]){
   const merged=mergeRealSpaces(...args),sess=merged.days[date].sessions[0];
   if(merged.draft||sess.sets.map(s=>s.w).join()!=='50,70'||sess.volume!==960||sess.sets[1].pr!=='weight'||!sess.editedAt)return sess;
  }
  return true;
 `);
 const reload=async()=>{
  const marker=await evalJS('performance.timeOrigin');
  await cdp.send('Page.reload');
  await waitExpr("performance.timeOrigin!=="+marker+"&&document.readyState==='complete'&&typeof handle==='function'",'reload');
 };
 const invalidStates=[
  {blank:{plans:[[[]],[],[],[]]}},
  {blank:{plans:[[['bench','chest',{},8,'barbell_bench_press','slot']],[],[],[]]}},
  {blank:{days:{'2027-01-01':{sessions:[{sets:[{id:'s',exerciseId:'barbell_bench_press',name:'卧推',w:{},r:8}]}]}}}}
 ];
 const headers={'Content-Type':'application/json','X-Access-Key':key};
 const state=async()=>await (await fetch(base+'/api/state',{headers})).json();
 const originalState=await state();
 for(const bad of invalidStates){
  const res=await fetch(base+'/api/state',{headers,method:'POST',body:JSON.stringify({state:bad})});
  assert.equal(res.status,400);assert.deepEqual(await state(),originalState);
 }
 for(const text of [...invalidStates.map(x=>JSON.stringify(x)),'{"blank":', '{"blank":{"days":{"bad":{"sessions":{}}}}}', '{"days":{"x":{"sessions":[{"sets":false}]}}}', '{"plans":{}}']){
  await evalJS('localStorage.setItem(storageKey,'+JSON.stringify(text)+')');
  await reload();
  assert.equal(await evalJS("localStorage.getItem(storageKey)"),text);
  assert.equal(await evalJS("!saveLocalOnly()&&$('#app textarea').value===localStorage.getItem(storageKey)"),true);
 }
 console.log('PASS damaged storage stays intact');
 await evalJS('localStorage.removeItem(storageKey)');await reload();
 await evalJS(`(()=>{${seed}saveLocalOnly()})()`);
 const targetB=await (await fetch('http://127.0.0.1:'+debugPort+'/json/new?'+encodeURIComponent(url),{method:'PUT'})).json();
 peer=await CDP.connect(targetB.webSocketDebuggerUrl);
 const other=async expression=>{
  const ret=await peer.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
  if(ret.exceptionDetails)throw Error(ret.exceptionDetails.exception?.description);
  return ret.result.value;
 };
 await waitFor(()=>other("typeof handle==='function'&&peerPresent"),'peer detection');
 const flush="navigator.locks.request(storageKey,()=>true)";
 await Promise.all([evalJS(`(()=>{${seed}rec(date).sessions.push({id:'fromA',kind:0,sets:[make('a',51.25)]});start();lock=0;handle('log');return ${flush}})()`),
  other("rec(day(-1)).sessions.push({id:'fromB',kind:0,sets:[]});save();"+flush)]);
 await other("handle('pick','1');"+flush);
 await reload();
 assert.deepEqual(await evalJS("[sessions(today())[0]?.id,sessions(day(-1))[0]?.id,draftLoggedSetCount(S().draft)]"),['fromA','fromB',1]);
 console.log('PASS simultaneous writes, stale plan change, reload and active draft');
 await other("Object.defineProperty(navigator,'locks',{value:null});true");
 await evalJS("Object.defineProperty(navigator,'locks',{value:null});rec(day(-3)).sessions.push({id:'fallback',kind:0,sets:[]});save();true");
 await other("handle('pick','2');true");
 assert.deepEqual(await other("[sessions(day(-3))[0]?.id,draftLoggedSetCount(S().draft)]"),['fallback',1]);
 console.log('PASS stale write without Web Locks');


 // Run each ordering from an independent journal. Only fixture preparation
 // uses script handles. Exercise and finish commands use Chromium hit testing.
 await peer.send('Page.navigate',{url:'about:blank'});
 await waitFor(()=>other("location.href==='about:blank'"),'peer reset');
 const hit=async (tab,read,sel)=>{
  await tab.send('Page.bringToFront');
  const point=await waitFor(()=>read("(()=>{const el=document.querySelector("+JSON.stringify(sel)+");if(!el||el.disabled||Date.now()<lock)return null;const b=el.getBoundingClientRect(),x=b.x+b.width/2,y=b.y+b.height/2;return el.contains(document.elementFromPoint(x,y))?{x,y}:null})()"),sel);
  for(const type of ['mousePressed','mouseReleased'])await tab.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
  await read(flush);
 };
 const finish=async(tab,read)=>{
  await hit(tab,read,'.trainTopBar [data-a=finish]');
  await hit(tab,read,'#dlg [data-a=done]');
  await waitFor(()=>read("page==='summary'&&!pendingLocalWrite"),'finish saved');
 };
 await peer.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,mobile:true,deviceScaleFactor:1});
 for(const scenario of ['log-first','finish-first','double-finish']){
  await evalJS('localStorage.removeItem(storageKey)');await reload();
  await evalJS('(()=>{'+seed+'newDraft(0,date,false);render();return true})()');
  await hit(cdp,evalJS,'[data-a=skipWarmup]');
  await hit(cdp,evalJS,'.trainPrimaryBtn');
  await hit(cdp,evalJS,'.trainRestPreviewBtn');
  const draft=await evalJS("structuredClone(S().draft)");
  const first=draft.entries.bench[0].id;
  await peer.send('Page.navigate',{url});
  await waitFor(async()=>{try{return await other("document.readyState==='complete'&&typeof S==='function'&&peerPresent&&draftLoggedSetCount(S().draft)===1")}catch{return false}},'same draft');
  if(await other("page==='home'"))await hit(peer,other,'.homeStartBtn');
  assert.equal(await other('S().draft.startedAt'),draft.startedAt);
  if(scenario==='log-first'){
   await hit(cdp,evalJS,'.trainPrimaryBtn');
   assert.equal(await evalJS('draftLoggedSetCount(JSON.parse(localStorage.getItem(storageKey)).blank.draft)'),2);
  }else await finish(cdp,evalJS);
  assert.equal(await other('draftLoggedSetCount(S().draft)'),1);
  if(scenario==='finish-first')await hit(peer,other,'.trainPrimaryBtn');
  else await finish(peer,other);
  await other(flush);await evalJS(flush);
  await reload();
  const result=await evalJS('(()=>{const log=sessions(today()),s=log[0];return {sessions:log.length,sets:s?.sets.map(x=>x.id),draft:S().draft,start:s?.draftStartedAt,volume:s?.volume,expected:s&&sessionMetrics(s).totalVolume}})()');
  assert.equal(result.sessions,1);assert.equal(result.draft,null);
  assert.equal(result.start,draft.startedAt);assert.equal(result.volume,result.expected);
  assert.equal(result.sets[0],first);assert.equal(result.sets.length,scenario==='double-finish'?1:2);
  assert.equal(new Set(result.sets).size,result.sets.length);
  console.log('PASS real clicks + reload',scenario,result.sessions,result.sets.length);
  await peer.send('Page.navigate',{url:'about:blank'});
  await waitFor(async()=>{try{return await other("location.href==='about:blank'")}catch{return false}},'peer reset');
 }
 assert.deepEqual(pageErrors,[]);
 }finally{
  peer?.close();cdp?.close();browser?.kill();
  await sleep(250);
  await fsp.rm(profileDir,{recursive:true,force:true,maxRetries:6,retryDelay:300});
 }
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { withServer, freePort, waitFor, sleep } from '../v24-wave1/run.mjs';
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


await withServer(async base=>{
 const profileDir=await fsp.mkdtemp(path.join(os.tmpdir(),'wave2-browser-'));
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
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true, screenWidth: width, screenHeight: height });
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

 const evidence=new URL('./evidence/',import.meta.url);
 await fsp.mkdir(evidence,{recursive:true});
 const shot=async name=>{
  await sleep(230);
  const {data}=await cdp.send('Page.captureScreenshot',{format:'png'});
  await fsp.writeFile(new URL(name+'.png',evidence),Buffer.from(data,'base64'));
 };
 const failures=[],verify=async(label,js)=>{
  const result=await evalJS('(async()=>{'+js+'})()');
  if(result!==true){failures.push([label,result]);console.error('FAIL',label,result)}
 };
 const run=js=>evalJS('(()=>{'+js+'})()');
 await run(seed+`
  Object.assign(window,{startWorkout:start,t:date,exercise:id,sp,box:s=>document.querySelector(s)?.getBoundingClientRect(),vibes:[]});
  Object.defineProperty(navigator,'vibrate',{value:n=>vibes.push(n)});
  for(let i=0;i<31;i++){
   const d=day(-i);
   rec(d).kg=68+Math.round(Math.sin(i*.6)*10)/10;
   if(i%3===0)rec(d).sessions.push({id:'s'+i,kind:0,startedAt:Date.now()-3600000,completedAt:Date.now()-5000,durationSeconds:3595,sets:[make('a'+i,60-i),make('b'+i,62-i)]});
  }
  window.intersects=(x,y)=>x&&y&&x.top<y.bottom&&x.bottom>y.top&&x.left<y.right&&x.right>y.left;
  window.qaStats={hits:0,texts:0,min:21};
  window.targets=(sel,min=44)=>{
   const els=[...document.querySelectorAll(sel)].filter(e=>e.offsetWidth),issues=[];
   for(const [i,e] of els.entries()){
    qaStats.hits++;const b=e.getBoundingClientRect();
    if(b.width<min-.1||b.height<min-.1||els.slice(i+1).some(o=>intersects(b,o.getBoundingClientRect())))issues.push([e.className,b.width,b.height]);
   }
   return !els.length?'missing '+sel:issues.length?issues:true;
  };
  window.contrast=()=>{
   const lum=rgb=>rgb.slice(0,3).map(v=>v/255).map(v=>v<.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((s,n,i)=>s+n*[.2126,.7152,.0722][i],0);
   const rgba=c=>c.match(/[0-9.]+/g).map(Number);
   const blend=(fg,bg,a=fg[3]??1)=>bg.map((v,i)=>v*(1-a)+fg[i]*a);
   const bad=[];
   for(const e of document.querySelectorAll('main *,dialog[open] *')){
    if(!e.offsetWidth||![...e.childNodes].some(n=>n.nodeType===3&&n.textContent.trim()))continue;
    let bg=[11,13,15],opacity=1;
    for(let p=e;p;p=p.parentElement)opacity*=+getComputedStyle(p).opacity;
    const chain=[];for(let p=e;p;p=p.parentElement)chain.unshift(p);
    for(const p of chain)bg=blend(rgba(getComputedStyle(p).backgroundColor),bg);
    const fg=rgba(getComputedStyle(e).color),a=lum(blend(fg,bg,opacity*(fg[3]??1))),b=lum(bg);
    const ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
    qaStats.texts++;qaStats.min=Math.min(qaStats.min,ratio);if(ratio<4.5)bad.push([e.className,e.innerText.slice(0,16),ratio.toFixed(2)]);
   }
   return bad.length?bad.slice(0,10):true;
  };
 `);
 for(const [w,h] of [[360,475],[320,568],[390,844],[1280,900]]){
  await setViewport(w,h);
  const test=(name,expr)=>verify(w+' '+name,'return '+expr);
  const snap=async(name,widths=[360])=>{if(widths.includes(w))await shot(w+'-'+name)};
  await run(`$('#dlg').close();sp.draft=null;sp.settings.feiCompanion=true;sp.override={date:t,kind:0,k:0};go('home')`);
  await snap('home',[360,390]);
  await test('cta',`!intersects(box('#homeChecklistBarBtn'),box('.homeStartBtn'))`);await test('home',`targets('#openGlobalSettingsBtn,#homeSplitSwapBtn,#homeChecklistBarBtn')`);
  await test('week labels',`$('#homeWeekStripBtn').getAttribute('aria-label').match(/[0-9]{4}-[0-9]{2}-[0-9]{2}/g)?.length===7`);
  await test('contrast home','contrast()');
  await run("sp.settings.feiCompanion=false;render()");
  await snap('minimal');
  await test('minimal',`!/[我菲猫]/.test($('#homeFeiStage').innerText)`);
  await run("sp.settings.feiCompanion=true;go('settings')");
  await test('contrast settings','contrast()');await test('settings',`targets('[data-a=setDefaultRestSeconds],[data-a=settingsFeedback]')`);
  await run("selected=t;cal.view='month';cal.focus=t;go('history')");
  await snap('history',[320]);
  await test('dates',`targets('.datePill')===true&&targets('.calPickBtn')===true&&!intersects(box('.dateRail'),box('.calPickBtn'))`);
  await run('openHomeCalendar()');await test('contrast calendar','contrast()');await test('calendar',`targets('.calDay',`+(w<360?40:44)+')');
  await run("$('#dlg').close();openDatePickerModal(t)");await test('month',`targets('.datePickerCell',`+(w<360?40:44)+')');await run("$('#dlg').close()");
  await test('tabs',`targets('.recordTabs button,.calTop button')`);
  await test('contrast history','contrast()');
  await run("cal.view='week';render();$('.histEditBtn').click();$('#histEditW').focus()");
  await sleep(250);await run("$('#histSetForm').scrollIntoView({block:'center',behavior:'instant'})");await snap('editor');
  await test('input names',`/kg|lb|档/.test($('#histEditW').getAttribute('aria-label'))&&/次/.test($('#histEditR').getAttribute('aria-label'))`);
  await test('contrast edit','contrast()');await test('edit',`targets('#histEditR,#histEditW,.histInlineSave')`);
  if(w===360){
   for(const height of [275,534]){
    await setViewport(360,height);
    await test('keyboard history '+height,`box('#histEditW').top>=8&&box('.histInlineSave').bottom<=Math.min(innerHeight,box('#bottomNav').top)-8||[box('#histEditW').top,box('.histInlineSave').bottom,box('#bottomNav').top]`);
   }
   await setViewport(w,h);
  }
  await run("openQuickBackfillSheet(day(-2),0)");
  await test('tab semantics',`document.querySelectorAll('#quickBackfillSheet [role=tablist] [role=tab][aria-selected=true]').length===1&&document.querySelectorAll('.recordTabs [aria-current=page]').length===1`);
  await test('contrast backfill','contrast()');await test('backfill',`targets('.qbSetStepper button')`);
  if(w===360){
   await run("$('#quickBackfillSheet input').focus()");
   for(const height of [275,534]){
    await setViewport(w,height);
    await test('keyboard quick '+height,`box('#quickBackfillSheet input').top>=8&&box('[data-a=qbSave]').bottom<=innerHeight-8||[box('#quickBackfillSheet input').top,box('[data-a=qbSave]').bottom]`);
   }
   await setViewport(w,h);
  }
  await run("$('#dlg').close();qbState=null;go('trend')");
  await snap('trend');
  await test('selector',`$('#trendExerciseList').getAttribute('role')==='group'&&$('.trendResult').innerText.includes('历史')&&$('.trendResult').innerText.includes('较上次')`);
  await test('contrast trend','contrast()');await test('trend',`box('.trendResult')?.bottom<innerHeight&&$('.trendResult').innerText.includes('最高')&&!$('#trendExerciseSelector').open`);
  await run("go('body');route().level=2;route().date=day(-5);render()");
  await run("handle('bodyMonth',day(-5).slice(0,7));$('.chartbox').scrollIntoView({block:'center',behavior:'instant'})");await snap('body');await test('contrast body','contrast()');
  await verify('month and nearest '+w,`
   const dots=[...document.querySelectorAll('.chartpoint')],pick=dots[Math.floor(dots.length/2)];
   const p=pick.firstElementChild.getBoundingClientRect(),expected=pick.dataset.v.split('|')[1];
   dots.at(-1).dispatchEvent(new MouseEvent('click',{detail:1,bubbles:true,clientX:p.x+p.width/2,clientY:0}));
   return route().date===expected&&route().level===3||[route(),expected];
  `);
  await run("openShareCard('history',t,'s0')");
  await waitExpr("$('#shareCardImg')?.naturalWidth===900",'poster');
  await snap('share',[360,320]);await test('contrast share','contrast()');
  await run("window.poster=$('#shareCardImg').src;$('#shareCardImg').click()");
  await snap('poster');
  await test('zoom',`box('.posterFull')?.width>=innerWidth*.85&&$('.posterFull').src===poster&&getComputedStyle($('.shareActions')).backgroundColor==='rgb(11, 13, 15)'`);
  await run("$('#dlg').close();go('home');startWorkout();render()");
  await snap('train');
  await test('training',`targets('.trainTopBar button,#heroWeightSub,.stepCircle,.progChip')`);
  await test('tabular',`getComputedStyle($('.heroWeightNum')).fontVariantNumeric.includes('tabular-nums')&&!!$('.trainHomeBtn svg')`);
  await test('contrast training','contrast()');
  await sleep(100);await run("openTrainChecklist();$('.moveTargetBtn').click()");
  await test('contrast list','contrast()');await test('checklist',`targets('.moveStepBtn,.moveTargetBtn,.moveSwapBtn')`);
  await verify('today only '+w,`
   const el=$('.moveStepBtn:not(:disabled)');el.click();
   const undo=$('#dlgPlanSyncToast button');
   if(!undo||undo.textContent!=='仅今天')return $('#dlg').innerText;
   undo.click();
   return $('#todayScope')?.innerText.includes('计划')||$('#dlg').innerText;
  `);
  await run("$('#dlg').close();handle('addSetRow')");
  await test('pending',`!ensureSetRows(sp.draft,sp.draft.ex[0]).slice(0,activeRowIndex(sp.draft,sp.draft.ex[0])).some(x=>!x.done&&!x.warmup)`);
  for(const size of [100,150,200]){
   await run("document.documentElement.style.fontSize='"+size+"%'");
   await sleep(90);
   if(size===150)await snap('large',[390]);
   await verify('scroll clearance '+w+' '+size,`
    const bottom=box('.trainCtaInner').top;
    window.scrollTo(0,document.documentElement.scrollHeight);
    const last=box('.setRailSummaryBtn').bottom;
    window.scrollTo(0,0);
    return last<=bottom+1||[last,bottom];
   `);
   await test('type '+size,`!intersects(box('.heroWeightNum'),box('.heroUnit'))&&!intersects(box('.fei-perch-copy'),box('.heroWeightNum'))&&document.documentElement.scrollWidth<=innerWidth||[document.documentElement.scrollWidth,innerWidth]`);
  }
  await run("document.documentElement.style.fontSize='100%';lock=0;handle('log')");
  for(const wait of [0,250,750,1000]){
   if(w!==360)break;
   await sleep(wait);
   await test('toast '+wait,`![...document.querySelectorAll('.trainStage button,.trainCtaBar button,#feedbackFab')].some(b=>intersects(box('#live .toast'),b.getBoundingClientRect()))`);
   if(wait===250)await snap('rest');
  }
  await run("handle('setLastFeel','easy')");
  await test('pressed',`document.querySelectorAll('.feelPill[aria-pressed=true]').length===1`);
  await test('feel',`targets('.feelPill')`);
  await sleep(300);await test('contrast rest','contrast()');
  await run("sp.draft.restCollapsed=true;render()");
  await sleep(340);await test('contrast float','contrast()');await test('collapsed',`targets('.floatRestMain,.floatRestSkip')`);
  console.log('Viewport',w,h);
 }

 await setViewport(360,475);
 await verify('foreground rest, skip and resume',`
  tick();sp.draft.deadline=Date.now()-1;tick();tick();
  if(vibes.join()!=='35')return vibes;
  lock=0;handle('log');handle('skip');
  lock=0;handle('log');sp.draft.deadline=Date.now()-1;tick(new Event('resume'));
  return vibes.join()==='35'||vibes;
 `);
 await verify('history drawer final displacement',`
  $('#dlg').close();openHistoryDrawer(exercise,'卧推');
  const dlg=$('#dlg'),fire=(name,y)=>{
   const e=new Event('touch'+name,{bubbles:true,cancelable:true});e.touches=e.changedTouches=[{clientX:20,clientY:y}];dlg.dispatchEvent(e);
  };
  fire('start',20);fire('move',100);fire('end',20);
  if(!dlg.open||!$('#sheetTitle')||!$('.sheetHandle'))return false;
  fire('start',20);fire('move',100);fire('end',100);
  return !dlg.open;
 `);
 await verify('equipment segments and units',`
  sp.draft=null;startWorkout();openEquipSheet();
  if(document.querySelectorAll('[data-a=equipMode][aria-pressed=true]').length!==1||$('#dlg .sheetHandle'))return $('#dlg').innerText;
  $('#dlg').close();handle('quickNum','w');
  return /kg|lb/.test($('#quickNumInput').getAttribute('aria-label'))&&$('#sheetTitle').textContent.length>0;
 `);
 await verify('feedback and accessible labels',`
  $('#dlg').close();sp.draft=null;go('settings');handle('settingsFeedback');
  const ok=$('#feedbackDlg').open&&[...document.querySelectorAll('dialog')].every(x=>document.getElementById(x.getAttribute('aria-labelledby')));
  $('#feedbackDlg').close();return !!ok;
 `);
 await verify('year counts, cross month and empty states',`
  cal.focus=t;cal.view='year';openHomeCalendar();
  if(!/[0-9]+ 练 · [0-9]+ 休/.test($('.yearGrid').innerText))return $('.yearGrid').innerText;
  $('#dlg').close();go('report');route().date='2026-12-31';route().level=1;render();
  if(!$('#app').innerText.includes('跨月完整周'))return $('#app').innerText;
  go('trend');route().date=day(-300);render();
  if(!$('#app').innerText.includes('当前范围暂无记录'))return $('#app').innerText;
  sp.days={};render();
  if(!$('#app').innerText.includes('记录第一组'))return false;
  go('report');return $('#app').innerText.includes('去开练');
 `);
 await verify('library planned row',`
  go('home');openPicker();const row=$('.librow[disabled]');
  return !!row&&row.innerText.includes('已在计划')&&contrast()===true||[row?.innerText,contrast()];
 `);

 // No prior history, a single exercise and the original blind-audit viewports.
 await run("sp.days={};sp.draft=null;sp.settings.feiCompanion=true;sp.todayPlans={};sp.override={date:t,k:0,kind:0};go('home')");
 const fabCheck=async label=>{
  await sleep(160);
  await verify(label,`
   const fab=$('#feedbackFab'),b=fab.getBoundingClientRect();
   const intersects=(x,y)=>y.width&&y.height&&x.top<y.bottom&&x.bottom>y.top&&x.left<y.right&&x.right>y.left;
   const blocked=[...document.querySelectorAll('#app button,#app a,#app input,#app select,#app textarea,#app summary,#app [role="button"],label.file,label:has(input[type=file]),.barhead button,#bottomNav button')].filter(el=>intersects(b,el.getBoundingClientRect()));
   return b.width>=44&&b.height>=44&&b.left>=0&&b.right<=innerWidth&&b.bottom<=innerHeight&&
    fab.contains(document.elementFromPoint(b.x+22,b.y+22))&&!blocked.length&&document.documentElement.scrollWidth<=innerWidth||
    [b.toJSON(),getComputedStyle(fab).visibility,blocked.map(x=>x.dataset.a),document.documentElement.scrollWidth];
  `);
 };
 const touchFeel=async (w,pr,visible)=>{
  const point=await evalJS(`(()=>{
   const d=S().draft,s=activeRest(d),notice=box('#live .toast'),bar=box('.trainCtaBar');
   const buttons=[...document.querySelectorAll('.feelPill')];
   const hit=buttons.every(el=>{
    const r=el.getBoundingClientRect();
    return r.bottom<=bar.top&&el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
   });
   const r=box('.feelOpt-just');
   return {x:r.x+r.width/2,y:r.y+r.height/2,hit,gap:bar.top-r.bottom,deadline:d.deadline,
    weight:s.w,pr:s.pr,visible:!!notice,text:$('#live .toast')?.innerText,
    safe:!notice||(notice.top>=box('.trainTopBar').bottom&&notice.bottom<=box('.restEyebrow span').top)};
  })()`);
  console.log('rest',w,pr,visible,point);
  assert.equal(point.visible,visible);
  assert.equal(point.weight,pr?5:2.5);
  if(pr&&visible)assert.equal(point.text,'第 2 组已完成 · 刷新最大重量纪录');
  assert.ok(point.hit&&point.safe&&point.gap>=0);
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:point.x,y:point.y}]});
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await waitExpr(`activeRest(sp.draft)?.feel==='just'&&sp.draft.deadline===${point.deadline}&&sp.draft.deadline>Date.now()&&!activeRest(sp.draft).rest.skipped`,'just preserves rest');
 };
 for(const [w,h] of [[320,568],[360,475],[390,844],[1280,900]]){
  await setViewport(w,h);
  await run("sp.draft=null;go('home')");
  const gaps=[];
  for(const pct of [100,150,200]){
   await run("document.documentElement.style.fontSize='"+pct+"%'");
   await sleep(180);
   const gap=await evalJS("box('#bottomNav').top-box('.homeStartBtn').bottom");
   if(w<861){gaps.push(gap);assert.ok(gap>=0,w+' home bottom '+pct+'% '+gap)}
   if(pct===200&&w===320)await shot('320-home-200');
   if(w===1280&&pct===100){
    await shot('1280-home');
    const space=await evalJS("box('.homeCtaWrap').top-box('#homeTodayCard').bottom");
    console.log('desktop home gap',space);assert.ok(space>=0&&space<=80);
   }
  }
  if(gaps.length)console.log('home gaps',w,gaps);
  await run("document.documentElement.style.fontSize='100%';startWorkout();render()");
  await sleep(240);
  if(w===1280){
   await shot('1280-train');
   const space=await evalJS("box('.heroReadoutBlock').top-box('.trainExHead').bottom");
   console.log('desktop train gap',space);assert.ok(space>=0&&space<=80);
  }
  if(w===360){
   await fabCheck('active FAB');
   await verify('direct entry', "return targets('#heroWeightTrigger,#heroRepsTrigger,#feedbackFab,#heroWeightSub')");
   await run("lock=0;handle('log');handle('collapseRest')");
   await fabCheck('collapsed FAB');
   await shot('360-collapsed');
   await verify('collapsed entry', "return targets('#heroWeightTrigger,#heroRepsTrigger,#feedbackFab,#heroWeightSub,.floatRestMain,.floatRestSkip')");
   console.log('collapsed heights',await evalJS("['#heroWeightTrigger','#heroRepsTrigger','#feedbackFab'].map(s=>box(s).height)"));
   await run('sp.draft=null;startWorkout()');
  }
  if(w===320||w===360){
   await run("document.documentElement.style.fontSize='200%'");await sleep(180);
   await run("lock=0;handle('adjust','w+');handle('log')");
   await shot(w+'-rest-200');
   await verify('200% toast '+w,`
    const b=box('#live .toast'),label=$('.trainRestPreviewLabel');
    return b&&b.top>=box('.trainTopBar').bottom&&!intersects(b,box('.restEyebrow'))&&
      box('.restFeelBlock').bottom<=box('.trainCtaInner').top&&label.scrollWidth<=label.clientWidth+1&&label.scrollHeight<=label.clientHeight+1&&
      box('.trainRestPreviewBtn').bottom<=innerHeight&&document.documentElement.scrollWidth<=innerWidth||
      [b?.toJSON(),box('.trainTopBar').bottom,box('.restEyebrow')?.top,label.clientWidth,label.scrollWidth,document.documentElement.scrollWidth,box('.restFeelBlock').bottom,box('.trainCtaInner').top];
   `);
   for(const pr of [false,true]){
    if(pr){
     await run("handle('skip');handle('adjust','w+');handle('log')");
     await shot(w+'-pr-200');
    }
    await touchFeel(w,pr,true);
    await run("$('.feelOpt-easy').click()");
    await waitExpr("!$('#live .toast')",'toast cleared');
    if(pr)await shot(w+'-pr-after-200');
    await touchFeel(w,pr,false);
   }
  }
  await run("document.documentElement.style.fontSize='100%';sp.draft=null;go('home')");
  if(w===390)for(const page of ['trend','settings']){
   await run("go('"+page+"')");
   await fabCheck(page+' FAB');
   await shot('390-'+page+'-empty');
   await run("window.scrollBy(0,175)");
   await fabCheck(page+' FAB after scroll');
  }
 }
 await cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
 await run("go('home');startWorkout();$('#heroWeightSub').focus();handle('adjust','w+')");
 await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
 await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
 await verify('keyboard ring, reduced motion',`
  const style=getComputedStyle(document.activeElement);
  return style.outlineWidth==='2px'&&style.outlineColor==='rgb(244, 246, 248)'&&style.outlineOffset==='3px'
   &&!$('.heroWeightNum').getAnimations().length&&getComputedStyle($('.setChip.isCurrent')).animationName==='none'||[style.outline,style.outlineOffset];
 `);
 console.log('Measured',await evalJS('qaStats'));
 await cdp.send('Emulation.setEmulatedMedia',{features:[]});
 // The self-hosted settings page has no sample backup button beneath the file label.
 url=base+'/preview/index.html?mobile=1';
 await setViewport(390,844);
 await navigate();
 await waitExpr('isSelfHostOnly()&&syncHealth.checked','self-host initialization');
 await run("go('settings')");
 await waitExpr("!!$('#importBackupFile')",'backup control');
 const end=await evalJS('document.documentElement.scrollHeight-innerHeight');
 for(let y=0;y<end;y+=40){
  await run('window.scrollTo(0,'+y+')');
  await fabCheck('settings FAB '+y);
 }
 await run('window.scrollTo(0,document.documentElement.scrollHeight)');
 await fabCheck('settings bottom');
 await shot('390-settings-bottom');
 await verify('import right edge and center',`
  const label=$('#importBackupFile').closest('label'),r=label.getBoundingClientRect();
  return scrollY>=${end}-1&&r.bottom<=innerHeight&&r.top>=0&&
   [r.right-12,r.left+r.width/2].every(x=>label.contains(document.elementFromPoint(x,r.top+r.height/2)));
 `);
 console.log('settings bottom',end);
 assert.deepEqual(failures,[]);

 assert.deepEqual(pageErrors,[]);
 }finally{
  peer?.close();cdp?.close();browser?.kill();
  await sleep(250);
  await fsp.rm(profileDir,{recursive:true,force:true,maxRetries:6,retryDelay:300});
 }
});

import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('..',import.meta.url));
const dir=await mkdtemp(path.join(tmpdir(),'tingwu-auto-stop-ui-'));
const origin='http://127.0.0.1:18775';
const child=spawn(process.execPath,[path.join(root,'desktop/server.mjs')],{
 env:{...process.env,TINGWU_PORT:'18775',TINGWU_DATA_DIR:dir,TINGWU_PREVIEW:'1'},stdio:'pipe'
});
const date='2027-06-15',time=value=>Date.parse(value+'+08:00');
const descriptor=(day,kind,extra={})=>({date:day,kind,time:kind==='morning'?'12:40':'19:00',dueAt:time(day+'T'+(kind==='morning'?'12:40':'19:00')+':00'),enabled:true,available:true,overdue:false,active:false,...extra});
let browser;
try{
 await new Promise((resolve,reject)=>{
  child.stdout.once('data',resolve);child.once('exit',()=>reject(Error('isolated preview exited')));
  setTimeout(()=>reject(Error('isolated preview timeout')),5000).unref();
 });
 const status=await(await fetch(origin+'/api/status')).json();assert.equal(status.preview,true);
 // The preview server has no native recorder. Every UI request below is mocked.
 status.settings.enabled=true;status.preview=true;
 status.local={enabled:true,recording:true,stale:false,permission:'authorized',updatedAt:time(date+'T18:50:00'),active:{id:'fixture-auto-stop-afternoon',startedAt:time(date+'T13:50:00'),durationSeconds:18000},uploads:{busy:false,pendingCount:0,attentionCount:0,jobs:[]}};
 function controls(day=date,extra={}){
  const afternoon=descriptor(day,'afternoon',{active:true,...extra});
  const morning=descriptor(day,'morning',day===date?{available:false,overdue:true}:{});
  return {today:{date:day,morning,afternoon},active:{...afternoon,recordId:'fixture-auto-stop-afternoon'}};
 }
 status.autoStopControls=controls();
 const calls=[],errors=[],unexpected=[];let mode='success',release;
 const until=async predicate=>{
  const deadline=Date.now()+5000;
  while(!predicate()){
   if(Date.now()>=deadline)throw Error('isolated UI request timeout');
   await new Promise(resolve=>setTimeout(resolve,20));
  }
 };
 browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
 const page=await browser.newPage({viewport:{width:1400,height:1000}});
 await page.clock.install({time:new Date(time(date+'T18:50:00'))});
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url());
  if(url.origin!==origin){unexpected.push(url.origin+url.pathname);return route.abort();}
  if(!url.pathname.startsWith('/api/'))return route.continue();
  if(url.pathname==='/api/status'&&request.method()==='GET')return route.fulfill({json:status});
  if(url.pathname==='/api/recordings-refresh')return route.fulfill({json:{ok:true,result:{deferred:true,refreshing:false}}});
  const body=request.postDataJSON();calls.push({path:url.pathname,body});
  if(url.pathname!=='/api/auto-stop-set'){
   unexpected.push(request.method()+' '+url.pathname);
   return route.fulfill({status:400,json:{error:'unexpected isolated UI request'}});
  }
  assert.equal(typeof body.enabled,'boolean');
  if(mode==='failure')return route.fulfill({status:400,json:{error:'隔离测试：设置未保存，请重试'}});
  if(mode==='hold')await new Promise(resolve=>release=resolve);
  if(mode==='confirm-race'){
   const control={...status.autoStopControls.active,overdue:true};
   return route.fulfill({status:409,json:{error:'截止时间已过，恢复后将结束当前录音，请确认',code:'AUTO_STOP_CONFIRM_REQUIRED',control}});
  }
  const targets=[status.autoStopControls.active,status.autoStopControls.today.morning,status.autoStopControls.today.afternoon];
  assert.ok(targets.some(control=>control?.date===body.date&&control.kind===body.kind),'the request targets a displayed class');
  for(const control of targets)if(control?.date===body.date&&control.kind===body.kind)control.enabled=body.enabled;
  return route.fulfill({json:{ok:true,result:{message:body.enabled?'本节已恢复自动结束':'本节不会自动结束，请手动结束',autoStopControls:status.autoStopControls}}});
 });
 const active=page.locator('#active-auto-stop-toggle'),afternoon=page.locator('#afternoon-auto-stop-toggle'),morning=page.locator('#morning-auto-stop-toggle');
 const pressed=async(locator,value)=>page.waitForFunction(({id,value})=>document.querySelector('#'+id)?.getAttribute('aria-pressed')===String(value),{id:await locator.getAttribute('id'),value});
 let loaded=false;
 const reload=async()=>{
  if(loaded)await page.reload();else{await page.goto(origin+'/#settings');loaded=true;}
  await page.locator('#auto-stop-scope').waitFor();
  await pressed(afternoon,status.autoStopControls.today.afternoon.enabled);
 };
 const actionCount=()=>calls.filter(call=>call.path==='/api/auto-stop-set').length;
 await reload();await pressed(active,true);
 assert.match(await page.locator('#auto-stop-scope').textContent(),/只影响本节.*下一节照常/);
 assert.match(await page.locator('#active-auto-stop-status').textContent(),/19:00/);
 assert.equal(await active.textContent(),'本节不自动结束');assert.equal(await page.locator('#local-stop').isVisible(),true);
 assert.equal(actionCount(),0,'opening the App never changes the auto-stop policy');

 // Both visible controls describe the same current class; changing one updates both.
 await active.click();await pressed(active,false);await pressed(afternoon,false);
 assert.deepEqual(calls.at(-1),{path:'/api/auto-stop-set',body:{date,kind:'afternoon',enabled:false}});
 assert.equal(await active.textContent(),'恢复自动结束');
 assert.match(await page.locator('#active-auto-stop-status').textContent(),/手动/);
 assert.equal(await morning.getAttribute('aria-pressed'),'true');
 assert.equal(await morning.isDisabled(),true);
 assert.equal(await page.locator('#local-stop').isVisible(),true);
 await page.screenshot({path:'/private/tmp/tingwu-auto-stop-ui.png',fullPage:true});
 await afternoon.click();await pressed(active,true);await pressed(afternoon,true);
 assert.deepEqual(calls.at(-1).body,{date,kind:'afternoon',enabled:true});
 assert.equal(await morning.getAttribute('aria-pressed'),'true','changing the active afternoon does not change the earlier morning');
 assert.equal(await morning.isDisabled(),true,'an inactive class past its cutoff cannot be changed');
 assert.equal(await active.getAttribute('aria-pressed'),'true');

 // Failed requests cannot claim a successful change or stop audio.
 mode='failure';const beforeFailure=actionCount();await active.click();
 await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('设置未保存'));
 assert.equal(actionCount(),beforeFailure+1);assert.equal(await active.getAttribute('aria-pressed'),'true');
 assert.equal(await afternoon.getAttribute('aria-pressed'),'true');
 assert.equal(await active.isDisabled(),false);

 // Keep the request pending long enough to verify repeated clicks are ignored.
 mode='hold';const beforeHold=actionCount();await active.click();
 await page.waitForFunction(()=>document.querySelector('#active-auto-stop-toggle').disabled);
 await until(()=>actionCount()===beforeHold+1&&typeof release==='function');
 assert.equal(actionCount(),beforeHold+1);await active.evaluate(button=>button.click());
 assert.equal(actionCount(),beforeHold+1);assert.equal(await active.getAttribute('aria-pressed'),'true');
 mode='success';release();await pressed(active,false);

 // Restoring an overdue live recording requires explicit confirmation.
 await page.clock.setFixedTime(new Date(time(date+'T19:05:00')));
 status.autoStopControls.active.overdue=true;status.autoStopControls.today.afternoon.overdue=true;
 await reload();await pressed(active,false);const beforeConfirm=actionCount();
 await active.click();await page.locator('#auto-stop-confirm').waitFor({state:'visible'});
 assert.equal(actionCount(),beforeConfirm);await page.locator('#auto-stop-confirm-cancel').click();
 await page.locator('#auto-stop-confirm').waitFor({state:'hidden'});assert.equal(actionCount(),beforeConfirm);
 assert.equal(await active.getAttribute('aria-pressed'),'false');
 await active.click();await page.locator('#auto-stop-confirm-accept').click();await pressed(active,true);
 assert.deepEqual(calls.at(-1).body,{date,kind:'afternoon',enabled:true,confirmOverdue:true});

 // A cutoff crossed while a request travels must not silently send consent.
 await page.clock.setFixedTime(new Date(time(date+'T18:59:59')));
 status.autoStopControls=controls(date,{enabled:false});mode='confirm-race';await reload();
 const beforeRace=actionCount();await active.click();await page.locator('#auto-stop-confirm').waitFor({state:'visible'});
 assert.equal(actionCount(),beforeRace+1);assert.deepEqual(calls.at(-1).body,{date,kind:'afternoon',enabled:true});
 assert.equal(await active.getAttribute('aria-pressed'),'false');
 await page.locator('#auto-stop-confirm-cancel').click();assert.equal(actionCount(),beforeRace+1);mode='success';

 // An overnight class keeps its original date while today's other classes stay unchanged.
 await page.clock.setFixedTime(new Date(time('2027-06-16T08:00:00')));
 status.autoStopControls=controls('2027-06-16');
 status.autoStopControls.today.afternoon.active=false;
 status.autoStopControls.active=descriptor(date,'afternoon',{enabled:false,overdue:true,active:true,recordId:'fixture-auto-stop-afternoon'});
 await reload();await active.click();await page.locator('#auto-stop-confirm-accept').click();await pressed(active,true);
 assert.deepEqual(calls.at(-1).body,{date,kind:'afternoon',enabled:true,confirmOverdue:true});
 assert.equal(status.autoStopControls.today.date,'2027-06-16');assert.equal(status.autoStopControls.today.afternoon.enabled,true);

 // There is no current-class control without a live recording, and no false weekend toggle.
 status.local.recording=false;delete status.local.active;
 status.autoStopControls=controls('2027-06-19',{available:false});status.autoStopControls.today.morning.available=false;status.autoStopControls.active=null;
 status.autoStopControls.today.afternoon.active=false;
 await reload();assert.equal(await page.locator('#active-auto-stop-control').isVisible(),false);
 assert.equal(await morning.isDisabled(),true);assert.equal(await afternoon.isDisabled(),true);
 const beforeWeekend=actionCount();await afternoon.evaluate(button=>button.click());assert.equal(actionCount(),beforeWeekend);

 // Capture a narrow settings page using only fictional fixtures.
 await page.clock.setFixedTime(new Date(time(date+'T18:50:00')));
 status.autoStopControls=controls(date,{enabled:false});status.autoStopControls.active=null;
 status.autoStopControls.today.afternoon.active=false;
 await page.setViewportSize({width:390,height:844});await reload();await pressed(afternoon,false);
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 await page.screenshot({path:'/private/tmp/tingwu-auto-stop-mobile.png',fullPage:true});
 assert.equal(calls.some(call=>['/api/local-stop','/api/save'].includes(call.path)),false);
 assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
 console.log('PASS: per-class auto-stop disable/restore, linked controls, independent morning class, error and duplicate-click protection, overdue confirmation and cutoff race, overnight original-date targeting, weekend availability, mobile layout. All audio and cloud actions mocked.');
}finally{
 await browser?.close();
 if(child.exitCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await exited;}
 await rm(dir,{recursive:true,force:true});
}

import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('..',import.meta.url)),dir=await mkdtemp(path.join(tmpdir(),'tingwu-failed-upload-ui-')),origin='http://127.0.0.1:18783';
const child=spawn(process.execPath,[path.join(root,'desktop/server.mjs')],{env:{...process.env,TINGWU_PORT:'18783',TINGWU_DATA_DIR:dir,TINGWU_PREVIEW:'1'},stdio:'pipe'});
const at=(date,time='09:55')=>Date.parse(`${date}T${time}:00+08:00`);
const cloud=(id,title,date='2027-04-07')=>({rowKey:'cloud:'+id,source:'cloud',transId:id,url:`https://tingwu.aliyun.com/doc/transcripts/${id}`,title,recordedAt:at(date),startedAt:null,duration:3600,status:0,cloudReady:true,canRetry:false,canDownload:false});
const local=(id,status,extra={})=>({...cloud('cloud-'+id,'2027-04-07｜13:50｜课堂录音'),rowKey:'local:'+id,source:'local',localRecordId:id,startedAt:at('2027-04-07','13:50'),uploadStatus:status,uploadProgress:0,cloudState:'unconfirmed',cloudReady:false,canRetry:false,canDownload:true,...extra});
let browser;
try{
 await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('exit',()=>reject(Error('isolated upload UI server exited')));setTimeout(()=>reject(Error('isolated upload UI server timeout')),5000).unref();});
 const status=await(await fetch(origin+'/api/status')).json();
 const records=[
  cloud('ready','2027-04-07｜09:55｜已完成的课堂'),
  // A retained local start time takes precedence over an old cloud upload-date title.
  local('local-failed','attention',{title:'2027-04-08｜09:55｜上午课堂录音',startedAt:at('2027-04-06'),recordedAt:at('2027-04-08'),cloudState:'failed',cloudStatus:2,uploadError:'听悟处理异常，录音已保留 <img src=x onerror="window.hacked=true">',canRetry:true}),
  local('local-connection','waiting_connection',{canRetry:true,uploadError:'听悟连接暂不可用，恢复后自动继续'}),
  local('local-uploading','uploading',{uploadProgress:.42}),
  local('local-processing','uploaded',{cloudState:'processing',cloudStatus:1}),
  local('local-uncertain','attention',{retryBlockedReason:'上传任务创建结果尚未确认，请先核对听悟记录。'}),
  local('local-missing','attention',{canDownload:false,retryBlockedReason:'本机音频已清理，请在听悟查看。'})
 ];
 const uploadHistory=[];
 const makeJobs=()=>[...records.filter(row=>row.localRecordId).map(row=>({id:row.localRecordId,startedAt:row.startedAt,status:row.uploadStatus,progress:row.uploadProgress,durationSeconds:row.duration,transId:row.transId,url:row.url,cloudState:row.cloudState,cloudStatus:row.cloudStatus,canRetry:row.canRetry,retryBlockedReason:row.retryBlockedReason,audioRemovedAt:row.canDownload?null:Date.now(),error:row.uploadError})),...uploadHistory];
 status.library={records,updatedAt:null,error:null};
 status.local={enabled:true,permission:'authorized',recording:false,stale:false,updatedAt:Date.now(),uploads:{busy:false,jobs:makeJobs(),pendingCount:2,attentionCount:3}};
 const errors=[],unexpected=[],calls=[];let retryMode='failure';
 browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
 const page=await browser.newPage({viewport:{width:1400,height:1000}});page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url());
  if(url.origin!==origin){unexpected.push(request.method()+' '+url.origin+url.pathname);return route.abort();}
  if(!url.pathname.startsWith('/api/'))return route.continue();
  if(url.pathname==='/api/status'&&request.method()==='GET'){status.local.uploads.jobs=makeJobs();return route.fulfill({json:status});}
  const body=request.method()==='POST'?request.postDataJSON():null;
  calls.push({path:url.pathname,body});
  if(url.pathname==='/api/recordings-refresh')return route.fulfill({json:{ok:true,result:{refreshing:false,deferred:false}}});
  if(url.pathname==='/api/local-retry'){
   assert.equal(body.id,'local-failed');await new Promise(resolve=>setTimeout(resolve,250));
   if(retryMode==='failure')return route.fulfill({status:400,json:{error:'网络暂不可用，录音已保留'}});
   Object.assign(records[1],{uploadStatus:'uploading',uploadError:null,cloudState:'unconfirmed',cloudStatus:null,uploadProgress:.35,canRetry:false});
   return route.fulfill({json:{ok:true,result:{message:'已排队重试，本机音频保留'}}});
  }
  unexpected.push(request.method()+' '+url.pathname);return route.fulfill({status:400,json:{error:'unexpected isolated test request'}});
 });
 const row=id=>page.locator(`[data-local-record-id="${id}"]`);
 const retry=()=>row('local-failed').getByRole('button',{name:'重试上传',exact:true});
 await page.goto(origin+'/#library');await row('local-failed').waitFor();
 assert.equal(await page.locator('.recording-row').count(),7);assert.equal(await page.locator('#recording-count').textContent(),'7 条');assert.match(await page.locator('#library-health').textContent(),/本机录音已保存/);
 assert.equal(await page.locator('.recording-group').filter({has:row('local-failed')}).locator('.recording-day').textContent(),'06');
 assert.equal(await row('local-failed').locator('.recording-time').textContent(),'09:55');
 assert.equal(await row('local-failed').locator('.recording-upload-state').textContent(),'听悟处理异常');
 assert.equal(await row('local-failed').locator('.recording-link').getAttribute('href'),'#classroom/local-failed');
 assert.equal(await row('local-failed').locator('.recording-outline').count(),0);
  assert.equal(await row('local-failed').locator('.recording-delete').count(),0);
 assert.equal(await row('local-failed').locator('.recording-notes').getAttribute('href'),'#classroom/local-failed');
 assert.match(await row('local-failed').locator('.recording-download').getAttribute('href'),/^\/api\/local-audio\/local-failed\?token=/);
 assert.equal(await row('local-failed').locator('img').count(),0);assert.equal(await page.evaluate(()=>window.hacked),undefined);
 assert.equal(await row('local-connection').locator('.recording-upload-state').textContent(),'等待听悟连接');
 assert.equal(await row('local-uploading').locator('.recording-upload-state').textContent(),'正在上传 42%');
 assert.equal(await row('local-processing').locator('.recording-upload-state').textContent(),'听悟处理中');
 for(const id of ['local-uploading','local-processing','local-uncertain','local-missing'])assert.equal(await row(id).locator('.recording-retry').count(),0);
 assert.match(await row('local-uncertain').textContent(),/创建结果尚未确认/);assert.match(await row('local-missing').textContent(),/本机音频已清理/);assert.equal(await row('local-missing').locator('.recording-download').count(),0);
 assert.equal(await row('local-uploading').locator('.recording-delete').isDisabled(),true);
 assert.equal(await page.locator('[data-recording-id="ready"] .recording-outline').getAttribute('href'),'#recording/ready');
 await page.locator('#recording-search').fill('4月6日');assert.equal(await page.locator('.recording-row').count(),1);assert.equal(await row('local-failed').count(),1);await page.locator('#recording-search').fill('');
 await mkdir(path.join(root,'preview'),{recursive:true});await page.screenshot({path:path.join(root,'preview/上传异常录音首页.png'),fullPage:true});
 // A second event on the detached button must not dispatch another request.
 await retry().evaluate(button=>{button.click();button.click();});
 await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('网络暂不可用'));
 assert.equal(calls.filter(call=>call.path==='/api/local-retry').length,1);assert.equal(await row('local-failed').count(),1);assert.equal(await retry().isEnabled(),true);
 retryMode='success';await retry().evaluate(button=>{button.click();button.click();});
 await page.waitForFunction(()=>document.querySelector('[data-local-record-id="local-failed"] .recording-upload-state').textContent==='正在上传 35%');
 assert.equal(calls.filter(call=>call.path==='/api/local-retry').length,2);assert.equal(await row('local-failed').count(),1);assert.equal(await row('local-failed').locator('.recording-retry').count(),0);
 records[1].uploadProgress=.72;await page.locator('#recordings-refresh').click();await page.waitForFunction(()=>document.querySelector('[data-local-record-id="local-failed"] .recording-upload-state').textContent==='正在上传 72%');
 Object.assign(records[1],{transId:'cloud-recovered',url:'https://tingwu.aliyun.com/doc/transcripts/cloud-recovered',cloudReady:true,cloudState:'ready',cloudStatus:0,uploadStatus:'uploaded',canDownload:false,uploadProgress:1,title:'2027-04-06｜09:55｜上午课堂录音'});
 uploadHistory.push({id:'local-old-resolved',recoveredBy:'local-failed',status:'resolved',startedAt:records[1].startedAt,durationSeconds:3600,transId:'cloud-old-failed',url:'https://tingwu.aliyun.com/doc/transcripts/cloud-old-failed',cloudState:'failed',cloudStatus:2,canRetry:false});
 await page.locator('#recordings-refresh').click();await page.waitForFunction(()=>document.querySelector('[data-local-record-id="local-failed"] .recording-outline'));
 assert.equal(await row('local-failed').count(),1);assert.equal(await row('local-failed').locator('.recording-link').getAttribute('href'),'#recording/cloud-recovered');assert.equal(await row('local-failed').locator('.recording-download').count(),0);
 // The retired failed attempt stays in upload history and opens the recovered notes.
 await page.locator('#local-files summary').click();
 const resolvedHistory=page.locator('#local-upload-list .local-upload-row').filter({hasText:'已处理 · 不再提醒'});
 assert.equal(await resolvedHistory.count(),1);
 assert.equal(await resolvedHistory.getByRole('link',{name:'文字与笔记',exact:true}).getAttribute('href'),'#classroom/local-failed');
 assert.equal(await resolvedHistory.getByRole('link',{name:'旧记录笔记',exact:true}).getAttribute('href'),'#classroom/local-old-resolved');
 assert.equal(await resolvedHistory.getByRole('link',{name:'旧听悟记录 ↗',exact:true}).getAttribute('href'),'https://tingwu.aliyun.com/doc/transcripts/cloud-old-failed');
 assert.equal(await resolvedHistory.getByRole('button',{name:'重试上传',exact:true}).count(),0);
 assert.equal(await resolvedHistory.locator('.recording-retry').count(),0);
 assert.equal(await page.locator('.recording-row').count(),7);assert.equal(await page.locator('#recording-count').textContent(),'7 条');
 assert.equal(calls.filter(call=>call.path==='/api/local-retry').length,2);
 await page.locator('#local-files summary').click();
 await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await page.screenshot({path:path.join(root,'preview/上传异常录音手机.png'),fullPage:true});
 assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
 console.log('PASS: retained failed/local recordings, original-date grouping, processing and blocked states, retry double-click lock, retry errors preserve rows, progress refresh, one-row recovery, resolved history links to recovered and original notes without retry or duplicate library rows, explicit old cloud link, notes/audio links, safe text, local count before cloud sync, and narrow layout.');
}finally{
 await browser?.close();
 if(child.exitCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await exited;}
 await rm(dir,{recursive:true,force:true});
}

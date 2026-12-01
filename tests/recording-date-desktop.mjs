import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('..',import.meta.url)),dir=await mkdtemp(path.join(tmpdir(),'tingwu-recording-date-ui-')),origin='http://127.0.0.1:18772';
const child=spawn(process.execPath,[path.join(root,'desktop/server.mjs')],{env:{...process.env,TINGWU_PORT:'18772',TINGWU_DATA_DIR:dir,TINGWU_PREVIEW:'1'},stdio:'pipe'});
const recordedAt=time=>Date.parse(`2027-03-11T${time}+08:00`);
const fixture=(transId,title,time,duration=3600)=>({transId,title,recordedAt:recordedAt(time),duration,status:0,url:`https://tingwu.aliyun.com/doc/transcripts/${transId}`});
// Fictional cloud records only. The supplied recordedAt intentionally reflects
// next-day upload time rather than the split recording's lesson date.
const records=[
 fixture('date-split-one','2027-03-10 下午录音（1/2·前1小时20分12秒）','08:01:00',4812),
 fixture('date-split-two','2027-03-10 下午录音（2/2·最后45分钟）','08:02:00',2700),
 fixture('date-canonical','2027-03-09｜09:55｜镜头语言与构图','08:03:00'),
 fixture('date-ordinary','未标日期的课堂复盘','08:06:00'),
 fixture('date-invalid','2026-02-30 下午录音（1/2·前1小时）','08:07:00'),
 fixture('date-prefix-only','2027-03-10 下午录音','08:08:00')
];
let browser;
try{
 await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('exit',()=>reject(Error('isolated preview server exited')));setTimeout(()=>reject(Error('isolated preview server timeout')),5000).unref();});
 const status=await(await fetch(origin+'/api/status')).json();assert.equal(status.preview,true);
 status.library={records:structuredClone(records),updatedAt:Date.now(),error:null};
 const errors=[],calls=[],unexpected=[];
 browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
 const page=await browser.newPage({viewport:{width:1400,height:1000}});page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url());
  if(url.origin!==origin){unexpected.push(request.method()+' '+url.origin+url.pathname);return route.abort();}
  if(!url.pathname.startsWith('/api/'))return route.continue();
  calls.push({method:request.method(),path:url.pathname,body:request.method()==='POST'?request.postDataJSON():null});
  if(url.pathname==='/api/status'&&request.method()==='GET')return route.fulfill({json:status});
  if(url.pathname==='/api/recordings-refresh'&&request.method()==='POST')return route.fulfill({json:{ok:true,result:{refreshing:false,deferred:false}}});
  if(url.pathname==='/api/recording-detail'&&request.method()==='POST')return route.fulfill({json:{ok:true,result:{status:'error',error:'隔离测试：没有真实课堂内容',detail:null}}});
  unexpected.push(request.method()+' '+url.pathname);return route.fulfill({status:400,json:{error:'unexpected isolated test request'}});
 });
 const row=id=>page.locator(`[data-recording-id="${id}"]`);
 const group=id=>page.locator('.recording-group').filter({has:row(id)});
 const groups=()=>page.locator('.recording-group').evaluateAll(nodes=>nodes.map(node=>({month:node.querySelector('.recording-month')?.textContent,day:node.querySelector('.recording-day')?.textContent,ids:[...node.querySelectorAll('.recording-row')].map(row=>row.dataset.recordingId).sort()})));
 const verifyRows=async()=>{
  assert.equal(await page.locator('.recording-row').count(),6);assert.equal(await page.locator('.recording-group').count(),3);
  assert.equal(await group('date-split-one').locator('.recording-month').textContent(),'3月');assert.equal(await group('date-split-one').locator('.recording-day').textContent(),'10');
  assert.deepEqual((await group('date-split-one').locator('.recording-row').evaluateAll(rows=>rows.map(row=>row.dataset.recordingId))).sort(),['date-split-one','date-split-two']);
  for(const [id,segment] of [['date-split-one',1],['date-split-two',2]]){
   assert.equal(await row(id).locator('.recording-period').textContent(),'下午');assert.equal(await row(id).locator('.recording-time').textContent(),`第${segment}段`);assert.doesNotMatch(await row(id).textContent(),/00:00|08:0[12]/);
  }
  assert.equal(await row('date-canonical').locator('.recording-title').textContent(),'镜头语言与构图');assert.equal(await row('date-canonical').locator('.recording-period').textContent(),'上午');assert.equal(await row('date-canonical').locator('.recording-time').textContent(),'09:55');assert.equal(await group('date-canonical').locator('.recording-day').textContent(),'09');
  for(const [id,time] of [['date-ordinary','08:06'],['date-invalid','08:07'],['date-prefix-only','08:08']]){
   assert.equal(await group(id).locator('.recording-month').textContent(),'3月');assert.equal(await group(id).locator('.recording-day').textContent(),'11');assert.equal(await row(id).locator('.recording-period').textContent(),'上午');assert.equal(await row(id).locator('.recording-time').textContent(),time);
  }
 };
 await page.goto(origin+'/#library');await row('date-split-one').waitFor();await verifyRows();
 const before=await groups(),cloudTitles=status.library.records.map(record=>record.title),refreshBefore=calls.filter(call=>call.path==='/api/recordings-refresh').length;
 status.library.updatedAt+=1000;await page.locator('#recordings-refresh').click();await page.waitForFunction(()=>!document.querySelector('#recordings-refresh').disabled);
 assert.equal(calls.filter(call=>call.path==='/api/recordings-refresh').length,refreshBefore+1);assert.deepEqual(await groups(),before);assert.deepEqual(status.library.records.map(record=>record.title),cloudTitles);await verifyRows();
 await page.locator('#recording-search').fill('3月10日');assert.equal(await page.locator('.recording-row').count(),2);assert.equal(await row('date-split-one').count(),1);assert.equal(await row('date-split-two').count(),1);assert.equal(await row('date-prefix-only').count(),0);
 await page.locator('#recording-search').fill('2月30日');assert.equal(await page.locator('.recording-row').count(),0);await page.locator('#recording-search').fill('');
 for(const [id,segment] of [['date-split-one',1],['date-split-two',2]]){
  await row(id).locator('.recording-link').click();await page.locator('#detail-page').waitFor();await page.waitForFunction(()=>document.querySelector('#detail-health').textContent.includes('隔离测试'));
  const meta=await page.locator('#detail-meta').textContent();assert.match(meta,/2027 年 3 月 10 日/);assert.match(meta,new RegExp(`下午 · 第${segment}段`));assert.doesNotMatch(meta,/3 月 11 日|00:00|08:0[12]/);
  await page.locator('#detail-back').click();await page.locator('#library-page').waitFor();
 }
 await row('date-canonical').locator('.recording-link').click();await page.locator('#detail-page').waitFor();assert.match(await page.locator('#detail-meta').textContent(),/2027 年 3 月 9 日 · 09:55/);
 assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);assert.ok(calls.filter(call=>call.path==='/api/recording-detail').every(call=>records.some(record=>record.transId===call.body.transId)));
 console.log('PASS: split recordings retain lesson date across next-day upload and refresh, segment labels avoid fabricated clock times, date search, canonical titles, ordinary/invalid-date fallback, and detail metadata.');
}finally{
 await browser?.close();
 if(child.exitCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await exited;}
 await rm(dir,{recursive:true,force:true});
}

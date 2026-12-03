import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('..',import.meta.url)),dir=await mkdtemp(path.join(tmpdir(),'tingwu-session-ui-')),origin='http://127.0.0.1:18774';
const child=spawn(process.execPath,[path.join(root,'desktop/server.mjs')],{env:{...process.env,TINGWU_PORT:'18774',TINGWU_DATA_DIR:dir,TINGWU_PREVIEW:'1'},stdio:'pipe'});
let browser;
try{
 await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('exit',()=>reject(Error('isolated preview exited')));setTimeout(()=>reject(Error('isolated preview timeout')),5000).unref();});
 const status=await(await fetch(origin+'/api/status')).json();assert.equal(status.preview,true);
 status.cloudSession={enabled:false,state:'unconfigured',message:''};
 status.local={enabled:true,recording:false,stale:false,permission:'authorized',uploads:{pendingCount:1,attentionCount:0,jobs:[{id:'fixture-session-wait',startedAt:Date.parse('2027-06-15T09:55:00+08:00'),status:'waiting_connection',connectionReason:'tab',durationSeconds:900}]}};
 const calls=[],errors=[],unexpected=[];
 browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
 const page=await browser.newPage({viewport:{width:1400,height:1000}});page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url());
  if(url.origin!==origin){unexpected.push(url.origin+url.pathname);return route.abort();}
  if(!url.pathname.startsWith('/api/'))return route.continue();
  if(url.pathname==='/api/status'&&request.method()==='GET')return route.fulfill({json:status});
  calls.push(url.pathname);
  if(url.pathname==='/api/session-login'){
   status.cloudSession={enabled:true,state:'login_open',message:'请本人完成一次登录'};
   return route.fulfill({json:{ok:true,result:{message:'隔离测试：模拟专用窗口，未打开真实窗口'}}});
  }
  if(url.pathname==='/api/session-login-cancel'){
   status.cloudSession={enabled:false,state:'unconfigured',message:''};
   return route.fulfill({json:{ok:true,result:{message:'已取消登录'}}});
  }
  unexpected.push(request.method()+' '+url.pathname);return route.fulfill({status:400,json:{error:'unexpected isolated UI request'}});
 });
 let loaded=false;
 const showSettings=async()=>{
  if(loaded)await page.reload();else{await page.goto(origin+'/#settings');loaded=true;}
  const expected={unconfigured:'尚未连接后台听悟',ready:'后台听悟已连接',login_required:'听悟登录需要本人验证',starting:'正在连接后台听悟…',error:'后台听悟暂未连接'}[status.cloudSession.state];
  await page.waitForFunction(expected=>document.querySelector('#cloud-session-status').textContent===expected,expected);await page.locator('.connection-fold').evaluate(element=>element.open=true);
 };
 await showSettings();assert.deepEqual(calls,[]);
 assert.equal(await page.locator('#session-login').textContent(),'连接后台听悟');assert.equal(await page.locator('#legacy-connection').isVisible(),true);assert.equal(await page.locator('#session-login-cancel').isVisible(),false);
 assert.match(await page.locator('#local-upload-summary').textContent(),/请保留一个已登录的听悟后台标签页/);
 await page.locator('#session-login').click();await page.waitForFunction(()=>!document.querySelector('#session-login-cancel').hidden);
 assert.deepEqual(calls,['/api/session-login']);assert.equal(await page.locator('#session-login').isDisabled(),true);assert.equal(await page.locator('#legacy-connection').isVisible(),false);assert.match(await page.locator('#cloud-session-help').textContent(),/请在专用窗口完成一次登录，成功后自动转入后台/);
 assert.match(await page.locator('#local-upload-summary').textContent(),/本人验证/);assert.doesNotMatch(await page.locator('#local-upload-summary').textContent(),/请保留一个已登录/);
 await page.locator('#session-login-cancel').click();await page.waitForFunction(()=>document.querySelector('#session-login-cancel').hidden);assert.deepEqual(calls,['/api/session-login','/api/session-login-cancel']);assert.equal(await page.locator('#legacy-connection').isVisible(),true);
 await page.locator('#session-login').click();await page.waitForFunction(()=>!document.querySelector('#session-login-cancel').hidden);
 status.cloudSession={enabled:true,state:'ready',lastVerifiedAt:Date.parse('2027-06-15T10:00:00+08:00')};await showSettings();
 assert.equal(await page.locator('#cloud-session-status').textContent(),'后台听悟已连接');assert.match(await page.locator('#cloud-session-help').textContent(),/不用保留日常 Chrome 的听悟标签页/);assert.equal(await page.locator('#cloud-session-verified').isVisible(),true);assert.equal(await page.locator('#legacy-connection').isVisible(),false);assert.equal(await page.locator('#session-login').textContent(),'重新连接');assert.equal(await page.locator('#session-login-cancel').isVisible(),false);assert.equal(calls.filter(path=>path==='/api/session-login').length,2);
 assert.doesNotMatch(await page.locator('#local-upload-summary').textContent(),/请保留一个已登录|允许 Apple/);
 status.cloudSession={enabled:true,state:'login_required'};await showSettings();assert.match(await page.locator('#cloud-session-help').textContent(),/由本人在专用窗口完成验证/);assert.match(await page.locator('#local-upload-summary').textContent(),/本人验证/);assert.equal(await page.locator('#session-login').isDisabled(),false);assert.equal(calls.filter(path=>path==='/api/session-login').length,2);
 await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 status.cloudSession={enabled:true,state:'starting'};await showSettings();assert.equal(await page.locator('#session-login').isDisabled(),true);assert.equal(await page.locator('#session-login-cancel').isVisible(),false);
 status.cloudSession={enabled:true,state:'error',message:'隔离测试：连接暂不可用'};await showSettings();assert.equal(await page.locator('#session-login').isDisabled(),false);assert.match(await page.locator('#cloud-session-help').textContent(),/连接暂不可用/);assert.equal(await page.locator('#legacy-connection').isVisible(),false);
 assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);console.log('PASS: manual session connection only, one-time login guidance, cancellation, ready/expired/starting/error states, conditional legacy-tab guidance, upload backlog messaging and mobile layout. No real login window or cloud request opened.');
}finally{
 await browser?.close();
 if(child.exitCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await exited;}
 await rm(dir,{recursive:true,force:true});
}

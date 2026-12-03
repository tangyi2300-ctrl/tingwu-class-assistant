import test from 'node:test';
import assert from 'node:assert/strict';
import {requestTingwu,setBackgroundSession} from '../desktop/tingwu-api.mjs';

const body={action:'getTransList',version:'1.0',pageNo:1,pageSize:1};
function fake({tabs=[{windowId:1,tabId:2,url:'https://tingwu.aliyun.com/home'}],launchError,result={data:{code:0,data:[],total:0}}}={}){
 const calls=[];
 const call=async(operation,payload)=>{
  calls.push({operation,script:payload?.script});
  if(operation==='tabs')return tabs;
  if(payload.script.includes('fetch(')){if(launchError)throw launchError;return 'started';}
  if(payload.script.startsWith('delete '))return 'cleaned';
  return JSON.stringify(result);
 };
 return {call,calls};
}
test('missing Tingwu tab is an unsent request and never injects a fetch',async()=>{
 const f=fake({tabs:[]});
 await assert.rejects(requestTingwu(body,f),e=>e.code==='TINGWU_NO_TAB'&&e.notDispatched===true&&e.connectionReason==='tab');
 assert.equal(f.calls.length,1);
});
test('a tab closing or explicit JavaScript refusal before injection is safe to recover',async()=>{
 for(const [message,code] of [['听悟标签页已关闭','TINGWU_NO_TAB'],['请开启 Chrome「显示 → 开发者 → 允许 Apple 事件中的 JavaScript」','TINGWU_SCRIPT_DISABLED']]){
  const f=fake({launchError:Error(message)});
  await assert.rejects(requestTingwu(body,f),e=>e.code===code&&e.notDispatched===true);
 }
});
test('a JavaScript timeout remains ambiguous and is not marked unsent',async()=>{
 const f=fake({launchError:Error('JavaScript 响应超时')});
 await assert.rejects(requestTingwu(body,f),e=>e.message==='JavaScript 响应超时'&&!e.notDispatched&&!e.safeToRetry);
});
test('explicit authentication rejection is distinguished from an unknown create result',async()=>{
 for(const result of [{data:{code:401,message:'Not login.'}},{error:'听悟请求失败 HTTP 401'}]){
  const f=fake({result});
  await assert.rejects(requestTingwu(body,f),e=>e.code==='TINGWU_NOT_LOGGED_IN'&&e.safeToRetry===true&&!e.notDispatched);
  assert.ok(f.calls.at(-1).script.startsWith('delete '));
 }
 const f=fake({result:{error:'听悟页面已重新加载，请稍后重试'}});
 await assert.rejects(requestTingwu(body,f),e=>!e.notDispatched&&!e.safeToRetry);
});
test('the existing request succeeds after the connection returns and cleans its in-page task',async()=>{
 const f=fake(),result=await requestTingwu(body,f);
 assert.equal(result.code,0);assert.deepEqual(result.data,[]);assert.ok(f.calls.at(-1).script.startsWith('delete '));
});
test('failure while locating a tab is provably before dispatch',async()=>{
 await assert.rejects(requestTingwu(body,{call:async()=>{throw Error('日常 Chrome 尚未运行');}}),e=>e.notDispatched===true&&e.code==='TINGWU_NO_TAB');
});
test('a verified background provider handles the whole request without a daily browser',async t=>{
 t.after(()=>setBackgroundSession(null));
 const f=fake({result:{data:{code:0,data:[{transId:'fictional-record'}],total:1}}});let remembered;
 setBackgroundSession({enabled:true,call:f.call,rememberRecords:async records=>{remembered=records;}});
 const result=await requestTingwu(body);
 assert.equal(result.total,1);assert.deepEqual(remembered,[{transId:'fictional-record'}]);assert.equal(f.calls[0].operation,'tabs');
 assert.ok(f.calls.at(-1).script.startsWith('delete '));
});
test('provider selection stays fixed when login mode changes during a request',async t=>{
 t.after(()=>setBackgroundSession(null));const f=fake();
 const provider={enabled:true,call:async(...args)=>{provider.enabled=false;return f.call(...args);}};
 setBackgroundSession(provider);assert.equal((await requestTingwu(body)).code,0);assert.ok(f.calls.length>=4);
});
test('an explicitly injected caller takes precedence over the configured provider',async t=>{
 t.after(()=>setBackgroundSession(null));setBackgroundSession({enabled:true,call:()=>{throw Error('must not be called');}});
 assert.equal((await requestTingwu(body,fake())).code,0);
});
test('background login rejection requests silent recovery without retrying the dispatched request',async t=>{
 t.after(()=>setBackgroundSession(null));let recovery=0;
 const f=fake({result:{data:{code:'CMN.NotLogin',message:'Not login.'}}});
 setBackgroundSession({enabled:true,call:f.call,markLoginRequired:async()=>{recovery++;}});
 await assert.rejects(requestTingwu(body),e=>e.code==='TINGWU_NOT_LOGGED_IN'&&e.safeToRetry&&!e.notDispatched);
 assert.equal(recovery,1);assert.equal(f.calls.filter(c=>c.script?.includes('fetch(')).length,1);
});
test('a background script execution failure stays ambiguous without falling back or replaying',async t=>{
 t.after(()=>setBackgroundSession(null));const f=fake({launchError:Error('后台请求结果未确认')});
 setBackgroundSession({enabled:true,call:f.call});
 await assert.rejects(requestTingwu(body),e=>!e.notDispatched&&!e.safeToRetry);
 assert.equal(f.calls.filter(c=>c.script?.includes('fetch(')).length,1);
});
test('optional anchor persistence cannot change a confirmed API response',async t=>{
 t.after(()=>setBackgroundSession(null));const f=fake();
 setBackgroundSession({enabled:true,call:f.call,rememberRecords:async()=>{throw Error('private metadata unavailable');}});
 assert.equal((await requestTingwu(body)).code,0);
});
test('older list pages cannot displace recent account verification anchors',async t=>{
 t.after(()=>setBackgroundSession(null));const f=fake({result:{data:{code:0,data:[{transId:'old-record'}],total:101}}});let remembered=false;
 setBackgroundSession({enabled:true,call:f.call,rememberRecords:async()=>{remembered=true;}});
 assert.equal((await requestTingwu({...body,pageNo:2})).total,101);assert.equal(remembered,false);
});
test('typed polling failures cannot reclassify an earlier dispatched request as unsent or safely rejected',async()=>{
 for(const code of ['TINGWU_NOT_LOGGED_IN','TINGWU_BACKGROUND_UNAVAILABLE']){
  let fetches=0;
  const call=async(operation,payload)=>{
   if(operation==='tabs')return [{windowId:'background',tabId:1,url:'https://tingwu.aliyun.com/home'}];
   if(payload.script.includes('fetch(')){fetches++;return 'started';}
   if(payload.script.startsWith('delete '))return 'cleaned';
   throw Object.assign(Error('poll cannot run'),{code,notDispatched:true,safeToRetry:true,connectionReason:'login'});
  };
  await assert.rejects(requestTingwu(body,{call}),error=>error.resultUnconfirmed===true&&!error.notDispatched&&!error.safeToRetry&&error.code===code);
  assert.equal(fetches,1);
 }
});

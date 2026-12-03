import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {initializeBackgroundSession} from '../desktop/background-session-init.mjs';
import {setBackgroundSession,requestTingwu} from '../desktop/tingwu-api.mjs';

test('cloud initialization failure stays isolated and an intact session passes through unchanged',async()=>{
 const options={dir:'/unused-unit/background-profile',executablePath:'/unused-unit/Chrome'};let creates=0;
 const fallback=await initializeBackgroundSession(options,{create:async received=>{creates++;assert.equal(received,options);throw Error('synthetic invalid config');}});
 assert.equal(creates,1);assert.equal(fallback.enabled,true);assert.equal(fallback.loginInProgress,false);assert.equal((await fallback.status()).phase,'error');
 await fallback.close();await fallback.rememberRecords([{transId:'unit-record'}]);await fallback.markLoginRequired();
 const healthy={enabled:false,call:async()=>[],status:async()=>({phase:'disabled'})};assert.equal(await initializeBackgroundSession(options,{create:async()=>healthy}),healthy);
 const malformed=await initializeBackgroundSession(options,{create:async()=>null});assert.equal(malformed.enabled,true);assert.equal((await malformed.status()).phase,'error');
});

test('configuration errors and disabled login actions never expose the original path, token, or notes',async()=>{
 const sensitive='private-profile-path token=unit-secret private-note-body';
 const s=await initializeBackgroundSession({dir:'/unused-unit/profile'},{create:async()=>{throw Error(sensitive);}});
 const status=await s.status();assert.match(status.message,/设置暂不可用/);assert.doesNotMatch(JSON.stringify(status),/private-profile-path|unit-secret|private-note-body/);
 for(const action of [()=>s.call('tabs'),()=>s.call('script',{script:sensitive}),()=>s.startLogin({expectedTransIds:['unit-record']}),()=>s.cancelLogin()]){
  await assert.rejects(action,error=>{
   assert.doesNotMatch(error.message,/private-profile-path|unit-secret|private-note-body/);assert.equal(error.cause,undefined);assert.equal(error.notDispatched,true);return true;
  });
 }
});

test('the unavailable session keeps API routing away from the daily browser',async t=>{
 // Trap all subprocess launches so even a routing regression cannot invoke
 // AppleScript, a real browser, or the user's installed helper in this test.
 let launches=0;
 const replacement=t.mock.method(childProcess,'spawn',()=>{launches++;throw Error('legacy subprocess blocked by isolated test');});syncBuiltinESMExports();
 t.after(()=>{setBackgroundSession(null);replacement.mock.restore();syncBuiltinESMExports();});
 const s=await initializeBackgroundSession({dir:'/unused-unit/profile'},{create:async()=>{throw Error('synthetic config failure');}});
 setBackgroundSession(s);
 await assert.rejects(requestTingwu({action:'getTransList',version:'1.0',pageNo:1,pageSize:1}),error=>error.code==='TINGWU_BACKGROUND_UNAVAILABLE'&&error.connectionReason==='background'&&error.notDispatched===true);
 assert.equal(launches,0);assert.equal(s.enabled,true);
});

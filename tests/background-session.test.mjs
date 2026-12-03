import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,readFile,writeFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createBackgroundSession} from '../desktop/background-session.mjs';

const HOME='https://tingwu.aliyun.com/home',known='unit-managed-record',other='unit-other-record';
const hash=id=>createHash('sha256').update(id).digest('hex');
const success=(ids=[known],extra={})=>({code:0,data:ids.map(transId=>({transId})),total:ids.length,...extra});
const turn=()=>new Promise(resolve=>setTimeout(resolve,1));
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
async function until(check){for(let i=0;i<1000;i++){if(await check())return;await turn();}assert.fail('isolated session did not settle');}
async function fixture(t,{enabled=false,hashes=[hash(known)],response}={}){
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-session-unit-'));
 if(enabled)await writeFile(path.join(dir,'config.json'),JSON.stringify({version:1,enabled:true,accountRecordHashes:hashes}),{mode:0o600});
 const f={dir,calls:[],contexts:[],clock:Date.parse('2030-05-13T09:55:00+08:00'),response:response||(()=>success()),scriptResult:'unit-script-result',scripts:[]};
 class Page extends EventEmitter{
  constructor(context){super();this.context=context;this.location='about:blank';this.closed=false;this.gotos=[];this.probes=[];}
  url(){return this.location;}
  isClosed(){return this.closed;}
  async goto(url,options){this.gotos.push({url,options});if(f.gotoError){this.location='chrome-error://chromewebdata/';throw Error('synthetic Chrome network failure');}this.location=url;return null;}
  async evaluate(value,arg){
   if(typeof value==='function'&&typeof arg?.source==='string'){
    if(f.executionOriginChanged)return {guard:'origin_changed'};
    f.scripts.push(arg.source);const result=f.scriptHandler?await f.scriptHandler(this,arg.source):f.scriptResult;return {guard:'executed',value:result};
   }
   if(typeof value==='function'){this.probes.push(arg);return f.response(this.context,arg,this.probes.length);}
   f.scripts.push(value);if(f.scriptHandler)return f.scriptHandler(this,value);return f.scriptResult;
  }
  async close(){if(!this.closed){this.closed=true;this.emit('close');}}
 }
 class Context extends EventEmitter{
  constructor(options){super();this.options=options;this.page=new Page(this);this.closed=false;this.closeCount=0;}
  pages(){return this.page.closed?[]:[this.page];}
  async newPage(){this.page=new Page(this);return this.page;}
  async close(){this.closeCount++;if(!this.closed){this.closed=true;await this.page.close();this.emit('close');}}
 }
 f.context=options=>{const c=new Context(options);f.contexts.push(c);return c;};
 f.launch=async(profile,options)=>{f.calls.push({profile,options});return f.context(options);};
 f.make=async options=>{
  const session=await createBackgroundSession({dir,executablePath:'/unused-unit/GoogleChrome',launch:(...args)=>f.launch(...args),now:()=>f.clock,pause:async ms=>{f.clock+=ms;await turn();},...options});
  f.sessions??=[];f.sessions.push(session);return session;
 };
 f.raw=async()=>JSON.parse(await readFile(path.join(dir,'config.json'),'utf8'));
 t.after(async()=>{for(const s of f.sessions||[])await s.close();await rm(dir,{recursive:true,force:true});});
 return f;
}

test('a new disabled session creates private storage without launching or inspecting any browser',async t=>{
 const f=await fixture(t),s=await f.make();assert.equal(s.enabled,false);assert.equal(s.loginInProgress,false);assert.equal((await s.status()).phase,'disabled');assert.deepEqual(await s.call('tabs'),[]);
 await assert.rejects(s.call('script',{windowId:'background',tabId:1,script:'unit-script'}),e=>e.code==='TINGWU_NOT_LOGGED_IN'&&e.notDispatched===true);assert.equal(f.calls.length,0);
 assert.equal((await stat(f.dir)).mode&0o777,0o700);assert.equal((await stat(path.join(f.dir,'profile'))).mode&0o777,0o700);assert.equal((await stat(path.join(f.dir,'config.json'))).mode&0o777,0o600);
 assert.deepEqual(await f.raw(),{version:1,enabled:false,accountRecordHashes:[]});
});

test('only explicit login opens a headful profile; both identity checks precede enabling it',async t=>{
 const f=await fixture(t),s=await f.make();
 const result=await s.startLogin({expectedTransIds:[known]});assert.match(result.message,/已请求打开/);
 await until(async()=> (await s.status()).phase==='ready');
 assert.deepEqual(f.calls.map(c=>c.options.headless),[false,true]);assert.equal(f.contexts[0].closed,true);assert.equal(f.contexts[1].closed,false);assert.equal(s.enabled,true);assert.equal(s.loginInProgress,false);
 for(const call of f.calls){assert.equal(call.profile,path.join(f.dir,'profile'));assert.equal(call.options.executablePath,'/unused-unit/GoogleChrome');assert.equal(call.options.timeout,30000);assert.equal(call.options.chromiumSandbox,true);assert.deepEqual(call.options.ignoreDefaultArgs,['--use-mock-keychain','--password-store=basic']);assert.deepEqual(call.options.args,['--restore-last-session']);}
 assert.ok(f.contexts.every(c=>c.page.probes.length));const raw=await f.raw();assert.deepEqual(raw.accountRecordHashes,[hash(known)]);assert.equal(JSON.stringify(raw).includes(known),false);assert.equal(JSON.stringify(await s.status()).includes(known),false);
 const tabs=await s.call('tabs');assert.deepEqual(tabs,[{windowId:'background',tabId:1,url:HOME,title:'听悟后台会话'}]);
 assert.equal(await s.call('script',{...tabs[0],script:'trusted-unit-script'}),'unit-script-result');assert.deepEqual(f.scripts,['trusted-unit-script']);
});

test('login startup is nonblocking and cancelling closes a context which resolves late',async t=>{
 const f=await fixture(t),pending=deferred();f.launch=async(profile,options)=>{f.calls.push({profile,options});return pending.promise;};
 const s=await f.make();await s.startLogin({expectedTransIds:[known]});await until(()=>f.calls.length===1);assert.equal(s.loginInProgress,true);
 const cancel=s.cancelLogin();assert.equal(s.loginInProgress,false);const late=f.context({headless:false});pending.resolve(late);await cancel;await turn();
 assert.equal(late.closed,true);assert.equal(s.enabled,false);assert.equal((await f.raw()).enabled,false);assert.equal(f.calls.length,1);assert.equal(late.page.probes.length,0);
});

test('explicit background-only verification enables an existing profile without any headful launch',async t=>{
 const pending=deferred(),f=await fixture(t,{response:()=>pending.promise}),s=await f.make();
 const result=await s.startLogin({expectedTransIds:[known],backgroundOnly:true});assert.match(result.message,/后台核对/);assert.doesNotMatch(result.message,/已请求打开/);
 assert.equal((await s.status()).phase,'verifying');assert.equal(s.loginInProgress,true);assert.equal(s.enabled,false);
 await until(()=>f.contexts[0]?.page.probes.length===1);assert.deepEqual(f.calls.map(c=>c.options.headless),[true]);assert.equal((await f.raw()).enabled,false);
 pending.resolve(success());await until(async()=>(await s.status()).phase==='ready');
 assert.equal(s.enabled,true);assert.equal(s.loginInProgress,false);assert.deepEqual((await f.raw()).accountRecordHashes,[hash(known)]);assert.equal((await s.call('tabs'))[0].windowId,'background');assert.deepEqual(f.scripts,[]);
});

test('background-only verification of a logged-out or wrong account never opens a login window or enables it',async t=>{
 for(const response of [{code:'CMN.NotLogin',message:'Not login.'},success([other])]){
  const f=await fixture(t,{response:()=>response}),s=await f.make();await s.startLogin({expectedTransIds:[known],backgroundOnly:true});await until(()=>!s.loginInProgress);
  assert.equal(s.enabled,false);assert.equal((await f.raw()).enabled,false);assert.equal((await s.status()).phase,'disabled');assert.deepEqual(f.calls.map(c=>c.options.headless),[true]);assert.ok(f.contexts.every(c=>c.closed));assert.deepEqual(f.scripts,[]);
 }
});

test('background-only revalidation cannot replace an enabled session account binding',async t=>{
 const f=await fixture(t,{enabled:true,response:()=>success([other])}),s=await f.make();
 await s.startLogin({expectedTransIds:[other],backgroundOnly:true});await until(()=>!s.loginInProgress);
 assert.equal(s.enabled,true);assert.equal((await s.status()).phase,'login_required');assert.deepEqual((await f.raw()).accountRecordHashes,[hash(known)]);assert.deepEqual(f.calls.map(c=>c.options.headless),[true]);
});

test('cancelling background-only verification cannot enable it after a late account response',async t=>{
 const pending=deferred(),f=await fixture(t,{response:()=>pending.promise}),s=await f.make();
 await s.startLogin({expectedTransIds:[known],backgroundOnly:true});await until(()=>f.contexts[0]?.page.probes.length===1);await s.cancelLogin();pending.resolve(success());await turn();
 assert.equal(s.enabled,false);assert.equal((await f.raw()).enabled,false);assert.equal(f.contexts[0].closed,true);assert.deepEqual(f.calls.map(c=>c.options.headless),[true]);
});

test('an empty account anchor list cannot open a login window or enable another account',async t=>{
 const f=await fixture(t),s=await f.make();
 for(const expectedTransIds of [[],undefined,['bad/id']])await assert.rejects(s.startLogin({expectedTransIds}),e=>e.code==='BACKGROUND_ACCOUNT_UNKNOWN'&&e.notDispatched===true);
 assert.equal(f.calls.length,0);assert.equal(s.enabled,false);
});

test('wrong or empty account records time out without enabling or launching headless',async t=>{
 for(const ids of [[other],[]]){
  const f=await fixture(t,{response:()=>success(ids)}),s=await f.make({pause:async()=>{f.clock+=150000;await turn();}});
  await s.startLogin({expectedTransIds:[known]});await until(()=>!s.loginInProgress);
  assert.equal(s.enabled,false);assert.equal((await f.raw()).enabled,false);assert.deepEqual(f.calls.map(c=>c.options.headless),[false]);assert.equal(f.contexts[0].closed,true);assert.doesNotMatch(JSON.stringify(await s.status()),new RegExp(other));
 }
});

test('a failed headless second check cannot persist headful-only success',async t=>{
 const f=await fixture(t,{response:context=>success(context.options.headless?[other]:[known])}),s=await f.make();
 await s.startLogin({expectedTransIds:[known]});await until(()=>!s.loginInProgress);
 assert.deepEqual(f.calls.map(c=>c.options.headless),[false,true]);assert.equal(s.enabled,false);assert.equal((await f.raw()).enabled,false);assert.ok(f.contexts.every(c=>c.closed));
});

test('closing the user login window cancels polling and cannot create a hidden replacement',async t=>{
 const f=await fixture(t,{response:()=>success([other])}),paused=deferred(),s=await f.make({pause:()=>paused.promise});
 await s.startLogin({expectedTransIds:[known]});await until(()=>f.contexts[0]?.page.probes.length===1);
 await f.contexts[0].page.close();await until(()=>!s.loginInProgress);paused.resolve();await turn();
 assert.equal((await s.status()).phase,'disabled');assert.equal(f.calls.length,1);assert.equal((await f.raw()).enabled,false);assert.equal(f.contexts[0].closed,true);
});

test('normal calls are blocked during headful login and never execute an upload script there',async t=>{
 const f=await fixture(t,{response:()=>success([other])}),paused=deferred(),s=await f.make({pause:()=>paused.promise});
 await s.startLogin({expectedTransIds:[known]});await until(()=>f.contexts[0]?.page.probes.length===1);
 await assert.rejects(s.call('script',{windowId:'background',tabId:1,script:'must-not-run'}),e=>e.code==='TINGWU_NOT_LOGGED_IN'&&e.notDispatched===true);
 assert.deepEqual(f.scripts,[]);await s.cancelLogin();paused.resolve();assert.equal(f.calls.length,1);
});

test('an enabled cold start uses headless only and concurrent ensure calls share one context',async t=>{
 const f=await fixture(t,{enabled:true}),pending=deferred();f.launch=async(profile,options)=>{f.calls.push({profile,options});return pending.promise;};
 const s=await f.make(),one=s.call('tabs'),two=s.call('tabs');await until(()=>f.calls.length===1);const c=f.context(f.calls[0].options);pending.resolve(c);
 assert.deepEqual(await one,await two);assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.headless,true);assert.equal((await s.status()).phase,'ready');
 await s.close();assert.equal((await f.raw()).enabled,true);assert.equal(c.closed,true);
});

test('a cold session permits existing login cookies to refresh before declaring login required',async t=>{
 const f=await fixture(t,{enabled:true,response:(_context,_page,n)=>n===1?{code:401,message:'Not login.'}:success()}),s=await f.make();
 assert.equal((await s.call('tabs'))[0].windowId,'background');assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.headless,true);assert.equal(f.contexts[0].page.gotos.length,2);assert.equal((await s.status()).phase,'ready');
});

test('network or unknown verification failures remain recoverable without asking for another login',async t=>{
 for(const response of [null,{probeError:'unavailable'},{code:500,message:'temporary server failure'}]){
  const f=await fixture(t,{enabled:true,response:()=>response}),s=await f.make();
  await assert.rejects(s.call('tabs'),e=>e.code==='TINGWU_BACKGROUND_UNAVAILABLE'&&e.notDispatched===true);assert.equal(s.enabled,true);assert.equal((await s.status()).phase,'idle');
  f.response=()=>success();assert.equal((await s.call('tabs'))[0].windowId,'background');assert.equal((await s.status()).phase,'ready');assert.ok(f.calls.every(c=>c.options.headless));
 }
});

test('network failure during silent revalidation can recover on the next ordinary call',async t=>{
 const f=await fixture(t,{enabled:true}),s=await f.make();await s.call('tabs');f.response=()=>{throw Error('synthetic offline');};await s.markLoginRequired();
 assert.equal((await s.status()).phase,'idle');assert.equal(s.enabled,true);f.response=()=>success();await s.call('tabs');assert.equal((await s.status()).phase,'ready');assert.ok(f.calls.every(c=>c.options.headless));
});

test('a Chrome network error page is temporary unavailability rather than an expired login',async t=>{
 const f=await fixture(t,{enabled:true});f.gotoError=true;const s=await f.make();
 await assert.rejects(s.call('tabs'),e=>e.code==='TINGWU_BACKGROUND_UNAVAILABLE');assert.equal((await s.status()).phase,'idle');
 f.gotoError=false;await s.call('tabs');assert.equal((await s.status()).phase,'ready');assert.ok(f.calls.every(c=>c.options.headless));
});

test('expired sessions remain enabled but login_required without repeatedly opening windows',async t=>{
 const f=await fixture(t,{enabled:true,response:()=>({code:'CMN.NotLogin',message:'Not login.'})}),s=await f.make();
 await assert.rejects(s.call('tabs'),e=>e.code==='TINGWU_NOT_LOGGED_IN'&&e.notDispatched===true);assert.equal((await s.status()).phase,'login_required');assert.equal(s.enabled,true);
 for(let i=0;i<3;i++){await s.markLoginRequired();await assert.rejects(s.call('tabs'),/需要登录/);}
 assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.headless,true);assert.equal((await f.raw()).enabled,true);
});

test('markLoginRequired blocks new scripts while silently verifying the same private profile',async t=>{
 const f=await fixture(t,{enabled:true}),s=await f.make();await s.call('tabs');const recovery=s.markLoginRequired();
 await assert.rejects(s.call('script',{windowId:'background',tabId:1,script:'must-wait'}),e=>e.notDispatched===true);await recovery;
 assert.equal((await s.status()).phase,'ready');assert.equal(f.calls.length,2);assert.ok(f.calls.every(c=>c.options.headless));assert.deepEqual(f.scripts,[]);
});

test('relogin keeps the original account binding even if new expected IDs name another account',async t=>{
 const f=await fixture(t,{enabled:true,response:()=>success([other])}),s=await f.make({pause:async()=>{f.clock+=150000;await turn();}});
 await s.startLogin({expectedTransIds:[other]});await until(()=>!s.loginInProgress);
 assert.equal(s.enabled,true);assert.equal((await s.status()).phase,'login_required');assert.deepEqual((await f.raw()).accountRecordHashes,[hash(known)]);assert.deepEqual(f.calls.map(c=>c.options.headless),[false]);
});

test('identity verification can find a managed recording beyond the first page',async t=>{
 const f=await fixture(t,{enabled:true,response:(_context,pageNo)=>pageNo===1?success([other],{total:2}):success([known],{total:2})}),s=await f.make();
 await s.call('tabs');assert.deepEqual(f.contexts[0].page.probes,[1,2]);assert.equal((await s.status()).phase,'ready');
});

test('leaving the exact Tingwu origin refuses evaluation before dispatch',async t=>{
 const f=await fixture(t,{enabled:true}),s=await f.make();await s.call('tabs');f.contexts[0].page.location='https://tingwu.aliyun.com.invalid.example/home';
 await assert.rejects(s.call('script',{windowId:'background',tabId:1,script:'must-not-run'}),e=>e.code==='TINGWU_NOT_LOGGED_IN'&&e.notDispatched===true);assert.deepEqual(f.scripts,[]);assert.equal((await s.status()).phase,'login_required');
});

test('a redirect between the Node check and browser evaluation cannot run the trusted source',async t=>{
 const f=await fixture(t,{enabled:true}),s=await f.make();await s.call('tabs');f.executionOriginChanged=true;
 await assert.rejects(s.call('script',{windowId:'background',tabId:1,script:'must-not-run-on-other-origin'}),e=>e.code==='TINGWU_NOT_LOGGED_IN'&&e.notDispatched===true);assert.deepEqual(f.scripts,[]);
});

test('a script crash is redacted and ambiguous, never replayed; the next call reopens headless',async t=>{
 const f=await fixture(t,{enabled:true}),s=await f.make();await s.call('tabs');
 f.scriptHandler=(page,script)=>{page.emit('crash');throw Error('secret-value '+script+' https://private.example/?token=unit-secret');};
 await assert.rejects(s.call('script',{windowId:'background',tabId:1,script:'sensitive-note-script'}),e=>e.code==='BACKGROUND_SESSION_ERROR'&&!e.notDispatched&&!e.safeToRetry&&!/secret|sensitive|private/.test(e.message));
 await s.call('tabs');assert.equal(f.scripts.length,1);assert.equal(f.calls.length,2);assert.ok(f.calls.every(c=>c.options.headless));assert.equal(f.contexts[0].closed,true);
});

test('cancelling after the headless probe started cannot commit enabled=true later',async t=>{
 const pending=deferred(),f=await fixture(t,{response:context=>context.options.headless?pending.promise:success()}),s=await f.make();
 await s.startLogin({expectedTransIds:[known]});await until(()=>f.contexts[1]?.page.probes.length===1);
 await s.cancelLogin();pending.resolve(success());await turn();assert.equal(s.enabled,false);assert.equal((await f.raw()).enabled,false);assert.equal(f.contexts[1].closed,true);
});

test('rememberRecords updates only a ready verified context and persists hashes for later cold starts',async t=>{
 const f=await fixture(t,{enabled:true}),s=await f.make();await s.rememberRecords([{transId:other}]);assert.deepEqual((await f.raw()).accountRecordHashes,[hash(known)]);
 await s.call('tabs');await s.rememberRecords([{transId:'unit-recent-record'}]);const raw=await f.raw();assert.ok(raw.accountRecordHashes.includes(hash('unit-recent-record')));assert.equal(JSON.stringify(raw).includes('unit-recent-record'),false);
 await s.close();f.response=()=>success(['unit-recent-record']);const restarted=await f.make();await restarted.call('tabs');assert.equal((await restarted.status()).phase,'ready');
});

test('launch failures never expose raw Playwright errors, scripts, or private profile paths',async t=>{
 const f=await fixture(t),s=await f.make({launch:async()=>{throw Error('browser launch failed /private/unit/profile token=unit-secret');}});
 await s.startLogin({expectedTransIds:[known]});await until(()=>!s.loginInProgress);assert.equal(s.enabled,false);assert.doesNotMatch(JSON.stringify(await s.status()),/private\/unit|unit-secret|browser launch/);
 assert.equal((await s.status()).lastFailureStage,'launch');assert.equal((await s.status()).lastFailureKind,'other');
});

test('the outer launch deadline permits the SDK startup interval plus a separate grace period',async t=>{
 const f=await fixture(t),normal=f.launch;f.launch=async(...args)=>{await new Promise(resolve=>setTimeout(resolve,70));return normal(...args);};
 const s=await f.make({launchTimeoutMs:50,launchTimeoutGraceMs:100});await s.startLogin({expectedTransIds:[known],backgroundOnly:true});await until(async()=>(await s.status()).phase==='ready');
 assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.timeout,50);assert.equal(s.enabled,true);assert.equal((await s.status()).lastFailureStage,null);assert.equal((await s.status()).lastFailureKind,null);
});

test('SDK startup timeout diagnostics contain only safe stage and kind values',async t=>{
 const f=await fixture(t),s=await f.make({launch:async()=>{throw Object.assign(Error('/private/unit/profile token=unit-secret'),{name:'TimeoutError'});}});
 await s.startLogin({expectedTransIds:[known],backgroundOnly:true});await until(()=>!s.loginInProgress);
 const status=await s.status();assert.equal(status.lastFailureStage,'launch');assert.equal(status.lastFailureKind,'timeout');assert.equal(s.enabled,false);assert.doesNotMatch(JSON.stringify(status),/private\/unit|unit-secret/);
});

test('a timed-out launch keeps a cleanup barrier until its late context is closed',async t=>{
 const f=await fixture(t),pending=deferred(),normal=f.launch;
 f.launch=async(profile,options)=>{f.calls.push({profile,options});return pending.promise;};
 const s=await f.make({launchTimeoutMs:50,launchTimeoutGraceMs:5});await s.startLogin({expectedTransIds:[known]});
 await until(()=>!s.loginInProgress);assert.equal((await s.status()).lastFailureStage,'launch');assert.equal((await s.status()).lastFailureKind,'timeout');
 await s.startLogin({expectedTransIds:[known]});await until(()=>!s.loginInProgress);assert.equal(f.calls.length,1,'an unresolved launch must block a second launch for the same profile');
 const late=f.context({headless:false});pending.resolve(late);await until(()=>late.closed);
 f.launch=normal;await s.startLogin({expectedTransIds:[known]});await until(async()=> (await s.status()).phase==='ready');assert.deepEqual(f.calls.map(c=>c.options.headless),[false,false,true]);
});

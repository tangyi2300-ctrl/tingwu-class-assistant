import {mkdir,chmod,readFile,writeFile,unlink,lstat} from 'node:fs/promises';
import {renameSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';

const ORIGIN='https://tingwu.aliyun.com',HOME=ORIGIN+'/home';
const POLL_MS=3000,LOGIN_MS=300000,READ_MS=10000;
const hash=id=>createHash('sha256').update(id).digest('hex');
const onOrigin=url=>{try{return new URL(url).origin===ORIGIN;}catch{return false;}};
const validHashes=values=>Array.isArray(values)&&values.length>0&&values.every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v));
const required=()=>Object.assign(Error('听悟后台会话需要登录，请在听课搭子中登录原听悟账号'),{code:'TINGWU_NOT_LOGGED_IN',connectionReason:'login',notDispatched:true});
const unavailable=()=>Object.assign(Error('听悟后台连接暂不可用，连接恢复后会自动重试'),{code:'TINGWU_BACKGROUND_UNAVAILABLE',connectionReason:'background',notDispatched:true});
const cancelled=()=>Object.assign(Error('后台会话操作已取消'),{code:'BACKGROUND_SESSION_CANCELLED'});
const safeError=()=>Object.assign(Error('听悟后台请求未能确认完成，请稍后重试；不会自动重复提交'),{code:'BACKGROUND_SESSION_ERROR'});

// This profile is populated only by the user's explicit sign-in. No browser
// database, Cookie value, keychain secret, storageState or daily profile is read.
export async function createBackgroundSession({dir,executablePath,launch,now=Date.now,pause,launchTimeoutMs=30000,launchTimeoutGraceMs=2000}={}){
 if(!Number.isFinite(launchTimeoutMs)||launchTimeoutMs<1||!Number.isFinite(launchTimeoutGraceMs)||launchTimeoutGraceMs<0)throw Error('后台会话启动等待时间无效');
 const root=path.resolve(dir),profile=path.join(root,'profile'),file=path.join(root,'config.json');
 for(const folder of [root,profile]){
  await mkdir(folder,{recursive:true,mode:0o700});
  const info=await lstat(folder);if(!info.isDirectory()||info.isSymbolicLink())throw Error('后台会话目录无效，请检查专用目录');
  await chmod(folder,0o700);
 }
 let config={version:1,enabled:false,accountRecordHashes:[]};
 let phase='disabled',message='尚未配置听悟后台会话',lastVerifiedAt=null;
 let lastFailureStage=null,lastFailureKind=null,lastFailureToken=null;
 let generation=0,closed=false,owner=null,loginActive=false,loginBlocked=false;
 let contextQueue=Promise.resolve(),ensurePromise=null,recoveryPromise=null,loginTimer=null,inFlightLaunch=null;
 const waiters=new Set();
 const current=token=>!closed&&generation===token;
 function noteFailure(token,stage,error){
  if(!current(token))return;
  lastFailureStage=stage;lastFailureToken=token;
  lastFailureKind=error?.backgroundFailureKind==='timeout'||error?.name==='TimeoutError'?'timeout':error?.name==='TargetClosedError'?'closed':'other';
 }
 function clearFailure(){lastFailureStage=null;lastFailureKind=null;lastFailureToken=null;}
 const serial=work=>{const result=contextQueue.catch(()=>{}).then(work);contextQueue=result;return result;};
 function bounded(work,ms){
  let timer;return Promise.race([Promise.resolve(work),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(safeError(),{backgroundFailureKind:'timeout'})),Math.max(1,ms));})]).finally(()=>clearTimeout(timer));
 }
 async function persist(next,allowed=()=>true,commit=()=>{}){
  const temporary=path.join(root,'.config-'+randomUUID()+'.tmp');
  try{
   await writeFile(temporary,JSON.stringify(next),{mode:0o600,flag:'wx'});
   if(!allowed())throw cancelled();
   // No async gap is permitted between the final generation check and the
   // atomic rename/state commit: cancellation must not enable a late session.
   renameSync(temporary,file);config=next;commit();
  }finally{await unlink(temporary).catch(()=>{});}
 }
 try{
  const info=await lstat(file);if(info.isSymbolicLink()||!info.isFile())throw Error('invalid config');
  const saved=JSON.parse(await readFile(file,'utf8'));
  if(saved.version!==1||typeof saved.enabled!=='boolean')throw Error('invalid config');
  config={version:1,enabled:saved.enabled,accountRecordHashes:validHashes(saved.accountRecordHashes)?[...new Set(saved.accountRecordHashes)].slice(0,512):[]};
  if(Number.isFinite(saved.verifiedAt))config.verifiedAt=saved.verifiedAt;
  await chmod(file,0o600);
 }catch(error){
  if(error.code!=='ENOENT')throw Error('后台会话配置不可用，请检查专用配置');
  await persist(config);
 }
 if(config.enabled){phase='idle';message='后台会话将在使用时核对登录状态';lastVerifiedAt=config.verifiedAt||null;}

 function delay(ms){
  if(pause)return pause(ms);
  return new Promise(resolve=>{
   const done=()=>{clearTimeout(timer);waiters.delete(done);resolve();};
   const timer=setTimeout(done,ms);timer.unref?.();waiters.add(done);
  });
 }
 function wake(){for(const done of [...waiters])done();}
 function alive(record){return record&&!record.page.isClosed();}
 function stopLoginTimer(){if(loginTimer)clearTimeout(loginTimer);loginTimer=null;}
 async function dispose(record){
  if(!record)return;
  record.intentional=true;
  try{await bounded(record.context.close(),6000);}catch{if(!record.page?.isClosed())throw safeError();}
  if(owner===record)owner=null;
 }
 function lost(record){
  if(record.intentional||owner!==record)return;
  owner=null;
  if(loginActive&&current(record.token)){
   noteFailure(record.token,'probe',{name:'TargetClosedError'});
   generation++;loginActive=false;loginBlocked=config.enabled;stopLoginTimer();wake();
   phase=config.enabled?'login_required':'disabled';message=record.headless?'专用后台会话已关闭，后台登录未完成':'专用登录窗口已关闭，后台登录未完成';
   serial(()=>dispose(record)).catch(()=>{});
  }else{
   if(!closed&&!loginBlocked){phase='idle';message='后台会话已关闭，下次使用时将重新核对';}
   serial(()=>dispose(record)).catch(()=>{});
  }
 }
 async function replace(headless,token){
  return serial(async()=>{
   if(!current(token))throw cancelled();
   if(inFlightLaunch)throw unavailable();
   await dispose(owner);
   if(!current(token))throw cancelled();
   const start=launch||((...args)=>import('playwright-core').then(({chromium})=>chromium.launchPersistentContext(...args)));
   let context,starting;
   try{
    starting=Promise.resolve(start(profile,{executablePath,headless,timeout:launchTimeoutMs,chromiumSandbox:true,acceptDownloads:false,ignoreDefaultArgs:['--use-mock-keychain','--password-store=basic'],args:['--restore-last-session']}));
    inFlightLaunch=starting;
    context=await bounded(starting,launchTimeoutMs+launchTimeoutGraceMs);inFlightLaunch=null;
   }catch(error){
    noteFailure(token,'launch',error);
    if(starting){
     // Timing out does not prove that launch finished. Keep the profile locked
     // against a second launch until this exact attempt settles and is closed.
     starting.then(async late=>{await bounded(late.close(),6000);if(inFlightLaunch===starting)inFlightLaunch=null;},()=>{if(inFlightLaunch===starting)inFlightLaunch=null;}).catch(()=>{});
    }
    throw safeError();
   }
   if(!current(token)){await bounded(context.close(),6000).catch(()=>{});throw cancelled();}
   let page;
   try{page=context.pages().find(p=>onOrigin(p.url()))||context.pages()[0]||await bounded(context.newPage(),6000);}
   catch(error){noteFailure(token,'new_page',error);await bounded(context.close(),6000).catch(()=>{});throw safeError();}
   const record={context,page,headless,token,intentional:false};owner=record;
   context.on('close',()=>lost(record));page.on('close',()=>lost(record));page.on('crash',()=>lost(record));
   if(!current(token)){await dispose(record);throw cancelled();}
   try{await bounded(page.goto(HOME,{waitUntil:'domcontentloaded',timeout:10000}),10000);}catch(error){noteFailure(token,'navigate',error);if(!alive(record))throw safeError();}
   if(!current(token)){await dispose(record);throw cancelled();}
   return record;
  });
 }
 async function probe(record,hashes,token,deadline){
  if(!current(token))throw cancelled();
  if(!alive(record))return 'unavailable';
  if(!onOrigin(record.page.url()))return /^(?:about:blank|chrome-error:)/.test(record.page.url())?'unavailable':'login';
  const expected=new Set(hashes);let seen=0;
  for(let pageNo=1;pageNo<=100&&now()<deadline;pageNo++){
   if(!current(token))throw cancelled();
   if(!onOrigin(record.page.url()))return /^(?:about:blank|chrome-error:)/.test(record.page.url())?'unavailable':'login';
   let response;
   try{
    response=await bounded(record.page.evaluate(async pageNo=>{
     if(location.origin!=='https://tingwu.aliyun.com')return {probeError:'origin'};
     const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);
     try{
      const r=await fetch('/api/trans/request?getTransList',{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'getTransList',version:'1.0',filter:{status:[0]},preview:1,pageNo,pageSize:100}),signal:controller.signal});
      if(r.status===401)return {probeError:'login'};
      if(!r.ok)return {probeError:'unavailable'};return await r.json();
     }catch{return {probeError:'unavailable'};}finally{clearTimeout(timer);}
    },pageNo),Math.min(READ_MS,deadline-now()));
   }catch(error){noteFailure(token,'probe',error);return 'unavailable';}
   if(!current(token))throw cancelled();
   if(!alive(record))return 'unavailable';
   if(!onOrigin(record.page.url()))return /^(?:about:blank|chrome-error:)/.test(record.page.url())?'unavailable':'login';
   if(response?.probeError==='login'||response?.probeError==='origin')return 'login';
   if(String(response?.code)!=='0'||response?.success===false){
    if(/(?:^|\.)(?:NotLogin|NotLoggedIn)$|^401$/i.test(String(response?.code))||/not\s+log(?:ged\s+)?in|未登录|登录.*(?:失效|过期)|请.*登录|验证码|风控|安全验证|人机验证/i.test(String(response?.message||'')))return 'login';
    return 'unavailable';
   }
   if(!Array.isArray(response?.data))return 'unavailable';
   if(response.data.some(row=>typeof row?.transId==='string'&&expected.has(hash(row.transId))))return 'match';
   seen+=response.data.length;
   if(!Number.isFinite(response.total))return 'unavailable';
   if(!response.data.length||seen>=response.total)return 'mismatch';
  }
  return 'unavailable';
 }
 async function verifyHeadless(record,hashes,token){
  const deadline=now()+30000;let result='unavailable';
  for(let attempt=0;attempt<3&&current(token);attempt++){
   result=await probe(record,hashes,token,deadline);
   if(result==='match'||result==='mismatch')return result;
   if(!alive(record))return 'unavailable';
   if(attempt===0){try{await bounded(record.page.goto(HOME,{waitUntil:'domcontentloaded',timeout:10000}),10000);}catch{}}
   if(attempt<2)await delay(POLL_MS);
  }
  return result;
 }
 async function fail(token,text){
  if(!current(token))return;
  loginActive=false;loginBlocked=config.enabled;stopLoginTimer();wake();
  phase=config.enabled?'login_required':'disabled';message=text;
  await serial(async()=>{if(current(token))await dispose(owner);}).catch(()=>{});
 }
 async function disconnected(token){
  if(!current(token))return;
  loginActive=false;loginBlocked=false;stopLoginTimer();wake();
  phase=config.enabled?'idle':'disabled';message='听悟后台连接暂不可用，连接恢复后自动核对，无需因此重新登录';
  await serial(async()=>{if(current(token))await dispose(owner);}).catch(()=>{});
 }
 async function ensure(){
  if(closed||!config.enabled||loginActive||loginBlocked)throw required();
  if(alive(owner)&&phase==='ready'&&!onOrigin(owner.page.url())){await fail(generation,'后台页面已离开听悟，请重新核对登录');throw required();}
  if(alive(owner)&&owner.headless&&phase==='ready'&&onOrigin(owner.page.url()))return owner;
  if(ensurePromise)return ensurePromise;
  const token=generation;
  ensurePromise=(async()=>{
   if(!validHashes(config.accountRecordHashes)){await fail(token,'无法核对原听悟账号，请重新登录');throw required();}
   phase='verifying';message='正在后台核对原听悟账号';
   const record=await replace(true,token);
   const result=await verifyHeadless(record,config.accountRecordHashes,token);
   if(result==='unavailable'){await disconnected(token);throw unavailable();}
   if(result!=='match'){await fail(token,'后台登录已失效或尚未确认原账号，请重新登录');throw required();}
   if(!current(token)||loginActive||loginBlocked)throw required();
   phase='ready';message='后台会话已就绪，无需保持日常听悟网页打开';lastVerifiedAt=now();clearFailure();return record;
  })().catch(async error=>{
   if(!current(token)||error.code==='TINGWU_NOT_LOGGED_IN')throw required();
   await disconnected(token);throw unavailable();
  }).finally(()=>{ensurePromise=null;});
  return ensurePromise;
 }
 async function startLogin({expectedTransIds,backgroundOnly=false}={}){
  if(closed)throw required();
  if(!Array.isArray(expectedTransIds)||!expectedTransIds.length||expectedTransIds.length>10000||expectedTransIds.some(id=>typeof id!=='string'||!/^[\w-]{1,80}$/.test(id)))throw Object.assign(Error('没有可用于核对原听悟账号的已管理录音，暂不能开启后台登录'),{code:'BACKGROUND_ACCOUNT_UNKNOWN',notDispatched:true});
  if(loginActive)return {message:phase==='logging_in'?'专用登录正在进行，请在该窗口完成登录':'正在后台核对专用听悟会话，请稍候'};
  const hashes=config.enabled&&validHashes(config.accountRecordHashes)?config.accountRecordHashes:[...new Set(expectedTransIds.map(hash))].slice(0,512);
  const token=++generation,deadline=now()+LOGIN_MS;
  const hiddenOnly=backgroundOnly===true;
  loginActive=true;loginBlocked=true;phase=hiddenOnly?'verifying':'logging_in';message=hiddenOnly?'正在后台核对已有专用会话与原听悟账号':'正在打开专用登录窗口，请登录原听悟账号';clearFailure();wake();
  loginTimer=setTimeout(()=>{
   if(!current(token)||!loginActive)return;
   generation++;loginActive=false;loginBlocked=config.enabled;phase=config.enabled?'login_required':'disabled';message='专用登录已超时，原上传方式保持不变';wake();
   serial(()=>dispose(owner)).catch(()=>{});
  },LOGIN_MS);loginTimer.unref?.();
  (async()=>{
   let stage='launch';
   try{
    if(!hiddenOnly){
     const visible=await replace(false,token);let verified=false;stage='probe';
     while(current(token)&&loginActive&&now()<deadline&&alive(visible)){
      const result=await probe(visible,hashes,token,deadline);
      if(result==='match'){verified=true;break;}
      if(current(token)){message=result==='unavailable'?'听悟连接暂不可用，正在等待连接恢复并核对原账号':'请在专用窗口登录原听悟账号，正在等待账号核对';await delay(POLL_MS);}
     }
     if(!current(token))return;
     if(!verified){noteFailure(token,'probe');await fail(token,'未能确认原听悟账号，后台登录未启用');return;}
     phase='verifying';message='已确认原账号，正在核对无界面会话';
    }
    stage='switch';
    const hidden=await replace(true,token);
    stage='probe';
    const result=await verifyHeadless(hidden,hashes,token);
    if(result==='unavailable'){if(lastFailureToken!==token)noteFailure(token,'probe');await disconnected(token);return;}
    if(result!=='match'){noteFailure(token,'probe');await fail(token,'专用后台登录尚未通过核对，原上传方式保持不变');return;}
    stage='persist';
    await serial(async()=>{
     if(!current(token)||!loginActive||owner!==hidden||!alive(hidden)||!onOrigin(hidden.page.url()))throw cancelled();
     await persist({version:1,enabled:true,accountRecordHashes:hashes,verifiedAt:now()},()=>current(token)&&loginActive&&owner===hidden&&alive(hidden)&&onOrigin(hidden.page.url()),()=>{
      loginActive=false;loginBlocked=false;phase='ready';message='后台会话已就绪，无需保持日常听悟网页打开';lastVerifiedAt=now();stopLoginTimer();clearFailure();
     });
    });
   }catch(error){if(lastFailureToken!==token)noteFailure(token,stage,error);await fail(token,'专用后台登录未完成，原上传方式保持不变');}
  })().catch(()=>{});
  return {message:hiddenOnly?'已开始后台核对现有专用会话，无需打开登录窗口':'已请求打开专用登录窗口，请在五分钟内登录原听悟账号'};
 }
 async function cancelLogin(){
  generation++;loginActive=false;stopLoginTimer();wake();loginBlocked=config.enabled;
  phase=config.enabled?'login_required':'disabled';message='已取消专用后台登录，原上传方式保持不变';
  await serial(()=>dispose(owner)).catch(()=>{});return {message};
 }
 function markLoginRequired(){
  if(closed||!config.enabled||loginActive)return Promise.resolve();
  if(recoveryPromise)return recoveryPromise;
  if(loginBlocked&&phase==='login_required')return Promise.resolve();
  const token=++generation;loginBlocked=true;phase='verifying';message='正在后台尝试恢复听悟登录';wake();
  recoveryPromise=(async()=>{
   try{
    if(!validHashes(config.accountRecordHashes))throw required();
    const record=await replace(true,token);
    const result=await verifyHeadless(record,config.accountRecordHashes,token);
    if(result==='unavailable'){await disconnected(token);return;}
    if(result!=='match')throw required();
    if(!current(token)||loginActive)throw cancelled();
    loginBlocked=false;phase='ready';message='后台登录已恢复';lastVerifiedAt=now();clearFailure();
   }catch(error){if(error.code==='TINGWU_NOT_LOGGED_IN')await fail(token,'后台登录已失效，请在听课搭子中重新登录原账号');else await disconnected(token);}
  })().finally(()=>{recoveryPromise=null;});
  return recoveryPromise;
 }
 async function call(operation,payload={}){
  if(operation!=='tabs'&&operation!=='script')throw Object.assign(Error('不支持的后台会话操作'),{code:'BACKGROUND_OPERATION_INVALID',notDispatched:true});
  if(operation==='tabs'&&!config.enabled)return [];
  if(operation==='script'&&(typeof payload.script!=='string'||!payload.script.trim()))throw Object.assign(Error('后台脚本无效'),{code:'BACKGROUND_OPERATION_INVALID',notDispatched:true});
  const record=await ensure();
  if(loginActive||loginBlocked||closed||owner!==record||!alive(record)||!onOrigin(record.page.url()))throw required();
  if(operation==='tabs')return [{windowId:'background',tabId:1,url:record.page.url(),title:'听悟后台会话'}];
  if(payload.windowId!=='background'||payload.tabId!==1)throw Object.assign(Error('后台听悟目标已变化'),{code:'TINGWU_NOT_LOGGED_IN',connectionReason:'login',notDispatched:true});
  // Failure after evaluate starts is ambiguous. Never replay this script or
  // label it notDispatched: it may already have issued a cloud write.
  let result;
  try{
   result=await bounded(record.page.evaluate(async ({source,origin})=>{
    if(location.origin!==origin)return {guard:'origin_changed'};
    return {guard:'executed',value:await (0,eval)(source)};
   },{source:payload.script,origin:ORIGIN}),15000);
  }catch{throw safeError();}
  if(result?.guard==='origin_changed'){await fail(generation,'后台页面已离开听悟，请重新核对登录');throw required();}
  if(result?.guard!=='executed')throw safeError();
  return result.value;
 }
 async function rememberRecords(records){
  if(!Array.isArray(records)||!records.length||records.some(r=>typeof r?.transId!=='string'||!/^[\w-]{1,80}$/.test(r.transId)))return;
  const token=generation,record=owner;
  const allowed=()=>current(token)&&config.enabled&&phase==='ready'&&!loginActive&&!loginBlocked&&owner===record&&alive(record)&&record.headless&&onOrigin(record.page.url());
  if(!allowed())return;
  await serial(async()=>{
   if(!allowed())return;
   const hashes=[...new Set([...records.map(r=>hash(r.transId)),...config.accountRecordHashes])].slice(0,512);
   await persist({...config,accountRecordHashes:hashes},allowed);
  }).catch(()=>{});
 }
 async function close(){
  closed=true;generation++;loginActive=false;stopLoginTimer();wake();phase='closed';message='后台会话已关闭';
  await serial(()=>dispose(owner)).catch(()=>{});
 }
 return {get enabled(){return config.enabled;},get loginInProgress(){return loginActive||recoveryPromise!==null;},status:async()=>({enabled:config.enabled,phase,loginInProgress:loginActive||recoveryPromise!==null,message,lastVerifiedAt,lastFailureStage,lastFailureKind}),startLogin,cancelLogin,call,markLoginRequired,rememberRecords,close};
}

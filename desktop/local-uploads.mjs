// Upload API shape follows faceair/TingwuMeetingAgent (Apache-2.0).
// Cookies stay in the signed-in Chrome tab. Short-lived OSS tickets stay private.
import OSS from 'ali-oss';
import {atomicJSON,readJSON,inspectWav} from './local-recorder.mjs';
import {requestTingwu} from './tingwu-api.mjs';
import {stampFromRecord} from './naming.mjs';
import path from 'node:path';
import {clearUploadedAudio,probeCloudAudio} from './audio-retention.mjs';
import {createSplitGroup} from './split-uploads.mjs';
const MAX_DURATION=21600,MAX_BYTES=2*1024**3;
const PENDING_STATUSES=new Set(['waiting','retrying','waiting_connection','uploading','splitting','split_uploading','transcribing']);
const FINISHED_STATUSES=new Set(['uploaded','resolved','completed']);
const CONNECTION_MESSAGES={tab:'请保留一个已登录的听悟标签页；连接恢复后自动上传，本机录音已保留',login:'请在听悟完成登录；登录恢复后自动上传，本机录音已保留',permission:'请开启 Chrome「显示 → 开发者 → 允许 Apple 事件中的 JavaScript」；恢复后自动上传，本机录音已保留',background:'后台听悟连接暂不可用；网络恢复后会自动继续，本机录音已保留'};
const CREATE_UNCONFIRMED='创建上传任务的结果未确认，请先核对听悟记录，避免重复上传；本机音频已保留';
function connectionReason(error){
 const reason={TINGWU_NO_TAB:'tab',TINGWU_NOT_LOGGED_IN:'login',TINGWU_SCRIPT_DISABLED:'permission',TINGWU_BACKGROUND_UNAVAILABLE:'background'}[error.code];
 if(reason)return reason;
 const message=String(error.message||'');
 if(/^请保留.*听悟标签页/.test(message))return 'tab';
 if(/^(请先登录听悟|请在听悟完成登录|听悟需要登录验证)/.test(message))return 'login';
 if(/允许 Apple 事件中的 JavaScript/.test(message))return 'permission';
 return null;
}
function sizeFailure(job,{maxDurationSeconds=MAX_DURATION,maxBytes=MAX_BYTES}={}){
 if(job.durationSeconds>maxDurationSeconds)return {failureCode:'AUDIO_TOO_LONG',message:'本地音频已完整保留，但超过听悟单文件 6 小时范围，请先分段上传'};
 if(job.fileSize>maxBytes)return {failureCode:'AUDIO_TOO_LARGE',message:'本地音频已完整保留，但超过听悟单文件 2 GiB 范围，请先分段上传'};
 return null;
}
function markSizeFailure(job,failure){
 Object.assign(job,{status:'attention',needsSplit:true,failureCode:failure.failureCode,error:failure.message});
 delete job.nextAttemptAt;delete job.connectionReason;delete job.diagnostic;
}
export function safeUploadDiagnostic(error,ticket){
 let message=String(error?.message||error?.name||'UnknownError');
 for(const value of Object.values(ticket?.sts||{}))if(typeof value==='string'&&value.length>5)message=message.split(value).join('[hidden]');
 return message.replace(/https?:\/\/[^\s"'<>]+/g,'[upload URL]').replace(/[\r\n\t]+/g,' ').slice(0,400);
}
export function uploadBody(record,bytes){
 const stamp=stampFromRecord('',record.startedAt);
 if(!stamp)throw Error('录音开始时间不可用');
 return {action:'generatePutLink',version:'1.0',taskId:'local-'+record.id,useSts:1,fileSize:bytes,dirId:0,fileContentType:'audio/wav',tag:{showName:`${stamp.date} ${stamp.time} 记录`,fileFormat:'wav',fileType:'local',lang:'fspk',roleSplitNum:0,translateSwitch:0,transTargetValue:0,originalTag:'{"isVideo":0}',client:'web'}};
}
export function clientOptions(ticket){
 const s=ticket?.sts,u=new URL(s?.endpoint?.includes('://')?s.endpoint:'https://'+s?.endpoint);
 if(u.protocol!=='https:'||!/^oss-[a-z0-9-]+\.aliyuncs\.com$/.test(u.hostname)||u.port||u.username||u.password||!s?.bucket||!s?.fileKey||!s?.accessKeyId||!s?.accessKeySecret||!s?.securityToken)throw Error('听悟上传凭证无效');
 return {endpoint:u.origin,region:u.hostname.split('.')[0],bucket:s.bucket,accessKeyId:s.accessKeyId,accessKeySecret:s.accessKeySecret,stsToken:s.securityToken,secure:true,timeout:600000};
}
export function createLocalUploads({dir,recorder,request=requestTingwu,makeClient=options=>new OSS(options),onUploaded=async()=>{},log=async()=>{},canUpload=()=>true,isSuppressed=()=>false,isDeleted=()=>false,deletionWarning=()=>'',withAudioCleanup=async(_id,work)=>work(),clearAudio=clearUploadedAudio,now=Date.now,autoSplit=true,autoCleanup=true,splitOptions={},probeAudio=probeCloudAudio}){
 const file=path.join(dir,'uploads.json');let jobs={},busy=false,initialization=null,write=Promise.resolve();const groups=new Map();
 const save=()=>{const snapshot=structuredClone(jobs);write=write.catch(()=>{}).then(()=>atomicJSON(file,snapshot));return write;};
 async function init(){
  if(!initialization)initialization=(async()=>{
   jobs=await readJSON(file,{});let changed=false;
   for(const job of Object.values(jobs)){
    if(FINISHED_STATUSES.has(job.status))continue;
    if(job.stage==='creating'){
     if(job.status!=='attention'||job.failureCode!=='UPLOAD_CREATE_UNCONFIRMED'){
      Object.assign(job,{status:'attention',failureCode:'UPLOAD_CREATE_UNCONFIRMED',error:CREATE_UNCONFIRMED});delete job.nextAttemptAt;delete job.connectionReason;changed=true;
     }
     continue;
    }
    const failure=!job.ticket&&job.stage==='pending'&&sizeFailure(job,splitOptions);
    if(failure){
     // Historical attention may already have been handled manually. It needs
     // an explicit retry; only pending future work opts into automatic splits.
     if(autoSplit&&job.status!=='attention')continue;
     if(job.status!=='attention'||!job.needsSplit||job.failureCode!==failure.failureCode||job.nextAttemptAt){markSizeFailure(job,failure);changed=true;}
     continue;
    }
    const reason=connectionReason({message:job.error});
    if(PENDING_STATUSES.has(job.status)&&reason&&(job.status!=='waiting_connection'||job.connectionReason!==reason||job.error!==CONNECTION_MESSAGES[reason])){
     Object.assign(job,{status:'waiting_connection',connectionReason:reason,error:CONNECTION_MESSAGES[reason],nextAttemptAt:Math.min(job.nextAttemptAt||now()+30000,now()+30000)});changed=true;
    }
   }
   if(changed)await save();
  })().catch(error=>{initialization=null;throw error;});
  return initialization;
 }
 async function discover(){
  await init();let changed=false;
  for(const record of await recorder.records())if(['saved','interrupted'].includes(record.status)&&!jobs[record.id]&&!record.audioRemovedAt&&!isSuppressed(record.id)){
   jobs[record.id]={id:record.id,startedAt:record.startedAt,status:'waiting',stage:'pending',progress:0,attempts:0,interrupted:record.status==='interrupted'};changed=true;
  }
  if(changed)await save();
 }
 const pendingJob=j=>PENDING_STATUSES.has(j.status)&&!isSuppressed(j.id)&&!isDeleted(j.id);
 function publicJob(j){return {audioRemovedAt:j.audioRemovedAt||null,audioCleanupError:j.audioCleanupError||null,deletionWarning:deletionWarning(j.id),id:j.id,startedAt:j.startedAt,status:j.status,progress:j.progress,error:j.error,connectionReason:j.connectionReason||null,needsSplit:j.needsSplit===true,failureCode:j.failureCode||null,durationSeconds:j.durationSeconds,interrupted:j.interrupted,transId:j.transId,url:j.transId?`https://tingwu.aliyun.com/doc/transcripts/${j.transId}`:null,resolvedAt:j.resolvedAt||null,resolvedTransIds:j.resolvedTransIds||[],splitCount:j.splitCount||0,splitParts:(j.splitParts||[]).map(part=>({...part}))};}
 async function status(){
  await init();const visible=Object.values(jobs).filter(j=>!isDeleted(j.id));
  const recent=visible.filter(j=>FINISHED_STATUSES.has(j.status)).sort((a,b)=>b.startedAt-a.startedAt).slice(0,30);
  const shown=[...visible.filter(j=>!FINISHED_STATUSES.has(j.status)),...recent].sort((a,b)=>b.startedAt-a.startedAt);
  return {busy,pendingCount:visible.filter(pendingJob).length,attentionCount:visible.filter(j=>j.status==='attention'&&!isSuppressed(j.id)).length,jobs:shown.map(publicJob)};
 }
 async function processOne(job){
  const record=(await recorder.records()).find(r=>r.id===job.id&&['saved','interrupted'].includes(r.status));
  if(!record)throw Error('找不到已保存的本地录音');
  const wav=await inspectWav(record.file,{repair:record.status==='interrupted'&&!job.splitPlan});job.durationSeconds=wav.durationSeconds;job.fileSize=wav.bytes;
  if(job.stage==='creating')throw Object.assign(Error(CREATE_UNCONFIRMED),{code:'UPLOAD_CREATE_UNCONFIRMED'});
  const failure=sizeFailure(job,splitOptions);
  if(job.splitPlan||(failure&&autoSplit&&!job.ticket&&job.stage==='pending')){
   let group=groups.get(job.id);
   if(!group){group=createSplitGroup({dir,job,record,persist:save,createQueue:createLocalUploads,request,makeClient,probeAudio,now,splitOptions,canContinue:()=>!isSuppressed(job.id)&&!isDeleted(job.id)});groups.set(job.id,group);}
   await group.advance();
   if(job.status==='completed'){
    await log('超长录音已分段上传并完成转写，内部临时分片已清理，原录音保留在 App');
    await onUploaded(publicJob(job)).catch(()=>{});
   }
   return;
  }
  if(failure)throw Object.assign(Error(failure.message),{code:failure.failureCode});
  if(!job.ticket){
   // Check login/network before creating any remote recording.
   await request({action:'getTransList',version:'1.0',pageNo:1,pageSize:1,filter:{status:[0]}});
   // Persist before the remote mutation. An ambiguous timeout never creates again silently.
   job.stage='creating';await save();
   const response=await request(uploadBody(record,wav.bytes));
   if(!response.data?.transId||!response.data?.getLink)throw Error('听悟没有返回上传任务，音频仍在本机');
   job.ticket={transId:response.data.transId,getLink:response.data.getLink,sts:response.data.sts};job.transId=response.data.transId;job.stage='upload';await save();
  }
  if(job.stage==='upload'){
   const options=clientOptions(job.ticket),client=makeClient(options),key=job.ticket.sts.fileKey;
   // Tingwu grants write-only OSS credentials: HEAD/GetObject is forbidden.
   // Keep a checkpoint and accept only the upload service's success response.
   // New uploads use smaller parts; the SDK must retain an existing
   // checkpoint's own partSize, uploadId and acknowledged part boundaries.
   const result=await client.multipartUpload(key,record.file,{mime:'audio/wav',parallel:2,partSize:1024*1024,checkpoint:job.checkpoint,progress:async(p,checkpoint)=>{job.progress=p;if(checkpoint)job.checkpoint=checkpoint;await save();}});
   if(result?.res?.status!==200)throw Error('远端上传结果未确认，本地音频保留');
   job.stage='notify';job.progress=1;delete job.checkpoint;await save();
  }
  if(job.stage==='notify'){
   await request({action:'syncPutLink',version:'1.0',fileLink:job.ticket.getLink,fileSize:wav.bytes,transId:job.transId,duration:Math.floor(wav.durationSeconds)});
   job.stage='done';job.status='uploaded';job.uploadedAt=now();
   for(const key of ['ticket','checkpoint','error','diagnostic','connectionReason','failureCode','needsSplit','nextAttemptAt'])delete job[key];
   await save();
   await log('录音已上传听悟，核对云端音频后自动清理本机临时文件');
   await onUploaded(publicJob(job)).catch(()=>{});
  }
 }
 async function cleanupOne(){
  if(!autoCleanup)return;
  const job=Object.values(jobs).find(j=>j.status==='uploaded'&&!j.audioRemovedAt&&!isSuppressed(j.id)&&(!j.audioCleanupNextAt||now()>=j.audioCleanupNextAt));
  if(!job)return;
  try{
   const result=await withAudioCleanup(job.id,()=>clearAudio({dir,job,recorder,request,persistEvidence:async evidence=>{Object.assign(job,evidence);await save();}}));
   job.audioRemovedAt=result.audioRemovedAt;delete job.audioCleanupError;delete job.audioCleanupNextAt;await save();
   await log('录音已存入听悟，已清理本机临时音频');
  }catch(e){
   job.audioCleanupError=/^(听悟|云端|录音|本机|临时|正在)/.test(e.message||'')?e.message:'云端核对或本机清理尚未完成，临时录音保留';
   job.audioCleanupNextAt=now()+60000;await save();
  }
 }
 async function tick(){
  if(busy)return;busy=true;
  try{
   await discover();if(!canUpload())return;
   const job=Object.values(jobs).filter(j=>pendingJob(j)&&(!j.nextAttemptAt||now()>=j.nextAttemptAt)).sort((a,b)=>(a.lastAttemptAt||0)-(b.lastAttemptAt||0)||(a.startedAt||0)-(b.startedAt||0))[0];
   if(!job){await cleanupOne();return;}
   const previous={status:job.status,error:job.error,connectionReason:job.connectionReason,failureCode:job.failureCode};
   job.status='uploading';job.attempts=(job.attempts||0)+1;job.lastAttemptAt=now();delete job.error;await save();
   try{await processOne(job);}catch(error){
    // Do not leak signed URLs, tokens, or SDK request objects into status/logs.
    const known=/^(请|听悟|本地|录音|上次|找不到|不是|音频|WAV|远端|Chrome)/.test(error.message||'');
    const code=String(error.code||error.name||error.status||'NetworkError').replace(/[^\w-]/g,'').slice(0,50)||'NetworkError';
    job.diagnostic=safeUploadDiagnostic(error,job.ticket);
    job.error=known?job.diagnostic:'上传暂未完成（'+code+'），本地音频已保留';
    const reason=connectionReason(error);
    // A familiar error message can also arrive while polling an already sent
    // create. Only explicit dispatch/auth evidence permits a fresh attempt.
    if(job.stage==='creating'&&(error.notDispatched===true||error.safeToRetry===true))job.stage='pending';
    if(['AUDIO_TOO_LONG','AUDIO_TOO_LARGE'].includes(error.code))markSizeFailure(job,{failureCode:error.code,message:error.message});
    else if(job.stage==='creating'){
     Object.assign(job,{status:'attention',failureCode:'UPLOAD_CREATE_UNCONFIRMED',error:CREATE_UNCONFIRMED});delete job.nextAttemptAt;delete job.connectionReason;
    }else if(error.needsAttention){
     job.status='attention';job.failureCode=code;delete job.nextAttemptAt;delete job.connectionReason;
    }else if(reason){
     Object.assign(job,{status:'waiting_connection',connectionReason:reason,error:CONNECTION_MESSAGES[reason],nextAttemptAt:now()+30000});delete job.failureCode;
    }else{
     delete job.connectionReason;
     if(error.code==='NoSuchUpload')job.error='远端分片上传结果未确认，请检查听悟记录后处理，本地音频已保留';
     job.status=/InvalidAccessKeyId|SecurityTokenExpired|AccessDenied|NoSuchUpload/.test(error.code||'')?'attention':'retrying';
     job.failureCode=code;
     if(job.status==='attention')delete job.nextAttemptAt;
     else job.nextAttemptAt=now()+(job.splitPlan?30000:Math.min(900000,30000*2**Math.min(job.attempts-1,5)));
    }
    await save();
    if(previous.status!==job.status||previous.error!==job.error||previous.connectionReason!==job.connectionReason||previous.failureCode!==job.failureCode)await log(job.error,'warning');
   }
  }finally{busy=false;}
 }
 async function retry(id){
  await init();if(isSuppressed(id))throw Error('该录音已删除或删除结果待核对，不能重新上传');if(busy)throw Error('正在上传，请稍候');const job=jobs[id];if(!job||['uploaded','completed'].includes(job.status))throw Error('没有待重试的录音');
  if(job.status==='resolved')throw Error('该录音已标记为已处理，不会重复上传');
  if(job.stage==='creating'||job.failureCode==='UPLOAD_CREATE_UNCONFIRMED')throw Error(CREATE_UNCONFIRMED);
  const failure=sizeFailure(job,splitOptions);
  if(!job.splitPlan&&(job.needsSplit||failure)){
   if(!autoSplit||job.ticket||job.stage!=='pending')throw Error(failure?.message||'本地音频需要先分段，已保留原文件，不会重复尝试整段上传');
   job.status='waiting';job.nextAttemptAt=0;for(const key of ['needsSplit','failureCode','error','diagnostic'])delete job[key];await save();
   return {message:'已排队自动分段上传，原录音保留'};
  }
  // Expired credentials cannot safely be replaced with a new remote recording.
  if(job.ticket?.sts?.expiration&&Date.parse(job.ticket.sts.expiration)<=now())throw Error('上传凭证已过期，请从本地音频下载文件后在听悟手动上传，避免重复创建记录');
  job.status='waiting';job.nextAttemptAt=0;await save();return {message:'已排队重试，本地音频保留'};
 }
 async function resolve(id,{transIds=[]}={}){
  await init();
  if(isSuppressed(id)||isDeleted(id))throw Error('该录音已删除或删除结果待核对，不能标记处理状态');
  const job=Object.hasOwn(jobs,id)?jobs[id]:null;
  if(!job)throw Error('找不到需要处理的录音');
  if(job.status==='resolved')return {message:'该录音已处理，不再提醒'};
  if(job.status!=='attention')throw Error('只能将需要处理的录音标记为已处理');
  if(!Array.isArray(transIds)||transIds.length>20||transIds.some(value=>typeof value!=='string'||!/^[\w-]{1,80}$/.test(value)))throw Error('听悟分段录音编号无效');
  // User acknowledgement ends reminders only. It is not proof of a cloud
  // upload and must never trigger audio cleanup or remote writes.
  Object.assign(job,{status:'resolved',resolvedAt:now(),resolvedTransIds:[...new Set(transIds)]});
  for(const key of ['needsSplit','failureCode','error','diagnostic','nextAttemptAt','connectionReason','audioCleanupError','audioCleanupNextAt'])delete job[key];
  await save();
  return {message:'已标记为已处理，不再提醒，也不会重复上传'};
 }
 return {tick,status,discover,retry,resolve,deletionTarget:async id=>{await init();const j=jobs[id];return j?{status:j.status,stage:j.stage,transId:j.transId}:null;},forLocal:async id=>{await init();return jobs[id]?publicJob(jobs[id]):null;},localIdFor:async transId=>{await init();return Object.values(jobs).find(j=>j.transId===transId)?.id||null;},get busy(){return busy;},get pending(){return Object.values(jobs).some(pendingJob);}};
}

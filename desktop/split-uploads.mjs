import {mkdir,lstat,unlink} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {planPCMParts,ensurePCMPart} from './audio-split.mjs';
import {parseTranscript} from './recording-detail.mjs';
import {writeTitleWithAPI} from './tingwu-api.mjs';
import {stampFromRecord} from './naming.mjs';

const uuid=/^[a-f0-9-]{36}$/;
const attention=(message,code)=>Object.assign(Error(message),{code,needsAttention:true});
const sameFile=(a,b)=>['dev','ino','size','mtimeMs'].every(key=>a[key]===b[key]);

// One parent owns a durable split plan and a separate, ordinary upload queue.
// Children are not discovered as new local classrooms or mapped to parent notes.
export function createSplitGroup({dir,job,record,persist,createQueue,request,makeClient,probeAudio,canContinue=()=>true,now=Date.now,splitOptions={}}){
 let queue=null;
 const folder=path.join(dir,'UploadParts',job.id);
 function check(){if(!canContinue())throw attention('录音已删除或正在处理删除，已暂停分段上传','SPLIT_SUPPRESSED');}
 function partPath(part){if(!uuid.test(part.id))throw attention('分段编号无效，原录音已保留','SPLIT_INVALID_PLAN');return path.join(folder,part.id+'.wav');}
 async function prepareFolder(){
  if(!/^[a-zA-Z0-9-]{1,80}$/.test(job.id))throw attention('录音编号无效，原录音已保留','SPLIT_INVALID_PLAN');
  for(const entry of [path.join(dir,'UploadParts'),folder]){
   await mkdir(entry,{recursive:true,mode:0o700});
   const s=await lstat(entry);if(!s.isDirectory()||s.isSymbolicLink())throw attention('分段临时目录异常，原录音已保留','SPLIT_INVALID_FOLDER');
  }
 }
 async function plan(){
  check();
  if(job.splitPlan)return;
  // UUIDs and exact frame boundaries reach disk before any child file or cloud task.
  const value=await planPCMParts(record.file,splitOptions);
  if(value.parts.length<2)throw attention('录音分段计划异常，原录音已保留','SPLIT_INVALID_PLAN');
  job.splitPlan={version:1,source:value.source,parts:value.parts.map((part,index)=>({...part,id:randomUUID(),index:index+1}))};
  job.splitCount=value.parts.length;job.stage='split_prepare';job.status='splitting';job.progress=0;
  for(const key of ['needsSplit','failureCode','error','diagnostic','connectionReason','nextAttemptAt'])delete job[key];
  await persist();
 }
 function records(){return job.splitPlan.parts.map(part=>({id:part.id,startedAt:record.startedAt+part.startFrame/job.splitPlan.source.sampleRate*1000,status:'saved',file:partPath(part)}));}
 async function childQueue(){
  if(!queue)queue=createQueue({dir:folder,recorder:{records:async()=>records()},request:async body=>{check();return request(body);},makeClient,autoSplit:false,autoCleanup:false,now,onUploaded:async()=>{}});
  await queue.discover();return queue;
 }
 async function mirror(){
  const state=await (await childQueue()).status();
  job.splitParts=job.splitPlan.parts.map(part=>{
   const child=state.jobs.find(value=>value.id===part.id);
   return {id:part.id,index:part.index,status:child?.status||'waiting',progress:child?.progress||0,transId:child?.transId||null,url:child?.url||null,durationSeconds:part.durationSeconds,transcriptionStatus:part.transcriptionStatus||'pending',taskId:child?.taskId||'local-'+part.id,cloudStatus:child?.cloudStatus??null,cloudState:child?.cloudState||'unconfirmed',failureCode:child?.failureCode||null,canRetry:child?.canRetry===true,retryBlockedReason:child?.retryBlockedReason||null,previousTransIds:[...(child?.previousTransIds||[])]};
  });
  job.previousTransIds=[...new Set([...(job.previousTransIds||[]),...job.splitParts.flatMap(part=>part.previousTransIds)])];
  job.progress=job.splitParts.reduce((sum,part)=>sum+part.progress,0)/job.splitParts.length;
  return state;
 }
 async function materialize(){
  check();job.status='splitting';await persist();
  for(const part of job.splitPlan.parts){
   check();
   const value=await ensurePCMPart({file:record.file,source:job.splitPlan.source,part,target:partPath(part)});
   if(value.bytes!==part.fileSize)throw attention('分段音频大小不符，原录音已保留','SPLIT_INVALID_PART');
   part.pcmSha256=value.pcmSha256;await persist();
  }
  job.stage='split_upload';job.status='split_uploading';await mirror();await persist();
 }
 async function upload(){
  check();job.status='split_uploading';
  const q=await childQueue();
  let state=await mirror();await persist();
  const needsAttention=state.jobs.find(child=>child.status==='attention');
  if(needsAttention)throw attention('某段上传需要核对，已保留任务编号和原录音，请检查听悟记录','SPLIT_PART_NEEDS_ATTENTION');
  if(!state.jobs.every(child=>child.status==='uploaded')){
   const timer=setInterval(()=>{mirror().catch(()=>{});},1000);
   try{await q.tick();}finally{clearInterval(timer);}
   state=await mirror();await persist();
  }
  if(state.jobs.some(child=>child.status==='attention'))throw attention('某段上传需要核对，已保留任务编号和原录音，请检查听悟记录','SPLIT_PART_NEEDS_ATTENTION');
  if(!state.jobs.every(child=>child.status==='uploaded')){
   job.nextAttemptAt=now()+30000;
   const waiting=state.jobs.find(child=>child.status==='waiting_connection'||child.status==='retrying');
   if(waiting?.error)job.error=waiting.error;
   await persist();return false;
  }
  delete job.error;delete job.nextAttemptAt;
  job.stage='split_verify';job.status='transcribing';await persist();return true;
 }
 async function namePart(part,child){
  if(part.titleChecked)return;
  // Label only the untouched default title. A user-edited title always wins.
  try{
   const tag=await request({action:'getTransTag',version:'1.0',transId:child.transId});
   const original=tag.data?.showName;
   if(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} 记录$/.test(original||'')){
    const stamp=stampFromRecord('',record.startedAt+part.startFrame/job.splitPlan.source.sampleRate*1000);
    await writeTitleWithAPI({url:child.url,originalTitle:original,candidate:`${stamp.date}｜${stamp.time}｜录音（${part.index}/${job.splitCount}）`},request);
   }
   part.titleChecked=true;
  }catch{/* A title failure never creates a replacement recording. */}
 }
 async function verify(){
  check();job.status='transcribing';let waiting=false;
  const state=await mirror();
  for(const part of job.splitPlan.parts){
   check();const child=state.jobs.find(value=>value.id===part.id);
   if(!child?.transId||child.status!=='uploaded')throw attention('分段上传记录不完整，原录音已保留','SPLIT_MISSING_UPLOAD');
   const cloud=(await request({action:'getTransResult',version:'1.0',transId:child.transId})).data;
   if(!cloud||cloud.transId!==child.transId||cloud.taskId!==(child.taskId||'local-'+part.id))throw attention('听悟分段音频信息不一致，原录音和临时分片均已保留','SPLIT_CLOUD_MISMATCH');
   await (await childQueue()).reconcileCloud([cloud]);
   if(cloud.status===1){part.transcriptionStatus='processing';waiting=true;continue;}
   if(cloud.status===2){part.transcriptionStatus='failed';await mirror();await persist();throw attention('听悟分段转写失败，原录音和成功片段均已保留，可重试失败片段','SPLIT_TRANSCRIPTION_FAILED');}
   if(cloud.status!==0){job.splitRetryBlockedReason='听悟分段状态尚未确认，请先核对原记录，暂不能安全重试';await persist();throw attention('听悟分段转写尚未成功，请在听悟核对，原录音已保留','SPLIT_TRANSCRIPTION_FAILED');}
   if(cloud.fileSize!==part.fileSize||!Number.isFinite(cloud.duration)||Math.abs(cloud.duration-Math.floor(part.durationSeconds))>1)throw attention('听悟分段音频信息不一致，原录音和临时分片均已保留','SPLIT_CLOUD_MISMATCH');
   let paragraphs;try{paragraphs=parseTranscript(cloud);}catch{throw attention('听悟尚未返回可读取的分段转写，原录音已保留','SPLIT_TRANSCRIPT_INVALID');}
   if(!paragraphs.length||!paragraphs.some(p=>p.text.trim()))throw attention('分段转写没有正文，请核对是否为静音，原录音已保留','SPLIT_TRANSCRIPT_EMPTY');
   const ends=paragraphs.map(p=>p.end).filter(value=>Number.isFinite(value));
   const starts=paragraphs.map(p=>p.start).filter(value=>Number.isFinite(value));
   if(!ends.length||[...ends,...starts].some(value=>value<0||value>part.durationSeconds+2))throw attention('听悟分段转写时间异常，原录音和临时分片均已保留','SPLIT_TRANSCRIPT_TIMING');
   await probeAudio(cloud.playback);
   part.transcriptionStatus='completed';part.verifiedAt=now();part.verifiedBytes=cloud.fileSize;
   part.textCharacters=paragraphs.reduce((sum,p)=>sum+[...p.text].length,0);
   part.lastTextEndSeconds=ends.length?Math.max(...ends):null;
   // No tail cutoff heuristic: silence at the end legitimately has no text.
   await namePart(part,child);await mirror();await persist();
  }
  await mirror();
  if(waiting){job.nextAttemptAt=now()+15000;await persist();return false;}
  delete job.nextAttemptAt;delete job.error;job.stage='split_cleanup';await persist();return true;
 }
 async function cleanup(){
  check();
  // The app's original recording and classroom notes are retained. Remove only
  // our owned fragments after every child's durable cloud/transcript proof.
  if(!job.splitPlan.parts.every(part=>part.verifiedAt&&part.transcriptionStatus==='completed'))throw attention('分段转写尚未全部确认，保留临时分片','SPLIT_UNVERIFIED');
  for(const part of job.splitPlan.parts){
   check();const target=partPath(part);let before;
   try{before=await lstat(target);}catch(error){if(error.code==='ENOENT')continue;throw error;}
   if(!before.isFile()||before.isSymbolicLink())throw attention('分段临时文件异常，已停止清理','SPLIT_INVALID_PART');
   const checked=await ensurePCMPart({file:record.file,source:job.splitPlan.source,part,target});
   const after=await lstat(target);
   if(!sameFile(before,after)||checked.pcmSha256!==part.pcmSha256)throw attention('分段临时文件发生变化，已停止清理','SPLIT_INVALID_PART');
   await unlink(target);part.fragmentRemovedAt=now();await persist();
  }
  job.fragmentsRemovedAt=now();job.status='completed';job.stage='split_done';job.progress=1;job.completedAt=now();
  for(const key of ['error','failureCode','diagnostic','needsSplit','nextAttemptAt','audioCleanupError'])delete job[key];
  await mirror();await persist();
 }
 async function retry(){
  check();await prepareFolder();if(!job.splitPlan)throw attention('没有可重试的既有分段计划，原录音已保留','SPLIT_INVALID_PLAN');
  const q=await childQueue(),state=await mirror(),targets=[];
  async function blocked(message){job.splitRetryBlockedReason=message;await mirror();await persist();throw attention(message,'SPLIT_RETRY_UNSAFE');}
  // Inspect the whole group before authorizing any replacement. A known good
  // part is never queued again, and an uncertain create cannot be bypassed.
  for(const part of job.splitPlan.parts){
   const child=state.jobs.find(value=>value.id===part.id),target=await q.deletionTarget(part.id);
   if(!child||!target)return blocked('分段上传任务缺失，请先核对原记录，暂不能安全重试');
   if(target.stage==='creating'||child.failureCode==='UPLOAD_CREATE_UNCONFIRMED')return blocked('某段创建结果未确认，请先核对听悟记录，避免重复上传');
   if(child.transId){
    const cloud=(await request({action:'getTransResult',version:'1.0',transId:child.transId})).data;
    if(!cloud||cloud.transId!==child.transId||cloud.taskId!==(child.taskId||'local-'+part.id))return blocked('听悟分段任务身份不一致，请先核对原记录，暂不能安全重试');
    if(![0,1,2].includes(cloud.status))return blocked('听悟分段状态尚未确认，请先核对原记录，暂不能安全重试');
    const complete=cloud.fileSize===part.fileSize&&Number.isFinite(cloud.duration)&&Math.abs(cloud.duration-Math.floor(part.durationSeconds))<=1;
    if(cloud.status===0&&!complete)return blocked('听悟分段音频信息不一致，请先核对原记录，暂不能安全重试');
    if(cloud.status===2){await q.reconcileCloud([cloud]);targets.push({part,child,verifyCloud:true});}
    else if(child.status!=='uploaded'){
     if(!complete&&target.stage!=='upload'&&target.stage!=='notify')return blocked('听悟分段信息尚未完整确认，暂不能安全重试');
     targets.push({part,child,verifyCloud:complete});
    }
   }else{
    if(target.stage!=='pending')return blocked('分段上传结果未确认，请先核对听悟记录，避免重复上传');
    targets.push({part,child,verifyCloud:false});
   }
  }
  for(const {part,child,verifyCloud} of targets){
   check();
   try{await ensurePCMPart({file:record.file,source:job.splitPlan.source,part,target:partPath(part)});}catch{return blocked('分段音频与原录音信息不一致，暂不能安全重试，请保留原录音');}
   await q.retry(part.id,{verifyCloud});
   const next=await q.forLocal(part.id);
   for(const key of ['verifiedAt','verifiedBytes','textCharacters','lastTextEndSeconds','fragmentRemovedAt'])delete part[key];
   if(next.taskId!==child.taskId)delete part.titleChecked;
   part.transcriptionStatus='pending';
  }
  job.stage='split_upload';job.status='split_uploading';job.nextAttemptAt=0;
  for(const key of ['error','failureCode','diagnostic','connectionReason','splitRetryBlockedReason'])delete job[key];
  await mirror();await persist();
  return {message:targets.length?'已按原分段计划排队重试失败片段，成功片段和原录音保留':'已保留成功片段，继续核对分段转写'};
 }
 return {retry,advance:async()=>{
  check();await prepareFolder();await plan();
  if(job.stage==='split_prepare')await materialize();
  if(job.stage==='split_upload'&&!await upload())return;
  if(job.stage==='split_verify'&&!await verify())return;
  if(job.stage==='split_cleanup')await cleanup();
 }};
}

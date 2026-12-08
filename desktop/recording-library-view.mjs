// Project cloud and saved local recordings without mutating the cloud cache.
// A failed cloud task must never be the only index of the retained local audio.
const cloudState=status=>status===0?'ready':status===1?'processing':status===2?'failed':'unconfirmed';
const finalized=record=>['saved','interrupted'].includes(record.status);
const finished=new Set(['uploaded','completed','resolved']);
function localTitle(record){
 if(!Number.isFinite(record.startedAt)||!Number.isFinite(new Date(record.startedAt).getTime()))return '本地课堂录音';
 const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(record.startedAt)).map(x=>[x.type,x.value]));
 const period=Number(p.hour)<12?'上午':Number(p.hour)<18?'下午':'晚上';
 return `${p.year}-${p.month}-${p.day}｜${p.hour}:${p.minute}｜${period}课堂录音`;
}
export function buildRecordingRows({records=[],localRecords=[],jobs=[],audioIds=new Set(),suppressed=()=>false,deleted=()=>false}={}){
 const locals=new Map(localRecords.filter(finalized).map(record=>[record.id,record]));
 const uploads=new Map(jobs.map(job=>[job.id,job]));
 const cloud=new Map(records.map(record=>[record.transId,record]));
 const previousIds=new Set(jobs.flatMap(job=>job.previousTransIds||[]));
 const byCloud=new Map();
 for(const local of locals.values()){
  const id=uploads.get(local.id)?.transId||local.cloudTransId;
  if(id)byCloud.set(id,local);
 }
 // Explicit recovery metadata is stronger evidence than matching dates or lengths.
 const replaced=new Set();
 for(const local of locals.values())if(local.recoveredFrom){
  const job=uploads.get(local.id),remote=cloud.get(job?.transId||local.cloudTransId);
  if(remote?.status===0||job?.cloudState==='ready')replaced.add(local.recoveredFrom);
 }
 function project(remote,local,job){
  const remoteStatus=remote?.status??job?.cloudStatus??null;
  const state=remote?cloudState(remote.status):(job?.cloudState||'unconfirmed');
  const hidden=local&&suppressed(local.id,remote?.transId||job?.transId);
  const available=!!local&&audioIds.has(local.id)&&!job?.audioRemovedAt&&!local.audioRemovedAt;
  const ready=remote?.status===0;
  return {
   ...(remote||{transId:job?.transId||null,url:job?.url||null,title:localTitle(local),recordedAt:local.startedAt,duration:local.durationSeconds,status:remoteStatus}),
   rowKey:local?'local:'+local.id:'cloud:'+remote.transId,
   source:remote?'cloud':'local',localRecordId:local?.id||null,startedAt:local?.startedAt??null,
   cloudStatus:remoteStatus,cloudState:state,cloudReady:ready,
   uploadStatus:job?.status||null,uploadProgress:job?.progress||0,
   uploadError:state==='failed'?(available?(job?.error||'听悟处理异常，本机录音已保留'):'听悟处理异常，本机音频不可用，无法重试上传'):(job?.error||(local&&!available&&!local.audioRemovedAt&&!job?.audioRemovedAt?'本机音频暂不可用，无法重试上传':null)),
   canDownload:available,
   canRetry:!!job?.canRetry&&available&&!hidden&&!ready&&remoteStatus!==1,
   retryBlockedReason:job?.retryBlockedReason||null
  };
 }
 const rows=[],represented=new Set();
 for(const record of records){
  // An explicitly replaced attempt is history, not another lesson. Keep a
  // ready historical cloud result visible if its terminal state changes.
  if(previousIds.has(record.transId)&&record.status!==0)continue;
  const local=byCloud.get(record.transId);
  if(deleted(local?.id,record.transId)||local&&replaced.has(local.id))continue;
  rows.push(project(record,local,uploads.get(local?.id)));
  if(local)represented.add(local.id);
 }
 for(const local of locals.values()){
  const job=uploads.get(local.id);
  const remoteId=job?.transId||local.cloudTransId;
  if(represented.has(local.id)||replaced.has(local.id)||suppressed(local.id,remoteId)||deleted(local.id,remoteId))continue;
  if((local.audioRemovedAt||job?.audioRemovedAt)&&!audioIds.has(local.id)&&(!job||finished.has(job.status)))continue;
  const partIds=[...(job?.splitParts||[]).map(part=>part.transId),...(job?.resolvedTransIds||[])].filter(Boolean);
  if(['completed','resolved'].includes(job?.status)&&partIds.some(id=>cloud.get(id)?.status===0))continue;
  rows.push(project(null,local,job));
 }
 return rows;
}

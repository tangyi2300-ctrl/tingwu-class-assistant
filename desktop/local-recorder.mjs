import {readFile,writeFile,rename,mkdir,readdir,stat,open} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {recorderError,canRecoverLocalInterruption} from './recorder-protocol.mjs';
const run=promisify(execFile),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const validRecordId=id=>typeof id==='string'&&/^[a-zA-Z0-9-]{1,80}$/.test(id);
export async function atomicJSON(file,value){await writeFile(file+'.tmp',JSON.stringify(value),{mode:0o600});await rename(file+'.tmp',file);}
export async function readJSON(file,fallback=null){try{return JSON.parse(await readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT')return fallback;throw e;}}
// Repair only our PCM WAV's length fields after an unclean recorder exit.
// Audio bytes are never changed, and a malformed/non-PCM file is left untouched.
export async function inspectWav(file,{repair=false}={}){
 const fd=await open(file,repair?'r+':'r');
 try{
  const {size}=await fd.stat(),header=Buffer.alloc(Math.min(65536,size));await fd.read(header,0,header.length,0);
  if(header.toString('ascii',0,4)!=='RIFF'||header.toString('ascii',8,12)!=='WAVE')throw Error('不是可恢复的 WAV 音频，已保留原文件');
  let rate=0,align=0,dataOffset=-1,declared=0;
  for(let pos=12;pos+8<=header.length;){
   const kind=header.toString('ascii',pos,pos+4),n=header.readUInt32LE(pos+4);
   if(kind==='fmt '){if(n<16||pos+24>header.length||header.readUInt16LE(pos+8)!==1)throw Error('音频格式不受支持，已保留原文件');rate=header.readUInt32LE(pos+16);align=header.readUInt16LE(pos+20);}
   if(kind==='data'){dataOffset=pos+8;declared=n;break;}pos+=8+n+(n%2);
  }
  if(dataOffset<0||!rate||!align)throw Error('WAV 文件头不完整，已保留原文件');
  const available=Math.floor((size-dataOffset)/align)*align;
  const bytes=repair?available:Math.min(declared,available);
  if(bytes<=0)throw Error('录音没有可用音频，请检查麦克风');
  if(repair){const length=Buffer.alloc(4);length.writeUInt32LE(bytes);await fd.write(length,0,4,dataOffset-4);length.writeUInt32LE(dataOffset+bytes-8);await fd.write(length,0,4,4);await fd.sync();}
  return {durationSeconds:bytes/rate,bytes:size};
 }finally{await fd.close();}
}
export function createLocalRecorder({dir,app,enabled=true,launch,wait=sleep,now=Date.now,makeId=randomUUID,startSampleMs=2500,healthSampleMs=3000,pollMs=200,commandTimeoutMs=30000}){
 let queue=Promise.resolve(),lastLaunch=-Infinity,pending=0,appPath=app;
 const launchPreferred=()=>launch?launch(appPath):run('/usr/bin/open',['-g','-j',appPath,'--args',dir],{timeout:10000});
 const stopIntents=new Set();
 const serial=work=>{
  pending++;
  const result=queue.catch(()=>{}).then(work);
  queue=result.finally(()=>{pending--;});queue.catch(()=>{});
  return result;
 };
 async function status(){
  if(!enabled)return {enabled:false,recording:false,permission:'unavailable'};
  const value=await readJSON(path.join(dir,'status.json'),{}),age=now()-(value.updatedAt||0),stale=!Number.isFinite(value.updatedAt)||age>6000||age< -5000;
  return {...value,enabled:true,stale,recording:!stale&&value.recording===true,error:stale?'本地录音进程未响应':value.error};
 }
 async function ensureUnlocked(){
  if(!enabled)throw Error('此环境未安装本地录音器');
  await mkdir(path.join(dir,'Recordings'),{recursive:true,mode:0o700});
  if(!(await status()).stale)return;
  if(now()-lastLaunch>5000){lastLaunch=now();await launchPreferred();}
  for(let i=0;i<30;i++){await wait(200);if(!(await status()).stale)return;}
  throw recorderError('本地录音器尚未启动，请重新打开听课搭子',{code:'RECORDER_UNAVAILABLE',stage:'ensure'});
 }
 async function command(action,recordId,deadline=Infinity,extra={}){
  await ensureUnlocked();
  const id=makeId(),expiresAt=Math.min(deadline,now()+(action==='permission'?120000:commandTimeoutMs));
  const context={commandId:id,recordId,attemptId:extra.attemptId,stage:action};
  if(expiresAt<=now())throw recorderError('录音操作已超过本次有效时间，不再发送启动命令',{...context,code:'RECORDER_COMMAND_EXPIRED'});
  await atomicJSON(path.join(dir,'command.json'),{id,action,recordId,expiresAt,...extra});
  while(now()<expiresAt){
   const reply=await readJSON(path.join(dir,'reply.json'));
   if(reply?.id===id){
    if(!reply.ok)throw recorderError(reply.message||reply.error?.message||'录音操作未完成',{...context,code:'RECORDER_COMMAND_REJECTED',...(reply.error&&typeof reply.error==='object'?reply.error:{})});
    return reply;
   }
   await wait(pollMs);
  }
  throw recorderError('录音器尚未确认操作，已保留本次任务编号并核对录音状态',{...context,code:'RECORDER_COMMAND_TIMEOUT'});
 }
 async function preflightUnlocked(){
  await ensureUnlocked();const s=await status();
  if(s.permission!=='authorized')throw recorderError('请在听课搭子授权麦克风，本地录音不需要听悟在线',{code:'RECORDER_PERMISSION_DENIED',stage:'preflight'});
  if(s.capabilities?.includes('preflight')){
   const reply=await command('preflight');
   if(reply.preflight?.canAttemptRecording===false)throw recorderError('录音输入尚未准备好，请检查麦克风状态',{code:'RECORDER_PREFLIGHT_FAILED',stage:'preflight',inputDevice:reply.preflight.inputDevice});
   return reply.preflight;
  }
  return {permission:s.permission,legacyHelper:true};
 }
 async function confirm(expectedId,{source,attemptId,recoveryOf}={}){
  const a=await status(),context={recordId:expectedId,attemptId,stage:'confirmation'};
  if(!a.recording||a.active?.id!==expectedId)throw recorderError(a.error||'尚未确认本次录音已开始',{...context,code:'RECORDER_START_NOT_CONFIRMED'});
  const file=path.join(dir,'Recordings',expectedId+'.wav');let first;
  try{first=await stat(file);}catch{throw recorderError('尚未读到本次录音文件，请检查录音状态',{...context,code:'RECORDER_AUDIO_UNAVAILABLE'});}
  await wait(startSampleMs);const b=await status();let last;
  try{last=await stat(file);}catch{throw recorderError('录音文件状态发生变化，请检查录音状态',{...context,code:'RECORDER_AUDIO_UNAVAILABLE'});}
  if(!b.recording||b.active?.id!==expectedId||a.pid&&b.pid!==a.pid)throw recorderError(b.error||'本次录音状态已变化，未重复创建录音',{...context,code:'RECORDER_IDENTITY_CHANGED'});
  if(!(b.active.durationSeconds>a.active.durationSeconds)||last.size<=first.size||last.size<=44)throw recorderError(b.error||'尚未确认本地音频持续写入',{...context,code:'RECORDER_AUDIO_NOT_ADVANCING'});
  return {confirmed:true,recordId:expectedId,source,elapsedSeconds:b.active.durationSeconds,checkedAt:now(),estimatedStartedAt:b.active.startedAt,...(recoveryOf?{recoveredFrom:recoveryOf}:{}),message:'本地录音已开始，音频正在写入电脑；请在听课搭子结束并上传'};
 }
 async function startUnlocked(attemptId,deadline=Infinity,{recoveryOf}={}){
  if(now()>=deadline)throw recorderError('本次录音已超过允许开始的时间，不再发送启动命令',{code:'RECORDER_COMMAND_EXPIRED',attemptId,stage:'start'});
  await ensureUnlocked();const before=await status();
  if(recoveryOf&&stopIntents.has(recoveryOf))throw recorderError('这条录音已请求结束，取消自动恢复',{code:'RECORDER_RECOVERY_CANCELLED',recordId:recoveryOf,attemptId,stage:'recovery'});
  if(before.recording){
   if(!validRecordId(before.active?.id))throw recorderError('当前录音编号尚未确认，不再发送启动命令',{code:'RECORDER_IDENTITY_CHANGED',attemptId,stage:'start'});
   if(recoveryOf&&before.active?.id!==recoveryOf)throw recorderError('当前已有另一条录音，取消自动恢复',{code:'RECORDER_IDENTITY_CHANGED',recordId:before.active?.id,attemptId,stage:'recovery'});
   return confirm(before.active.id,{source:'existing',attemptId,recoveryOf});
  }
  await preflightUnlocked();
  if(recoveryOf&&stopIntents.has(recoveryOf))throw recorderError('这条录音已请求结束，取消自动恢复',{code:'RECORDER_RECOVERY_CANCELLED',recordId:recoveryOf,attemptId,stage:'recovery'});
  const expectedId=makeId();
  if(!validRecordId(expectedId))throw recorderError('本次录音编号无效',{code:'RECORDER_INVALID_ID',attemptId,stage:'start'});
  try{await command('start',expectedId,deadline,{...(typeof attemptId==='string'?{attemptId}:{}),...(recoveryOf?{recoveryOf}:{})});}
  catch(error){
   // A lost reply is not a failed start. Only adopt this exact native record;
   // another active ID is never evidence that our command succeeded.
   if(error.code!=='RECORDER_COMMAND_TIMEOUT')throw error;
   const observed=await status();
   if(observed.stale||!observed.recording||observed.active?.id!==expectedId)throw error;
  }
  return confirm(expectedId,{source:'local',attemptId,recoveryOf});
 }
 async function stoppedHealth(s,expectedId){
  const id=expectedId||s.active?.id||null;
  const record=id?await readJSON(path.join(dir,'Recordings',id+'.json'),null):null;
  const recoverable=canRecoverLocalInterruption(s,record,id)&&!stopIntents.has(id);
  return {status:s.stale?'unknown':recoverable?'interrupted':'stopped',source:'local',recordId:id,recordStatus:record?.status||s.active?.status||null,stopReason:record?.stopReason||s.active?.stopReason||null,protocolVersion:s.protocolVersion||1,recoverable,message:s.error||record?.error||'本地录音已结束',elapsedSeconds:s.active?.durationSeconds??record?.durationSeconds};
 }
 async function health(expectedId=null){
  if(expectedId&&typeof expectedId==='object')expectedId=expectedId.recordId||null;
  if(expectedId&&!validRecordId(expectedId))return {status:'unknown',source:'local',recordId:null,recoverable:false,message:'待核对的录音编号无效'};
  const s=await status();
  if(expectedId&&s.active?.id&&s.active.id!==expectedId)return {status:'changed',source:'local',recordId:s.active.id,expectedRecordId:expectedId,recoverable:false,message:'当前录音已变化，保留新录音，不自动重开旧录音'};
  if(!s.recording)return stoppedHealth(s,expectedId);
  const id=s.active?.id;
  if(!id)return {status:'unknown',source:'local',recordId:expectedId,recoverable:false,message:'本地录音编号尚未确认'};
  const file=path.join(dir,'Recordings',id+'.wav');let a;
  try{a=await stat(file);}catch{return {status:'unknown',source:'local',recordId:id,recoverable:false,message:'本地录音文件暂不可读取，请检查录音状态'};}
  await wait(healthSampleMs);const next=await status();
  if(next.active?.id&&next.active.id!==id)return {status:'changed',source:'local',recordId:next.active.id,expectedRecordId:expectedId||id,recoverable:false,message:'当前录音已变化，保留新录音，不自动重开旧录音'};
  if(!next.recording)return stoppedHealth(next,expectedId||id);
  let b;try{b=await stat(file);}catch{return {status:'unknown',source:'local',recordId:id,recoverable:false,message:'本地录音文件暂不可读取，请检查录音状态'};}
  const advancing=next.active?.id===id&&(!s.pid||next.pid===s.pid)&&b.size>a.size&&next.active.durationSeconds>s.active.durationSeconds;
  return {status:advancing?'recording':'attention',source:'local',recordId:id,recoverable:false,message:advancing?'本地音频持续写入':'本地音频未持续写入，请检查麦克风',elapsedSeconds:next.active?.durationSeconds};
 }
 async function records(){
  if(!enabled)return [];
  let names;try{names=await readdir(path.join(dir,'Recordings'));}catch(e){if(e.code==='ENOENT')return [];throw e;}
  const result=[];
  for(const name of names.filter(n=>/^[a-zA-Z0-9-]{1,80}\.json$/.test(n))){const item=await readJSON(path.join(dir,'Recordings',name));if(item?.id===name.slice(0,-5))result.push({...item,file:path.join(dir,'Recordings',item.id+'.wav')});}
  return result.sort((a,b)=>b.startedAt-a.startedAt);
 }
 async function recoverUnlocked(attemptId,expectedId,deadline){
  if(!validRecordId(expectedId))throw recorderError('待恢复的录音编号无效',{code:'RECORDER_INVALID_ID',attemptId,stage:'recovery'});
  const s=await status(),record=await readJSON(path.join(dir,'Recordings',expectedId+'.json'),null);
  if(stopIntents.has(expectedId)||!canRecoverLocalInterruption(s,record,expectedId))throw recorderError('录音结束原因或当前状态不允许自动恢复，请检查录音状态',{code:'RECORDER_RECOVERY_NOT_ALLOWED',recordId:expectedId,attemptId,stage:'recovery'});
  return startUnlocked(attemptId,deadline,{recoveryOf:expectedId});
 }
 return {
  status,ensure:()=>serial(ensureUnlocked),start:(attemptId,deadline)=>serial(()=>startUnlocked(attemptId,deadline)),health,records,
  recover:(attemptId,expectedId,deadline=Infinity)=>serial(()=>recoverUnlocked(attemptId,expectedId,deadline)),
  permission:()=>serial(()=>command('permission')),
  stop:id=>{if(validRecordId(id))stopIntents.add(id);return serial(()=>{
   if(!validRecordId(id))throw recorderError('待结束的录音编号无效',{code:'RECORDER_INVALID_ID',stage:'stop'});
   return command('stop',id);
  });},
  preflight:()=>serial(preflightUnlocked),
  withIdleMaintenance:work=>serial(async()=>{
   const initialStatus=await status();
   if(!initialStatus.enabled||initialStatus.stale||initialStatus.recording||initialStatus.active&&!['saved','interrupted','failed'].includes(initialStatus.active.status))throw recorderError('录音器尚未空闲，暂不切换版本',{code:'RECORDER_MAINTENANCE_BLOCKED',stage:'maintenance'});
   let active=true;
   try{return await work({initialStatus,status,appPath,setApp:nextPath=>{
    if(!active)throw recorderError('录音器版本切换锁已释放',{code:'RECORDER_MAINTENANCE_EXPIRED',stage:'maintenance'});
    if(typeof nextPath!=='string'||!path.isAbsolute(nextPath))throw recorderError('录音器版本路径无效',{code:'RECORDER_INVALID_APP_PATH',stage:'maintenance'});
    appPath=nextPath;lastLaunch=-Infinity;
   }});}finally{active=false;}
  }),
  get busy(){return pending>0;},get appPath(){return appPath;}
 };
}

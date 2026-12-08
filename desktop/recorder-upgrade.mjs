// A versioned helper is activated only between recordings. The old signed app
// remains available for rollback; its running executable is never overwritten.
import path from 'node:path';
import {readFile,lstat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readJSON,atomicJSON} from './local-recorder.mjs';
const run=promisify(execFile),sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const idle=s=>!s.stale&&!s.recording&&(!s.active||['saved','interrupted','failed'].includes(s.active.status));
async function verifiedRecorder(value,nativeRoot){
 if(!value||!/^\d+\.\d+\.\d+$/.test(value.version||''))throw Error('录音组件更新配置无效');
 const app=path.join(path.resolve(nativeRoot),'versions',value.version,'听课搭子录音.app');
 if(path.resolve(value.appPath||'')!==app||!/^[a-f0-9]{64}$/.test(value.sha256||''))throw Error('录音组件更新路径无效');
 const executable=path.join(app,'Contents/MacOS/recorder'),info=await lstat(executable);
 if(!info.isFile()||info.isSymbolicLink()||createHash('sha256').update(await readFile(executable)).digest('hex')!==value.sha256)throw Error('录音组件更新校验未通过');
 return {...value,appPath:app};
}
async function candidate(dir,nativeRoot){
 const value=await readJSON(path.join(dir,'recorder-upgrade.json'));
 if(!value)return null;
 if(value.schema!==1||!['pending','applied','permission_required'].includes(value.state))throw Error('录音组件更新配置无效');
 const checked=await verifiedRecorder(value,nativeRoot);
 if(value.state!=='applied'&&value.previousRecorder)checked.previousRecorder=await verifiedRecorder(value.previousRecorder,nativeRoot);
 return checked;
}
export async function preferredRecorderApp({dir,nativeRoot,legacyApp}){
 try{const value=await candidate(dir,nativeRoot);return value?.state==='applied'?value.appPath:value?.previousRecorder?.appPath||legacyApp;}catch{return legacyApp;}
}
export async function helperExecutable(pid,execute=run){
 if(!Number.isInteger(pid)||pid<=1)throw Error('原录音组件进程编号未确认');
 // launchd may have a narrow COLUMNS value and the C locale. Both unbounded
 // output and UTF-8 are required to compare Chinese executable paths exactly.
 return (await execute('/bin/ps',['-ww','-p',String(pid),'-o','comm='],{timeout:3000,env:{...process.env,LC_ALL:'en_US.UTF-8'}})).stdout.trim();
}
async function stopIdleHelper(pid,app){
 const command=await helperExecutable(pid);
 if(path.resolve(command)!==path.resolve(app,'Contents/MacOS/recorder'))throw Error('原录音组件进程身份不符，暂不切换');
 process.kill(pid,'SIGTERM');
 for(let i=0;i<50;i++){
  try{process.kill(pid,0);}catch(error){if(error.code==='ESRCH')return;throw error;}
  await sleep(100);
 }
 throw Error('原录音组件尚未退出，暂不启动新组件');
}
export async function runningHelperPids(app,execute=run){
 const executable=path.resolve(app,'Contents/MacOS/recorder');
 const result=await execute('/bin/ps',['-ww','-axo','pid=,comm='],{timeout:3000,env:{...process.env,LC_ALL:'en_US.UTF-8'}});
 return result.stdout.split('\n').flatMap(line=>{const m=line.trim().match(/^(\d+)\s+(.+)$/);return m&&path.resolve(m[2])===executable?[Number(m[1])]:[];});
}
export function createRecorderUpgrade({dir,nativeRoot,legacyApp,recorder,now=Date.now,wait=sleep,
 load=()=>candidate(dir,nativeRoot),persist=value=>atomicJSON(path.join(dir,'recorder-upgrade.json'),value),
 stop=stopIdleHelper,running=runningHelperPids,launch=app=>run('/usr/bin/open',['-g','-j','-n',app,'--args',dir],{timeout:10000})}){
 let busy=false,lastError=null;
 async function status(){
  try{const c=await load();return c?{version:c.version,state:c.state,message:c.state==='applied'?'录音组件已更新':c.state==='permission_required'?'新版录音组件需要麦克风授权':'录音组件更新将在本节结束后启用',error:c.error||lastError}:null;}
  catch{return {state:'error',message:'录音组件更新暂不可用，继续使用原组件'};}
 }
 async function maybeApply({force=false}={}){
  if(busy)return {deferred:true};busy=true;
  try{
   const c=await load();if(!c||c.state==='applied')return {applied:c?.state==='applied'};
   if(!force&&c.nextAttemptAt&&now()<c.nextAttemptAt)return {deferred:true};
   if(c.permissionProbe?.permission!=='authorized'||c.permissionProbe?.helperVersion!==c.version||c.permissionProbe?.sha256!==c.sha256)return {deferred:true,permissionRequired:true};
   const before=await recorder.status();if(!idle(before))return {deferred:true,reason:'recording_or_unknown'};
   return await recorder.withIdleMaintenance(async maintenance=>{
    const current=await maintenance.status();if(!idle(current))return {deferred:true,reason:'recording_or_unknown'};
    const fallbackApp=c.previousRecorder?.appPath||legacyApp;
    const previousApp=maintenance.appPath===c.appPath?fallbackApp:(maintenance.appPath||fallbackApp);
    let stopped=false,failurePermission=null;
    try{
     if(current.helperVersion!==c.version){
      await stop(current.pid,previousApp);stopped=true;
      maintenance.setApp(c.appPath);await launch(c.appPath);
     }else maintenance.setApp(c.appPath);
     let ready=null;
     for(let i=0;i<50;i++){
      const s=await maintenance.status();
      if(!s.stale&&s.helperVersion===c.version&&s.protocolVersion>=2){ready=s;break;}
      await wait(100);
     }
     if(!ready)throw Error('新版录音组件尚未就绪');
     if(ready.permission!=='authorized'){failurePermission=ready.permission||'notDetermined';throw Error('新版录音组件需要重新授权麦克风');}
     const next={...c,state:'applied',appliedAt:now(),activePid:ready.pid};delete next.error;delete next.nextAttemptAt;
     await persist(next);lastError=null;return {applied:true,version:c.version};
    }catch(error){
     const s=await maintenance.status();
     const unconfirmedNew=stopped&&s.pid===current.pid&&s.helperVersion!==c.version;
     const liveNew=idle(s)&&!unconfirmedNew?[]:await running(c.appPath);
     // A stale heartbeat alone cannot authorize a kill. If the old helper was
     // stopped and the exact new executable is no longer alive, rollback is safe.
     if((!idle(s)||unconfirmedNew)&&(!stopped||liveNew.length)){
      await persist({...c,state:'pending',error:'录音组件状态未确认，已保护可能正在运行的录音',nextAttemptAt:now()+60000});
      throw Error('录音组件状态发生变化，已保护正在运行的录音');
     }
     if(idle(s)&&s.helperVersion===c.version){await stop(s.pid,c.appPath);stopped=true;}
     maintenance.setApp(previousApp);
     if(stopped){
      await launch(previousApp);let restored=false;
      for(let i=0;i<50;i++){
       const old=await maintenance.status();
       if(idle(old)&&old.permission==='authorized'&&old.helperVersion!==c.version){restored=true;break;}
       await wait(100);
      }
      if(!restored)throw Error('已恢复原录音组件路径，正在等待原组件就绪');
     }
     const next={...c,state:/授权/.test(error.message)?'permission_required':'pending',error:error.message,nextAttemptAt:now()+60000};
     if(failurePermission)next.permissionProbe={...c.permissionProbe,permission:failurePermission};
     await persist(next);throw error;
    }
   });
  }catch(error){lastError=error.message;return {applied:false,error:error.message};}
  finally{busy=false;}
 }
 return {status,maybeApply,get busy(){return busy;}};
}

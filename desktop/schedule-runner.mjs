import {START_KINDS,sessions,runnableEvents,preflightEvents} from './scheduler.mjs';
import {clockParts} from '../extension/schedule.js';
import {recorderDiagnostic,RECOVERABLE_STOP_REASONS} from './recorder-protocol.mjs';
// The production timer and tests use this same persisted state machine.
export async function runScheduleCycle({state,now=()=>new Date(),save,start,preflight,verifyRecording,recoverRecording,remind,notice,log,cancelled=()=>false}){
 for(const field of ['completed','attempts','preflightAttempts','preflightFailures','sessionRuns','alerted'])state[field]??={};
 const cutoff=clockParts(new Date(now().getTime()-8*86400000)).date;
 for(const field of ['completed','attempts','preflightAttempts','preflightFailures','sessionRuns','alerted'])state[field]=Object.fromEntries(Object.entries(state[field]).filter(([id])=>id.slice(0,10)>=cutoff));
 async function warn(id,message,urgent=false){
  const last=state.alerted[id]||0;
  if(now().getTime()-last<300000)return;
  state.alerted[id]=now().getTime();await save();await notice(message,urgent);
 }
 async function earlyWarning(e,message){
  const time=now().getTime(),id=e.id+':before-class';
  if(time>=Math.max(e.plannedAt,e.classAt-120000)&&time<e.classAt&&!state.alerted[id]){
   state.alerted[e.id]=time;state.alerted[e.id+':health']=time;
   await warn(id,message,true);return true;
  }
  return false;
 }
 for(const e of preflightEvents(state.settings,state.completed,now(),state.preflightAttempts)){
  if(cancelled())return;
  state.preflightAttempts[e.id]=now().getTime();await save();
  try{await preflight();state.completed[e.id]=now().getTime();delete state.preflightFailures[e.id];await log('课前录音准备检查通过，等待计划时间自动录制');}
  catch(err){state.preflightFailures[e.id]={message:err.message,diagnostic:recorderDiagnostic(err),checkedAt:now().getTime()};await save();await log('课前检查未通过：'+err.message,'warning');await warn(e.id,err.message,true);}
 }
 // Recheck throughout class; start confirmation is not evidence of continued audio.
 // Losing confirmation never clears completion: a manual stop must stay stopped.
 if(verifyRecording)for(const e of sessions(state.settings,now())){
  const run=state.sessionRuns[e.id],time=now().getTime();
  if(!state.completed[e.id]||!run||run.manuallyEndedAt||run.automaticallyEndedAt||time<e.plannedAt||time>=e.deadline||time-(run.lastHealthAttemptAt||run.health?.checkedAt||0)<30000)continue;
  if(cancelled())return;
  const previous=run.health;
  run.lastHealthAttemptAt=time;await save();
  try{run.health={...await verifyRecording({recordId:run.recordId||null,sessionId:e.id}),checkedAt:now().getTime()};}
  catch(error){run.health={status:'unknown',message:error.message,checkedAt:now().getTime()};}
  await save();
  const h=run.health;
  const mayRecover=typeof recoverRecording==='function'&&run.source==='local'&&run.recordId&&
   h.source==='local'&&h.recordId===run.recordId&&h.status==='interrupted'&&h.recordStatus==='interrupted'&&h.protocolVersion>=2&&h.recoverable===true&&RECOVERABLE_STOP_REASONS.has(h.stopReason)&&
   !run.manuallyEndedAt&&!run.automaticallyEndedAt&&now().getTime()<e.deadline&&
   now().getTime()>=(run.nextRecoveryAt||0)&&now().getTime()-(run.lastRecoveryAttemptAt||0)>=30000;
  if(mayRecover&&!cancelled()){
   const expectedId=run.recordId;
   run.lastRecoveryAttemptAt=now().getTime();run.recoveryAttemptCount=(run.recoveryAttemptCount||0)+1;run.recoveryStatus='recovering';await save();
   if(!cancelled()&&!run.manuallyEndedAt&&!run.automaticallyEndedAt){
    try{
     const result=await recoverRecording({attemptId:e.id,recordId:expectedId,deadline:e.deadline,kind:e.kind,date:e.date});
     if(cancelled()||run.manuallyEndedAt||run.automaticallyEndedAt){run.recoveryStatus='cancelled';await save();return;}
     if(!result?.confirmed||!result.recordId||result.recoveredFrom!==expectedId)throw Error('尚未确认自动恢复后的本地录音');
     run.recoveryHistory=[...(run.recoveryHistory||[]),{fromRecordId:expectedId,toRecordId:result.recordId,reason:h.stopReason,recoveredAt:now().getTime()}];
     Object.assign(run,{recordId:result.recordId,source:'local',recoveryStatus:'recovered',recoveryError:null,recoveryErrorDetails:null,estimatedStartedAt:result.estimatedStartedAt||null,health:{status:'recording',source:'local',recordId:result.recordId,recoverable:false,elapsedSeconds:result.elapsedSeconds,checkedAt:result.checkedAt||now().getTime(),message:'本地录音已恢复，原录音继续保留'}});
     delete run.nextRecoveryAt;await save();await log('本地录音意外中断后已恢复；原录音保留，中断期间的声音无法补录');continue;
    }catch(error){
     const changed=run.recoveryError!==error.message;run.recoveryStatus='retrying';run.recoveryError=error.message;run.recoveryErrorDetails=recorderDiagnostic(error);run.nextRecoveryAt=Math.max(now().getTime()+30000,Number.isFinite(error.retryAfterAt)?error.retryAfterAt:0);await save();
     if(changed)await log('本地录音自动恢复尚未确认：'+error.message,'warning');
    }
   }else{run.recoveryStatus='cancelled';await save();}
  }
  const changed=previous?.status!==run.health.status||previous?.message!==run.health.message;
  if(time>=e.classAt+60000){
   if(changed&&run.health.status!=='recording'){
    const elapsed=Number.isFinite(run.health.elapsedSeconds)?'（页面计时 '+run.health.elapsedSeconds+' 秒）':'';
    await log('课内录音检查：'+run.health.message+elapsed,'warning');
    await warn(e.id+':health','课内录音需要检查：'+run.health.message+'。请查看听课搭子的录音状态；结束录音仍由你操作。');
   }else if(changed&&previous?.status!=='recording'&&run.health.status==='recording')await log('课内录音检查：计时已恢复增加');
   continue;
  }
  if(run.health.status!=='recording'){
   const message='课前录音复查未通过：'+run.health.message+'；保留已有录音及手动结束状态，不会重复新建录音。';
   if(now().getTime()>=e.classAt&&!state.alerted[e.id+':class-start']){
    state.alerted[e.id+':health']=now().getTime();
    await warn(e.id+':class-start','已经上课，录音状态仍未通过复查，请查看听课搭子的录音状态。',true);
   }else if(!await earlyWarning(e,message))await warn(e.id+':health',message,true);
  }
 }
 for(const e of runnableEvents(state.settings,state.completed,state.attempts,now())){
  if(cancelled())return;
  if(!START_KINDS.includes(e.kind)){
   if(now().getTime()-(state.attempts[e.id]||0)<30000)continue;
   state.attempts[e.id]=now().getTime();await save();
   try{await remind();state.completed[e.id]=now().getTime();await save();}
   catch(error){await log('下课提醒未能启动，将稍后重试：'+error.message,'warning');}
   continue;
  }
  if((state.sessionRuns[e.id]?.retryAfterAt||0)>now().getTime())continue;
  await earlyWarning(e,'距离上课不足两分钟，仍未确认录音开始。程序正在继续重试，请检查听课搭子的麦克风授权。');
  const old=state.sessionRuns[e.id]||{};
  const run=state.sessionRuns[e.id]={...old,kind:e.kind,date:e.date,plannedAt:e.plannedAt,status:'starting',attemptCount:(old.attemptCount||0)+1,lastAttemptAt:now().getTime()};
  state.attempts[e.id]=now().getTime();await save();
  try{
   const result=await start(e.id,e.deadline);
   if(cancelled() || result?.cancelled){run.status='cancelled';await save();return;}
   if(!result?.confirmed)throw Error('尚未确认录音持续写入');
   Object.assign(run,{status:'confirmed',recordId:result.recordId||null,confirmedAt:now().getTime(),elapsedSeconds:result.elapsedSeconds,error:null,errorDetails:null,consecutiveStartFailures:0,retryAfterAt:null,source:result.source||'unknown',startClickedAt:result.startClickedAt??null,estimatedStartedAt:result.estimatedStartedAt||null,health:{status:'recording',checkedAt:result.checkedAt||now().getTime(),elapsedSeconds:result.elapsedSeconds,message:'已核对录音计时持续增加'}});
   state.completed[e.id]=run.confirmedAt;await save();
   await log(run.source==='local'?'本地自动录音已开始：已核对音频持续写入':run.source==='automatic'?(run.confirmedAt>=e.classAt?'课内补自动开启成功':'定时自动开启成功')+'：已自动点击开始，并核对听悟录音计时持续增加':run.source==='existing'?'检测到已有录音：计时持续增加，本次未自动点击开始':'已确认录音在进行；本次未记录启动来源');
  }catch(err){
   const changed=run.error!==err.message;run.status='retrying';run.error=err.message;run.errorDetails=recorderDiagnostic(err);run.consecutiveStartFailures=(run.consecutiveStartFailures||0)+1;run.retryAfterAt=Number.isFinite(err.retryAfterAt)?err.retryAfterAt:null;run.lastFailureAt=now().getTime();await save();
   if(changed || run.attemptCount===1)await log('自动录音未确认，将在课内继续重试：'+err.message,'warning');
   await warn(e.id,err.message);
  }
 }
 for(const e of sessions(state.settings,now())){
  if(state.completed[e.id])continue;
  if(now().getTime()>=e.deadline){
   if(state.sessionRuns[e.id]?.status==='missed')continue;
   state.sessionRuns[e.id]={...state.sessionRuns[e.id],kind:e.kind,date:e.date,plannedAt:e.plannedAt,status:'missed',error:'本节课结束前未能确认自动录音，请检查运行记录'};
   await save();await log('本节课未确认自动录音：'+e.kind,'warning');await warn(e.id+':missed','本节课未确认自动录音，已停止补开，请查看运行记录',true);
  }else if(now().getTime()>=e.classAt){
   const id=e.id+':class-start';
   if(!state.alerted[id])await warn(id,'已经到上课时间，仍未确认录音开始。程序正在继续重试，请检查听悟页面。',true);
  }
 }
}

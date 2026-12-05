import {clockParts} from '../extension/schedule.js';
import {markRecordingEnded} from './finish-recording.mjs';

export const AUTO_STOP_TIMES=Object.freeze({morning:'12:40',afternoon:'19:00'});
const RETRY_MS=30000;
const finished=record=>record&&['saved','interrupted'].includes(record.status);

export function skipAutomaticStopForDate(state,{date,kind},now=new Date()){
 if(date!==clockParts(now).date||!Object.hasOwn(AUTO_STOP_TIMES,kind))throw Error('只能跳过今天上午或下午的自动结束');
 state.autoStopExceptions??={};
 const entry={date,kind,skippedAt:now.getTime()};
 state.autoStopExceptions[`${date}:${kind}`]=entry;
 return entry;
}
const skipped=(state,deadline)=>{
 const entry=state.autoStopExceptions?.[`${deadline.date}:${deadline.kind}`];
 return entry?.date===deadline.date&&entry.kind===deadline.kind&&Number.isFinite(entry.skippedAt);
};

// Describe only the two sessions for today and the actual active recording.
// An active Friday recording remains controllable after a Saturday wake, while
// a saved historical recording can never authorize changing an old exception.
export function automaticStopControls(state,activeRecord=null,now=new Date()){
 const parts=clockParts(now),time=now.getTime();
 const deadline=activeRecord?.status==='recording'?automaticStopDeadline(activeRecord):null;
 const describe=(date,kind,dueAt,isActive=false)=>({
  date,kind,time:AUTO_STOP_TIMES[kind],dueAt,enabled:!skipped(state,{date,kind}),
  available:isActive||(![0,6].includes(parts.weekday)&&time<dueAt),active:isActive,
  overdue:isActive&&time>=dueAt
 });
 const today={date:parts.date};
 for(const [kind,cutoff] of Object.entries(AUTO_STOP_TIMES)){
  const dueAt=new Date(`${parts.date}T${cutoff}:00+08:00`).getTime();
  today[kind]=describe(parts.date,kind,dueAt,deadline?.date===parts.date&&deadline.kind===kind);
 }
 return {today,active:deadline?{...describe(deadline.date,deadline.kind,deadline.dueAt,true),recordId:deadline.recordId}:null};
}

export function setAutomaticStopForSession(state,{date,kind,enabled,confirmOverdue},now=new Date(),activeRecord=null){
 if(typeof enabled!=='boolean')throw Error('自动结束开关必须为开启或关闭');
 if(typeof date!=='string'||typeof kind!=='string'||!Object.hasOwn(AUTO_STOP_TIMES,kind))throw Error('无效的课堂自动结束选项');
 const controls=automaticStopControls(state,activeRecord,now);
 const active=controls.active;
 const target=active?.date===date&&active.kind===kind?active:controls.today.date===date?controls.today[kind]:null;
 if(!target?.available)throw Error('只能修改今天尚未结束的课堂或当前录音的自动结束');
 if(target.active&&target.overdue&&enabled&&confirmOverdue!==true)throw Object.assign(Error('本节已过截止时间，恢复后会结束录音，请确认'),{statusCode:409,code:'AUTO_STOP_CONFIRM_REQUIRED',control:target});
 const key=`${date}:${kind}`;
 if(enabled){if(state.autoStopExceptions)delete state.autoStopExceptions[key];}
 else{
  state.autoStopExceptions??={};
  state.autoStopExceptions[key]={date,kind,skippedAt:now.getTime()};
 }
 return {...target,enabled};
}

// Bind the deadline to the recording's start, not to whichever session happens
// to be open when the computer wakes. A new afternoon recording must survive
// a missed morning deadline.
export function automaticStopDeadline(record){
 if(!record?.id||!Number.isFinite(record.startedAt))return null;
 const parts=clockParts(new Date(record.startedAt));
 if([0,6].includes(parts.weekday))return null;
 for(const [kind,time] of Object.entries(AUTO_STOP_TIMES)){
  const dueAt=new Date(`${parts.date}T${time}:00+08:00`).getTime();
  if(record.startedAt<=dueAt)return {id:`${parts.date}:${kind}:${record.id}`,recordId:record.id,date:parts.date,kind,time,dueAt};
 }
 return null;
}

// Runs independently of browser/network work. Persist the exact target before
// issuing stop, so a restart or retry can never switch to a different recording.
export async function runAutomaticStopCycle({state,recorder,stop,save,log,now=()=>new Date()}){
 if(!state.settings.enabled)return {blockStarts:false};
 state.autoStops??={};
 const time=now().getTime();
 let status=await recorder.status();
 if(!status.enabled)return {blockStarts:false};
 if(status.stale){
  try{await recorder.ensure();status=await recorder.status();}
  catch{return {blockStarts:true};}
  if(status.stale)return {blockStarts:true};
 }
 const pending=Object.values(state.autoStops).filter(e=>!['ended','superseded'].includes(e.status));
 for(const entry of pending){
  if(status.recording&&status.active?.id===entry.recordId)continue;
  const record=(await recorder.records()).find(r=>r.id===entry.recordId);
  entry.status=finished(record)?'ended':'superseded';
  entry.checkedAt=time;
  if(finished(record)){
   entry.endedAt=record.endedAt||time;
   markRecordingEnded({id:entry.recordId,automatic:true,record,state,now:()=>time});
  }
  await save();
 }
 if(!status.recording)return {blockStarts:false};
 const deadline=automaticStopDeadline(status.active);
 if(!deadline||time<deadline.dueAt)return {blockStarts:false};
 if(skipped(state,deadline))return {blockStarts:false};
 let entry=state.autoStops[deadline.id];
 if(entry?.status==='ended')return {blockStarts:false};
 if(entry?.lastAttemptAt&&time-entry.lastAttemptAt<RETRY_MS)return {blockStarts:true};
 entry=state.autoStops[deadline.id]={...entry,...deadline,status:'stopping',lastAttemptAt:time,attempts:(entry?.attempts||0)+1};
 await save();
 if(!state.settings.enabled||skipped(state,deadline))return {blockStarts:false};
 try{
  await stop(entry.recordId);
  entry.status='ended';entry.endedAt=now().getTime();delete entry.error;
  await save();
  await log(`已到 ${entry.time}，录音已自动结束并进入上传队列`);
  return {blockStarts:false};
 }catch(error){
  entry.status='retrying';entry.error=error.message;await save();
  await log('定时结束录音尚未确认，将继续重试：'+error.message,'warning');
  return {blockStarts:true};
 }
}

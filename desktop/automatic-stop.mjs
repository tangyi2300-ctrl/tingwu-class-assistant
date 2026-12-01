import {clockParts} from '../extension/schedule.js';
import {markRecordingEnded} from './finish-recording.mjs';

export const AUTO_STOP_TIMES=Object.freeze({morning:'12:40',afternoon:'19:00'});
const RETRY_MS=30000;
const finished=record=>record&&['saved','interrupted'].includes(record.status);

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
 let entry=state.autoStops[deadline.id];
 if(entry?.status==='ended')return {blockStarts:false};
 if(entry?.lastAttemptAt&&time-entry.lastAttemptAt<RETRY_MS)return {blockStarts:true};
 entry=state.autoStops[deadline.id]={...entry,...deadline,status:'stopping',lastAttemptAt:time,attempts:(entry?.attempts||0)+1};
 await save();
 if(!state.settings.enabled)return {blockStarts:false};
 try{
  await stop(entry.recordId);
  entry.status='ended';entry.endedAt=now().getTime();delete entry.error;
  await save();
  await log(`已到 ${entry.time}，录音已自动结束，正在存入听悟`);
  return {blockStarts:false};
 }catch(error){
  entry.status='retrying';entry.error=error.message;await save();
  await log('定时结束录音尚未确认，将继续重试：'+error.message,'warning');
  return {blockStarts:true};
 }
}

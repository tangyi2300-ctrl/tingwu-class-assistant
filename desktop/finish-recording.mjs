// Both manual and scheduled stops finalize the native WAV before discovering
// uploads. Upload/network failures must never undo or postpone the stop.
export function markRecordingEnded({id,automatic,record,state,now=()=>Date.now()}){
 const endedAt=record.endedAt||now();
 for(const run of Object.values(state.sessionRuns||{}))if(run.recordId===id){
  if(automatic&&!run.manuallyEndedAt)run.automaticallyEndedAt=endedAt;
  if(!automatic&&!run.automaticallyEndedAt)run.manuallyEndedAt=endedAt;
  run.health={status:'ended',message:run.automaticallyEndedAt?'已按截止时间自动结束并保存':'已由你手动结束并保存',checkedAt:now()};
 }
}
export async function finishLocalRecording({id,automatic=false,recorder,state,save,uploads,log,now=()=>Date.now()}){
 await recorder.stop(id);
 const record=(await recorder.records()).find(r=>r.id===id&&['saved','interrupted'].includes(r.status));
 if(!record)throw Error('尚未确认录音已保存，临时音频已保留，请查看录音状态');
 markRecordingEnded({id,automatic,record,state,now});
 await save();
 try{await uploads.discover();}
 catch(error){await log('录音已结束，上传队列将重试：'+error.message,'warning');}
 uploads.tick().catch(error=>log(error.message,'warning').catch(()=>{}));
 return {message:'录音已结束，已进入自动上传听悟队列；云端确认成功后自动清理临时音频'};
}

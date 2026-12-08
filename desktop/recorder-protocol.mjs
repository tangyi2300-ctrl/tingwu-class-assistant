// Only explicit native interruption reasons authorize restarting a local
// recording. Process exits and stale/unknown status can also mean user intent.
export const RECOVERABLE_STOP_REASONS=new Set(['encoding_error','unexpected_finish','unexpected_stop']);
export function recorderError(message,details={}){
 const error=Error(message);
 for(const key of ['code','stage','domain','commandId','recordId','attemptId'])if(typeof details[key]==='string')error[key]=details[key].slice(0,180);
 for(const key of ['nativeCode','retryAfterAt'])if(Number.isFinite(details[key]))error[key]=details[key];
 if(details.inputDevice&&typeof details.inputDevice==='object')error.inputDevice=structuredClone(details.inputDevice);
 return error;
}
export function recorderDiagnostic(error){
 const result={};
 for(const key of ['code','stage','domain','commandId','recordId','attemptId'])if(typeof error?.[key]==='string')result[key]=error[key].slice(0,180);
 for(const key of ['nativeCode','retryAfterAt'])if(Number.isFinite(error?.[key]))result[key]=error[key];
 if(error?.inputDevice&&typeof error.inputDevice==='object')result.inputDevice=structuredClone(error.inputDevice);
 return Object.keys(result).length?result:null;
}
export function canRecoverLocalInterruption(status,record,expectedId){
 return !!expectedId&&!status.stale&&!status.recording&&status.protocolVersion>=2&&
  status.capabilities?.includes('stopReasons')&&(!status.active?.id||status.active.id===expectedId)&&
  record?.id===expectedId&&record.status==='interrupted'&&record.recoverable===true&&RECOVERABLE_STOP_REASONS.has(record.stopReason);
}

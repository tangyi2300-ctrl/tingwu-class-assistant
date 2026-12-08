import test from 'node:test';
import assert from 'node:assert/strict';
import {runScheduleCycle} from '../desktop/schedule-runner.mjs';
import {DEFAULTS} from '../extension/schedule.js';

const at=time=>new Date('2030-05-13T'+time+'+08:00');
const session='2030-05-13:morning';
function fixture(){
 let clock=at('09:55:00'),persisted;
 const f={state:{settings:{...DEFAULTS,enabled:true}},starts:0,recoveries:[],logs:[],notices:[],
  now:()=>clock,advance:time=>clock=at(time),save:async()=>{persisted=structuredClone(f.state);},reload:()=>f.state=structuredClone(persisted),
  preflight:async()=>{},remind:async()=>{},notice:async message=>f.notices.push(message),log:async(message,level)=>f.logs.push({message,level}),
  start:async()=>{f.starts++;return {confirmed:true,recordId:'original',source:'local',elapsedSeconds:1,estimatedStartedAt:clock.getTime(),checkedAt:clock.getTime()};},
  verifyRecording:async context=>{f.verifiedContext=context;return {status:'interrupted',source:'local',recordId:'original',recordStatus:'interrupted',stopReason:'encoding_error',protocolVersion:2,recoverable:true,message:'录音写入意外中断'};},
  recoverRecording:async context=>{f.recoveries.push(context);return {confirmed:true,recordId:'recovered',source:'local',recoveredFrom:context.recordId,elapsedSeconds:1,estimatedStartedAt:clock.getTime(),checkedAt:clock.getTime()};},
  cycle:()=>runScheduleCycle(f)};
 return f;
}
test('confirmed local interruption recovers only the expected record within class and retains completion/history',async()=>{
 const f=fixture();await f.cycle();const completed=f.state.completed[session];f.advance('10:20:00');await f.cycle();
 assert.equal(f.starts,1);assert.equal(f.recoveries.length,1);assert.deepEqual(f.verifiedContext,{recordId:'original',sessionId:session});
 assert.deepEqual(f.recoveries[0],{attemptId:session,recordId:'original',deadline:at('12:00:00').getTime(),kind:'morning',date:'2030-05-13'});
 const run=f.state.sessionRuns[session];assert.equal(run.recordId,'recovered');assert.equal(run.health.status,'recording');assert.equal(run.recoveryStatus,'recovered');
 assert.equal(f.state.completed[session],completed);assert.equal(run.recoveryHistory.length,1);assert.equal(run.recoveryHistory[0].fromRecordId,'original');
 assert.ok(f.logs.some(item=>item.message.includes('中断期间的声音无法补录')));
 f.reload();f.advance('10:20:10');await f.cycle();assert.equal(f.recoveries.length,1);
});
test('unknown/stale/saved/user/process/foreign/legacy observations and non-local starts never cause recovery',async()=>{
 const changes=[
  {status:'unknown'},{status:'stopped'},{status:'attention'}, {recordStatus:'saved'}, {recordId:'another'},
  {recoverable:false},{protocolVersion:1},{source:'existing'}, {stopReason:'requested_stop'},{stopReason:'manual'},
  {stopReason:'process_exit'},{stopReason:'process_recovered'}, {stopReason:'unknown'}
 ];
 for(const change of changes){
  const f=fixture();await f.cycle();const original=f.verifyRecording;
  f.verifyRecording=async context=>({...await original(context),...change});f.advance('10:20:00');await f.cycle();
  assert.equal(f.recoveries.length,0,JSON.stringify(change));assert.equal(f.starts,1);assert.equal(f.state.sessionRuns[session].recordId,'original');
 }
 const manual=fixture();await manual.cycle();manual.state.sessionRuns[session].source='existing';manual.advance('10:20:00');await manual.cycle();assert.equal(manual.recoveries.length,0);
});
test('explicit manual/automatic end wins over recovery and no recovery is attempted after the classroom deadline',async()=>{
 for(const field of ['manuallyEndedAt','automaticallyEndedAt']){
  const f=fixture();await f.cycle();f.state.sessionRuns[session][field]=at('10:00:00').getTime();f.advance('10:20:00');await f.cycle();assert.equal(f.recoveries.length,0);
 }
 const ended=fixture();await ended.cycle();ended.advance('12:00:00');await ended.cycle();assert.equal(ended.recoveries.length,0);
});
test('a manual end arriving while recovery intent is saved prevents the native recovery call',async()=>{
 const f=fixture();await f.cycle();const save=f.save;
 f.save=async()=>{if(f.state.sessionRuns[session].recoveryStatus==='recovering')f.state.sessionRuns[session].manuallyEndedAt=f.now().getTime();await save();};
 f.advance('10:20:00');await f.cycle();assert.equal(f.recoveries.length,0);assert.equal(f.starts,1);
});
test('failed recovery respects native retry time, persists diagnostics, and retries safely after restart',async()=>{
 const f=fixture();await f.cycle();
 f.recoverRecording=async context=>{f.recoveries.push(context);throw Object.assign(Error('输入设备尚未准备好'),{code:'RECORDER_PREPARE_FAILED',stage:'preparing',domain:'SyntheticAudioDomain',nativeCode:-9,retryAfterAt:at('10:22:00').getTime()});};
 f.advance('10:20:00');await f.cycle();assert.equal(f.recoveries.length,1);assert.equal(f.state.sessionRuns[session].recordId,'original');
 assert.equal(f.state.sessionRuns[session].recoveryErrorDetails.code,'RECORDER_PREPARE_FAILED');f.reload();f.advance('10:20:31');await f.cycle();assert.equal(f.recoveries.length,1);
 f.advance('10:22:00');await f.cycle();assert.equal(f.recoveries.length,2);assert.ok(f.state.completed[session]);
});
test('unconfirmed recovery results do not replace the original session record ID',async()=>{
 const f=fixture();await f.cycle();f.recoverRecording=async()=>({confirmed:true,recordId:'unrelated',recoveredFrom:'wrong-original'});
 f.advance('10:20:00');await f.cycle();assert.equal(f.state.sessionRuns[session].recordId,'original');assert.equal(f.state.sessionRuns[session].recoveryStatus,'retrying');
});
test('startup failures retain structured diagnosis and honor retryAfterAt without stopping all later class retries',async()=>{
 const f=fixture();f.start=async()=>{f.starts++;throw Object.assign(Error('录音暂未准备好'),{code:'RECORDER_COOLDOWN',stage:'starting',domain:'SyntheticAudioDomain',nativeCode:-3,recordId:'failed-attempt',commandId:'command-one',retryAfterAt:at('09:55:45').getTime()});};
 await f.cycle();const run=f.state.sessionRuns[session];assert.equal(run.consecutiveStartFailures,1);assert.equal(run.errorDetails.recordId,'failed-attempt');assert.equal(run.errorDetails.nativeCode,-3);
 f.advance('09:55:06');await f.cycle();assert.equal(f.starts,1);f.reload();f.advance('09:55:46');
 f.start=async()=>{f.starts++;return {confirmed:true,source:'local',recordId:'good',elapsedSeconds:1};};await f.cycle();
 assert.equal(f.starts,2);assert.equal(f.state.sessionRuns[session].consecutiveStartFailures,0);assert.equal(f.state.sessionRuns[session].errorDetails,null);assert.ok(f.state.completed[session]);
});
test('preflight diagnostic failure is saved rather than reduced to an untraceable string',async()=>{
 const f=fixture();f.advance('09:50:00');f.preflight=async()=>{throw Object.assign(Error('未检测到输入设备'),{code:'RECORDER_INPUT_UNAVAILABLE',stage:'preflight'});};await f.cycle();
 assert.equal(f.state.preflightFailures['2030-05-13:preflight:morning'].diagnostic.code,'RECORDER_INPUT_UNAVAILABLE');assert.equal(f.starts,0);
});

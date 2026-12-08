import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,appendFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createLocalRecorder,atomicJSON,readJSON} from '../desktop/local-recorder.mjs';

// Real temporary mailbox/status/WAV files, with a deterministic native-helper
// simulator. No installed helper, microphone, permissions or process is touched.
async function fixture(t,{legacy=false}={}){
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-start-ipc-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 await mkdir(path.join(dir,'Recordings'));
 const f={dir,clock:Date.parse('2030-05-13T09:55:00+08:00'),commands:[],launches:[],sequence:0,lastCommand:null,dropStartReply:false};
 f.state={permission:'authorized',recording:false,error:'',pid:12345,...(!legacy?{protocolVersion:2,capabilities:['preflight','structuredErrors','stopReasons','identityGuard']}:{})};
 f.audio=id=>path.join(dir,'Recordings',id+'.wav');f.meta=id=>path.join(dir,'Recordings',id+'.json');
 f.snapshot=async()=>atomicJSON(path.join(dir,'status.json'),{...f.state,updatedAt:f.clock});
 f.reply=async(command,reply)=>atomicJSON(path.join(dir,'reply.json'),{id:command.id,...reply});
 f.setRecord=async(id,status='recording',extra={})=>{
  const record={id,status,startedAt:f.clock-1000,durationSeconds:1,...extra};
  await writeFile(f.audio(id),Buffer.alloc(32044));await atomicJSON(f.meta(id),record);
  f.state.active=record;f.state.recording=status==='recording';await f.snapshot();return record;
 };
 f.wait=async ms=>{
  f.clock+=ms;
  const command=await readJSON(path.join(dir,'command.json'));
  if(command&&command.id!==f.lastCommand){
   f.lastCommand=command.id;f.commands.push(command);
   const handled=await f.onCommand?.(command);
   if(!handled){
    if(command.action==='preflight')await f.reply(command,{ok:true,message:'ready',preflight:{permission:'authorized',canAttemptRecording:true,checkedAt:f.clock}});
    else if(command.action==='start'){
     await f.setRecord(command.recordId,'recording',{attemptId:command.attemptId,recoveryOf:command.recoveryOf,durationSeconds:0,startedAt:f.clock});
     if(!f.dropStartReply)await f.reply(command,{ok:true,message:'started'});
    }else if(command.action==='stop'){
     if(f.state.active?.id===command.recordId){
      f.state.recording=false;f.state.active={...f.state.active,status:f.state.active.status==='interrupted'?'interrupted':'saved',stopReason:'requested_stop',recoverable:false};
      await atomicJSON(f.meta(command.recordId),f.state.active);
     }
     await f.reply(command,{ok:true,message:'stopped'});
    }else await f.reply(command,{ok:true,message:'done'});
   }
  }
  await f.onWait?.(ms);
  if(f.state.recording&&f.state.active?.id){
   if(!f.freezeAudio)await appendFile(f.audio(f.state.active.id),Buffer.alloc(Math.max(2,Math.round(ms*32))));
   f.state.active={...f.state.active,durationSeconds:f.state.active.durationSeconds+ms/1000};
  }
  await f.snapshot();
 };
 f.recorder=createLocalRecorder({dir,app:'/isolated/legacy.app',now:()=>f.clock,wait:f.wait,pollMs:10,commandTimeoutMs:40,startSampleMs:50,healthSampleMs:50,makeId:()=>`test-${++f.sequence}`,launch:async appPath=>{f.launches.push(appPath);await f.snapshot();}});
 await f.snapshot();return f;
}

test('simultaneous local starts serialize the complete check/command/confirmation and retain the session attempt ID',async t=>{
 const f=await fixture(t);
 const first=f.recorder.start('2030-05-13:morning'),second=f.recorder.start('2030-05-13:morning');
 const [a,b]=await Promise.all([first,second]);
 assert.equal(a.confirmed,true);assert.equal(b.confirmed,true);assert.equal(a.recordId,b.recordId);
 assert.equal(a.source,'local');assert.equal(b.source,'existing');
 const starts=f.commands.filter(c=>c.action==='start');assert.equal(starts.length,1);assert.equal(starts[0].attemptId,'2030-05-13:morning');
 assert.ok(a.elapsedSeconds>0);assert.equal(f.recorder.busy,false);
});
test('a lost start reply is recovered only from the same native record and growing WAV rather than another start command',async t=>{
 const f=await fixture(t);f.dropStartReply=true;
 const result=await f.recorder.start('class');assert.equal(result.confirmed,true);
 assert.equal(f.commands.filter(c=>c.action==='start').length,1);assert.equal(result.recordId,f.state.active.id);
});
test('a lost reply followed by another active ID is not reported as our successful start',async t=>{
 const f=await fixture(t);f.dropStartReply=true;
 f.onWait=async()=>{if(f.commands.some(c=>c.action==='start')&&f.state.active.id!=='unrelated')await f.setRecord('unrelated');};
 await assert.rejects(f.recorder.start('class'),error=>error.code==='RECORDER_COMMAND_TIMEOUT');
 assert.equal(f.commands.filter(c=>c.action==='start').length,1);assert.equal(f.state.active.id,'unrelated');
});
test('a growing timer without growing WAV bytes never confirms audio and does not create another native recording on retry',async t=>{
 const f=await fixture(t);f.freezeAudio=true;
 await assert.rejects(f.recorder.start('class'),error=>error.code==='RECORDER_AUDIO_NOT_ADVANCING');
 await assert.rejects(f.recorder.start('class'),error=>error.code==='RECORDER_AUDIO_NOT_ADVANCING');
 assert.equal(f.commands.filter(c=>c.action==='start').length,1);
});
test('structured native start errors retain stage/domain/code/retry time and do not create a JS recording file',async t=>{
 const f=await fixture(t),retryAfterAt=f.clock+2000;
 f.onCommand=async command=>{
  if(command.action!=='start')return false;
  await f.reply(command,{ok:false,message:'录音未能启动',error:{code:'RECORDER_START_FAILED',stage:'starting',domain:'SyntheticAudioDomain',nativeCode:-7,retryAfterAt}});return true;
 };
 await assert.rejects(f.recorder.start('class'),error=>error.code==='RECORDER_START_FAILED'&&error.stage==='starting'&&error.domain==='SyntheticAudioDomain'&&error.nativeCode===-7&&error.retryAfterAt===retryAfterAt&&error.attemptId==='class'&&!!error.commandId&&!!error.recordId);
 assert.deepEqual(await f.recorder.records(),[]);
});
test('old helpers remain compatible: permission-only preflight and no unsupported preflight IPC',async t=>{
 const f=await fixture(t,{legacy:true});assert.equal((await f.recorder.preflight()).legacyHelper,true);
 const result=await f.recorder.start('legacy-class');assert.equal(result.confirmed,true);
 assert.equal(f.commands.filter(c=>c.action==='preflight').length,0);
});
test('expired scheduled starts do not write a start command',async t=>{
 const f=await fixture(t);await assert.rejects(f.recorder.start('expired',f.clock-1),error=>error.code==='RECORDER_COMMAND_EXPIRED');
 assert.equal(f.commands.length,0);
});
test('native preflight failure blocks startup before any start command or recording file',async t=>{
 const f=await fixture(t);
 f.onCommand=async command=>{
  if(command.action!=='preflight')return false;
  await f.reply(command,{ok:false,message:'未检测到可用输入设备',error:{code:'RECORDER_INPUT_UNAVAILABLE',stage:'preflight'}});return true;
 };
 await assert.rejects(f.recorder.start('class'),error=>error.code==='RECORDER_INPUT_UNAVAILABLE');
 assert.equal(f.commands.filter(c=>c.action==='start').length,0);assert.deepEqual(await f.recorder.records(),[]);
});
test('health checks do not confuse a changed active ID with continued recording of the original lesson',async t=>{
 const f=await fixture(t);await f.setRecord('old');
 f.onWait=async()=>{f.onWait=null;await f.setRecord('new');};
 const health=await f.recorder.health('old');assert.equal(health.status,'changed');assert.equal(health.recordId,'new');assert.equal(health.recoverable,false);
 assert.equal(f.commands.length,0);
});
test('only explicitly recoverable interrupted metadata from a new helper can start a recovery recording',async t=>{
 for(const stopReason of ['encoding_error','unexpected_finish','unexpected_stop']){
  const f=await fixture(t);await f.setRecord('old','interrupted',{stopReason,recoverable:true});
  const health=await f.recorder.health('old');assert.equal(health.status,'interrupted');assert.equal(health.recoverable,true);
  const result=await f.recorder.recover('class','old',f.clock+5000);
  assert.equal(result.confirmed,true);assert.equal(result.recoveredFrom,'old');assert.notEqual(result.recordId,'old');
  assert.equal(f.commands.find(c=>c.action==='start').recoveryOf,'old');assert.equal((await readJSON(f.meta('old'))).status,'interrupted');
 }
});
test('manual, requested, process, saved, unknown and missing recoverability never authorize automatic recovery',async t=>{
 const cases=[
  ['interrupted','manual',true],['interrupted','requested_stop',true],['interrupted','process_exit',true],['interrupted','process_recovered',true],
  ['saved','encoding_error',true],['interrupted','unknown',true],['interrupted','encoding_error',false]
 ];
 for(const [status,stopReason,recoverable] of cases){
  const f=await fixture(t);await f.setRecord('old',status,{stopReason,recoverable});
  assert.equal((await f.recorder.health('old')).recoverable,false);
  await assert.rejects(f.recorder.recover('class','old'),error=>error.code==='RECORDER_RECOVERY_NOT_ALLOWED');assert.equal(f.commands.length,0);
 }
 const legacy=await fixture(t,{legacy:true});await legacy.setRecord('old','interrupted',{stopReason:'encoding_error',recoverable:true});
 assert.equal((await legacy.recorder.health('old')).recoverable,false);await assert.rejects(legacy.recorder.recover('class','old'));assert.equal(legacy.commands.length,0);
});
test('stale status is unknown and cannot authorize a recovery or idle maintenance',async t=>{
 const f=await fixture(t);await f.setRecord('old','interrupted',{stopReason:'encoding_error',recoverable:true});
 await atomicJSON(path.join(f.dir,'status.json'),{...f.state,updatedAt:f.clock-7000});
 assert.equal((await f.recorder.health('old')).status,'unknown');await assert.rejects(f.recorder.recover('class','old'));
 await assert.rejects(f.recorder.withIdleMaintenance(()=>assert.fail('stale helper cannot be maintained')));
 assert.equal(f.commands.length,0);assert.equal(f.launches.length,0);
});
test('invalid status timestamps cannot be treated as fresh idle status for maintenance',async t=>{
 const f=await fixture(t);await atomicJSON(path.join(f.dir,'status.json'),{...f.state,updatedAt:'not-a-timestamp'});
 assert.equal((await f.recorder.status()).stale,true);
 await assert.rejects(f.recorder.withIdleMaintenance(()=>assert.fail('invalid timestamps cannot authorize replacing a helper')));
 assert.equal(f.commands.length,0);
});
test('a stop intent cancels a recovery queued behind idle maintenance',async t=>{
 const f=await fixture(t);await f.setRecord('old','interrupted',{stopReason:'encoding_error',recoverable:true});
 let entered,release;const inside=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
 const maintenance=f.recorder.withIdleMaintenance(async()=>{entered();await gate;});await inside;
 const recovery=f.recorder.recover('class','old'),rejected=assert.rejects(recovery,error=>['RECORDER_RECOVERY_NOT_ALLOWED','RECORDER_RECOVERY_CANCELLED'].includes(error.code));
 const stop=f.recorder.stop('old');release();await maintenance;await rejected;await stop;
 assert.equal(f.commands.filter(c=>c.action==='start').length,0);assert.equal((await readJSON(f.meta('old'))).stopReason,'requested_stop');
});
test('idle maintenance shares the mutation lock, changes only future launch selection, and expires its setter',async t=>{
 const f=await fixture(t);let staleSetter,entered,release;
 const inside=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
 const maintenance=f.recorder.withIdleMaintenance(async({initialStatus,status,appPath,setApp})=>{
  assert.equal(initialStatus.recording,false);assert.equal((await status()).pid,12345);assert.equal(appPath,'/isolated/legacy.app');
  setApp('/isolated/new-helper.app');staleSetter=setApp;entered();await gate;
 });await inside;
 const start=f.recorder.start('queued-class');assert.equal(f.commands.length,0);release();await maintenance;await start;
 assert.equal(f.recorder.appPath,'/isolated/new-helper.app');assert.throws(()=>staleSetter('/isolated/other.app'),error=>error.code==='RECORDER_MAINTENANCE_EXPIRED');
 f.state.recording=false;f.state.active={...f.state.active,status:'saved'};
 await atomicJSON(path.join(f.dir,'status.json'),{...f.state,updatedAt:f.clock-7000});await f.recorder.ensure();assert.deepEqual(f.launches,['/isolated/new-helper.app']);
});
test('idle maintenance never runs while a native recording or unknown active state exists',async t=>{
 const f=await fixture(t);await f.setRecord('live');
 await assert.rejects(f.recorder.withIdleMaintenance(()=>assert.fail('active recording must remain untouched')),error=>error.code==='RECORDER_MAINTENANCE_BLOCKED');
 f.state.recording=false;f.state.active.status='starting';await f.snapshot();
 await assert.rejects(f.recorder.withIdleMaintenance(()=>assert.fail('unknown active phase must remain untouched')));
 assert.equal(f.commands.length,0);
});
test('fresh saved/interrupted/failed terminal snapshots allow idle maintenance even when the old helper retains active metadata',async t=>{
 for(const status of ['saved','interrupted','failed']){
  const f=await fixture(t);await f.setRecord('finished',status);let maintained=false;
  await f.recorder.withIdleMaintenance(async({initialStatus})=>{assert.equal(initialStatus.active.status,status);maintained=true;});
  assert.equal(maintained,true);assert.equal(f.commands.length,0);
 }
});

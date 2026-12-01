import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createLocalRecorder,atomicJSON,readJSON} from '../desktop/local-recorder.mjs';
import {runAutomaticStopCycle} from '../desktop/automatic-stop.mjs';
import {finishLocalRecording} from '../desktop/finish-recording.mjs';

// Exercise the real recorder IPC adapter against an isolated simulated native
// helper. No microphone, browser, installed helper, or cloud request is used.
for(const [kind,start,end] of [['morning','09:55:00','12:40:00'],['afternoon','13:50:00','19:00:00']]){
 test(`${kind} deadline stops through native command IPC before discovering uploads`,async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'tingwu-stop-ipc-')),recordId=`ipc-${kind}`,stateFile=path.join(dir,'test-state.json'),recordFile=path.join(dir,'Recordings',recordId+'.json');
  const startedAt=Date.parse(`2026-11-30T${start}+08:00`),now=Date.parse(`2026-11-30T${end}+08:00`)+2000,sessionId=`2026-11-30:${kind}`;
  const state={settings:{enabled:true},completed:{[sessionId]:startedAt},sessionRuns:{[sessionId]:{recordId,status:'confirmed',health:{status:'recording'}}}},steps=[],commands=[];
  let active={id:recordId,status:'recording',startedAt,durationSeconds:(now-startedAt)/1000},recording=true,running=true,lastCommand=null,helperError=null;
  const snapshot=()=>atomicJSON(path.join(dir,'status.json'),{pid:0,updatedAt:Date.now(),permission:'authorized',recording,active});
  await mkdir(path.dirname(recordFile));await atomicJSON(recordFile,active);await snapshot();
  const helper=(async()=>{
   while(running){
    try{
     const command=await readJSON(path.join(dir,'command.json'));
     if(command&&command.id!==lastCommand){
      lastCommand=command.id;commands.push(command);steps.push('command');
      assert.equal(command.action,'stop');assert.equal(command.recordId,recordId);assert.ok(command.expiresAt>Date.now());
      const persisted=await readJSON(stateFile);assert.ok(Object.values(persisted.autoStops).some(entry=>entry.recordId===recordId&&entry.status==='stopping'));
      active={...active,status:'saved',endedAt:now};recording=false;await atomicJSON(recordFile,active);steps.push('metadata-saved');
      await snapshot();await atomicJSON(path.join(dir,'reply.json'),{id:command.id,ok:true,message:'simulated native audio saved'});
     }else await snapshot();
    }catch(error){
     helperError=error;
     if(lastCommand)await atomicJSON(path.join(dir,'reply.json'),{id:lastCommand,ok:false,message:error.message});
    }
    await delay(10);
   }
  })();
  try{
   const recorder=createLocalRecorder({dir,app:'/unused-isolated-test-helper.app',launch:async()=>{throw Error('test must never launch an installed helper');}});
   const save=async()=>{steps.push('state-save');await atomicJSON(stateFile,state);};
   const uploads={discover:async()=>{
    assert.equal((await readJSON(recordFile)).status,'saved');assert.equal(state.sessionRuns[sessionId].health.status,'ended');steps.push('discover');
   },tick:async()=>{assert.ok(steps.includes('discover'));steps.push('upload-tick');}};
   const log=async()=>{},stop=id=>finishLocalRecording({id,automatic:true,recorder,state,save,uploads,log,now:()=>now});
   const cycle=()=>runAutomaticStopCycle({state,recorder,stop,save,log,now:()=>new Date(now)});
   assert.equal((await recorder.status()).stale,false);assert.equal((await cycle()).blockStarts,false);
   await cycle();await cycle();
   assert.equal(helperError,null);assert.equal(commands.length,1);assert.equal(commands[0].recordId,recordId);
   assert.ok(steps.indexOf('command')<steps.indexOf('metadata-saved'));assert.ok(steps.indexOf('metadata-saved')<steps.indexOf('discover'));assert.ok(steps.indexOf('discover')<steps.indexOf('upload-tick'));
   assert.equal(steps.filter(step=>step==='discover').length,1);assert.equal((await recorder.records())[0].status,'saved');assert.equal((await recorder.status()).recording,false);
   assert.equal(state.sessionRuns[sessionId].automaticallyEndedAt,now);assert.equal(state.completed[sessionId],startedAt);assert.equal(Object.values((await readJSON(stateFile)).autoStops)[0].status,'ended');
  }finally{running=false;await helper;await rm(dir,{recursive:true,force:true});}
 });
}

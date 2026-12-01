import test from 'node:test';
import assert from 'node:assert/strict';
import {finishLocalRecording} from '../desktop/finish-recording.mjs';
import {runAutomaticStopCycle} from '../desktop/automatic-stop.mjs';

const startedAt=Date.parse('2026-11-30T09:55:00+08:00'),endedAt=Date.parse('2026-11-30T12:40:01+08:00');
function harness(automatic=true){
 const h={id:'record-one',automatic,clock:endedAt,state:{completed:{'2026-11-30:morning':startedAt},sessionRuns:{'2026-11-30:morning':{recordId:'record-one',status:'confirmed'},other:{recordId:'record-other',health:{status:'recording'}}}},calls:[],logs:[],saved:[],record:{id:'record-one',status:'saved',startedAt,endedAt},now:()=>h.clock};
 h.recorder={stop:async id=>h.calls.push(['stop',id]),records:async()=>{h.calls.push(['records']);return [h.record];}};
 h.save=async()=>{h.calls.push(['save']);h.saved.push(structuredClone(h.state));};
 h.uploads={discover:async()=>h.calls.push(['discover']),tick:async()=>h.calls.push(['tick'])};
 h.log=async(message,level)=>h.logs.push({message,level});
 h.finish=()=>finishLocalRecording(h);return h;
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('automatic stop confirms saved audio, preserves completed starts, then immediately queues upload',async()=>{
 const h=harness(),other=structuredClone(h.state.sessionRuns.other),result=await h.finish();
 assert.deepEqual(h.calls,[['stop','record-one'],['records'],['save'],['discover'],['tick']]);
 const run=h.state.sessionRuns['2026-11-30:morning'];assert.equal(run.automaticallyEndedAt,endedAt);assert.equal(run.manuallyEndedAt,undefined);assert.equal(run.health.status,'ended');assert.match(run.health.message,/自动结束/);
 assert.deepEqual(h.saved[0].sessionRuns['2026-11-30:morning'],run);assert.equal(h.state.completed['2026-11-30:morning'],startedAt);assert.deepEqual(h.state.sessionRuns.other,other);assert.match(result.message,/上传听悟/);
});

test('manual stop retains its own end reason and uses the confirmed native end timestamp',async()=>{
 const h=harness(false);h.clock=endedAt+5000;await h.finish();const run=h.state.sessionRuns['2026-11-30:morning'];
 assert.equal(run.manuallyEndedAt,endedAt);assert.equal(run.automaticallyEndedAt,undefined);assert.match(run.health.message,/手动结束/);assert.equal(run.health.checkedAt,endedAt+5000);
});

test('racing manual and automatic retries never overwrite a previously recorded end reason',async()=>{
 const manual=harness(true);manual.state.sessionRuns['2026-11-30:morning'].manuallyEndedAt=endedAt-1;await manual.finish();assert.equal(manual.state.sessionRuns['2026-11-30:morning'].automaticallyEndedAt,undefined);assert.match(manual.state.sessionRuns['2026-11-30:morning'].health.message,/手动/);
 const automatic=harness(false);automatic.state.sessionRuns['2026-11-30:morning'].automaticallyEndedAt=endedAt-1;await automatic.finish();assert.equal(automatic.state.sessionRuns['2026-11-30:morning'].manuallyEndedAt,undefined);assert.match(automatic.state.sessionRuns['2026-11-30:morning'].health.message,/自动/);
});

test('interrupted audio can be saved and queued, and absent native end time uses the current clock',async()=>{
 const h=harness();h.record={id:h.id,status:'interrupted',startedAt};await h.finish();
 assert.equal(h.state.sessionRuns['2026-11-30:morning'].automaticallyEndedAt,endedAt);assert.ok(h.calls.some(([name])=>name==='discover'));
});

test('unconfirmed saving or a different saved recording rejects without marking ended or uploading',async()=>{
 for(const record of [{id:'record-one',status:'recording'},{id:'record-other',status:'saved'}]){
  const h=harness(),before=structuredClone(h.state);h.record=record;await assert.rejects(h.finish(),/尚未确认录音已保存/);
  assert.deepEqual(h.calls,[['stop','record-one'],['records']]);assert.deepEqual(h.state,before);assert.deepEqual(h.saved,[]);
 }
});

test('native stop refusal cannot mutate session state or enqueue any audio',async()=>{
 const h=harness(),before=structuredClone(h.state);h.recorder.stop=async id=>{h.calls.push(['stop',id]);throw Error('录音编号已变化');};
 await assert.rejects(h.finish(),/录音编号已变化/);assert.deepEqual(h.calls,[['stop','record-one']]);assert.deepEqual(h.state,before);
});

test('upload discovery failure is logged after the stop and still starts upload retry processing',async()=>{
 const h=harness();h.uploads.discover=async()=>{h.calls.push(['discover']);throw Error('queue temporarily unavailable');};
 await h.finish();assert.equal(h.state.sessionRuns['2026-11-30:morning'].health.status,'ended');assert.equal(h.calls.at(-1)[0],'tick');assert.ok(h.logs.some(({message,level})=>message.includes('上传队列将重试')&&level==='warning'));
});

test('background upload rejection cannot undo a confirmed stop or reject the stop response',async()=>{
 const h=harness();h.uploads.tick=async()=>{h.calls.push(['tick']);throw Error('network offline');};
 const result=await h.finish();await flush();assert.match(result.message,/上传听悟/);assert.equal(h.state.sessionRuns['2026-11-30:morning'].health.status,'ended');assert.ok(h.logs.some(({message})=>message==='network offline'));
});

test('production deadline runner and shared finalizer stop once, save, upload, and retain the start completion',async()=>{
 const h=harness();let recording=true;h.state.settings={enabled:true};h.recorder.status=async()=>({enabled:true,stale:false,recording,active:{...h.record,status:recording?'recording':'saved'}});
 h.recorder.stop=async id=>{assert.equal(id,h.id);assert.ok(Object.values(h.saved.at(-1).autoStops).some(entry=>entry.recordId===id&&entry.status==='stopping'));h.calls.push(['stop',id]);recording=false;};
 const cycle=()=>runAutomaticStopCycle({state:h.state,recorder:h.recorder,stop:id=>finishLocalRecording({...h,id}),save:h.save,log:h.log,now:()=>new Date(h.clock)});
 await cycle();await cycle();assert.equal(h.calls.filter(([name])=>name==='stop').length,1);assert.equal(h.calls.filter(([name])=>name==='discover').length,1);assert.equal(h.state.sessionRuns['2026-11-30:morning'].automaticallyEndedAt,endedAt);assert.equal(Object.values(h.state.autoStops)[0].status,'ended');assert.equal(h.state.completed['2026-11-30:morning'],startedAt);
});

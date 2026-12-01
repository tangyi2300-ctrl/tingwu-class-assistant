import test from 'node:test';
import assert from 'node:assert/strict';
import {AUTO_STOP_TIMES,automaticStopDeadline,runAutomaticStopCycle} from '../desktop/automatic-stop.mjs';

const at=value=>new Date(value.includes('T')?value+'+08:00':'2026-11-30T'+value+'+08:00');
const recording=(id='record-one',started='09:55:00')=>({id,startedAt:at(started).getTime(),status:'recording',durationSeconds:10});
function harness(time='12:40:00',active=recording()){
 let clock=at(time),persisted;
 const h={state:{settings:{enabled:true},completed:{'2026-11-30:morning':1}},status:{enabled:true,stale:false,recording:!!active,active},saved:[],stops:[],snapshots:[],logs:[],ensures:0,
  now:()=>clock,advance:value=>clock=at(value),
  save:async()=>{persisted=structuredClone(h.state);h.snapshots.push(persisted);},reload:()=>{h.state=structuredClone(persisted);},
  log:async(message,level)=>h.logs.push({message,level})};
 h.recorder={status:async()=>structuredClone(h.status),ensure:async()=>{h.ensures++;},records:async()=>structuredClone(h.saved)};
 h.stop=async id=>{
  h.stops.push(id);
  assert.ok(h.snapshots.some(snapshot=>Object.values(snapshot.autoStops||{}).some(entry=>entry.recordId===id&&entry.status==='stopping')),'persist stop intent before sending command');
  assert.equal(id,h.status.active?.id,'never stop a different active recording');
  h.status.recording=false;h.status.active={...h.status.active,status:'saved',endedAt:clock.getTime()};h.saved.push(structuredClone(h.status.active));
 };
 h.cycle=()=>runAutomaticStopCycle({state:h.state,recorder:h.recorder,stop:id=>h.stop(id),save:h.save,log:h.log,now:h.now});
 return h;
}

test('all five weekdays stop at 12:40 and 19:00, never before the selected deadline',async()=>{
 assert.deepEqual(AUTO_STOP_TIMES,{morning:'12:40',afternoon:'19:00'});
 for(let day=23;day<=27;day++)for(const [kind,start,before,due] of [['morning','09:55:00','12:39:59','12:40:00'],['afternoon','13:50:00','18:59:59','19:00:00']]){
  const date=`2026-11-${day}`,record=recording(`${kind}-${day}`,date+'T'+start),h=harness(date+'T'+before,record);
  await h.cycle();assert.deepEqual(h.stops,[],date+kind+' early');
  h.advance(date+'T'+due);await h.cycle();assert.deepEqual(h.stops,[record.id]);
  assert.equal(Object.values(h.state.autoStops)[0].status,'ended');
 }
});

test('deadline is based on Shanghai recording start and skips weekends and after-hours manual starts',()=>{
 const morning=automaticStopDeadline(recording('am'));
 assert.equal(morning.date,'2026-11-30');assert.equal(morning.kind,'morning');assert.equal(morning.time,'12:40');assert.equal(morning.dueAt,at('12:40:00').getTime());assert.equal(morning.recordId,'am');
 const afternoon=automaticStopDeadline(recording('pm','13:50:00'));
 assert.equal(afternoon.kind,'afternoon');assert.equal(afternoon.dueAt,at('19:00:00').getTime());
 assert.equal(automaticStopDeadline(recording('weekend','2026-11-28T09:55:00')),null);
 assert.equal(automaticStopDeadline(recording('evening','19:00:01')),null);
 assert.equal(automaticStopDeadline({id:'missing'}),null);
 assert.equal(automaticStopDeadline({id:'bad',startedAt:NaN}),null);
});

test('disabled schedule and weekend recordings never send a stop command',async()=>{
 const disabled=harness();disabled.state.settings.enabled=false;await disabled.cycle();assert.deepEqual(disabled.stops,[]);
 const weekend=harness('2026-11-28T19:00:00',recording('weekend','2026-11-28T09:55:00'));await weekend.cycle();assert.deepEqual(weekend.stops,[]);
});

test('pausing while the stop intent is being saved prevents stopping and preserves the target for later enable',async()=>{
 const h=harness(),save=h.save;
 h.save=async()=>{if(Object.values(h.state.autoStops||{}).some(entry=>entry.status==='stopping'))h.state.settings.enabled=false;await save();};
 assert.equal((await h.cycle()).blockStarts,false);assert.deepEqual(h.stops,[]);assert.equal(h.status.recording,true);
 h.reload();const pending=Object.values(h.state.autoStops)[0];assert.equal(pending.recordId,'record-one');assert.equal(pending.status,'stopping');assert.equal(h.state.settings.enabled,false);
 h.save=save;h.state.settings.enabled=true;h.advance('12:40:31');await h.cycle();assert.deepEqual(h.stops,['record-one']);assert.equal(Object.values(h.state.autoStops)[0].status,'ended');
});

test('a recording manually ended before cutoff remains ended with no automatic command',async()=>{
 const record={...recording(),status:'saved',endedAt:at('12:15:00').getTime()},h=harness('12:40:00',record);h.status.recording=false;h.saved.push(record);
 await h.cycle();assert.deepEqual(h.stops,[]);assert.equal(h.status.active.endedAt,at('12:15:00').getTime());
});

test('repeated polling and server restart do not stop twice or erase completed starts',async()=>{
 const h=harness();await h.cycle();await h.cycle();h.reload();h.advance('12:41:00');await h.cycle();
 assert.deepEqual(h.stops,['record-one']);assert.equal(h.state.completed['2026-11-30:morning'],1);
});

test('failed stop is persisted, blocks starting, and retries after thirty seconds including restart',async()=>{
 const h=harness(),finish=h.stop;let attempts=0;
 h.stop=async id=>{attempts++;if(attempts===1)throw Error('helper unavailable');return finish(id);};
 assert.equal((await h.cycle()).blockStarts,true);assert.equal(attempts,1);assert.notEqual(Object.values(h.state.autoStops)[0].status,'ended');
 h.reload();h.advance('12:40:20');assert.equal((await h.cycle()).blockStarts,true);assert.equal(attempts,1);
 h.advance('12:40:31');await h.cycle();assert.equal(attempts,2);assert.deepEqual(h.stops,['record-one']);assert.equal(Object.values(h.state.autoStops)[0].status,'ended');
});

test('stale recorder status is recovered and rechecked before issuing a stop',async()=>{
 const h=harness();h.status.stale=true;h.status.recording=false;
 h.recorder.ensure=async()=>{h.ensures++;h.status.stale=false;h.status.recording=true;};
 await h.cycle();assert.ok(h.ensures>=1);assert.deepEqual(h.stops,['record-one']);
});

test('unrecoverable stale status is unknown, never treated as confirmed absence',async()=>{
 const h=harness();h.status.stale=true;h.status.recording=false;h.recorder.ensure=async()=>{h.ensures++;throw Error('not responding');};
 const result=await h.cycle();
 assert.deepEqual(h.stops,[]);assert.ok(!Object.values(h.state.autoStops||{}).some(entry=>entry.status==='ended'));
 assert.equal(result.blockStarts,true);
 h.status.stale=false;h.status.recording=true;h.advance('12:41:00');await h.cycle();assert.deepEqual(h.stops,['record-one']);
});

test('late wake stops an overdue morning recording and leaves a new afternoon recording running',async()=>{
 const old=harness('13:58:00');await old.cycle();assert.deepEqual(old.stops,['record-one']);
 const fresh=harness('13:58:00',recording('afternoon','13:52:00'));await fresh.cycle();assert.deepEqual(fresh.stops,[]);assert.equal(fresh.status.recording,true);
 fresh.advance('19:00:00');await fresh.cycle();assert.deepEqual(fresh.stops,['afternoon']);
});

test('overdue recording is stopped after midnight, including a weekend wake after Friday',async()=>{
 for(const [start,wake] of [['2026-11-30T13:50:00','2026-12-01T08:00:00'],['2026-11-27T13:50:00','2026-11-28T08:00:00']]){
  const h=harness(wake,recording('overdue',start));await h.cycle();assert.deepEqual(h.stops,['overdue']);
 }
});

test('a pending old target never changes identity to stop a newly active recording',async()=>{
 const old=recording('old'),h=harness('13:58:00',recording('new','13:52:00')),event=automaticStopDeadline(old);
 h.state.autoStops={[event.id]:{...event,status:'stopping',lastAttemptAt:at('12:40:00').getTime()}};
 await h.cycle();assert.deepEqual(h.stops,[]);assert.equal(h.state.autoStops[event.id].recordId,'old');assert.equal(h.state.autoStops[event.id].status,'superseded');assert.equal(h.status.recording,true);
});

test('restart reconciles an already saved pending target without sending another stop',async()=>{
 const record={...recording(),status:'saved',endedAt:at('12:40:01').getTime()},h=harness('12:41:00',record),event=automaticStopDeadline(record);
 h.status.recording=false;h.saved=[record];h.state.autoStops={[event.id]:{...event,status:'stopping',lastAttemptAt:at('12:40:00').getTime()}};
 h.state.sessionRuns={'2026-11-30:morning':{recordId:record.id,status:'confirmed',health:{status:'recording'}}};
 await h.cycle();assert.deepEqual(h.stops,[]);assert.equal(h.state.autoStops[event.id].status,'ended');
 assert.equal(h.state.sessionRuns['2026-11-30:morning'].automaticallyEndedAt,record.endedAt);assert.equal(h.state.sessionRuns['2026-11-30:morning'].health.status,'ended');assert.match(h.state.sessionRuns['2026-11-30:morning'].health.message,/自动结束/);
});

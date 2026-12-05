import test from 'node:test';
import assert from 'node:assert/strict';
import {AUTO_STOP_TIMES,automaticStopDeadline,runAutomaticStopCycle,skipAutomaticStopForDate,automaticStopControls,setAutomaticStopForSession} from '../desktop/automatic-stop.mjs';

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

test('a skipped afternoon remains recording after cutoff and after restart or midnight',async()=>{
 const h=harness('18:59:00',recording('kept-afternoon','13:50:00'));
 skipAutomaticStopForDate(h.state,{date:'2026-11-30',kind:'afternoon'},h.now());await h.save();
 for(const time of ['19:00:00','23:59:00','2026-12-01T08:00:00']){
  h.reload();h.advance(time);assert.equal((await h.cycle()).blockStarts,false);assert.deepEqual(h.stops,[]);assert.equal(h.status.recording,true);
 }
 assert.equal(h.state.settings.enabled,true);
});

test('an afternoon exception leaves the morning and later dates with their normal cutoff',async()=>{
 const morning=harness();skipAutomaticStopForDate(morning.state,{date:'2026-11-30',kind:'afternoon'},morning.now());await morning.cycle();assert.deepEqual(morning.stops,['record-one']);
 const next=harness('2026-12-01T19:00:00',recording('next-afternoon','2026-12-01T13:50:00'));
 next.state.autoStopExceptions={'2026-11-30:afternoon':{date:'2026-11-30',kind:'afternoon',skippedAt:at('18:59:00').getTime()}};
 await next.cycle();assert.deepEqual(next.stops,['next-afternoon']);
});

test('exceptions accept only the current Shanghai date and a valid class period',()=>{
 for(const entry of [{date:'2026-12-01',kind:'afternoon'},{date:'2026-11-30',kind:'evening'},{date:'bad',kind:'afternoon'}]){
  const state={};assert.throws(()=>skipAutomaticStopForDate(state,entry,at('18:59:00')),/只能跳过今天/);assert.deepEqual(state,{});
 }
 const state={};skipAutomaticStopForDate(state,{date:'2026-11-30',kind:'afternoon'},new Date('2026-11-30T10:59:00Z'));
 assert.ok(state.autoStopExceptions['2026-11-30:afternoon']);
});

test('a skip arriving while stop intent is saved prevents the command',async()=>{
 const h=harness('19:00:00',recording('afternoon','13:50:00')),save=h.save;
 h.save=async()=>{skipAutomaticStopForDate(h.state,{date:'2026-11-30',kind:'afternoon'},h.now());await save();};
 assert.equal((await h.cycle()).blockStarts,false);assert.deepEqual(h.stops,[]);assert.equal(h.status.recording,true);
});

test('a date exception overrides an already retrying stop without blocking future starts',async()=>{
 const active=recording('afternoon','13:50:00'),h=harness('19:00:31',active),deadline=automaticStopDeadline(active);
 h.state.autoStops={[deadline.id]:{...deadline,status:'retrying',lastAttemptAt:at('19:00:00').getTime()}};
 skipAutomaticStopForDate(h.state,{date:'2026-11-30',kind:'afternoon'},h.now());await h.save();h.reload();
 assert.equal((await h.cycle()).blockStarts,false);assert.deepEqual(h.stops,[]);assert.equal(h.status.recording,true);
});

test('session controls describe today and the active period without changing the original schedule',()=>{
 const h=harness('13:55:00',recording('active-afternoon','13:50:00'));
 const controls=automaticStopControls(h.state,h.status.active,h.now());
 assert.equal(controls.today.date,'2026-11-30');assert.equal(controls.today.morning.available,false);
 assert.equal(controls.today.afternoon.available,true);assert.equal(controls.today.afternoon.active,true);
 assert.equal(controls.active.recordId,'active-afternoon');assert.equal(controls.active.dueAt,at('19:00:00').getTime());
 assert.equal(controls.active.enabled,true);assert.equal(controls.active.overdue,false);
 assert.equal(h.state.autoStopExceptions,undefined);assert.equal(h.state.settings.enabled,true);
});

test('session switch is reversible, persistent, and isolated from later dates',async()=>{
 const h=harness('18:59:00',recording('afternoon','13:50:00'));
 const request={date:'2026-11-30',kind:'afternoon'};
 const closed=setAutomaticStopForSession(h.state,{...request,enabled:false},h.now(),h.status.active);
 assert.equal(closed.enabled,false);await h.save();h.reload();h.advance('19:00:00');
 assert.equal(automaticStopControls(h.state,h.status.active,h.now()).active.enabled,false);
 assert.equal((await h.cycle()).blockStarts,false);assert.deepEqual(h.stops,[]);
 const restored=setAutomaticStopForSession(h.state,{...request,enabled:true,confirmOverdue:true},h.now(),h.status.active);
 assert.equal(restored.enabled,true);assert.equal(restored.overdue,true);assert.equal(h.state.autoStopExceptions['2026-11-30:afternoon'],undefined);
 await h.save();h.reload();await h.cycle();assert.deepEqual(h.stops,['afternoon']);
 assert.equal(h.state.settings.enabled,true);
});

test('closed switch remains local to its period and does not change the next workday',()=>{
 const state={settings:{enabled:true}};
 setAutomaticStopForSession(state,{date:'2026-11-30',kind:'afternoon',enabled:false},at('09:00:00'));
 const today=automaticStopControls(state,null,at('09:00:00'));
 assert.equal(today.today.morning.enabled,true);assert.equal(today.today.afternoon.enabled,false);
 const next=automaticStopControls(state,null,at('2026-12-01T09:00:00'));
 assert.equal(next.today.morning.enabled,true);assert.equal(next.today.afternoon.enabled,true);
});

test('cross-midnight active recording can restore its own Friday period on a weekend',async()=>{
 const active=recording('friday','2026-11-27T13:50:00');
 const h=harness('2026-11-27T18:59:00',active),request={date:'2026-11-27',kind:'afternoon'};
 setAutomaticStopForSession(h.state,{...request,enabled:false},h.now(),active);await h.save();h.reload();h.advance('2026-11-28T08:00:00');
 const controls=automaticStopControls(h.state,active,h.now());
 assert.equal(controls.today.date,'2026-11-28');assert.equal(controls.today.morning.available,false);assert.equal(controls.today.afternoon.available,false);
 assert.equal(controls.active.date,'2026-11-27');assert.equal(controls.active.available,true);assert.equal(controls.active.enabled,false);assert.equal(controls.active.overdue,true);
 setAutomaticStopForSession(h.state,{...request,enabled:true,confirmOverdue:true},h.now(),active);await h.save();await h.cycle();assert.deepEqual(h.stops,['friday']);
});

test('restoring an overdue active session requires explicit confirmation before any mutation',()=>{
 const active=recording('afternoon','13:50:00'),now=at('19:00:00');
 for(const confirmOverdue of [undefined,false,'true',1,null]){
  const state={settings:{enabled:true},autoStopExceptions:{'2026-11-30:afternoon':{date:'2026-11-30',kind:'afternoon',skippedAt:at('18:59:00').getTime()}}};
  const before=structuredClone(state);
  assert.throws(()=>setAutomaticStopForSession(state,{date:'2026-11-30',kind:'afternoon',enabled:true,confirmOverdue},now,active),error=>{
   assert.equal(error.statusCode,409);assert.equal(error.code,'AUTO_STOP_CONFIRM_REQUIRED');
   assert.equal(error.control.recordId,'afternoon');assert.equal(error.control.enabled,false);assert.equal(error.control.overdue,true);return true;
  });
  assert.deepEqual(state,before);
 }
});

test('confirmation does not authorize restoring a non-active expired or historical period',()=>{
 const state={settings:{enabled:true}},before=structuredClone(state);
 assert.throws(()=>setAutomaticStopForSession(state,{date:'2026-11-30',kind:'afternoon',enabled:true,confirmOverdue:true},at('19:01:00')));
 assert.throws(()=>setAutomaticStopForSession(state,{date:'2026-11-27',kind:'afternoon',enabled:true,confirmOverdue:true},at('19:01:00'),recording('current','13:50:00')));
 assert.deepEqual(state,before);
});

test('session control rejects non-booleans, unrelated history, weekends and expired inactive targets without mutation',()=>{
 const now=at('19:01:00'),active=recording('afternoon','13:50:00');
 for(const [request,record] of [
  [{date:'2026-11-30',kind:'afternoon',enabled:'false'},active],
  [{date:'2026-11-30',kind:'evening',enabled:false},active],
  [{date:'2026-11-29',kind:'afternoon',enabled:false},active],
  [{date:'2026-11-30',kind:'morning',enabled:false},active],
  [{date:'2026-11-30',kind:'afternoon',enabled:false},null],
  [{date:'2026-11-27',kind:'afternoon',enabled:true},{...recording('saved','2026-11-27T13:50:00'),status:'saved'}]
 ]){
  const state={settings:{enabled:true},autoStopExceptions:{'2026-11-27:afternoon':{date:'2026-11-27',kind:'afternoon',skippedAt:1}}},before=structuredClone(state);
  assert.throws(()=>setAutomaticStopForSession(state,request,now,record));assert.deepEqual(state,before);
 }
 const state={};assert.throws(()=>setAutomaticStopForSession(state,{date:'2026-11-28',kind:'afternoon',enabled:false},at('2026-11-28T09:00:00')));assert.deepEqual(state,{});
});

test('pausing the schedule does not prevent managing a per-session exception',()=>{
 const state={settings:{enabled:false}},now=at('13:55:00'),active=recording('afternoon','13:50:00');
 setAutomaticStopForSession(state,{date:'2026-11-30',kind:'afternoon',enabled:false},now,active);
 assert.equal(automaticStopControls(state,active,now).active.enabled,false);assert.equal(state.settings.enabled,false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createRecorderUpgrade,preferredRecorderApp} from '../desktop/recorder-upgrade.mjs';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
function fixture(){
 const f={candidate:{schema:1,version:'0.21.0',state:'pending',appPath:'/native/versions/0.21.0/听课搭子录音.app',sha256:'a'.repeat(64),permissionProbe:{permission:'authorized',helperVersion:'0.21.0',sha256:'a'.repeat(64)}},state:{pid:10,recording:false,stale:false,permission:'authorized',active:{id:'finished',status:'saved'}},currentApp:'/native/legacy.app',stops:[],launches:[],maintenance:0};
 const recorder={status:async()=>structuredClone(f.state),withIdleMaintenance:async work=>{f.maintenance++;f.onMaintenance?.();return work({status:async()=>structuredClone(f.state),appPath:f.currentApp,setApp:app=>f.currentApp=app});}};
 f.upgrade=createRecorderUpgrade({dir:'/unused',nativeRoot:'/native',legacyApp:f.currentApp,recorder,now:()=>1000,wait:async()=>{},running:async()=>f.newExited?[]:[20],load:async()=>structuredClone(f.candidate),persist:async c=>f.candidate=structuredClone(c),stop:async(pid,app)=>{f.stops.push({pid,app});if(f.stopError)throw Error('cannot stop idle helper');},launch:async app=>{
  f.launches.push(app);
  if(app===f.candidate.appPath&&f.newExited){f.state={pid:10,recording:false,stale:true,permission:'authorized'};return;}
  if(app===f.candidate.appPath&&f.newHeartbeatMissing){f.state={pid:10,recording:false,stale:false,permission:'authorized'};return;}
  f.state=app===f.candidate.appPath?{pid:20,stale:false,recording:!!f.newRecording,helperVersion:'0.21.0',protocolVersion:f.protocol||2,permission:f.denied?'denied':'authorized'}:{pid:30,stale:false,recording:false,permission:'authorized'};
 }});return f;
}
test('recording, stale, and unknown helper states defer upgrade without signalling any process',async()=>{
 for(const change of [{recording:true,active:{id:'current',status:'recording'}},{stale:true},{active:{status:'unknown'}}]){
  const f=fixture();Object.assign(f.state,change);const result=await f.upgrade.maybeApply();assert.equal(result.deferred,true);assert.equal(f.maintenance,0);assert.deepEqual(f.stops,[]);assert.deepEqual(f.launches,[]);
 }
});
test('idle helper switches under maintenance and persists the verified version for future launches',async()=>{
 const f=fixture(),result=await f.upgrade.maybeApply();assert.equal(result.applied,true);assert.equal(f.maintenance,1);assert.deepEqual(f.stops,[{pid:10,app:'/native/legacy.app'}]);
 assert.equal(f.currentApp,f.candidate.appPath);assert.equal(f.candidate.state,'applied');assert.equal(f.candidate.activePid,20);
 await f.upgrade.maybeApply();assert.equal(f.launches.length,1);
});
test('missing or mismatched permission proof keeps the existing signed helper available',async()=>{
 for(const change of [{permission:'denied'},{sha256:'wrong'},{helperVersion:'different'}]){
  const f=fixture();Object.assign(f.candidate.permissionProbe,change);const result=await f.upgrade.maybeApply();assert.equal(result.permissionRequired,true);assert.equal(f.maintenance,0);assert.equal(f.stops.length,0);
 }
});
test('a capture starting before the maintenance lock is acquired is preserved',async()=>{
 const f=fixture();f.onMaintenance=()=>Object.assign(f.state,{recording:true,active:{id:'new-active',status:'recording'}});
 const result=await f.upgrade.maybeApply();assert.equal(result.deferred,true);assert.equal(f.stops.length,0);assert.equal(f.launches.length,0);
});
test('authorization loss in the new idle helper rolls back to the complete old app',async()=>{
 const f=fixture();f.denied=true;const result=await f.upgrade.maybeApply();assert.equal(result.applied,false);assert.equal(f.currentApp,'/native/legacy.app');
 assert.deepEqual(f.stops.map(s=>s.pid),[10,20]);assert.equal(f.launches.at(-1),'/native/legacy.app');assert.equal(f.candidate.state,'permission_required');
});
test('an unexpectedly active new helper is never stopped for rollback',async()=>{
 const f=fixture();f.denied=true;f.newRecording=true;const result=await f.upgrade.maybeApply();assert.equal(result.applied,false);assert.match(result.error,/保护/);assert.deepEqual(f.stops.map(s=>s.pid),[10]);assert.equal(f.launches.length,1);
});
test('an already running verified new helper is adopted without a restart',async()=>{
 const f=fixture();Object.assign(f.state,{helperVersion:'0.21.0',protocolVersion:2});await f.upgrade.maybeApply();assert.equal(f.candidate.state,'applied');assert.equal(f.stops.length,0);assert.equal(f.launches.length,0);
});
test('a new helper that exits before publishing a heartbeat safely returns to the old app',async()=>{
 const f=fixture();f.newExited=true;const result=await f.upgrade.maybeApply();assert.equal(result.applied,false);assert.equal(f.currentApp,'/native/legacy.app');assert.equal(f.launches.at(-1),'/native/legacy.app');assert.equal(f.candidate.state,'pending');assert.match(f.candidate.error,/尚未就绪/);assert.deepEqual(f.stops.map(s=>s.pid),[10]);
});
test('a still-alive new helper without a heartbeat is protected even while the old idle snapshot looks fresh',async()=>{
 const f=fixture();f.newHeartbeatMissing=true;const result=await f.upgrade.maybeApply();assert.equal(result.applied,false);assert.match(result.error,/保护/);assert.equal(f.launches.length,1);assert.deepEqual(f.stops.map(s=>s.pid),[10]);assert.equal(f.candidate.state,'pending');
});
test('an already-running idle new helper without permission is stopped before legacy fallback',async()=>{
 const f=fixture();Object.assign(f.state,{pid:20,helperVersion:'0.21.0',protocolVersion:2,permission:'denied'});const result=await f.upgrade.maybeApply();
 assert.equal(result.applied,false);assert.deepEqual(f.stops.map(s=>s.pid),[20]);assert.equal(f.launches.at(-1),'/native/legacy.app');assert.equal(f.candidate.state,'permission_required');assert.equal(f.candidate.permissionProbe.permission,'denied');
 const count=f.stops.length;await f.upgrade.maybeApply({force:true});assert.equal(f.stops.length,count);
});
test('a failed idle stop does not launch a competing helper',async()=>{
 const f=fixture();f.stopError=true;const result=await f.upgrade.maybeApply();assert.equal(result.applied,false);assert.equal(f.launches.length,0);assert.equal(f.currentApp,'/native/legacy.app');
});
test('preferred app requires an exact versioned path and executable hash, otherwise falls back',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-upgrade-config-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const nativeRoot=path.join(dir,'native'),appPath=path.join(nativeRoot,'versions/0.21.0/听课搭子录音.app');
 await mkdir(path.join(appPath,'Contents/MacOS'),{recursive:true});const bytes=Buffer.from('synthetic non-executable helper');await writeFile(path.join(appPath,'Contents/MacOS/recorder'),bytes);
 const c={schema:1,state:'applied',version:'0.21.0',appPath,sha256:createHash('sha256').update(bytes).digest('hex')};
 const file=path.join(dir,'recorder-upgrade.json'),args={dir,nativeRoot,legacyApp:'/legacy.app'};
 await writeFile(file,JSON.stringify(c));assert.equal(await preferredRecorderApp(args),appPath);
 c.sha256='b'.repeat(64);await writeFile(file,JSON.stringify(c));assert.equal(await preferredRecorderApp(args),'/legacy.app');
 c.appPath='/another.app';await writeFile(file,JSON.stringify(c));assert.equal(await preferredRecorderApp(args),'/legacy.app');
});
test('a pending upgrade retains its verified previously applied version rather than selecting the original legacy helper',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-previous-recorder-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const nativeRoot=path.join(dir,'native');
 const make=async(version,content)=>{const appPath=path.join(nativeRoot,'versions',version,'听课搭子录音.app');await mkdir(path.join(appPath,'Contents/MacOS'),{recursive:true});const bytes=Buffer.from(content);await writeFile(path.join(appPath,'Contents/MacOS/recorder'),bytes);return {version,appPath,sha256:createHash('sha256').update(bytes).digest('hex')};};
 const previous=await make('0.20.0','previous verified recorder'),next=await make('0.21.0','new staged recorder');
 const file=path.join(dir,'recorder-upgrade.json'),config={schema:1,state:'pending',...next,previousRecorder:previous},args={dir,nativeRoot,legacyApp:'/legacy.app'};
 await writeFile(file,JSON.stringify(config));assert.equal(await preferredRecorderApp(args),previous.appPath);
 config.previousRecorder={...previous,sha256:'b'.repeat(64)};await writeFile(file,JSON.stringify(config));assert.equal(await preferredRecorderApp(args),'/legacy.app');
 config.previousRecorder={...previous,appPath:'/foreign.app'};await writeFile(file,JSON.stringify(config));assert.equal(await preferredRecorderApp(args),'/legacy.app');
 config.state='applied';await writeFile(file,JSON.stringify(config));assert.equal(await preferredRecorderApp(args),next.appPath);
});
test('the next upgrade stops the previously applied versioned executable under the maintenance lock',async()=>{
 const f=fixture(),previous='/native/versions/0.20.0/听课搭子录音.app';f.currentApp=previous;f.state.helperVersion='0.20.0';
 f.candidate.previousRecorder={version:'0.20.0',appPath:previous,sha256:'b'.repeat(64)};
 const result=await f.upgrade.maybeApply();assert.equal(result.applied,true);assert.deepEqual(f.stops,[{pid:10,app:previous}]);assert.equal(f.currentApp,f.candidate.appPath);
});
test('a rejected new helper rolls back to the previous versioned recorder instead of the initial legacy app',async()=>{
 const f=fixture(),previous='/native/versions/0.20.0/听课搭子录音.app';f.currentApp=f.candidate.appPath;
 f.candidate.previousRecorder={version:'0.20.0',appPath:previous,sha256:'b'.repeat(64)};
 Object.assign(f.state,{pid:20,helperVersion:'0.21.0',protocolVersion:2,permission:'denied'});
 const result=await f.upgrade.maybeApply();assert.equal(result.applied,false);assert.equal(f.currentApp,previous);assert.deepEqual(f.launches,[previous]);assert.deepEqual(f.stops,[{pid:20,app:f.candidate.appPath}]);assert.equal(f.candidate.state,'permission_required');
});

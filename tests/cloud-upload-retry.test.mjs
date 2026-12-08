import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,readdir,rm,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createLocalUploads} from '../desktop/local-uploads.mjs';
import {atomicJSON} from '../desktop/local-recorder.mjs';
import {validateRequest} from '../desktop/tingwu-api.mjs';

// Only temporary synthetic WAVs and injected transports. No installed app,
// real browser, cloud service, or recording process is involved.
const id='00000000-0000-4000-8000-000000000001';
const epoch=Date.parse('2030-05-13T09:58:00+08:00');
function wav(){const b=Buffer.alloc(64044);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(64000,40);return b;}
function ticket(transId='old-cloud',expiration='2099-01-01T00:00:00Z'){return {transId,getLink:'https://unit.oss-cn-hangzhou.aliyuncs.com/audio',sts:{endpoint:'oss-cn-hangzhou.aliyuncs.com',bucket:'unit',fileKey:'audio.wav',accessKeyId:'unit-key',accessKeySecret:'unit-secret',securityToken:'unit-token',expiration}};}
async function fixture(t){
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-cloud-retry-'));t.after(()=>rm(dir,{recursive:true,force:true}));await mkdir(path.join(dir,'Recordings'));
 const file=path.join(dir,'Recordings',id+'.wav');await writeFile(file,wav());
 const f={dir,file,clock:epoch+3600000,requests:[],creates:[],uploads:[],cloud:new Map(),active:{recording:false},records:[{id,file,status:'saved',startedAt:epoch,durationSeconds:2}]};
 f.recorder={records:async()=>structuredClone(f.records),status:async()=>structuredClone(f.active)};
 f.request=async body=>{
  validateRequest(body);f.requests.push(structuredClone(body));
  if(body.action==='getTransList')return {data:[]};
  if(body.action==='getTransResult')return {data:f.cloud.get(body.transId)};
  if(body.action==='generatePutLink'){
   f.creates.push(body.taskId);if(f.ambiguousCreate)throw Error('synthetic response lost after create');
   const transId='new-cloud-'+f.creates.length;f.cloud.set(transId,{transId,taskId:body.taskId,status:1,fileSize:64044,duration:0});return {data:ticket(transId)};
  }
  if(body.action==='syncPutLink'){const c=f.cloud.get(body.transId);if(c)c.duration=body.duration;return {success:true};}
  assert.fail('unexpected transport action');
 };
 f.make=options=>createLocalUploads({dir,recorder:f.recorder,request:f.request,autoCleanup:false,now:()=>f.clock,makeClient:()=>({multipartUpload:async(_key,file,options)=>{f.uploads.push({file,checkpoint:options.checkpoint});return {res:{status:200}};}}),...options});
 f.seed=async job=>atomicJSON(path.join(dir,'uploads.json'),{[id]:{id,startedAt:epoch,stage:'done',status:'uploaded',progress:1,attempts:1,transId:'old-cloud',...job}});
 f.raw=async()=>JSON.parse(await readFile(path.join(dir,'uploads.json'),'utf8'));
 f.remote=(changes={})=>{const c={transId:'old-cloud',taskId:'local-'+id,status:2,fileSize:64044,duration:2,...changes};f.cloud.set('old-cloud',c);return c;};
 return f;
}

test('cloud failure is visible, retains audio, and explicitly retries the same local recording with one new durable task',async t=>{
 const f=await fixture(t);await f.seed();const q=f.make();const old=f.remote();await q.reconcileCloud([old]);
 let job=(await q.status()).jobs[0];assert.equal(job.status,'attention');assert.equal(job.cloudState,'failed');assert.equal(job.cloudStatus,2);assert.equal(job.canRetry,true);
 await q.retry(id);let raw=(await f.raw())[id];const taskId=raw.taskId;assert.notEqual(taskId,'local-'+id);assert.match(taskId,/^local-[a-f0-9-]{36}$/);assert.equal(raw.attemptNumber,2);assert.deepEqual(raw.previousTransIds,['old-cloud']);assert.equal(raw.transId,undefined);assert.equal(f.creates.length,0);
 const restarted=f.make();await restarted.tick();job=(await restarted.status()).jobs[0];assert.equal(job.id,id);assert.equal(job.taskId,taskId);assert.equal(job.attemptNumber,2);assert.deepEqual(f.creates,[taskId]);assert.deepEqual(await readFile(f.file),wav());assert.deepEqual((await readdir(path.dirname(f.file))).filter(x=>x.endsWith('.wav')),[id+'.wav']);
 await restarted.reconcileCloud([{transId:job.transId,status:0}]);assert.equal((await restarted.forLocal(id)).cloudState,'ready');
 assert.doesNotMatch(JSON.stringify(await restarted.status()),/unit-secret|unit-token|unit-key|oss-cn/);
});

test('a replacement whose create response is uncertain cannot be recreated through retry or restart',async t=>{
 const f=await fixture(t);await f.seed();const q=f.make();await q.reconcileCloud([f.remote()]);await q.retry(id);f.ambiguousCreate=true;await q.tick();
 assert.equal((await q.forLocal(id)).failureCode,'UPLOAD_CREATE_UNCONFIRMED');assert.equal((await q.status()).jobs[0].canRetry,false);
 const restarted=f.make();await assert.rejects(restarted.retry(id),/未确认/);await restarted.tick();assert.equal(f.creates.length,1);assert.equal((await f.raw())[id].attemptNumber,2);
});

test('concurrent retry clicks share the busy guard and cannot schedule two replacement attempts',async t=>{
 const f=await fixture(t);await f.seed();const cloud=f.remote();let release,entered;const started=new Promise(r=>entered=r),waiting=new Promise(r=>release=r);
 const q=f.make({request:async body=>{if(body.action==='getTransResult'){entered();await waiting;return {data:cloud};}return f.request(body);}});await q.reconcileCloud([cloud]);
 const first=q.retry(id);await started;await assert.rejects(q.retry(id),/正在上传/);release();await first;assert.equal((await f.raw())[id].attemptNumber,2);assert.equal(f.creates.length,0);
});

test('ordinary multipart retry keeps its unexpired ticket and checkpoint without interpreting the unfinished cloud duration',async t=>{
 const f=await fixture(t),checkpoint={uploadId:'original-upload',partSize:5*1024*1024,doneParts:[{number:1,etag:'existing'}]};
 await f.seed({stage:'upload',status:'retrying',ticket:ticket(),checkpoint});f.remote({status:1,duration:0});const q=f.make();await q.retry(id);
 let raw=(await f.raw())[id];assert.equal(raw.transId,'old-cloud');assert.deepEqual(raw.checkpoint,checkpoint);assert.equal(raw.previousTransIds,undefined);assert.equal(f.requests.length,0);
 await q.tick();assert.equal(f.creates.length,0);assert.deepEqual(f.uploads[0].checkpoint,checkpoint);assert.equal(f.requests.filter(b=>b.action==='syncPutLink').length,1);
});

test('notify retry continues the same object even when its write credentials expired',async t=>{
 const f=await fixture(t);await f.seed({stage:'notify',status:'waiting_connection',ticket:ticket('old-cloud','2000-01-01T00:00:00Z')});const q=f.make();await q.retry(id);await q.tick();
 assert.equal(f.creates.length,0);assert.equal(f.uploads.length,0);assert.equal(f.requests.filter(b=>b.action==='getTransResult').length,0);assert.equal(f.requests.filter(b=>b.action==='syncPutLink').length,1);assert.equal((await q.forLocal(id)).transId,'old-cloud');
});

test('expired multipart credentials can replace only a known matching unnotified task',async t=>{
 const f=await fixture(t);await f.seed({stage:'upload',status:'attention',failureCode:'SecurityTokenExpired',ticket:ticket('old-cloud','2000-01-01T00:00:00Z')});f.remote({status:1,duration:0});const q=f.make();await q.retry(id);
 const job=(await f.raw())[id];assert.equal(job.attemptNumber,2);assert.equal(job.stage,'pending');assert.deepEqual(job.previousTransIds,['old-cloud']);assert.equal(job.ticket,undefined);assert.equal(f.creates.length,0);
});

test('a complete ready or processing cloud record is adopted without creating a replacement',async t=>{
 for(const status of [0,1]){
  const f=await fixture(t);await f.seed({stage:'upload',status:'attention',ticket:ticket('old-cloud','2000-01-01T00:00:00Z')});f.remote({status});const q=f.make();await q.retry(id);
  const job=await q.forLocal(id);assert.equal(job.transId,'old-cloud');assert.equal(job.cloudStatus,status);assert.equal(job.attemptNumber,1);assert.equal(job.canRetry,false);assert.equal(f.creates.length,0);assert.equal((await f.raw())[id].ticket,undefined);
 }
});

test('mismatched tasks, unknown, recycled or invalid cloud states never authorize a new upload',async t=>{
 for(const change of [{taskId:'local-00000000-0000-4000-8000-000000000099'},{status:3},{status:9},{status:10},{status:0,duration:0}]){
  const f=await fixture(t);await f.seed({stage:'upload',status:'attention',ticket:ticket('old-cloud','2000-01-01T00:00:00Z')});f.remote(change);const q=f.make();await assert.rejects(q.retry(id));assert.equal((await f.raw())[id].transId,'old-cloud');assert.equal(f.creates.length,0);assert.equal((await f.raw())[id].previousTransIds,undefined);
 }
});

test('active, stale-active, missing and unsaved local audio cannot be retried or mutated',async t=>{
 for(const mode of ['active','stale','missing','unsaved']){
  const f=await fixture(t);await f.seed();const cloud=f.remote();const q=f.make();await q.reconcileCloud([cloud]);
  if(mode==='active')f.active={recording:true,active:{id}};if(mode==='stale')f.active={recording:false,stale:true,active:{id}};if(mode==='missing')await unlink(f.file);if(mode==='unsaved')f.records[0].status='recording';
  assert.equal((await q.status()).jobs[0].canRetry,false);await assert.rejects(q.retry(id));assert.equal(f.requests.length,0);assert.equal((await f.raw())[id].transId,'old-cloud');
 }
});

test('an explicit recoveredFrom successor that is ready suppresses another retry of the old failure',async t=>{
 const f=await fixture(t),successor='00000000-0000-4000-8000-000000000002';await f.seed();const raw=await f.raw();raw[successor]={id:successor,startedAt:epoch,status:'uploaded',stage:'done',transId:'recovered-cloud'};await atomicJSON(path.join(f.dir,'uploads.json'),raw);
 f.records.push({id:successor,file:f.file,status:'saved',startedAt:epoch,recoveredFrom:id});const q=f.make();await q.reconcileCloud([f.remote(),{transId:'recovered-cloud',status:0}]);
 const old=(await q.status()).jobs.find(j=>j.id===id);assert.equal(old.canRetry,false);assert.match(old.retryBlockedReason,/恢复记录/);assert.equal((await q.retry(id)).recoveredBy,successor);assert.equal(f.requests.length,0);
});
test('deleted, suppressed, unfinished or failed successors never count as a verified recovery',async t=>{
 const successor='00000000-0000-4000-8000-000000000002';
 for(const mode of ['deleted','suppressed','attention','failed-with-old-verification']){
  const f=await fixture(t);await f.seed();const raw=await f.raw();
  raw[successor]={id:successor,startedAt:epoch,status:mode==='attention'?'attention':'uploaded',stage:'done',transId:'recovered-cloud',cloudStatus:mode==='failed-with-old-verification'?2:0,audioVerifiedAt:1,audioVerifiedBytes:64044};
  await atomicJSON(path.join(f.dir,'uploads.json'),raw);f.records.push({id:successor,file:f.file,status:'saved',startedAt:epoch,recoveredFrom:id});
  const q=f.make({isDeleted:value=>mode==='deleted'&&value===successor,isSuppressed:value=>mode==='suppressed'&&value===successor});
  await q.reconcileCloud([f.remote()]);const old=(await q.status()).jobs.find(j=>j.id===id);
  assert.equal(old.recoveredBy,null,mode);assert.equal(old.canRetry,true,mode);assert.doesNotMatch(old.retryBlockedReason||'',/恢复记录/,mode);assert.equal(f.requests.length,0);
 }
});

test('opted-in cloud monitoring detects failure without enabling split-child cleanup or recreating tasks',async t=>{
 const f=await fixture(t);await f.seed();f.remote();const q=f.make({monitorCloud:true});await q.tick();assert.equal((await q.status()).jobs[0].cloudState,'failed');assert.equal(f.creates.length,0);assert.deepEqual(await readFile(f.file),wav());
 const child=await fixture(t);await child.seed();child.remote();await child.make().tick();assert.equal(child.requests.length,0,'autoCleanup:false child queues preserve their existing verification flow');
});
test('resolved cloud failures stay terminal after refresh and restart without losing the old audio or cloud identity',async t=>{
 const f=await fixture(t);await f.seed();const cloud=f.remote();let q=f.make();await q.reconcileCloud([cloud]);await q.resolve(id,{transIds:['verified-recovery']});
 await q.reconcileCloud([cloud]);assert.equal((await q.status()).attentionCount,0);assert.equal((await q.forLocal(id)).status,'resolved');
 q=f.make();await q.reconcileCloud([cloud]);await q.tick();const job=await q.forLocal(id);
 assert.equal(job.status,'resolved');assert.equal(job.transId,'old-cloud');assert.equal(job.cloudStatus,2);assert.deepEqual(job.resolvedTransIds,['verified-recovery']);assert.equal((await q.status()).attentionCount,0);
 assert.equal(f.creates.length,0);assert.equal(f.requests.length,0);assert.deepEqual(await readFile(f.file),wav());
});
test('the optional full safe job index retains old replacement history beyond thirty finished jobs',async t=>{
 const f=await fixture(t);await f.seed({startedAt:epoch-86400000,cloudStatus:0,previousTransIds:['older-failed-cloud'],taskId:'local-00000000-0000-4000-8000-000000000099'});const raw=await f.raw();
 for(let i=0;i<35;i++)raw['recent-'+i]={id:'recent-'+i,startedAt:epoch+i*1000,status:'uploaded',stage:'done',transId:'recent-cloud-'+i};await atomicJSON(path.join(f.dir,'uploads.json'),raw);
 const q=f.make(),normal=await q.status();assert.equal(normal.jobs.length,30);assert.equal(normal.allJobs,undefined);assert.ok(!normal.jobs.some(j=>j.id===id));
 const complete=await q.status({includeAll:true});assert.equal(complete.jobs.length,30);assert.equal(complete.allJobs.length,36);assert.deepEqual(complete.allJobs.find(j=>j.id===id).previousTransIds,['older-failed-cloud']);assert.doesNotMatch(JSON.stringify(complete),/unit-secret|unit-token/);
});

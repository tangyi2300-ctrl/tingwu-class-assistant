import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,truncate} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createLocalUploads} from '../desktop/local-uploads.mjs';
import {atomicJSON} from '../desktop/local-recorder.mjs';
import {validateRequest} from '../desktop/tingwu-api.mjs';

// Isolated synthetic WAVs and injected cloud/OSS clients only. These tests never
// open a browser, access an installed queue, launch a helper, or use a microphone.
const ids=['00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002'];
const epoch=Date.parse('2030-05-13T09:55:00+08:00');
function wav(seconds=2,byteRate=32000,align=2){
 const b=Buffer.alloc(44+seconds*byteRate);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(byteRate/align,24);b.writeUInt32LE(byteRate,28);b.writeUInt16LE(align,32);b.writeUInt16LE(align*8,34);b.write('data',36);b.writeUInt32LE(b.length-44,40);b.fill(1,44);return b;
}
function ticket(id=ids[0]){return {transId:'unit-cloud-'+id.slice(-1),getLink:'https://unit.oss-cn-hangzhou.aliyuncs.com/'+id+'.wav',sts:{endpoint:'oss-cn-hangzhou.aliyuncs.com',bucket:'unit',fileKey:id+'.wav',accessKeyId:'unit-key',accessKeySecret:'unit-secret',securityToken:'unit-token',expiration:'2099-01-01T00:00:00Z'}};}
function connection(code,flags={}){return Object.assign(Error('synthetic connection unavailable'),{code,...flags});}
async function fixture(t,{count=1,audio=wav()}={}){
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-upload-recovery-'));t.after(()=>rm(dir,{recursive:true,force:true}));await mkdir(path.join(dir,'Recordings'));
 const records=[];for(const [index,id] of ids.slice(0,count).entries()){
  const file=path.join(dir,'Recordings',id+'.wav');await writeFile(file,audio);records.push({id,file,startedAt:epoch+index*60000,status:'saved'});
 }
 const f={dir,records,clock:epoch+3600000,logs:[],requests:[],uploads:[]};
 f.recorder={records:async()=>structuredClone(records)};
 f.request=async body=>{validateRequest(body);f.requests.push(structuredClone(body));if(body.action==='getTransList')return {data:[]};if(body.action==='generatePutLink')return {data:ticket(body.taskId.slice(6))};return {success:true};};
 f.makeClient=()=>({multipartUpload:async(key,file,options)=>{f.uploads.push({key,file,checkpoint:options.checkpoint});await options.progress(1,{uploadId:'unit-multipart',doneParts:[]});return {res:{status:200}};}});
 f.make=options=>createLocalUploads({dir,recorder:f.recorder,request:f.request,makeClient:f.makeClient,now:()=>f.clock,log:async(message,level)=>f.logs.push({message,level}),clearAudio:async()=>{throw Error('云端未核验，测试保留临时音频');},...options});
 f.raw=async()=>JSON.parse(await readFile(path.join(dir,'uploads.json'),'utf8'));
 return f;
}

test('a missing tab waits thirty seconds, logs only changes, then uploads without a manual retry',async t=>{
 const f=await fixture(t);let connected=false,calls=0;
 const q=f.make({request:async body=>{calls++;if(!connected)throw connection('TINGWU_NO_TAB',{notDispatched:true});return f.request(body);}});
 await q.tick();let status=await q.status(),job=status.jobs[0];
 assert.equal(job.status,'waiting_connection');assert.equal(job.connectionReason,'tab');assert.match(job.error,/连接恢复后自动上传/);assert.equal(status.pendingCount,1);assert.equal(q.pending,true);assert.equal(f.logs.length,1);
 const next=(await f.raw())[ids[0]].nextAttemptAt;assert.equal(next,f.clock+30000);
 f.clock+=10000;await q.tick();assert.equal(calls,1);
 f.clock+=20000;await q.tick();assert.equal(calls,2);assert.equal(f.logs.length,1,'same unavailable connection must not flood logs');
 connected=true;f.clock+=30000;await q.tick();status=await q.status();job=status.jobs[0];
 assert.equal(job.status,'uploaded');assert.equal(status.pendingCount,0);assert.equal(q.pending,false);assert.equal(f.requests.filter(b=>b.action==='generatePutLink').length,1);assert.equal(f.uploads.length,1);
 const raw=(await f.raw())[ids[0]];
 for(const key of ['error','diagnostic','connectionReason','failureCode','needsSplit','nextAttemptAt','ticket','checkpoint'])assert.equal(raw[key],undefined,key+' must clear after success');
 assert.doesNotMatch(JSON.stringify(status),/unit-secret|unit-token|unit-key/);assert.deepEqual(await readFile(f.records[0].file),wav());
});

test('changed connection reasons are visible and log once per change',async t=>{
 const f=await fixture(t);let code='TINGWU_NO_TAB';
 const q=f.make({request:async()=>{throw connection(code,{notDispatched:true});}});
 await q.tick();f.clock+=30000;await q.tick();assert.equal(f.logs.length,1);
 code='TINGWU_NOT_LOGGED_IN';f.clock+=30000;await q.tick();assert.equal((await q.status()).jobs[0].connectionReason,'login');assert.equal(f.logs.length,2);
 code='TINGWU_SCRIPT_DISABLED';f.clock+=30000;await q.tick();assert.equal((await q.status()).jobs[0].connectionReason,'permission');assert.match((await q.status()).jobs[0].error,/允许 Apple 事件中的 JavaScript/);assert.equal(f.logs.length,3);
});

test('creation rejected before dispatch or by explicit login denial recovers without a duplicate cloud task',async t=>{
 for(const [code,flags,reason] of [['TINGWU_NO_TAB',{notDispatched:true},'tab'],['TINGWU_SCRIPT_DISABLED',{notDispatched:true},'permission'],['TINGWU_NOT_LOGGED_IN',{safeToRetry:true},'login']]){
  const f=await fixture(t);let blocked=true,created=0;
  const q=f.make({request:async body=>{
   if(body.action==='generatePutLink'){
    if(blocked)throw connection(code,flags);
    created++;
   }
   return f.request(body);
  }});
  await q.tick();let job=(await q.status()).jobs[0];assert.equal(job.status,'waiting_connection');assert.equal(job.connectionReason,reason);assert.equal((await f.raw())[ids[0]].stage,'pending');assert.equal(created,0);
  blocked=false;f.clock+=30000;await q.tick();job=(await q.status()).jobs[0];assert.equal(job.status,'uploaded');assert.equal(created,1);assert.equal(f.uploads.length,1);
 }
});

test('a legacy missing-tab error during the read-only preflight waits and resumes safely',async t=>{
 const f=await fixture(t);let blocked=true;
 const q=f.make({request:async body=>{if(blocked&&body.action==='getTransList')throw Error('请保留一个已登录的听悟标签页，后台命名会自动恢复');return f.request(body);}});
 await q.tick();assert.equal((await q.status()).jobs[0].status,'waiting_connection');assert.equal((await f.raw())[ids[0]].stage,'pending');
 blocked=false;f.clock+=30000;await q.tick();assert.equal((await q.status()).jobs[0].status,'uploaded');assert.equal(f.requests.filter(b=>b.action==='generatePutLink').length,1);
});

test('raw permission or missing-tab errors after a create remain uncertain without explicit dispatch evidence',async t=>{
 for(const message of ['请开启 Chrome「显示 → 开发者 → 允许 Apple 事件中的 JavaScript」','请保留一个已登录的听悟标签页，后台命名会自动恢复']){
  const f=await fixture(t);let creates=0;
  const q=f.make({request:async body=>{if(body.action==='getTransList')return {data:[]};creates++;throw Error(message);}});
  await q.tick();assert.equal((await q.status()).jobs[0].status,'attention');assert.equal((await f.raw())[ids[0]].stage,'creating');
  f.clock+=30000;await q.tick();await assert.rejects(q.retry(ids[0]),/未确认/);assert.equal(creates,1);
 }
});

test('an ambiguous dispatched create never auto-repeats or resets through the retry button, including restart',async t=>{
 const f=await fixture(t);let creates=0;
 const args={request:async body=>{if(body.action==='getTransList')return {data:[]};creates++;throw Error('Chrome response timed out after request dispatch');}};
 let q=f.make(args);await q.tick();let job=(await q.status()).jobs[0];assert.equal(job.status,'attention');assert.equal(job.failureCode,'UPLOAD_CREATE_UNCONFIRMED');assert.equal(q.pending,false);assert.equal((await f.raw())[ids[0]].stage,'creating');
 f.clock+=86400000;q=f.make(args);await q.tick();await assert.rejects(q.retry(ids[0]),/避免重复上传/);assert.equal(creates,1);assert.equal((await f.raw())[ids[0]].stage,'creating');assert.equal((await q.status()).attentionCount,1);assert.deepEqual(await readFile(f.records[0].file),wav());
});

test('a crash during creation becomes attention on initialization without inspecting or retrying the audio',async t=>{
 const f=await fixture(t);await atomicJSON(path.join(f.dir,'uploads.json'),{[ids[0]]:{id:ids[0],stage:'creating',status:'uploading',attempts:1,startedAt:epoch}});
 const q=f.make({recorder:{records:async()=>[]},request:async()=>assert.fail('an ambiguous task must not be dispatched again')});
 const s=await q.status();assert.equal(s.jobs[0].status,'attention');assert.equal(s.pendingCount,0);assert.equal(q.pending,false);await q.tick();await assert.rejects(q.retry(ids[0]),/未确认/);
});

test('login loss during notify resumes the same uploaded object without creating or uploading it again',async t=>{
 const f=await fixture(t);let blocked=true;
 const q=f.make({request:async body=>{if(blocked&&body.action==='syncPutLink')throw connection('TINGWU_NOT_LOGGED_IN',{safeToRetry:true});return f.request(body);}});
 await q.tick();let raw=(await f.raw())[ids[0]];assert.equal(raw.stage,'notify');assert.equal(raw.status,'waiting_connection');assert.equal(raw.transId,ticket().transId);assert.ok(raw.ticket);assert.equal(f.uploads.length,1);
 blocked=false;f.clock+=30000;await q.tick();assert.equal((await q.status()).jobs[0].status,'uploaded');assert.equal(f.requests.filter(b=>b.action==='generatePutLink').length,1);assert.equal(f.uploads.length,1);
});

test('a multipart retry preserves its exact remote ID and checkpoint across restart',async t=>{
 const f=await fixture(t),checkpoint={uploadId:'unit-same-upload',doneParts:[{number:1,etag:'unit-etag'}]};let first=true,uploads=0;
 const makeClient=()=>({multipartUpload:async(_key,_file,options)=>{
  uploads++;
  if(first){first=false;await options.progress(.5,checkpoint);throw Object.assign(Error('connection reset'),{code:'ECONNRESET'});}
  assert.deepEqual(options.checkpoint,checkpoint);return {res:{status:200}};
 }});
 let q=f.make({makeClient});await q.tick();assert.equal((await q.status()).jobs[0].status,'retrying');assert.deepEqual((await f.raw())[ids[0]].checkpoint,checkpoint);
 f.clock+=30000;q=f.make({makeClient});await q.tick();assert.equal((await q.status()).jobs[0].status,'uploaded');assert.equal(uploads,2);assert.equal(f.requests.filter(b=>b.action==='generatePutLink').length,1);
});

test('a response timeout resumes the existing five-MiB checkpoint with slower-network settings after restart',async t=>{
 const audio=wav(400),f=await fixture(t,{audio}),remote=ticket(),clientSettings=[],attempts=[];
 const legacy={file:f.records[0].file,fileSize:audio.length,name:remote.sts.fileKey,partSize:5*1024*1024,uploadId:'unit-original-five-mib-upload',doneParts:[]};
 await atomicJSON(path.join(f.dir,'uploads.json'),{[ids[0]]:{id:ids[0],startedAt:epoch,status:'retrying',stage:'upload',progress:0,attempts:1,transId:remote.transId,ticket:remote,checkpoint:legacy}});
 const acknowledged={number:1,etag:'unit-original-part-etag'};let first=true;
 const makeClient=options=>{
  clientSettings.push(options);
  return {multipartUpload:async(key,file,options)=>{
   assert.equal(key,remote.sts.fileKey);assert.equal(file,f.records[0].file);
   assert.equal(options.parallel,2);assert.equal(options.partSize,1024*1024);
   assert.equal(options.checkpoint.partSize,5*1024*1024,'legacy part boundaries must not be rewritten');
   assert.equal(options.checkpoint.uploadId,legacy.uploadId);
   attempts.push(structuredClone(options.checkpoint));
   if(first){
    first=false;await options.progress(.25,{...options.checkpoint,doneParts:[acknowledged]});
    throw Object.assign(Error('Response timeout for 60000ms'),{name:'ResponseTimeoutError'});
   }
   assert.deepEqual(options.checkpoint,{...legacy,doneParts:[acknowledged]});
   return {res:{status:200}};
  }};
 };
 let q=f.make({makeClient});await q.tick();
 const persisted=(await f.raw())[ids[0]];
 assert.equal(persisted.status,'retrying');assert.equal(persisted.stage,'upload');assert.equal(persisted.transId,remote.transId);
 assert.deepEqual(persisted.checkpoint,{...legacy,doneParts:[acknowledged]});
 f.clock=persisted.nextAttemptAt;q=f.make({makeClient});await q.tick();
 assert.equal((await q.forLocal(ids[0])).status,'uploaded');assert.equal(attempts.length,2);
 assert.ok(clientSettings.every(options=>options.timeout===600000));
 assert.equal(f.requests.filter(body=>body.action==='generatePutLink').length,0,'an existing remote recording must not be created again');
 const notified=f.requests.filter(body=>body.action==='syncPutLink');assert.equal(notified.length,1);assert.equal(notified[0].transId,remote.transId);
 assert.deepEqual(await readFile(f.records[0].file),audio);
});

test('friendly-prefix SDK errors still redact upload credentials and signed URLs from public state and logs',async t=>{
 const f=await fixture(t),q=f.make({makeClient:()=>({multipartUpload:async()=>{throw Error('录音上传失败 unit-secret unit-token https://unit.oss-cn-hangzhou.aliyuncs.com/audio?signature=unit-signature');}})});
 await q.tick();assert.equal((await q.status()).jobs[0].status,'retrying');
 assert.doesNotMatch(JSON.stringify({status:await q.status(),logs:f.logs}),/unit-secret|unit-token|signature=/);
});

test('a closed upload gate still discovers audio and round-robin attempts let another job progress',async t=>{
 const f=await fixture(t,{count:2});let allowed=false;
 const q=f.make({canUpload:()=>allowed,request:async body=>{
  if(body.action==='generatePutLink'&&body.taskId==='local-'+ids[0])throw connection('TINGWU_NO_TAB',{notDispatched:true});
  return f.request(body);
 }});
 await q.tick();assert.equal((await q.status()).pendingCount,2);assert.equal(q.pending,true);assert.equal(f.requests.length,0);
 allowed=true;await q.tick();assert.equal((await q.forLocal(ids[0])).status,'waiting_connection');
 // Even when the first job is due again, the not-yet-attempted job goes first.
 f.clock+=30000;await q.tick();assert.equal((await q.forLocal(ids[1])).status,'uploaded');assert.equal((await q.forLocal(ids[0])).status,'waiting_connection');assert.equal((await q.status()).pendingCount,1);
});

test('a queue with automatic splitting disabled blocks audio over six hours, including restart',async t=>{
 const audio=wav(21601,1,1),f=await fixture(t,{audio});let requests=0;
 const args={autoSplit:false,request:async()=>{requests++;assert.fail('oversized audio must not create a cloud task');}};
 let q=f.make(args);await q.tick();const job=(await q.status()).jobs[0];assert.equal(job.status,'attention');assert.equal(job.needsSplit,true);assert.equal(job.failureCode,'AUDIO_TOO_LONG');assert.equal(q.pending,false);assert.equal((await f.raw())[ids[0]].nextAttemptAt,undefined);
 f.clock+=86400000;q=f.make(args);await q.tick();await assert.rejects(q.retry(ids[0]),/分段/);assert.equal(requests,0);assert.equal((await f.raw())[ids[0]].attempts,1);assert.deepEqual(await readFile(f.records[0].file),audio);
});

test('a child queue rejects a sparse WAV over two GiB instead of recursively splitting',async t=>{
 const f=await fixture(t),bytes=2*1024**3+46,header=wav().subarray(0,44);
 header.writeUInt32LE(bytes-8,4);header.writeUInt32LE(32000000,24);header.writeUInt32LE(64000000,28);header.writeUInt32LE(bytes-44,40);
 await writeFile(f.records[0].file,header);await truncate(f.records[0].file,bytes);
 const q=f.make({autoSplit:false,request:async()=>assert.fail('large audio must never create a remote record')});await q.tick();const job=(await q.status()).jobs[0];assert.equal(job.status,'attention');assert.equal(job.needsSplit,true);assert.equal(job.failureCode,'AUDIO_TOO_LARGE');await assert.rejects(q.retry(ids[0]),/2 GiB/);
});

test('a queue with splitting disabled marks legacy limits without changing a ticketed upload',async t=>{
 const f=await fixture(t);await atomicJSON(path.join(f.dir,'uploads.json'),{
  long:{id:'long',status:'retrying',stage:'pending',durationSeconds:21601,attempts:200,nextAttemptAt:f.clock+900000},
  large:{id:'large',status:'retrying',stage:'pending',fileSize:2*1024**3+1,attempts:5},
  remote:{id:'remote',status:'retrying',stage:'upload',durationSeconds:21601,ticket:ticket()}
 });
 const q=f.make({autoSplit:false});await q.status();const raw=await f.raw();assert.equal(raw.long.status,'attention');assert.equal(raw.long.attempts,200);assert.equal(raw.large.status,'attention');assert.equal(raw.remote.status,'retrying');assert.deepEqual(raw.remote.ticket,ticket());
 await assert.rejects(q.retry('long'),/分段/);await assert.rejects(q.retry('large'),/分段/);assert.equal(raw.long.nextAttemptAt,undefined);
});

test('old pending work remains visible beyond thirty uploaded records; suppressed jobs do not block naming',async t=>{
 const f=await fixture(t),jobs={};
 for(let i=0;i<35;i++)jobs['uploaded-'+i]={id:'uploaded-'+i,status:'uploaded',stage:'done',startedAt:epoch+i*60000};
 jobs.old={id:'old',status:'waiting_connection',stage:'pending',startedAt:epoch-86400000,connectionReason:'tab',error:'请保留一个已登录的听悟标签页；连接恢复后自动上传，本机录音已保留'};
 jobs.hidden={id:'hidden',status:'waiting',stage:'pending',startedAt:epoch};jobs.review={id:'review',status:'attention',stage:'creating',startedAt:epoch};
 await atomicJSON(path.join(f.dir,'uploads.json'),jobs);
 const q=f.make({isSuppressed:id=>['hidden','review'].includes(id),isDeleted:id=>id==='hidden',deletionWarning:id=>id==='review'?'删除结果待核对':null});
 const s=await q.status();assert.equal(s.jobs.filter(j=>j.status==='uploaded').length,30);assert.ok(s.jobs.some(j=>j.id==='old'));assert.ok(s.jobs.some(j=>j.id==='review'&&j.deletionWarning));assert.ok(!s.jobs.some(j=>j.id==='hidden'));assert.equal(s.pendingCount,1);assert.equal(s.attentionCount,0);assert.equal(q.pending,true);
 const onlySuppressed=f.make({isSuppressed:()=>true});await onlySuppressed.status();assert.equal(onlySuppressed.pending,false);
});

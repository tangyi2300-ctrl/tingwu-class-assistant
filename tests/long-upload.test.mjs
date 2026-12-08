import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,readdir,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import {createLocalUploads} from '../desktop/local-uploads.mjs';
import {atomicJSON,inspectWav} from '../desktop/local-recorder.mjs';
import {parseTranscript} from '../desktop/recording-detail.mjs';
import {validateRequest} from '../desktop/tingwu-api.mjs';

// Small synthetic PCM fixtures, injected Tingwu/OSS/probe implementations, and
// a synthetic clock only. No browser, microphone, cloud request or export.
const parentId='10000000-0000-4000-8000-000000000001';
const epoch=Date.parse('2030-05-13T09:55:00+08:00');
const defaults={maxDurationSeconds:6,tailSeconds:2,maxBytes:2*1024**3};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function wav(seconds=7){
 const data=Buffer.alloc(44+seconds*32000);
 data.write('RIFF');data.writeUInt32LE(data.length-8,4);data.write('WAVEfmt ',8);
 data.writeUInt32LE(16,16);data.writeUInt16LE(1,20);data.writeUInt16LE(1,22);
 data.writeUInt32LE(16000,24);data.writeUInt32LE(32000,28);
 data.writeUInt16LE(2,32);data.writeUInt16LE(16,34);data.write('data',36);
 data.writeUInt32LE(data.length-44,40);
 // Nonuniform samples make loss, duplication and reordered fragments visible.
 for(let offset=44,index=0;offset<data.length;offset+=2,index++)data.writeInt16LE((index*97)%32767,offset);
 return data;
}

function ticket(id){
 return {transId:'split-cloud-'+id,getLink:'https://unit.oss-cn-hangzhou.aliyuncs.com/'+id+'.wav',
  sts:{endpoint:'oss-cn-hangzhou.aliyuncs.com',bucket:'unit',fileKey:id+'.wav',
   accessKeyId:'unit-upload-key',accessKeySecret:'unit-upload-secret',securityToken:'unit-upload-token',expiration:'2099-01-01T00:00:00Z'}};
}

async function exists(file){
 try{await stat(file);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}
}

async function filesBelow(dir){
 let entries;try{entries=await readdir(dir,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return [];throw error;}
 const result=[];
 for(const entry of entries){
  const file=path.join(dir,entry.name);
  if(entry.isDirectory())result.push(...await filesBelow(file));else result.push(file);
 }
 return result;
}

async function fixture(t,{seconds=7,splitOptions=defaults}={}){
 const noNetwork=()=>{throw Error('Long-upload tests must never contact a real network service');};
 t.mock.method(globalThis,'fetch',noNetwork);
 t.mock.method(http,'request',noNetwork);t.mock.method(https,'request',noNetwork);
 t.mock.method(http,'get',noNetwork);t.mock.method(https,'get',noNetwork);
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-long-upload-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 await mkdir(path.join(dir,'Recordings'));
 const original=wav(seconds),file=path.join(dir,'Recordings',parentId+'.wav');
 const record={id:parentId,file,startedAt:epoch,status:'saved',durationSeconds:seconds};
 await writeFile(file,original);await atomicJSON(file.replace(/\.wav$/,'.json'),record);
 const f={dir,file,original,record,partsDir:path.join(dir,'UploadParts',parentId),clock:epoch+3600000,
  requests:[],uploads:[],cloud:new Map(),probes:[],logs:[],states:[],ready:false,clearOriginalCalls:0,
  alterCloud:value=>value,probeFailure:false};
 f.recorder={records:async()=>[structuredClone(record)],status:async()=>({enabled:true,recording:false,stale:false})};
 f.readyFor=()=>f.ready;
 f.registerCloud=id=>{
  const credentials=ticket(id);
  if(!f.cloud.has(credentials.transId))f.cloud.set(credentials.transId,{id,credentials,synced:false,polls:0});
  return credentials;
 };
 f.request=async body=>{
  validateRequest(body);f.requests.push(structuredClone(body));
  if(body.action==='getTransList')return {data:[]};
  if(body.action==='generatePutLink'){
   const id=body.taskId.slice('local-'.length);
   assert.match(id,uuid,'every upload uses a planned UUID');
   const credentials=f.registerCloud(id);
   f.cloud.get(credentials.transId).title=body.tag.showName;
   return {data:structuredClone(credentials)};
  }
  if(body.action==='getTransTag')return {data:{showName:f.cloud.get(body.transId)?.title}};
  if(body.action==='syncTransTag'){f.cloud.get(body.transId).title=body.tag.showName;return {success:true};}
  if(body.action==='syncPutLink'){
   const remote=f.cloud.get(body.transId);
   assert.ok(remote,'notify must refer to a previously created or persisted task');
   const uploaded=f.uploads.findLast(value=>value.id===remote.id);
   assert.ok(uploaded,'notify follows a successful upload');
   assert.equal(body.fileSize,uploaded.bytes,'notify reports the bytes actually uploaded');
   assert.equal(body.duration,Math.floor(uploaded.durationSeconds));
   Object.assign(remote,{synced:true,fileSize:uploaded.bytes,duration:body.duration});
   return {success:true};
  }
  if(body.action==='getTransResult'){
   const remote=f.cloud.get(body.transId);
   assert.ok(remote,'poll must use the existing transcription task');
   remote.polls++;
   const cloud={transId:body.transId,taskId:'local-'+remote.id,
    status:remote.synced&&f.readyFor(remote.id)?0:1,fileSize:remote.fileSize,duration:remote.duration,
    playback:'https://unit.oss-cn-hangzhou.aliyuncs.com/'+remote.id+'.wav',
    result:{pg:[{pi:0,sc:[{tc:'测试转写原文',bt:0,et:(remote.duration||1)*1000}]}]}};
   return {data:f.alterCloud(cloud,remote)};
  }
  assert.fail('unexpected Tingwu action: '+body.action);
 };
 f.makeClient=()=>({multipartUpload:async(key,uploadFile,options)=>{
  const id=path.basename(key,'.wav'),data=await readFile(uploadFile),info=await inspectWav(uploadFile);
  assert.ok(f.cloud.has(ticket(id).transId),'upload must reuse its generated task');
  f.uploads.push({id,key,file:uploadFile,data,bytes:info.bytes,durationSeconds:info.durationSeconds});
  await options.progress?.(0.5,{uploadId:'unit-multipart-'+id,doneParts:[]});
  await options.progress?.(1,{uploadId:'unit-multipart-'+id,doneParts:[{number:1,etag:'unit-etag'}]});
  return {res:{status:200}};
 }});
 f.probeAudio=async playback=>{
  assert.match(playback,/^https:\/\/unit\.oss-cn-hangzhou\.aliyuncs\.com\/[a-f0-9-]+\.wav$/);
  f.probes.push(playback);
  if(f.probeFailure)throw Error('云端音频暂不可读取，保留分段');
 };
 f.make=overrides=>createLocalUploads({dir,recorder:f.recorder,request:f.request,makeClient:f.makeClient,
  splitOptions,probeAudio:f.probeAudio,now:()=>f.clock,log:async(message,level)=>f.logs.push({message,level}),
  clearAudio:async()=>{f.clearOriginalCalls++;throw Error('本测试不允许清理父录音');},...overrides});
 f.raw=async()=>JSON.parse(await readFile(path.join(dir,'uploads.json'),'utf8'));
 f.parent=queue=>queue.forLocal(parentId);
 f.internalWavs=async()=>(await filesBelow(f.partsDir)).filter(value=>value.endsWith('.wav'));
 f.step=async queue=>{
  f.clock+=3600000;await queue.tick();const job=await f.parent(queue);
  if(job)f.states.push(job.status);return job;
 };
 f.until=async(queue,predicate,{ticks=40,message='long upload did not reach the expected state'}={})=>{
  let job=await f.parent(queue);
  for(let i=0;i<ticks;i++){
   if(await predicate(job))return job;
   job=await f.step(queue);
  }
  assert.fail(message+'; latest public state: '+JSON.stringify(job));
 };
 return f;
}

const generated=f=>f.requests.filter(value=>value.action==='generatePutLink');
const synced=f=>[...f.cloud.values()].filter(value=>value.synced);

test('explicit split retry replaces only the failed part and retains the original plan, successful part and sample data',async t=>{
 const f=await fixture(t);f.ready=true;let q=f.make();await f.step(q);let raw=await f.raw();const plan=raw[parentId].splitPlan,failedId=plan.parts[1].id,successId=plan.parts[0].id;
 f.alterCloud=(cloud,remote)=>remote.id===failedId?{...cloud,status:2}:cloud;
 await f.until(q,job=>job?.status==='attention');assert.equal(generated(f).length,2);assert.equal(f.uploads.length,2);
 raw=await f.raw();const goodProof={verifiedAt:raw[parentId].splitPlan.parts[0].verifiedAt,titleChecked:raw[parentId].splitPlan.parts[0].titleChecked};assert.ok(goodProof.verifiedAt);assert.equal(goodProof.titleChecked,true);
 Object.assign(raw[parentId].splitPlan.parts[1],{verifiedAt:123,verifiedBytes:64044,titleChecked:true,textCharacters:12,lastTextEndSeconds:2});await atomicJSON(path.join(f.dir,'uploads.json'),raw);q=f.make();
 assert.equal((await q.status()).jobs.find(j=>j.id===parentId).canRetry,true);const oldCloud=raw[parentId].splitParts[1].transId;await q.retry(parentId);
 raw=await f.raw();assert.deepEqual(raw[parentId].splitPlan.parts.map(p=>p.id),plan.parts.map(p=>p.id));assert.equal(raw[parentId].splitPlan.parts[0].verifiedAt,goodProof.verifiedAt);assert.equal(raw[parentId].splitPlan.parts[0].titleChecked,goodProof.titleChecked);assert.equal(raw[parentId].splitPlan.parts[1].verifiedAt,undefined);assert.equal(raw[parentId].splitPlan.parts[1].titleChecked,undefined);assert.ok(raw[parentId].previousTransIds.includes(oldCloud));assert.equal(generated(f).length,2,'queueing a retry must not dispatch a cloud create');
 const children=JSON.parse(await readFile(path.join(f.partsDir,'uploads.json'),'utf8'));assert.notEqual(children[failedId].taskId,'local-'+failedId);assert.deepEqual(children[failedId].previousTransIds,[oldCloud]);
 const complete=await f.until(q,job=>job?.status==='completed');assert.equal(generated(f).length,3);assert.equal(f.uploads.length,3);assert.equal(generated(f).filter(b=>b.taskId==='local-'+successId).length,1);assert.equal(complete.splitParts[0].transId,ticket(successId).transId);assert.notEqual(complete.splitParts[1].transId,oldCloud);assert.ok(complete.splitParts[1].previousTransIds.includes(oldCloud));assert.equal((await f.internalWavs()).length,0);await assertParentPreserved(f);
});

test('split retry renews an expired unfinished child without re-uploading successful children',async t=>{
 const f=await fixture(t);f.ready=true;let failedId;const ordinary=f.makeClient;
 const q=f.make({makeClient:()=>({multipartUpload:async(key,file,options)=>{
  if(path.basename(key,'.wav')===failedId)throw Object.assign(Error('synthetic expired write ticket'),{code:'SecurityTokenExpired'});
  return ordinary().multipartUpload(key,file,options);
 }})});
 await f.step(q);const plan=(await f.raw())[parentId].splitPlan;failedId=plan.parts[1].id;
 await f.until(q,job=>job?.status==='attention');assert.equal((await q.status()).jobs.find(j=>j.id===parentId).canRetry,true);const firstCloud=ticket(plan.parts[0].id).transId;
 await q.retry(parentId);const complete=await f.until(q,job=>job?.status==='completed');assert.equal(generated(f).length,3);assert.equal(f.uploads.length,2);assert.equal(complete.splitParts[0].transId,firstCloud);assert.equal(complete.splitParts[1].previousTransIds.length,1);await assertParentPreserved(f);
});

test('an uncertain child create blocks the parent retry instead of scheduling an ineffective replacement',async t=>{
 const f=await fixture(t);f.ready=true;let uncertainId;const q=f.make({request:async body=>{
  if(body.action==='generatePutLink'&&body.taskId==='local-'+uncertainId){f.requests.push(structuredClone(body));throw Error('synthetic lost create response');}
  return f.request(body);
 }});await f.step(q);uncertainId=(await f.raw())[parentId].splitPlan.parts[1].id;
 await f.until(q,job=>job?.status==='attention');const shown=(await q.status()).jobs.find(j=>j.id===parentId);assert.equal(shown.canRetry,false);assert.match(shown.retryBlockedReason,/未确认/);await assert.rejects(q.retry(parentId),/未确认/);assert.equal(generated(f).length,2);await assertParentPreserved(f);
});

test('a successful but unusable cloud transcript offers no retry that would immediately fail again',async t=>{
 const f=await fixture(t);f.ready=true;f.alterCloud=cloud=>({...cloud,result:{pg:[]}});const q=f.make();await f.until(q,job=>job?.status==='attention');
 const shown=(await q.status()).jobs.find(j=>j.id===parentId);assert.equal(shown.failureCode,'SPLIT_TRANSCRIPT_EMPTY');assert.equal(shown.canRetry,false);assert.match(shown.retryBlockedReason,/核对/);const before=generated(f).length;await assert.rejects(q.retry(parentId),/核对/);assert.equal(generated(f).length,before);await assertParentPreserved(f);
});

test('split titles retain the recording date in the app-recognized format rather than the upload date',async t=>{
 const f=await fixture(t);f.ready=true;f.clock+=86400000;
 const queue=f.make();const parent=await f.until(queue,job=>job?.status==='completed');
 for(const part of parent.splitParts){
  const title=f.cloud.get(part.transId).title;
  assert.match(title,/^2030-05-13｜09:55｜录音（[12]\/2）$/);
 }
 await assertParentPreserved(f);
});

test('a completed transcript must have usable timestamps inside its own audio',async t=>{
 for(const kind of ['beyond_audio','missing_end'])await t.test(kind,async t=>{
  const f=await fixture(t);f.ready=true;
  f.alterCloud=cloud=>({...cloud,result:{pg:[{sc:[{tc:'测试文字',bt:0,et:kind==='missing_end'?null:(cloud.duration+3)*1000}]}]}});
  const queue=f.make();
  const parent=await f.until(queue,job=>job?.status==='attention');
  assert.equal(parent.failureCode,'SPLIT_TRANSCRIPT_TIMING');
  assert.equal((await f.internalWavs()).length,2);
  assert.equal(f.clearOriginalCalls,0);
  await assertParentPreserved(f);
 });
});

async function assertParentPreserved(f){
 assert.deepEqual(await readFile(f.file),f.original,'the original recorded samples are always retained');
 assert.equal(JSON.parse(await readFile(f.file.replace(/\.wav$/,'.json'),'utf8')).audioRemovedAt,undefined);
}

async function assertNoExports(f){
 const files=await filesBelow(f.dir);
 assert.ok(!files.some(value=>/\.txt$/i.test(value)),'splitting creates no TXT export');
 assert.ok(!files.some(value=>path.relative(f.dir,value).split(path.sep).includes('Downloads')),'splitting creates no Downloads tree');
}

test('a seven-second recording becomes two internal five/two-second WAVs without losing samples',async t=>{
 const f=await fixture(t),queue=f.make();
 const parent=await f.until(queue,()=>synced(f).length===2);
 assert.ok(['split_uploading','transcribing'].includes(parent.status));
 assert.equal(parent.splitParts.length,2);
 const ordered=[...parent.splitParts].sort((a,b)=>a.index-b.index);
 assert.equal(new Set(ordered.map(value=>value.id)).size,2);
 for(const part of ordered)assert.match(part.id,uuid);
 assert.deepEqual(ordered.map(value=>value.durationSeconds),[5,2]);
 assert.ok(await exists(f.partsDir),'the plan and child queue stay inside the app directory');
 const uploaded=ordered.map(part=>f.uploads.find(value=>value.id===part.id));
 assert.deepEqual(uploaded.map(value=>value.durationSeconds),[5,2]);
 assert.deepEqual(Buffer.concat(uploaded.map(value=>value.data.subarray(44))),f.original.subarray(44),'PCM order and every original sample are preserved');
 for(const upload of uploaded){
  const relative=path.relative(f.partsDir,upload.file);
  assert.ok(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative),'only internal fragments are uploaded');
  assert.notEqual(upload.file,f.file);
 }
 assert.equal(generated(f).length,2);assert.ok(generated(f).every(body=>body.taskId!=='local-'+parentId));
 assert.doesNotMatch(JSON.stringify(await queue.status()),/unit-upload-secret|unit-upload-token|unit-upload-key/);
 await assertParentPreserved(f);await assertNoExports(f);
});

test('fixed part IDs and completed child uploads survive restart without re-creation or retransmission',async t=>{
 const f=await fixture(t);let firstId;
 f.readyFor=id=>f.ready||id===firstId;
 let queue=f.make();
 await f.until(queue,job=>{
  if(job?.splitParts?.length)firstId??=[...job.splitParts].sort((a,b)=>a.index-b.index)[0].id;
  return synced(f).length===2&&f.probes.some(value=>value.endsWith('/'+firstId+'.wav'));
 });
 const before=await f.parent(queue),ids=before.splitParts.map(value=>value.id),uploadsBefore=f.uploads.filter(value=>value.id===firstId).length;
 assert.equal(uploadsBefore,1);assert.notEqual(before.status,'completed');
 queue=f.make();
 for(let i=0;i<3;i++)await f.step(queue);
 assert.deepEqual((await f.parent(queue)).splitParts.map(value=>value.id),ids,'restart reads the durable plan instead of allocating fresh IDs');
 assert.equal(f.uploads.filter(value=>value.id===firstId).length,1,'already uploaded and verified part is not transferred again');
 assert.equal(generated(f).filter(value=>value.taskId==='local-'+firstId).length,1);
 f.ready=true;await f.until(queue,job=>job?.status==='completed');
 assert.equal(f.uploads.filter(value=>value.id===firstId).length,uploadsBefore);
 for(const id of ids)assert.equal(generated(f).filter(value=>value.taskId==='local-'+id).length,1);
 await assertParentPreserved(f);
});

test('status-one transcription retains every temporary WAV and the original recording',async t=>{
 const f=await fixture(t),queue=f.make();
 await f.until(queue,()=>synced(f).length===2&&[...f.cloud.values()].every(value=>value.polls>0));
 for(let i=0;i<3;i++)await f.step(queue);
 const job=await f.parent(queue);
 assert.equal(job.status,'transcribing');assert.equal((await f.internalWavs()).length,2);
 assert.ok(job.splitParts.every(part=>part.transcriptionStatus!=='completed'));
 assert.equal(f.probes.length,0,'processing audio is not accepted as verification');
 assert.equal(f.clearOriginalCalls,0);await assertParentPreserved(f);await assertNoExports(f);
});

test('all finished nonempty transcripts and readable matching cloud audio clear only internal WAVs',async t=>{
 const f=await fixture(t);let queue=f.make();
 await f.until(queue,()=>synced(f).length===2&&[...f.cloud.values()].every(value=>value.polls>0));
 assert.equal((await f.internalWavs()).length,2);
 f.ready=true;
 const completed=await f.until(queue,job=>job?.status==='completed');
 await f.until(queue,async()=>!(await f.internalWavs()).length);
 assert.ok(completed.splitParts.every(part=>part.transcriptionStatus==='completed'));
 assert.ok(completed.splitParts.every(part=>part.progress===1));
 assert.equal(new Set(f.probes).size,2,'each cloud playback passed the injected probe');
 for(const remote of f.cloud.values()){
  const value=await f.request({action:'getTransResult',version:'1.0',transId:remote.credentials.transId});
  assert.equal(value.data.status,0);assert.ok(parseTranscript(value.data).some(paragraph=>paragraph.text));
 }
 assert.equal(f.clearOriginalCalls,0);await assertParentPreserved(f);await assertNoExports(f);
 const uploadCount=f.uploads.length,createCount=generated(f).length;
 queue=f.make();for(let i=0;i<3;i++)await f.step(queue);
 assert.equal((await f.parent(queue)).status,'completed');assert.equal(f.uploads.length,uploadCount);assert.equal(generated(f).length,createCount);
});

test('empty or unreadable transcript bodies cannot complete or remove the internal audio',async t=>{
 for(const [label,result] of [['empty',{pg:[]}],['whitespace',{pg:[{sc:[{tc:'  \n\t ',bt:0,et:1000}]}]}],['malformed',{unexpected:[]}]] ){
  await t.test(label,async sub=>{
   const f=await fixture(sub);f.ready=true;f.alterCloud=cloud=>({...cloud,result});
   const queue=f.make();await f.until(queue,()=>synced(f).length===2&&[...f.cloud.values()].some(value=>value.polls>0));
   for(let i=0;i<6;i++)await f.step(queue);
   assert.notEqual((await f.parent(queue)).status,'completed');assert.equal((await f.internalWavs()).length,2);
   assert.equal(f.probes.length,0,'a nonempty parseTranscript result is required before playback verification');
   await assertParentPreserved(f);
  });
 }
});

test('cloud identity, byte count or duration mismatches keep the fragments and cannot complete the parent',async t=>{
 for(const [label,mutate] of [
  ['transId',cloud=>({...cloud,transId:'unrelated-cloud'})],
  ['taskId',cloud=>({...cloud,taskId:'local-20000000-0000-4000-8000-000000000002'})],
  ['bytes',cloud=>({...cloud,fileSize:cloud.fileSize-2})],
  ['duration',cloud=>({...cloud,duration:cloud.duration+100})]
 ])await t.test(label,async sub=>{
  const f=await fixture(sub);f.ready=true;f.alterCloud=mutate;
  const queue=f.make();await f.until(queue,()=>synced(f).length===2&&[...f.cloud.values()].some(value=>value.polls>0));
  for(let i=0;i<6;i++)await f.step(queue);
  assert.notEqual((await f.parent(queue)).status,'completed');assert.equal((await f.internalWavs()).length,2);
  assert.equal(f.probes.length,0,'invalid identity/metadata is rejected before probing');
  await assertParentPreserved(f);
 });
});

test('a failed playback probe prevents completion and retains all internal WAVs',async t=>{
 const f=await fixture(t);f.ready=true;f.probeFailure=true;
 const queue=f.make();await f.until(queue,()=>synced(f).length===2&&f.probes.length>0);
 for(let i=0;i<5;i++)await f.step(queue);
 assert.notEqual((await f.parent(queue)).status,'completed');assert.equal((await f.internalWavs()).length,2);
 await assertParentPreserved(f);
});

test('a resolved oversized parent is never split or retransmitted after restart',async t=>{
 const f=await fixture(t);
 await atomicJSON(path.join(f.dir,'uploads.json'),{[parentId]:{id:parentId,startedAt:epoch,status:'resolved',stage:'pending',durationSeconds:7,fileSize:f.original.length,resolvedAt:epoch,resolvedTransIds:['manual-part-one','manual-part-two']}});
 for(let restart=0;restart<2;restart++){
  const queue=f.make();for(let i=0;i<3;i++)await f.step(queue);
  assert.equal((await f.parent(queue)).status,'resolved');assert.equal(f.requests.length,0);
  await assert.rejects(queue.retry(parentId),/已处理|重复/);
 }
 assert.equal(await exists(f.partsDir),false);await assertParentPreserved(f);
});

test('a creating parent stays ambiguous and must not acquire a split plan or new cloud tasks',async t=>{
 const f=await fixture(t);
 await atomicJSON(path.join(f.dir,'uploads.json'),{[parentId]:{id:parentId,startedAt:epoch,status:'uploading',stage:'creating',durationSeconds:7,fileSize:f.original.length,attempts:1}});
 const queue=f.make();for(let i=0;i<4;i++)await f.step(queue);
 const job=await f.parent(queue);assert.equal(job.status,'attention');assert.equal(job.failureCode,'UPLOAD_CREATE_UNCONFIRMED');
 assert.equal(f.requests.length,0);assert.equal(await exists(f.partsDir),false);
 await assert.rejects(queue.retry(parentId),/未确认|避免重复/);await assertParentPreserved(f);
});

test('an oversized parent with a persisted remote ticket is never automatically repartitioned',async t=>{
 const f=await fixture(t),credentials=f.registerCloud(parentId);
 await atomicJSON(path.join(f.dir,'uploads.json'),{[parentId]:{id:parentId,startedAt:epoch,status:'retrying',stage:'upload',durationSeconds:7,fileSize:f.original.length,attempts:1,transId:credentials.transId,ticket:credentials}});
 const queue=f.make();for(let i=0;i<4;i++)await f.step(queue);
 assert.equal(await exists(f.partsDir),false);assert.equal(generated(f).length,0);
 assert.ok(f.uploads.every(value=>value.id===parentId),'a ticketed task may only resume its original object');
 await assertParentPreserved(f);
});

test('historical over-limit attention remains untouched until an explicit retry permits splitting',async t=>{
 for(const failureCode of ['AUDIO_TOO_LONG','AUDIO_TOO_LARGE'])await t.test(failureCode,async sub=>{
  const splitOptions=failureCode==='AUDIO_TOO_LARGE'?{...defaults,maxDurationSeconds:60,maxBytes:6*32000+44}:defaults;
  const f=await fixture(sub,{splitOptions});
  await atomicJSON(path.join(f.dir,'uploads.json'),{[parentId]:{id:parentId,startedAt:epoch,status:'attention',stage:'pending',durationSeconds:7,fileSize:f.original.length,attempts:5,needsSplit:true,failureCode,error:'旧任务需要先分段'}});
  let queue=f.make();for(let i=0;i<3;i++)await f.step(queue);
  assert.equal((await f.parent(queue)).status,'attention');assert.equal(f.requests.length,0);assert.equal(await exists(f.partsDir),false);
  queue=f.make();await queue.retry(parentId);await f.until(queue,()=>synced(f).length===2);
  assert.equal((await f.parent(queue)).splitParts.length,2);
  assert.equal(generated(f).length,2);assert.ok(generated(f).every(body=>body.taskId!=='local-'+parentId));
  await assertParentPreserved(f);
 });
});

test('the byte threshold alone triggers safe splitting and the ordinary short-upload path stays unchanged',async t=>{
 await t.test('bytes only',async sub=>{
  const maxBytes=6*32000+44,f=await fixture(sub,{splitOptions:{...defaults,maxDurationSeconds:60,maxBytes}}),queue=f.make();
  await f.until(queue,()=>synced(f).length===2);
  assert.deepEqual(f.uploads.map(value=>value.durationSeconds).sort((a,b)=>b-a),[5,2]);
  assert.ok(f.uploads.every(value=>value.bytes<=maxBytes));
  const parts=[...(await f.parent(queue)).splitParts].sort((a,b)=>a.index-b.index);
  assert.deepEqual(Buffer.concat(parts.map(part=>f.uploads.find(value=>value.id===part.id).data.subarray(44))),f.original.subarray(44));
  await assertParentPreserved(f);
 });
 await t.test('ordinary upload',async sub=>{
  const f=await fixture(sub,{seconds:2}),queue=f.make();await queue.tick();
  assert.equal((await f.parent(queue)).status,'uploaded');assert.equal(await exists(f.partsDir),false);
  assert.equal(generated(f).length,1);assert.equal(generated(f)[0].taskId,'local-'+parentId);
  assert.equal(f.uploads.length,1);assert.equal(f.uploads[0].file,f.file);
  await assertParentPreserved(f);
 });
});

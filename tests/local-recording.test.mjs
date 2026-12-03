import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createLocalRecorder,inspectWav,atomicJSON} from '../desktop/local-recorder.mjs';
import {createLocalUploads,uploadBody,clientOptions,safeUploadDiagnostic} from '../desktop/local-uploads.mjs';
import {validateRequest} from '../desktop/tingwu-api.mjs';
const id='c76783e3-a39d-4abb-9ec6-a786fc719c52';
function wav(seconds=2,{broken=false}={}){const b=Buffer.alloc(44+seconds*32000);b.write('RIFF');b.writeUInt32LE(broken?36:b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(broken?0:b.length-44,40);b.fill(14,44);return b;}
async function fixture(t){const dir=await mkdtemp(path.join(tmpdir(),'tingwu-local-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));await mkdir(path.join(dir,'Recordings'));const file=path.join(dir,'Recordings',id+'.wav');await writeFile(file,wav());const record={id,startedAt:Date.parse('2026-11-23T13:50:00+08:00'),status:'saved',file};return {dir,file,record,recorder:{records:async()=>[record]}};}
const ticket={transId:'test-upload',getLink:'https://test.oss-cn-hangzhou.aliyuncs.com/local.wav',sts:{endpoint:'oss-cn-hangzhou.aliyuncs.com',bucket:'test',fileKey:'local.wav',accessKeyId:'test-key',accessKeySecret:'test-secret',securityToken:'test-token',expiration:'2099-01-01T00:00:00Z'}};
test('SDK diagnostics preserve the error cause without signed URLs or credentials',()=>{const message=safeUploadDiagnostic(Error('Timeout test-secret test-token https://upload.example/path?signature=abc'),ticket);assert.match(message,/Timeout/);assert.ok(!/test-secret|test-token|signature=/.test(message));});
test('interrupted PCM WAV recovers lengths without modifying recorded samples',async t=>{const f=await fixture(t),data=wav(5,{broken:true});await writeFile(f.file,data);await assert.rejects(inspectWav(f.file));assert.equal((await inspectWav(f.file,{repair:true})).durationSeconds,5);const repaired=await readFile(f.file);assert.deepEqual(repaired.subarray(44),data.subarray(44));assert.equal(repaired.readUInt32LE(4),repaired.length-8);});
test('invalid file is not rewritten',async t=>{const f=await fixture(t);await writeFile(f.file,'not audio');await assert.rejects(inspectWav(f.file,{repair:true}));assert.equal(await readFile(f.file,'utf8'),'not audio');});
test('upload keeps original date and only accepts local WAV actions and trusted OSS host',()=>{const body=uploadBody({id,startedAt:Date.parse('2026-11-23T13:50:00+08:00')},64044);assert.equal(body.tag.showName,'2026-11-23 13:50 记录');assert.equal(validateRequest(body),'/api/trans/request?generatePutLink');assert.throws(()=>validateRequest({...body,taskId:'../escape'}));assert.throws(()=>clientOptions({...ticket,sts:{...ticket.sts,endpoint:'https://evil.example'}}));});
test('upload sync failure resumes the same remote record after service restart and keeps local bytes',async t=>{
 const f=await fixture(t),calls=[];let exists=false,failSync=true,uploads=0;
 const request=async b=>{calls.push(b.action);if(b.action==='getTransList')return {data:[]};if(b.action==='generatePutLink')return {data:structuredClone(ticket)};if(failSync)throw Error('听悟：暂时无法确认');return {success:true};};
 const makeClient=()=>({head:async()=>{if(!exists)throw Object.assign(Error(),{status:404});return {res:{headers:{'content-length':'64044'}}};},multipartUpload:async(_key,_file,o)=>{assert.equal(o.parallel,4);assert.equal(o.partSize,5*1024*1024);uploads++;await o.progress(.5,{uploadId:'same-upload',doneParts:[{number:1,etag:'one'}],file:f.file});exists=true;return {res:{status:200}};}});
 let queue=createLocalUploads({...f,request,makeClient});await queue.tick();assert.equal((await queue.status()).jobs[0].status,'retrying');
 const raw=JSON.parse(await readFile(path.join(f.dir,'uploads.json'),'utf8'));assert.equal(raw[id].stage,'notify');raw[id].nextAttemptAt=0;await atomicJSON(path.join(f.dir,'uploads.json'),raw);
 failSync=false;queue=createLocalUploads({...f,request,makeClient});await queue.tick();assert.equal((await queue.status()).jobs[0].status,'uploaded');assert.equal(calls.filter(x=>x==='generatePutLink').length,1);assert.equal(uploads,1);assert.deepEqual(await readFile(f.file),wav());assert.equal(JSON.stringify(await queue.status()).includes('test-secret'),false);assert.equal((await readFile(path.join(f.dir,'uploads.json'),'utf8')).includes('test-secret'),false);
});
test('ambiguous create timeout pauses instead of creating duplicate recordings automatically',async t=>{const f=await fixture(t);let creates=0;const q=createLocalUploads({...f,request:async b=>{if(b.action==='getTransList')return {};creates++;throw Error('听悟请求超时');}});await q.tick();await q.tick();assert.equal(creates,1);assert.equal((await q.status()).jobs[0].status,'attention');assert.deepEqual(await readFile(f.file),wav());});
test('missing login retries without entering ambiguous creation state',async t=>{const f=await fixture(t);const q=createLocalUploads({...f,request:async()=>{throw Error('请先登录听悟');}});await q.tick();assert.equal((await q.status()).jobs[0].status,'waiting_connection');assert.equal((await q.status()).jobs[0].connectionReason,'login');assert.equal(JSON.parse(await readFile(path.join(f.dir,'uploads.json'),'utf8'))[id].stage,'pending');});
test('missing Tingwu tab retries promptly without creating a duplicate cloud task',async t=>{
 const f=await fixture(t);let creates=0;
 for(let i=0;i<4;i++){
  const q=createLocalUploads({...f,request:async body=>{if(body.action==='getTransList')throw Error('请保留一个已登录的听悟标签页，后台命名会自动恢复');creates++;}});
  const before=Date.now();await q.tick();const job=JSON.parse(await readFile(path.join(f.dir,'uploads.json'),'utf8'))[id];
  assert.equal(job.stage,'pending');assert.equal(job.status,'waiting_connection');assert.equal(job.connectionReason,'tab');assert.equal(creates,0);assert.ok(job.nextAttemptAt-before<=31000);job.nextAttemptAt=0;await atomicJSON(path.join(f.dir,'uploads.json'),{[id]:job});
 }
});
test('stale helper cannot report a recording as live and disabled preview never launches native helper',async t=>{const f=await fixture(t);let launches=0;const q=createLocalRecorder({dir:f.dir,enabled:false,launch:async()=>launches++});await assert.rejects(q.start());assert.equal(launches,0);await atomicJSON(path.join(f.dir,'status.json'),{recording:true,updatedAt:Date.now()-20000});const live=createLocalRecorder({dir:f.dir,enabled:true});assert.equal((await live.status()).recording,false);assert.equal((await live.status()).stale,true);});

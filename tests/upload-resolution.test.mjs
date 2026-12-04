import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createLocalUploads} from '../desktop/local-uploads.mjs';
import {atomicJSON} from '../desktop/local-recorder.mjs';

// Isolated queue metadata and placeholder audio only. Acknowledging an already
// handled recording must never dispatch cloud work or remove its local audio.
const id='00000000-0000-4000-8000-000000000001';
const epoch=Date.parse('2030-05-13T09:55:00+08:00');
const splitIds=['unit-split-one','unit-split-two'];
async function fixture(t,jobs={}){
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-upload-resolution-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 await mkdir(path.join(dir,'Recordings'));
 const file=path.join(dir,'Recordings',id+'.wav'),audio=Buffer.from('synthetic retained original');
 await writeFile(file,audio);
 await atomicJSON(path.join(dir,'uploads.json'),jobs);
 const f={dir,file,audio,clock:epoch+3600000,cloudCalls:0,cleanupCalls:0};
 f.make=()=>createLocalUploads({
  dir,recorder:{records:async()=>[{id,file,startedAt:epoch,status:'saved'}]},now:()=>f.clock,
  request:async()=>{f.cloudCalls++;assert.fail('resolved recordings must not call Tingwu');},
  makeClient:()=>assert.fail('resolved recordings must not upload their audio'),
  clearAudio:async()=>{f.cleanupCalls++;assert.fail('acknowledgment must not remove local audio');}
 });
 f.raw=async()=>JSON.parse(await readFile(path.join(dir,'uploads.json'),'utf8'));
 return f;
}
function attention(overrides={}){
 return {id,startedAt:epoch,status:'attention',stage:'pending',durationSeconds:25694.4,
  needsSplit:true,failureCode:'AUDIO_TOO_LONG',error:'本地音频超过 6 小时，请先分段上传',
  nextAttemptAt:epoch+86400000,connectionReason:'tab',...overrides};
}

test('acknowledging completed split uploads removes the reminder without uploading or deleting audio',async t=>{
 const f=await fixture(t,{[id]:attention()}),q=f.make();
 assert.equal((await q.status()).attentionCount,1);
 await q.resolve(id,{transIds:splitIds});
 const s=await q.status(),raw=(await f.raw())[id];
 assert.equal(s.attentionCount,0);assert.equal(s.pendingCount,0);assert.equal(q.pending,false);
 assert.equal((await q.forLocal(id)).status,'resolved');
 assert.equal(raw.resolvedAt,f.clock);assert.deepEqual(raw.resolvedTransIds,splitIds);
 for(const key of ['needsSplit','failureCode','error','nextAttemptAt','connectionReason'])assert.equal(raw[key],undefined);
 await q.tick();
 assert.equal(f.cloudCalls,0);assert.equal(f.cleanupCalls,0);
 assert.deepEqual(await readFile(f.file),f.audio);
});

test('resolved overlong and uncertain-create jobs stay resolved across restart and reject retry',async t=>{
 for(const stage of ['pending','creating']){
  const f=await fixture(t,{[id]:attention({stage})});let q=f.make();
  await q.resolve(id,{transIds:splitIds});
  f.clock+=86400000;q=f.make();
  await q.tick();
  const s=await q.status();
  assert.equal((await q.forLocal(id)).status,'resolved');
  assert.equal(s.attentionCount,0);assert.equal(s.pendingCount,0);assert.equal(q.pending,false);
  await assert.rejects(q.retry(id));
  assert.equal(f.cloudCalls,0);assert.equal(f.cleanupCalls,0);
  assert.deepEqual(await readFile(f.file),f.audio);
 }
});

test('a repeated acknowledgment preserves the original resolution and leaves other warnings visible',async t=>{
 const other='00000000-0000-4000-8000-000000000002';
 const f=await fixture(t,{[id]:attention(),[other]:attention({id:other})}),q=f.make();
 await q.resolve(id,{transIds:splitIds});const first=(await f.raw())[id];
 f.clock+=60000;await q.resolve(id);
 const s=await q.status(),raw=await f.raw();
 assert.equal(raw[id].resolvedAt,first.resolvedAt);assert.deepEqual(raw[id].resolvedTransIds,splitIds);
 assert.equal(raw[other].status,'attention');assert.equal(s.attentionCount,1);
 assert.equal(s.pendingCount,0);assert.equal(f.cloudCalls,0);assert.equal(f.cleanupCalls,0);
});

test('only an existing attention job can be acknowledged, and a manual acknowledgment needs no cloud ID',async t=>{
 const other='00000000-0000-4000-8000-000000000002';
 const waiting={id:other,status:'waiting',stage:'pending',startedAt:epoch};
 const f=await fixture(t,{[id]:attention(),[other]:waiting}),q=f.make();
 await assert.rejects(q.resolve('missing'));
 await assert.rejects(q.resolve(other));
 assert.deepEqual((await f.raw())[other],waiting);
 await q.resolve(id);
 const raw=(await f.raw())[id];assert.equal(raw.status,'resolved');assert.deepEqual(raw.resolvedTransIds,[]);
 assert.equal(f.cloudCalls,0);assert.equal(f.cleanupCalls,0);assert.deepEqual(await readFile(f.file),f.audio);
});

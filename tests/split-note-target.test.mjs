import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createNoteSync} from '../desktop/note-sync.mjs';
import {prepareNoteUpdate,openNoteDocument} from '../desktop/note-document.mjs';

async function fixture(t,status='completed'){
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-split-notes-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const f={local:{recordId:'parent',revision:1,text:'整课原始笔记\n第二行',updatedAt:1},upload:status==='resolved'?{status,resolvedTransIds:['first','second']}:{status,splitParts:[{transId:'first'},{transId:'second'}]},content:'',writes:0,cloudStatus:0,clock:10000};
 f.sync=createNoteSync({dir,classroom:{notes:async()=>structuredClone(f.local),noteIds:async()=>['parent']},uploads:{forLocal:async()=>structuredClone(f.upload)},now:()=>f.clock,request:async body=>{
  if(body.action==='getTransResult')return {data:{transId:body.transId,status:f.cloudStatus}};
  if(body.action==='getTransDocEdit')return {data:{content:f.content}};
  assert.equal(body.action,'saveTransDocEdit');f.writes++;f.content=body.content;return {success:true};
 }});return f;
}
test('explicit whole-lesson binding supports verified completed and resolved splits without changing local text',async t=>{
 for(const status of ['completed','resolved']){
  const f=await fixture(t,status),original=structuredClone(f.local);
  await f.sync.tick();assert.equal((await f.sync.status('parent')).status,'waiting');assert.equal(f.writes,0);
  await f.sync.bindSplitTarget('parent','second');await f.sync.tick();
  assert.equal((await f.sync.status('parent')).status,'synced');assert.equal((await f.sync.status('parent')).scope,'whole-lesson');
  assert.equal(await f.sync.localIdFor('second'),'parent');assert.equal(await f.sync.localIdFor('first'),null);
  assert.equal(openNoteDocument(f.content).text,f.local.text);assert.deepEqual(f.local,original);
  f.local={...f.local,text:f.local.text+'\n后续补充',revision:2};await f.sync.queue('parent');f.clock+=2000;await f.sync.tick();
  assert.equal(openNoteDocument(f.content).text,f.local.text);assert.equal((await f.sync.status('parent')).syncedRevision,2);
 }
});
test('already-synced cloud content is adopted without adding a second copy and keeps outside headings',async t=>{
 const f=await fixture(t);const outside='<!doctype lake><p>整课笔记（涵盖全部分段）</p>';
 f.content=prepareNoteUpdate(outside,f.local.text).content;
 await f.sync.bindSplitTarget('parent','first');await f.sync.tick();assert.equal(f.writes,0);assert.ok(f.content.startsWith(outside));assert.equal((await f.sync.status('parent')).status,'synced');
});
test('unrelated targets and unready cloud documents cannot acquire the local notes',async t=>{
 const f=await fixture(t);await assert.rejects(f.sync.bindSplitTarget('parent','stranger'),/该录音/);assert.equal(f.writes,0);
 f.cloudStatus=2;await assert.rejects(f.sync.bindSplitTarget('parent','first'),/尚未处理完成/);assert.equal(await f.sync.localIdFor('first'),null);assert.equal(f.writes,0);
});
test('existing cloud edits and later split mapping changes halt the write and retain both ends',async t=>{
 const f=await fixture(t);f.content=prepareNoteUpdate('','网页单独写过的内容').content;
 await assert.rejects(f.sync.bindSplitTarget('parent','first'),e=>e.conflict);assert.equal(f.writes,0);assert.equal(openNoteDocument(f.content).text,'网页单独写过的内容');
 f.content='';await f.sync.bindSplitTarget('parent','first');await f.sync.tick();
 f.upload.splitParts=[{transId:'replacement'}];f.local.revision++;f.local.text+='\n新内容';await f.sync.tick();
 assert.equal((await f.sync.status('parent')).status,'conflict');assert.equal(f.writes,1);assert.equal(openNoteDocument(f.content).text,'整课原始笔记\n第二行');
});

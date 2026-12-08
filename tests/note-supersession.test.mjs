import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createNoteSync} from '../desktop/note-sync.mjs';
async function fixture(t){
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-note-supersession-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const f={notes:{old:{recordId:'old',text:'原始笔记',revision:1},recovery:{recordId:'recovery',text:'原始笔记',revision:1}},requests:[],recoveredBy:'recovery',suppressed:new Set(),replacementUpload:{status:'uploaded',cloudState:'ready',transId:'verified-recovery'}};
 await writeFile(path.join(dir,'note-sync.json'),JSON.stringify({old:{id:'old',status:'waiting',transId:'old-failed',syncedText:'原始笔记',syncedRevision:1,desiredRevision:1,pausedForUpload:true},recovery:{id:'recovery',status:'synced',transId:'verified-recovery',syncedText:'原始笔记',syncedRevision:1,desiredRevision:1}}));
 f.sync=createNoteSync({dir,classroom:{notes:async id=>structuredClone(f.notes[id]),noteIds:async()=>['old','recovery']},uploads:{forLocal:async id=>id==='old'?{status:'resolved',cloudState:'failed',transId:'old-failed',resolvedTransIds:['verified-recovery'],recoveredBy:f.recoveredBy}:f.replacementUpload},isSuppressed:id=>f.suppressed.has(id),request:async body=>{f.requests.push(body);throw Error('unexpected cloud write/read');}});
 f.raw=async()=>JSON.parse(await readFile(path.join(dir,'note-sync.json'),'utf8'));return f;
}
test('explicit recovered records close obsolete note waiting without claiming the failed document is synced',async t=>{
 const f=await fixture(t);await f.sync.tick();const old=await f.sync.status('old'),raw=(await f.raw()).old;
 assert.equal(old.status,'superseded');assert.equal(old.replacementLocalId,'recovery');assert.equal(old.url,'https://tingwu.aliyun.com/doc/transcripts/verified-recovery');assert.equal(raw.transId,'old-failed');assert.equal(raw.supersededTransId,'verified-recovery');
 await f.sync.retry('old');await f.sync.tick();assert.equal((await f.sync.status('old')).status,'superseded');assert.equal(f.requests.length,0);assert.equal(f.notes.old.text,'原始笔记');
});
test('closing old notes requires explicit recoveredFrom evidence and matching successfully synced text',async t=>{
 const f=await fixture(t);f.recoveredBy=null;await f.sync.queue('old');assert.equal((await f.sync.status('old')).status,'waiting');
 f.recoveredBy='recovery';f.notes.recovery.text='不同的新笔记';await f.sync.queue('old');assert.equal((await f.sync.status('old')).status,'waiting');assert.equal(f.requests.length,0);
});
test('new edits to an obsolete local note remain intact and request merge instead of writing to either cloud document',async t=>{
 const f=await fixture(t);await f.sync.tick();f.notes.old={...f.notes.old,text:'旧记录里新补充的笔记',revision:2};await f.sync.queue('old');
 assert.equal((await f.sync.status('old')).status,'conflict');assert.match((await f.sync.status('old')).error,/合并/);assert.equal(f.notes.old.text,'旧记录里新补充的笔记');assert.equal(f.notes.recovery.text,'原始笔记');assert.equal(f.requests.length,0);
});
test('deleted or deletion-pending recovery notes cannot supersede the retained old notes',async t=>{
 const f=await fixture(t);f.suppressed.add('recovery');await f.sync.queue('old');
 assert.equal((await f.sync.status('old')).status,'waiting');assert.equal((await f.raw()).old.supersededBy,undefined);assert.equal(f.requests.length,0);
});
test('recovery requires a currently ready upload whose cloud ID matches the synced note binding',async t=>{
 for(const replacementUpload of [
  {status:'attention',cloudState:'ready',transId:'verified-recovery'},
  {status:'uploaded',cloudState:'failed',transId:'verified-recovery'},
  {status:'uploaded',cloudState:'unconfirmed',transId:'verified-recovery'},
  {status:'uploaded',cloudState:'ready',transId:'different-current-attempt'}
 ]){
  const f=await fixture(t);f.replacementUpload=replacementUpload;await f.sync.queue('old');
  assert.equal((await f.sync.status('old')).status,'waiting');assert.equal((await f.raw()).old.supersededBy,undefined);assert.equal(f.requests.length,0);
 }
});

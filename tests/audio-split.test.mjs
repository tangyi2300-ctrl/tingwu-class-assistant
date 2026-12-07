import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,stat,rm,symlink,link,utimes,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {planPCMParts,ensurePCMPart} from '../desktop/audio-split.mjs';

function chunk(name,bytes){
 const header=Buffer.alloc(8);header.write(name);header.writeUInt32LE(bytes.length,4);
 return Buffer.concat([header,bytes,...(bytes.length%2?[Buffer.alloc(1)]:[])]);
}
function wav({frames=137,sampleRate=10,channels=1,bitsPerSample=16,junk=false,dataFirst=false,fmtExtra=0}={}){
 const blockAlign=channels*bitsPerSample/8,pcm=Buffer.alloc(frames*blockAlign);
 for(let i=0;i<pcm.length;i++)pcm[i]=(i*31+(i>>8))%251;
 const fmt=Buffer.alloc(16+fmtExtra);
 fmt.writeUInt16LE(1,0);fmt.writeUInt16LE(channels,2);fmt.writeUInt32LE(sampleRate,4);
 fmt.writeUInt32LE(sampleRate*blockAlign,8);fmt.writeUInt16LE(blockAlign,12);fmt.writeUInt16LE(bitsPerSample,14);
 const format=chunk('fmt ',fmt),data=chunk('data',pcm),prefix=junk?chunk('JUNK',Buffer.from('odd')):Buffer.alloc(0);
 const content=Buffer.concat([Buffer.from('WAVE'),prefix,...(dataFirst?[data,format]:[format,data]),...(junk?[chunk('LIST',Buffer.from('metadata'))]:[])]);
 const header=Buffer.alloc(8);header.write('RIFF');header.writeUInt32LE(content.length,4);
 return {bytes:Buffer.concat([header,content]),pcm,blockAlign,dataOffset:12+prefix.length+(dataFirst?0:format.length)+8};
}
async function fixture(t,options){
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-split-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=path.join(dir,'source.wav'),audio=wav(options);await writeFile(file,audio.bytes);
 return {dir,file,...audio};
}
function sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
function pcmFromPart(bytes){assert.equal(bytes.toString('ascii',36,40),'data');return bytes.subarray(44,44+bytes.readUInt32LE(40));}
function assertCoverage(plan,{maxDurationSeconds=21600,maxBytes=2*1024**3}={}){
 let cursor=0;
 for(const part of plan.parts){
  assert.equal(part.startFrame,cursor);assert.ok(part.frameCount>0);
  assert.equal(part.durationSeconds,part.frameCount/plan.source.sampleRate);
  assert.ok(part.durationSeconds<=maxDurationSeconds);assert.ok(part.fileSize<=maxBytes);
  cursor+=part.frameCount;
 }
 assert.equal(cursor,plan.source.frameCount);
}

test('default six-hour cap uses the fewest parts and retains a two-hour tail when it fits',async t=>{
 for(const [frames,expected] of [
  [21600,[21600]],[21601,[14401,7200]],[22572,[15372,7200]],[28800,[21600,7200]],
  [28801,[14401,14400]],[36000,[18000,18000]],[43200,[21600,21600]],
  [43201,[18001,18000,7200]],[79201,[19801,19800,19800,19800]]
 ]){
  const f=await fixture(t,{frames,sampleRate:1,bitsPerSample:8});
  const before=await stat(f.file),plan=await planPCMParts(f.file);
  assert.deepEqual(plan.parts.map(p=>p.frameCount),expected);assertCoverage(plan);
  assert.equal(plan.parts.length,Math.ceil(frames/21600));
  const after=await stat(f.file);assert.equal(after.mtimeMs,before.mtimeMs);assert.deepEqual(await readFile(f.file),f.bytes);
 }
});

test('JUNK padding, data before fmt, metadata and PCM fmt extensions do not assume a 44-byte source header',async t=>{
 for(const dataFirst of [false,true]){
  const f=await fixture(t,{junk:true,dataFirst,fmtExtra:2});
  const plan=await planPCMParts(f.file,{maxDurationSeconds:6,tailSeconds:2});
  assert.equal(plan.source.dataOffset,f.dataOffset);assert.notEqual(plan.source.dataOffset,44);
  assert.equal(plan.source.dataBytes,f.pcm.length);assert.deepEqual(plan.parts.map(p=>p.frameCount),[59,58,20]);
  assertCoverage(plan,{maxDurationSeconds:6});
 }
});

test('duration and byte ceilings both apply, including a high-rate tail that must itself split',async t=>{
 const f=await fixture(t,{frames:95});
 const plan=await planPCMParts(f.file,{maxDurationSeconds:6,tailSeconds:2,maxBytes:64});
 assert.deepEqual(plan.parts.map(p=>p.frameCount),[10,10,10,9,9,9,9,9,10,10]);
 assertCoverage(plan,{maxDurationSeconds:6,maxBytes:64});
 const fractional=await fixture(t,{frames:60,sampleRate:4});
 const pieces=await planPCMParts(fractional.file,{maxDurationSeconds:4.25,tailSeconds:1.25});
 assert.deepEqual(pieces.parts.map(p=>p.frameCount),[15,15,15,15]);assertCoverage(pieces,{maxDurationSeconds:4.25});
 const noTail=await planPCMParts(f.file,{maxDurationSeconds:6,tailSeconds:0});
 assert.deepEqual(noTail.parts.map(p=>p.frameCount),[48,47]);
});

test('a stricter byte cap still uses two parts when possible and more only when necessary',async t=>{
 const f=await fixture(t,{frames:95,sampleRate:10});
 // Each frame is two bytes: 144-byte WAVs permit at most 50 frames, even
 // though the six-second duration cap would permit 60 frames.
 const two=await planPCMParts(f.file,{maxDurationSeconds:6,tailSeconds:2,maxBytes:144});
 assert.deepEqual(two.parts.map(p=>p.frameCount),[48,47]);
 assert.equal(two.parts.length,2);assertCoverage(two,{maxDurationSeconds:6,maxBytes:144});
 const four=await planPCMParts(f.file,{maxDurationSeconds:6,tailSeconds:2,maxBytes:104});
 assert.equal(four.parts.length,4);assertCoverage(four,{maxDurationSeconds:6,maxBytes:104});
 assert.deepEqual(await readFile(f.file),f.bytes);
});

test('odd 8-bit PCM parts include RIFF padding in fileSize and byte ceilings, but not in their PCM digest',async t=>{
 const f=await fixture(t,{frames:11,sampleRate:1,bitsPerSample:8});
 const plan=await planPCMParts(f.file,{maxDurationSeconds:100,tailSeconds:3,maxBytes:49});
 assert.deepEqual(plan.parts.map(p=>p.frameCount),[4,4,3]);assertCoverage(plan,{maxDurationSeconds:100,maxBytes:49});
 const part=plan.parts[2],target=path.join(f.dir,'parts','odd.wav');
 const result=await ensurePCMPart({file:f.file,source:plan.source,part,target}),bytes=await readFile(target);
 assert.equal(bytes.length,48);assert.equal(bytes.readUInt32LE(4),40);assert.equal(bytes.readUInt32LE(40),3);assert.equal(bytes.at(-1),0);
 assert.equal(result.bytes,48);assert.equal(result.pcmSha256,sha(f.pcm.subarray(8)));
});

test('all standard output parts concatenate to the unchanged original PCM, including multichannel 24-bit samples',async t=>{
 const f=await fixture(t,{frames:137,sampleRate:10,channels:2,bitsPerSample:24,junk:true});
 const before=await stat(f.file),plan=await planPCMParts(f.file,{maxDurationSeconds:6,tailSeconds:2});
 const joined=[];
 for(const [index,part] of plan.parts.entries()){
  const target=path.join(f.dir,'UploadParts','parent','child-'+index+'.wav');
  const result=await ensurePCMPart({file:f.file,source:plan.source,part,target}),bytes=await readFile(target);
  assert.equal(result.file,target);assert.equal(result.durationSeconds,part.durationSeconds);assert.equal(bytes.length,part.fileSize);
  assert.equal(bytes.toString('ascii',0,4),'RIFF');assert.equal(bytes.readUInt32LE(4),bytes.length-8);
  assert.equal(bytes.readUInt16LE(20),1);assert.equal(bytes.readUInt16LE(22),2);assert.equal(bytes.readUInt32LE(24),10);
  assert.equal(bytes.readUInt32LE(28),60);assert.equal(bytes.readUInt16LE(32),6);assert.equal(bytes.readUInt16LE(34),24);
  const pcm=pcmFromPart(bytes),expected=f.pcm.subarray(part.startFrame*6,(part.startFrame+part.frameCount)*6);
  assert.deepEqual(pcm,expected);assert.equal(result.pcmSha256,sha(expected));joined.push(pcm);
 }
 assert.deepEqual(Buffer.concat(joined),f.pcm);assert.deepEqual(await readFile(f.file),f.bytes);
 const after=await stat(f.file);for(const key of ['dev','ino','size','mtimeMs'])assert.equal(after[key],before[key]);
});

test('restart verifies and reuses a matching complete target without rewriting it',async t=>{
 const f=await fixture(t),plan=JSON.parse(JSON.stringify(await planPCMParts(f.file,{maxDurationSeconds:6,tailSeconds:2})));
 const part=plan.parts[0],target=path.join(f.dir,'child.wav'),args={file:f.file,source:plan.source,part,target};
 const first=await ensurePCMPart(args),before=await stat(target),second=await ensurePCMPart(args),after=await stat(target);
 assert.deepEqual(first,second);assert.equal(after.ino,before.ino);assert.equal(after.mtimeMs,before.mtimeMs);
 assert.deepEqual(await readdir(f.dir),['child.wav','source.wav']);
});

test('same-size corrupt or wrong-range targets are retained and rejected by PCM SHA rather than size',async t=>{
 const f=await fixture(t),plan=await planPCMParts(f.file,{maxDurationSeconds:6,tailSeconds:2}),part=plan.parts[0];
 const target=path.join(f.dir,'child.wav'),args={file:f.file,source:plan.source,part,target};
 await ensurePCMPart(args);const damaged=await readFile(target);damaged[45]^=0xff;await writeFile(target,damaged);
 await assert.rejects(ensurePCMPart(args),/PCM.*校验/);assert.deepEqual(await readFile(target),damaged);assert.deepEqual(await readFile(f.file),f.bytes);
 const other=path.join(f.dir,'wrong-range.wav'),sourcePCM=f.pcm.subarray(2,2+part.frameCount*f.blockAlign),wrong=Buffer.from(damaged);
 sourcePCM.copy(wrong,44);await writeFile(other,wrong);
 await assert.rejects(ensurePCMPart({...args,target:other}),/PCM.*校验/);assert.deepEqual(await readFile(other),wrong);
});

test('concurrent workers atomically converge on one complete target and clean only their own temporary files',async t=>{
 const f=await fixture(t,{frames:1200000,sampleRate:16000}),plan=await planPCMParts(f.file),target=path.join(f.dir,'parts','same.wav');
 const args={file:f.file,source:plan.source,part:plan.parts[0],target};
 const result=await Promise.all([ensurePCMPart(args),ensurePCMPart(args)]);
 assert.deepEqual(result[0],result[1]);assert.deepEqual(pcmFromPart(await readFile(target)),f.pcm);
 assert.deepEqual(await readdir(path.dirname(target)),['same.wav']);assert.deepEqual(await readFile(f.file),f.bytes);
});

test('source growth, same-size modifications and tampered fingerprints invalidate a persisted plan',async t=>{
 for(const mode of ['grow','modify','fingerprint']){
  const f=await fixture(t),plan=await planPCMParts(f.file),target=path.join(f.dir,'never.wav');
  if(mode==='grow')await writeFile(f.file,Buffer.concat([f.bytes,Buffer.from([0])]));
  if(mode==='modify'){const changed=Buffer.from(f.bytes);changed[f.dataOffset]^=0xff;await writeFile(f.file,changed);await utimes(f.file,new Date(),new Date(Date.now()+3000));}
  if(mode==='fingerprint')plan.source.ino+=1;
  const current=await readFile(f.file);
  await assert.rejects(ensurePCMPart({file:f.file,source:plan.source,part:plan.parts[0],target}));
  assert.deepEqual(await readFile(f.file),current);await assert.rejects(stat(target),{code:'ENOENT'});
 }
});

test('symlinks, a source hardlink, direct source overwrite and non-file targets are rejected without deleting them',async t=>{
 const f=await fixture(t),plan=await planPCMParts(f.file),part=plan.parts[0],args={file:f.file,source:plan.source,part};
 const sourceLink=path.join(f.dir,'source-link.wav');await symlink(f.file,sourceLink);await assert.rejects(planPCMParts(sourceLink),/符号链接/);
 await assert.rejects(ensurePCMPart({...args,target:f.file}),/覆盖/);
 const hardlink=path.join(f.dir,'hardlink.wav');await link(f.file,hardlink);await assert.rejects(ensurePCMPart({...args,target:hardlink}),/同一文件/);
 const outside=path.join(f.dir,'keep.wav');await writeFile(outside,Buffer.from('do not replace'));
 const targetLink=path.join(f.dir,'target-link.wav');await symlink(outside,targetLink);await assert.rejects(ensurePCMPart({...args,target:targetLink}),/符号链接/);assert.equal(await readFile(outside,'utf8'),'do not replace');
 const realDir=path.join(f.dir,'real'),dirLink=path.join(f.dir,'linked');await mkdir(realDir);await symlink(realDir,dirLink);
 await assert.rejects(ensurePCMPart({...args,target:path.join(dirLink,'new.wav')}),/目录/);
 await ensurePCMPart({...args,target:path.join(realDir,'existing.wav')});
 await assert.rejects(ensurePCMPart({...args,target:path.join(dirLink,'existing.wav')}),/目录/);
 const directoryTarget=path.join(f.dir,'directory.wav');await mkdir(directoryTarget);await assert.rejects(ensurePCMPart({...args,target:directoryTarget}),/普通文件/);
 assert.deepEqual(await readFile(f.file),f.bytes);assert.deepEqual(await readFile(hardlink),f.bytes);
});

test('invalid parameters or forged part ranges cannot create output or mutate the source',async t=>{
 const f=await fixture(t),plan=await planPCMParts(f.file),target=path.join(f.dir,'never.wav');
 for(const options of [{maxDurationSeconds:0},{maxDurationSeconds:Infinity},{tailSeconds:-1},{tailSeconds:NaN},{maxBytes:44},{maxBytes:45},{maxBytes:50.5}])await assert.rejects(planPCMParts(f.file,options));
 const part=plan.parts[0];
 for(const change of [{startFrame:-1},{startFrame:1},{frameCount:0},{frameCount:1.5},{durationSeconds:part.durationSeconds+1},{fileSize:part.fileSize+1}]){
  await assert.rejects(ensurePCMPart({file:f.file,source:plan.source,part:{...part,...change},target}));
 }
 await assert.rejects(stat(target),{code:'ENOENT'});assert.deepEqual(await readFile(f.file),f.bytes);
});

test('malformed RIFF lengths, duplicate chunks and inconsistent PCM formats are never repaired or truncated',async t=>{
 const good=wav({frames:9}),cases=[];
 const mutate=fn=>{const bytes=Buffer.from(good.bytes);fn(bytes);return bytes;};
 cases.push(Buffer.from('not a WAV'),mutate(b=>b.write('RF64')),mutate(b=>b.writeUInt32LE(b.length+99,4)),mutate(b=>b.writeUInt32LE(36,4)));
 for(const start of [0,8,12,36])cases.push(mutate(b=>{for(let index=start;index<start+4;index++)b[index]|=0x80;}));
 cases.push(mutate(b=>b.writeUInt32LE(99999,40)),mutate(b=>b.writeUInt16LE(3,20)),mutate(b=>b.writeUInt16LE(0,22)),mutate(b=>b.writeUInt32LE(0,24)),mutate(b=>b.writeUInt32LE(9,28)),mutate(b=>b.writeUInt16LE(4,32)),mutate(b=>b.writeUInt16LE(12,34)));
 const riff=parts=>{const body=Buffer.concat([Buffer.from('WAVE'),...parts]),h=Buffer.alloc(8);h.write('RIFF');h.writeUInt32LE(body.length,4);return Buffer.concat([h,body]);};
 const format=good.bytes.subarray(12,36),data=good.bytes.subarray(36);
 cases.push(riff([format,format,data]),riff([format,data,data]),riff([data]),riff([format,chunk('data',Buffer.from([1,2,3]))]),riff([chunk('JUNK',Buffer.from([1]))]));
 const extended=wav({frames:9,fmtExtra:2}).bytes;extended.writeUInt16LE(1,36);cases.push(extended);
 const shortFmt=Buffer.concat([good.bytes.subarray(20,36),Buffer.from([0])]);cases.push(riff([chunk('fmt ',shortFmt),data]));
 cases.push(wav({frames:0}).bytes);
 const truncatedPad=wav({frames:3,sampleRate:1,bitsPerSample:8}).bytes.subarray(0,-1);truncatedPad.writeUInt32LE(truncatedPad.length-8,4);cases.push(truncatedPad);
 for(const bytes of cases){
  const f=await fixture(t);await writeFile(f.file,bytes);await assert.rejects(planPCMParts(f.file));assert.deepEqual(await readFile(f.file),bytes);
 }
});

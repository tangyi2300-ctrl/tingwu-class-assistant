import {constants} from 'node:fs';
import {open,lstat,mkdir,link,unlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';

const HEADER_BYTES=44, BUFFER_BYTES=1024*1024;
// A standard RIFF size field is uint32 and the complete file is even-sized.
const MAX_RIFF_FILE_BYTES=0xFFFFFFFF+7;
const SOURCE_KEYS=['dev','ino','size','mtimeMs','dataOffset','dataBytes','frameCount','sampleRate','blockAlign','channels','bitsPerSample'];
const STAT_KEYS=['dev','ino','size','mtimeMs'];
const NOFOLLOW=constants.O_NOFOLLOW||0;

function invalid(message){return Object.assign(Error(`录音分段失败：${message}；原始录音未修改`),{code:'SPLIT_PCM_INVALID',needsAttention:true});}
function integer(value){return Number.isSafeInteger(value)&&value>=0;}
function filePath(file){if(typeof file!=='string'||!file.trim())throw invalid('文件路径无效');return path.resolve(file);}
function identity(stat){
 if(!stat.isFile()||!integer(stat.dev)||!integer(stat.ino)||!integer(stat.size)||!Number.isFinite(stat.mtimeMs))throw invalid('文件不是可验证的普通文件');
 return {dev:stat.dev,ino:stat.ino,size:stat.size,mtimeMs:stat.mtimeMs};
}
function sameStat(a,b){return STAT_KEYS.every(key=>a[key]===b[key]);}
function sameFile(a,b){return a.dev===b.dev&&a.ino===b.ino;}
function wavFileSize(pcmBytes){return HEADER_BYTES+pcmBytes+(pcmBytes%2);}

async function openRegular(file){
 const before=await lstat(file);
 if(before.isSymbolicLink()||!before.isFile())throw invalid('不接受符号链接或非普通文件');
 const expected=identity(before),handle=await open(file,constants.O_RDONLY|NOFOLLOW);
 try{
  const actual=identity(await handle.stat());
  if(!sameStat(expected,actual))throw invalid('打开时文件发生变化');
  return {handle,before:actual};
 }catch(error){await handle.close();throw error;}
}

async function unchanged(file,handle,before){
 const [descriptor,entry]=await Promise.all([handle.stat(),lstat(file)]);
 if(entry.isSymbolicLink()||!sameStat(before,identity(descriptor))||!sameStat(before,identity(entry)))throw invalid('源文件或待验证文件发生变化');
}

async function readExact(handle,length,position){
 const buffer=Buffer.allocUnsafe(length);
 let offset=0;
 while(offset<length){const {bytesRead}=await handle.read(buffer,offset,length-offset,position+offset);if(!bytesRead)throw invalid('WAV 区块被截断');offset+=bytesRead;}
 return buffer;
}

async function parsePCM(handle,before){
 if(before.size<12)throw invalid('WAV 文件头不完整');
 const header=await readExact(handle,12,0);
 if(header.toString('latin1',0,4)!=='RIFF'||header.toString('latin1',8,12)!=='WAVE')throw invalid('仅支持 RIFF PCM WAV');
 const riffEnd=header.readUInt32LE(4)+8;
 if(riffEnd!==before.size||riffEnd<12)throw invalid('RIFF 声明长度与实际文件不符');
 let offset=12,format,data,chunkCount=0;
 while(offset<riffEnd){
  if(++chunkCount>100000||offset+8>riffEnd)throw invalid('WAV 区块头不完整或区块过多');
  const chunk=await readExact(handle,8,offset),name=chunk.toString('latin1',0,4),length=chunk.readUInt32LE(4);
  const start=offset+8,next=start+length+(length%2);
  if(next>riffEnd)throw invalid('WAV 区块声明长度超过实际文件');
  if(name==='fmt '){
   if(format||length<16||length===17)throw invalid('PCM 格式区块缺失、重复或不完整');
   const fmt=await readExact(handle,Math.min(length,18),start);
   const tag=fmt.readUInt16LE(0),channels=fmt.readUInt16LE(2),sampleRate=fmt.readUInt32LE(4),byteRate=fmt.readUInt32LE(8),blockAlign=fmt.readUInt16LE(12),bitsPerSample=fmt.readUInt16LE(14);
   if(tag!==1||!channels||!sampleRate||![8,16,24,32].includes(bitsPerSample)||blockAlign!==channels*(bitsPerSample/8)||byteRate!==sampleRate*blockAlign)throw invalid('仅支持格式一致的 8/16/24/32 位整数 PCM');
   if(length>=18&&fmt.readUInt16LE(16)>length-18)throw invalid('PCM 扩展区块长度无效');
   format={sampleRate,blockAlign,channels,bitsPerSample};
  }else if(name==='data'){
   if(data)throw invalid('不接受多个 PCM data 区块');
   data={dataOffset:start,dataBytes:length};
  }
  offset=next;
 }
 if(!format||!data)throw invalid('缺少 PCM fmt 或 data 区块');
 if(!data.dataBytes||data.dataBytes%format.blockAlign)throw invalid('PCM 数据为空或未按音频帧对齐');
 return {...before,...data,frameCount:data.dataBytes/format.blockAlign,...format};
}

function frameLimit(source,maxDurationSeconds,maxBytes){
 const fileLimit=Math.min(maxBytes,MAX_RIFF_FILE_BYTES);
 let byteFrames=Math.floor((fileLimit-HEADER_BYTES)/source.blockAlign);
 while(byteFrames>0&&wavFileSize(byteFrames*source.blockAlign)>fileLimit)byteFrames--;
 const frames=maxDurationSeconds>=byteFrames/source.sampleRate?byteFrames:Math.floor(maxDurationSeconds*source.sampleRate);
 if(!integer(frames)||frames<1)throw invalid('每段限制不足以容纳一个完整音频帧');
 return frames;
}

function balanced(frameCount,limit){
 if(!frameCount)return [];
 const count=Math.ceil(frameCount/limit);
 if(count>100000)throw invalid('分段数量过多，请提高每段限制');
 const base=Math.floor(frameCount/count),extra=frameCount%count;
 return Array.from({length:count},(_,index)=>base+(index<extra?1:0));
}

/** Plan stopped integer-PCM WAV parts without repairing or writing the source. */
export async function planPCMParts(file,{maxDurationSeconds=21600,tailSeconds=7200,maxBytes=2*1024**3}={}){
 if(!Number.isFinite(maxDurationSeconds)||maxDurationSeconds<=0||!Number.isFinite(tailSeconds)||tailSeconds<0||!integer(maxBytes)||maxBytes<=HEADER_BYTES)throw invalid('分段时长或字节限制无效');
 const sourceFile=filePath(file),opened=await openRegular(sourceFile);
 try{
  const source=await parsePCM(opened.handle,opened.before),limit=frameLimit(source,maxDurationSeconds,maxBytes);
  let counts;
  if(source.frameCount<=limit){counts=[source.frameCount];}
  else{
   const tail=tailSeconds>=source.frameCount/source.sampleRate?source.frameCount:Math.floor(tailSeconds*source.sampleRate);
   const minimal=balanced(source.frameCount,limit);
   const withTail=[...balanced(source.frameCount-tail,limit),...balanced(tail,limit)];
   // Keep the preferred tail only when it does not add an upload. In
   // particular, any recording that fits in two valid parts stays two parts.
   counts=withTail.length===minimal.length?withTail:minimal;
  }
  let startFrame=0;
  const parts=counts.map(frameCount=>{
   const part={startFrame,frameCount,durationSeconds:frameCount/source.sampleRate,fileSize:wavFileSize(frameCount*source.blockAlign)};
   startFrame+=frameCount;return part;
  });
  await unchanged(sourceFile,opened.handle,opened.before);
  return {source,parts};
 }finally{await opened.handle.close();}
}

function validatePart(source,part){
 if(!source||SOURCE_KEYS.some(key=>!Number.isFinite(source[key]))||SOURCE_KEYS.filter(key=>key!=='mtimeMs').some(key=>!integer(source[key])))throw invalid('源文件指纹不完整');
 if(!part||!integer(part.startFrame)||!integer(part.frameCount)||part.frameCount<1||part.startFrame+part.frameCount>source.frameCount)throw invalid('分段帧范围无效');
 const dataBytes=part.frameCount*source.blockAlign;
 if(!integer(dataBytes)||part.durationSeconds!==part.frameCount/source.sampleRate||part.fileSize!==wavFileSize(dataBytes)||part.fileSize>MAX_RIFF_FILE_BYTES)throw invalid('分段时长或字节数不一致');
 return dataBytes;
}

function standardHeader(source,dataBytes){
 const header=Buffer.alloc(HEADER_BYTES);
 header.write('RIFF');header.writeUInt32LE(wavFileSize(dataBytes)-8,4);header.write('WAVEfmt ',8);header.writeUInt32LE(16,16);
 header.writeUInt16LE(1,20);header.writeUInt16LE(source.channels,22);header.writeUInt32LE(source.sampleRate,24);header.writeUInt32LE(source.sampleRate*source.blockAlign,28);
 header.writeUInt16LE(source.blockAlign,32);header.writeUInt16LE(source.bitsPerSample,34);header.write('data',36);header.writeUInt32LE(dataBytes,40);
 return header;
}

async function writeAll(handle,buffer,position){
 let offset=0;
 while(offset<buffer.length){const {bytesWritten}=await handle.write(buffer,offset,buffer.length-offset,position+offset);if(!bytesWritten)throw invalid('写入分段时未能写完数据');offset+=bytesWritten;}
}

async function hashRange(handle,start,length,destination){
 const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(Math.min(BUFFER_BYTES,length));
 let copied=0;
 while(copied<length){
  const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,length-copied),start+copied);
  if(!bytesRead)throw invalid('读取 PCM 时源文件提前结束');
  const bytes=buffer.subarray(0,bytesRead);hash.update(bytes);
  if(destination)await writeAll(destination,bytes,HEADER_BYTES+copied);
  copied+=bytesRead;
 }
 return hash.digest('hex');
}

function verifyPartFormat(actual,source,part,dataBytes){
 if(actual.size!==part.fileSize||actual.dataOffset!==HEADER_BYTES||actual.dataBytes!==dataBytes||['sampleRate','blockAlign','channels','bitsPerSample'].some(key=>actual[key]!==source[key]))throw invalid('已有分段的格式或长度不匹配，已保留该文件');
}

async function verifyExisting(target,sourceFile,sourceHandle,source,part,dataBytes){
 const opened=await openRegular(target);
 try{
  if(sameFile(opened.before,source))throw invalid('目标与原始录音指向同一文件');
  const actual=await parsePCM(opened.handle,opened.before);verifyPartFormat(actual,source,part,dataBytes);
  const expectedHash=await hashRange(sourceHandle,source.dataOffset+part.startFrame*source.blockAlign,dataBytes);
  const actualHash=await hashRange(opened.handle,actual.dataOffset,dataBytes);
  await unchanged(sourceFile,sourceHandle,source);
  await unchanged(target,opened.handle,opened.before);
  if(actualHash!==expectedHash)throw invalid('已有分段的 PCM 校验不匹配，已保留该文件');
  return expectedHash;
 }finally{await opened.handle.close();}
}

async function targetExists(target){try{await lstat(target);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
async function syncDirectory(directory){
 const handle=await open(directory,constants.O_RDONLY);
 try{await handle.sync();}catch(error){if(!['EINVAL','ENOTSUP','EBADF'].includes(error.code))throw error;}finally{await handle.close();}
}
async function removeOwnTemporary(file,expected){
 try{const entry=await lstat(file);if(!entry.isSymbolicLink()&&entry.isFile()&&sameFile(identity(entry),expected))await unlink(file);}
 catch(error){if(error.code!=='ENOENT')throw error;}
}

/** Create or verify one durable standard-WAV part; existing files are never overwritten. */
export async function ensurePCMPart({file,source,part,target}){
 const dataBytes=validatePart(source,part),sourceFile=filePath(file),targetFile=filePath(target);
 if(sourceFile===targetFile)throw invalid('目标不能覆盖原始录音');
 const opened=await openRegular(sourceFile);
 let temporary,tempHandle,tempIdentity;
 try{
  const current=await parsePCM(opened.handle,opened.before);
  if(SOURCE_KEYS.some(key=>current[key]!==source[key]))throw invalid('原始录音与分段计划的指纹不一致');
  const directory=path.dirname(targetFile);
  try{const parent=await lstat(directory);if(parent.isSymbolicLink()||!parent.isDirectory())throw invalid('分段目标目录必须是普通目录');}
  catch(error){if(error.code!=='ENOENT')throw error;}
  if(await targetExists(targetFile)){
   const pcmSha256=await verifyExisting(targetFile,sourceFile,opened.handle,source,part,dataBytes);
   return {file:target,bytes:part.fileSize,durationSeconds:part.durationSeconds,pcmSha256};
  }
  await mkdir(directory,{recursive:true,mode:0o700});
  const parent=await lstat(directory);
  if(parent.isSymbolicLink()||!parent.isDirectory())throw invalid('分段目标目录必须是普通目录');
  temporary=path.join(directory,`.${path.basename(targetFile)}.${process.pid}.${randomUUID()}.tmp`);
  tempHandle=await open(temporary,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|NOFOLLOW,0o600);
  tempIdentity=identity(await tempHandle.stat());
  await writeAll(tempHandle,standardHeader(source,dataBytes),0);
  const pcmSha256=await hashRange(opened.handle,source.dataOffset+part.startFrame*source.blockAlign,dataBytes,tempHandle);
  if(dataBytes%2)await writeAll(tempHandle,Buffer.alloc(1),HEADER_BYTES+dataBytes);
  await tempHandle.sync();
  const written=await parsePCM(tempHandle,identity(await tempHandle.stat()));
  verifyPartFormat(written,source,part,dataBytes);
  if(await hashRange(tempHandle,HEADER_BYTES,dataBytes)!==pcmSha256)throw invalid('新分段的 PCM 写入校验失败');
  await unchanged(sourceFile,opened.handle,source);
  try{
   // link is an atomic no-replace publish; rename would overwrite a racing target.
   await link(temporary,targetFile);
  }catch(error){
   if(error.code!=='EEXIST')throw error;
   const winnerHash=await verifyExisting(targetFile,sourceFile,opened.handle,source,part,dataBytes);
   return {file:target,bytes:part.fileSize,durationSeconds:part.durationSeconds,pcmSha256:winnerHash};
  }
  await syncDirectory(directory);
  await unchanged(sourceFile,opened.handle,source);
  await unchanged(targetFile,tempHandle,written);
  return {file:target,bytes:part.fileSize,durationSeconds:part.durationSeconds,pcmSha256};
 }finally{
  try{await tempHandle?.close();}
  finally{try{if(temporary&&tempIdentity)await removeOwnTemporary(temporary,tempIdentity);}finally{await opened.handle.close();}}
 }
}

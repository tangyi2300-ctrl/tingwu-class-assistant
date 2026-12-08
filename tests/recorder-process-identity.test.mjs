import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,copyFile,rm,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {helperExecutable,runningHelperPids} from '../desktop/recorder-upgrade.mjs';
const run=promisify(execFile);

test('exact executable lookup requests unbounded ps output rather than trusting terminal column width',async()=>{
 const expected='/a deliberately long path with spaces/听课搭子录音.app/Contents/MacOS/recorder';
 let call;
 const found=await helperExecutable(12345,async(...args)=>{call=args;return {stdout:expected+'\n'};});
 assert.equal(found,expected);assert.equal(call[0],'/bin/ps');assert.deepEqual(call[1],['-ww','-p','12345','-o','comm=']);
 assert.equal(call[2].env.LC_ALL,'en_US.UTF-8');
 await assert.rejects(helperExecutable(1,async()=>assert.fail('invalid PID must not invoke ps')));
});
test('fallback process enumeration preserves full paths and matches the complete expected helper app only',async()=>{
 const app='/a deliberately long path with spaces/听课搭子录音.app',expected=path.join(app,'Contents/MacOS/recorder');let call;
 const found=await runningHelperPids(app,async(...args)=>{call=args;return {stdout:`  12 ${expected}\n  13 /foreign/app/Contents/MacOS/recorder\n  14 ${expected}-different\n`};});
 assert.deepEqual(found,[12]);assert.deepEqual(call[1],['-ww','-axo','pid=,comm=']);
 assert.equal(call[2].env.LC_ALL,'en_US.UTF-8');
});
test('real macOS ps resolves this test Node executable even with a narrow column setting',{skip:process.platform!=='darwin'},async()=>{
 const found=await helperExecutable(process.pid,(command,args,options)=>run(command,args,{...options,env:{...options.env,COLUMNS:'12'}}));
 assert.equal(await realpath(found),await realpath(process.execPath));
});
test('real macOS ps identifies a Chinese long-path Node from a C-locale launch environment',{skip:process.platform!=='darwin'},async t=>{
 // This private Node child only reads ps and exits naturally. Its directory
 // resembles a bundle but it never loads a helper app or requests microphone.
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-long-executable-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const app=path.join(dir,'中文录音组件 long executable path with spaces '.repeat(3),'听课测试.app');
 const folder=path.join(app,'Contents/MacOS');await mkdir(folder,{recursive:true});
 const executable=path.join(folder,'recorder');await copyFile(process.execPath,executable,constants.COPYFILE_FICLONE);
 assert.ok(executable.length>160);
 const moduleURL=new URL('../desktop/recorder-upgrade.mjs',import.meta.url).href;
 const script=`import {helperExecutable,runningHelperPids} from ${JSON.stringify(moduleURL)};const executable=await helperExecutable(process.pid);const matchingPids=await runningHelperPids(${JSON.stringify(app)});process.stdout.write(JSON.stringify({executable,matchingPids,pid:process.pid,locale:process.env.LC_ALL}));`;
 const result=await run(executable,['--input-type=module','-e',script],{env:{...process.env,LANG:'C',LC_ALL:'C',COLUMNS:'12'},timeout:10000});
 const value=JSON.parse(result.stdout);assert.equal(value.locale,'C');
 assert.equal(await realpath(value.executable),await realpath(executable));assert.ok(value.matchingPids.includes(value.pid));
});

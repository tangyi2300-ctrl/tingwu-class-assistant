import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const run=promisify(execFile),root=fileURLToPath(new URL('..',import.meta.url));

test('actual Swift recorder ownership and recovery policies pass with fake recorders and no microphone APIs',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'tingwu-recorder-policy-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const binary=path.join(dir,'lifecycle-tests');
 await run('/usr/bin/xcrun',['swiftc','-parse-as-library',path.join(root,'native/RecorderLifecycle.swift'),path.join(root,'tests/native/RecorderLifecycleTests.swift'),'-o',binary,'-module-cache-path',path.join(dir,'module-cache')],{timeout:120000});
 const {stdout}=await run(binary,[],{timeout:10000});const result=JSON.parse(stdout);
 assert.equal(result.passed,true);assert.equal(result.noAudioAPIUsed,true);assert.ok(result.checks>=35);
});

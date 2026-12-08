import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
const run=promisify(execFile),root=fileURLToPath(new URL('..',import.meta.url));

test('Python installer policies protect existing helpers, environment overrides and rollback using temporary files only',async()=>{
 const {stdout,stderr}=await run('python3',['-m','unittest','discover','-s','tests/python','-p','test_install_support.py','-v'],{cwd:root,timeout:30000,maxBuffer:1024*1024});
 const output=stdout+'\n'+stderr,count=output.match(/Ran (\d+) tests?/);
 assert.ok(count,'unittest must report its real executed test count');assert.ok(Number(count[1])>=15);assert.match(output,/\nOK\s*$/);
 console.log(`Isolated Python installer policy tests passed: ${count[1]}; no live app, launchctl or microphone actions.`);
});

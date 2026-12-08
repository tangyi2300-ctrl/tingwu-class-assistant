import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRecordingRows} from '../desktop/recording-library-view.mjs';
import {listLibraryRecordings,listSavedRecordings} from '../desktop/tingwu-api.mjs';

const startedAt=Date.parse('2026-12-04T09:58:47+08:00');
const local=(id,extra={})=>({id,startedAt,status:'saved',durationSeconds:9673,...extra});
const cloud=(transId,status=0)=>({transId,status,title:'原课程标题',recordedAt:Date.parse('2026-12-08T10:00:00+08:00'),duration:9673,url:'https://tingwu.aliyun.com/doc/transcripts/'+transId});

test('saved offline and interrupted recordings remain visible before the first cloud sync',()=>{
 const rows=buildRecordingRows({localRecords:[local('offline'),local('interrupted',{status:'interrupted'}),local('active',{status:'recording'})],jobs:[{id:'offline',status:'waiting_connection',canRetry:true}],audioIds:new Set(['offline','interrupted'])});
 assert.equal(rows.length,2);
 const row=rows.find(r=>r.localRecordId==='offline');
 assert.equal(row.source,'local');assert.equal(row.startedAt,startedAt);assert.match(row.title,/2026-12-04｜09:58｜上午/);
 assert.equal(row.canRetry,true);assert.equal(row.canDownload,true);assert.equal(row.cloudReady,false);
});
test('cloud processing and failure keep their local audio and retry state in the same row',()=>{
 for(const status of [1,2]){
  const rows=buildRecordingRows({records:[cloud('remote',status)],localRecords:[local('one')],jobs:[{id:'one',status:status===2?'attention':'uploaded',transId:'remote',canRetry:true}],audioIds:new Set(['one'])});
  assert.equal(rows.length,1);assert.equal(rows[0].localRecordId,'one');assert.equal(rows[0].cloudState,status===2?'failed':'processing');
  assert.equal(rows[0].cloudReady,false);assert.equal(rows[0].canDownload,true);assert.equal(rows[0].canRetry,status===2);
 }
});
test('a failed cloud task missing from a cached cloud list remains visible from the local record',()=>{
 const rows=buildRecordingRows({localRecords:[local('one')],jobs:[{id:'one',status:'attention',transId:'failed',cloudStatus:2,cloudState:'failed',canRetry:true,error:'听悟处理异常'}],audioIds:new Set(['one'])});
 assert.equal(rows.length,1);assert.equal(rows[0].transId,'failed');assert.equal(rows[0].canRetry,true);assert.equal(rows[0].uploadError,'听悟处理异常');
});
test('successful cloud records deduplicate local metadata and retain the actual recording start time',()=>{
 const rows=buildRecordingRows({records:[cloud('remote')],localRecords:[local('one')],jobs:[{id:'one',status:'uploaded',transId:'remote',canRetry:true}],audioIds:new Set(['one'])});
 assert.equal(rows.length,1);assert.equal(rows[0].title,'原课程标题');assert.equal(rows[0].startedAt,startedAt);assert.equal(rows[0].rowKey,'local:one');
 assert.equal(rows[0].cloudReady,true);assert.equal(rows[0].canRetry,false);
});
test('local metadata links successful cloud records even when finished upload history is truncated',()=>{
 const rows=buildRecordingRows({records:[cloud('remote')],localRecords:[local('old',{cloudTransId:'remote',audioRemovedAt:1})]});
 assert.equal(rows.length,1);assert.equal(rows[0].localRecordId,'old');assert.equal(rows[0].canDownload,false);
});
test('more than thirty saved local recordings do not disappear with a limited upload history',()=>{
 const records=Array.from({length:45},(_,i)=>local('saved-'+i));
 const rows=buildRecordingRows({localRecords:records,audioIds:new Set(records.map(r=>r.id))});
 assert.equal(rows.length,45);assert.equal(new Set(rows.map(r=>r.rowKey)).size,45);
});
test('deleted and deletion-suppressed local recordings are not resurrected by the merge',()=>{
 const rows=buildRecordingRows({records:[cloud('deleted')],localRecords:[local('removed'),local('pending')],jobs:[{id:'removed',transId:'deleted'}],audioIds:new Set(['removed','pending']),deleted:(id,remote)=>remote==='deleted',suppressed:id=>id==='pending'});
 assert.deepEqual(rows,[]);
});
test('pending cloud deletion stays visible with its warning but cannot retry',()=>{
 const rows=buildRecordingRows({records:[{...cloud('pending',2),deletionWarning:'删除结果待确认'}],localRecords:[local('one')],jobs:[{id:'one',transId:'pending',canRetry:true}],audioIds:new Set(['one']),suppressed:()=>true});
 assert.equal(rows.length,1);assert.equal(rows[0].canRetry,false);assert.equal(rows[0].deletionWarning,'删除结果待确认');
});
test('missing audio disables retry without hiding an unconfirmed recording',()=>{
 const rows=buildRecordingRows({localRecords:[local('missing')],jobs:[{id:'missing',status:'attention',canRetry:true}]});
 assert.equal(rows.length,1);assert.equal(rows[0].canDownload,false);assert.equal(rows[0].canRetry,false);assert.match(rows[0].uploadError,/本机音频/);
});
test('verified audio already cleaned and absent from cloud does not reappear as a local ghost',()=>{
 assert.deepEqual(buildRecordingRows({localRecords:[local('old',{audioRemovedAt:1,cloudTransId:'gone'})],jobs:[{id:'old',status:'uploaded',audioRemovedAt:1}]}),[]);
});
test('an explicit successful recovery replaces the failed ancestor without fuzzy date matching',()=>{
 const common={localRecords:[local('old'),local('new',{recoveredFrom:'old'}),local('unrelated')],jobs:[{id:'old',transId:'failed',cloudState:'failed'},{id:'new',transId:'ready'},{id:'unrelated',status:'attention',canRetry:true}],audioIds:new Set(['old','new','unrelated'])};
 const rows=buildRecordingRows({...common,records:[cloud('failed',2),cloud('ready')]});
 assert.deepEqual(rows.map(r=>r.localRecordId).sort(),['new','unrelated']);
 const unfinished=buildRecordingRows({...common,records:[cloud('failed',2),cloud('ready',1)]});
 assert.equal(unfinished.length,3);
});
test('completed split uploads do not add a duplicate parent; failed split parents stay visible',()=>{
 const args={records:[cloud('part')],localRecords:[local('parent')],jobs:[{id:'parent',status:'completed',splitParts:[{transId:'part'}]}],audioIds:new Set(['parent'])};
 assert.equal(buildRecordingRows(args).length,1);
 args.jobs[0].status='attention';args.jobs[0].canRetry=true;
 assert.equal(buildRecordingRows(args).length,2);
});
test('replacement attempts do not leave an orphan failed cloud row during upload or after success',()=>{
 for(const ready of [false,true]){
  const records=[cloud('old',2),...(ready?[cloud('new')]:[])];
  const jobs=[{id:'one',status:ready?'uploaded':'waiting',transId:ready?'new':null,previousTransIds:['old']}];
  const rows=buildRecordingRows({records,localRecords:[local('one')],jobs,audioIds:new Set(['one'])});
  assert.equal(rows.length,1);assert.equal(rows[0].localRecordId,'one');assert.equal(rows[0].cloudReady,ready);
 }
});
test('a cloud-only failure never claims that a local backup is available',()=>{
 const row=buildRecordingRows({records:[cloud('failed',2)]})[0];
 assert.equal(row.canRetry,false);assert.equal(row.canDownload,false);assert.match(row.uploadError,/本机音频不可用/);assert.doesNotMatch(row.uploadError,/已保留/);
});
test('out-of-range local timestamps do not prevent the rest of the library from loading',()=>{
 const rows=buildRecordingRows({localRecords:[local('bad',{startedAt:1e100}),local('good')],audioIds:new Set(['bad','good'])});
 assert.equal(rows.length,2);assert.equal(rows[0].title,'本地课堂录音');assert.match(rows[1].title,/2026-12-04/);
});
test('library reads include processing and failures while saved-only reads keep deletion semantics',async()=>{
 const filters=[];
 const request=async body=>{filters.push(body.filter.status);return {total:3,data:[0,1,2].map(status=>({transId:'task-'+status,status,tag:{showName:'测试录音'}}))};};
 const rows=await listLibraryRecordings(request);await listSavedRecordings(request);
 assert.deepEqual(filters,[[0,1,2],[0]]);assert.deepEqual(rows.map(r=>r.status),[0,1,2]);
});

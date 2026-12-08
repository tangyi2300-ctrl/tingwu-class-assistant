import {randomUUID} from 'node:crypto';
import {chromeCall} from './chrome-process.mjs';
import {savedURL} from './naming.mjs';

const routes={getTransList:'/api/trans/request?getTransList',getTransResult:'/api/trans/getTransResult',getTransDocEdit:'/api/doc/getTransDocEdit',saveTransDocEdit:'/api/doc/request?saveTransDocEdit',getTransTag:'/api/tag/request?getTransTag',getAllLabInfo:'/api/lab/getAllLabInfo',syncTransTag:'/api/tag/request?syncTransTag',generatePutLink:'/api/trans/request?generatePutLink',syncPutLink:'/api/trans/request?syncPutLink'};
routes.delTrans='/api/trans/request?delTrans';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let backgroundSession=null;
export function setBackgroundSession(session){
 if(session!==null&&typeof session?.call!=='function')throw Error('后台听悟会话不可用');
 backgroundSession=session;
}
function connectionError(message,reason,extra={}){
 const code={tab:'TINGWU_NO_TAB',login:'TINGWU_NOT_LOGGED_IN',permission:'TINGWU_SCRIPT_DISABLED'}[reason];
 return Object.assign(Error(message),{code,connectionReason:reason,...extra});
}
function beforeScriptError(error){
 if(/请开启 Chrome.*JavaScript|JavaScript.*(?:关闭|disabled|turned off)|(?:Apple 事件|Apple events).*(?:不允许|拒绝|denied)|not authorized|-1743/i.test(error.message))return connectionError(error.message,'permission',{notDispatched:true});
 if(/尚未运行|窗口已关闭|标签页已关闭|原标签页已离开听悟/.test(error.message))return connectionError('请保留一个已登录的听悟标签页，连接恢复后会自动上传','tab',{notDispatched:true});
 // A timeout while executing JavaScript is ambiguous: the fetch may already
 // have reached Tingwu. Never classify it as an unsent request.
 return error;
}
export function validateRequest(body){
 if(!routes[body.action])throw Error('不支持的听悟操作');
 if(!['getTransList','generatePutLink','delTrans'].includes(body.action) && !/^[\w-]{1,80}$/.test(body.transId||''))throw Error('无效录音编号');
 if(body.action==='delTrans' && (body.deletePermanently!==false||!Array.isArray(body.transIds)||body.transIds.length!==1||typeof body.transIds[0]!=='string'||!/^[\w-]{1,80}$/.test(body.transIds[0]||'')||Object.keys(body).some(k=>!['action','version','transIds','deletePermanently'].includes(k))))throw Error('只能将单条录音移入听悟回收站');
 if(body.action==='generatePutLink' && (!/^local-[a-f0-9-]{36}$/.test(body.taskId||'') || body.useSts!==1 || body.fileContentType!=='audio/wav' || !Number.isSafeInteger(body.fileSize) || body.fileSize<=44 || body.fileSize>2*1024**3 || body.tag?.fileFormat!=='wav' || body.tag?.fileType!=='local' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} 记录$/.test(body.tag?.showName||'')))throw Error('本地录音上传参数无效');
 if(body.action==='syncPutLink'){
  let u;try{u=new URL(body.fileLink);}catch{}
  if(!u||u.protocol!=='https:'||!u.hostname.endsWith('.aliyuncs.com')||!Number.isSafeInteger(body.fileSize)||body.fileSize<=44)throw Error('录音上传确认参数无效');
 }
 if(body.action==='syncTransTag' && (Object.keys(body.tag||{}).join(',')!=='showName' || typeof body.tag.showName!=='string' || body.tag.showName.length>100 || /[\r\n\t]/.test(body.tag.showName)))throw Error('只能更新单条录音的标题');
 if(body.action==='saveTransDocEdit'){
  if(typeof body.content!=='string'||body.content.length>2_000_000||!['dingDoc','yuque'].includes(body.tag?.docEditFormat)||typeof body.tag?.hasNote!=='boolean'||Object.keys(body.tag).sort().join(',')!=='docEditFormat,hasNote'||body.baseVer!==undefined&&!(Number.isSafeInteger(body.baseVer)&&body.baseVer>=0))throw Error('笔记保存参数无效');
  return routes[body.action]+'&transId='+encodeURIComponent(body.transId);
 }
 return routes[body.action];
}
// Requests use either the verified private background profile or the legacy
// signed-in tab. Login secrets stay inside their browser profile.
export async function requestTingwu(body,options={}){
 const {pause=sleep,now=Date.now}=options;
 // Freeze the transport for this request. Enabling a newly verified session
 // must not move a partially dispatched request to a different browser.
 const session=!options.call&&backgroundSession?.enabled?backgroundSession:null;
 const call=options.call||(session?session.call.bind(session):chromeCall);
 function loginRejected(error){
  if(session)try{Promise.resolve(session.markLoginRequired?.()).catch(()=>{});}catch{}
  return error;
 }
 // Completed long recordings can take over 15 seconds to return their transcript.
 // Extend only this read; writes keep the short timeout and existing recovery rules.
 const requestTimeout=body.action==='getTransResult'?45000:15000;
 const route=validateRequest(body);let tabs;
 try{tabs=await call('tabs');}
 catch(error){throw Object.assign(beforeScriptError(error),{notDispatched:true});}
 const tab=tabs[0];
 if(!tab)throw connectionError('请保留一个已登录的听悟标签页，连接恢复后会自动上传','tab',{notDispatched:true});
 if(body.action==='saveTransDocEdit'){
  const interactiveTabs=session?await chromeCall('tabs').catch(()=>[]):tabs;
  for(const t of interactiveTabs.filter(t=>new URL(t.url).pathname==='/doc/transcripts/'+body.transId)){
   const editing=await (session?chromeCall:call)('script',{...t,script:"Boolean(document.activeElement&&(document.activeElement.isContentEditable||/^(TEXTAREA|INPUT|IFRAME)$/.test(document.activeElement.tagName)))"});
   if(editing===true||editing==='true')throw Error('这条听悟笔记正在编辑，已保留本机内容，稍后自动同步');
  }
 }
 const key=randomUUID();
 const script=`(()=>{const tasks=window.__tingwuNamingRequests??=(Object.create(null));const key=${JSON.stringify(key)};tasks[key]={pending:true};const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),${requestTimeout});fetch(${JSON.stringify(route)},{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/json'},body:${JSON.stringify(JSON.stringify(body))},signal:controller.signal}).then(async r=>{if(!r.ok)throw Error('听悟请求失败 HTTP '+r.status);return r.json();}).then(data=>tasks[key]={data}).catch(e=>tasks[key]={error:e.message}).finally(()=>clearTimeout(timer));return 'started';})()`;
 try{await call('script',{...tab,script});}catch(error){throw beforeScriptError(error);}
 const deadline=now()+requestTimeout+5000;
 try{
  while(now()<deadline){
   let raw;
   try{raw=await call('script',{...tab,script:`JSON.stringify(window.__tingwuNamingRequests?.[${JSON.stringify(key)}]||{error:'听悟页面已重新加载，请稍后重试'})`});}
   catch(error){
    // The fetch was issued by the previous script. A pre-execution error for
    // this polling script does not prove that the earlier cloud write was unsent.
    if(error.code==='TINGWU_NOT_LOGGED_IN')loginRejected(error);
    throw Object.assign(Error('听悟请求已发出，但结果未确认；请先核对记录，避免重复提交'),{code:error.code||'TINGWU_REQUEST_UNCONFIRMED',connectionReason:error.connectionReason,resultUnconfirmed:true});
   }
   const result=JSON.parse(raw);
   if(result.pending){await pause(200);continue;}
   if(result.error){if(/HTTP 401\b/.test(result.error))throw loginRejected(connectionError('听悟登录已失效，重新登录后会自动上传','login',{safeToRetry:true}));throw Error(result.error);}
   if(String(result.data?.code)!=='0' || result.data?.success===false){
    const message=String(result.data?.message||'未确认操作成功');
    if(/not\s+log(?:ged\s+)?in|未登录|登录.*(?:失效|过期)|请.*登录/i.test(message))throw loginRejected(connectionError('听悟登录已失效，重新登录后会自动上传','login',{safeToRetry:true}));
    throw Error('听悟：'+message);
   }
   if(session&&body.action==='getTransList'&&body.pageNo===1&&Array.isArray(result.data.data))try{await session.rememberRecords?.(result.data.data);}catch{}
   return result.data;
  }
  throw Error('听悟请求超时，稍后自动核对');
 }finally{await call('script',{...tab,script:`delete window.__tingwuNamingRequests?.[${JSON.stringify(key)}];'cleaned'`}).catch(()=>{});}
}
export function normalizeRecord(r){
 if(!/^[\w-]{1,80}$/.test(r.transId||''))throw Error('听悟返回的录音编号无效');
 return {transId:r.transId,url:`https://tingwu.aliyun.com/doc/transcripts/${r.transId}`,title:r.tag?.showName||'',fileType:r.tag?.fileType,status:r.status,recordedAt:r.showTime,duration:r.duration,wordCount:r.wordCount,keywords:Array.isArray(r.yakeKeyWord)?r.yakeKeyWord:[]};
}
async function listRecordings(request,statuses){
 const rows=[],seen=new Set();
 for(let pageNo=1;pageNo<=100;pageNo++){
  const r=await request({action:'getTransList',version:'1.0',filter:{status:statuses,fileTypes:[],beginTime:'',endTime:'',showName:'',read:'',lang:'',client:''},preview:1,pageNo,pageSize:100});
  if(!Array.isArray(r.data)||!Number.isFinite(r.total))throw Error('听悟记录列表格式已变化');
  for(const raw of r.data){const record=normalizeRecord(raw);if(!seen.has(record.transId)){rows.push(record);seen.add(record.transId);}}
  if(rows.length>=r.total)return rows;
  if(!r.data.length)throw Error('听悟记录列表尚未完整返回');
 }
 throw Error('历史记录超过本次扫描上限，尚未完成清点');
}
export const listSavedRecordings=(request=requestTingwu)=>listRecordings(request,[0]);
// Failed and processing tasks remain visible in the app. Recycle-bin entries
// use separate statuses and are deliberately not part of this list.
export const listLibraryRecordings=(request=requestTingwu)=>listRecordings(request,[0,1,2]);
function recordId(job){const url=savedURL(job.url);if(!url)throw Error('缺少已保存录音的有效链接');return url.split('/').filter(Boolean).at(-1);}
export function metadataFromLab(job,title,data){
 const cards=Object.values(data?.labCardsMap||{}).flat();
 const card=key=>cards.find(c=>c.key===key);
 const values=c=>(c?.contents||[]).flatMap(x=>x.contentValues||[]);
 const summaryTexts=['关键词',...values(card('keyWordsExtractor')).map(x=>x.value),'全文概要',...values(card('fullSummary')).map(x=>x.value),'章节速览'];
 for(const item of values(card('agendaSummary'))){if(item.title)summaryTexts.push('00:00',item.title,item.value||'');}
 const summaryCards=[card('fullSummary'),card('agendaSummary')].filter(Boolean);
 return {url:job.url,title,summaryTexts:summaryTexts.filter(x=>typeof x==='string'),recordedAt:job.recordedAt,duration:job.duration,wordCount:job.wordCount,keywords:job.keywords||[],summaryStatuses:summaryCards.map(c=>c.status)};
}
export async function readRecordingMetadata(job){
 const transId=recordId(job);
 const [tag,lab]=await Promise.all([requestTingwu({action:'getTransTag',version:'1.0',transId}),requestTingwu({action:'getAllLabInfo',content:['labInfo','labSummaryInfo'],transId})]);
 if(!tag.data?.showName)throw Error('未读取到录音原标题');
 return metadataFromLab(job,tag.data.showName,lab.data);
}
// Read before write and read again afterward. A user edit always wins.
export async function writeTitleWithAPI(job,request=requestTingwu){
 const transId=recordId(job),read=async()=>{const r=await request({action:'getTransTag',version:'1.0',transId});return r.data?.showName;};
 const before=await read();
 if(before===job.candidate)return {title:before,persisted:true};
 if(before!==job.originalTitle)throw Error('标题已被修改，保留当前标题');
 await request({action:'syncTransTag',version:'1.0',transId,tag:{showName:job.candidate}});
 for(let i=0;i<4;i++){if(i)await sleep(400);const after=await read();if(after===job.candidate)return {title:after,persisted:true};if(after!==before)throw Error('标题被其他操作修改，请检查当前标题');}
 throw Error('听悟尚未返回已保存的新标题');
}

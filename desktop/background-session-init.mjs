import {createBackgroundSession} from './background-session.mjs';

const MESSAGE='后台会话设置暂不可用，请在听课搭子中检查后台会话设置；本地录音继续，待上传音频会保留';
const unavailable=()=>Object.assign(Error(MESSAGE),{code:'TINGWU_BACKGROUND_UNAVAILABLE',connectionReason:'background',notDispatched:true});
const settingsUnavailable=()=>Object.assign(Error('后台会话设置暂不可用，暂时不能打开或取消登录；请先检查后台会话设置'),{code:'BACKGROUND_SESSION_CONFIG_UNAVAILABLE',notDispatched:true});

// An optional cloud-session failure must not prevent the microphone/scheduler
// service from starting. Keep this transport selected: falling back to a daily
// browser would silently discard the account binding that could not be loaded.
export async function initializeBackgroundSession(options,{create=createBackgroundSession}={}){
 try{
  const session=await create(options);
  if(typeof session?.call!=='function'||typeof session?.status!=='function')throw Error('Invalid background session');
  return session;
 }catch{
  return Object.freeze({
   get enabled(){return true;},
   get loginInProgress(){return false;},
   status:async()=>({enabled:true,phase:'error',loginInProgress:false,message:MESSAGE,lastVerifiedAt:null}),
   call:async()=>{throw unavailable();},
   startLogin:async()=>{throw settingsUnavailable();},
   cancelLogin:async()=>{throw settingsUnavailable();},
   markLoginRequired:async()=>{},
   rememberRecords:async()=>{},
   close:async()=>{}
  });
 }
}

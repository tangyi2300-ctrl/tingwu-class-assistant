export function createAutoStopUI({api,refresh,toast}){
 const $=selector=>document.querySelector(selector);
 const dialog=$('#auto-stop-confirm');
 let state=null,working=false,online=true,pending=null;
 const period=control=>control.kind==='morning'?'上午':'下午';
 const dateLabel=date=>new Date(date+'T12:00:00+08:00').toLocaleDateString('zh-CN',{timeZone:'Asia/Shanghai',month:'long',day:'numeric'});
 const active=()=>state?.autoStopControls?.active||null;
 const today=kind=>state?.autoStopControls?.today?.[kind]||null;
 function paintButton(button,control){
  button.disabled=working||!online||!control?.available;
  button.setAttribute('aria-pressed',String(control?.enabled!==false));
  button.textContent=!control?.available?'无需自动结束':control.enabled?'本节不自动结束':'恢复自动结束';
  button.classList.toggle('auto-stop-off',control?.available===true&&control.enabled===false);
 }
 function paint(){
  const control=active(),panel=$('#active-auto-stop-control');
  panel.hidden=!control||!state?.local?.recording;
  if(control){
   $('#active-auto-stop-status').textContent=control.enabled?(state.settings.enabled?`${control.time} 自动结束已开启`:'本节自动结束已设定 · 课表暂停中'):'本节已关闭自动结束，请手动结束录音';
   $('#active-auto-stop-detail').textContent=`${dateLabel(control.date)}${period(control)} · 只影响本节，下一节照常`;
   panel.classList.toggle('auto-stop-manual',!control.enabled);
  }
  paintButton($('#active-auto-stop-toggle'),control);
  const date=state?.autoStopControls?.today?.date;
  $('#auto-stop-date').textContent=date?dateLabel(date)+' · 今天':'';
  const day=date?new Date(date+'T12:00:00+08:00').getUTCDay():null;
  $('#auto-stop-scope').textContent=(day===0||day===6?'今天是周末，没有课表自动结束安排。':'')+'只影响本节，下一节照常按课表自动结束。'+(state&&!state.settings.enabled?'当前课表已暂停，启用后设置生效。':'');
  for(const kind of ['morning','afternoon']){
   const item=today(kind);
   $('#'+kind+'-auto-stop-status').textContent=!item?.available?'本节没有待执行的自动结束':item.enabled?`${item.time} 自动结束`:'本节需手动结束录音';
   paintButton($('#'+kind+'-auto-stop-toggle'),item);
  }
  $('#auto-stop-confirm-accept').disabled=working||!online;
  $('#auto-stop-confirm-cancel').disabled=working;
 }
 function openConfirmation(control){
  pending={...control};
  $('#auto-stop-confirm-text').textContent=`${dateLabel(control.date)}${period(control)}已经超过 ${control.time}。恢复后，课表启用时会立即结束本节录音并上传。`;
  if(!dialog.open)dialog.showModal();
 }
 function closeConfirmation(){pending=null;dialog.close();}
 async function submit(control,enabled,confirmOverdue=false){
  if(working||!online)return;
  working=true;paint();
  try{
   const body={date:control.date,kind:control.kind,enabled};
   if(confirmOverdue)body.confirmOverdue=true;
   const result=await api('auto-stop-set',body);
   if(result?.message)toast(result.message);
   await refresh();
  }catch(error){
   if(error.code==='AUTO_STOP_CONFIRM_REQUIRED'&&error.control)openConfirmation(error.control);
   else toast(error.message);
  }finally{working=false;paint();}
 }
 function change(control){
  if(!control?.available||working||!online)return;
  const enabled=!control.enabled;
  if(enabled&&control.active&&(control.overdue||Date.now()>=control.dueAt))openConfirmation(control);
  else submit(control,enabled);
 }
 $('#active-auto-stop-toggle').addEventListener('click',()=>change(active()));
 for(const kind of ['morning','afternoon'])$('#'+kind+'-auto-stop-toggle').addEventListener('click',()=>change(today(kind)));
 $('#auto-stop-confirm-cancel').addEventListener('click',closeConfirmation);
 $('#auto-stop-confirm-accept').addEventListener('click',()=>{
  const control=pending;if(!control||working||!online)return;
  closeConfirmation();submit(control,true,true);
 });
 dialog.addEventListener('cancel',()=>{pending=null;});
 return {render(next){state=next;online=true;paint();},disconnect(){online=false;paint();}};
}

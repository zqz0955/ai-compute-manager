export function modelLibraryProblem(reason){
  return {
    LOCKED:'模型庫有維護鎖。請先核對使用中的程序及維護狀態。',
    PATH_OVERLAP:'模型庫與安裝目錄重疊，請選擇獨立的私人目錄。',
    MISSING:'找不到模型庫目錄或登錄檔，請核對本機設定與備份。',
    PERMISSIONS:'模型庫目錄的存取權限未通過核對。'
  }[reason]??'模型庫驗證失敗，請核對本機目錄與登錄檔。';
}

export function createModelLibrary({el,node,get,post,gib}){
  const path='/acm/v2/model-library',status=el('library-status'),plan=el('library-plan'),jobs=el('library-jobs');
  const tag=el('library-tag'),form=el('library-download'),check=el('library-check');
  const devices=el('library-devices');
  let generation=0,state=null,reading=false,busy=false;
  let preferred=null;
  const fits=target=>target.fitsDisk&&target.availableKiB>=target.requiredKiB&&target.status==='ONLINE';
  const controls=()=>{check.disabled=!state?.enabled||!!state.active||busy;};

  async function refresh(){
    if(reading) return;
    reading=true;
    const epoch=generation;
    try{
      const result=await get(path);
      if(epoch!==generation) return;
      state=result;controls();
      status.textContent=result.enabled?'模型庫已配置 '+gib(result.allocatedBytes)+'／'+gib(result.limits.maxTotalBytes)+
        ' · 磁碟可用 '+gib(result.availableBytes)+' · 單檔上限 '+gib(result.limits.maxModelBytes)+'。':
        result.configured?modelLibraryProblem(result.reason):'模型庫尚未啟用。管理員可用維護工具建立私有目錄。';
      const focused=document.activeElement?.dataset.operation;
      jobs.replaceChildren(...result.jobs.map(row=>{
        const item=node('li'),running=row.state==='DOWNLOADING';
        const label={READY:'已驗證',DOWNLOADING:'下載中',INCOMPLETE:'未完成',REMOVAL_PENDING:'移除未完成'}[row.state];
        const installing=result.installing&&result.active===row.digest;
        item.append(node('strong',row.name),node('span',' · '+label+' · '+gib(row.size)));
        if(running){
          const progress=node('progress');progress.max=row.size;progress.value=row.received??0;
          progress.setAttribute('aria-label',row.name+' 下載進度');
          item.append(' ',progress,node('span',' '+Math.floor(100*progress.value/progress.max)+'% '),action(row,'取消','cancel'));
        }else{
          const reason={CANCELLED:'已取消',MISMATCH:'模型層核對失敗',DOWNLOAD_FAILED:'傳輸失敗'}[row.failure];
          if(reason) item.append(node('span',' · '+reason));
          if(row.state==='INCOMPLETE'&&row.savedBytes>0)
            item.append(node('p','已保留 '+Math.floor(100*row.savedBytes/row.size)+'%，尚待完整驗證。來源若不支援續傳，會重新下載該層。','muted'));
          item.append(node('p','SHA-256 '+row.digest,'muted'));
          if(installing){
            const progress=node('progress');progress.max=row.size;progress.value=result.transferred??0;
            progress.setAttribute('aria-label','傳輸到設備的進度');
            item.append(progress,' ',node('span',result.verifying?'設備正在驗證模型。':'正在傳輸模型。'));
            if(!result.verifying) item.append(' ',action(row,'取消安裝','cancel'));
          }
          const planned=preferred?.digest===row.digest?preferred.device:null;
          const targets=[...(row.targets??[])].sort((a,b)=>Number(b.id===planned)-Number(a.id===planned));
          for(const target of targets){
            const device=result.devices.find(device=>device.id===target.id);
            if(!device||device.models.some(model=>model.digest===row.digest)||
              device.unavailable?.some(model=>model.digest===row.digest)) continue;
            const button=action(row,'安裝到 '+device.label,'install',device);
            button.disabled=!fits(target)||!!result.active;
            if(!fits(target)) button.title='磁碟、RAM 或設備狀態未符合目前安裝條件';
            if(planned===target.id) button.classList.add('primary');
            item.append(' ',button);
          }
          if(!result.active&&row.state==='INCOMPLETE') item.append(action(row,'核對並接續','resume'),' ');
          if(!result.active) item.append(action(row,row.state==='REMOVAL_PENDING'?'繼續移除':'移除','remove'));
        }
        return item;
      }));
      devices.replaceChildren(...(result.devices??[]).map(device=>{
        const section=node('section');
        section.append(node('h3',device.label),node('p','設備私人儲存體 '+gib(device.allocatedBytes)+'／'+gib(device.quotaBytes)+
          ' · 可用磁碟 '+gib(device.freeBytes),'muted'));
        if(device.installation?.state==='FAILED') section.append(node('p','安裝失敗 · '+device.installation.message));
        for(const model of device.models){
          const row=node('p',model.name+' · '+(model.eligible?'可供聊天與 API · 單次執行後卸載':'待資源或資格確認'));
          const remove=action(model,'從設備移除','delete',device);
          remove.disabled=!!result.active||device.status!=='ONLINE';
          row.append(' ',remove);section.append(row);
        }
        for(const model of device.unavailable??[]){
          const pending=model.state==='REMOVAL_PENDING';
          const partial=model.state==='TRANSFER_INTERRUPTED';
          const row=node('p',(pending?'移除未完成':partial?'傳輸中斷':'設備模型驗證失敗')+' · SHA-256 '+model.digest);
          const remove=action({...model,name:'SHA-256 '+model.digest},
            pending?'繼續移除':partial?'清除未完成傳輸':'移除無法使用的副本','delete',device);
          remove.disabled=!!result.active||device.status!=='ONLINE';
          row.append(' ',remove);section.append(row);
        }
        return section;
      }));
      if(focused) [...jobs.querySelectorAll('button')].find(button=>button.dataset.operation===focused)?.focus();
    }catch(error){if(epoch===generation) status.textContent=error.message;}
    finally{reading=false;}
  }

  function action(row,label,operation,device){
    const button=node('button',label);button.type='button';button.dataset.operation=operation+'-'+row.digest+'-'+(device?.id??'');
    button.onclick=async()=>{
      if(operation==='resume'){tag.value=row.name;form.requestSubmit();return;}
      if(operation==='remove'&&!window.confirm('移除私人模型庫中的 '+row.name+'？')) return;
      if(operation==='install'&&!window.confirm('將 '+row.name+'（'+gib(row.size)+'）安裝到 '+device.label+' 的 ACM 私人儲存體？')) return;
      if(operation==='delete'&&!window.confirm('從 '+device.label+' 的 ACM 私人儲存體移除 '+row.name+'？')) return;
      button.disabled=true;
      try{await post(path,{action:operation,digest:row.digest,...(device?{device:device.id}:{}),
        ...(['remove','install','delete'].includes(operation)?{confirmed:true}:{})});await refresh();}
      catch(error){plan.textContent=error.message;button.disabled=false;}
    };
    return button;
  }

  async function checkPlan(targetId){
    if(check.disabled) return;
    const epoch=generation;busy=true;controls();plan.textContent='正在核對官方下載資訊…';
    try{
      const result=await post(path,{action:'plan',name:tag.value.trim()});
      if(epoch!==generation) return;
      const button=node('button','確認下載');button.type='button';
      const assignment=node('label','預計安裝設備');
      const device=node('select');
      const archive=node('option','先保留在工作區');archive.value='';device.append(archive);
      for(const target of result.targets??[]){
        const option=node('option',target.label+(fits(target)?'':' · 容量或連線未就緒'));
        option.value=target.id;option.disabled=!fits(target);device.append(option);
      }
      if([...device.options].some(option=>option.value===targetId&&!option.disabled)) device.value=targetId;
      assignment.append(device);
      plan.replaceChildren(node('p',result.name+' · '+gib(result.size)+' · 授權 '+result.license),
        node('p','SHA-256 '+result.digest,'muted'),...(device.options.length>1?[assignment]:[]),button);
      if(targetId) button.focus();
      button.onclick=async()=>{
        button.disabled=true;
        try{
          await post(path,{action:'start',name:result.name,digest:result.digest,maxBytes:result.size,confirmed:true});
          if(epoch===generation){preferred={digest:result.digest,device:device.value};plan.replaceChildren();await refresh();}
        }catch(error){if(epoch===generation) plan.textContent=error.message;}
      };
    }catch(error){if(epoch===generation) plan.textContent=error.message;}
    finally{busy=false;controls();}
  }
  form.onsubmit=event=>{event.preventDefault();void checkPlan();};
  tag.oninput=()=>plan.replaceChildren();
  return {refresh,poll(){if(state?.active) void refresh();},
    async planDownload(name,targetId){
      await refresh();
      tag.value=name;
      if(check.disabled){tag.focus();return;}
      await checkPlan(targetId);
    },
    clear(){generation++;state=null;preferred=null;form.reset();status.textContent='';plan.replaceChildren();jobs.replaceChildren();devices.replaceChildren();controls();}};
}

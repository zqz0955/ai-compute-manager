export function createModelLibrary({el,node,get,post,gib}){
  const path='/acm/v2/model-library',status=el('library-status'),plan=el('library-plan'),jobs=el('library-jobs');
  const tag=el('library-tag'),form=el('library-download'),check=el('library-check');
  let generation=0,state=null,reading=false,busy=false;
  const controls=()=>{check.disabled=!state?.enabled||!!state.active||busy;};

  async function refresh(){
    if(reading) return;
    reading=true;
    const epoch=generation;
    try{
      const result=await get(path);
      if(epoch!==generation) return;
      state=result;controls();
      status.textContent=result.enabled?'下載容量上限 '+gib(result.limits.maxModelBytes)+'／個，模型庫總上限 '+gib(result.limits.maxTotalBytes)+'。':
        result.configured?'已設定模型庫，請在本機檢查路徑或維護鎖。':'模型庫尚未啟用。管理員可用維護工具建立私有目錄。';
      const focused=document.activeElement?.dataset.operation;
      jobs.replaceChildren(...result.jobs.map(row=>{
        const item=node('li'),running=row.state==='DOWNLOADING';
        const label={READY:'已驗證',DOWNLOADING:'下載中',INCOMPLETE:'未完成',REMOVAL_PENDING:'移除未完成'}[row.state];
        item.append(node('strong',row.name),node('span',' · '+label+' · '+gib(row.size)));
        if(running){
          const progress=node('progress');progress.max=row.size;progress.value=row.received??0;
          progress.setAttribute('aria-label',row.name+' 下載進度');
          item.append(' ',progress,node('span',' '+Math.floor(100*progress.value/progress.max)+'% '),action(row,'取消','cancel'));
        }else{
          const reason={CANCELLED:'已取消',MISMATCH:'模型層核對失敗',DOWNLOAD_FAILED:'傳輸失敗'}[row.failure];
          if(reason) item.append(node('span',' · '+reason));
          item.append(node('p','SHA-256 '+row.digest,'muted'));
          if(!result.active&&row.state==='INCOMPLETE') item.append(action(row,'核對並接續','resume'),' ');
          if(!result.active) item.append(action(row,row.state==='REMOVAL_PENDING'?'繼續移除':'移除','remove'));
        }
        return item;
      }));
      if(focused) [...jobs.querySelectorAll('button')].find(button=>button.dataset.operation===focused)?.focus();
    }catch(error){if(epoch===generation) status.textContent=error.message;}
    finally{reading=false;}
  }

  function action(row,label,operation){
    const button=node('button',label);button.type='button';button.dataset.operation=operation+'-'+row.digest;
    button.onclick=async()=>{
      if(operation==='resume'){tag.value=row.name;form.requestSubmit();return;}
      if(operation==='remove'&&!window.confirm('移除私人模型庫中的 '+row.name+'？')) return;
      button.disabled=true;
      try{await post(path,{action:operation,digest:row.digest,...(operation==='remove'?{confirmed:true}:{})});await refresh();}
      catch(error){plan.textContent=error.message;button.disabled=false;}
    };
    return button;
  }

  form.onsubmit=async event=>{
    event.preventDefault();
    if(check.disabled) return;
    const epoch=generation;busy=true;controls();plan.textContent='正在核對官方下載資訊…';
    try{
      const result=await post(path,{action:'plan',name:tag.value.trim()});
      if(epoch!==generation) return;
      const button=node('button','確認下載');button.type='button';
      plan.replaceChildren(node('p',result.name+' · '+gib(result.size)+' · 授權 '+result.license),
        node('p','SHA-256 '+result.digest,'muted'),button);
      button.onclick=async()=>{
        button.disabled=true;
        try{
          await post(path,{action:'start',name:result.name,digest:result.digest,maxBytes:result.size,confirmed:true});
          if(epoch===generation){plan.replaceChildren();await refresh();}
        }catch(error){if(epoch===generation) plan.textContent=error.message;}
      };
    }catch(error){if(epoch===generation) plan.textContent=error.message;}
    finally{busy=false;controls();}
  };
  tag.oninput=()=>plan.replaceChildren();
  return {refresh,poll(){if(state?.active) void refresh();},
    clear(){generation++;state=null;form.reset();status.textContent='';plan.replaceChildren();jobs.replaceChildren();controls();}};
}

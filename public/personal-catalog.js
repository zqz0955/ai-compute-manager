import {modelLibraryProblem} from './personal-library.js';

export function createModelCatalog({el,node,post,deviceOptions,gib,planDownload}){
  const endpoint='/acm/v2/model-catalog/';
  const search=el('model-search'),preflight=el('model-preflight');
  const status=el('catalog-status'),results=el('catalog-results'),plan=el('catalog-plan');
  const model=el('catalog-model'),revision=el('catalog-revision'),device=el('catalog-device');
  let epoch=0,checking=false;

  function selectModel(name,pinnedRevision){
    model.value=name;revision.value=pinnedRevision??'';plan.replaceChildren();model.focus();
    if(!pinnedRevision){el('library-tag').value=name;el('library-plan').replaceChildren();}
  }

  function addDetails(item,row,generation){
    const button=node('button','查看版本與量化'),detail=node('div');
    button.type='button';item.append(' ',button,detail);
    button.onclick=async()=>{
      button.disabled=true;detail.textContent='讀取版本…';
      const input={provider:row.provider,name:row.name,...(row.version?{version:row.version}:{})};
      try{
        const selected=await post(endpoint+'detail',input);
        if(generation!==epoch||!item.isConnected) return;
        detail.replaceChildren(node('p',[selected.revision??selected.version,selected.reason,selected.size?gib(selected.size):null]
          .filter(Boolean).join(' · '),'muted'));
        const select=node('select');select.setAttribute('aria-label','量化版本');
        for(const value of selected.quantizations??[]) select.add(new Option(value,value));
        if(selected.installable&&selected.pullName){
          const use=node('button','選擇已核對量化');use.type='button';
          use.onclick=()=>selectModel(selected.pullName,selected.revision);detail.append(use);
        }
        if(select.options.length){
          const verify=node('button','核對量化');verify.type='button';
          verify.onclick=async()=>{
            verify.disabled=true;
            try{
              const data=await post(endpoint+'detail',{...input,quantization:select.value});
              if(generation!==epoch||!item.isConnected) return;
              if(data.installable&&data.pullName) selectModel(data.pullName,data.revision);
              else status.textContent=data.reason??'量化仍待核對';
            }catch(error){if(generation===epoch&&item.isConnected) status.textContent=error.message;}
            finally{verify.disabled=false;}
          };
          detail.append(select,verify);
        }
      }catch(error){if(generation===epoch&&item.isConnected) detail.textContent=error.message;}
      finally{button.disabled=false;}
    };
  }

  search.onsubmit=async event=>{
    event.preventDefault();
    const generation=epoch,button=search.querySelector('button');
    button.disabled=true;status.textContent='正在查詢官方目錄…';results.replaceChildren();
    try{
      const data=await post(endpoint+'search',{query:el('model-query').value,source:el('catalog-source').value});
      if(generation!==epoch) return;
      status.textContent=data.models.length+' 筆 · '+data.sources.map(row=>row.provider+' '+row.message).join(' · ');
      results.replaceChildren(...data.models.map(row=>{
        const item=node('li'),title=node('strong',row.name);
        item.append(title,node('span',' · '+[row.provider,row.quantization,row.size?gib(row.size):'大小未知',row.license].filter(Boolean).join(' · ')));
        if(row.reason) item.append(node('p',row.reason,'muted'));
        const candidate=row.pullName??(row.provider==='ollama'&&row.name.includes(':')?row.name:null);
        if(candidate){
          const button=node('button','選擇標籤');button.type='button';
          button.onclick=()=>selectModel(candidate,row.revision);
          item.append(' ',button);
        }
        if(row.provider==='huggingface') addDetails(item,row,generation);
        try{
          const url=new URL(row.source);
          if(['https://ollama.com','https://huggingface.co'].includes(url.origin)){
            const link=node('a','官方資料');link.href=url.href;link.rel='noopener noreferrer';link.target='_blank';item.append(' ',link);
          }
        }catch{}
        return item;
      }));
    }catch(error){if(generation===epoch) status.textContent=error.message;}
    finally{button.disabled=false;}
  };

  function controls(){el('catalog-preflight-button').disabled=checking||!device.value;}
  preflight.onsubmit=async event=>{
    event.preventDefault();
    const generation=epoch;
    checking=true;controls();plan.textContent='正在核對模型與設備容量…';
    const ref=revision.value.trim();
    try{
      const data=await post(endpoint+'preflight',{device:device.value,model:model.value.trim(),...(ref?{revision:ref}:{})});
      if(generation!==epoch) return;
      const capacity=(label,available,required)=>label+' '+gib(available===null?null:available*1024)+' 可用 / '+
        gib(required===null?null:required*1024)+' 估計需求';
      const privateTarget=data.writeStatus==='PRIVATE_LIBRARY';
      const unavailable=data.writeStatus==='PRIVATE_LIBRARY_UNAVAILABLE';
      const installed=privateTarget?(data.privateInstalled?'私人副本已安裝，摘要相符':
        data.sharedInstalled?'共用模型已安裝，仍可核對私人副本':'可核對私人安裝'):data.installed?'已安裝，摘要相符':
        unavailable?'私人模型庫無法使用':'待設備維護確認';
      plan.replaceChildren(node('p',data.device+' / '+data.model+' · '+installed),
        node('p',capacity('RAM',data.availableKiB,data.requiredRamKiB)+' · '+capacity('模型磁區',data.diskKiB,data.requiredDiskKiB)),
        node('p','RAM 採樣時間 '+(data.sampledAt===null?'未知':new Date(data.sampledAt).toLocaleTimeString()),'muted'),
        node('p','授權 '+(data.license??'未知')+(data.minimumVersion?' · Ollama 最低版本 '+data.minimumVersion:'')+(data.digest?' · SHA-256 '+data.digest:'')),
        ...data.reasons.map(reason=>node('p',reason,'muted')));
      if(data.libraryIssue) plan.append(node('p',modelLibraryProblem(data.libraryIssue)));
      if(privateTarget&&!data.privateInstalled){
        plan.append(node('p','設備額度剩餘 '+gib(data.quotaRemainingBytes),'muted'));
        const button=node('button','核對私人下載');button.type='button';
        button.onclick=()=>void planDownload(data.model,data.device);
        plan.append(button);
      }
    }catch(error){if(generation===epoch) plan.textContent=error.message;}
    finally{checking=false;controls();}
  };
  preflight.oninput=()=>plan.replaceChildren();

  return {
    update(devices){deviceOptions('catalog-device',devices.filter(row=>row.status==='ONLINE'));controls();},
    clear(){epoch++;search.reset();preflight.reset();status.textContent='';results.replaceChildren();plan.replaceChildren();}
  };
}

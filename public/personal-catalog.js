export function createModelCatalog({el,node,post,deviceOptions,gib}){
  const endpoint='/acm/v2/model-catalog/';
  const search=el('model-search'),preflight=el('model-preflight');
  const status=el('catalog-status'),results=el('catalog-results'),plan=el('catalog-plan');
  const model=el('catalog-model'),revision=el('catalog-revision'),device=el('catalog-device');
  let epoch=0,checking=false;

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
          button.onclick=()=>{model.value=candidate;revision.value=row.revision??'';plan.replaceChildren();model.focus();};
          item.append(' ',button);
        }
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
      plan.replaceChildren(node('p',data.device+' / '+data.model+' · '+(data.installed?'已安裝，摘要相符':'待設備維護確認')),
        node('p',capacity('RAM',data.availableKiB,data.requiredRamKiB)+' · '+capacity('模型磁區',data.diskKiB,data.requiredDiskKiB)),
        node('p','授權 '+(data.license??'未知')+(data.minimumVersion?' · Ollama 最低版本 '+data.minimumVersion:'')+(data.digest?' · SHA-256 '+data.digest:'')),
        ...data.reasons.map(reason=>node('p',reason,'muted')));
    }catch(error){if(generation===epoch) plan.textContent=error.message;}
    finally{checking=false;controls();}
  };
  preflight.oninput=()=>plan.replaceChildren();

  return {
    update(devices){deviceOptions('catalog-device',devices.filter(row=>row.status==='ONLINE'));controls();},
    clear(){epoch++;search.reset();preflight.reset();status.textContent='';results.replaceChildren();plan.replaceChildren();}
  };
}

import {fail} from './api-error.mjs';

export function placePersonal({device,model,processor,context,maxTokens,devices,active,limit,history}){
  if(active.length>=limit||active.some(job=>job.processor==='gpu')) throw fail('BUSY');
  const candidates=[];
  let refusal='MODEL_UNAVAILABLE',budget;
  for(const node of devices){
    if(device!=='auto'&&node.id!==device) continue;
    const row=node.models.find(item=>item.name===model);
    if(!row) continue;
    if(!row.eligible||node.status!=='ONLINE'){refusal=row.reason??'MODEL_UNAVAILABLE';continue;}
    const ctx=context??Math.min(row.maxContext,4096);
    const max=maxTokens??Math.min(row.maxOutput,512);
    if(ctx>row.maxContext||max>row.maxOutput){
      refusal='CAPACITY_UNAVAILABLE';
      budget={reason:'device_budget',contextTokens:ctx,maxContextTokens:row.maxContext,
        requestedOutputTokens:max,maxOutputTokens:row.maxOutput};
      continue;
    }
    const fits=row.gpu?.available===true&&ctx<=row.gpu.maxContext&&max<=row.gpu.maxOutput;
    if(processor==='gpu'&&!fits){
      refusal=row.gpu?.available?'CAPACITY_UNAVAILABLE':row.gpu?.reason??'GPU_OFFLOAD_UNVERIFIED';continue;
    }
    if(active.some(job=>job.device===node.id)||processor==='gpu'&&active.length){refusal='BUSY';continue;}
    const mode=processor!=='cpu'&&fits&&!active.length?'gpu':'cpu';
    const measured=history.find(job=>job.state==='SUCCEEDED'&&job.device===node.id&&job.model===model&&
      (job.parameters?.processor??'cpu')===mode&&job.metrics?.tokensPerSecond>0);
    candidates.push({device:node.id,row,context:ctx,maxTokens:max,processor:mode,
      rate:measured?.metrics.tokensPerSecond??null,free:node.metrics?.availableKiB??0});
  }
  if(!candidates.length) throw fail(refusal,refusal==='CAPACITY_UNAVAILABLE'?budget:undefined);
  // 兩台都有既有量測才比較速度，沒有時依模式及當次可用記憶體挑選。
  const complete=candidates.every(candidate=>candidate.rate!==null);
  candidates.sort((a,b)=>(complete?b.rate-a.rate:0)||
    Number(b.processor==='gpu')-Number(a.processor==='gpu')||b.free-a.free||a.device.localeCompare(b.device));
  return candidates[0];
}

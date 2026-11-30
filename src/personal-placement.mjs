import {fail} from './api-error.mjs';
import {contexts} from './personal-limits.mjs';

function selectBudget(context,maxTokens,inputTokens,maxContext,maxOutput,priorTurnCosts){
  const target=maxTokens??Math.min(maxOutput,512);
  if(context>maxContext||target>maxOutput){
    return {refusal:'CAPACITY_UNAVAILABLE',details:{reason:'device_budget',contextTokens:context??maxContext,
      maxContextTokens:maxContext,requestedOutputTokens:target,maxOutputTokens:maxOutput}};
  }
  const preferred=Math.min(maxContext,4096);
  const ceiling=context??maxContext;
  let priorTokens=0,retainedTurns=0;
  for(const cost of priorTurnCosts){
    if(inputTokens+target+priorTokens+cost>ceiling) break;
    priorTokens+=cost;retainedTurns++;
  }
  const ctx=context??contexts.find(item=>item>=preferred&&item<=maxContext&&item>=inputTokens+target+priorTokens)??maxContext;
  // 明確指定的輸出額度保持不變。只有省略參數時才依剩餘容量選擇預設。
  const output=maxTokens??Math.max(1,Math.min(target,ctx-inputTokens));
  if(inputTokens+output>ctx) return {refusal:'CONTEXT_LIMIT',details:{reason:'utf8_context_estimate',
    estimatedInputTokens:inputTokens,contextTokens:ctx,requestedOutputTokens:output,availableInputTokens:Math.max(0,ctx-output)}};
  return {context:ctx,maxTokens:output,retainedTurns};
}

export function placePersonal({device,model,processor,context,maxTokens,inputTokens=0,priorTurnCosts=[],devices,active,limit,history}){
  if(active.length>=limit||active.some(job=>job.processor==='gpu')) throw fail('BUSY');
  const candidates=[];
  let failure=fail('MODEL_UNAVAILABLE');
  for(const node of devices){
    if(device!=='auto'&&node.id!==device) continue;
    const row=node.models.find(item=>item.name===model);
    if(!row) continue;
    if(!row.eligible||node.status!=='ONLINE'){failure=fail(row.reason??'MODEL_UNAVAILABLE');continue;}
    if(active.some(job=>job.device===node.id)||processor==='gpu'&&active.length){failure=fail('BUSY');continue;}
    if(processor==='gpu'&&!row.gpu?.available){failure=fail(row.gpu?.reason??'GPU_OFFLOAD_UNVERIFIED');continue;}
    const limits=processor==='gpu'?row.gpu:row;
    const budget=selectBudget(context,maxTokens,inputTokens,limits.maxContext,limits.maxOutput,priorTurnCosts);
    if(budget.refusal){failure=fail(budget.refusal,budget.details);continue;}
    const gpuFits=row.gpu?.available===true&&budget.context<=row.gpu.maxContext&&budget.maxTokens<=row.gpu.maxOutput;
    const mode=processor!=='cpu'&&gpuFits&&!active.length?'gpu':'cpu';
    const measured=history.find(job=>job.state==='SUCCEEDED'&&job.device===node.id&&job.model===model&&
      (job.parameters?.processor??'cpu')===mode&&job.metrics?.tokensPerSecond>0);
    candidates.push({device:node.id,row,...budget,processor:mode,
      rate:measured?.metrics.tokensPerSecond??null,free:node.metrics?.availableKiB??0});
  }
  if(!candidates.length) throw failure;
  // 輸出預算相同時先保留較多完整對話，再比較可用的實測速度。
  const complete=candidates.every(candidate=>candidate.rate!==null);
  candidates.sort((a,b)=>b.maxTokens-a.maxTokens||b.retainedTurns-a.retainedTurns||(complete?b.rate-a.rate:0)||
    Number(b.processor==='gpu')-Number(a.processor==='gpu')||b.free-a.free||a.device.localeCompare(b.device));
  return candidates[0];
}

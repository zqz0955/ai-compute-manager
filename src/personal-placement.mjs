import {fail} from './api-error.mjs';
import {contexts} from './personal-limits.mjs';

function selectBudget(context,maxTokens,inputTokens,maxContext,maxOutput,priorTurnCosts){
  const ceiling=context??maxContext;
  const automatic=Math.min(maxOutput,Math.max(512,Math.floor(maxOutput/2)),Math.floor(ceiling/4));
  const target=maxTokens??automatic;
  if(context>maxContext||target>maxOutput){
    return {refusal:'CAPACITY_UNAVAILABLE',details:{reason:'device_budget',contextTokens:context??maxContext,
      maxContextTokens:maxContext,requestedOutputTokens:target,maxOutputTokens:maxOutput}};
  }
  const preferred=Math.min(maxContext,4096);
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
  let failure=null,cpuOnlyFailure=null;
  for(const node of devices){
    if(device!=='auto'&&node.id!==device) continue;
    const row=node.models.find(item=>item.name===model);
    if(!row) continue;
    const gpuReady=row.gpu?.available===true&&!active.length;
    let reason;
    if(!row.eligible||node.status!=='ONLINE') reason=row.reason??'MODEL_UNAVAILABLE';
    else if(active.some(job=>job.device===node.id)||processor==='gpu'&&active.length) reason='BUSY';
    else if(processor==='gpu'&&!gpuReady) reason=row.gpu?.reason??'GPU_OFFLOAD_UNVERIFIED';
    if(reason){
      // 即使純 CPU 設備也已斷線，指定 GPU 時仍應交付具 GPU 設備的實際診斷。
      if(processor==='gpu'&&!row.gpu) cpuOnlyFailure??=fail(reason);
      else failure=fail(reason);
      continue;
    }
    const modes=processor==='auto'?(gpuReady?['cpu','gpu']:['cpu']):[processor];
    for(const mode of modes){
      const limits=mode==='gpu'?row.gpu:row;
      const budget=selectBudget(context,maxTokens,inputTokens,limits.maxContext,limits.maxOutput,priorTurnCosts);
      if(budget.refusal){failure=fail(budget.refusal,budget.details);continue;}
      const measured=history.find(job=>job.state==='SUCCEEDED'&&job.device===node.id&&job.model===model&&
        (job.parameters?.processor??'cpu')===mode&&job.metrics?.tokensPerSecond>0);
      candidates.push({device:node.id,row,...budget,processor:mode,
        rate:measured?.metrics.tokensPerSecond??null,free:node.metrics?.availableKiB??0});
    }
  }
  if(!candidates.length) throw failure??cpuOnlyFailure??fail('MODEL_UNAVAILABLE');
  // 保留完整歷史優先。輸出明確指定時，每個候選均須保留相同額度。
  const complete=candidates.every(candidate=>candidate.rate!==null);
  candidates.sort((a,b)=>b.retainedTurns-a.retainedTurns||(complete?b.rate-a.rate:0)||
    Number(b.processor==='gpu')-Number(a.processor==='gpu')||b.maxTokens-a.maxTokens||b.free-a.free||a.device.localeCompare(b.device));
  return candidates[0];
}

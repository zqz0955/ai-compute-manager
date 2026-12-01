export const contexts=[2048,4096,8192,16384,32768];
export const maximumApiTextBytes=128*1024;
export const maximumApiMessages=64;
export const personalModelId=/^(?=.{1,128}$)[A-Za-z0-9][A-Za-z0-9_.:-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.:-]*)*$/;
export const maximumOutput=4096;
export const maximumPromptBytes=32*1024;
export const maximumStoredOutput=49152;
export const contextBaseOverhead=160;
export const contextMessageOverhead=32;
const gib=1024**3;

// 保守的派送前估算，包含權重餘裕、系統預留和每 token 的額外空間。
export function memoryFloorKiB(modelBytes,context,minimumKiB){
  return Math.max(minimumKiB,Math.ceil((modelBytes*1.35+1.25*gib+context*256*1024)/1024));
}

export function modelAvailability(node,model,sample){
  const prefixed={...model,maxContext:null,maxOutput:null,eligible:false};
  if(node.models[model.name]!==model.digest) return {...prefixed,reason:'UPSTREAM_MODEL_CHANGED'};
  if(!model.capabilities?.includes('completion')||!model.size||!model.modelContext) return {...prefixed,reason:'MODEL_CHAT_UNVERIFIED'};
  if(!Number.isSafeInteger(sample?.availableKiB)) return {...prefixed,reason:'CAPACITY_UNKNOWN'};
  const capacityEstimates=contexts.filter(context=>context<=Math.min(node.maxContext,model.modelContext))
    .map(context=>({context,requiredKiB:memoryFloorKiB(model.size,context,node.memoryKiB)}));
  const maxContext=capacityEstimates.findLast(item=>item.requiredKiB<=sample.availableKiB)?.context;
  if(!maxContext) return {...prefixed,reason:'CAPACITY_UNAVAILABLE',capacityEstimates,
    minimumKiB:capacityEstimates[0]?.requiredKiB??null};
  return {...prefixed,maxContext,maxOutput:node.maxOutput,eligible:true,reason:null,capacityEstimates};
}

export function gpuAvailability(model,sample,accessVerified,pool){
  const available=accessVerified&&model.eligible&&sample?.availableKiB>=8*1024*1024&&!pool?.reason;
  // GPU 的實測上限也受當下模型、記憶體與站點設定約束。
  return {available,maxContext:available?Math.min(model.maxContext,4096):null,
    maxOutput:available?Math.min(model.maxOutput,512):null,
    reason:available?null:accessVerified?(pool?.reason??'CAPACITY_UNAVAILABLE'):'GPU_ASSET_HOLD',
    ...(pool?{poolGrowthKiB:pool.growthKiB}:{})};
}

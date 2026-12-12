import {publicNode,sampleIsFresh} from './management-view.mjs';

function staleInventory(row){
  return {...row,ollama:'UNKNOWN',resident:null,dispatchAuthority:'UNKNOWN',
    modelDataStale:true,privateModels:null,
    models:row.models.map(model=>({...model,eligible:false,reason:'CAPACITY_UNKNOWN',gpu:null}))};
}

export function staleSample(row){
  return {...staleInventory(row),status:'STALE',metrics:null};
}

export function workspaceSample(row,now){
  if(row.status!=='ONLINE') return row;
  if(!sampleIsFresh(row.sampledAt,now)) return staleSample(row);
  // 主機採樣可比模型資格更新，兩者不能互相續期。
  if('eligibilitySampledAt' in row&&!sampleIsFresh(row.eligibilitySampledAt,now)) return staleInventory(row);
  return row;
}

export function sshObservation(row){
  return {id:row.id,name:row.label,platform:row.platform??'unknown',source:'PINNED_SSH',
    status:row.status,identityVerified:row.status==='ONLINE',availability:'UNVERIFIED',aliases:[],
    gpu:{state:'UNKNOWN'},cpuCores:row.metrics?.cpuCores??null,gpuBytes:null,metrics:{...row.metrics,sampledAt:row.sampledAt},
    ramBytes:row.metrics?.ramBytes??null,swapBytes:row.metrics?.swapBytes??null,diskBytes:row.metrics?.diskBytes??null,
    models:row.modelDataStale||row.ollama!=='ONLINE'?null:row.models.map(model=>({
      id:model.name,digest:model.digest,sizeBytes:model.size,context:model.modelContext,device:'cpu'
    })),
    resident:row.modelDataStale?null:row.resident};
}

export function personalObservation(node,now){
  const observed=publicNode(node,now);
  const used=observed.metrics.ramUsedBytes,total=observed.ramBytes;
  const availableKiB=Number.isFinite(used)&&Number.isFinite(total)&&total>=used?Math.floor((total-used)/1024):null;
  return {id:node.id,label:node.name,source:node.source,status:observed.status,
    sampledAt:observed.metrics.sampledAt,metrics:{...observed.metrics,ramBytes:observed.ramBytes,availableKiB,
      swapBytes:observed.swapBytes,diskBytes:observed.diskBytes},
    ollama:node.source==='WINDOWS_LOCAL'?'WINDOWS_OLLAMA_UNCONFIGURED':observed.models===null?'UNKNOWN':'READ_ONLY_SAMPLED',
    models:(observed.models??[]).map(row=>({name:row.id,digest:row.digest,size:row.sizeBytes,
      eligible:false,reason:'OBSERVATION_ONLY'})),resident:observed.resident};
}

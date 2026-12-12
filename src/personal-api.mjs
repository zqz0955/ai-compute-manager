import {randomBytes} from 'node:crypto';
import {digest} from '../tools/files.mjs';
import {fail,publicError} from './api-error.mjs';
import {contexts,maximumOutput,maximumPromptBytes,maximumStoredOutput,maximumApiTextBytes,maximumApiMessages,contextBaseOverhead,contextMessageOverhead,personalModelId,memoryFloorKiB} from './personal-limits.mjs';
import {complete,createCompletionStream,hasKeys,personalBodyLimit,preflightPath,requestIdPattern} from './inference-http.mjs';
import {placePersonal} from './personal-placement.mjs';
import {createCatalog} from './model-catalog.mjs';
import {modelLibraryLimits} from './model-library.mjs';

const threadPath=/^\/acm\/v2\/threads\/([0-9a-f-]{36})(\/turns)?$/;
const dualPath='/acm/v2/comparisons';
const historyPaths=new Map([['/acm/v2/tasks','tasks'],[dualPath,'comparisons'],['/acm/v2/threads','threads']]);
const catalogPath='/acm/v2/model-catalog/';
const cancelPath=/^\/acm\/v2\/jobs\/([0-9a-f-]{36})\/cancel$/;
const receiptPath='/v1/acm-request';
function requestJobId(owner,key){
  if(typeof key!=='string'||!requestIdPattern.test(key)) throw fail('BAD_REQUEST');
  // 用邏輯憑證 ID 隔離命名空間，輪替後可查同一筆。UUIDv8 與既有隨機 v4 工作互不重疊。
  const h=digest(JSON.stringify(['acm:chat:1',owner,key]));
  return [h.slice(0,8),h.slice(8,12),'8'+h.slice(13,16),'a'+h.slice(17,20),h.slice(20,32)].join('-');
}
const devicePattern=/^[a-z][a-z0-9-]{0,23}$/;
const text=(value,bytes)=>typeof value==='string'&&value.isWellFormed()&&value.trim()&&Buffer.byteLength(value)<=bytes;
const contextCost=messages=>messages.reduce((sum,row)=>sum+Buffer.byteLength(row.content)+contextMessageOverhead,contextBaseOverhead);
const params=['processor','temperature','top_p','context','max_tokens','max_completion_tokens','stream','stream_options'];
// 先回報原文的實際容量。任何一項超限都不截取訊息或派送部分內容。
function readApiMessages(messages){
  if(!Array.isArray(messages)||!messages.length||messages.at(-1)?.role!=='user') throw fail('BAD_REQUEST');
  if(messages.length>maximumApiMessages) throw fail('BODY_LIMIT',{reason:'message_count',maxMessages:maximumApiMessages});
  if(messages.some(row=>!hasKeys(row,['role','content'])||!['system','user','assistant'].includes(row.role)||
    typeof row.content!=='string'||!row.content.isWellFormed()||!row.content.trim())) throw fail('BAD_REQUEST');
  const receivedBytes=messages.reduce((sum,row)=>sum+Buffer.byteLength(row.content),0);
  if(receivedBytes>maximumApiTextBytes) throw fail('BODY_LIMIT',{reason:'message_size',limitBytes:maximumApiTextBytes,receivedBytes});
  return messages;
}

const emptyBackend={
  devices:async()=>[],
  generate:async()=>{throw fail('PERSONAL_SITE_UNAVAILABLE');}
};

export function createPersonalApi({store,backend=emptyBackend,keys,requestStop,catalog=createCatalog(),library,libraryConfigured=false,libraryIssue,libraryLimits=modelLibraryLimits}){
  const active=new Map();
  const limit=backend.maxParallel??1;
  let stopping=false;
  const tickets=new Map();
  const installations=new Map();
  // 從受理到事後清場都要計入占用，含尚在核對中的設備安裝或移除。
  // 這裡供即時選擇和預檢使用，設備端仍會實際取得排他鎖。
  function deviceWork(){
    const jobs=Array.from(active.values(),entry=>entry.activity);
    for(const [device,entry] of installations) if(entry.task) jobs.push({device,processor:'cpu'});
    return jobs;
  }
  const full=jobs=>stopping||jobs.length>=limit||jobs.some(job=>job.processor==='gpu');
  const onlineModels=node=>node.status==='ONLINE'?(node.models??[]).filter(row=>row.eligible):[];
  const targets=(devices,size)=>devices.filter(node=>node.privateModels).map(node=>{
    const {freeBytes,reserveBytes,quotaBytes,allocatedBytes,memoryFloorKiB:floor}=node.privateModels;
    const availableKiB=node.metrics?.availableKiB??null,requiredKiB=memoryFloorKiB(size,contexts[0],floor);
    const diskRequiredBytes=size+reserveBytes,quotaRemainingBytes=Math.max(0,quotaBytes-allocatedBytes);
    return {id:node.id,label:node.label,status:node.status,availableKiB,requiredKiB,
      diskAvailableBytes:freeBytes,diskRequiredBytes,quotaRemainingBytes,
      fitsDisk:freeBytes>=diskRequiredBytes&&quotaRemainingBytes>=size};
  });
  const owns=path=>path.startsWith('/acm/v2/')||path==='/v1/models'||path==='/v1/chat/completions'||
    path===receiptPath||path===preflightPath||Boolean(keys&&path==='/v1/acm-connection');
  const handle=async({req,res,path,search,token,local,requireScope,requireMethod,requireNoBody,json,recheck,readBody,setStream})=>{
    const match=threadPath.exec(path);
    const list=historyPaths.get(path);
    let before=null;
    if(search){
      const query=new URLSearchParams(search);
      before=query.get('before');
      if(req.method!=='GET'||!(list||match&&!match[2])||query.size!==1||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(before)) throw fail('BAD_REQUEST');
    }
    function get(scope) {
      requireScope(token,scope);
      requireMethod(req,res,'GET');
      requireNoBody(req);
    }
    const post=async scope=>{
      requireScope(token,scope);
      requireMethod(req,res,'POST');
      const body=await readBody();
      recheck();
      return body;
    };
    function permit(permission){
      requireScope(token,'personal:run');
      if(keys&&!keys.permissions(token).includes(permission)) throw fail('SCOPE_REQUIRED');
    }
    function readiness(devices,held=backend.hold?.(),jobs=deviceWork()){
      // 連線成功不保證目前這把憑證能推論。只描述當下是否至少有一個選項，不預約容量。
      const eligible=devices.filter(node=>onlineModels(node).length);
      const canRun=token.scopes.has('personal:run')&&(!keys||keys.permissions(token).includes('chat'));
      const reason=!canRun?'SCOPE_REQUIRED':held||(
        full(jobs)?'BUSY':!devices.some(node=>node.status==='ONLINE')?'NO_LIVE_DEVICE':!eligible.length?'NO_ELIGIBLE_MODEL':
          eligible.every(node=>jobs.some(job=>job.device===node.id))?'BUSY':null);
      return {inferenceReady:reason===null,inferenceReason:reason};
    }
    if(keys?.owns(path)){
      return keys.handle({req,res,path,token,get,post,requireScope,requireMethod,requireNoBody,json});
    }
    if(path===receiptPath){
      get('personal:run');
      permit('chat');
      const receipt=store.receipt(requestJobId(token.id,req.headers?.['idempotency-key']));
      if(!receipt) throw fail('NOT_FOUND');
      return json(200,receipt);
    }
    if(path==='/acm/v2/model-library'){
      if(req.method==='GET'){
        get('personal:read');
        const state=library?.list()??{enabled:false,configured:libraryConfigured,reason:libraryIssue??null,limits:libraryLimits,jobs:[]};
        const nodes=await backend.devices();
        const devices=nodes.filter(node=>node.privateModels).map(node=>({
          id:node.id,label:node.label,status:node.status,availableKiB:node.metrics?.availableKiB??null,...node.privateModels,
          models:node.models.filter(row=>row.managed).map(row=>({name:row.name,digest:row.digest,eligible:row.eligible,
            reason:row.reason,maxContext:row.maxContext,maxOutput:row.maxOutput})),
          installation:installations.get(node.id)?.view??null
        }));
        const jobs=state.jobs.map(job=>({...job,targets:job.state==='READY'?targets(nodes,job.size):[]}));
        recheck();
        return json(200,{...state,jobs,devices});
      }
      requireScope(token,'personal:read');
      const body=await post('personal:stop');
      if(!library) throw fail('MODEL_LIBRARY_UNAVAILABLE');
      if(body?.action==='plan'&&hasKeys(body,['action','name'])&&typeof body.name==='string'&&personalModelId.test(body.name)&&!body.name.includes('/')){
        let model;
        try{model=await catalog.resolve(body.name,{fresh:true});}catch{throw fail('CATALOG_UNAVAILABLE');}
        if(!model.installable||!Number.isSafeInteger(model.size)||model.size<1||model.size>library.list().limits.maxModelBytes)
          throw fail('MODEL_DOWNLOAD_CHANGED');
        const choices=targets(await backend.devices(),model.size);
        recheck();
        return json(200,{name:model.name,digest:model.digest,size:model.size,license:model.license,minimumVersion:model.minimumVersion,
          targets:choices});
      }
      if(body?.action==='start'&&hasKeys(body,['action','name','digest','maxBytes','confirmed'])&&body.confirmed===true)
        return json(202,await library.start(body,recheck));
      if(body?.action==='cancel'&&hasKeys(body,['action','digest'])) return json(202,library.cancel(body.digest));
      if(body?.action==='remove'&&hasKeys(body,['action','digest','confirmed'])&&body.confirmed===true)
        return json(200,library.remove(body.digest));
      if(['install','delete'].includes(body?.action)&&hasKeys(body,['action','device','digest','confirmed'])&&body.confirmed===true&&
        typeof body.device==='string'&&devicePattern.test(body.device)&&typeof body.digest==='string'&&/^[a-f0-9]{64}$/.test(body.digest)){
        if(stopping||!backend.changeModel) throw fail('MANAGED_MODELS_UNAVAILABLE');
        const device=(await backend.devices()).find(node=>node.id===body.device&&node.status==='ONLINE'&&node.privateModels);
        if(!device) throw fail('MANAGED_MODELS_UNAVAILABLE');
        recheck();
        const jobs=deviceWork();
        if(full(jobs)||jobs.some(job=>job.device===body.device)) throw fail('BUSY');
        const held=backend.hold?.();
        if(held) throw fail(held);
        if(body.action==='delete'){
          const task=backend.changeModel(body.device,'delete',body.digest);
          installations.set(body.device,{view:{digest:body.digest,state:'REMOVING'},task});
          try{return json(200,await task);}
          finally{installations.delete(body.device);}
        }
        const inventory=library.list();
        if(inventory.active) throw fail('BUSY');
        const row=inventory.jobs.find(job=>job.digest===body.digest&&job.state==='READY');
        if(!row) throw fail('MODEL_DOWNLOAD_CHANGED');
        const view={digest:body.digest,state:'INSTALLING'};
        const entry={view,task:library.install(body.digest,async (record,input,signal)=>{
          signal.throwIfAborted();
          return backend.changeModel(body.device,'install',body.digest,record,input);
        }).then(result=>{view.state=result.state;},cause=>{
          const error=publicError(cause);
          Object.assign(view,{state:'FAILED',code:error.code,message:error.message});
        }).finally(()=>{entry.task=null;})};
        installations.set(body.device,entry);
        return json(202,view);
      }
      throw fail('BAD_REQUEST');
    }
    if(keys&&path==='/v1/acm-connection'){
      get('personal:run');
      if(!keys.isApi(token)) throw fail('SCOPE_REQUIRED');
      const devices=await backend.devices();
      recheck();
      const permissions=keys.permissions(token);
      keys.record(token);
      return json(200,{status:'CONNECTED',permissions,...readiness(devices)});
    }
    if(path==='/acm/v2/devices'){
      get('personal:read');
      const devices=await (backend.resources?.()??backend.devices());
      recheck();
      const hold=backend.hold?.()??null;
      const jobs=deviceWork();
      return json(200,{devices,siteConfigured:backend.siteConfigured??(backend!==emptyBackend),
        browserStopAvailable:local&&!!requestStop,busy:full(jobs),concurrency:{active:jobs.length,limit},
        hold,...readiness(devices,hold,jobs),
        controlled:{status:'HOLD',reason:'H3 / H4 / H5 / CLEANUP'},
        modelChanges:{status:'READ_ONLY',reason:'共用 Ollama 模型庫。新增與移除須於設備維護時核對。'}});
    }
    if(path==='/acm/v2/browser-ticket'){
      requireScope(token,'personal:stop');
      requireMethod(req,res,'POST');
      requireNoBody(req);
      if(!requestStop||stopping) throw fail('NOT_FOUND');
      requireScope(token,'personal:read');
      const now=Date.now();
      for(const [id,row] of tickets) if(row.expires<=now) tickets.delete(id);
      if(tickets.size>=8) throw fail('BUSY');
      const ticket=randomBytes(32).toString('base64url');
      tickets.set(ticket,{authorization:req.headers.authorization,expires:now+45_000});
      return json(200,{ticket});
    }
    if(path==='/acm/v2/stop'){
      requireScope(token,'personal:stop');
      requireMethod(req,res,'POST');
      requireNoBody(req);
      if(!requestStop) throw fail('NOT_FOUND');
      if(deviceWork().length||stopping) throw fail('BUSY');
      stopping=true;
      res.setHeader('Connection','close');
      res.once('finish',requestStop);
      return json(200,{status:'STOPPING'});
    }
    if(path==='/acm/v2/activity'){
      get('personal:read');
      const jobs=[...active.values()].map(entry=>entry.activity);
      return json(200,{active:jobs[0]??null,jobs});
    }
    const cancel=cancelPath.exec(path);
    if(cancel){
      permit('chat');
      requireMethod(req,res,'POST');
      requireNoBody(req);
      const entry=[...active.values()].find(row=>row.activity.id===cancel[1]);
      if(!entry||entry.owner!==token.id&&!token.scopes.has('personal:read')) throw fail('NOT_FOUND');
      entry.activity.cancelRequested=true;
      entry.controller.abort(fail('JOB_CANCELLED'));
      return json(202,{id:cancel[1],status:'CANCEL_REQUESTED'});
    }
    if(list){
      if(req.method==='POST'&&list!=='tasks'){
        const dual=list==='comparisons';
        if(dual) requireScope(token,'personal:run');
        const body=await post('personal:read');
        if(!hasKeys(body,['title'])||!text(body.title,dual?140:160)) throw fail('BAD_REQUEST');
        if(dual&&limit!==2) throw fail('BUSY');
        return json(201,dual?store.createComparison(body.title.trim()):store.createThread(body.title.trim()));
      }
      get('personal:read');
      const rows=store[list](before,101);
      return json(200,{[list]:rows.slice(0,100),before:rows.length>100?rows[99].id:null});
    }
    if(path===catalogPath+'search'){
      const body=await post('personal:read');
      if(!hasKeys(body,['query','source'])||typeof body.query!=='string'||body.query.length>120||
        /[\u0000-\u001f\u007f]/.test(body.query)||!['all','ollama','huggingface'].includes(body.source)) throw fail('BAD_REQUEST');
      let result;
      try{result=await catalog.discover(body.query,{source:body.source});}
      catch(error){throw fail(error.status===400?'BAD_REQUEST':'CATALOG_UNAVAILABLE');}
      recheck();
      return json(200,result);
    }
    if(path===catalogPath+'detail'){
      const body=await post('personal:read');
      if(!hasKeys(body,['provider','name','version','quantization'])||!['ollama','huggingface'].includes(body.provider)||
        typeof body.name!=='string'||!body.name.trim()||body.name.length>160||
        [body.version,body.quantization].some(value=>value!==undefined&&(typeof value!=='string'||value.length>100)))
        throw fail('BAD_REQUEST');
      let model;
      try{model=await catalog.detail(body);}
      catch(error){throw fail(error.status===400?'BAD_REQUEST':error.status===404?'NOT_FOUND':'CATALOG_UNAVAILABLE');}
      const {name,version,revision,versions,minimumVersion,reason,quantizations,quantization,pullName,size,installable}=model;
      recheck();
      return json(200,{name,version,revision,versions,minimumVersion,reason,quantizations,quantization,pullName,size,installable});
    }
    if(path===catalogPath+'preflight'){
      const body=await post('personal:read');
      if(!hasKeys(body,['device','model','revision'])||typeof body.device!=='string'||!devicePattern.test(body.device)||
        typeof body.model!=='string'||!personalModelId.test(body.model)||
        (body.model.startsWith('hf.co/')?typeof body.revision!=='string'||!/^[0-9a-f]{40}$/.test(body.revision):body.revision!==undefined))
        throw fail('BAD_REQUEST');
      if(!(await backend.devices()).some(row=>row.id===body.device)) throw fail('NOT_FOUND');
      let model;
      try{model=await catalog.resolve(body.model,{fresh:true,revision:body.revision});}
      catch(error){throw fail(error.code==='CATALOG_NOT_FOUND'?'NOT_FOUND':error.status===400?'BAD_REQUEST':'CATALOG_UNAVAILABLE');}
      const device=(await backend.devices()).find(row=>row.id===body.device);
      if(!device) throw fail('NOT_FOUND');
      const size=Number.isSafeInteger(model.size)&&model.size>0?model.size:null;
      const libraryFailed=libraryConfigured&&!library;
      const privateEligible=device.privateModels&&model.installable&&size&&!model.name.includes('/')&&
        size<=(library?.list().limits??libraryLimits).maxModelBytes;
      const unavailable=libraryFailed&&privateEligible;
      const target=library&&privateEligible?targets([device],size)[0]:null;
      const shared=device.models.find(row=>row.name.toLowerCase()===model.name.toLowerCase());
      const managed=device.models.find(row=>row.name.toLowerCase()==='private/'+model.name.toLowerCase());
      const matches=row=>Boolean(row&&row.digest===model.digest&&row.size===size);
      const sharedInstalled=matches(shared),privateInstalled=matches(managed);
      const existing=target||unavailable?managed:shared;
      const installed=sharedInstalled||privateInstalled;
      const targetInstalled=target||unavailable?privateInstalled:sharedInstalled;
      const sampledAt=device.status==='ONLINE'&&Number.isSafeInteger(device.sampledAt)&&
        device.sampledAt<=Date.now()&&Date.now()-device.sampledAt<=15000?device.sampledAt:null;
      const availableKiB=sampledAt===null?null:device.metrics?.availableKiB??null;
      const diskKiB=target?Math.floor(target.diskAvailableBytes/1024):
        !unavailable&&sampledAt!==null&&!deviceWork().length?await backend.modelDisk?.(device.id)??null:null;
      const requiredRamKiB=target?.requiredKiB??(size===null?null:memoryFloorKiB(size,2048,0));
      const requiredDiskKiB=target?Math.ceil(target.diskRequiredBytes/1024):unavailable||size===null?null:2*Math.ceil(size/1024)+1024**2;
      const reasons=[];
      if(!model.installable||!size||!model.digest) reasons.push('模型來源、格式或內容尚待核對。');
      if(model.minimumVersion) reasons.push('請在設備維護時核對 Ollama 版本是否符合最低要求。');
      if(existing&&!targetInstalled) reasons.push('同名模型內容不同，保留目前模型。');
      if(!requiredRamKiB||availableKiB===null||availableKiB<requiredRamKiB) reasons.push('可用 RAM 不足或未知。');
      if(!unavailable&&!targetInstalled&&(!requiredDiskKiB||diskKiB===null||diskKiB<requiredDiskKiB)) reasons.push('模型庫所在磁區空間不足或未知。');
      if(target&&target.quotaRemainingBytes<size&&!targetInstalled) reasons.push('設備私人模型庫額度不足。');
      recheck();
      return json(200,{device:device.id,model:model.name,digest:model.digest??null,size,installed,license:model.license,
        minimumVersion:model.minimumVersion??null,sampledAt,availableKiB,requiredRamKiB,diskKiB,requiredDiskKiB,reasons,
        writeStatus:unavailable?'PRIVATE_LIBRARY_UNAVAILABLE':target?'PRIVATE_LIBRARY':'DEVICE_MAINTENANCE_REQUIRED',
        ...(libraryFailed?{libraryIssue:libraryIssue??'VALIDATION_FAILED'}:{}),
        ...(target||unavailable?{sharedInstalled,privateInstalled}:{}),
        ...(target?{quotaRemainingBytes:target.quotaRemainingBytes}:{})});
    }
    if(path==='/v1/models'){
      get('personal:run');
      permit('models');
      const devices=await backend.devices();
      const data=devices.flatMap(node=>onlineModels(node).map(row=>({
        id:node.id+'/'+row.name,object:'model',created:0,owned_by:'acm-personal-ollama',
        acm_context:row.maxContext,acm_max_output:row.maxOutput,acm_gpu:row.gpu??null
      })));
      const groups=new Map();
      for(const row of data){
        const name=row.id.slice(row.id.indexOf('/')+1);
        groups.set(name,[...(groups.get(name)??[]),row]);
      }
      for(const [name,choices] of groups)
        if(choices.length>1) data.push({id:'auto/'+name,object:'model',created:0,owned_by:'acm-personal-ollama',
          acm_context:Math.max(...choices.map(row=>row.acm_context)),
          acm_max_output:Math.max(...choices.map(row=>row.acm_max_output)),
          acm_gpu:(choices.find(row=>row.acm_gpu?.available)??choices.find(row=>row.acm_gpu))?.acm_gpu??null});
      recheck();
      keys?.record(token);
      return json(200,{object:'list',data,acm_readiness:readiness(devices),acm_extensions:{preflight:preflightPath,request_lookup:receiptPath},acm_limits:{
        requestBytes:personalBodyLimit,messageBytes:maximumApiTextBytes,messageCount:maximumApiMessages,
        contextWindows:contexts,contextEstimate:'utf8_bytes',contextBaseOverhead,contextMessageOverhead
      }});
    }
    if(match&&!match[2]){
      get('personal:read');
      const thread=store.thread(match[1],before);
      if(!thread) throw fail('NOT_FOUND');
      return json(200,thread);
    }
    const preflight=path===preflightPath;
    if(!match&&path!=='/v1/chat/completions'&&!preflight) throw fail('NOT_FOUND');
    const thread=match?.[1]??null;
    if(thread) requireScope(token,'personal:read');
    else permit('chat');
    const body=await post('personal:run');
    const requestKey=req.headers?.['idempotency-key'];
    const id=!thread&&!preflight&&requestKey!==undefined?requestJobId(token.id,requestKey):undefined;
    function rejectDuplicate(){
      if(!id||!store.receipt(id)) return;
      res.setHeader('X-ACM-Job-Id',id);
      res.setHeader('X-Should-Retry','false');
      throw fail('REQUEST_ALREADY_ACCEPTED');
    }
    rejectDuplicate();
    if(full(deviceWork())) throw fail('BUSY');
    const submitted=thread?null:readApiMessages(body?.messages);
    if(!hasKeys(body,[...params,...(thread?['device','model','content']:['model','messages'])]) ||
      ('stream' in body&&typeof body.stream!=='boolean') ||
      ('max_tokens' in body&&'max_completion_tokens' in body)) throw fail('BAD_REQUEST');
    const stream=body.stream??Boolean(thread);
    const includeUsage=body.stream_options?.include_usage??Boolean(thread);
    if('stream_options' in body&&(!stream||!hasKeys(body.stream_options,['include_usage'])||
      typeof body.stream_options.include_usage!=='boolean')) throw fail('BAD_REQUEST');
    const requestedProcessor=body.processor??'cpu';
    if(!['cpu','gpu','auto'].includes(requestedProcessor)) throw fail('BAD_REQUEST');
    const requestedTokens=body.max_tokens??body.max_completion_tokens;
    const temperature=body.temperature??.2,topP=body.top_p??.9;
    if(Number.isInteger(requestedTokens)&&requestedTokens>maximumOutput)
      throw fail('OUTPUT_LIMIT',{requestedOutputTokens:requestedTokens,maxOutputTokens:maximumOutput});
    if('context' in body&&!contexts.includes(body.context))
      throw fail('CONTEXT_UNSUPPORTED',{maxContextTokens:contexts.at(-1)});
    if(requestedTokens!==undefined&&(!Number.isInteger(requestedTokens)||requestedTokens<1)||
      !Number.isFinite(topP)||topP<=0||topP>1 ||
      !Number.isFinite(temperature)||temperature<0||temperature>1||
      typeof body.model!=='string') throw fail('BAD_REQUEST');
    const separator=body.model.indexOf('/');
    const [requestedDevice,model]=thread?[body.device,body.model]:separator<0?[]:
      [body.model.slice(0,separator),body.model.slice(separator+1)];
    if(typeof requestedDevice!=='string'||!devicePattern.test(requestedDevice)||
      typeof model!=='string'||!personalModelId.test(model)) throw fail('MODEL_UNAVAILABLE');
    if(thread){
      if(!store.hasThread(thread)) throw fail('NOT_FOUND');
      if(typeof body.content==='string'&&Buffer.byteLength(body.content)>maximumPromptBytes)
        throw fail('BODY_LIMIT',{reason:'message_size',limitBytes:maximumPromptBytes,receivedBytes:Buffer.byteLength(body.content)});
      if(!text(body.content,maximumPromptBytes)) throw fail('BAD_REQUEST');
    }
    const messages=thread?[{role:'user',content:body.content}]:submitted;
    const held=backend.hold?.();
    if(held) throw fail(held);
    const devices=await backend.devices({refreshGpu:requestedProcessor!=='cpu'});
    if(stopping||thread&&[...active.values()].some(entry=>entry.activity.thread===thread)) throw fail('BUSY');
    recheck();
    // 設備查詢會讓出事件迴圈。再查一次後直到寫入主鍵與用量交易前不可等待。
    rejectDuplicate();
    const heldAfterObservation=backend.hold?.();
    if(heldAfterObservation) throw fail(heldAfterObservation);
    const prior=thread?store.prior(thread):[],priorTurnCosts=[];
    for(let end=prior.length;end>=2;end-=2)
      priorTurnCosts.push(contextCost(prior.slice(end-2,end))-contextBaseOverhead);
    const {device,row,context,maxTokens,processor,retainedTurns:contextTurns}=placePersonal({
      device:requestedDevice,model,processor:requestedProcessor,context:body.context,maxTokens:requestedTokens,
      inputTokens:contextCost(messages),priorTurnCosts,
      devices,active:deviceWork(),limit,
      history:requestedDevice==='auto'||requestedProcessor==='auto'?store.tasks():[]
    });
    const parameters={context,maxTokens,temperature,topP,processor};
    if(contextTurns) messages.unshift(...prior.slice(-contextTurns*2));
    const estimatedInputTokens=contextCost(messages);
    if(estimatedInputTokens+maxTokens>context) throw fail('CONTEXT_LIMIT',{reason:'utf8_context_estimate',
      estimatedInputTokens,contextTokens:context,requestedOutputTokens:maxTokens,availableInputTokens:context-maxTokens});
    if(res.destroyed) return;
    // 用同一份解析、選擇與容量預算做預檢。這是當下的估算，不占用設備也不建立工作。
    if(preflight) return json(200,{reserved:false,model:device+'/'+model,device,processor,context,max_tokens:maxTokens,
      estimate:'utf8_bytes',estimated_input_tokens:estimatedInputTokens,
      remaining_input_tokens:context-maxTokens-estimatedInputTokens});
    const apiKey=keys?.isApi(token)?token.id:null;
    const job={...store.begin({id,thread,device,model,prompt:thread?body.content:null,parameters,apiKey}),model:device+'/'+model,
      source:'PERSONAL_OLLAMA',processor};
    const activity={id:job.id,thread,device,model,processor,startedAt:job.createdAt,fragments:0,resource:null,cancelRequested:false};
    const controller=new AbortController();
    const entry={owner:token.id,activity,controller};
    active.set(device,entry);
    const task=(async()=>{
      res.setHeader('X-ACM-Processor',processor);
      res.setHeader('X-ACM-Device',device);
      res.setHeader('X-ACM-Job-Id',job.id);
      if(!thread) res.setHeader('X-Should-Retry','false');
      res.setHeader('X-ACM-Context-Turns',String(contextTurns));
      res.setHeader('X-ACM-Available-Context-Turns',String(priorTurnCosts.length));
      res.setHeader('X-ACM-Context',String(context));
      res.setHeader('X-ACM-Max-Tokens',String(maxTokens));
      const sse=stream?createCompletionStream(res,job,'chat',includeUsage,2*1024*1024):null;
      if(sse) setStream(sse);
      let result,scheduled,pending='',highSurrogate='',previewBytes=2,overLimit=false;
      function flush(){
        if(scheduled) clearImmediate(scheduled);
        scheduled=null;
        const batch=pending;
        pending='';
        if(!batch||overLimit||res.destroyed||controller.signal.aborted) return;
        try{recheck();sse.delta(batch);}
        catch{res.destroy();}
      }
      function preview(fragment){
        activity.fragments++;
        if(!sse||overLimit||res.destroyed||controller.signal.aborted) return;
        // JSON 會跳脫控制字元。跨片段的代理對要合併後才計算與儲存相同的位元組數。
        const joined=highSurrogate+fragment;
        const last=joined.charCodeAt(joined.length-1);
        highSurrogate=last>=0xd800&&last<=0xdbff?joined.slice(-1):'';
        const content=highSurrogate?joined.slice(0,-1):joined;
        previewBytes+=Buffer.byteLength(JSON.stringify(content))-2;
        if(previewBytes>maximumStoredOutput){overLimit=true;pending='';return;}
        pending+=content;
        // 首個片段立即可見；同一次讀取到的後續片段可共用一次送出前的鑑權。
        if(activity.fragments===1||pending.length>=1024) flush();
        else if(!scheduled) scheduled=setImmediate(flush);
      }
      try {
        // 對話送出的暫定角色會帶回工作 ID，讓使用者在首個文字片段前也能停止。
        if(thread) sse?.start();
        result=await backend.generate({device,model,messages,digest:row.digest,...parameters,signal:controller.signal},
          preview,resource=>{activity.resource=resource;});
      } catch(error){
        const fault=publicError(error);
        const known=error?.held&&error.terminalUsage?{usage:error.terminalUsage}:null;
        store.finish(job.id,error?.held?'HOLD':'FAILED',null,known,fault.code,apiKey);
        throw fault;
      }finally{if(scheduled) clearImmediate(scheduled);}
      const {output,finishReason,...metrics}=result;
      const {usage}=metrics;
      if(controller.signal.aborted){
        store.finish(job.id,'FAILED',null,metrics,'JOB_CANCELLED',apiKey);
        throw fail('JOB_CANCELLED');
      }
      // 對話查詢與串流都有各自的大小上限。
      if(overLimit||typeof output!=='string'||Buffer.byteLength(JSON.stringify(output))>maximumStoredOutput){
        store.finish(job.id,'FAILED',null,usage?{usage}:null,'RESPONSE_LIMIT',apiKey);
        throw fail('RESPONSE_LIMIT');
      }
      if(sse){
        pending+=highSurrogate;
        if(!sse.matches(output,pending)){
          store.finish(job.id,'FAILED',null,metrics,'STREAM_MISMATCH',apiKey);
          throw fail('STREAM_MISMATCH');
        }
        flush();
      }
      store.finish(job.id,'SUCCEEDED',output,{finishReason,...metrics},null,apiKey);
      if(res.destroyed) return;
      recheck();
      const completed={...job,state:'SUCCEEDED',output,usage,finishReason,cleanup:{confirmed:true}};
      if(sse) sse.finish(completed);
      else json(200,complete(completed,'chat'));
    })();
    entry.task=task;
    try{await task;}finally{active.delete(device);}
  };
  return {owns,handle,
    redeem(ticket){
      const value=tickets.get(ticket);
      tickets.delete(ticket);
      if(!value||value.expires<=Date.now()||stopping) throw fail('UNAUTHENTICATED');
      return value.authorization;
    },
    async close(){stopping=true;tickets.clear();
      await Promise.allSettled([...active.values(),...installations.values()].map(entry=>entry.task));store.close();}
  };
}

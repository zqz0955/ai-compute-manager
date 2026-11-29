import {randomBytes} from 'node:crypto';
import {fail,publicError} from './api-error.mjs';
import {contexts,maximumOutput,maximumStoredOutput} from './personal-limits.mjs';
import {complete,createCompletionStream,hasKeys,readJson} from './inference-http.mjs';
import {placePersonal} from './personal-placement.mjs';

const threadPath=/^\/acm\/v2\/threads\/([0-9a-f-]{36})(\/turns)?$/;
const cancelPath=/^\/acm\/v2\/jobs\/([0-9a-f-]{36})\/cancel$/;
const devicePattern=/^[a-z][a-z0-9-]{0,23}$/;
const modelPattern=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const text=(value,bytes)=>typeof value==='string'&&value.isWellFormed()&&value.trim()&&Buffer.byteLength(value)<=bytes;
const contextCost=messages=>messages.reduce((sum,row)=>sum+Buffer.byteLength(row.content)+32,160);
const params=['processor','temperature','top_p','context','max_tokens','max_completion_tokens','stream','stream_options'];
const emptyBackend={
  devices:async()=>[],
  generate:async()=>{throw fail('PERSONAL_SITE_UNAVAILABLE');}
};

export function createPersonalApi({store,backend=emptyBackend,requestStop}){
  const active=new Map();
  const limit=backend.maxParallel??1;
  let stopping=false;
  const tickets=new Map();
  const owns=path=>path.startsWith('/acm/v2/')||path==='/v1/models'||path==='/v1/chat/completions';
  const handle=async({req,res,path,search,token,requireScope,requireMethod,requireNoBody,json,recheck,setStream})=>{
    const match=threadPath.exec(path);
    let before=null;
    if(search){
      const query=new URLSearchParams(search);
      before=query.get('before');
      if(!match||match[2]||query.size!==1||!before||!/^[0-9a-f-]{36}$/.test(before)) throw fail('BAD_REQUEST');
    }
    function get(scope) {
      requireScope(token,scope);
      requireMethod(req,res,'GET');
      requireNoBody(req);
    }
    const post=async scope=>{
      requireScope(token,scope);
      requireMethod(req,res,'POST');
      const body=await readJson(req);
      recheck();
      return body;
    };
    if(path==='/acm/v2/devices'){
      get('personal:read');
      return json(200,{devices:await backend.devices(),siteConfigured:backend!==emptyBackend,busy:active.size>=limit||stopping,concurrency:{active:active.size,limit},
        hold:backend.hold?.()??null,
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
      if(active.size||stopping) throw fail('BUSY');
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
      requireScope(token,'personal:run');
      requireMethod(req,res,'POST');
      requireNoBody(req);
      const entry=[...active.values()].find(row=>row.activity.id===cancel[1]);
      if(!entry||entry.owner!==token.id&&!token.scopes.has('personal:read')) throw fail('NOT_FOUND');
      entry.activity.cancelRequested=true;
      entry.controller.abort(fail('JOB_CANCELLED'));
      return json(202,{id:cancel[1],status:'CANCEL_REQUESTED'});
    }
    if(path==='/acm/v2/tasks'){
      get('personal:read');
      return json(200,{tasks:store.tasks()});
    }
    if(path==='/acm/v2/threads'){
      if(req.method==='POST'){
        const body=await post('personal:read');
        if(!hasKeys(body,['title'])||!text(body.title,160)) throw fail('BAD_REQUEST');
        return json(201,store.createThread(body.title.trim()));
      }
      get('personal:read');
      return json(200,{threads:store.threads()});
    }
    if(path==='/v1/models'){
      get('personal:run');
      const data=(await backend.devices()).filter(node=>node.status==='ONLINE').flatMap(node=>node.models.filter(row=>row.eligible).map(row=>({
        id:node.id+'/'+row.name,object:'model',created:0,owned_by:'acm-personal-ollama',
        acm_context:row.maxContext,acm_max_output:row.maxOutput,acm_gpu:row.gpu??null
      })));
      const groups=new Map();
      for(const row of data){
        const name=row.id.split('/')[1];
        groups.set(name,[...(groups.get(name)??[]),row]);
      }
      for(const [name,choices] of groups)
        if(choices.length>1) data.push({id:'auto/'+name,object:'model',created:0,owned_by:'acm-personal-ollama',
          acm_context:Math.max(...choices.map(row=>row.acm_context)),
          acm_max_output:Math.max(...choices.map(row=>row.acm_max_output))});
      return json(200,{object:'list',data});
    }
    if(match&&!match[2]){
      get('personal:read');
      const thread=store.thread(match[1],before);
      if(!thread) throw fail('NOT_FOUND');
      return json(200,thread);
    }
    if(!match&&path!=='/v1/chat/completions') throw fail('NOT_FOUND');
    const body=await post('personal:run');
    if(stopping||active.size>=limit) throw fail('BUSY');
    const thread=match?.[1]??null;
    if(thread) requireScope(token,'personal:read');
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
    if(requestedTokens!==undefined&&(!Number.isInteger(requestedTokens)||requestedTokens<1||requestedTokens>maximumOutput)||
      ('context' in body&&!contexts.includes(body.context)) ||
      !Number.isFinite(topP)||topP<=0||topP>1 ||
      !Number.isFinite(temperature)||temperature<0||temperature>1||
      typeof body.model!=='string') throw fail('BAD_REQUEST');
    const [requestedDevice,model,...extra]=thread?[body.device,body.model]:body.model.split('/');
    if(extra.length||typeof requestedDevice!=='string'||!devicePattern.test(requestedDevice)||
      typeof model!=='string'||!modelPattern.test(model)) throw fail('MODEL_UNAVAILABLE');
    const held=backend.hold?.();
    if(held) throw fail(held);
    const devices=await backend.devices();
    if(stopping||thread&&[...active.values()].some(entry=>entry.activity.thread===thread)) throw fail('BUSY');
    recheck();
    const {device,row,context,maxTokens,processor}=placePersonal({
      device:requestedDevice,model,processor:requestedProcessor,context:body.context,maxTokens:requestedTokens,
      devices,active:[...active.values()].map(entry=>entry.activity),limit,
      history:requestedDevice==='auto'?store.tasks():[]
    });
    const parameters={context,maxTokens,temperature,topP,processor};
    let messages,contextTurns=0;
    if(thread){
      if(!store.hasThread(thread)) throw fail('NOT_FOUND');
      if(!text(body.content,8192)) throw fail('BAD_REQUEST');
      messages=[{role:'user',content:body.content}];
      const prior=store.prior(thread);
      while(prior.length&&contextCost([...prior.slice(-2),...messages])+maxTokens<=context){
        messages.unshift(...prior.splice(-2));
        contextTurns++;
      }
    }else{
      messages=body.messages;
      if(!Array.isArray(messages)||!messages.length||messages.length>32||messages.at(-1)?.role!=='user'||
        messages.some(row=>!hasKeys(row,['role','content'])||!['system','user','assistant'].includes(row.role)||
          !text(row.content,8192))) throw fail('BAD_REQUEST');
    }
    if(contextCost(messages)+maxTokens>context) throw fail('CONTEXT_LIMIT');
    if(res.destroyed) return;

    const job={...store.begin({thread,device,model,prompt:thread?body.content:null,parameters}),model:device+'/'+model,
      source:'PERSONAL_OLLAMA',processor};
    const activity={id:job.id,thread,device,model,processor,startedAt:job.createdAt,fragments:0,resource:null,cancelRequested:false};
    const controller=new AbortController();
    const entry={owner:token.id,activity,controller};
    active.set(device,entry);
    const task=(async()=>{
      res.setHeader('X-ACM-Processor',processor);
      res.setHeader('X-ACM-Device',device);
      res.setHeader('X-ACM-Job-Id',job.id);
      res.setHeader('X-ACM-Context-Turns',String(contextTurns));
      res.setHeader('X-ACM-Context',String(context));
      const sse=stream?createCompletionStream(res,job,'chat',includeUsage,2*1024*1024):null;
      if(sse) setStream(sse);
      let canSend=true, result;
      try {
        result=await backend.generate({device,model,messages,digest:row.digest,...parameters,signal:controller.signal},fragment=>{
          activity.fragments++;
          if(!sse||res.destroyed||!canSend||controller.signal.aborted) return;
          try{recheck();sse.delta(fragment);}
          catch{canSend=false;res.destroy();}
        },resource=>{activity.resource=resource;});
      } catch(error){
        const fault=publicError(error);
        store.finish(job.id,error?.held?'HOLD':'FAILED',null,null,fault.code);
        throw fault;
      }
      const {output,usage,finishReason,...metrics}=result;
      if(controller.signal.aborted){
        store.finish(job.id,'FAILED',null,metrics,'JOB_CANCELLED');
        throw fail('JOB_CANCELLED');
      }
      // 對話查詢與串流都有各自的大小上限。
      if(typeof output!=='string'||Buffer.byteLength(JSON.stringify(output))>maximumStoredOutput){
        store.finish(job.id,'FAILED',null,null,'RESPONSE_LIMIT');
        throw fail('RESPONSE_LIMIT');
      }
      store.finish(job.id,'SUCCEEDED',output,{usage,finishReason,...metrics},null);
      if(res.destroyed||!canSend) return;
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
    async close(){stopping=true;tickets.clear();await Promise.allSettled([...active.values()].map(entry=>entry.task));store.close();}
  };
}

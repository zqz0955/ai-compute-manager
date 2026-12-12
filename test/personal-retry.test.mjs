import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {createHttpApp} from '../src/http-app.mjs';
import {createPersonalApi} from '../src/personal-api.mjs';
import {createPersonalKeys} from '../src/personal-keys.mjs';
import {openPersonalStore} from '../src/personal-store.mjs';
import {digest} from '../tools/files.mjs';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';

async function fixture(t,{library}={}){
  const dir=await createWorkspaceFixture('jcm-request-retry-',['personal.sqlite','personal.sqlite-journal']);
  const key=()=>randomBytes(32).toString('base64url');
  const credentials={owner:key(),first:key(),other:key()};
  let registry={version:1,tokens:Object.entries(credentials).map(([id,secret])=>({id,sha256:digest(secret),
    scopes:id==='owner'?['personal:read','personal:stop','personal:run']:['personal:run'],expiresAt:Date.now()+60000}))};
  let server,personal,base,store;
  const requestKey=randomUUID(),calls=[],audit=[];
  const body={model:'auto/sample',messages:[{role:'user',content:'private-input'}]};
  const backend={maxParallel:2,async devices(){
    return ['one','two'].map(id=>({id,status:'ONLINE',models:[{name:'sample',eligible:true,maxContext:4096,maxOutput:512}]}));
  },async generate(job,delta){
    calls.push(job.device);delta('private-');
    await backend.wait?.();
    delta('output');
    return {output:'private-output',usage:{prompt_tokens:3,completion_tokens:4,total_tokens:7},finishReason:'stop'};
  }};
  async function stop(){
    if(!server) return;
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    await personal.close();server=null;
  }
  async function open(){
    await stop();
    store=openPersonalStore(dir.root);
    const keys=createPersonalKeys({read:()=>registry,save:next=>{registry=next;}},store);
    personal=createPersonalApi({backend,keys,store,library});
    server=createHttpApp({controller:{},mode:'read-only',personal,tokens:()=>registry.tokens,audit:entry=>audit.push(entry)});
    server.listen(0,'127.0.0.1');await once(server,'listening');
    base='http://127.0.0.1:'+server.address().port;
  }
  async function request(path,content,who='first',id=requestKey,method=content?'POST':'GET'){
    return fetch(base+path,{method,headers:{authorization:'Bearer '+credentials[who],
      ...(id===null?{}:{'Idempotency-Key':id}),...(content?{'content-type':'application/json',origin:base}:{})},
      ...(content?{body:JSON.stringify(content)}:{})});
  }
  t.after(async()=>{await stop();await dir.clean();});
  await open();
  return {backend,calls,open,credentials,body,request,requestKey,audit,
    submit:(data=body,who,id)=>request('/v1/chat/completions',data,who,id),
    status:who=>request('/v1/acm-request',null,who),
    usage:()=>store.keyUsage().get('first'),
    records:()=>readFileSync(join(dir.root,'personal.sqlite'))};
}

test('相同請求識別只受理一次，重啟和輪替保留收據，不保存 API 原文',async t=>{
  const f=await fixture(t);
  const response=await f.submit();
  assert.equal(response.status,200);
  const id=response.headers.get('x-acm-job-id');
  assert.ok(id);
  const duplicate=await f.submit();
  assert.equal(duplicate.status,409);
  assert.equal(duplicate.headers.get('x-should-retry'),'false');
  assert.equal(duplicate.headers.get('x-acm-job-id'),id);
  assert.equal((await duplicate.json()).error.code,'REQUEST_ALREADY_ACCEPTED');
  await f.open();
  const receipt=await (await f.status()).json();
  assert.equal(receipt.id,id);assert.equal(receipt.state,'SUCCEEDED');
  assert.equal(receipt.usage.total_tokens,7);
  assert.equal((await f.submit({...f.body,stream:true})).status,409);
  assert.deepEqual(f.calls,['one']);
  assert.equal((await f.status('other')).status,404);
  assert.equal((await f.status('owner')).status,404);
  assert.equal((await f.submit(f.body,'other')).status,200);
  assert.notEqual((await (await f.status('other')).json()).id,id);
  const rotated=await f.request('/acm/v2/api-keys/first/rotate',{ttlHours:1},'owner',null);
  assert.equal(rotated.status,200);
  assert.equal((await f.status()).status,401);
  f.credentials.first=(await rotated.json()).secret;
  assert.equal((await (await f.status()).json()).id,id);
  assert.equal(f.usage().requests,1);assert.equal(f.usage().completed,1);
  assert.equal((await f.request('/acm/v2/api-keys/first/revoke',null,'owner',null,'POST')).status,200);
  assert.equal((await f.status()).status,401);
  for(const value of ['private-input','private-output',f.requestKey,f.credentials.first]){
    assert.ok(!JSON.stringify([f.audit,receipt]).includes(value));
    assert.ok(!f.records().includes(value));
  }
});

test('同時抵達 Auto 或串流已斷線，不會再次佔用另一設備；工作只由原 Key 取消',async t=>{
  const f=await fixture(t);
  const ready=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(()=>release.resolve());
  let checked=0;
  const devices=f.backend.devices;
  f.backend.devices=async()=>{
    if(++checked===2) ready.resolve();
    await ready.promise;
    return devices();
  };
  f.backend.wait=()=>release.promise;
  const send=()=>f.submit({...f.body,stream:true});
  const responses=await Promise.all([send(),send()]);
  try{
    assert.deepEqual(responses.map(row=>row.status).sort(),[200,409]);
    const accepted=responses.find(row=>row.status===200);
    await accepted.body.cancel();
    const {id,state}=await (await f.status()).json();
    assert.equal(state,'RUNNING');
    assert.equal(responses.find(row=>row.status===409).headers.get('x-acm-job-id'),id);
    const cancel='/acm/v2/jobs/'+id+'/cancel';
    for(const [who,expected] of [['other',404],['first',202]]){
      const reply=await fetch(new URL(cancel,accepted.url),{method:'POST',headers:{authorization:'Bearer '+f.credentials[who]}});
      assert.equal(reply.status,expected);
    }
  }finally{release.resolve();}
  await f.open();
  const receipt=await (await f.status()).json();
  assert.equal(receipt.state,'FAILED');assert.equal(receipt.error,'JOB_CANCELLED');
  assert.deepEqual(receipt.usage,{prompt_tokens:3,completion_tokens:4,total_tokens:7});
  assert.equal(receipt.usage.completion_tokens,f.usage().completionTokens);
  assert.equal(f.calls.length,1);assert.equal(f.usage().failed,1);
  assert.equal((await f.submit()).status,409);
});

test('引擎已完成但內容超限、串流不一致或事後核對失敗，收據與 Key 的可信用量相同',async t=>{
  const f=await fixture(t);
  const usage={prompt_tokens:3,completion_tokens:4,total_tokens:7};
  for(const [index,reason] of ['RESPONSE_LIMIT','STREAM_MISMATCH','UPSTREAM_RESOURCE_UNKNOWN'].entries()){
    const id=randomUUID();
    f.backend.generate=async (_job,delta)=>{
      if(index===2) throw Object.assign(Error('late'),{code:reason,status:503,held:true,terminalUsage:usage});
      if(index===1) delta('preview');
      return {output:index===0?'x'.repeat(50_000):'different',usage,finishReason:'stop'};
    };
    const response=await f.submit({...f.body,stream:index===1},'first',id);
    const text=await response.text();
    assert.ok(!text.includes('[DONE]'));
    const receipt=await (await f.request('/v1/acm-request',null,'first',id)).json();
    assert.equal(receipt.state,index===2?'HOLD':'FAILED');
    assert.equal(receipt.error,reason);
    assert.deepEqual(receipt.usage,usage);
    assert.equal(receipt.finishReason,null);
    assert.equal(f.usage().failed,index+1);
    assert.equal(f.usage().completionTokens,4*(index+1));
  }
});

test('安裝及移除期間先排除被占用設備，單槽拒絕且不記帳，雙槽 Auto 可使用另一台',async t=>{
  const digest='e'.repeat(64);
  const model={name:'private:sample',digest,state:'READY'};
  const library={list:()=>({jobs:[model]}),install:(_digest,send)=>send(model,[],new AbortController().signal)};
  const f=await fixture(t,{library});
  const route='/acm/v2/model-library';
  const devices=f.backend.devices;
  f.backend.devices=async()=>(await devices()).map(row=>({...row,privateModels:{}}));
  for(const [action,limit] of [['install',2],['delete',1]]){
    f.backend.maxParallel=limit;
    await f.open();
    const started=Promise.withResolvers(),finish=Promise.withResolvers();
    f.backend.changeModel=async()=>{started.resolve();return finish.promise;};
    const change=f.request(route,{action,device:'one',digest,confirmed:true},'owner',null);
    await Promise.race([started.promise,change.then(res=>assert.equal(res.status,202))]);
    try{
      const explicit={...f.body,model:'one/sample'};
      const status=await (await f.request('/v1/acm-connection')).json();
      assert.equal(status.inferenceReady,limit===2);
      const before=f.usage().requests;
      assert.equal((await f.request('/v1/acm-preflight',explicit)).status,429);
      assert.equal((await f.submit(explicit)).status,429);
      assert.equal((await f.status()).status,404);
      assert.equal(f.usage().requests,before);
      const plan=await f.request('/v1/acm-preflight',f.body);
      if(limit===2){
        assert.equal((await plan.json()).device,'two');
        assert.equal((await f.submit(f.body,'first',randomUUID())).status,200);
        assert.deepEqual(f.calls,['two']);
      }else{
        assert.equal(status.inferenceReason,'BUSY');
        assert.equal(plan.status,429);
        assert.equal((await f.submit()).status,429);
        assert.equal(f.usage().requests,before);
      }
    }finally{
      finish.resolve({state:action==='install'?'INSTALLED':'REMOVED',digest});
      const ack=await change;
      assert.equal(ack.status,action==='install'?202:200);
    }
    assert.equal((await f.request('/v1/acm-preflight',{...f.body,model:'one/sample'})).status,200);
  }
});

test('查無收據與格式錯誤不派送、不計推論用量，同一識別在受理前可修正',async t=>{
  const f=await fixture(t);
  assert.equal((await f.status()).status,404);
  assert.equal((await f.request('/v1/acm-request',null,'first',null)).status,400);
  for(const id of ['','bad key','x'.repeat(97)]) assert.equal((await f.submit(f.body,'first',id)).status,400);
  assert.equal((await f.submit({...f.body,messages:[]})).status,400);
  assert.equal(f.usage(),undefined);assert.equal(f.calls.length,0);
  assert.equal((await f.submit()).status,200);
  assert.equal((await f.submit(f.body,'first',null)).status,200);
  assert.equal(f.calls.length,2);
});

test('設備盤點期間出現 HOLD，預檢和工作都必須停止，清單與連線測試一致',async t=>{
  const f=await fixture(t);
  let held=false;
  f.backend.hold=()=>held?'PERSONAL_PENDING_HOLD':null;
  const devices=f.backend.devices;
  f.backend.devices=async()=>{const values=await devices();held=true;return values;};
  for(const path of ['/v1/acm-preflight','/v1/chat/completions']){
    held=false;
    const reply=await f.request(path,f.body);
    assert.equal((await reply.json()).error?.code,'PERSONAL_PENDING_HOLD');
  }
  assert.equal(f.usage(),undefined);
  assert.equal((await f.status()).status,404);
  assert.deepEqual(f.calls,[]);
  for(const path of ['/acm/v2/devices','/v1/acm-connection','/v1/models']){
    const reply=await f.request(path,null,path==='/acm/v2/devices'?'owner':'first');
    const view=await reply.json();
    const readiness=path==='/v1/models'?view.acm_readiness:view;
    assert.equal(readiness.inferenceReady,false,path);
    assert.equal(readiness.inferenceReason,'PERSONAL_PENDING_HOLD',path);
  }
});

test('預檢與派送共用預算、Auto 選擇及完整輸入檢查，不預約、不記帳、不放寬 HOLD',async t=>{
  const f=await fixture(t);
  const preflight='/v1/acm-preflight';
  const body={...f.body,processor:'auto',max_completion_tokens:128};
  const check=await f.request(preflight,body);
  assert.equal(check.status,200);assert.equal(check.headers.get('x-acm-job-id'),null);
  const plan=await check.json();
  assert.equal(plan.reserved,false);assert.equal(plan.model,'one/sample');
  assert.equal(plan.context,4096);assert.equal(plan.max_tokens,128);
  assert.equal(plan.estimated_input_tokens,160+32+Buffer.byteLength('private-input'));
  assert.equal(plan.remaining_input_tokens,4096-128-plan.estimated_input_tokens);
  assert.equal(f.usage(),undefined);assert.equal(f.calls.length,0);
  assert.equal((await f.status()).status,404);
  for(const size of [90000,131073]){
    const input={...body,messages:[{role:'user',content:'a'.repeat(size)}]};
    const predicted=await f.request(preflight,input),actual=await f.submit(input);
    assert.equal(predicted.status,size===90000?400:413);
    assert.deepEqual((await predicted.json()).error,(await actual.json()).error);
  }
  f.backend.hold=()=>'PERSONAL_PENDING_HOLD';
  assert.equal((await (await f.request(preflight,body)).json()).error.code,'PERSONAL_PENDING_HOLD');
  assert.equal(f.usage(),undefined);assert.equal(f.calls.length,0);
  delete f.backend.hold;
  const response=await f.submit(body);
  assert.equal(response.status,200);
  for(const field of ['device','processor','context','max_tokens'])
    assert.equal(response.headers.get('x-acm-'+field.replace('_','-')),String(plan[field]));
  assert.equal(f.calls.length,1);assert.equal(f.usage().requests,1);
});

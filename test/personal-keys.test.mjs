import assert from 'node:assert/strict';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {startService} from '../server.mjs';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';
import test from 'node:test';
import {createHttpApp} from '../src/http-app.mjs';
import {createPersonalApi} from '../src/personal-api.mjs';
import {createPersonalKeys} from '../src/personal-keys.mjs';
import {openPersonalStore} from '../src/personal-store.mjs';
import {digest} from '../tools/files.mjs';
import {checkOpenAiClient} from '../tools/fixtures/openai-client.mjs';

test('工作終態與 Key 用量一起提交，失敗可重試且不會重複計數',async t=>{
  const fixture=await createWorkspaceFixture('jcm-usage-transaction-',['personal.sqlite','personal.sqlite-journal']);
  const store=openPersonalStore(fixture.root);
  t.after(async()=>{store.close();await fixture.clean();});
  const apiKey='client',job=store.begin({thread:null,device:'node',model:'sample',prompt:null,apiKey});
  const finish=usage=>store.finish(job.id,'SUCCEEDED','answer',{},null,apiKey,usage);
  assert.throws(()=>finish({prompt_tokens:'invalid'}));
  assert.equal(store.tasks()[0].state,'RUNNING');
  assert.equal(store.keyUsage().get(apiKey).completed,0);
  const usage={prompt_tokens:7,completion_tokens:3};
  finish(usage);
  assert.throws(()=>finish(usage),/PERSONAL_STORAGE_INVALID/);
  const row=store.keyUsage().get(apiKey);
  assert.deepEqual([store.tasks()[0].state,row.requests,row.completed,row.promptTokens,row.completionTokens],
    ['SUCCEEDED',1,1,7,3]);
});

test('工作區線上簽發、最小權限、用量、輪替與撤銷共用最新登錄',async t=>{
  const owner='w'.repeat(43);
  const former='p'.repeat(43);
  const expiry=Date.now()+36e5;
  let registry={version:1,tokens:[
    {id:'owner',sha256:digest(owner),scopes:['personal:read','personal:run','personal:stop'],expiresAt:expiry},
    {id:'legacy:api',sha256:digest(former),scopes:['personal:run'],expiresAt:expiry}
  ]};
  const fixture=await createWorkspaceFixture('jcm-key-usage-',['personal.sqlite','personal.sqlite-journal']);
  const store=openPersonalStore(fixture.root);
  t.after(async()=>{store.close();await fixture.clean();});
  const keys=createPersonalKeys({read:()=>registry,save:next=>{registry=structuredClone(next);}},store);
  const devices=async()=>[{id:'nx',status:'ONLINE',models:[{name:'sample',eligible:true,maxContext:4096,maxOutput:512}]}];
  const backend={devices,generate:async(_job,delta)=>{
    delta('answer');
    return {output:'answer',usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10},finishReason:'stop'};
  }};
  const personal=createPersonalApi({store,backend,keys});
  const server=createHttpApp({controller:{},mode:'read-only',tokens:()=>registry.tokens,personal});
  server.listen(0,'127.0.0.1');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port;
  function call(path,token=owner,method='GET',body){
    return fetch(url+path,{method,headers:{authorization:'Bearer '+token,
      ...(method==='POST'?{origin:url}:{}),...(body===undefined?{}:{'content-type':'application/json'})},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
  }
  const root='/acm/v2/api-keys', completion='/v1/chat/completions';
  const sample={model:'nx/sample',messages:[{role:'user',content:'test'}]};
  assert.equal((await call(root,former)).status,403);
  assert.equal((await call(root,owner,'POST',{name:'bad',ttlHours:1,permissions:['personal:stop']})).status,400);
  const created=await call(root,owner,'POST',{name:'Model inventory',ttlHours:1,permissions:['models']});
  assert.equal(created.status,201);
  assert.equal(created.headers.get('cache-control'),'no-store');
  const view=await created.json();
  const secret=view.secret;
  assert.match(secret,/^[A-Za-z0-9_-]{43}$/);
  assert.equal(view.masked,'••••'+secret.slice(-4));
  assert.ok(!JSON.stringify(registry).includes(secret));
  assert.equal((await call('/v1/models',secret)).status,200);
  assert.equal((await call(completion,secret,'POST',sample)).status,403);
  assert.equal((await call('/v1/acm-request',secret)).status,403);
  assert.equal((await call('/v1/acm-preflight',secret,'POST',sample)).status,403);
  for(const route of ['/acm/v2/threads','/acm/v2/devices',root]) assert.equal((await call(route,secret)).status,403);
  assert.equal((await call('/acm/v2/stop',secret,'POST')).status,403);
  const connected=await (await call('/v1/acm-connection',secret)).json();
  assert.deepEqual(connected.permissions,['models']);
  assert.equal(connected.inferenceReady,false);
  assert.equal(connected.inferenceReason,'SCOPE_REQUIRED');
  const listed=await (await call(root)).json();
  assert.ok(!JSON.stringify(listed).includes(secret));
  const row=listed.keys.find(key=>key.id===view.id);
  assert.equal(row.requests,2);
  assert.ok(row.lastUsedAt>=row.createdAt);
  assert.equal(listed.keys.find(key=>key.id==='legacy:api').createdAt,null);
  const chatKey=await (await call(root,owner,'POST',{name:'Chat',ttlHours:2,permissions:['chat']})).json();
  assert.equal((await call('/v1/models',chatKey.secret)).status,403);
  const reply=await call(completion,chatKey.secret,'POST',sample);
  assert.equal(reply.status,200);
  assert.equal((await reply.json()).usage.total_tokens,10);
  const usage=(await (await call(root)).json()).keys.find(key=>key.id===chatKey.id);
  assert.deepEqual([usage.requests,usage.completed,usage.promptTokens,usage.completionTokens],[1,1,7,3]);
  if(process.env.ACM_RC2_SDK==='1'){
    const receipt=await checkOpenAiClient({base:url,reader:chatKey.secret,runner:former,model:'nx/sample'});
    assert.deepEqual(receipt.cases,['models','json','chat-sse','preflight','receipt','scope']);
    t.diagnostic(JSON.stringify(receipt));
  }

  const replacement=await call(root+'/'+view.id+'/rotate',owner,'POST',{ttlHours:4});
  assert.equal(replacement.status,200);
  const next=await replacement.json();
  assert.notEqual(next.secret,secret);
  assert.equal((await call('/v1/models',secret)).status,401);
  assert.equal((await call('/v1/models',next.secret)).status,200);
  assert.equal((await call(completion,next.secret,'POST',sample)).status,403);
  assert.equal((await call(root+'/'+view.id+'/revoke',owner,'POST')).status,200);
  assert.equal((await call('/v1/models',next.secret)).status,401);
  assert.equal((await call(root+'/legacy:api/revoke',owner,'POST')).status,200);
  assert.equal((await call('/v1/models',former)).status,401);
  assert.equal((await call(root,owner)).status,200);
  const retired=Array.from({length:255},(_,i)=>'retired-'+i);
  const keyRecord=registry.apiKeys.find(key=>key.id===view.id);
  registry={...registry,apiKeys:[...retired.map(id=>({...keyRecord,id})),
    registry.apiKeys.find(key=>key.id===chatKey.id)],revokedIds:[...registry.revokedIds,...retired]};
  const remaining=await call(root,owner,'POST',{name:'At history limit',ttlHours:1,permissions:['models']});
  assert.equal(remaining.status,201);
  assert.equal(registry.apiKeys.length,256);
  assert.ok(!registry.apiKeys.some(row=>row.id===retired[0]));
  assert.ok(registry.revokedIds.includes(retired[0]));
  assert.equal((await call(completion,chatKey.secret,'POST',sample)).status,200);
});

test('線上登錄在實際安裝持久化，程序重啟保留 Key，外部同值換檔仍拒絕',async t=>{
  const files=['config.json','tokens.json','tokens-replaced.json','install-manifest.json','storage-seal.json','maintenance.lock',
    ...['controller','telemetry','personal'].flatMap(name=>['','-wal','-shm','-journal'].map(suffix=>join('data',name+'.sqlite'+suffix)))].map(path=>join('install',path));
  const fixture=await createWorkspaceFixture('jcm-api-keys-',files);
  const install=join(fixture.root,'install');
  let service;
  t.after(async()=>{await service?.close();await fixture.clean();});
  const cmd=(...args)=>JSON.parse(execFileSync(process.execPath,['tools/rc.mjs',...args],{
    encoding:'utf8',windowsHide:true,timeout:30_000
  }));
  cmd('setup',install,'--personal','--port=0');
  await fixture.recordDirectory(install);
  await fixture.recordDirectory(join(install,'data'));
  const config=join(install,'config.json'),registry=join(install,'tokens.json');
  assert.equal(JSON.parse(readFileSync(config,'utf8')).port,0);
  const operator=cmd('token','issue',install,'operator','personal:read,personal:run,personal:stop').token;
  const audit=[];
  const start=()=>startService(config,{audit:row=>audit.push(row)});
  service=await start();
  assert.equal(service.info.workspace,'http://127.0.0.1:'+service.info.port+'/personal');
  assert.equal((await fetch(service.info.workspace)).status,200);
  const call=(path,key=operator,method='GET',body)=>fetch('http://127.0.0.1:'+service.info.port+path,{
    method,headers:{authorization:'Bearer '+key,...(body?{'content-type':'application/json'}:{})},
    ...(body?{body:JSON.stringify(body)}:{})
  });
  const root='/acm/v2/api-keys';
  const creation=await call(root,operator,'POST',{name:'Live scope',ttlHours:1,permissions:['models']});
  assert.equal(creation.status,201);
  const {id,secret}=await creation.json();
  const pinned=readFileSync(registry);
  assert.equal((await call('/v1/models',secret)).status,200);
  assert.deepEqual(readFileSync(registry),pinned);
  assert.ok(!readFileSync(registry,'utf8').includes(secret));
  await service.close();
  // 模擬從 Stable 冷升級：憑證內的基數只讀，增量保留在個人資料庫。
  const legacy=JSON.parse(pinned);
  const old=legacy.apiKeys.find(row=>row.id===id);
  Object.assign(old,{requests:11,completed:3,promptTokens:17,lastUsedAt:old.createdAt});
  writeFileSync(registry,JSON.stringify(legacy));
  service=await start();
  const after=(await (await call(root)).json()).keys.find(key=>key.id===id);
  assert.deepEqual([after.requests,after.completed,after.promptTokens],[12,3,17]);
  assert.deepEqual(after.permissions,['models']);
  assert.equal((await call('/v1/models',secret)).status,200);
  const rotated=await (await call(root+'/'+id+'/rotate',operator,'POST',{ttlHours:1})).json();
  assert.equal(rotated.requests,13);
  assert.equal(JSON.parse(readFileSync(registry)).apiKeys.find(row=>row.id===id).requests,11);
  assert.equal((await call('/v1/models',secret)).status,401);
  assert.equal((await call('/v1/models',rotated.secret)).status,200);
  const moved=join(install,'tokens-replaced.json');
  renameSync(registry,moved);
  writeFileSync(registry,readFileSync(moved),{mode:0o600});
  assert.equal((await call(root)).status,503);
  assert.ok(!JSON.stringify(audit).includes(secret));
});

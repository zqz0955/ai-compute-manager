import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer,request as httpRequest} from 'node:http';
import {execFile} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pinPath} from '../tools/lock.mjs';
import {createPersonalReservations} from '../src/personal-reservations.mjs';
import {fail} from '../src/api-error.mjs';
import test from 'node:test';
import {createHttpApp} from '../src/http-app.mjs';
import {createPersonalApi} from '../src/personal-api.mjs';
import {inspectPersonalDatabase,openPersonalStore} from '../src/personal-store.mjs';
import {openSshBackend} from '../src/personal-ssh.mjs';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';
import {digest} from '../tools/files.mjs';
import {validateConfig} from '../tools/config.mjs';

test('私人 HTTPS 保留來源、鑑權與本機維護入口的限制',async t=>{
  const privateWorkspaceOrigin='https://workspace.example.test:8443';
  const host=new URL(privateWorkspaceOrigin).host;
  const base={version:1,mode:'read-only',port:8793,nodes:[],dataDir:'./data',tokenFile:'./tokens.json',maxConcurrent:2,personal:true};
  assert.equal(validateConfig({...base,privateWorkspaceOrigin}).privateWorkspaceOrigin,privateWorkspaceOrigin);
  for(const value of ['http://workspace.example.test',privateWorkspaceOrigin+'/personal','https://user@workspace.example.test','*']){
    assert.throws(()=>validateConfig({...base,privateWorkspaceOrigin:value}),/INVALID_PRIVATE_WORKSPACE_ORIGIN/);
  }
  assert.throws(()=>validateConfig({...base,personal:undefined,privateWorkspaceOrigin}),/INVALID_INSTALLATION_CONFIG/);
  const secret='a'.repeat(43);
  const token={id:'private-reader',sha256:digest(secret),scopes:['personal:read','manage:read'],expiresAt:Date.now()+60000};
  const controller={nodes:()=>[],models:()=>[],snapshot:()=>({nodes:[],jobs:[],locks:[],events:[]})};
  const personal={owns:path=>path==='/acm/v2/threads',handle({token,requireScope,json}){
    requireScope(token,'personal:read');
    json(200,{threads:[]});
  }};
  const server=createHttpApp({controller,mode:'read-only',personal,tokens:[token],privateWorkspaceOrigin,telemetry:{history:()=>[]}});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const port=server.address().port;
  const call=(path,headers={},method='GET')=>new Promise((resolve,reject)=>{
    const req=httpRequest({host:'127.0.0.1',port,path,headers,method},res=>{res.resume();res.once('end',()=>resolve(res.statusCode));});
    req.once('error',reject);
    req.end();
  });
  const remote={host,origin:privateWorkspaceOrigin,'sec-fetch-site':'same-origin'};
  const authorized={...remote,authorization:'Bearer '+secret};
  assert.equal(await call('/personal',remote),200);
  assert.equal(await call('/personal'),200);
  assert.equal(await call('/personal',{host:'unverified.example.test','x-forwarded-host':host}),403);
  assert.equal(await call('/personal',{...remote,origin:'http://'+host}),403);
  assert.equal(await call('/personal',{...remote,'sec-fetch-site':'cross-site'}),403);
  assert.equal(await call('/acm/v2/threads',remote),401);
  assert.equal(await call('/acm/v2/threads',authorized),200);
  assert.equal(await call('/acm/v1/health',authorized),200);
  for(const path of ['/acm/v2/local-session','/acm/v2/browser-ticket','/acm/v2/stop','/acm/v1/telemetry/snapshot']){
    assert.equal(await call(path,authorized,'POST'),404);
  }
});

test('Linux 監控設定持續拒絕派送，常駐設定要求獨立身分並保留待清場標記',
  {skip:process.platform!=='linux'},async t=>{
    const fixture=await createWorkspaceFixture('jcm-resident-',['pending.json']);
    t.after(()=>fixture.clean());
    const file=async(name,contents)=>{
      const path=await fixture.createFile(name,contents);
      await chmod(path,0o600);
      return path;
    };
    const key=await file('nx.key','native site fixture');
    const knownHosts=await file('known_hosts','no live authentication in this test');
    const common={sshSha256:digest(readFileSync('/usr/bin/ssh')),knownHosts,knownSha256:digest(readFileSync(knownHosts))};
    const model='fixture-cpu', modelDigest='a'.repeat(64);
    const fixtureIp=last=>[192,168,0,last].join('.');
    const node={id:'nx',name:'fixture NX',ip:fixtureIp(12),user:'fixture',ollamaHost:'127.0.0.1',
      memoryKiB:8388608,models:{[model]:modelDigest},machineSha256:'b'.repeat(64)};
    const site=async(name,value)=>openSshBackend(await file(name,JSON.stringify(value)));
    const previous=await site('monitoring.json',{version:2,...common,key,nodes:[node]});
    await assert.rejects(previous.generate({device:'nx',model}),{code:'LINUX_PERSONAL_CUTOVER_REQUIRED'});
    const resident={version:3,...common,pending:join(fixture.root,'pending.json')};
    const worker={...node,key,revocationSha256:'c'.repeat(64)};
    await assert.rejects(site('missing-authority.json',{...resident,nodes:[{...node,key}]}),{code:'PERSONAL_SITE_UNAVAILABLE'});
    await assert.rejects(site('shared-key.json',{...resident,nodes:[worker,
      {...worker,id:'nano',ip:fixtureIp(13),machineSha256:'d'.repeat(64)}]}),{code:'PERSONAL_SITE_UNAVAILABLE'});
    const nano={...worker,id:'nano',ip:fixtureIp(13),ollamaHost:fixtureIp(13),machineSha256:'d'.repeat(64)};
    assert.equal((await site('nano-private.json',{...resident,nodes:[nano]})).hold(),null);
    await assert.rejects(site('other-address.json',{...resident,nodes:[{...nano,ollamaHost:fixtureIp(14)}]}),
      {code:'PERSONAL_SITE_UNAVAILABLE'});
    const cpu=await site('resident.json',{...resident,nodes:[worker]});
    assert.equal(cpu.hold(),null);
    await assert.rejects(cpu.generate({device:'nx',model,processor:'gpu'}),{code:'GPU_OFFLOAD_UNVERIFIED'});
    await file('pending.json','{}');
    await assert.rejects(cpu.generate({device:'nx',model}),{code:'PERSONAL_PENDING_HOLD'});
  });

test('個人 API 限定核對權限，使用真實回覆契約，保存多輪工作及正確回報模型資格',async t=>{
  const fixture=await createWorkspaceFixture('jcm-personal-', ['personal.sqlite','personal.sqlite-journal']);
  let server,personal;
  const waiters=new Map();
  t.after(async()=>{
    for(const item of waiters.values()) item.resolve();
    if(server?.listening) await new Promise(resolve=>server.close(resolve));
    await personal?.close();
    await fixture.clean();
  });
  const store=openPersonalStore(fixture.root);
  const calls=[];
  let paired=false,nanoFirst=false,gpuReason=null;
  const backend={
    maxParallel:2,
    async modelDisk(){return 9*1024**2;},
    async devices(){
      const model={name:'demo:2b',eligible:true,maxContext:8192,maxOutput:1024};
      const gpu=gpuReason?{available:false,maxContext:null,maxOutput:null,reason:gpuReason}:{available:true,maxContext:4096,maxOutput:512};
      const nx={id:'nx',label:'NX',status:'ONLINE',sampledAt:Date.now(),models:[{...model,gpu}]};
      const nano={id:'nano-a',status:'ONLINE',models:[{...model,maxContext:4096,maxOutput:512},
        {...model,name:'org/demo:2b',maxContext:4096,maxOutput:512}]};
      if(!paired) return [nx];
      return nanoFirst?[nano,nx]:[nx,nano];
    },
    async generate(job,delta){
      calls.push(job);
      delta('測試');
      if(job.messages.at(-1).content==='並行'){
        const done=Promise.withResolvers();
        waiters.set(job.device,{...done,signal:job.signal});
        await done.promise;
        delta('後續');
      }
      if(job.messages.at(-1).content==='hold')
        throw Object.assign(fail('UPSTREAM_RESOURCE_UNKNOWN'),{held:true});
      return {output:job.messages.at(-1).content==='並行'?'測試後續':'測試',finishReason:'stop',usage:{prompt_tokens:12,completion_tokens:2,total_tokens:14},tokensPerSecond:2};
    }
  };
  const catalog={
    async discover(query){if(query.startsWith('https:')) throw Object.assign(Error('invalid'),{status:400});
      assert.equal(query,'輕量模型');return {models:[],sources:[]};},
    async detail({provider,name,version}){assert.equal(provider,'huggingface');assert.equal(name,'org/demo-gguf');
      return {name,revision:version,quantizations:['Q4_K_M'],pullName:'hf.co/org/demo-gguf:Q4_K_M',installable:true,
        internalProviderBody:'omitted'};},
    async resolve(name,options){assert.equal(name,'demo:2b');assert.equal(options.fresh,true);
      return {name,size:1024**3,digest:'d'.repeat(64),license:'Apache-2.0',installable:true};}
  };
  personal=createPersonalApi({store,backend,catalog});
  const auth=(id,scopes)=>({id,sha256:digest(id.repeat(43)),scopes,expiresAt:Date.now()+60_000});
  server=createHttpApp({controller:{},mode:'read-only',personal,tokens:[
    auth('u',['personal:run','personal:read']),auth('v',['manage:read']),auth('w',['personal:run']),auth('x',['personal:run'])
  ]});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');

  const base='http://127.0.0.1:'+server.address().port;
  const request=(path,id='u',body,method=body===undefined?'GET':'POST')=>fetch(base+path,{method,headers:{
    authorization:'Bearer '+id.repeat(43),...(body===undefined?{}:{'content-type':'application/json'})
  },...(body===undefined?{}:{body:JSON.stringify(body)})});
  const models=await request('/v1/models');
  assert.deepEqual((await models.json()).data.map(row=>row.id),['nx/demo:2b']);
  assert.equal((await request('/v1/models','v')).status,403);
  assert.equal((await request('/acm/v2/threads','w')).status,403);
  const catalogBase='/acm/v2/model-catalog/';
  assert.equal((await request(catalogBase+'search','w',{query:'輕量模型',source:'all'})).status,403);
  assert.equal((await request(catalogBase+'search','u',{query:'輕量模型',source:'all'})).status,200);
  assert.equal((await request(catalogBase+'search','u',{query:'https://example.test/',source:'ollama'})).status,400);
  const detail=await (await request(catalogBase+'detail','u',{provider:'huggingface',name:'org/demo-gguf',version:'c'.repeat(40)})).json();
  assert.deepEqual(detail.quantizations,['Q4_K_M']);
  assert.equal(detail.internalProviderBody,undefined);
  assert.equal((await request(catalogBase+'preflight','u',{device:'nx',model:['demo:2b']})).status,400);
  const plan=await (await request(catalogBase+'preflight','u',{device:'nx',model:'demo:2b'})).json();
  assert.equal(plan.writeStatus,'DEVICE_MAINTENANCE_REQUIRED');
  assert.equal(plan.diskKiB,9*1024**2);
  assert.ok(Number.isSafeInteger(plan.sampledAt));
  assert.equal(plan.requiredDiskKiB,3*1024**2);
  assert.ok(plan.reasons.some(reason=>reason.includes('RAM')));
  const thread=(await (await request('/acm/v2/threads','u',{title:'測試對話'})).json()).id;
  const path='/acm/v2/threads/'+thread+'/turns';
  const first=await request(path,'u',{device:'nx',model:'demo:2b',content:'第一題'});
  const sse=await first.text();
  assert.match(sse,/測試/);
  assert.match(sse,/\[DONE\]/);
  const second=await request(path,'u',{device:'nx',model:'demo:2b',content:'第二題',stream:false});
  assert.equal((await second.json()).choices[0].message.content,'測試');
  assert.deepEqual(calls[1].messages.map(row=>row.content),['第一題','測試','第二題']);
  const threadView=await (await request('/acm/v2/threads/'+thread)).json();
  assert.deepEqual(threadView.turns.map(row=>row.state),['SUCCEEDED','SUCCEEDED']);
  const api=await request('/v1/chat/completions','w',{model:'nx/demo:2b',messages:[{role:'user',content:'hello'}]});
  const actual=await api.json();
  assert.equal(actual.acm_source,'PERSONAL_OLLAMA');
  assert.equal(actual.usage.total_tokens,14);
  assert.equal((await request('/v1/chat/completions','w',{model:'demo:2b',messages:[{role:'user',content:'hello'}]})).status,404);
  const long=await request(path,'u',{device:'nx',model:'demo:2b',content:'資料'.repeat(170),
    context:4096,max_tokens:512,top_p:.8,stream:false});
  assert.equal(long.status,200);
  assert.equal(calls.at(-1).context,4096);
  assert.equal(calls.at(-1).maxTokens,512);
  assert.equal(calls.at(-1).topP,.8);
  const invalid=await request(path,'u',{device:'nx',model:'demo:2b',content:'a'.repeat(3000),
    context:2048,max_tokens:512});
  assert.equal(invalid.status,400);
  assert.equal((await invalid.json()).error.code,'CONTEXT_LIMIT');
  const deviceLimit=await request(path,'u',{device:'nx',model:'demo:2b',content:'試算',
    context:4096,max_tokens:2048});
  assert.equal(deviceLimit.status,409);
  assert.equal((await deviceLimit.json()).error.details.maxOutputTokens,1024);
  const longView=await (await request('/acm/v2/threads/'+thread)).json();
  assert.deepEqual(longView.turns.at(-1).parameters,{context:4096,maxTokens:512,temperature:.2,topP:.8,processor:'cpu'});
  const gpu=await request('/v1/chat/completions','w',{model:'nx/demo:2b',processor:'auto',
    context:4096,max_tokens:256,messages:[{role:'user',content:'測試'}]});
  assert.equal(gpu.headers.get('x-acm-processor'),'gpu');
  assert.equal((await gpu.json()).acm_processor,'gpu');
  assert.equal(calls.at(-1).processor,'gpu');
  const refused=await request('/v1/chat/completions','w',{model:'nx/demo:2b',processor:'gpu',
    context:8192,max_tokens:512,messages:[{role:'user',content:'測試'}]});
  assert.equal(refused.status,409);
  const dynamic=await request('/v1/chat/completions','w',{model:'nx/demo:2b',
    messages:[{role:'user',content:'a'.repeat(4200)}]});
  assert.equal(dynamic.status,200);
  assert.equal(dynamic.headers.get('x-acm-context'),'8192');
  assert.equal(dynamic.headers.get('x-acm-max-tokens'),'512');
  const automaticallyBounded=await request('/v1/chat/completions','w',{model:'nx/demo:2b',
    messages:[{role:'user',content:'a'.repeat(7900)}]});
  assert.equal(automaticallyBounded.status,200);
  assert.equal(automaticallyBounded.headers.get('x-acm-max-tokens'),'100');
  const mustRetain=await request('/v1/chat/completions','w',{model:'nx/demo:2b',max_tokens:512,
    messages:[{role:'user',content:'a'.repeat(7900)}]});
  assert.equal(mustRetain.status,400);
  assert.equal((await mustRetain.json()).error.details.requestedOutputTokens,512);

  for(let i=0;i<19;i++){
    const result=await request(path,'u',{device:'nx',model:'demo:2b',content:'next '+i,stream:false});
    assert.equal(result.status,200);
    await result.json();
  }
  const recent=await (await request('/acm/v2/threads/'+thread)).json();
  assert.equal(recent.turns.length,20);
  const earlier=await (await request('/acm/v2/threads/'+thread+'?before='+recent.before)).json();
  assert.deepEqual(earlier.turns.map(row=>row.prompt),['第一題','第二題']);
  const held=await (await request(path,'u',{device:'nx',model:'demo:2b',content:'hold'})).text();
  assert.match(held,/UPSTREAM_RESOURCE_UNKNOWN/);
  assert.doesNotMatch(held,/\[DONE\]/);
  const tasks=await (await request('/acm/v2/tasks')).json();
  assert.ok(tasks.tasks.some(row=>row.state==='HOLD'&&row.error==='UPSTREAM_RESOURCE_UNKNOWN'));

  const data=JSON.stringify({model:'nx/demo:2b',context:8192,max_tokens:512,
    messages:[{role:'user',content:'Analyze sample CSV by region. '+Array.from({length:110},(_,index) =>
      'region='+(index%4)+',Units='+(30+index)+',Sales='+(32*index+41)).join('\n')}]});
  const wire=(parts,headers={},path='/v1/chat/completions',method='POST')=>new Promise((resolve,reject)=>{
    const client=httpRequest(base+path,{
      method,headers:{authorization:'Bearer '+'w'.repeat(43),'content-type':'application/json',...headers}
    },res=>{
      const chunks=[];
      res.on('data',chunk=>chunks.push(chunk));
      res.once('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks))}));
    });
    client.once('error',reject);
    function send(){for(const part of parts) client.write(part);client.end();}
    if(headers.expect){client.once('continue',send);client.flushHeaders();}
    else send();
  });
  const padded=' '.repeat(70000)+data;
  const duplicated=await wire([' '.repeat(231423)],{'content-length':231423},'/v1/chat/completions/chat/completions');
  assert.equal(duplicated.status,404);
  assert.equal(duplicated.body.error.code,'CHAT_BASE_URL');
  assert.ok(!duplicated.body.error.message.includes('8793'));
  const wrongMethod=await wire([''],{'content-length':231423},'/v1/chat/completions','PUT');
  assert.equal(wrongMethod.status,405);
  const fixed=await wire([padded],{'content-length':Buffer.byteLength(padded),expect:'100-continue'});
  assert.equal(fixed.status,200);
  const byChunks=await wire([padded.slice(0,35000),padded.slice(35000)]);
  assert.equal(byChunks.status,200);
  assert.ok(calls.at(-1).messages[0].content.includes('Sales=3529'));
  const transport=await wire([''],{'content-length':262145});
  assert.equal(transport.status,413);
  assert.deepEqual(transport.body.error.details,{reason:'content_length',limitBytes:262144,receivedBytes:262145});
  const overChunk=await wire([' '.repeat(132000),' '.repeat(132000)]);
  assert.equal(overChunk.status,413);
  assert.equal(overChunk.body.error.details.reason,'received_bytes');
  const largeMessages=await request('/v1/chat/completions','w',{model:'nx/demo:2b',reasoning_effort:'low',max_tokens:384000,
    messages:[{role:'system',content:'x'.repeat(58995)},{role:'user',content:'x'.repeat(168011)}]});
  assert.equal(largeMessages.status,413);
  assert.deepEqual((await largeMessages.json()).error.details,
    {reason:'message_size',limitBytes:131072,receivedBytes:227006});
  const tooLong=await request('/v1/chat/completions','w',{model:'nx/demo:2b',context:8192,
    messages:[{role:'user',content:'data '.repeat(1700)}]});
  assert.equal(tooLong.status,400);
  const diagnostic=(await tooLong.json()).error;
  assert.equal(diagnostic.code,'CONTEXT_LIMIT');
  assert.equal(diagnostic.details.contextTokens,8192);
  assert.ok(diagnostic.details.estimatedInputTokens>8192);

  paired=true;
  const chat='/v1/chat/completions';
  for(const reason of ['GPU_POOL_COLD','GPU_POOL_UNKNOWN']){
    gpuReason=reason;
    for(const reversed of [false,true]){
      nanoFirst=reversed;
      const listed=(await (await request('/v1/models')).json()).data;
      assert.deepEqual(listed.find(row=>row.id==='auto/demo:2b').acm_gpu,{available:false,maxContext:null,maxOutput:null,reason});
      assert.equal(listed.find(row=>row.id==='nano-a/org/demo:2b').acm_gpu,null);
      const input={model:'auto/demo:2b',messages:[{role:'user',content:'capacity'}]};
      const declined=await request(chat,'w',{...input,processor:'gpu'});
      assert.equal((await declined.json()).error.code,reason);
      const automatic=await request(chat,'w',{...input,processor:'auto'});
      assert.equal(automatic.headers.get('x-acm-processor'),'cpu');
      assert.equal(automatic.status,200);
      await automatic.arrayBuffer();
    }
  }
  gpuReason=null;nanoFirst=false;
  const open=model=>request(chat,'w',{model,processor:'cpu',stream:true,messages:[{role:'user',content:'並行'}]});
  const nx=await open('nx/demo:2b');
  const nano=await open('auto/demo:2b');
  assert.equal(nx.headers.get('x-acm-device'),'nx');
  assert.equal(nano.headers.get('x-acm-device'),'nano-a');
  assert.equal((await open('auto/demo:2b')).status,429);
  const cancel='/acm/v2/jobs/'+nx.headers.get('x-acm-job-id')+'/cancel';
  assert.equal((await request(cancel,'x',undefined,'POST')).status,404);
  assert.equal((await request(cancel,'w',undefined,'POST')).status,202);
  assert.ok(waiters.get('nx').signal.aborted);
  const running=await (await request('/acm/v2/activity')).json();
  assert.equal(running.jobs.length,2);
  assert.equal(running.jobs[0].cancelRequested,true);
  for(const item of waiters.values()) item.resolve();
  const ended=await nx.text();
  assert.match(ended,/JOB_CANCELLED/);
  assert.doesNotMatch(ended,/後續|\[DONE\]/);
  assert.match(await nano.text(),/\[DONE\]/);

  const comparisons='/acm/v2/comparisons';
  assert.equal((await request(comparisons,'w',{title:'並列模型'})).status,403);
  const pair=await (await request(comparisons,'u',{title:'並列模型'})).json();
  assert.notEqual(pair.left_thread,pair.right_thread);
  assert.deepEqual((await (await request(comparisons)).json()).comparisons,[pair]);
  const lane=(id,device,model,content='並行')=>request('/acm/v2/threads/'+id+'/turns','u',{device,model,content,processor:'cpu'});
  const [left,right]=await Promise.all([lane(pair.left_thread,'nx','demo:2b'),lane(pair.right_thread,'nano-a','org/demo:2b')]);
  assert.equal(left.headers.get('x-acm-device'),'nx');
  assert.equal(right.headers.get('x-acm-device'),'nano-a');
  assert.equal((await request('/acm/v2/jobs/'+left.headers.get('x-acm-job-id')+'/cancel','u',undefined,'POST')).status,202);
  assert.equal(waiters.get('nano-a').signal.aborted,false);
  for(const item of waiters.values()) item.resolve();
  assert.match(await left.text(),/JOB_CANCELLED/);
  assert.match(await right.text(),/\[DONE\]/);
  const leftView=await (await request('/acm/v2/threads/'+pair.left_thread)).json();
  const rightView=await (await request('/acm/v2/threads/'+pair.right_thread)).json();
  assert.equal(leftView.turns[0].error,'JOB_CANCELLED');
  assert.equal(rightView.turns[0].metrics.tokensPerSecond,2);
  const scoped=await request(chat,'w',{model:'nano-a/org/demo:2b',messages:[{role:'user',content:'namespace'}]});
  assert.equal(scoped.status,200);
  assert.equal((await scoped.json()).model,'nano-a/org/demo:2b');
});

test('Ollama 標準 tags 以 show 補齊能力，派送拒絕名稱或內容變更',
  {skip:process.platform==='win32'&&!process.env.ACM_TEST_PYTHON},async t=>{
  const name='org/sample:2b',digest='b'.repeat(64),size=100;
  let tagReads=0,showReads=0,change=false,remote=false,psOnly=false;
  const server=createServer(async(req,res)=>{
    if(req.url==='/api/tags'){
      if(psOnly){res.writeHead(503);res.end();return;}
      tagReads++;
      res.end(JSON.stringify({models:[{name,digest:change&&tagReads===2?'c'.repeat(64):digest,size,details:{family:'llama'}}]}));
    }else if(req.url==='/api/show'&&req.method==='POST'){
      const chunks=[];
      for await(const part of req) chunks.push(part);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)),{model:name});showReads++;
      res.end(JSON.stringify({capabilities:['completion'],model_info:{'general.architecture':'llama','llama.context_length':4096},
        ...(remote?{remote_host:'https://cloud.example.test'}:{})}));
    }else if(req.url==='/api/ps'&&psOnly){
      res.end(JSON.stringify({models:[{name,digest,details:{private:'unused'}}]}));
    }else{res.writeHead(404);res.end();}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const source=readFileSync(new URL('../src/personal-ollama-metadata.py',import.meta.url),'utf8');
  const worker=(pins,...extra)=>new Promise(resolve=>{
    tagReads=0;showReads=0;
    execFile(process.env.ACM_TEST_PYTHON??'python3',['-I','-B','-c',source,'127.0.0.1:'+server.address().port,
      JSON.stringify(pins),...extra],{timeout:8000},(error,stdout)=>resolve({code:error?.code??0,stdout}));
  });
  const observed=await worker({[name]:digest});
  assert.equal(observed.code,0);
  assert.equal(JSON.parse(observed.stdout).models[0].details.context_length,4096);
  assert.equal(showReads,1);
  const combined=await worker({[name]:digest},'inventory');
  assert.deepEqual(JSON.parse(combined.stdout),{tags:JSON.parse(observed.stdout),ps:null});
  psOnly=true;
  assert.deepEqual(JSON.parse((await worker({[name]:digest},'inventory')).stdout),{tags:null,ps:{models:[{name,digest}]}});
  psOnly=false;
  assert.equal((await worker({})).code,0);
  assert.equal(showReads,0);
  assert.equal((await worker({[name]:digest},name,String(size),'4096')).code,0);
  change=true;
  assert.equal((await worker({[name]:digest},name,String(size),'4096')).code,1);
  change=false;remote=true;
  assert.equal((await worker({[name]:digest},name,String(size),'4096')).code,1);
});

test('歷史列表可越過 100 筆，有新工作插入時不重複、不洩漏提示或回覆',async t=>{
  const fixture=await createWorkspaceFixture('jcm-history-pages-', ['personal.sqlite','personal.sqlite-journal']);
  const store=openPersonalStore(fixture.root);
  const personal=createPersonalApi({store});
  const auth=(id,scopes)=>({id,sha256:digest(id.repeat(43)),scopes,expiresAt:Date.now()+60_000});
  const server=createHttpApp({controller:{},mode:'read-only',personal,tokens:[auth('a',['personal:read']),auth('b',['personal:run'])]});
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await personal.close();await fixture.clean();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const request=(name,tail='',id='a',method='GET')=>fetch('http://127.0.0.1:'+server.address().port+'/acm/v2/'+name+tail,
    {method,headers:{authorization:'Bearer '+id.repeat(43)}});
  const history={tasks:[],comparisons:[],threads:[]};
  function insert(){
    const pair=store.createComparison('compare');
    const job=store.begin({device:'worker',model:'sample',thread:pair.left_thread,prompt:'private-input'});
    store.finish(job.id,'SUCCEEDED','private-output',{},null);
    history.tasks.unshift(job.id);history.comparisons.unshift(pair.id);
    history.threads.unshift(pair.right_thread,pair.left_thread);
  }
  for(let i=0;i<101;i++) insert();
  for(const name of Object.keys(history)){
    const expected=history[name].slice(),seen=[];
    let tail='';
    do{
      const response=await request(name,tail);
      assert.equal(response.status,200);
      const body=await response.json();
      assert.doesNotMatch(JSON.stringify(body),/private-input|private-output/);
      assert.ok(body[name].length<=100&&body[name].length>0);
      seen.push(...body[name].map(row=>row.id));
      if(seen.length===100){
        assert.equal(body.before,seen.at(-1));
        insert();
      }
      if(seen.length>=expected.length){assert.equal(body.before,null);break;}
      assert.equal(body.before,seen.at(-1));tail='?before='+body.before;
    }while(true);
    assert.deepEqual(seen,expected);
    assert.equal((await request(name,tail,'b')).status,403);
    assert.equal((await request(name,tail,'a','POST')).status,400);
    assert.equal((await request(name,tail+'&before='+expected[0])).status,400);
    assert.equal((await request(name,'?before=bad')).status,400);
    const other=history[name==='threads'?'tasks':'threads'][0];
    assert.deepEqual((await (await request(name,'?before='+other)).json())[name],[]);
  }
  assert.equal(store.tasks().length,100);
});

test('個人資料庫 v2 升級保留舊對話、雙軌配對與用量表',async t=>{
  const fixture=await createWorkspaceFixture('jcm-paired-migration-',['personal.sqlite','personal.sqlite-journal']);
  t.after(()=>fixture.clean());
  const path=join(fixture.root,'personal.sqlite');
  const sample=openPersonalStore(fixture.root);
  const old=sample.createThread('既有對話');
  const run=sample.begin({thread:old.id,device:'nx',model:'demo:2b',prompt:'原問題'});
  sample.finish(run.id,'SUCCEEDED','原答案',null,null);
  sample.close();
  const legacy=new DatabaseSync(path);
  try{legacy.exec('DROP TABLE key_usage; DROP TABLE comparisons; PRAGMA user_version=2;');}finally{legacy.close();}
  assert.equal(inspectPersonalDatabase(path).version,2);
  const migrated=openPersonalStore(fixture.root);
  const pair=migrated.createComparison('雙軌紀錄');
  migrated.close();
  assert.equal(inspectPersonalDatabase(path).version,4);
  const reopened=openPersonalStore(fixture.root);
  try{
    assert.equal(reopened.thread(old.id).turns[0].output,'原答案');
    assert.deepEqual(reopened.comparisons().map(row=>({...row})),[pair]);
    assert.equal(reopened.thread(pair.left_thread).title,'雙軌紀錄 [A]');
    assert.equal(reopened.thread(pair.right_thread).title,'雙軌紀錄 [B]');
  }finally{reopened.close();}
});

test('雙設備排他標記保留至全部清場，清場不明後重啟仍拒絕',async t=>{
  const fixture=await createWorkspaceFixture('jcm-personal-',['pending.json']);
  t.after(()=>fixture.clean());
  const path=join(fixture.root,'pending.json');
  const options={path,root:pinPath(fixture.root,'directory'),limit:2,nodes:['nx','nano-a']};
  const leases=createPersonalReservations(options);
  const nx={device:'nx',model:'demo',processor:'cpu'};
  const nano={...nx,device:'nano-a'};
  const releaseNx=leases.reserve(nx);
  assert.throws(()=>leases.reserve({...nano,processor:'gpu'}),{code:'BUSY'});
  const releaseNano=leases.reserve(nano);
  releaseNx(true);
  assert.ok(existsSync(path));
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')).devices,['nx','nano-a']);
  assert.equal(createPersonalReservations(options).hold(),'PERSONAL_PENDING_HOLD');
  releaseNano(true);
  assert.ok(!existsSync(path));
  const finishNx=leases.reserve(nx);
  const finishNano=leases.reserve(nano);
  finishNx(false);
  finishNano(true);
  assert.equal(leases.hold(),'PERSONAL_PENDING_HOLD');
  assert.equal(createPersonalReservations(options).hold(),'PERSONAL_PENDING_HOLD');
  assert.throws(()=>leases.reserve(nx),{code:'PERSONAL_PENDING_HOLD'});
});

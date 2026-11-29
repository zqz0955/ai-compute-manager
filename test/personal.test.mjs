import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request as httpRequest} from 'node:http';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pinPath} from '../tools/lock.mjs';
import {createPersonalReservations} from '../src/personal-reservations.mjs';
import {fail} from '../src/api-error.mjs';
import test from 'node:test';
import {createHttpApp} from '../src/http-app.mjs';
import {createPersonalApi} from '../src/personal-api.mjs';
import {openPersonalStore} from '../src/personal-store.mjs';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';
import {digest} from '../tools/files.mjs';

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
  let paired=false;
  const backend={
    maxParallel:2,
    async devices(){
      const model={name:'demo:2b',eligible:true,maxContext:8192,maxOutput:1024};
      const nx={id:'nx',label:'NX',status:'ONLINE',models:[{...model,gpu:{available:true,maxContext:4096,maxOutput:512}}]};
      return paired?[nx,{id:'nano-a',status:'ONLINE',models:[{...model,maxContext:4096,maxOutput:512}]}]:[nx];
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
  personal=createPersonalApi({store,backend});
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
  assert.equal((await request(path,'u',{device:'nx',model:'demo:2b',content:'試算',
    context:4096,max_tokens:2048})).status,400);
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
  assert.ok((await (await request('/v1/models')).json()).data.some(row=>row.id==='auto/demo:2b'));
  const chat='/v1/chat/completions';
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

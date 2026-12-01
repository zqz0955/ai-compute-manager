import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {setImmediate as nextTurn} from 'node:timers/promises';
import test from 'node:test';
import {createHttpApp} from '../src/http-app.mjs';
import {createPersonalApi} from '../src/personal-api.mjs';
import {digest} from '../tools/files.mjs';

const model={name:'sample',eligible:true,maxContext:4096,maxOutput:512};
const devices=['nx','nano'].map(id=>({id,status:'ONLINE',models:[{...model,
  gpu:id==='nx'?{available:true,maxContext:4096,maxOutput:512}:null}]}));
async function app(t,backend){
  const tasks=new Map(),secret='t'.repeat(43);
  let tokens=[{id:'test',sha256:digest(secret),scopes:['personal:run'],expiresAt:Date.now()+60000}];
  const store={tasks:()=>[],begin(){return {id:randomUUID(),createdAt:Date.now()};},
    finish(id,state,output,metrics,error){tasks.set(id,{state,output,error});},close(){}};
  const personal=createPersonalApi({store,backend:{maxParallel:2,...backend}});
  const server=createHttpApp({controller:{},mode:'read-only',tokens:()=>tokens,personal});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  function chat(device,processor='cpu',stream=false){
    return fetch('http://127.0.0.1:'+server.address().port+'/v1/chat/completions',{method:'POST',
      headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
      body:JSON.stringify({model:device+'/sample',messages:[{role:'user',content:'test'}],processor,stream})});
  }
  return {chat,tasks,server,revoke(){tokens=[];}};
}
const reply=output=>({output,usage:{prompt_tokens:1,completion_tokens:2,total_tokens:3},finishReason:'stop'});

test('同一輪設備查詢完成後，同設備只准一件，雙設備 CPU 可並行，GPU 仍排他',async t=>{
  for(const [requests,allowed] of [
    [[['nx'],['nx'],['nx'],['nx']],1],[[['nx'],['nano'],['nx'],['nano']],2],[[['nx','gpu'],['nano']],1]
  ]){
    const ready=Promise.withResolvers(),done=Promise.withResolvers(),running=[];
    let arrived=0;
    const {chat,tasks}=await app(t,{async devices(){if(++arrived===requests.length) ready.resolve();await ready.promise;return devices;},
      async generate(job){running.push(job.device);await done.promise;return reply('ok');}});
    const responses=requests.map(args=>chat(...args));
    await ready.promise;await nextTurn();
    // 全部請求都越過同一個非同步查詢，先記錄仍在執行的工作，再讓引擎正常完成。
    const admitted=[...running];done.resolve();
    const results=await Promise.all(responses);
    assert.equal(admitted.length,allowed);assert.equal(new Set(admitted).size,allowed);
    assert.equal(results.filter(row=>row.status===200).length,allowed);
    for(const row of results){const body=await row.json();if(row.status!==200) assert.equal(body.error.code,'BUSY');}
    assert.equal(tasks.size,allowed);
  }
});

test('串流容量、可信終態及撤銷在分段輸出時保持一致',async t=>{
  let submit;
  const {chat,tasks,server,revoke}=await app(t,{devices:async()=>devices,generate:async(job,delta)=>submit(delta)});
  async function run(generate){submit=generate;const response=await chat('nx','cpu',true);return response.text();}
  const limit=49152,escaped='\n'.repeat((limit-2)/2);
  const valid=await run(delta=>{delta(escaped);return reply(escaped);});
  assert.match(valid,/\[DONE\]/u);
  assert.equal([...tasks.values()].at(-1).output,escaped);
  const exceeded=await run(delta=>{delta('a');delta(escaped);return reply('a'+escaped);});
  assert.match(exceeded,/RESPONSE_LIMIT/u);assert.ok(!exceeded.includes('[DONE]'));assert.ok(exceeded.length<2000);
  const unclean=await run(delta=>{delta('a');delta(escaped);throw Object.assign(Error(),{code:'UPSTREAM_RESOURCE_UNKNOWN',held:true,status:503});});
  assert.ok(!unclean.includes('[DONE]'));assert.equal([...tasks.values()].at(-1).state,'HOLD');
  const split=await run(delta=>{delta('\ud83d');delta('\ude42');return reply('🙂');});
  assert.ok(split.includes('🙂'));assert.match(split,/\[DONE\]/u);
  const mismatch=await run(delta=>{delta('a');delta('b');return reply('ac');});
  assert.match(mismatch,/STREAM_MISMATCH/);assert.equal([...tasks.values()].at(-1).state,'FAILED');
  const closed=Promise.withResolvers(),finishOffline=Promise.withResolvers();
  server.once('request',(_req,res)=>res.once('close',closed.resolve));
  submit=async delta=>{delta('preview');await finishOffline.promise;return reply('different');};
  const disconnected=await chat('nx','cpu',true);
  await disconnected.body.cancel();await closed.promise;
  finishOffline.resolve();await nextTurn();
  assert.equal([...tasks.values()].at(-1).state,'FAILED');
  const first=Promise.withResolvers(),resume=Promise.withResolvers();
  submit=async delta=>{delta('first');first.resolve();await resume.promise;delta('pending');revoke();return reply('firstpending');};
  const request=chat('nx','cpu',true);await first.promise;
  const response=await request;const reader=response.body.getReader();
  const firstRead=await reader.read();assert.ok(new TextDecoder().decode(firstRead.value).includes('first'));
  resume.resolve();
  let later='';
  try{for(;;){const {done,value}=await reader.read();if(done) break;later+=new TextDecoder().decode(value);}}catch(error){assert.equal(error.name,'TypeError');}
  assert.ok(!later.includes('pending'));assert.ok(!later.includes('[DONE]'));
  assert.equal([...tasks.values()].at(-1).state,'SUCCEEDED');
});

// 在兩個指定版本各自的工作目錄執行。同一個推論替身產生相同片段，HTTP、鑑權及儲存皆用該版本。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import fs,{readFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createWorkspaceFixture} from './workspace-fixture.mjs';

const from=path=>import(pathToFileURL(resolve(path)));
const [{createHttpApp},{createPersonalApi},{createPersonalKeys},{openPersonalStore},{openSettings}]=await Promise.all(
  ['src/http-app.mjs','src/personal-api.mjs','src/personal-keys.mjs','src/personal-store.mjs','src/settings.mjs'].map(from));
const files=['config.json','tokens.json','install-manifest.json','maintenance.lock','data/personal.sqlite','data/personal.sqlite-journal'];
const fixture=await createWorkspaceFixture('jcm-personal-cost-',files.map(name=>join('install',name)));
const root=join(fixture.root,'install');
const cli=(...args)=>JSON.parse(execFileSync(process.execPath,['tools/rc.mjs',...args],{encoding:'utf8',windowsHide:true}));
let settings,store,server;
const realOpen=fs.openSync,realRename=fs.renameSync,stat=fs.lstatSync,realpath=fs.realpathSync.native;
try{
  cli('setup',root,'--personal');
  await fixture.recordDirectory(root);
  await fixture.recordDirectory(join(root,'data'));
  const {token}=cli('token','issue',root,'sample-client','personal:run');
  settings=openSettings(join(root,'config.json'));
  store=openPersonalStore(settings.dataDir);
  let registrySaves=0,checks=0;
  const keys=createPersonalKeys({...settings.tokenRegistry,save(value){registrySaves++;settings.tokenRegistry.save(value);}},store);
  const fragment='算力🙂';
  const count=128;
  const model={name:'fixture',eligible:true,maxContext:4096,maxOutput:512};
  const backend={devices:async()=>[{id:'node',status:'ONLINE',models:[model]}],
    async generate(job,delta){
      for(let i=0;i<count;i++) delta(fragment);
      return {output:fragment.repeat(count),usage:{prompt_tokens:1,completion_tokens:count,total_tokens:count+1},finishReason:'stop'};
    }};
  const personal=createPersonalApi({store,keys,backend});
  server=createHttpApp({controller:{},mode:'read-only',tokens:settings.tokens,personal,
    verifyRegistry(){checks++;return settings.verifyRegistry();}});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port;
  const headers={authorization:'Bearer '+token,'content-type':'application/json'};
  const registry=join(root,'tokens.json'),before=readFileSync(registry);
  let credentialOpens=0,credentialReplacements=0,fileStats=0,pathResolutions=0;
  // 直接計數每次走訪至末端的呼叫；排除父目錄深度不同對兩版比較的影響。
  const tracked=new Set(['config.json','install-manifest.json','tokens.json'].map(name=>join(root,name)));
  fs.lstatSync=(path,...args)=>{if(tracked.has(path)) fileStats++;return stat(path,...args);};
  fs.realpathSync.native=(path,...args)=>{if(tracked.has(path)) pathResolutions++;return realpath(path,...args);};
  fs.openSync=(path,...args)=>{if(path===registry) credentialOpens++;return realOpen(path,...args);};
  fs.renameSync=(a,b)=>{const result=realRename(a,b);if(b===registry) credentialReplacements++;return result;};
  syncBuiltinESMExports();
  for(let i=0;i<4;i++) assert.equal((await fetch(url+'/v1/models',{headers})).status,200);
  const modelChecks=checks;
  const reply=await fetch(url+'/v1/chat/completions',{method:'POST',headers,
    body:JSON.stringify({model:'node/fixture',messages:[{role:'user',content:'fixture'}],stream:true})});
  const wire=await reply.text();
  assert.equal(reply.status,200);
  assert.ok(wire.endsWith('data: [DONE]\n\n'));
  const parts=wire.split('\n').filter(line=>line.startsWith('data: {')).map(line=>JSON.parse(line.slice(6)).choices[0]?.delta?.content).filter(Boolean);
  assert.equal(parts.join(''),fragment.repeat(count));
  const http={fileStats,pathResolutions,credentialOpens};
  const timings=[];
  for(let i=0;i<55;i++){
    const start=performance.now();
    const valid=settings.verifyRegistry();
    if(i>=5) timings.push(performance.now()-start);
    assert.equal(valid,true);
  }
  timings.sort((a,b)=>a-b);
  console.log(JSON.stringify({modelRequests:4,completions:1,inputFragments:count,outputBytes:Buffer.byteLength(parts.join('')),
    contentFrames:parts.length,httpRegistryChecksForChat:checks-modelChecks,registrySaves,...http,credentialReplacements,
    validation:{runs:timings.length,medianMs:timings[25],p95Ms:timings[47]},
    credentialBytesChanged:!before.equals(readFileSync(registry))}));
} finally{
  fs.openSync=realOpen;fs.renameSync=realRename;fs.lstatSync=stat;fs.realpathSync.native=realpath;syncBuiltinESMExports();
  if(server?.listening) await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  store?.close();settings?.release();await fixture.clean();
}

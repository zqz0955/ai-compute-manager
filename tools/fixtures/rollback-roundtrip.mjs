// 僅接受另備的乾淨原始碼。兩版都只啟動本次建立的空站，絕不接受既有安裝路徑。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createWorkspaceFixture} from './workspace-fixture.mjs';

const base='2effc2d7b4a65f4b8ed567f8a86e0ffdda6ed920';
const candidate=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const input=process.argv[2];
if(process.argv.length!==3||!isAbsolute(input)) throw Error('CLEAN_V21_SOURCE_REQUIRED');
const stable=realpathSync(input);
const run=(tool,args,cwd)=>execFileSync(tool,args,{cwd,encoding:'utf8',timeout:90_000,windowsHide:true,stdio:['ignore','pipe','pipe']}).trim();
const git=(...args)=>run('git',args,stable);
assert.equal(git('rev-parse','HEAD'),base);
assert.equal(git('status','--porcelain','--untracked-files=all'),'');
assert.notEqual(stable,candidate);
const cli=(source,...args)=>JSON.parse(run(process.execPath,['tools/rc.mjs',...args],source));
const moduleAt=(source,name)=>import(pathToFileURL(join(source,name)).href);
const names=['old','before','trial','latest','reverse','fallback'];
const files=['config.json','tokens.json','install-manifest.json','storage-seal.json','backup-manifest.json',
  ...['controller','telemetry','personal'].flatMap(db=>['','-wal','-shm','-journal'].map(ext=>join('data',db+'.sqlite'+ext)))];
const fixture=await createWorkspaceFixture('jcm-roundtrip-',names.flatMap(name=>files.map(file=>join(name,file))));
const slots=names.map(name=>join(fixture.root,name));
const [old,before,trial,latest,reverse,fallback]=slots;
const owners=[],keys=[],threads=[],pairs=[];
const keyPath='/acm/v2/api-keys',threadPath='/acm/v2/threads',pairPath='/acm/v2/comparisons';
function checkStaged(source,slot){
  const health=cli(source,'doctor',slot);
  assert.equal(health.activeTokens,0);
  assert.deepEqual(health.sqlite.personal,{version:4,integrity:'ok'});
}

async function visit(source,slot,verify){
  const config=join(slot,'config.json');
  assert.equal(JSON.parse(readFileSync(config)).port,0);
  const owner=cli(source,'token','issue',slot,'owner-'+owners.length,'manage:read,personal:read,personal:run,personal:stop','1').token;
  const {startService}=await moduleAt(source,'server.mjs');
  const service=await startService(config,{audit:()=>{}});
  try{
    const {host,port}=service.info;
    assert.equal(host,'127.0.0.1');
    const origin='http://127.0.0.1:'+port;
    async function api(path,{key=owner,status=200,body,method=body?'POST':'GET'}={}){
      const response=await fetch(origin+path,{method,redirect:'error',signal:AbortSignal.timeout(6000),
        headers:{origin,authorization:'Bearer '+key,...(body?{'content-type':'application/json'}:{})},
        body:body?JSON.stringify(body):undefined});
      const json=await response.json();
      assert.equal(response.status,status,path+' '+(json.error?.code??''));
      return json;
    }
    for(const key of [...owners,...keys.map(item=>item.secret)]) await api('/v1/models',{key,status:401});
    owners.push(owner);
    await verify(api);
  }finally{await service.close();}
  assert.ok(!existsSync(join(slot,'maintenance.lock')));
}
async function seed(api){
  const title='isolated-'+threads.length;
  threads.push(await api(threadPath,{body:{title},status:201}));
  await api(pairPath,{body:{title},status:429});
  const row=await api(keyPath,{body:{name:title,ttlHours:1,permissions:['models']},status:201});
  keys.push(row);
  await api('/v1/models',{key:row.secret});
  await api('/v1/acm-connection',{key:row.secret});
}
async function seedPairHistory(source,slot){
  // 未接入兩台設備時 HTTP 必須拒絕新雙軌。僅在離線測試資料庫加入待還原的歷史記錄。
  const {openPersonalStore}=await moduleAt(source,'src/personal-store.mjs');
  const store=openPersonalStore(join(slot,'data'));
  try{pairs.push(store.createComparison('fixture-'+pairs.length));}finally{store.close();}
}
async function check(api,n){
  for(const {id,title} of threads.slice(0,n)) assert.equal((await api(threadPath+'/'+id)).title,title);
  assert.deepEqual((await api(pairPath)).comparisons,pairs.slice(0,n).reverse());
  const {keys:rows}=await api(keyPath);
  for(const key of keys.slice(0,n)) assert.equal(rows.find(row=>row.id===key.id)?.requests,2);
}
try{
  cli(stable,'setup',old,'--personal');
  // 2.1 的 setup 沒有 --port，首次啟動前先指定作業系統分配的空埠。
  const config=join(old,'config.json');
  writeFileSync(config,JSON.stringify({...JSON.parse(readFileSync(config)),port:0}));
  await visit(stable,old,seed);
  await seedPairHistory(stable,old);
  assert.equal(cli(candidate,'upgrade',old,before,trial).status,'UPGRADE_STAGED_OFFLINE');
  assert.equal(cli(candidate,'rollback-check',old,before).status,'IDENTICAL_SNAPSHOT');
  checkStaged(candidate,trial);
  await visit(candidate,trial,async api=>{
    await check(api,1);
    await seed(api);
    await api(keyPath+'/'+keys[1].id+'/revoke',{method:'POST'});
    await api('/v1/models',{key:keys[1].secret,status:401});
  });
  await seedPairHistory(candidate,trial);
  // 僅在已停機的合成資料中模擬中斷。歷史工作標示 HOLD 不代表設備已清場。
  const {openPersonalStore}=await moduleAt(candidate,'src/personal-store.mjs');
  const store=openPersonalStore(join(trial,'data'));
  let interrupted;
  try{
    const turn=store.begin({thread:threads[1].id,device:'fixture',model:'fixture',prompt:'local input'});
    store.finish(turn.id,'SUCCEEDED','local output',null,null);
    interrupted=store.begin({thread:null,device:'fixture',model:'fixture',prompt:null});
  }finally{store.close();}
  cli(candidate,'backup',trial,latest);
  cli(candidate,'restore',latest,reverse);
  cli(candidate,'restore',before,fallback,'--retire-from',latest);
  for(const slot of [reverse,fallback]){
    checkStaged(stable,slot);
    const {revokedIds}=JSON.parse(readFileSync(join(slot,'tokens.json')));
    for(const id of ['owner-0','owner-1',...keys.map(key=>key.id)]) assert.ok(revokedIds.includes(id));
  }
  await visit(stable,reverse,async api=>{
    await check(api,2);
    const [turn]=(await api(threadPath+'/'+threads[1].id)).turns;
    assert.deepEqual([turn.prompt,turn.output],['local input','local output']);
    const task=(await api('/acm/v2/tasks')).tasks.find(row=>row.id===interrupted.id);
    assert.deepEqual([task.state,task.error],['HOLD','PERSONAL_INTERRUPTED']);
  });
  await visit(stable,fallback,api=>check(api,1));
  assert.equal(cli(candidate,'rollback-check',trial,latest).status,'IDENTICAL_SNAPSHOT');
  assert.equal(cli(stable,'rollback-check',old,before).status,'IDENTICAL_SNAPSHOT');
}finally{
  for(const slot of slots) for(const path of [slot,join(slot,'data')]) if(existsSync(path)) await fixture.recordDirectory(path);
  await fixture.clean();
}
console.log(JSON.stringify({base,coldSnapshots:2,preservedLatest:true,retiredAcrossFallback:true,interrupted:'HOLD',
  controllerStarts:4,schema:4,syntheticData:true,site:false}));

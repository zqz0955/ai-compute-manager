import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';
import {createHttpApp} from '../src/http-app.mjs';
import {createPersonalApi} from '../src/personal-api.mjs';
import {digest} from '../tools/files.mjs';

const common=readFileSync(new URL('../src/ollama-process.py',import.meta.url),'utf8');
const worker=readFileSync(new URL('../src/private-ollama.py',import.meta.url),'utf8');
const fixture=String.raw`
import contextlib, hashlib, io, json, os, sys
from pathlib import Path
os.umask(0o077)
namespace = {"__name__": "test_worker"}
exec(sys.argv[1], namespace)
root = Path(sys.argv[2])
layer = b"GGUF fixture weight"
config = b"{}"
descriptor = lambda data, kind: dict(digest="sha256:"+hashlib.sha256(data).hexdigest(), size=len(data), mediaType=kind)
manifest = json.dumps(dict(schemaVersion=2, mediaType="application/vnd.docker.distribution.manifest.v2+json",
    config=descriptor(config,"application/vnd.docker.container.image.v1+json"),
    layers=[descriptor(layer,"application/vnd.ollama.image.model")])).encode()
identity = hashlib.sha256(manifest).hexdigest()
name = "fixture:tiny"
def transfer(contents):
    return str(len(manifest)).encode()+b"\n"+manifest+config+contents+b"ACM1"
def command(action, *args, stream=b"", maximum=1024**3):
    sys.argv = ["worker", action, str(root), "e"*64, str(maximum), *args]
    sys.stdin = type("Input", (), {"buffer": io.BytesIO(stream)})()
    try:
        return namespace["main"]()
    except SystemExit as fault:
        return fault.code
@contextlib.contextmanager
def mock_engine(*args):
    yield 1
namespace["engine"] = mock_engine
namespace["model_info"] = lambda *args: (4096, ["completion"])
size = str(len(config)+len(layer))
assert command("install", identity, name, size, stream=transfer(layer[:-1])) == 53
assert not list(root.iterdir())
assert command("install", identity, name, size, stream=transfer(layer)[:-4]) == 53
assert not list(root.iterdir())
assert command("install", identity, name, size, stream=transfer(b"x"*len(layer))) == 53
assert not list(root.iterdir())
assert command("install", identity, name, size, stream=transfer(layer))["state"] == "INSTALLED"
assert command("list")["models"][0]["digest"] == identity
assert command("list")["allocatedBytes"] == int(size)
assert command("install", identity, name, size, stream=transfer(layer)) == 53
blob = next((root / identity / "models/blobs").glob("*"))
blob.write_bytes(b"x"*blob.stat().st_size)
assert not command("list")["models"]
assert command("list")["unavailable"] == [{"digest": identity, "state": "VERIFICATION_FAILED"}]
assert command("list")["allocatedBytes"] == int(size)
(root / identity).rename(root / (".removing-" + identity))
assert command("list")["unavailable"] == [{"digest": identity, "state": "REMOVAL_PENDING"}]
assert command("install", identity, name, size, stream=transfer(layer)) == 53
assert command("delete", identity)["state"] == "REMOVED"
assert not list(root.iterdir())
partial = root / (".incoming-" + identity)
partial.mkdir()
assert command("list")["unavailable"] == [{"digest": identity, "state": "TRANSFER_INTERRUPTED"}]
assert command("delete", identity)["state"] == "REMOVED"
assert command("install", identity, name, size, stream=transfer(layer))["state"] == "INSTALLED"
assert command("delete", identity)["state"] == "REMOVED"
lock = root / "active-engine"
lock.write_text("fixture interrupted worker")
assert command("list") == 46
assert command("delete", identity) == 46
lock.unlink()
print("VERIFIED_PRIVATE_DEVICE_MODEL_LIFECYCLE")
`;

test('device worker publishes only verified weights, detects drift and retains cleanup hold',
  {skip:process.platform!=='linux'},async t=>{
    const scope=await createWorkspaceFixture('jcm-device-models-',[]);
    t.after(()=>scope.clean());
    const result=await new Promise(resolve=>{
      const p=spawn('python3',['-I','-B','-c',fixture,common+'\n'+worker,join(scope.root)],{stdio:['ignore','pipe','pipe']});
      let output='',error='';
      p.stdout.setEncoding('utf8').on('data',text=>{output+=text;});
      p.stderr.setEncoding('utf8').on('data',text=>{error+=text;});
      p.on('error',cause=>resolve({error:cause.code}));
      p.on('close',code=>resolve({code,output,error}));
    });
    assert.equal(result.code,0,result.error);
    assert.equal(result.output.trim(),'VERIFIED_PRIVATE_DEVICE_MODEL_LIFECYCLE');
  });

test('容量預檢與模型庫回報相同啟動錯誤，保留設備上的既有模型',async()=>{
  const model={name:'fixture:tiny',digest:'e'.repeat(64),size:4096,installable:true};
  const device={id:'worker',status:'ONLINE',sampledAt:Date.now(),metrics:{availableKiB:8000000},
    privateModels:{freeBytes:2**30,reserveBytes:0,quotaBytes:2**30,allocatedBytes:0,memoryFloorKiB:1024},
    models:[{...model,name:'private/'+model.name}]};
  const backend={devices:async()=>[device],modelDisk(){throw Error('SHARED_DISK_IS_NOT_THE_PRIVATE_TARGET');}};
  for(const reason of ['LOCKED','PATH_OVERLAP','MISSING','PERMISSIONS','VALIDATION_FAILED']){
    const api=createPersonalApi({libraryConfigured:true,libraryIssue:reason,backend,catalog:{resolve:async()=>model},store:{}});
    const invoke=(path,method)=>api.handle({req:{method},path,requireScope(){},requireMethod(){},requireNoBody(){},recheck(){},
      readBody:async()=>({device:device.id,model:model.name}),json:(status,data)=>{assert.equal(status,200);return data;}});
    const state=await invoke('/acm/v2/model-library','GET');
    const plan=await invoke('/acm/v2/model-catalog/preflight','POST');
    assert.equal(state.reason,reason);
    assert.equal(plan.writeStatus,'PRIVATE_LIBRARY_UNAVAILABLE');
    assert.equal(plan.libraryIssue,state.reason);
    assert.equal(plan.privateInstalled,true);
    assert.equal(plan.diskKiB,null);
    assert.equal(plan.requiredDiskKiB,null);
    assert.equal(plan.availableKiB,device.metrics.availableKiB);
  }
});

test('私人模型庫停用期間，共用模型預檢保留磁區及同名模型差異',async()=>{
  for(const [name,provisioned,maxModelBytes] of [['hf.co/org/model:q4',true,16384],['demo:tiny',false,16384],['demo:tiny',true,1024]]){
    const model={name,digest:'e'.repeat(64),size:4096,installable:true};
    const device={id:'worker',status:'ONLINE',sampledAt:Date.now(),metrics:{availableKiB:8000000},
      privateModels:provisioned?{freeBytes:2**30,reserveBytes:0,quotaBytes:2**30,allocatedBytes:0,memoryFloorKiB:1024}:null,
      models:[{...model,digest:'c'.repeat(64)}]};
    const backend={devices:async()=>[device],modelDisk:async()=>12345678};
    const api=createPersonalApi({backend,libraryConfigured:true,libraryIssue:'LOCKED',libraryLimits:{maxModelBytes},
      catalog:{resolve:async()=>model},store:{}});
    const plan=await api.handle({req:{method:'POST'},path:'/acm/v2/model-catalog/preflight',requireScope(){},requireMethod(){},recheck(){},
      readBody:async()=>({device:'worker',model:name,...(name.startsWith('hf.co/')?{revision:'a'.repeat(40)}:{})}),json:(_status,data)=>data});
    assert.equal(plan.writeStatus,'DEVICE_MAINTENANCE_REQUIRED');
    assert.equal(plan.libraryIssue,'LOCKED');
    assert.equal(plan.diskKiB,12345678);
    assert.ok(plan.requiredDiskKiB>0);
    assert.equal(plan.installed,false);
    assert.ok(plan.reasons.includes('同名模型內容不同，保留目前模型。'));
  }
});

test('only an owner can assign verified models to a provisioned device',async t=>{
  const sha='e'.repeat(64), model={name:'fixture:tiny',digest:sha,size:25,state:'READY'};
  const pending=Promise.withResolvers(),calls=[];
  const node={id:'worker',label:'Fixture',status:'ONLINE',sampledAt:Date.now(),metrics:{availableKiB:8*1024**2},models:[],
    privateModels:{freeBytes:12*1024**3,reserveBytes:1024**3,allocatedBytes:0,quotaBytes:8*1024**3,memoryFloorKiB:1024**2}};
  const limits={maxModelBytes:1024**3,maxEntries:4,maxTotalBytes:1024**3};
  const library={list:()=>({jobs:[model],limits}),install:(_id,dispatch)=>dispatch(model,[],new AbortController().signal)};
  const backend={devices:async()=>[node],changeModel:async (...args)=>{calls.push(args);return pending.promise;}};
  const catalog={resolve:async name=>({...model,name,installable:true,license:'Apache-2.0'})};
  const personal=createPersonalApi({library,backend,catalog,store:{close(){}}});
  const tokens=[['o',['personal:read','personal:stop']],['r',['personal:read']],['k',['personal:run']]]
    .map(([id,scopes])=>({id,scopes,sha256:digest(id.repeat(43)),expiresAt:Date.now()+60000}));
  const server=createHttpApp({controller:{},mode:'read-only',personal,tokens});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    pending.resolve({state:'INSTALLED'});await personal.close();
    await new Promise(resolve=>server.close(resolve));
  });
  const path='http://127.0.0.1:'+server.address().port+'/acm/v2/model-library';
  const request=(id,body)=>fetch(path,{method:body?'POST':'GET',
    headers:{authorization:'Bearer '+id.repeat(43),...(body?{'content-type':'application/json'}:{})},
    ...(body?{body:JSON.stringify(body)}:{})});
  const install={action:'install',device:'worker',digest:sha,confirmed:true};
  assert.equal((await request('k')).status,403);
  assert.equal((await request('r',install)).status,403);
  assert.equal((await request('o',{...install,confirmed:false})).status,400);
  assert.equal((await request('o',{...install,device:'wrong'})).status,503);
  assert.equal(calls.length,0);
  const plan=await (await request('o',{action:'plan',name:model.name})).json();
  assert.equal(plan.targets[0].id,'worker');
  assert.equal(plan.targets[0].fitsDisk,true);
  assert.equal(plan.targets[0].diskRequiredBytes,model.size+node.privateModels.reserveBytes);
  assert.ok(plan.targets[0].availableKiB>=plan.targets[0].requiredKiB);
  assert.equal((await request('o',install)).status,202);
  const current=await (await request('o')).json();
  assert.equal(current.devices[0].installation.state,'INSTALLING');
  assert.equal(current.jobs[0].targets[0].fitsDisk,true);
  assert.deepEqual(calls[0].slice(0,4),['worker','install',sha,model]);
  assert.equal((await request('o',install)).status,429);
});

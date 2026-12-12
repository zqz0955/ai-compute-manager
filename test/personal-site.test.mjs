import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import net from 'node:net';
import {EventEmitter} from 'node:events';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {changeReservedModel,openSshBackend} from '../src/personal-ssh.mjs';
import {createPersonalReservations} from '../src/personal-reservations.mjs';
import {createPrivateRoot,pinPath} from '../tools/lock.mjs';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';
import {digest} from '../tools/files.mjs';

test('唯讀站點離線建置核對主機公開指紋，拒絕覆寫與額外派送參數',async t=>{
  const fixture=await createWorkspaceFixture('jcm-monitor-site-',[
    join('private','input.json'),join('private','key'),join('output','site.json'),join('output','known_hosts')
  ]);
  t.after(()=>fixture.clean());
  const dir=createPrivateRoot(join(fixture.root,'private'));await fixture.recordDirectory(dir);
  const input=join(dir,'input.json'),key=join(dir,'key'),output=join(fixture.root,'output');
  const site=join(output,'site.json'),known=join(output,'known_hosts');
  const command=(file,...args)=>childProcess.spawnSync(process.execPath,['tools/'+file+'.mjs',...args],{
    windowsHide:true,encoding:'utf8',timeout:40_000
  });
  const build=node=>{
    writeFileSync(input,JSON.stringify({key,nodes:[node]}),{mode:0o600});
    return command('rc','monitor-site',input,output);
  };
  writeFileSync(key,'not a credential',{mode:0o600});
  const bytes=Buffer.concat([Buffer.from([0,0,0,11]),Buffer.from('ssh-ed25519'),Buffer.from([0,0,0,32]),Buffer.alloc(32,7)]);
  const hostKey='ssh-ed25519 '+bytes.toString('base64');
  const keygen=process.platform==='win32'?join(process.env.SystemRoot,'System32','OpenSSH','ssh-keygen.exe'):'/usr/bin/ssh-keygen';
  const fingerprint=childProcess.execFileSync(keygen,['-E','sha256','-lf','-'],{
    input:hostKey+'\n',encoding:'utf8',windowsHide:true,timeout:3000
  }).split(/\s+/)[1];
  const node={id:'office',ip:[172,16,1,2].join('.'),user:'observer',hostKey,fingerprint,memoryGiB:8};
  const wrong=build({...node,fingerprint:'SHA256:wrong'});
  assert.equal(JSON.parse(wrong.stderr).code,'HOST_FINGERPRINT_MISMATCH');
  for(const bad of [{user:'root'},{gpu:true},{ip:'127.0.0.1'},{ip:node.ip+' injected'},{hostKey:hostKey+'\nother'},
    {models:{sample:digest('model')}},{id:'auto'},{memoryGiB:0}]){
    assert.notEqual(build({...node,...bad}).status,0);
    assert.equal(existsSync(output),false);
  }
  const created=build(node);
  if(existsSync(output)) await fixture.recordDirectory(output);
  assert.equal(created.status,0,created.stderr);
  assert.equal(JSON.parse(created.stdout).status,'MONITOR_SITE_CREATED');
  assert.equal(created.stdout.includes(node.ip)||created.stdout.includes(node.hostKey)||created.stdout.includes(key),false);
  assert.equal(readFileSync(known,'utf8'),node.ip+' '+hostKey+'\n');
  const config=JSON.parse(readFileSync(site,'utf8'));
  assert.equal(config.version,2);
  assert.deepEqual(config.nodes[0].models,{});
  assert.equal(config.nodes[0].memoryKiB,8*1024*1024);
  assert.equal(config.nodes[0].ollamaHost,'127.0.0.1');
  assert.equal(config.pending,undefined);
  const offline=command('controller-linux','validate-site',site);
  assert.equal(offline.status,0,offline.stderr);
  assert.equal(JSON.parse(offline.stdout).status,'SITE_VALID_OFFLINE');
  assert.notEqual(build(node).status,0);
  assert.deepEqual(JSON.parse(readFileSync(site,'utf8')),config);
  const reader=openSshBackend(site);
  await assert.rejects(reader.generate({device:node.id}),{code:reader.hold()});
  writeFileSync(known,'modified');
  const changed=command('controller-linux','validate-site',site);
  assert.equal(JSON.parse(changed.stderr).code,'SSH_TRUST_CHANGED');
});

async function siteFixture(t){
  const windows=process.platform==='win32',authority=windows?'windows':'linux';
  const denied=windows?'DISPATCH_AUTHORITY_REQUIRED':'LINUX_PERSONAL_CUTOVER_REQUIRED';
  const files=['site.json','key','key2','known_hosts','pending.json'].map(name=>join('site',name));
  const fixture=await createWorkspaceFixture('jcm-fresh-site-',files);
  t.after(()=>fixture.clean());
  const dir=createPrivateRoot(join(fixture.root,'site'));await fixture.recordDirectory(dir);
  const key=join(dir,'key'),knownHosts=join(dir,'known_hosts'),site=join(dir,'site.json');
  writeFileSync(key,'isolated fixture',{mode:0o600});writeFileSync(knownHosts,'isolated host fixture',{mode:0o600});
  const ssh=windows?join(process.env.SystemRoot,'System32','OpenSSH','ssh.exe'):'/usr/bin/ssh';
  const common={sshSha256:digest(readFileSync(ssh)),knownHosts,knownSha256:digest(readFileSync(knownHosts))};
  const model='sample',hash=digest(model),machineSha256=digest('fixture worker'),revocationSha256=digest('fixture authority');
  const node={id:'node',name:'node',ip:[192,168,0,1].join('.'),user:'executor',ollamaHost:'127.0.0.1',
    memoryKiB:4194304,models:{[model]:hash},machineSha256};
  function open(configuration){writeFileSync(site,JSON.stringify(configuration),{mode:0o600});return openSshBackend(site);}
  const config={version:windows?4:3,...common,pending:join(dir,'pending.json')};
  const worker={...node,key,revocationSha256};
  const other={...worker,id:'second',ip:[192,168,0,2].join('.'),key:join(dir,'key2'),machineSha256:digest('other worker')};
  const saved={...config,nodes:[worker]};
  const job={device:'node',model,digest:hash,messages:[{role:'user',content:'sample'}],context:2048,maxTokens:32};
  const publicModel={name:model,digest:hash,size:100,details:{context_length:2048},capabilities:['completion']};
  const tags={models:[publicModel]};
  const peer={owner:authority,portBusy:false,terminal:true,dispatches:0,after:[],checks:0,calls:0};
  const inFlight=new Set();
  const spawn=t.mock.method(childProcess,'spawn',(_exe,args)=>{
    peer.calls++;
    assert.ok(args.includes('StrictHostKeyChecking=yes'));assert.ok(args.includes('UserKnownHostsFile='+knownHosts));
    const target=args.at(-2).endsWith('@'+other.ip)?other:worker;
    const command=args.at(-1);let out='',code=0,diagnostic='',paused;
    if(command.includes('acm-dispatch-fence')){
      if(!command.includes('--data-binary @-')) peer.onGate?.();
      assert.ok(command.includes(revocationSha256));assert.ok(command.includes(target.machineSha256));
      assert.ok(command.includes(' '+authority+' [a-f0-9]'));assert.ok(command.includes('127.0.0.1:11434'));
      if(peer.owner!==authority) code=51;
      else if(command.includes('--data-binary @-')){
        assert.ok(command.includes('flock -n 9'));assert.ok(command.includes('MemAvailable'));
        assert.ok(command.includes('acm-nx-h3'));peer.dispatches++;inFlight.add(target);
        if(target===worker&&peer.pause){peer.started.resolve();paused=peer.pause.promise;}
        out='HTTP/1.1 200 OK\r\n\r\n'+JSON.stringify({model,done:false,message:{role:'assistant',content:'ok'}})+'\n';
        if(peer.terminal) out+=JSON.stringify({model,done:true,done_reason:'stop',prompt_eval_count:3,eval_count:4})+'\n';
        code=peer.dispatchError??0;
      }else if(inFlight.has(target)){
        peer.checks++;
        code=peer.after.shift()??0;
        if(code===255) diagnostic=peer.diagnostic??'Connection reset by peer';
        if(!code) inFlight.delete(target);
      }
    }else if(command.includes('/proc/stat')){
      if(command.includes(' inventory')){
        peer.inventories?.push(target.id);
        if(peer.pause) assert.ok(command.includes(target.machineSha256));
        out=JSON.stringify({tags:peer.noTags?null:tags,ps:{models:[]}})+'\n';
      }
      out+=JSON.stringify(peer.noHost?null:{availableKiB:9000000,arch:peer.arch??'x86_64',cpuCores:4})+'\n';
    }
    else if(command.endsWith(' inventory')) out=JSON.stringify({tags,ps:{models:[]}});
    else if(command.includes('HTTPConnection')) out=JSON.stringify(tags);
    else throw Error('UNEXPECTED_FIXTURE_COMMAND');
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stderr:new PassThrough(),stdout:new PassThrough()});
    if(code==='wait'){
      child.kill=()=>setImmediate(()=>child.emit('close',null));
      peer.waiting=true;
    }else setImmediate(async()=>{if(paused) await paused;child.stdout.end(out);child.stderr.end(diagnostic);child.emit('close',code);});
    return child;
  });
  const connect=t.mock.method(net,'connect',()=>{
    const socket=Object.assign(new EventEmitter(),{setTimeout(){},destroy(){}});
    setImmediate(()=>peer.portBusy?socket.emit('connect'):socket.emit('error',Object.assign(Error(),{code:'ECONNREFUSED'})));
    return socket;
  });
  syncBuiltinESMExports();
  t.after(()=>{spawn.mock.restore();connect.mock.restore();syncBuiltinESMExports();});
  return {peer,job,denied,authority,open:()=>open(saved),reopen:()=>openSshBackend(site),
    pair:()=>{writeFileSync(other.key,'second fixture',{mode:0o600});return open({...config,parallel:2,nodes:[worker,other]});},
    monitor:()=>open({version:2,...common,key,nodes:[node]}),unfenced:()=>open({...config,nodes:[{...node,key}]})};
}

test('單次 SSH 分開處理採樣與模型失敗，不假設所有主機都是 ARM',async t=>{
  const {peer,monitor}=await siteFixture(t);
  const site=monitor();
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const [[row]]=await Promise.all([site.resources(),site.devices()]);
  assert.equal(peer.calls,1);
  assert.equal(row.platform,'linux-x64');assert.equal(row.metrics.cpuCores,4);
  assert.equal(row.models.length,1);
  now+=10000;peer.noTags=true;peer.arch='unknown';
  const [withoutModels]=await site.resources();
  assert.equal(withoutModels.status,'ONLINE');assert.equal(withoutModels.modelDataStale,true);
  assert.equal(withoutModels.platform,'unknown');assert.deepEqual(withoutModels.resident,[]);
  now+=10000;peer.noTags=false;peer.noHost=true;
  const [off]=await site.resources();
  assert.equal(off.status,'STALE');assert.equal(off.models[0].eligible,false);
  now+=10000;peer.noHost=false;peer.arch='aarch64';
  const [back]=await site.resources();
  assert.equal(back.platform,'linux-arm64');assert.equal(back.modelDataStale,false);
  assert.equal(peer.calls,4);
});

test('長工作期間只重新盤點另一台已識別的設備，失聯標為過期，恢復後能並行',async t=>{
  const {peer,job,pair,reopen}=await siteFixture(t);
  const site=pair();
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  assert.equal((await site.devices()).filter(row=>row.models[0].eligible).length,2);
  Object.assign(peer,{pause:Promise.withResolvers(),started:Promise.withResolvers(),inventories:[]});
  const started=site.generate(job,()=>{});
  try{
    await Promise.race([peer.started.promise,started]);
    now+=16000;peer.noHost=true;
    const rows=await site.devices();
    assert.equal(rows[1].status,'STALE');
    assert.equal(rows[1].models[0].eligible,false);
    assert.equal(rows[0].models[0].eligible,false);
    now+=10000;peer.noHost=false;
    const [busy,free]=await site.resources();
    assert.equal(busy.status,'ONLINE');assert.equal(busy.modelDataStale,true);
    assert.equal(busy.models[0].eligible,false);
    assert.equal(free.status,'ONLINE');assert.equal(free.models[0].eligible,true);
    assert.deepEqual(peer.inventories,['second','second']);
    assert.equal((await site.generate({...job,device:'second'},()=>{})).output,'ok');
    assert.equal(reopen().hold(),'PERSONAL_PENDING_HOLD');
  }finally{
    peer.pause.resolve();
    assert.equal((await started).output,'ok');
  }
  assert.equal(peer.dispatches,2);assert.equal(reopen().hold(),null);
});

test('新站點從唯讀盤點到設備排他授權，缺少完成幀跨重啟保留',async t=>{
  const {peer,job,open,monitor,unfenced,reopen,authority,denied}=await siteFixture(t);
  const reader=monitor();
  await assert.rejects(reader.generate(job),{code:denied});
  await assert.rejects(reader.prepareGpuTrial(),{code:'GPU_OFFLOAD_UNVERIFIED'});
  assert.throws(unfenced,{code:'PERSONAL_SITE_UNAVAILABLE'});
  const backend=open();
  await assert.rejects(backend.generate({...job,processor:'gpu'}),{code:'GPU_OFFLOAD_UNVERIFIED'});
  peer.owner='held';
  assert.equal((await backend.devices())[0].models[0].eligible,false);
  for(peer.owner of ['held',authority==='windows'?'linux':'windows']) await assert.rejects(backend.generate(job,()=>{}),{code:denied});
  peer.owner=authority;peer.portBusy=true;
  await assert.rejects(backend.generate(job,()=>{}),{code:'FORMAL_STATE_NEEDS_CHECK'});
  assert.equal(peer.dispatches,0);peer.portBusy=false;
  assert.equal((await backend.generate(job,()=>{})).output,'ok');assert.equal(backend.hold(),null);
  peer.terminal=false;
  await assert.rejects(backend.generate(job,()=>{}));
  assert.equal(reopen().hold(),'PERSONAL_PENDING_HOLD');
  assert.equal(peer.dispatches,2);assert.equal(peer.checks,1);
});

test('最終身分核對期間保護埠被占用，不啟動推論，亦不插入同機盤點',async t=>{
  const {peer,job,open,reopen}=await siteFixture(t);
  const site=open();
  let gates=0,poll;
  peer.inventories=[];
  peer.onGate=()=>{
    if(++gates===2){
      // 在正式派送前製造一次背景採樣，並模擬舊服務這時才占用埠。
      poll=site.devices();
      peer.portBusy=true;
    }
  };
  await assert.rejects(site.generate(job,()=>{}),{code:'FORMAL_STATE_NEEDS_CHECK'});
  await poll;
  assert.ok(poll);assert.equal(peer.dispatches,0);assert.deepEqual(peer.inventories,[]);
  assert.equal(reopen().hold(),null);
});

test('已收到可信終態，事後唯讀核對遇到連線重設可恢復，不重播推論',async t=>{
  const {peer,job,open,reopen}=await siteFixture(t);
  const backend=open(),chunks=[];
  peer.after=[255,255];
  const result=await backend.generate(job,chunk=>chunks.push(chunk));
  assert.equal(result.output,'ok');assert.deepEqual(chunks,['ok']);
  assert.equal(peer.dispatches,1);assert.equal(peer.checks,3);
  assert.equal(reopen().hold(),null);
});

for(const [name,failures,checks] of [
  ['持續斷線',{after:[255,255,255,0]},3],['派送途中失聯',{dispatchError:255},0],
  ['程序逾時',{after:['wait',0]},1],['主機錯誤夾帶連線診斷',{after:[255,0],diagnostic:'Host key verification failed.\nConnection reset by peer'},1],
  ['已收到輸出卻回傳前置錯誤碼',{dispatchError:45},0],
  ['CPU 不採認 GPU 特有的結束碼',{dispatchError:48},0],
  ['事後授權改變',{after:[51,0]},1],['主機身分核對失敗',{after:[255,0],diagnostic:'Host key verification failed.'},1]
]) test(name+'不重播、不放行、重開仍保留 HOLD',async t=>{
  const {peer,job,open,reopen}=await siteFixture(t);
  const backend=open();
  Object.assign(peer,failures);
  if(failures.after?.[0]==='wait'){
    const later=globalThis.setTimeout;
    t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>later(fn,peer.waiting?1:ms,...args));
  }
  await assert.rejects(backend.generate(job,()=>{}),error=>{
    assert.equal(error.held,true);
    assert.deepEqual(error.terminalUsage,failures.dispatchError?undefined:{prompt_tokens:3,completion_tokens:4,total_tokens:7});
    return true;
  });
  assert.equal(peer.dispatches,1);assert.equal(peer.checks,checks);
  assert.equal(reopen().hold(),'PERSONAL_PENDING_HOLD');
});

for(const action of ['install','delete']) test('私人模型 '+action+' 只在正確回條後重查，不以閒置代替提交證據',async t=>{
  const model=digest('private model'),state=action==='install'?'INSTALLED':'REMOVED';
  for(const [name,receipt] of [
    ['success',{state,digest:model}],['missing',null],['wrong',{state,digest:digest('wrong')}],
    ['state',{state:'ALREADY_INSTALLED',digest:model}],['lost',undefined],['malformed','partial']
  ]){
    const fixture=await createWorkspaceFixture('jcm-model-ack-', ['pending.json']);
    t.after(()=>fixture.clean());
    const options={root:pinPath(fixture.root,'directory'),path:join(fixture.root,'pending.json'),limit:1,nodes:['worker']};
    const reservations=createPersonalReservations(options);
    let sent=0,checks=0;
    const run=()=>changeReservedModel(reservations,{device:'worker',action,digest:model},async()=>{
      assert.equal(reservations.hasSlot('worker','cpu'),false);
    },async()=>{
      sent++;assert.equal(reservations.count,1);
      if(receipt===undefined) throw Object.assign(Error('lost'),{transportInterrupted:true});
      return typeof receipt==='string'?receipt:JSON.stringify(receipt);
    },async()=>{
      if(++checks===1) throw Object.assign(Error('reset'),{transportInterrupted:true});
      assert.equal(reservations.count,1);
    });
    if(name==='success') assert.deepEqual(await run(),receipt);
    else await assert.rejects(run(),{held:true});
    assert.equal(sent,1);assert.equal(checks,name==='success'?2:0);
    assert.equal(createPersonalReservations(options).hold(),name==='success'?null:'PERSONAL_PENDING_HOLD');
  }
});

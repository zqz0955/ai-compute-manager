import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import net from 'node:net';
import {EventEmitter} from 'node:events';
import {readFileSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {openSshBackend} from '../src/personal-ssh.mjs';
import {createPrivateRoot} from '../tools/lock.mjs';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';
import {digest} from '../tools/files.mjs';

test('全新 Windows 站點從唯讀盤點到設備排他授權；清場失敗跨重啟保留',
  {skip:process.platform!=='win32'},async t=>{
  const files=['site.json','key','known_hosts','pending.json'].map(name=>join('site',name));
  const fixture=await createWorkspaceFixture('jcm-fresh-site-',files);
  t.after(()=>fixture.clean());
  const dir=createPrivateRoot(join(fixture.root,'site'));await fixture.recordDirectory(dir);
  const key=join(dir,'key'),knownHosts=join(dir,'known_hosts'),site=join(dir,'site.json');
  writeFileSync(key,'isolated fixture');writeFileSync(knownHosts,'isolated host fixture');
  const ssh=join(process.env.SystemRoot,'System32','OpenSSH','ssh.exe');
  const common={sshSha256:digest(readFileSync(ssh)),knownHosts,knownSha256:digest(readFileSync(knownHosts))};
  const model='sample',hash=digest(model),machineSha256=digest('fixture worker'),revocationSha256=digest('fixture authority');
  const node={id:'node',name:'node',ip:[192,168,0,1].join('.'),user:'executor',ollamaHost:'127.0.0.1',
    memoryKiB:4194304,models:{[model]:hash},machineSha256};
  function open(configuration){writeFileSync(site,JSON.stringify(configuration));return openSshBackend(site);}
  const monitor=open({version:2,...common,key,nodes:[node]});
  await assert.rejects(monitor.generate({device:'node',model}),{code:'DISPATCH_AUTHORITY_REQUIRED'});
  await assert.rejects(monitor.prepareGpuTrial(),{code:'GPU_OFFLOAD_UNVERIFIED'});
  const config={version:4,...common,pending:join(dir,'pending.json')};
  assert.throws(()=>open({...config,nodes:[{...node,key}]}),{code:'PERSONAL_SITE_UNAVAILABLE'});
  const worker={...node,key,revocationSha256};
  const saved={...config,nodes:[worker]};
  const backend=open(saved);
  const job={device:'node',model,digest:hash,messages:[{role:'user',content:'sample'}],context:2048,maxTokens:32};
  await assert.rejects(backend.generate({...job,processor:'gpu'}),{code:'GPU_OFFLOAD_UNVERIFIED'});
  const publicModel={name:model,digest:hash,size:100,details:{context_length:2048},capabilities:['completion']};
  const tags={models:[publicModel]};
  let owner='held',portBusy=false,terminal=true,dispatches=0;
  const spawn=t.mock.method(childProcess,'spawn',(_exe,args)=>{
    assert.ok(args.includes('StrictHostKeyChecking=yes'));assert.ok(args.includes('UserKnownHostsFile='+knownHosts));
    const command=args.at(-1);let out='',code=0;
    if(command.includes('acm-dispatch-fence')){
      assert.ok(command.includes(revocationSha256));assert.ok(command.includes(machineSha256));
      assert.ok(command.includes(' windows [a-f0-9]'));assert.ok(command.includes('127.0.0.1:11434'));
      if(owner!=='windows') code=51;
      else if(command.includes('--data-binary @-')){
        assert.ok(command.includes('flock -n 9'));assert.ok(command.includes('MemAvailable'));
        assert.ok(command.includes('acm-nx-h3'));dispatches++;
        out='HTTP/1.1 200 OK\r\n\r\n'+JSON.stringify({model,done:false,message:{role:'assistant',content:'ok'}})+'\n';
        if(terminal) out+=JSON.stringify({model,done:true,done_reason:'stop'})+'\n';
      }
    }else if(command.includes('/proc/stat')) out=JSON.stringify({availableKiB:9000000});
    else if(command.endsWith(' inventory')) out=JSON.stringify({tags,ps:{models:[]}});
    else if(command.includes('HTTPConnection')) out=JSON.stringify(tags);
    else throw Error('UNEXPECTED_FIXTURE_COMMAND');
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stderr:new PassThrough(),stdout:new PassThrough()});
    setImmediate(()=>{child.stdout.end(out);child.stderr.end();child.emit('close',code);});return child;
  });
  const connect=t.mock.method(net,'connect',()=>{
    const socket=Object.assign(new EventEmitter(),{setTimeout(){},destroy(){}});
    setImmediate(()=>portBusy?socket.emit('connect'):socket.emit('error',Object.assign(Error(),{code:'ECONNREFUSED'})));
    return socket;
  });
  syncBuiltinESMExports();
  try{
    assert.equal((await backend.devices())[0].models[0].eligible,false);
    for(owner of ['held','linux']) await assert.rejects(backend.generate(job,()=>{}),{code:'DISPATCH_AUTHORITY_REQUIRED'});
    owner='windows';portBusy=true;
    await assert.rejects(backend.generate(job,()=>{}),{code:'FORMAL_STATE_NEEDS_CHECK'});
    assert.equal(dispatches,0);portBusy=false;
    assert.equal((await backend.generate(job,()=>{})).output,'ok');assert.equal(backend.hold(),null);
    terminal=false;
    await assert.rejects(backend.generate(job,()=>{}));
    assert.equal(openSshBackend(site).hold(),'PERSONAL_PENDING_HOLD');
    assert.equal(dispatches,2);
  }finally{spawn.mock.restore();connect.mock.restore();syncBuiltinESMExports();}
});

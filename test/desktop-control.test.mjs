import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {join} from 'node:path';
import test from 'node:test';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';
import {readJson} from '../tools/files.mjs';

test('桌面只在安裝鎖擁有者接收的同一條連線送出控制請求', {skip:process.platform!=='win32',timeout:60_000},async t=>{
  const {desktopCommand}=await import('../tools/desktop-control.mjs');
  const files=['config.json','tokens.json','install-manifest.json','storage-seal.json','maintenance.lock',
    ...['controller','telemetry','personal'].flatMap(name=>['','-wal','-shm','-journal'].map(x=>join('data',name+'.sqlite'+x)))];
  const fixture=await createWorkspaceFixture('jcm-desktop-',files.map(name=>join('install',name)));
  t.after(()=>fixture.clean());
  const root=join(fixture.root,'install');
  const cli=(...args)=>JSON.parse(execFileSync(process.execPath,['tools/rc.mjs',...args],{windowsHide:true,encoding:'utf8'}));
  cli('setup',root,'--personal','--port=0');
  await fixture.recordDirectory(root);
  await fixture.recordDirectory(join(root,'data'));
  const config=readJson(join(root,'config.json'));
  const operator=cli('token','issue',root,'operator','personal:read,personal:stop').token;
  let accepted=0,bytes=0;
  const other=createServer(socket=>{
    accepted++;
    socket.on('data',data=>{bytes+=data.length;socket.end();});
    socket.on('error',()=>{});
  });
  other.listen(0,'127.0.0.1');
  await once(other,'listening');
  other.unref();
  const otherPort=other.address().port;
  try{
    await assert.rejects(desktopCommand(config,otherPort,'stop',operator),/PERSONAL_OWNER_UNVERIFIED/);
    assert.equal(accepted,0);
    const child=spawn(process.execPath,['--input-type=module','-e',[
      "import {startService} from './server.mjs';",
      'const app=await startService(process.argv[1],{audit:()=>{},requestStop:close=>void close()});',
      "process.once('disconnect',()=>void app.close());",
      "app.server.once('close',()=>{if(process.connected)process.disconnect();});",
      'process.send(app.info.port);'
    ].join('\n'),config.pin.path],{windowsHide:true,stdio:['ignore','ignore','inherit','ipc']});
    const closed=once(child,'exit');
    try{
      const [port]=await Promise.race([once(child,'message'),closed.then(()=>[0])]);
      assert.ok(port>0);
      await assert.rejects(desktopCommand(config,otherPort,'browser-ticket',operator),/PERSONAL_OWNER_UNVERIFIED/);
      assert.equal(accepted,1);
      assert.equal(bytes,0);
      const reply=await desktopCommand(config,port,'browser-ticket',operator);
      assert.ok(typeof reply.ticket==='string'&&reply.ticket.length===43);
      assert.equal((await desktopCommand(config,port,'stop',operator)).status,'STOPPING');
      assert.equal(bytes,0);
    }finally{
      if(child.connected) child.disconnect();
      assert.equal((await closed)[0],0);
    }
  }finally{other.close();}
});

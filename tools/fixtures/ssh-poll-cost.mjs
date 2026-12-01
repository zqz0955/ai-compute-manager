// Linux 唯讀站點的派工計數，SSH 封包與主機讀數使用替身，不會連到任何設備。
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import fs,{readFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join,resolve} from 'node:path';
import {PassThrough} from 'node:stream';
import {pathToFileURL} from 'node:url';
import {createWorkspaceFixture} from './workspace-fixture.mjs';
import {digest} from '../files.mjs';

assert.equal(process.platform,'linux');
const fixture=await createWorkspaceFixture('jcm-ssh-poll-',[]);
const ssh='/usr/bin/ssh',key=await fixture.createFile('test-key','fixture'),knownHosts=await fixture.createFile('hosts','fixture');
const site=await fixture.createFile('site.json',JSON.stringify({version:2,key,knownHosts,knownSha256:digest('fixture'),
  sshSha256:digest(readFileSync(ssh)),nodes:[{id:'test',name:'test',ip:[192,168,0,1].join('.'),user:'fixture',
    ollamaHost:'127.0.0.1',memoryKiB:8388608,models:{}}]}));
const originalSpawn=childProcess.spawn,originalNow=Date.now,originalRead=fs.readFileSync;
let clock=originalNow(),launches=0,sshBinaryReads=0;
try{
  Date.now=()=>clock;
  fs.readFileSync=(path,...args)=>{if(path===ssh) sshBinaryReads++;return originalRead(path,...args);};
  childProcess.spawn=(exe,args)=>{
    assert.equal(exe,ssh);assert.ok(args.includes('StrictHostKeyChecking=yes'));
    const cmd=args.at(-1),sample={availableKiB:9000000},inventory={models:[]};
    let data;
    if(cmd.includes('/proc/stat')) data=sample;
    else if(cmd.endsWith(' inventory')) data={tags:inventory,ps:inventory};
    else if(cmd.includes('HTTPConnection')||cmd.endsWith('/api/ps')) data=inventory;
    else throw Error('UNEXPECTED_FIXTURE_COMMAND');
    launches++;
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
    setImmediate(()=>{child.stdout.end(JSON.stringify(data));child.stderr.end();child.emit('close',0);});
    return child;
  };
  syncBuiltinESMExports();
  const {openSshBackend}=await import(pathToFileURL(resolve('src/personal-ssh.mjs')));
  const backend=openSshBackend(site),perPoll=[];
  sshBinaryReads=0;
  for(let poll=0;poll<4;poll++){
    const before=launches;
    const [node]=await backend.resources();
    assert.equal(node.status,'ONLINE');assert.equal(node.metrics.availableKiB,9000000);
    assert.equal(node.sampledAt,clock);assert.equal(node.ollama,'ONLINE');
    perPoll.push(launches-before);clock+=10000;
  }
  assert.equal(backend.hold(),'LINUX_PERSONAL_CUTOVER_REQUIRED');
  console.log(JSON.stringify({transport:'fixture',samples:4,perPoll,sshLaunches:launches,sshBinaryReads}));
}finally{
  childProcess.spawn=originalSpawn;Date.now=originalNow;fs.readFileSync=originalRead;syncBuiltinESMExports();await fixture.clean();
}

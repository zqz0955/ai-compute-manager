import {readFileSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {hasKeys} from '../src/inference-http.mjs';
import {sshExe,siteProfile} from '../src/personal-ssh.mjs';
import {digest,readJson,writeFresh,writeNewJson} from './files.mjs';
import {absoluteLocalPath,assertPinned,assertPrivateInstallation,createPrivateRoot,pinPath} from './lock.mjs';

// RFC 8709 §4。只匯入設備端已核對的 Ed25519 公鑰。不得向尚未信任的設備索取身分。
function publicKey(row){
  const key=/^ssh-ed25519 ([A-Za-z0-9+/]{68})(?:[ \t]+[^\r\n]*)?$/.exec(row.hostKey);
  const bytes=key&&Buffer.from(key[1],'base64');
  if(!bytes||bytes.readUInt32BE(0)!==11||bytes.subarray(4,15).toString()!=='ssh-ed25519'||
     bytes.readUInt32BE(15)!==32||bytes.subarray(19).every(v=>!v)) throw Error('UNSUPPORTED_HOST_KEY');
  const expected='SHA256:'+Buffer.from(digest(bytes),'hex').toString('base64').slice(0,-1);
  if(expected!==row.fingerprint) throw Error('HOST_FINGERPRINT_MISMATCH');
  return 'ssh-ed25519 '+key[1];
}

export function createMonitorSite(input,output){
  const source=absoluteLocalPath(input);
  assertPrivateInstallation(dirname(source),[source]);
  const {value:plan,pin}=readJson(source);
  if(!hasKeys(plan,['key','nodes'])||!Array.isArray(plan.nodes)||!plan.nodes.length||plan.nodes.length>8)
    throw Error('INVALID_MONITOR_PLAN');
  const key=absoluteLocalPath(plan.key);
  const hosts=[];
  const nodes=plan.nodes.map(row=>{
    if(!hasKeys(row,['id','name','ip','user','memoryGiB','hostKey','fingerprint'])||
       typeof row.hostKey!=='string'||typeof row.id!=='string'||typeof row.user!=='string'||
       row.user==='root'||!Number.isInteger(row.memoryGiB)||row.memoryGiB<4||row.memoryGiB>64)
      throw Error('INVALID_MONITOR_NODE');
    hosts.push(row.ip+' '+publicKey(row)+'\n');
    return {id:row.id,name:row.name??row.id,ip:row.ip,user:row.user,
      ollamaHost:'127.0.0.1',memoryKiB:row.memoryGiB*1024**2,models:{}};
  });
  const known=hosts.join('');
  const profile={version:2,sshSha256:digest(readFileSync(sshExe)),key,nodes,
    knownHosts:join(output,'known_hosts'),knownSha256:digest(known)};
  // 與正式服務共用站點驗證，不以建置成功代表取得連線或推論資格。
  siteProfile(profile);
  assertPrivateInstallation(dirname(key),[key]);
  pinPath(key,'file');
  assertPinned(pin);
  const root=pinPath(createPrivateRoot(output),'directory');
  writeFresh(profile.knownHosts,fd=>writeFileSync(fd,known));
  assertPinned(root);
  writeNewJson(join(root.path,'site.json'),profile);
  return {status:'MONITOR_SITE_CREATED',nodes:nodes.length,connected:false,dispatch:false};
}

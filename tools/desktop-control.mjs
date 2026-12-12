import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {request} from 'node:http';
import {connect} from 'node:net';
import {dirname,join} from 'node:path';
import {promisify} from 'node:util';
import {readJson} from './files.mjs';
import {samePin,assertPrivateInstallation,lockFileName,absoluteLocalPath} from './lock.mjs';
import {boundLock,marker,verifyInstallationManifest} from './manifest.mjs';

const host='127.0.0.1';
const inspect=promisify(execFile);

// 先建立不帶資料的連線，核對該對連線的接收方。只檢查 LISTEN 再重連會留下換手空窗。
async function verifiedSocket(config,port){
  let socket;
  try{
    if(process.platform!=='win32'||config.value.personal!==true||config.value.mode!=='read-only'||
       !Number.isInteger(port)||port<1||port>65535||(config.value.port!==0&&config.value.port!==port)) throw Error();
    const root=dirname(config.pin.path);
    assertPrivateInstallation(root,[config.pin.path,join(root,marker),join(root,lockFileName),join(root,'data')]);
    const manifest=verifyInstallationManifest(root);
    const lock=boundLock({root,config,manifest});
    socket=connect({host,port,signal:AbortSignal.timeout(12_000)});
    socket.on('error',()=>{});
    await once(socket,'connect');
    const powershell=absoluteLocalPath(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'));
    const script=`
$ErrorActionPreference='Stop'
$connection=@(Get-NetTCPConnection -State Established -LocalAddress 127.0.0.1 -LocalPort ${port} -RemoteAddress 127.0.0.1 -RemotePort ${socket.localPort})
if ($connection.Count -ne 1 -or $connection[0].OwningProcess -ne ${lock.value.pid}) {exit 1}
$owner=Get-Process -Id ${lock.value.pid}
if ($owner.Path -ne $env:ACM_DESKTOP_NODE -or ([DateTimeOffset]$owner.StartTime).ToUnixTimeMilliseconds() -gt ${lock.pin.id.mtimeMs}) {exit 1}
'ACM_PEER_OK'`;
    const {stdout}=await inspect(powershell,['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
      {env:{...process.env,ACM_DESKTOP_NODE:process.execPath},timeout:6500,windowsHide:true,maxBuffer:4096});
    if(stdout.trim()!=='ACM_PEER_OK'||socket.destroyed||!socket.writable) throw Error();
    for(const item of [lock,config,manifest]){
      const current=readJson(item.pin.path);
      if(!samePin(item.pin,current.pin)||current.sha256!==item.sha256) throw Error();
    }
    return socket;
  }catch{
    socket?.destroy();
    throw Error('PERSONAL_OWNER_UNVERIFIED');
  }
}

export async function desktopCommand(config,port,action,token){
  if(!['browser-ticket','stop'].includes(action)) throw Error('PERSONAL_USAGE');
  const socket=await verifiedSocket(config,port);
  try{
    const call=request({host,port,path:'/acm/v2/'+action,method:'POST',createConnection:()=>socket,
      headers:{authorization:'Bearer '+token,connection:'close'},signal:AbortSignal.timeout(5000)});
    const reply=once(call,'response');
    // 已收到標頭後出錯仍須結束讀取，避免失去 request 的錯誤監聽器。
    call.on('error',()=>socket.destroy());
    call.end();
    const [response]=await reply;
    const parts=[];
    let size=0;
    for await(const part of response){
      if((size+=part.length)>4096) throw Error('PERSONAL_SERVICE_CHECK_FAILED');
      parts.push(part);
    }
    const body=JSON.parse(Buffer.concat(parts).toString('utf8'));
    if(response.statusCode!==200) throw Error(body?.error?.code??'PERSONAL_SERVICE_CHECK_FAILED');
    if(action==='browser-ticket'&&!/^[A-Za-z0-9_-]{43}$/.test(body?.ticket??'')) throw Error('PERSONAL_SERVICE_CHECK_FAILED');
    return body;
  }finally{socket.destroy();}
}

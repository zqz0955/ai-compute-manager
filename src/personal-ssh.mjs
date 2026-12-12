import {spawn} from 'node:child_process';
import {readFileSync,readdirSync} from 'node:fs';
import {connect,isIPv4} from 'node:net';
import {basename,dirname,join} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {digest,readJson,snapshotFile} from '../tools/files.mjs';
import {absoluteLocalPath,assertPinned,assertPrivateInstallation,pinPath,samePin} from '../tools/lock.mjs';
import {fail} from './api-error.mjs';
import {generationFrames,jsonStream} from './personal-ollama-stream.mjs';
import {hasKeys} from './inference-http.mjs';
import {createPersonalReservations} from './personal-reservations.mjs';
import {staleSample,workspaceSample} from './personal-observations.mjs';
import {residentGpuPool} from './resident-gpu-pool.mjs';
import {contexts,maximumOutput,memoryFloorKiB,modelAvailability,gpuAvailability,personalModelId} from './personal-limits.mjs';

const sha=/^[0-9a-f]{64}$/;
const stateFiles=['workbench-v04.sqlite','workbench-v04.sqlite-wal','nodes-v0.2.json'];
export const sshExe=process.platform==='win32'?join(process.env.SystemRoot||'C:/Windows','System32','OpenSSH','ssh.exe'):'/usr/bin/ssh';
const curl="curl -q --noproxy '*' --silent --show-error --fail ";
const maximum=2*1024*1024;
export const nxGpuModel='qwen3.5:2b-q4_K_M';
const python=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const processSource=python('./ollama-process.py');
const gpuSource=processSource+'\n'+python('./personal-gpu.py');
const privateSource=processSource+'\n'+python('./private-ollama.py');
const metadataSource=readFileSync(new URL('./personal-ollama-metadata.py',import.meta.url),'utf8');
const storeCapacitySource=readFileSync(new URL('./model-store-capacity.py',import.meta.url),'utf8');
const shellQuote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'";
const gpuCommand=(action,resident=false)=>'timeout -k 12 130 python3 -I -B -c '+shellQuote(gpuSource)+' '+action+(resident?' resident':'');
const metadataCommand=(node,pins,seconds=8)=>'timeout -k 1 '+seconds+' python3 -I -B -c '+shellQuote(metadataSource)+' '+
  shellQuote(node.ollamaHost+':11434')+' '+shellQuote(JSON.stringify(pins));
const safeInt=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const deviceLibrary='/var/lib/acm-models';
const privatePrefix='private/';
const privateCommand=(node,action,args=[],seconds=action==='generate'?250:16)=>'timeout -k 16 '+seconds+
  ' python3 -I -B -c '+shellQuote(privateSource)+' '+[action,deviceLibrary,node.privateModels.engineSha256,
    String(node.privateModels.quotaBytes),...args.map(String)].map(shellQuote).join(' ');

function privateAddress(ip){
  return isIPv4(ip)&&/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
}

export function siteProfile(value){
  const linux=process.platform==='linux';
  const resident=linux&&value?.version===3;
  const fenced=resident||!linux&&value?.version===4;
  const legacy=!linux&&value?.version===1;
  const monitor=value?.version===2;
  const localMachine=resident?digest(readFileSync('/etc/machine-id')):null;
  const common=['version','sshSha256','knownHosts','knownSha256','key','nodes'];
  const live=['pending','parallel'];
  const fields=fenced?[...common.filter(key=>key!=='key'),...live]:
    monitor?common:[...common,...live,'managed','baseline','legacyConfig'];
  if(!(fenced||legacy||monitor)||!hasKeys(value,fields)||
    (value.parallel!==undefined&&value.parallel!==2)||
    !sha.test(value.sshSha256??'')||!sha.test(value.knownSha256??'')||
    (legacy&&(!hasKeys(value.baseline,stateFiles)||stateFiles.some(name=>!sha.test(value.baseline[name]??''))))||
    !Array.isArray(value.nodes)||!value.nodes.length||value.nodes.length>8||
    (value.parallel===2&&value.nodes.length!==2)) throw fail('PERSONAL_SITE_UNAVAILABLE');
  const paths=fenced?['knownHosts','pending']:monitor?['knownHosts','key']:['knownHosts','key','managed','legacyConfig','pending'];
  for(const field of paths) value[field]=absoluteLocalPath(value[field]);
  if(!monitor&&basename(value.pending)!=='pending.json') throw fail('PERSONAL_SITE_UNAVAILABLE');
  const nodes=new Map();
  const addresses=new Set();
  const machineIds=new Set();
  for(const node of value.nodes){
    const nodeFields=['id','name','ip','user','ollamaHost','memoryKiB','models','maxContext','maxOutput','gpu','machineSha256'];
    if(!hasKeys(node,fenced?[...nodeFields,'key','revocationSha256',...(resident?['privateModels']:[])]:nodeFields)||
      !/^[a-z][a-z0-9-]{0,23}$/.test(node.id??'')||nodes.has(node.id)||['windows-local','controller-local','auto'].includes(node.id)||
      typeof node.name!=='string'||!node.name.trim()||node.name.length>60||
      !privateAddress(node.ip)||addresses.has(node.ip)||!/^[a-z_][a-z0-9_-]{0,31}$/.test(node.user??'')||
      ![node.ip,'127.0.0.1'].includes(node.ollamaHost)||
      !Number.isSafeInteger(node.memoryKiB)||node.memoryKiB<4194304||node.memoryKiB>67108864||
      ((fenced||value.parallel===2)&&(!sha.test(node.machineSha256??'')||machineIds.has(node.machineSha256)))||
      (value.version===4&&(node.user==='root'||'gpu' in node))||
      ('machineSha256' in node&&(typeof node.machineSha256!=='string'||!sha.test(node.machineSha256)))||
      ('gpu' in node&&(node.id!=='nx'||node.ollamaHost!=='127.0.0.1'||node.gpu!==true||
        monitor||resident&&(!node.privateModels||node.machineSha256!==localMachine)))||
      ('privateModels' in node&&(!hasKeys(node.privateModels,['engineSha256','quotaBytes'])||
        !sha.test(node.privateModels.engineSha256??'')||!Number.isSafeInteger(node.privateModels.quotaBytes)||
        node.privateModels.quotaBytes<512*1024**2||node.privateModels.quotaBytes>512*1024**3))||
      (fenced&&!sha.test(node.revocationSha256??''))||
      ('maxContext' in node&&!contexts.includes(node.maxContext))||
      ('maxOutput' in node&&(!Number.isSafeInteger(node.maxOutput)||node.maxOutput<1||node.maxOutput>maximumOutput))||
      !node.models||typeof node.models!=='object'||Array.isArray(node.models)||
      Object.entries(node.models).length>16||
      Object.entries(node.models).some(([name,hash])=>!personalModelId.test(name)||typeof hash!=='string'||!sha.test(hash)))
      throw fail('PERSONAL_SITE_UNAVAILABLE');
    addresses.add(node.ip);
    machineIds.add(node.machineSha256);
    if(fenced) node.key=absoluteLocalPath(node.key);
    nodes.set(node.id,{maxContext:4096,maxOutput:512,...node,endpoint:'http://'+node.ollamaHost+':11434/api/',
      controllerHost:resident&&node.machineSha256===localMachine});
  }
  if(fenced&&new Set([...nodes.values()].map(node=>linux?node.key:node.key.toLowerCase())).size!==nodes.size) throw fail('PERSONAL_SITE_UNAVAILABLE');
  return {...value,nodes,resident,fenced,legacy};
}

const get=(node,route)=>curl+'--max-time 5 '+node.endpoint+route;
const isEmpty=node=>get(node,'ps')+
  " | python3 -I -B -c 'import json,sys; sys.exit(json.load(sys.stdin).get(\"models\") != [])'";
// 共置的 NX 僅接受目前這個常駐控制器 PID，其他 ACM 服務仍保留資源封鎖。
const ownedUnit=node=>node.controllerHost?String.raw`test "$(printf '%s\n' "$units" | awk '{print $1}')" = acm-controller.service &&
  test "$(systemctl show acm-controller.service -p MainPID --value)" = ${process.pid}`:'test -z "$units"';
const privateIdle=node=>node.privateModels?`test -O ${deviceLibrary} && test -x ${deviceLibrary} && test ! -L ${deviceLibrary} &&
  test ! -e ${deviceLibrary}/active-engine && test ! -L ${deviceLibrary}/active-engine && `:'';
const idle=node=>String.raw`${privateIdle(node)}sockets=$(ss -H -tn state established sport = :11434) && test -z "$sockets" &&
  (${isEmpty(node)}) &&
  stages=$(find /opt -maxdepth 1 \( -name 'acm-nx-h3-*-v1' -o -name 'acm-nx-legacy-cpu-v1' -o -name 'acm-nx-legacy-cpu-stage-v1' \
    -o -name 'acm-h3-ready-v1' -o -name 'acm-h3-ready-stage-v1' \) -print -quit) && test -z "$stages" &&
  units=$(systemctl list-units --state=running --no-legend --no-pager 'acm*.service') && (${ownedUnit(node)})`;
const machineGate=node=>node.machineSha256?`machine=$(sha256sum /etc/machine-id) && test "\${machine%% *}" = ${node.machineSha256} || exit 50\n`:'';
const authorityGate=node=>String.raw`lease=/etc/ssh/acm-dispatch-fence
  test ! -L "$lease" && test "$(stat -c '%u:%a' -- "$lease")" = 0:755 &&
  test ! -L "$lease/revoked.keys" && test -f "$lease/revoked.keys" &&
  test "$(stat -c '%u:%a:%h' -- "$lease/revoked.keys")" = 0:644:1 &&
  grep -Eq '^# ACM-dispatch-fence 1 [1-9][0-9]{0,14} ${process.platform==='win32'?'windows':'linux'} [a-f0-9]{64}$' "$lease/revoked.keys" &&
  printf '%s  %s\n' '${node.revocationSha256}' "$lease/revoked.keys" | sha256sum --status -c -
`;
// 只接既有的單一 Ollama 監聽。Nano A 使用釘選設備的私有位址。
const listenerGate=node=>String.raw`listeners=$(ss -H -ltn 'sport = :11434') &&
  test "$(printf '%s\n' "$listeners" | awk '{print $4}')" = '${node.ollamaHost}:11434'`;
const residentGate=node=>'('+authorityGate(node)+') || exit 51\n('+listenerGate(node)+') || exit 44\n';
const modelGate=(node,model,hash,size,context)=>metadataCommand(node,{[model]:hash})+
  ' '+shellQuote(model)+' '+size+' '+context;

const sampleCommand="python3 -I -B -c '"+String.raw`
import glob, json, os, time
def read(path):
    with open(path, encoding="utf-8") as stream:
        return stream.read()
def ticks():
    return [int(x) for x in read("/proc/stat").splitlines()[0].split()[1:9]]
before=ticks()
time.sleep(.2)
delta=[b-a for a,b in zip(before,ticks())]
total=sum(delta)
mem={}
for line in read("/proc/meminfo").splitlines():
    key, _, val=line.partition(":")
    if key in ("MemTotal","MemAvailable","SwapTotal","SwapFree"):
        mem[key]=int(val.split()[0])*1024
disk=os.statvfs("/")
available=mem.get("MemAvailable")
temps=[]
for path in glob.glob("/sys/class/thermal/thermal_zone*/temp")[:128]:
    try:
        value=int(read(path))/1000
        if -40<=value<=200: temps.append(value)
    except (OSError, ValueError): pass
gpu=None
for path in ("/sys/devices/platform/17000000.gpu/load","/sys/devices/17000000.ga10b/load"):
    try:
        value=int(read(path))/10
        if 0<=value<=100: gpu=value; break
    except (OSError, ValueError): pass
print(json.dumps(dict(arch=os.uname().machine,cpuCores=os.cpu_count(),
    cpuPercent=100*(total-delta[3]-delta[4])/total if total>0 and min(delta)>=0 else None,
    ramBytes=mem["MemTotal"],ramUsedBytes=None if available is None else mem["MemTotal"]-available,
    availableKiB=None if available is None else available//1024,
    swapBytes=mem["SwapTotal"],swapUsedBytes=mem["SwapTotal"]-mem["SwapFree"],
    diskBytes=disk.f_blocks*disk.f_frsize,diskUsedBytes=(disk.f_blocks-disk.f_bfree)*disk.f_frsize,
    gpuPercent=gpu,temperatureC=max(temps) if temps else None)))
`+"'";

const portOccupied=port=>new Promise((resolve,reject)=>{
  const socket=connect({host:'127.0.0.1',port});
  const done=value=>{socket.destroy();resolve(value);};
  socket.once('connect',()=>done(true));
  socket.once('error',error=>error.code==='ECONNREFUSED'?done(false):reject(fail('FORMAL_STATE_NEEDS_CHECK')));
  socket.setTimeout(750,()=>{socket.destroy();reject(fail('FORMAL_STATE_NEEDS_CHECK'));});
});

// 只重做唯讀事後核對。操作本身、程序逾時及任何身分不明的結果都不重試。
async function confirmRelease(check){
  const retries=[250,750];
  for(let attempt=0;;attempt++){
    try{return await check(attempt?{timeout:5000}:undefined);}
    catch(error){
      if(!error.transportInterrupted||attempt>=retries.length) throw Object.assign(error,{held:true});
      await delay(retries[attempt]);
    }
  }
}

export async function changeReservedModel(reservations,{device,action,digest},admit,send,check){
  if(!['install','delete'].includes(action)||!sha.test(digest)) throw fail('BAD_REQUEST');
  const state=action==='install'?'INSTALLED':'REMOVED';
  const release=reservations.reserve({device,model:digest,processor:'cpu'});
  let clean=true;
  try{
    await admit();
    let output;
    clean=false;
    try{output=await send();}
    catch(error){
      // 只承認守門拒絕或執行器明確否決的結束碼。未知錯誤即使事後已閒置也不能放行。
      if(error.workerRefused){
        await confirmRelease(check);
        clean=true;
      }
      throw error;
    }
    let reply;
    try{reply=JSON.parse(output);}catch{throw fail('UPSTREAM_RESOURCE_UNKNOWN');}
    if(!hasKeys(reply,['state','digest'])||reply.state!==state||reply.digest!==digest)
      throw fail('UPSTREAM_RESOURCE_UNKNOWN');
    await confirmRelease(check);
    clean=true;
    return reply;
  }catch(error){
    if(!clean) error.held=true;
    throw error;
  }finally{release(clean);}
}

export function openSshBackend(sitePath){
  const linux=process.platform==='linux';
  if(!linux&&process.platform!=='win32') throw fail('PERSONAL_SITE_UNAVAILABLE');
  const site=readJson(sitePath);
  assertPrivateInstallation(dirname(site.pin.path),[site.pin.path]);
  const config=siteProfile(site.value);
  const observeOnly=config.version===2;
  const cutoverRequired=linux?'LINUX_PERSONAL_CUTOVER_REQUIRED':'DISPATCH_AUTHORITY_REQUIRED';
  const keys=new Map([...config.nodes.values()].map(node=>{
    const path=config.fenced?node.key:config.key;
    if(!config.legacy) assertPrivateInstallation(dirname(path),[path]);
    return [node.id,pinPath(path,'file')];
  }));
  let reservations,managed,legacy;
  if(!config.legacy) assertPrivateInstallation(dirname(config.knownHosts),[config.knownHosts]);
  if(!observeOnly){
    const pendingRoot=pinPath(dirname(config.pending),'directory');
    assertPrivateInstallation(pendingRoot.path);
    if(config.legacy){
      managed=pinPath(config.managed,'directory');
      legacy=pinPath(config.legacyConfig,'file');
    }
    reservations=createPersonalReservations({path:config.pending,root:pendingRoot,limit:config.parallel??1,nodes:[...config.nodes.keys()]});
  }
  const hold=()=>observeOnly?cutoverRequired:reservations.hold();
  async function localGate(){
    if((await Promise.all([8765,8792,8875,8897].map(portOccupied))).some(Boolean)) throw fail('FORMAL_STATE_NEEDS_CHECK');
    if(config.fenced) return;
    assertPinned(managed);
    if(readdirSync(managed.path).some(name=>name.startsWith('terminal-active-')||name==='workbench-v04.sqlite-journal'))
      throw fail('FORMAL_RESOURCE_HOLD');
    for(const name of stateFiles)
      if(snapshotFile(join(managed.path,name),512*1024*1024).sha256!==config.baseline[name]) throw fail('FORMAL_STATE_CHANGED');
    assertPinned(legacy);
    if(readJson(legacy.path).value.mode!=='read-only') throw fail('FORMAL_STATE_NEEDS_CHECK');
  }

  const checkAuthority=(node,options)=>run(node,machineGate(node)+residentGate(node),options);
  async function managedGate(node,options){
    await localGate();
    if(config.fenced) await checkAuthority(node,options);
  }

  async function admitReserved(){
    // 持有本機保留後再作最後核對，避免查詢期間插入同機盤點或使用已失效的資格。
    await localGate();
    if(hold()) throw fail('PERSONAL_PENDING_HOLD');
  }

  function checkTrust(){
    if(digest(readFileSync(sshExe))!==config.sshSha256||
      snapshotFile(config.knownHosts,1048576).sha256!==config.knownSha256) throw fail('SSH_TRUST_CHANGED');
    const current=readJson(site.pin.path);
    if(current.sha256!==site.sha256||!samePin(site.pin,current.pin)) throw fail('SSH_TRUST_CHANGED');
  }
  checkTrust();

  function sshArgs(node,forward=[]){
    checkTrust();
    const key=keys.get(node.id);
    assertPinned(key);
    return ['-F','none','-T','-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','IdentityAgent=none',
      '-o','StrictHostKeyChecking=yes','-o','UserKnownHostsFile='+config.knownHosts,'-o','GlobalKnownHostsFile=none',
      '-o','ConnectTimeout=5','-o','ControlMaster=no','-o','ControlPath=none','-o','ForwardAgent=no',
      '-o','UpdateHostKeys=no','-i',key.path,...(forward.length?forward:['-o','ClearAllForwardings=yes']),
      '--',node.user+'@'+node.ip];
  }

  async function run(node,command,{input='',timeout=9000,parser}={}){
    const args=[...sshArgs(node),command];
    return new Promise((resolve,reject)=>{
      const child=spawn(sshExe,args,{windowsHide:true,stdio:['pipe','pipe','pipe']});
      let size=0,fault;
      const output=[];
      const timer=setTimeout(()=>{fault??=fail('UPSTREAM_TIMEOUT');child.kill();},timeout);
      let diagnostic='',clipped=false;
      child.stderr.setEncoding('utf8');
      child.stderr.on('data',part=>{
        clipped||=diagnostic.length+part.length>4096;
        diagnostic=(diagnostic+part).slice(-4096);
      });
      child.stdin.on('error',()=>{});
      child.on('error',()=>{fault=fail('SSH_OR_OLLAMA_UNAVAILABLE');});
      child.stdout.on('data',chunk=>{
        if(fault) return;
        try{
          size+=chunk.length;
          if(size>maximum) throw fail('SSH_OUTPUT_LIMIT');
          if(parser) parser.write(chunk);
          else output.push(chunk);
        }catch(error){fault=error;child.kill();}
      });
      let upload=null;
      child.on('close',async code=>{
        clearTimeout(timer);
        if(fault) return reject(fault);
        if(code!==0){
          const error=fail(({44:'UPSTREAM_BUSY_OR_UNVERIFIED',45:'UPSTREAM_MODEL_CHANGED',46:'UPSTREAM_RESOURCE_UNKNOWN',47:'CAPACITY_UNAVAILABLE',48:'GPU_OFFLOAD_UNVERIFIED',49:'GPU_ASSET_HOLD',50:'SSH_TRUST_CHANGED',51:cutoverRequired,
            52:'MANAGED_MODELS_UNAVAILABLE',53:'DEVICE_MODEL_CONFLICT',54:'MODEL_CHAT_UNVERIFIED',7:'OLLAMA_OFFLINE'})[code]??'SSH_OR_OLLAMA_UNAVAILABLE');
          const prefix='ssh: connect to host '+node.ip+' port 22: ';
          const message=(diagnostic.startsWith(prefix)?diagnostic.slice(prefix.length):diagnostic).trim();
          if(!size&&!clipped&&code===255&&/^(?:(?:kex_exchange_identification: read|client_loop: send disconnect): )?(?:Connection (?:reset by peer|timed out|refused)|Network is unreachable|No route to host|Broken pipe)$/i.test(message))
            error.transportInterrupted=true;
          // 52 也可能是中途 I/O 失敗。收到輸出後更不能以拒絕碼推論沒有派送。
          if(!size&&[44,45,47,50,51,53,54].includes(code)) error.workerRefused=true;
          if(code===48){
            error.gpuTerminated=true;
            const receipt=diagnostic.split('\n').find(line=>line.startsWith('ACM_GPU_DIAG='));
            if(receipt) try{error.gpuDiagnostic=JSON.parse(receipt.slice(13));}catch{}
          }
          return reject(error);
        }
        try{if(await upload) throw fail('DEVICE_MODEL_CONFLICT');
          parser?.finish();resolve(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(output)));}
        catch(error){reject(error);}
      });
      if(typeof input==='string') child.stdin.end(input);
      else upload=pipeline(Readable.from(input,{objectMode:false}),child.stdin).then(()=>null,error=>error);
    });
  }

  function projectModels(value){
    if(value===null) throw fail('OLLAMA_OFFLINE');
    const models=value?.models;
    if(!Array.isArray(models)||models.length>128) throw fail('OLLAMA_RESPONSE');
    const names=new Set();
    return models.map(row=>{
      const hash=row?.digest;
      if(typeof row?.name!=='string'||!personalModelId.test(row.name)||typeof hash!=='string'||
        !sha.test(hash)||names.has(row.name)) throw fail('OLLAMA_RESPONSE');
      names.add(row.name);
      return {name:row.name,digest:hash,size:safeInt(row.size),
        modelContext:safeInt(row.details?.context_length),
        details:[row.details?.family,row.details?.parameter_size,row.details?.quantization_level]
          .filter(value=>typeof value==='string'&&/^[A-Za-z0-9_.-]{1,40}$/.test(value)),
        capabilities:['completion','thinking','vision','tools'].filter(flag=>Array.isArray(row.capabilities)&&row.capabilities.includes(flag))};
    });
  }

  const modelRows=async(node,pins)=>projectModels(JSON.parse(await run(node,metadataCommand(node,pins))));
  function readSample(line){
    const metrics=JSON.parse(line);
    if(!metrics||typeof metrics!=='object'||Array.isArray(metrics)) throw fail('CAPACITY_UNKNOWN');
    const platform=metrics.arch==='aarch64'?'linux-arm64':metrics.arch==='x86_64'?'linux-x64':'unknown';
    delete metrics.arch;
    return {platform,metrics,sampledAt:Date.now()};
  }
  async function observe(node){
    const previous=previousSample(node);
    // 一次唯讀連線、兩行 JSON。分別保留失敗；慢速盤點在前，採樣時間靠近回傳時間。
    const command=machineGate(node)+metadataCommand(node,node.models,11)+' inventory || echo null\n'+sampleCommand+' || echo null';
    const poll=run(node,command,{timeout:14000}).then(output=>{
      const lines=output.trimEnd().split('\n');
      if(lines.length!==2) throw fail('OLLAMA_RESPONSE');
      return lines;
    });
    const inventory=poll.then(([line])=>JSON.parse(line));
    const [sample,models,resident,authority,library,gpuAccess]=await Promise.allSettled([
      poll.then(([,line])=>readSample(line)),inventory.then(row=>projectModels(row?.tags)),inventory.then(row=>projectModels(row?.ps)),
      config.fenced?managedGate(node):null,node.privateModels?privateInventory(node):null,
      config.resident&&node.gpu?run(node,machineGate(node)+residentGate(node)+gpuCommand('check',true)):null
    ]);
    if(sample.status!=='fulfilled'&&previous?.sampledAt) return staleSample(previous);
    const metrics=sample.value?.metrics??null;
    return {id:node.id,label:node.name,source:'PINNED_SSH',platform:sample.value?.platform??'unknown',sampledAt:sample.value?.sampledAt??null,
      status:metrics?'ONLINE':'UNKNOWN',metrics,
      inventorySampledAt:models.status==='fulfilled'?Date.now():previous?.inventorySampledAt??null,
      dispatchAuthority:observeOnly?'MONITOR_ONLY':config.legacy?'CHECK_ON_DISPATCH':authority.status==='fulfilled'?'VERIFIED':'UNVERIFIED',
      ollama:models.status==='fulfilled'?'ONLINE':models.reason?.code??'OLLAMA_RESPONSE',
      modelDataStale:models.status!=='fulfilled',
      privateModels:library.value?{...library.value,models:undefined,memoryFloorKiB:node.memoryKiB}:null,
      models:(models.value??previous?.models?.filter(row=>!row.managed)??[]).map(model=>{
        const result=modelAvailability(node,model,metrics);
        if(models.status!=='fulfilled') return {...result,eligible:false,reason:'OLLAMA_OFFLINE',gpu:null};
        if(observeOnly||authority.status==='rejected') return {...result,eligible:false,reason:cutoverRequired};
        if(!node.gpu||model.name!==nxGpuModel) return result;
        const pool=config.resident?residentGpuPool(node.machineSha256):undefined;
        return {...result,gpu:gpuAvailability(result,metrics,gpuAccess.status==='fulfilled',pool)};
      }).concat((library.value?.models??[]).map(model=>{
        const result=modelAvailability({...node,models:{[model.name]:model.digest}},model,metrics);
        return authority.status==='rejected'?{...result,eligible:false,reason:'LINUX_PERSONAL_CUTOVER_REQUIRED'}:result;
      })),resident:resident.value?.map(row=>row.name)??null};
  }

  async function privateInventory(node){
    const status=JSON.parse(await run(node,machineGate(node)+residentGate(node)+privateCommand(node,'list'),{timeout:20000}));
    if(!Array.isArray(status.models)||status.models.length>128||!Array.isArray(status.unavailable)||status.unavailable.length>128||
      status.unavailable.some(row=>!sha.test(row?.digest??'')||
        !['REMOVAL_PENDING','VERIFICATION_FAILED','TRANSFER_INTERRUPTED'].includes(row?.state))||
      ['freeBytes','allocatedBytes','quotaBytes','reserveBytes','installedCount'].some(key=>safeInt(status[key])===null))
      throw fail('MANAGED_MODELS_UNAVAILABLE');
    const names=new Set();
    status.models=status.models.map(row=>{
      if(typeof row.name!=='string'||!personalModelId.test(row.name)||row.name.includes('/')||
        !sha.test(row.digest??'')||!safeInt(row.size)||!safeInt(row.modelContext)||!Array.isArray(row.capabilities)||names.has(row.name))
        throw fail('MANAGED_MODELS_UNAVAILABLE');
      names.add(row.name);
      return {...row,name:privatePrefix+row.name,managed:true};
    });
    return status;
  }

  async function changeModel(id,action,digest,record,input){
    const node=config.nodes.get(id);
    if(!config.resident||!node?.privateModels) throw fail('MANAGED_MODELS_UNAVAILABLE');
    if(!sha.test(digest??'')) throw fail('BAD_REQUEST');
    await managedGate(node);
    await polling;
    const current=await privateInventory(node);
    if(action==='install'){
      if(!personalModelId.test(privatePrefix+record.name)) throw fail('DEVICE_MODEL_CONFLICT');
      if(current.models.some(row=>row.digest===digest&&row.name===privatePrefix+record.name)) return {state:'ALREADY_INSTALLED',digest};
      if(current.models.some(row=>row.digest===digest||row.name===privatePrefix+record.name)||
        current.unavailable.some(row=>row.digest===digest&&row.state!=='TRANSFER_INTERRUPTED'))
        throw fail('DEVICE_MODEL_CONFLICT');
      if(current.freeBytes<record.size+current.reserveBytes||current.allocatedBytes+record.size>current.quotaBytes)
        throw fail('CAPACITY_UNAVAILABLE');
    }else if(![...current.models,...current.unavailable].some(row=>row.digest===digest)) throw fail('DEVICE_MODEL_CONFLICT');
    const guard='exec 9<"$HOME" && flock -n 9 && ('+idle(node)+') || exit 44\n';
    const seconds=action==='install'?Math.max(90,Math.ceil(record.size/(16*1024**2))+75):16;
    const verify=machineGate(node)+residentGate(node)+guard;
    while(polling) await polling;
    try{
      return await changeReservedModel(reservations,{device:id,action,digest},admitReserved,
        ()=>run(node,verify+privateCommand(node,action,action==='install'?[digest,record.name,record.size]:[digest],seconds),
          {input,timeout:(seconds+25)*1000}),
        options=>run(node,verify,options));
    }finally{invalidate();}
  }

  let latest,polling;
  function invalidate(){
    if(!reservations.count) latest=null;
    else if(latest) latest.at=null;
  }
  const previousSample=node=>latest?.rows.find(row=>row.id===node.id);
  const heldRows=()=>(latest?.rows??[]).map(row=>({...staleSample(row),dispatchAuthority:'HELD'}));
  async function devices({refreshGpu=false}={}){
    if(reservations?.hold()) return heldRows();
    const refresh=refreshGpu&&config.resident&&config.nodes.get('nx')?.gpu;
    const age=latest?.at==null?Infinity:Date.now()-latest.at;
    if(refresh||age<0||age>=5000){
      // 只在尚有空槽的獨立設備盤點 Ollama。工作中沿用原時間，絕不延長舊資料的資格。
      const running=reservations?.count;
      polling??=Promise.all([...config.nodes.values()].map(node=>
        observeOnly||reservations.hasSlot(node.id,'cpu')?observe(node):previousSample(node)
      )).then(rows=>{
        // 在盤點期間結束的工作可能改變庫存。舊盤點不可延長新一輪快取。
        latest={at:running===reservations?.count?Date.now():null,rows:rows.filter(Boolean)};
      }).finally(()=>{polling=null;});
      await polling;
      if(reservations?.hold()) return heldRows();
    }
    const now=Date.now();
    return (latest?.rows??[]).map(row=>workspaceSample(row,now));
  }

  async function resources(){
    if(observeOnly) return devices();
    const blocked=hold();
    if(!blocked&&!reservations.count) return devices();
    const inventory=!blocked&&[...config.nodes.keys()].some(id=>reservations.hasSlot(id,'cpu'))?devices():null;
    return Promise.all([...config.nodes.values()].map(async node=>{
      if(inventory&&reservations.hasSlot(node.id,'cpu')){
        const current=(await inventory).find(row=>row.id===node.id);
        if(current) return current;
      }
      // 忙碌或保留中只讀主機，採樣更新不代表舊模型仍能派送。
      const saved=previousSample(node);
      let sample;
      try{sample=readSample(await run(node,machineGate(node)+sampleCommand));}catch{}
      const previous=saved&&(blocked?staleSample(saved):workspaceSample(saved,Date.now()));
      return {...previous,id:node.id,label:node.name,source:'PINNED_SSH',status:sample?'ONLINE':previous?.sampledAt?'STALE':'UNKNOWN',
        platform:sample?.platform??previous?.platform??'unknown',
        sampledAt:sample?.sampledAt??previous?.sampledAt??null,metrics:sample?.metrics??null,
        ollama:previous?.ollama??'UNKNOWN',models:previous?.models??[],resident:null,modelDataStale:true,
        eligibilitySampledAt:previous?.sampledAt??null};
    }));
  }

  async function prepareGpuTrial(){
    if(!config.legacy) throw fail('GPU_OFFLOAD_UNVERIFIED');
    const node=config.nodes.get('nx');
    if(!node||node.ollamaHost!=='127.0.0.1'||hold()||reservations.count) throw fail('PERSONAL_PENDING_HOLD');
    await managedGate();
    await run(node,'exec 9<"$HOME" && flock -n 9 && ('+idle(node)+') || exit 44\n'+gpuCommand('prepare'),{timeout:145000});
    await managedGate();
  }

  async function generate({device,model,messages,maxTokens,temperature,context,topP,digest:expectedDigest,
    processor='cpu',trial=false,signal},onChunk,onObservation){
    if(observeOnly) throw fail(cutoverRequired);
    const node=config.nodes.get(device);
    if(!node) throw fail('MODEL_UNAVAILABLE');
    const gpu=processor==='gpu';
    if(gpu&&(config.version===4||linux&&!config.resident||device!=='nx'||model!==nxGpuModel||
      (!(trial&&!linux)&&!node.gpu)||context>4096||maxTokens>512))
      throw fail('GPU_OFFLOAD_UNVERIFIED');
    const managedModel=model.startsWith(privatePrefix);
    if(managedModel&&!node.privateModels) throw fail('MODEL_UNAVAILABLE');
    const hash=managedModel?expectedDigest:Object.hasOwn(node.models,model)?node.models[model]:null;
    if(!hash) throw fail('UPSTREAM_MODEL_CHANGED');
    if(hold()) throw fail('PERSONAL_PENDING_HOLD');
    await managedGate(node);
    await polling;
    const engineModel=managedModel?model.slice(privatePrefix.length):model;
    const fresh=(managedModel?(await privateInventory(node)).models:await modelRows(node,{[model]:hash}))
      .find(item=>item.name===model&&item.digest===hash);
    if(!fresh||expectedDigest!==fresh.digest||!fresh.size) throw fail('UPSTREAM_MODEL_CHANGED');
    if(!fresh.capabilities.includes('completion')||!fresh.modelContext) throw fail('MODEL_CHAT_UNVERIFIED');
    if(context>Math.min(node.maxContext,fresh.modelContext)||maxTokens>node.maxOutput) throw fail('CAPACITY_UNAVAILABLE');
    const required=memoryFloorKiB(fresh.size,context,node.memoryKiB);
    let start,firstTokenMs=null,usage=null;
    const frames=generationFrames(model,{onChunk:fragment=>{
      firstTokenMs??=Math.round(performance.now()-start);
      onChunk(fragment);
    }});
    const parser=jsonStream(frame=>{
      if(gpu&&frame.acm_sample){
        const {availableKiB,sizeVram,temperatureC}=frame.acm_sample;
        if(!Number.isSafeInteger(availableKiB)||availableKiB<0||!Number.isSafeInteger(sizeVram)||sizeVram<0||
           !Number.isFinite(temperatureC)||temperatureC<-40||temperatureC>200) throw fail('OLLAMA_RESPONSE');
        onObservation?.({availableKiB,sizeVram,temperatureC});
        return false;
      }
      const message=frame.message;
      if((!message&&!frame.done)||(message&&(message.role!=='assistant'||typeof message.content!=='string'||
        !!message.tool_calls?.length))) throw fail('OLLAMA_RESPONSE');
      if(frame.model!==engineModel) throw fail('OLLAMA_MODEL_MISMATCH');
      return frames.accept({...frame,model,response:message?.content});
    },maximum);
    const guard=String.raw`exec 9<"$HOME" && flock -n 9 || exit 44
      awk '/^MemAvailable:/ {ok=($2 >= ${required})} END {exit !ok}' /proc/meminfo || exit 47
      (${idle(node)}) || exit 44`+(managedModel?'':'\n('+modelGate(node,model,hash,fresh.size,context)+') || exit 45');
    const cpuCommand=String.raw`${curl.replace('--fail ','')}--http1.1 --no-buffer --include --max-time 240 -H 'Content-Type: application/json' --data-binary @- ${node.endpoint}chat || exit 46
      for _ in 1 2 3 4 5; do
        (${isEmpty(node)}) && exit 0
        sleep 0.35
      done
      exit 46`;
    const gpuReady=config.resident?'('+gpuCommand('check',true)+') || exit 44\n':'';
    const gpuWork=gpuReady+gpuCommand(trial?'trial':'generate',config.resident)+'\nrc=$?\n'+
      'if [ "$rc" -eq 0 ] || [ "$rc" -eq 48 ]; then ('+idle(node)+') || exit 46; fi\nexit "$rc"';
    // 同一次 SSH 在任何模型載入前核對主機，避免不同位址落到同一設備。
    const authority=config.fenced?residentGate(node):'';
    const work=managedModel?privateCommand(node,'generate',[hash,engineModel,context]):gpu?gpuWork:cpuCommand;
    const dispatch=machineGate(node)+authority+guard+'\n'+work;
    const verify=options=>managedGate(node,options);
    while(polling) await polling;
    signal?.throwIfAborted();
    const release=reservations.reserve({device,model,processor});
    let clean=true;
    try{
      // 最後一次遠端權責核對必須早於本機保護埠檢查。未送出工作前的拒絕可直接歸還本次保留。
      if(config.fenced) await checkAuthority(node);
      await admitReserved();
      signal?.throwIfAborted();
      if(gpu&&config.resident){
        const pool=residentGpuPool(node.machineSha256);
        if(pool.reason) throw fail(pool.reason);
      }
      start=performance.now();
      clean=false;
      let terminal;
      try{
        await run(node,dispatch,{input:JSON.stringify({model:engineModel,messages,stream:true,truncate:false,shift:false,
          ...(fresh.capabilities.includes('thinking')?{think:false}:{}),keep_alive:0,
          options:{num_gpu:gpu?99:0,num_ctx:context,num_predict:maxTokens,temperature,top_p:topP}}),timeout:gpu?155000:275000,parser});
        terminal=frames.result(gpu?context:undefined);
      }catch(error){
        if(error.workerRefused||error.upstreamTerminated||gpu&&error.gpuTerminated){
          await confirmRelease(verify);
          clean=true;
        }else error.held=true;
        throw error;
      }
      const prompt=safeInt(terminal.prompt_eval_count),completion=safeInt(terminal.eval_count);
      // 只有通過終幀驗證後才能記帳。後續清場若失敗，僅保留數值，不交付回答。
      if(prompt!==null&&completion!==null&&Number.isSafeInteger(prompt+completion))
        usage={prompt_tokens:prompt,completion_tokens:completion,total_tokens:prompt+completion};
      try{await confirmRelease(verify);}
      catch(error){throw Object.assign(error,{terminalUsage:usage});}
      clean=true;
      const duration=safeInt(terminal.eval_duration);
      return {output:terminal.response,finishReason:terminal.done_reason==='length'?'length':'stop',
        usage,
        processor, gpuStats:gpu?terminal.acm_gpu:null,firstTokenMs,
        loadMs:safeInt(terminal.load_duration)===null?null:terminal.load_duration/1e6,
        wallMs:Math.round(performance.now()-start),tokensPerSecond:duration>0&&completion!==null?completion*1e9/duration:null};
    }finally{
      try{release(clean);}
      catch(error){throw Object.assign(error,{held:true,terminalUsage:usage});}
      finally{invalidate();}
    }
  }

  async function relay(id,port,{signal,onReady}){
    if(!config.legacy) throw fail('PERSONAL_RELAY_UNAVAILABLE');
    const node=config.nodes.get(id);
    if(!node||port!==8793||signal.aborted) throw fail('PERSONAL_SITE_UNAVAILABLE');
    // 在 SSH 帳號專用的 0700 目錄建立 Unix socket，轉送不建立遠端 TCP 監聽。
    const created=(await run(node,"umask 077; d=$(mktemp -d /tmp/acm-private.XXXXXXXXXX) && printf '%s ' \"$d\" && stat -c '%d:%i:%u:%a' -- \"$d\"")).trim();
    const match=/^(\/tmp\/acm-private\.[A-Za-z0-9]{10}) ([0-9]+:[0-9]+:[0-9]+:700)$/.exec(created);
    if(!match) throw fail('PERSONAL_RELAY_UNAVAILABLE');
    const [ ,directory,identity]=match,socket=directory+'/api.sock';
    const directoryMatches="test ! -L "+directory+" && test \"$(stat -c '%d:%i:%u:%a' -- "+directory+")\" = "+identity;
    const command=directoryMatches+' && test -O '+directory+' && test -S '+socket+' && '+
      'test "$(curl -q --noproxy \'*\' --max-time 4 -s --unix-socket '+socket+' -o /dev/null -w \'%{http_code}\' '+
      'http://127.0.0.1:'+port+'/v1/models)" = 401 && printf "READY\\n" && (timeout 7200 cat >/dev/null || test "$?" -eq 124)';
    try{
      signal.throwIfAborted();
      const args=sshArgs(node,['-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2',
        '-R',socket+':127.0.0.1:'+port]);
      await new Promise((resolve,reject)=>{
        const child=spawn(sshExe,[...args,command],{windowsHide:true,stdio:['pipe','pipe','ignore']});
        child.stdin.on('error',()=>{});
        let ready=false,buffer='',forceStop;
        const timer=setTimeout(()=>child.kill(),15000);
        const stop=()=>{
          child.stdin.end();
          forceStop=setTimeout(()=>child.kill(),5000);
        };
        signal.addEventListener('abort',stop,{once:true});
        child.stdout.setEncoding('utf8');
        child.stdout.on('data',chunk=>{
          if(ready) return;
          buffer+=chunk;
          if(!'READY\n'.startsWith(buffer)){child.kill();return;}
          if(buffer==='READY\n'){
            clearTimeout(timer);
            ready=true;
            onReady(socket);
          }
        });
        child.once('error',()=>{});
        child.once('close',code=>{
          clearTimeout(timer);
          clearTimeout(forceStop);
          signal.removeEventListener('abort',stop);
          if(ready&&(code===0||signal.aborted)) resolve();
          else reject(fail('PERSONAL_RELAY_UNAVAILABLE'));
        });
      });
    }finally{
      await run(node,directoryMatches+' || exit 75; if test -S '+socket+' && test -O '+socket+
        '; then rm -- '+socket+' || exit 75; fi; rmdir -- '+directory).catch(()=>{throw fail('PERSONAL_RELAY_CLEANUP');});
    }
  }

  async function modelDisk(id){
    const node=config.nodes.get(id);
    if(!node||reservations?.count||reservations?.hold()) return null;
    const command='timeout -k 1 7 python3 -I -B -c '+shellQuote(storeCapacitySource)+
      ' '+shellQuote(node.ollamaHost)+' 11434';
    try{
      const raw=(await run(node,command)).trim();
      if(/^\d+$/.test(raw)) return safeInt(Number(raw));
      const archived=JSON.parse(raw);
      return archived?.verification==='socket-service-journal'?safeInt(archived.availableKiB):null;
    }catch{return null;}
  }

  return {devices,resources,generate,hold,relay,prepareGpuTrial,modelDisk,changeModel,maxParallel:reservations?.limit??1};
}

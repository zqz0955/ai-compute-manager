import {spawn} from 'node:child_process';
import {readFileSync,readdirSync} from 'node:fs';
import {connect,isIPv4} from 'node:net';
import {basename,dirname,join} from 'node:path';
import {digest,readJson,snapshotFile} from '../tools/files.mjs';
import {absoluteLocalPath,assertPinned,assertPrivateInstallation,pinPath} from '../tools/lock.mjs';
import {fail} from './api-error.mjs';
import {generationFrames,jsonStream} from './personal-ollama-stream.mjs';
import {hasKeys} from './inference-http.mjs';
import {createPersonalReservations} from './personal-reservations.mjs';
import {contexts,maximumOutput,memoryFloorKiB,modelAvailability} from './personal-limits.mjs';

const sha=/^[0-9a-f]{64}$/;
const modelName=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const stateFiles=['workbench-v04.sqlite','workbench-v04.sqlite-wal','nodes-v0.2.json'];
const sshExe=process.platform==='win32'?'C:/Windows/System32/OpenSSH/ssh.exe':'/usr/bin/ssh';
const curl="curl -q --noproxy '*' --silent --show-error --fail ";
const maximum=2*1024*1024;
export const nxGpuModel='qwen3.5:2b-q4_K_M';
const gpuSource=readFileSync(new URL('./personal-gpu.py',import.meta.url),'utf8');
const shellQuote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'";
const gpuCommand=action=>'timeout -k 12 130 python3 -I -B -c '+shellQuote(gpuSource)+' '+action;
const safeInt=value=>Number.isSafeInteger(value)&&value>=0?value:null;

function privateAddress(ip){
  return isIPv4(ip)&&/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
}

function profile(value,observeOnly){
  const common=['version','sshSha256','knownHosts','knownSha256','key','nodes'];
  const live=['managed','baseline','legacyConfig','pending','parallel'];
  if(!hasKeys(value,observeOnly?common:[...common,...live])||
    (value.parallel!==undefined&&value.parallel!==2)||value.version!==(observeOnly?2:1)||!sha.test(value.sshSha256??'')||!sha.test(value.knownSha256??'')||
    (!observeOnly&&(!hasKeys(value.baseline,stateFiles)||stateFiles.some(name=>!sha.test(value.baseline[name]??''))))||
    !Array.isArray(value.nodes)||!value.nodes.length||value.nodes.length>8||
    (value.parallel===2&&value.nodes.length!==2)) throw fail('PERSONAL_SITE_UNAVAILABLE');
  const paths=observeOnly?['knownHosts','key']:['knownHosts','key','managed','legacyConfig','pending'];
  for(const field of paths) value[field]=absoluteLocalPath(value[field]);
  if(!observeOnly&&basename(value.pending)!=='pending.json') throw fail('PERSONAL_SITE_UNAVAILABLE');
  const nodes=new Map();
  const addresses=new Set();
  const machineIds=new Set();
  for(const node of value.nodes){
    if(!hasKeys(node,['id','name','ip','user','ollamaHost','memoryKiB','models','maxContext','maxOutput','gpu','machineSha256'])||
      !/^[a-z][a-z0-9-]{0,23}$/.test(node.id??'')||nodes.has(node.id)||['windows-local','controller-local','auto'].includes(node.id)||
      typeof node.name!=='string'||!node.name.trim()||node.name.length>60||
      !privateAddress(node.ip)||addresses.has(node.ip)||!/^[a-z_][a-z0-9_-]{0,31}$/.test(node.user??'')||
      ![node.ip,'127.0.0.1'].includes(node.ollamaHost)||
      !Number.isSafeInteger(node.memoryKiB)||node.memoryKiB<4194304||node.memoryKiB>67108864||
      (value.parallel===2&&(!sha.test(node.machineSha256??'')||machineIds.has(node.machineSha256)))||
      ('machineSha256' in node&&(typeof node.machineSha256!=='string'||!sha.test(node.machineSha256)))||
      ('gpu' in node&&(observeOnly||node.id!=='nx'||node.ollamaHost!=='127.0.0.1'||node.gpu!==true))||
      ('maxContext' in node&&!contexts.includes(node.maxContext))||
      ('maxOutput' in node&&(!Number.isSafeInteger(node.maxOutput)||node.maxOutput<1||node.maxOutput>maximumOutput))||
      !node.models||typeof node.models!=='object'||Array.isArray(node.models)||
      Object.entries(node.models).length>16||
      Object.entries(node.models).some(([name,hash])=>!modelName.test(name)||typeof hash!=='string'||!sha.test(hash)))
      throw fail('PERSONAL_SITE_UNAVAILABLE');
    addresses.add(node.ip);
    machineIds.add(node.machineSha256);
    nodes.set(node.id,{maxContext:4096,maxOutput:512,...node,endpoint:'http://'+node.ollamaHost+':11434/api/'});
  }
  return {...value,nodes};
}

const get=(node,route)=>curl+'--max-time 5 '+node.endpoint+route;
const isEmpty=node=>get(node,'ps')+
  " | python3 -I -B -c 'import json,sys; sys.exit(json.load(sys.stdin).get(\"models\") != [])'";
const idle=node=>String.raw`sockets=$(ss -H -tn state established sport = :11434) && test -z "$sockets" &&
  (${isEmpty(node)}) &&
  stages=$(find /opt -maxdepth 1 \( -name 'acm-nx-h3-*-v1' -o -name 'acm-nx-legacy-cpu-v1' -o -name 'acm-nx-legacy-cpu-stage-v1' \
    -o -name 'acm-h3-ready-v1' -o -name 'acm-h3-ready-stage-v1' \) -print -quit) && test -z "$stages" &&
  units=$(systemctl list-units --state=running --no-legend --no-pager 'acm*.service') && test -z "$units"`;
const modelGate=(node,model,hash,size,context)=>get(node,'tags')+
  " | python3 -I -B -c 'import json,sys; rows=json.load(sys.stdin).get(\"models\",[]); sys.exit(not any(x.get(\"name\")==sys.argv[1] and x.get(\"digest\")==sys.argv[2] and x.get(\"size\")==int(sys.argv[3]) and \"completion\" in x.get(\"capabilities\",[]) and x.get(\"details\",{}).get(\"context_length\",0)>=int(sys.argv[4]) for x in rows))' "+
  model+' '+hash+' '+size+' '+context;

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
print(json.dumps(dict(cpuPercent=100*(total-delta[3]-delta[4])/total if total>0 and min(delta)>=0 else None,
    ramBytes=mem["MemTotal"],ramUsedBytes=mem["MemTotal"]-mem["MemAvailable"],availableKiB=mem["MemAvailable"]//1024,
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

export function openSshBackend(sitePath){
  const observeOnly=process.platform==='linux';
  if(!observeOnly&&process.platform!=='win32') throw fail('PERSONAL_SITE_UNAVAILABLE');
  const site=readJson(sitePath);
  assertPrivateInstallation(dirname(site.pin.path),[site.pin.path]);
  const config=profile(site.value,observeOnly);
  const key=pinPath(config.key,'file');
  let reservations,managed,legacy;
  if(observeOnly){
    for(const path of [config.key,config.knownHosts]) assertPrivateInstallation(dirname(path),[path]);
  }else{
    const pendingRoot=pinPath(dirname(config.pending),'directory');
    assertPrivateInstallation(pendingRoot.path);
    managed=pinPath(config.managed,'directory');
    legacy=pinPath(config.legacyConfig,'file');
    reservations=createPersonalReservations({path:config.pending,root:pendingRoot,limit:config.parallel??1,nodes:[...config.nodes.keys()]});
  }
  const hold=()=>observeOnly?'LINUX_PERSONAL_CUTOVER_REQUIRED':reservations.hold();
  async function managedGate(){
    assertPinned(managed);
    if((await Promise.all([8765,8792,8875,8897].map(portOccupied))).some(Boolean)) throw fail('FORMAL_STATE_NEEDS_CHECK');
    if(readdirSync(managed.path).some(name=>name.startsWith('terminal-active-')||name==='workbench-v04.sqlite-journal'))
      throw fail('FORMAL_RESOURCE_HOLD');
    for(const name of stateFiles)
      if(snapshotFile(join(managed.path,name),512*1024*1024).sha256!==config.baseline[name]) throw fail('FORMAL_STATE_CHANGED');
    assertPinned(legacy);
    if(readJson(legacy.path).value.mode!=='read-only') throw fail('FORMAL_STATE_NEEDS_CHECK');
  }

  function checkTrust(){
    if(digest(readFileSync(sshExe))!==config.sshSha256||
      snapshotFile(config.knownHosts,1048576).sha256!==config.knownSha256||
      readJson(site.pin.path).sha256!==site.sha256) throw fail('SSH_TRUST_CHANGED');
    assertPinned(site.pin);
    assertPinned(key);
  }
  if(observeOnly) checkTrust();

  function sshArgs(node,forward=[]){
    checkTrust();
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
      const timer=setTimeout(()=>{fault=fail('UPSTREAM_TIMEOUT');child.kill();},timeout);
      let diagnostic='';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data',part=>{diagnostic=(diagnostic+part).slice(-4096);});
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
      child.on('close',code=>{
        clearTimeout(timer);
        if(fault) return reject(fault);
        if(code!==0){
          const error=fail(({44:'UPSTREAM_BUSY_OR_UNVERIFIED',45:'UPSTREAM_MODEL_CHANGED',46:'UPSTREAM_RESOURCE_UNKNOWN',47:'CAPACITY_UNAVAILABLE',48:'GPU_OFFLOAD_UNVERIFIED',49:'GPU_ASSET_HOLD',50:'SSH_TRUST_CHANGED',7:'OLLAMA_OFFLINE'})[code]??'SSH_OR_OLLAMA_UNAVAILABLE');
          if([44,45,47,50].includes(code)) error.beforeDispatch=true;
          if(code===48){
            error.upstreamTerminated=true;
            const receipt=diagnostic.split('\n').find(line=>line.startsWith('ACM_GPU_DIAG='));
            if(receipt) try{error.gpuDiagnostic=JSON.parse(receipt.slice(13));}catch{}
          }
          return reject(error);
        }
        try{parser?.finish();resolve(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(output)));}
        catch(error){reject(error);}
      });
      child.stdin.end(input);
    });
  }

  async function modelRows(node,route){
    const {models}=JSON.parse(await run(node,get(node,route)));
    if(!Array.isArray(models)||models.length>128) throw fail('OLLAMA_RESPONSE');
    const names=new Set();
    return models.map(row=>{
      const hash=row?.digest;
      if(typeof row?.name!=='string'||!modelName.test(row.name)||typeof hash!=='string'||
        !sha.test(hash)||names.has(row.name)) throw fail('OLLAMA_RESPONSE');
      names.add(row.name);
      return {name:row.name,digest:hash,size:safeInt(row.size),
        modelContext:safeInt(row.details?.context_length),
        details:[row.details?.family,row.details?.parameter_size,row.details?.quantization_level]
          .filter(value=>typeof value==='string'&&/^[A-Za-z0-9_.-]{1,40}$/.test(value)),
        capabilities:['completion','thinking','vision','tools'].filter(flag=>Array.isArray(row.capabilities)&&row.capabilities.includes(flag))};
    });
  }

  async function observe(node){
    const previous=latest?.rows.find(row=>row.id===node.id);
    const [sample,models,resident]=await Promise.allSettled([
      run(node,sampleCommand).then(JSON.parse),modelRows(node,'tags'),modelRows(node,'ps')
    ]);
    if(sample.status!=='fulfilled'&&previous?.sampledAt) return {...previous,status:'STALE',ollama:'UNKNOWN',resident:null,
      modelDataStale:true,models:previous.models.map(row=>({...row,eligible:false,reason:'CAPACITY_UNKNOWN',gpu:null}))};
    return {id:node.id,label:node.name,source:'PINNED_SSH',sampledAt:sample.status==='fulfilled'?Date.now():null,
      status:sample.status==='fulfilled'?'ONLINE':'UNKNOWN',metrics:sample.value??null,
      ollama:models.status==='fulfilled'?'ONLINE':models.reason?.code??'OLLAMA_RESPONSE',
      modelDataStale:models.status!=='fulfilled',
      models:(models.value??previous?.models??[]).map(model=>{
        const result=modelAvailability(node,model,sample.value);
        if(models.status!=='fulfilled') return {...result,eligible:false,reason:'OLLAMA_OFFLINE',gpu:null};
        if(observeOnly) return {...result,eligible:false,reason:'LINUX_PERSONAL_CUTOVER_REQUIRED'};
        if(!node.gpu||model.name!==nxGpuModel) return result;
        const available=result.eligible&&sample.value.availableKiB>=8*1024*1024;
        return {...result,gpu:{available,maxContext:4096,maxOutput:512,reason:available?null:'CAPACITY_UNAVAILABLE'}};
      }),resident:resident.value?.map(row=>row.name)??null};
  }

  let latest,polling;
  async function devices(){
    if(reservations?.hold()) return (latest?.rows??[]).map(row=>({...row,status:'STALE'}));
    if(latest&&Date.now()-latest.at<5000) return latest.rows;
    if(reservations?.count) return latest?.rows??[];
    polling??=Promise.all([...config.nodes.values()].map(observe)).then(rows=>{
      latest={at:Date.now(),rows};
      return rows;
    }).finally(()=>{polling=null;});
    return polling;
  }

  async function resources(){
    if(observeOnly||!reservations.count&&!hold()) return devices();
    // 工作中只取主機讀數，避開 Ollama 連線與正在核對的模型駐留。
    return Promise.all([...config.nodes.values()].map(async node=>{
      const previous=latest?.rows.find(row=>row.id===node.id);
      let metrics=null;
      try{metrics=JSON.parse(await run(node,sampleCommand));}catch{}
      return {id:node.id,label:node.name,source:'PINNED_SSH',status:metrics?'ONLINE':'UNKNOWN',
        sampledAt:metrics?Date.now():previous?.sampledAt??null,metrics,
        ollama:previous?.ollama??'UNKNOWN',models:previous?.models??[],resident:null,modelDataStale:true};
    }));
  }

  async function prepareGpuTrial(){
    if(observeOnly) throw fail('GPU_OFFLOAD_UNVERIFIED');
    const node=config.nodes.get('nx');
    if(!node||node.ollamaHost!=='127.0.0.1'||hold()||reservations.count) throw fail('PERSONAL_PENDING_HOLD');
    await managedGate();
    await run(node,'exec 9<"$HOME" && flock -n 9 && ('+idle(node)+') || exit 44\n'+gpuCommand('prepare'),{timeout:145000});
    await managedGate();
  }

  async function generate({device,model,messages,maxTokens,temperature,context,topP,digest:expectedDigest,
    processor='cpu',trial=false,signal},onChunk,onObservation){
    if(observeOnly) throw fail('LINUX_PERSONAL_CUTOVER_REQUIRED');
    const node=config.nodes.get(device);
    if(!node) throw fail('MODEL_UNAVAILABLE');
    const gpu=processor==='gpu';
    if(gpu&&(device!=='nx'||model!==nxGpuModel||(!trial&&!node.gpu)||context>4096||maxTokens>512))
      throw fail('GPU_OFFLOAD_UNVERIFIED');
    const hash=Object.hasOwn(node.models,model)?node.models[model]:null;
    if(!hash) throw fail('UPSTREAM_MODEL_CHANGED');
    if(hold()) throw fail('PERSONAL_PENDING_HOLD');
    await managedGate();
    await polling;
    const fresh=(await modelRows(node,'tags')).find(item=>item.name===model&&item.digest===hash);
    if(!fresh||expectedDigest!==fresh.digest||!fresh.size) throw fail('UPSTREAM_MODEL_CHANGED');
    if(!fresh.capabilities.includes('completion')||!fresh.modelContext) throw fail('MODEL_CHAT_UNVERIFIED');
    if(context>Math.min(node.maxContext,fresh.modelContext)||maxTokens>node.maxOutput) throw fail('CAPACITY_UNAVAILABLE');
    const required=memoryFloorKiB(fresh.size,context,node.memoryKiB);
    await managedGate();
    signal?.throwIfAborted();
    const release=reservations.reserve({device,model,processor});
    let clean=false,firstTokenMs=null;
    const start=performance.now();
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
      return frames.accept({...frame,response:message?.content});
    },maximum);
    const guard=String.raw`exec 9<"$HOME" && flock -n 9 || exit 44
      awk '/^MemAvailable:/ {ok=($2 >= ${required})} END {exit !ok}' /proc/meminfo || exit 47
      (${idle(node)}) || exit 44
      (${modelGate(node,model,hash,fresh.size,context)}) || exit 45`;
    const cpuCommand=String.raw`${curl.replace('--fail ','')}--http1.1 --no-buffer --include --max-time 240 -H 'Content-Type: application/json' --data-binary @- ${node.endpoint}chat || exit 46
      for _ in 1 2 3 4 5; do
        (${isEmpty(node)}) && exit 0
        sleep 0.35
      done
      exit 46`;
    const gpuWork=gpuCommand(trial?'trial':'generate')+'\nrc=$?\n'+
      'if [ "$rc" -eq 0 ] || [ "$rc" -eq 48 ]; then ('+idle(node)+') || exit 46; fi\nexit "$rc"';
    // 同一次 SSH 在任何模型載入前核對主機，避免不同位址落到同一設備。
    const identity=node.machineSha256?'machine=$(sha256sum /etc/machine-id) && test "${machine%% *}" = '+node.machineSha256+' || exit 50\n':'';
    const dispatch=identity+guard+'\n'+(gpu?gpuWork:cpuCommand);
    try{
      await run(node,dispatch,{input:JSON.stringify({model,messages,stream:true,truncate:false,shift:false,
        ...(fresh.capabilities.includes('thinking')?{think:false}:{}),keep_alive:0,
        options:{num_gpu:gpu?99:0,num_ctx:context,num_predict:maxTokens,temperature,top_p:topP}}),timeout:gpu?155000:275000,parser});
      const terminal=frames.result();
      if(gpu&&(!terminal.acm_gpu?.engineGroupExited||terminal.acm_gpu.offloadedLayers<1||terminal.acm_gpu.maxSizeVram<1))
        throw fail('UPSTREAM_RESOURCE_UNKNOWN');
      await managedGate();
      clean=true;
      const prompt=safeInt(terminal.prompt_eval_count),completion=safeInt(terminal.eval_count);
      const duration=safeInt(terminal.eval_duration);
      return {output:terminal.response,finishReason:terminal.done_reason==='length'?'length':'stop',
        usage:prompt===null||completion===null?null:{prompt_tokens:prompt,completion_tokens:completion,total_tokens:prompt+completion},
        processor, gpuStats:gpu?terminal.acm_gpu:null,firstTokenMs,
        loadMs:safeInt(terminal.load_duration)===null?null:terminal.load_duration/1e6,
        wallMs:Math.round(performance.now()-start),tokensPerSecond:duration>0&&completion!==null?completion*1e9/duration:null};
    }catch(error){
      if(error.beforeDispatch||error.upstreamTerminated){
        try{await managedGate();clean=true;}catch{throw Object.assign(fail('UPSTREAM_RESOURCE_UNKNOWN'),{held:true});}
      }else error.held=true;
      throw error;
    }finally{
      release(clean);
      if(!reservations.count) latest=null;
    }
  }

  async function relay(id,port,{signal,onReady}){
    if(observeOnly) throw fail('PERSONAL_RELAY_UNAVAILABLE');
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

  return {devices,resources,generate,hold,relay,prepareGpuTrial,maxParallel:reservations?.limit??1};
}

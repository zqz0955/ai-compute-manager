import {cpus,freemem,totalmem} from 'node:os';
import {readFileSync,statfsSync} from 'node:fs';

function ticks(cores) {
  if (!cores.length || cores.some(cpu=>Object.values(cpu.times).some(value=>!Number.isFinite(value)))) return null;
  return {...cores.reduce(({idle,total},{times})=>({
    idle:idle+times.idle,total:total+Object.values(times).reduce((sum,value)=>sum+value,0)
  }),{idle:0,total:0}),cores:cores.length};
}

function bytes(value){
  return value>=0n&&value<=BigInt(Number.MAX_SAFE_INTEGER)?Number(value):null;
}

function linuxMemory(){
  try {
    const text=readFileSync('/proc/meminfo','utf8');
    return ['MemTotal','MemAvailable'].map(key=>Number(new RegExp('^'+key+':\\s+(\\d+) kB','m').exec(text)?.[1])*1024);
  } catch { return [null,null]; }
}

export function createLocalMonitor(dataDir,{linux=false,readCpus=cpus,readMemory=linux?linuxMemory:()=>[totalmem(),freemem()],
  readDisk=path=>statfsSync(path,{bigint:true}),now=Date.now}={}){
  let last=null;
  return function collect(){
    const sample=ticks(readCpus());
    let cpuPercent=null;
    if (sample && last && sample.cores===last.cores){
      const total=sample.total-last.total,idle=sample.idle-last.idle;
      if (total>0 && idle>=0 && idle<=total) cpuPercent=(total-idle)*100/total;
    }
    last=sample;
    const [total,free]=readMemory();
    const knownTotal=Number.isSafeInteger(total)&&total>0;
    const validMemory=knownTotal&&Number.isSafeInteger(free)&&total>=free&&free>=0;
    let diskBytes=null,diskUsedBytes=null;
    try {
      const disk=readDisk(dataDir);
      const block=disk.frsize>0n?disk.frsize:disk.bsize;
      if (block>0n&&disk.blocks>=disk.bfree&&disk.bfree>=0n) {
        diskBytes=bytes(block*disk.blocks);
        diskUsedBytes=bytes(block*(disk.blocks-disk.bfree));
      }
    } catch { /* 無法查核的磁碟維持 UNKNOWN。 */ }
    return {id:linux?'controller-local':'windows-local',name:linux?'Linux 控制器':'Windows 本機',
      platform:linux?'linux-'+process.arch:'windows',status:'ONLINE',availability:'UNVERIFIED',
      source:linux?'LINUX_LOCAL':'WINDOWS_LOCAL',identityVerified:true,aliases:[],cpuCores:sample?.cores??null,gpuBytes:null,
      gpu:{state:'UNKNOWN'},ramBytes:knownTotal?total:null,diskBytes,swapBytes:null,
      metrics:{sampledAt:now(),cpuPercent,gpuPercent:null,gpuUsedBytes:null,temperatureC:null,swapUsedBytes:null,
        ramUsedBytes:validMemory?total-free:null,diskUsedBytes},models:null,resident:null};
  };
}

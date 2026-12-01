import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {digest} from '../tools/files.mjs';

const counter='/run/acm-nvmap-idle-pages';
const attribute='/nvmap/pagepool/page_pool_available_pages';
const params='/sys/module/nvmap/parameters/';
const unknown={growthKiB:null,reason:'GPU_POOL_UNKNOWN'};
let pageBytes;

function systemPageBytes(){
  pageBytes??=Number(execFileSync('/usr/bin/getconf',['PAGESIZE'],{encoding:'utf8',timeout:1500,maxBuffer:64}));
  return pageBytes;
}

export function residentGpuPool(machineSha256,{maintenance=false,read=readFileSync,pageSize=systemPageBytes}={}){
  try{
    if(digest(read('/etc/machine-id'))!==machineSha256) return unknown;
    const text=path=>read(path,'utf8').trim();
    const enabled=text(params+'enable_page_pools');
    if(enabled!=='Y') return unknown;

    const target=maintenance?'/sys/kernel/debug':counter;
    const mounts=text('/proc/self/mountinfo').split('\n').map(line=>line.split(' - '))
      .filter(([left])=>left.split(' ')[4]===target);
    if(mounts.length!==1||!mounts[0][1]?.startsWith('debugfs ')) return unknown;
    const fields=mounts[0][0].split(' ');
    if(fields[3] !== (maintenance?'/':attribute)) return unknown;
    if(!maintenance&&!fields[5].split(',').includes('ro')) return unknown;

    const capacity=text(params+'pool_size'),idle=text(maintenance?target+attribute:counter);
    const bytes=pageSize();
    if(!/^\d{1,10}$/.test(capacity)||!/^\d{1,10}$/.test(idle)||Number(idle)>Number(capacity)||
        !Number.isInteger(bytes)||bytes<4096||bytes>65536||(bytes&(bytes-1))!==0) return unknown;
    // 尚待清零的頁面不算可重用。保留原本 1 GiB 的回收門檻，另留 128 MiB 給其他配置。
    const growthKiB=(Number(capacity)-Number(idle))*bytes/1024;
    return {growthKiB,reason:growthKiB>896*1024?'GPU_POOL_COLD':null};
  }catch{return unknown;}
}

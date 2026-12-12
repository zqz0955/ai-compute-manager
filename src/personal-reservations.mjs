import {existsSync,unlinkSync,writeFileSync} from 'node:fs';
import {writeFresh} from '../tools/files.mjs';
import {assertPinned} from '../tools/lock.mjs';
import {fail} from './api-error.mjs';

export function createPersonalReservations({path,root,limit,nodes}){
  let marker,uncertain=false;
  const active=new Map();
  function hold(){
    try{
      assertPinned(root);
      if(marker) assertPinned(marker);
      return uncertain||!marker&&existsSync(path)?'PERSONAL_PENDING_HOLD':null;
    }catch{
      uncertain=true;
      return 'PERSONAL_PENDING_HOLD';
    }
  }

  function hasSlot(device,processor){
    return !active.has(device)&&active.size<limit&&
      (!active.size||processor!=='gpu'&&![...active.values()].includes('gpu'));
  }
  return {hold,hasSlot,limit,get count(){return active.size;},
    reserve({device,model,processor}){
      if(hold()) throw fail('PERSONAL_PENDING_HOLD');
      if(!hasSlot(device,processor)) throw fail('BUSY');
      if(!marker){
        try{
          marker=writeFresh(path,fd=>{
            // 舊版只需要看見這個排他標記就會停止。新版工作各自寫入 SQLite。
            const scope=limit===2?{devices:nodes}:{device,model,processor};
            writeFileSync(fd,JSON.stringify({...scope,startedAt:Date.now(),entry:'ACM_V2_PERSONAL'}));
          });
        }catch(error){
          if(error.code==='EEXIST') throw fail('PERSONAL_PENDING_HOLD');
          throw fail('PERSONAL_STORAGE_INVALID');
        }
      }
      active.set(device,processor);
      return clean=>{
        if(!clean) uncertain=true;
        active.delete(device);
        if(uncertain||active.size) return;
        try{
          assertPinned(root);
          assertPinned(marker);
          unlinkSync(marker.path);
          marker=undefined;
        }catch{
          uncertain=true;
          throw Object.assign(fail('UPSTREAM_RESOURCE_UNKNOWN'),{held:true});
        }
      };
    }
  };
}

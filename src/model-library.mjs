import {createHash} from 'node:crypto';
import {constants,existsSync,readdirSync,renameSync,rmdirSync,statfsSync,unlinkSync,writeFileSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {createCatalog} from './model-catalog.mjs';
import {checkDescriptors,maxManifest,parseObject,sha} from './catalog-metadata.mjs';
import {fail} from './api-error.mjs';
import {modelLibraryHardLimits} from '../tools/config.mjs';
import {readBytes,readJson,replaceJson,snapshotFile,writeFresh,writeNewJson} from '../tools/files.mjs';
import {acquireInstallationLock,acquireRecoveryLock,assertPinned,assertPrivateInstallation,containedIn,createPrivateRoot,
  absoluteLocalPath,fileIdentity,pinPath,readFlags,sameIdentity} from '../tools/lock.mjs';

const gib=1024**3;
export const modelLibraryLimits=Object.freeze({maxModelBytes:3*gib,maxTotalBytes:8*gib,maxEntries:16});
const reserveBytes=128*1024**2;
const hex=/^[a-f0-9]{64}$/;
const modelTag=/^[a-z0-9][a-z0-9._-]{0,63}:[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const libraryMarker='library.json';
const layout={version:1,kind:'ACM_PRIVATE_MODEL_LIBRARY'};
const blob=item=>item.digest.replace(':','-');

export function prepareModelLibraryDirectory(path){
  if(existsSync(path)) return checkDirectory(path).root.path;
  const root=createPrivateRoot(path);
  writeNewJson(join(root,libraryMarker),layout);
  return root;
}

function checkDirectory(path){
  const root=pinPath(assertPrivateInstallation(path,[join(path,libraryMarker)]),'directory');
  const marker=readJson(join(root.path,libraryMarker));
  if(JSON.stringify(marker.value)!==JSON.stringify(layout)) throw fail('MODEL_LIBRARY_UNAVAILABLE');
  return {root,marker};
}

function openDirectory(path){
  const {root,marker}=checkDirectory(path);
  const release=acquireInstallationLock(marker.pin.path);
  return {root,release};
}

function bundle(root,digest,removing=false){
  if(typeof digest!=='string'||!hex.test(digest)) throw fail('BAD_REQUEST');
  assertPinned(root);
  const dir=pinPath(join(root.path,removing?'.removing-'+digest:digest),'directory');
  const record=readJson(join(dir.path,'record.json')).value;
  if(record?.digest!==digest||typeof record.name!=='string'||!modelTag.test(record.name)||record.name.includes('..')||
     !Number.isSafeInteger(record.size)||record.size<=0||record.size>modelLibraryHardLimits.maxModelBytes||
     !Number.isSafeInteger(record.createdAt)||typeof record.license!=='string'||record.license.length>80)
    throw fail('MODEL_LIBRARY_UNAVAILABLE');
  let ready=false;
  const receipt=join(dir.path,'ready.json');
  const published=!removing&&existsSync(receipt);
  if(published){
    try{
      const completion=readJson(receipt).value;
      ready=completion?.digest===digest&&completion?.size===record.size&&inspectManifest(dir,record).layers.every(item=>{
        return pinPath(join(dir.path,blob(item)),'file').id.size===BigInt(item.size);
      });
    }catch{ /* 安裝仍會逐層重驗；這裡只顯示已確認的本機狀態。 */ }
  }
  const failurePath=join(dir.path,'failure.json');
  let failure;
  try{if(existsSync(failurePath)) failure=readJson(failurePath).value?.reason;}
  catch{ /* 下載狀態可依模型層重建，不依賴最近一筆錯誤。 */ }
  return {dir,record:{name:record.name,digest,size:record.size,license:record.license,createdAt:record.createdAt},ready,
    failure:published&&!ready?'MISMATCH':['CANCELLED','MISMATCH','DOWNLOAD_FAILED'].includes(failure)?failure:null,removing};
}

function inspectManifest(dir,record){
  const {contents}=readBytes(join(dir.path,'manifest.json'),maxManifest);
  if(sha(contents)!==record.digest) throw fail('MODEL_LAYER_MISMATCH');
  const manifest=parseObject(contents);
  if(checkDescriptors(manifest)!==record.size) throw fail('MODEL_LAYER_MISMATCH');
  return {contents,layers:[manifest.config,...manifest.layers]};
}

function diskAvailable(path){
  const fs=statfsSync(path,{bigint:true});
  return Number(fs.bavail*fs.bsize);
}

function savedBytes(dir,record){
  // 只供進度顯示。恢復時重新釘選檔案，安裝資格仍須完整摘要與完成紀錄。
  try{
    let saved=0;
    for(const layer of inspectManifest(dir,record).layers){
      const file=join(dir.path,blob(layer));
      const path=existsSync(file)?file:file+'.part';
      if(existsSync(path)){
        const length=Number(pinPath(path,'file').id.size);
        if(length<=layer.size) saved+=length;
      }
    }
    return saved;
  }catch{return null;}
}

function responseOffset(response,offset,size){
  const start=response.status===200?0:offset;
  const length=response.headers.get('content-length');
  const range=response.headers.get('content-range');
  if(!response.body||![null,'identity'].includes(response.headers.get('content-encoding'))||
    (length!==null&&length!==String(size-start))||
    (start?response.status!==206||range!=='bytes '+start+'-'+(size-1)+'/'+size:response.status!==200||range!==null))
      throw fail('MODEL_LAYER_MISMATCH');
  return start;
}

function assertUnchanged(pin){
  const current=assertPinned(pin);
  if(current.size!==pin.id.size||current.mtimeNs!==pin.id.mtimeNs||current.ctimeNs!==pin.id.ctimeNs)
    throw fail('MODEL_LAYER_MISMATCH');
}

async function hashLocal(fd,pin,signal){
  const hash=createHash('sha256');
  for await(const chunk of fd.createReadStream({autoClose:false,signal,highWaterMark:256*1024})) hash.update(chunk);
  assertUnchanged(pin);
  return hash;
}

async function saveLayer({dir,descriptor,partial,readLayer,signal,progress}){
  const destination=join(dir.path,blob(descriptor)),path=destination+'.part';
  let fd,identity,response,discard=false,count=Number(partial?.id.size??0);
  try{
    assertPinned(dir);
    if(partial) assertPinned(partial);
    fd=await open(path,partial?constants.O_RDWR|(constants.O_NOFOLLOW??0):'wx+',0o600);
    identity=await fd.stat({bigint:true});
    if(identity.size!==BigInt(count)||!sameIdentity(partial?assertPinned(partial):pinPath(path,'file').id,identity))
      throw fail('MODEL_LIBRARY_UNAVAILABLE');
    let digest=count?await hashLocal(fd,partial,signal):createHash('sha256');
    signal.throwIfAborted();
    if(count<descriptor.size){
      response=await readLayer(descriptor,signal,count);
      const start=responseOffset(response,count,descriptor.size);
      signal.throwIfAborted();
      if(partial) assertUnchanged(partial);
      // 伺服器可忽略 Range。先驗證完整回應的標頭，再從零開始，絕不把 200 接到前綴上。
      if(start!==count){
        await fd.truncate(0);
        digest=createHash('sha256');
        count=0;
        progress(0);
        if(diskAvailable(dir.path)<descriptor.size+reserveBytes) throw fail('MODEL_LIBRARY_FULL');
      }
    }
    for await(const data of response?.body??[]){
      signal.throwIfAborted();
      if(count+data.length>descriptor.size) throw fail('MODEL_LAYER_MISMATCH');
      const bytes=Buffer.from(data);
      let offset=0;
      while(offset<bytes.length){
        const {bytesWritten}=await fd.write(bytes,offset,bytes.length-offset,count+offset);
        if(!bytesWritten) throw fail('MODEL_LIBRARY_UNAVAILABLE');
        offset+=bytesWritten;
      }
      digest.update(bytes);
      count+=bytes.length;
      progress(count);
    }
    signal.throwIfAborted();
    if(count!==descriptor.size) throw Error('MODEL_TRANSFER_INCOMPLETE');
    if('sha256:'+digest.digest('hex')!==descriptor.digest){
      discard=true;
      throw fail('MODEL_LAYER_MISMATCH');
    }
    await fd.sync();
    await fd.close();fd=null;
    signal.throwIfAborted();
    assertPinned(dir);
    const final=pinPath(path,'file').id;
    if(!sameIdentity(final,identity)||final.size!==BigInt(count)||existsSync(destination)) throw fail('MODEL_LIBRARY_UNAVAILABLE');
    renameSync(path,destination);
    const saved=pinPath(destination,'file');
    if(!sameIdentity(saved.id,identity)) throw fail('MODEL_LIBRARY_UNAVAILABLE');
    return saved;
  } finally {
    await response?.body?.cancel().catch(()=>{});
    await fd?.close();
    if(discard){
      assertPinned(dir);
      if(!sameIdentity(pinPath(path,'file').id,identity)) throw fail('MODEL_LIBRARY_UNAVAILABLE');
      unlinkSync(path);
    }
  }
}

async function verifyLocalLayer(path,descriptor,signal){
  const pin=pinPath(path,'file');
  if(pin.id.size!==BigInt(descriptor.size)) throw fail('MODEL_LAYER_MISMATCH');
  const fd=await open(path,readFlags);
  try{
    if(!sameIdentity(pin.id,await fd.stat({bigint:true}))) throw fail('MODEL_LAYER_MISMATCH');
    const hash=await hashLocal(fd,pin,signal);
    if('sha256:'+hash.digest('hex')!==descriptor.digest) throw fail('MODEL_LAYER_MISMATCH');
  }finally{await fd.close();}
}

export function openModelLibrary(directory,{catalog=createCatalog(),limits=modelLibraryLimits}={}){
  const {root,release}=openDirectory(directory);
  let active,closed=false;
  function entries(){
    assertPinned(root);
    const names=readdirSync(root.path).filter(name=>name!==libraryMarker&&name!=='maintenance.lock');
    if(names.some(name=>!hex.test(name)&&!/^\.(?:creating|removing)-[a-f0-9]{64}$/.test(name)))
      throw fail('MODEL_LIBRARY_UNAVAILABLE');
    return names.filter(name=>!name.startsWith('.creating-')).flatMap(name=>{
      if(hex.test(name)) return [bundle(root,name)];
      const dir=pinPath(join(root.path,name),'directory');
      return readdirSync(dir.path).length?[bundle(root,name.slice(10),true)]:[];
    });
  }
  function list(){
    const current=entries();
    return {enabled:true,limits,availableBytes:diskAvailable(root.path),reserveBytes,
      allocatedBytes:current.reduce((sum,row)=>sum+row.record.size,0),
      active:active?.digest??null,installing:active?.installing??false,transferred:active?.installing?active.received:null,
      verifying:active?.verifying??false,
      jobs:current.map(({record,dir,ready,failure,removing})=>({
      ...record,state:removing?'REMOVAL_PENDING':ready?'READY':active?.digest===record.digest?'DOWNLOADING':'INCOMPLETE',
      received:ready?record.size:active?.digest===record.digest?active.received:null,
      savedBytes:!removing&&!ready&&active?.digest!==record.digest?savedBytes(dir,record):null,
      failure:ready||active?.digest===record.digest?null:failure
    })).sort((a,b)=>b.createdAt-a.createdAt)};
  }

  async function transfer(operation,model,dir,bytes,partials,completed){
    let received=bytes;
    const session=AbortSignal.any([operation.controller.signal,AbortSignal.timeout(
      Math.max(30*60_000,Math.ceil(model.size/(8*1024**2))*1000+120_000))]);
    for(const descriptor of model.approvedLayers){
      session.throwIfAborted();
      const path=join(dir.path,blob(descriptor));
      if(completed.has(path)) continue;
      if(existsSync(path)) throw fail('MODEL_LIBRARY_UNAVAILABLE');
      const partial=partials.get(path);
      received-=Number(partial?.id.size??0);
      const signal=AbortSignal.any([session,AbortSignal.timeout(
        Math.max(15*60_000,Math.ceil(descriptor.size/(8*1024**2))*1000+90_000))]);
      const saved=await saveLayer({dir,descriptor,partial,readLayer:model.readLayer,signal,progress:count=>{operation.received=received+count;}});
      completed.set(path,saved);
      received+=descriptor.size;
    }
    for(const pin of completed.values()) assertUnchanged(pin);
    session.throwIfAborted();
    assertPinned(dir);
    writeNewJson(join(dir.path,'ready.json'),{digest:model.digest,size:model.size});
  }

  async function start({name,digest,maxBytes},check=()=>{}){
    if(closed||active) throw fail('BUSY');
    if(typeof name!=='string'||!modelTag.test(name)||name.includes('..')||typeof digest!=='string'||!hex.test(digest)||
      !Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>limits.maxModelBytes) throw fail('BAD_REQUEST');
    const operation={digest,received:0,controller:new AbortController(),done:Promise.withResolvers()};
    active=operation;
    let downloading=false;
    try{
      const current=entries();
      const prior=current.find(({record})=>record.digest===digest);
      if(prior?.removing) throw fail('CONFLICT');
      if(prior?.ready&&prior.record.name===name&&prior.record.size<=maxBytes) return {digest,state:'READY'};
      let model;
      try{model=await catalog.libraryModel(name);}catch{throw fail('CATALOG_UNAVAILABLE');}
      check();
      operation.controller.signal.throwIfAborted();
      if(!model.installable||model.name!==name||model.digest!==digest||sha(model.raw)!==digest||
        model.size>maxBytes||checkDescriptors(parseObject(model.raw))!==model.size) throw fail('MODEL_DOWNLOAD_CHANGED');
      if(!prior&&(current.length>=limits.maxEntries||
        current.reduce((sum,item)=>sum+item.record.size,0)+model.size>limits.maxTotalBytes))
        throw fail('MODEL_LIBRARY_FULL');
      if(prior&&(prior.record.name!==name||prior.record.size!==model.size)) throw fail('MODEL_DOWNLOAD_CHANGED');
      let received=0;
      const partials=new Map(),completed=new Map();
      if(prior){
        inspectManifest(prior.dir,prior.record);
        const stale=join(prior.dir.path,'ready.json');
        if(existsSync(stale)){const pin=pinPath(stale,'file');assertPinned(pin);unlinkSync(pin.path);}
        for(const descriptor of model.approvedLayers){
          const path=join(prior.dir.path,blob(descriptor));
          if(!existsSync(path)){
            if(existsSync(path+'.part')){
              const partial=pinPath(path+'.part','file');
              if(partial.id.size>BigInt(descriptor.size)) throw fail('MODEL_LAYER_MISMATCH');
              received+=Number(partial.id.size);
              partials.set(path,partial);
            }
            continue;
          }
          const pin=pinPath(path,'file');
          try{
            await verifyLocalLayer(path,descriptor,operation.controller.signal);
            completed.set(path,pin);
            received+=descriptor.size;
          }catch(error){
            if(error.code!=='MODEL_LAYER_MISMATCH') throw error;
            check();operation.controller.signal.throwIfAborted();
            assertPinned(pin);unlinkSync(pin.path);
          }
        }
      }
      if(diskAvailable(root.path)<model.size-received+reserveBytes) throw fail('MODEL_LIBRARY_FULL');
      check();
      operation.controller.signal.throwIfAborted();
      let dir=prior?.dir;
      if(!prior){
        const staging=join(root.path,'.creating-'+digest),destination=join(root.path,digest);
        const removed=join(root.path,'.removing-'+digest);
        if(existsSync(removed)){
          const empty=pinPath(removed,'directory');assertPinned(empty);rmdirSync(empty.path);
        }
        if(existsSync(staging)){
          const existing=pinPath(staging,'directory'),names=readdirSync(staging);
          if(names.some(file=>!['record.json','manifest.json'].includes(file))) throw fail('MODEL_LIBRARY_UNAVAILABLE');
          for(const name of names){const pin=pinPath(join(staging,name),'file');assertPinned(pin);unlinkSync(pin.path);}
          assertPinned(existing);rmdirSync(staging);
        }
        const staged=pinPath(createPrivateRoot(staging),'directory');
        writeNewJson(join(staging,'record.json'),{name,digest,size:model.size,license:model.license,createdAt:Date.now()});
        writeFresh(join(staging,'manifest.json'),fd=>writeFileSync(fd,model.raw));
        assertPinned(staged);
        if(existsSync(destination)) throw fail('MODEL_LIBRARY_UNAVAILABLE');
        renameSync(staging,destination);
        dir=pinPath(destination,'directory');
      }
      operation.received=received;
      downloading=true;
      void transfer(operation,model,dir,received,partials,completed).catch(error=>{
        operation.failure=operation.controller.signal.aborted?'CANCELLED':error.code==='MODEL_LAYER_MISMATCH'?'MISMATCH':'DOWNLOAD_FAILED';
        try{
          assertPinned(dir);
          const path=join(dir.path,'failure.json'),row={reason:operation.failure};
          if(existsSync(path)) replaceJson(readJson(path),row);
          else writeNewJson(path,row);
        }catch{}
      }).finally(()=>{active=null;operation.done.resolve();});
      return {digest,state:'DOWNLOADING'};
    } finally {
      if(!downloading){active=null;operation.done.resolve();}
    }
  }

  function cancel(digest){
    if(!active||active.digest!==digest) throw fail('NOT_FOUND');
    if(active.verifying) throw fail('MODEL_INSTALL_COMMITTED');
    active.controller.abort();
    return {digest,state:'CANCELLING'};
  }

  async function install(digest,dispatch){
    if(closed||active) throw fail('BUSY');
    const {dir,record,ready}=bundle(root,digest);
    if(!ready) throw fail('MODEL_DOWNLOAD_CHANGED');
    const {contents,layers}=inspectManifest(dir,record);
    const operation={digest,installing:true,received:0,controller:new AbortController(),done:Promise.withResolvers()};
    active=operation;
    const signal=operation.controller.signal;
    async function* archive(){
      yield Buffer.from(String(contents.length)+'\n');
      yield contents;
      for(const layer of layers){
        signal.throwIfAborted();
        assertPinned(dir);
        const pin=pinPath(join(dir.path,blob(layer)),'file');
        if(pin.id.size!==BigInt(layer.size)) throw fail('MODEL_LAYER_MISMATCH');
        const fd=await open(pin.path,readFlags);
        try{
          if(!sameIdentity(pin.id,await fd.stat({bigint:true}))) throw fail('MODEL_LAYER_MISMATCH');
          for await(const chunk of fd.createReadStream({autoClose:false,signal,highWaterMark:256*1024})){
            yield chunk;
            operation.received+=chunk.length;
          }
          const now=assertPinned(pin);
          if(now.mtimeNs!==pin.id.mtimeNs||now.ctimeNs!==pin.id.ctimeNs) throw fail('MODEL_LAYER_MISMATCH');
        }finally{await fd.close();}
      }
      signal.throwIfAborted();
      // 只有控制器完整讀取並核對檔案身分後，設備才會收到安裝確認。
      operation.verifying=true;
      yield Buffer.from('ACM1');
    }
    try{return await dispatch(record,archive(),signal);}
    finally{active=null;operation.done.resolve();}
  }

  function remove(digest){
    if(active) throw fail('BUSY');
    if(typeof digest!=='string'||!hex.test(digest)) throw fail('BAD_REQUEST');
    const retired=join(root.path,'.removing-'+digest);
    const item=entries().find(({record})=>record.digest===digest);
    if(!item){
      if(!existsSync(retired)) throw fail('NOT_FOUND');
      const empty=pinPath(retired,'directory');assertPinned(empty);rmdirSync(retired);
      return {digest,state:'REMOVED'};
    }
    let {dir}=item;
    const {record}=item;
    const manifests=existsSync(join(dir.path,'manifest.json'))?inspectManifest(dir,record).layers:[];
    const names=new Set(['record.json','manifest.json','ready.json','failure.json',...manifests.flatMap(item=>[blob(item),blob(item)+'.part'])]);
    const children=readdirSync(dir.path);
    if(children.some(name=>!names.has(name)&&!/^\.replacement-[a-f0-9-]{36}$/.test(name))) throw fail('MODEL_LIBRARY_UNAVAILABLE');
    for(const name of children) pinPath(join(dir.path,name),'file');
    if(!item.removing){
      assertPinned(dir);
      if(existsSync(retired)) throw fail('MODEL_LIBRARY_UNAVAILABLE');
      renameSync(dir.path,retired);dir=pinPath(retired,'directory');
    }
    // 中斷後仍可從 manifest 核對待刪的模型層，最後才移除記錄。
    const pins=[...children.filter(name=>name!=='manifest.json'&&name!=='record.json'),
      ...['manifest.json','record.json'].filter(name=>children.includes(name))].map(name=>pinPath(join(dir.path,name),'file'));
    for(const pin of pins){assertPinned(dir);assertPinned(pin);unlinkSync(pin.path);}
    assertPinned(dir);
    rmdirSync(dir.path);
    return {digest,state:'REMOVED'};
  }
  return {list,start,cancel,remove,install,async close(){closed=true;const running=active;running?.controller.abort();await running?.done.promise;release();}};
}

export function recoverModelLibrary(directory,evidencePath){
  const {root,marker}=checkDirectory(directory);
  const evidence=absoluteLocalPath(evidencePath);
  if(containedIn(root.path,evidence)) throw fail('BAD_REQUEST');
  const release=acquireRecoveryLock(marker.pin.path);
  try{
    const saved=readJson(join(root.path,'maintenance.lock'));
    const record=saved.value;
    if(record?.version!==1||record.kind!=='INSTALLATION'||record.rootIdentity!==fileIdentity(root.id)||
      record.configIdentity!==fileIdentity(marker.pin.id)||record.lockIdentity!==fileIdentity(saved.pin.id)||
      record.dataIdentity!==null||record.manifestIdentity!==null||!Number.isSafeInteger(record.pid)||record.pid<1)
      throw fail('MODEL_LIBRARY_UNAVAILABLE');
    try{process.kill(record.pid,0);throw fail('MODEL_LIBRARY_UNAVAILABLE');}
    catch(error){if(error.code!=='ESRCH') throw fail('MODEL_LIBRARY_UNAVAILABLE');}
    const dir=createPrivateRoot(evidence);
    writeNewJson(join(dir,'model-library-lock.json'),record);
    assertPinned(saved.pin);
    unlinkSync(saved.pin.path);
    return {status:'MODEL_LIBRARY_LOCK_RECOVERED'};
  }finally{release();}
}

export function installLibraryModel(libraryDirectory,digest,newStore){
  const {root}=checkDirectory(libraryDirectory),destination=absoluteLocalPath(newStore);
  if(containedIn(root.path,destination)||containedIn(destination,root.path)||existsSync(destination))throw fail('CONFLICT');
  const {dir,record,ready}=bundle(root,digest);
  if(!ready) throw fail('MODEL_DOWNLOAD_CHANGED');
  const {contents,layers}=inspectManifest(dir,record);
  const fs=statfsSync(dirname(destination),{bigint:true});
  if(fs.bavail*fs.bsize<BigInt(record.size+reserveBytes)) throw fail('MODEL_LIBRARY_FULL');
  const store=createPrivateRoot(destination);
  const blobs=createPrivateRoot(join(store,'blobs'));
  const [name,tag]=record.name.split(':');
  const manifestDir=['manifests','registry.ollama.ai','library',name].reduce((path,part)=>createPrivateRoot(join(path,part)),store);
  for(const descriptor of layers){
    const verified=snapshotFile(join(dir.path,blob(descriptor)),descriptor.size,join(blobs,blob(descriptor)));
    if(verified.bytes!==descriptor.size||'sha256:'+verified.sha256!==descriptor.digest) throw fail('MODEL_LAYER_MISMATCH');
  }
  // Ollama 只在所有模型層驗證完成後看到這個標籤。
  writeFresh(join(manifestDir,tag),fd=>writeFileSync(fd,contents));
  return {status:'MODEL_INSTALLED_PRIVATE',model:record.name,digest,size:record.size};
}

import assert from 'node:assert/strict';
import {setTimeout} from 'node:timers/promises';
import {closeSync,mkdirSync,openSync,readFileSync,renameSync,statSync,unlinkSync,writeFileSync,writeSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {digest} from '../tools/files.mjs';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';
import {createCatalog} from '../src/model-catalog.mjs';
import {prepareModelLibraryDirectory,openModelLibrary,installLibraryModel} from '../src/model-library.mjs';
import {configType,layerType,manifestType} from '../src/catalog-metadata.mjs';
import {placePersonal} from '../src/personal-placement.mjs';
import {gpuAvailability,modelAvailability} from '../src/personal-limits.mjs';

const name='fixture:tiny';
const config=Buffer.from('{"model_format":"gguf"}');
const weights=Buffer.from('GGUF test layer for hash verification');
const descriptor=(source,mediaType)=>({digest:'sha256:'+digest(source),size:source.length,mediaType});
const manifest=Buffer.from(JSON.stringify({schemaVersion:2,mediaType:manifestType,
  config:descriptor(config,configType),layers:[descriptor(weights,layerType+'model')]}));
const identity=digest(manifest),weightName='sha256-'+digest(weights),configName='sha256-'+digest(config);
const plan={name,digest:identity,maxBytes:config.length+weights.length};

test('auto placement can expand the context and preserve more complete conversation turns',()=>{
  const devices=[['small',4096],['large',8192]].map(([id,maxContext])=>({id,status:'ONLINE',models:[{
    name,eligible:true,maxContext,maxOutput:512
  }]}));
  const settings={device:'auto',model:name,processor:'cpu',inputTokens:950,maxTokens:512,priorTurnCosts:[2200,2050,1950],
    devices,active:[],limit:2,history:[]};
  const automatic=placePersonal(settings);
  assert.deepEqual([automatic.device,automatic.context,automatic.retainedTurns,automatic.maxTokens],['large',8192,3,512]);
  const explicit=placePersonal({...settings,device:'small',context:4096});
  assert.deepEqual([explicit.context,explicit.retainedTurns,explicit.maxTokens],[4096,1,512]);
});

test('auto GPU keeps its own budget and explicit larger requests use qualified CPU',()=>{
  const [maxContext,maxOutput]=[16384,2048];
  const model={name,eligible:true,maxContext,maxOutput,gpu:{available:true,maxContext:4096,maxOutput:512}};
  const preferences={device:'small',model:name,processor:'auto',inputTokens:900,active:[],limit:2,history:[],
    devices:[{id:'small',status:'ONLINE',models:[model]}]};
  const normal=placePersonal(preferences);
  assert.deepEqual([normal.processor,normal.maxTokens,normal.context],['gpu',512,4096]);
  const longer=placePersonal({...preferences,maxTokens:1800,context:16384});
  assert.deepEqual([longer.processor,longer.maxTokens,longer.context],['cpu',1800,16384]);
  const history=placePersonal({...preferences,priorTurnCosts:[3800]});
  assert.deepEqual([history.processor,history.retainedTurns,history.maxTokens],['cpu',1,1024]);
  const busy=placePersonal({...preferences,active:[{device:'other',processor:'cpu'}]});
  assert.equal(busy.processor,'cpu');
  assert.throws(()=>placePersonal({...preferences,processor:'gpu',maxTokens:1800}),{code:'CAPACITY_UNAVAILABLE'});
});

test('GPU inventory and placement respect the current device and model limits',()=>{
  const sample={availableKiB:10*1024**2};
  const node={id:'nx',memoryKiB:8*1024**2,maxContext:8192,maxOutput:128,models:{[name]:identity}};
  const row=modelAvailability(node,{name,digest:identity,size:1024**3,modelContext:2048,capabilities:['completion']},sample);
  row.gpu=gpuAvailability(row,sample,true);
  assert.deepEqual(row.gpu,{available:true,maxContext:2048,maxOutput:128,reason:null});
  const request={device:'nx',model:name,processor:'auto',inputTokens:100,active:[],limit:2,history:[],
    devices:[{id:'nx',status:'ONLINE',models:[row]}]};
  const selected=placePersonal(request);
  assert.deepEqual([selected.processor,selected.context,selected.maxTokens],['gpu',2048,128]);
  for(const oversized of [{context:4096},{maxTokens:129}]){
    assert.throws(()=>placePersonal({...request,processor:'gpu',...oversized}),{code:'CAPACITY_UNAVAILABLE'});
  }
  assert.equal(gpuAvailability(row,sample,false).reason,'GPU_ASSET_HOLD');
  assert.deepEqual(gpuAvailability(row,{availableKiB:8*1024**2-1},true),
    {available:false,maxContext:null,maxOutput:null,reason:'CAPACITY_UNAVAILABLE'});
  assert.equal(gpuAvailability(row,null,true).available,false);
  const roomy={...row,maxContext:16384,maxOutput:2048};
  assert.deepEqual(gpuAvailability(roomy,sample,true),{available:true,maxContext:4096,maxOutput:512,reason:null});
});

async function wait(library,state){
  for(let attempt=0;attempt<200;attempt++){
    const row=library.list().jobs[0];
    if(row?.state===state) return row;
    await setTimeout(10);
  }
  assert.fail('library did not reach '+state);
}

test('a stopped transfer resumes only missing bytes after restart and still verifies the whole layer',async t=>{
  const fixture=await createWorkspaceFixture('jcm-resume-',[
    join('library','library.json'),
    ...['record.json','manifest.json','ready.json','failure.json',configName,weightName,weightName+'.part'].map(file=>join('library',identity,file)),
  ]);
  const root=prepareModelLibraryDirectory(join(fixture.root,'library'));
  await fixture.recordDirectory(root);
  const file=join(root,identity,weightName),offset=Math.floor(weights.length*0.75),ranges=[];
  let mode='cancel',transferred=0,changed=false;
  const catalog=createCatalog({fetchImpl:async (input,init)=>{
    const {origin,pathname}=new URL(input);
    if(pathname.endsWith('/manifests/tiny')) return new Response(manifest);
    if(pathname.endsWith('/blobs/sha256:'+digest(config))) return new Response(config);
    ranges.push(init.headers.Range??null);
    if(mode==='cancel') return new Response(new ReadableStream({start(controller){
      controller.enqueue(weights.subarray(0,offset));
      init.signal.addEventListener('abort',()=>controller.error(init.signal.reason),{once:true});
    }}));
    if(mode==='full') return new Response(weights,{headers:{'content-length':String(weights.length)}});
    if(mode==='short') return new Response(weights.subarray(0,offset));
    if(mode==='redirect'&&origin==='https://registry.ollama.ai'){
      const hash=digest(weights);
      return new Response(null,{status:307,headers:{location:'https://dd20bb891979d25aebc8bec07b2b3bbc.r2.cloudflarestorage.com/ollama/docker/registry/v2/blobs/sha256/'+hash.slice(0,2)+'/'+hash+'/data'}});
    }
    const rest=weights.subarray(offset);
    transferred+=rest.length;
    const body=mode==='alter'?new ReadableStream({
      start(controller){controller.enqueue(rest);},
      async pull(controller){
        // 等尾段已落盤才等長改寫前綴，確定測到傳輸與 READY 之間的空窗。
        for(let i=0;i<100&&statSync(file+'.part').size!==weights.length;i++) await setTimeout(5);
        assert.equal(statSync(file+'.part').size,weights.length);
        const other=openSync(file+'.part','r+');
        try{writeSync(other,Buffer.from('X'),0,1,0);}finally{closeSync(other);}
        changed=true;
        controller.close();
      }
    }):rest;
    return new Response(body,{status:206,headers:{
      'content-length':String(rest.length),
      'content-range':'bytes '+(mode==='wrong'?0:offset)+'-'+(weights.length-1)+'/'+weights.length,
    }});
  }});
  let library=openModelLibrary(root,{catalog});
  t.after(async()=>{
    await library.close();
    await fixture.clean();
  });
  await library.start(plan);
  await fixture.recordDirectory(join(root,identity));
  for(let i=0;i<150&&library.list().jobs[0]?.received!==config.length+offset;i++) await setTimeout(10);
  library.cancel(identity);
  assert.equal((await wait(library,'INCOMPLETE')).failure,'CANCELLED');
  await library.close();library=openModelLibrary(root,{catalog});
  assert.equal(library.list().jobs[0].savedBytes,config.length+offset);
  assert.deepEqual(readFileSync(file+'.part'),weights.subarray(0,offset));
  await assert.rejects(library.install(identity,()=>assert.fail()),{code:'MODEL_DOWNLOAD_CHANGED'});
  mode='wrong';await library.start(plan);
  assert.equal((await wait(library,'INCOMPLETE')).failure,'MISMATCH');
  assert.deepEqual(readFileSync(file+'.part'),weights.subarray(0,offset));
  mode='redirect';transferred=0;await library.start(plan);
  await wait(library,'READY');
  assert.deepEqual(ranges,[null,...Array(3).fill('bytes='+offset+'-')]);
  assert.equal(transferred,weights.length-offset);
  assert.deepEqual(readFileSync(file),weights);
  library.remove(identity);
  await fixture.recordRemovedDirectory(join(root,identity));
  mode='short';await library.start(plan);
  await fixture.recordDirectory(join(root,identity));
  assert.equal((await wait(library,'INCOMPLETE')).savedBytes,config.length+offset);
  mode='alter';await library.start(plan);
  for(let i=0;i<100&&library.list().active;i++) await setTimeout(10);
  assert.equal(changed,true);
  assert.equal(library.list().jobs[0].state,'INCOMPLETE');
  assert.equal(library.list().jobs[0].failure,'MISMATCH');
  mode='short';await library.start(plan);
  await wait(library,'INCOMPLETE');
  writeFileSync(file+'.part',Buffer.alloc(offset));
  mode='resume';await library.start(plan);
  assert.equal((await wait(library,'INCOMPLETE')).failure,'MISMATCH');
  assert.equal(library.list().jobs[0].savedBytes,config.length);
  mode='short';await library.start(plan);
  await wait(library,'INCOMPLETE');
  mode='full';await library.start(plan);
  await wait(library,'READY');
  assert.equal(ranges.at(-1),'bytes='+offset+'-');
  assert.deepEqual(readFileSync(file),weights);
  // 當機點可能在寫完最後一個位元組與更名之間。重啟後應本機驗證，不必重新傳輸。
  renameSync(file,file+'.part');
  const before=ranges.length;
  await library.start(plan);await wait(library,'READY');
  assert.equal(ranges.length,before);
});

test('model library refuses drift, cancels, verifies downloads, resumes intact layers and exports exclusively',async t=>{
  const storagePaths=['store','store/blobs','store/manifests','store/manifests/registry.ollama.ai',
    'store/manifests/registry.ollama.ai/library','store/manifests/registry.ollama.ai/library/fixture'];
  const fixture=await createWorkspaceFixture('jcm-model-library-',[
    join('library','library.json'),...['record.json','manifest.json','ready.json','failure.json',configName,weightName].map(file=>join('library',identity,file)),
    join('store','blobs',configName),join('store','blobs',weightName),join('store','manifests','registry.ollama.ai','library','fixture','tiny')
  ]);
  const root=prepareModelLibraryDirectory(join(fixture.root,'library'));
  await fixture.recordDirectory(root);
  let weightsMode='WAIT',layersRead=0,configReads=0;
  const catalog=createCatalog({fetchImpl:async (input,init)=>{
    const {origin,pathname}=new URL(input);
    assert.equal(origin,'https://registry.ollama.ai');
    assert.equal(init.credentials,'omit');assert.equal(init.redirect,'manual');
    if(pathname.endsWith('/manifests/tiny')) return new Response(manifest);
    if(pathname.endsWith('/blobs/sha256:'+digest(config))){configReads++;return new Response(config);}
    assert.ok(pathname.endsWith('/blobs/sha256:'+digest(weights)));
    layersRead++;
    if(weightsMode==='WAIT') await new Promise((resolve,reject)=>{
      if(init.signal.aborted) reject(init.signal.reason);
      else init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true});
    });
    if(weightsMode==='REDIRECT') return new Response(null,{status:307,headers:{location:'https://example.test/other'}});
    return new Response(weightsMode==='CORRUPT'?Buffer.alloc(weights.length):weights);
  }});
  let library=openModelLibrary(root,{catalog});
  t.after(async()=>{
    await library?.close();
    await fixture.clean();
  });
  assert.throws(()=>openModelLibrary(root,{catalog}),/INSTALLATION_LOCKED/);
  mkdirSync(join(root,'.creating-'+identity),{mode:0o700});
  assert.deepEqual(library.list().jobs,[]);
  await assert.rejects(library.start({...plan,digest:'1'.repeat(64)}),{code:'MODEL_DOWNLOAD_CHANGED'});
  await assert.rejects(library.start({...plan,maxBytes:plan.maxBytes-1}),{code:'MODEL_DOWNLOAD_CHANGED'});
  assert.equal(layersRead,0);
  assert.equal((await library.start(plan)).state,'DOWNLOADING');
  await fixture.recordDirectory(join(root,identity));
  for(let attempt=0;!layersRead&&attempt<200;attempt++) await setTimeout(10);
  assert.equal(layersRead,1);
  library.cancel(identity);
  assert.equal((await wait(library,'INCOMPLETE')).failure,'CANCELLED');
  await library.close();library=openModelLibrary(root,{catalog});
  weightsMode='REDIRECT';await library.start(plan);
  assert.equal((await wait(library,'INCOMPLETE')).failure,'DOWNLOAD_FAILED');
  weightsMode='CORRUPT';await library.start(plan);
  assert.equal((await wait(library,'INCOMPLETE')).failure,'MISMATCH');
  weightsMode='OK';const before=configReads;await library.start(plan);
  assert.equal((await wait(library,'READY')).received,plan.maxBytes);
  assert.equal(configReads-before,1); // 只重查官方設定，不重新下載已核對的本機設定層。
  assert.equal((await library.start(plan)).state,'READY');
  const installed=await library.install(identity,async (record,input,signal)=>{
    assert.equal(record.digest,identity);assert.equal(signal.aborted,false);
    await assert.rejects(async()=>library.remove(identity),{code:'BUSY'});
    const parts=[];
    for await(const part of input) parts.push(part);
    assert.throws(()=>library.cancel(identity),{code:'MODEL_INSTALL_COMMITTED'});
    return Buffer.concat(parts);
  });
  assert.deepEqual(installed,Buffer.concat([Buffer.from(manifest.length+'\n'),manifest,config,weights,Buffer.from('ACM1')]));
  unlinkSync(join(root,identity,weightName));
  assert.equal((await wait(library,'INCOMPLETE')).failure,'MISMATCH');
  assert.equal((await library.start(plan)).state,'DOWNLOADING');
  assert.equal((await wait(library,'READY')).received,plan.maxBytes);
  const store=join(fixture.root,'store');
  assert.equal(installLibraryModel(root,identity,store).status,'MODEL_INSTALLED_PRIVATE');
  for(const folder of storagePaths) await fixture.recordDirectory(join(fixture.root,folder));
  assert.throws(()=>installLibraryModel(root,identity,store),{code:'CONFLICT'});
  renameSync(join(root,identity),join(root,'.removing-'+identity));
  await fixture.recordRemovedDirectory(join(root,identity));
  await fixture.recordDirectory(join(root,'.removing-'+identity));
  assert.equal((await wait(library,'REMOVAL_PENDING')).state,'REMOVAL_PENDING');
  await assert.rejects(library.start(plan),{code:'CONFLICT'});
  assert.equal(library.remove(identity).state,'REMOVED');
  await fixture.recordRemovedDirectory(join(root,'.removing-'+identity));
  assert.deepEqual(library.list().jobs,[]);
});

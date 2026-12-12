import {once} from 'node:events';
import {pathToFileURL} from 'node:url';
import {openController} from './src/controller.mjs';
import {createHttpApp} from './src/http-app.mjs';
import {openSettings} from './src/settings.mjs';
import {openTelemetry} from './src/telemetry.mjs';
import {createLocalMonitor} from './src/local-monitor.mjs';
import {createObservationStore} from './src/observation-store.mjs';
import {createPersonalApi} from './src/personal-api.mjs';
import {createPersonalKeys} from './src/personal-keys.mjs';
import {openPersonalStore} from './src/personal-store.mjs';
import {personalObservation,sshObservation,workspaceSample} from './src/personal-observations.mjs';
import {fail} from './src/api-error.mjs';
import {dirname} from 'node:path';
import {absoluteLocalPath,containedIn} from './tools/lock.mjs';
import {openModelLibrary} from './src/model-library.mjs';

const listeningHost='127.0.0.1';


export function assertControllerRuntime(){
  const [major,minor,patch]=process.versions.node.split('.').map(Number);
  if (major!==24 || minor<22 || minor===22 && patch<3 || !process.versions.sqlite) throw Error('NODE_COMPATIBILITY_REQUIRED');
}

export async function startService(configPath,{requiredConfigSha256,sitePath,requestStop,audit=row=>process.stdout.write('ACM_AUDIT='+JSON.stringify(row)+'\n')}={}){
  assertControllerRuntime();
  const {options,tokens,tokenRegistry,legacy,dataDir,verifyRegistry,recordStorageReady,release}=openSettings(configPath,{requiredConfigSha256});
  let controller,telemetry,personal,server,timer,stop,site,library;
  let personalSamples=[],sampling=null,nextPersonalSample=0;
  const close=()=>stop??=(async()=>{
    clearInterval(timer);
    const ending=server?.listening?new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve())):null;
    server?.closeIdleConnections();
    let grace;
    try {
      // 先停止受理並等個人工作提交終態，避免正常停止提前中斷結果串流。
      const work=await Promise.allSettled([controller?.close(),personal?.close(),library?.close()]);
      grace=setTimeout(()=>server?.closeAllConnections(),2000);
      grace.unref();
      const results=[...work,...await Promise.allSettled([ending])];
      const failure=results.find(result=>result.status==='rejected');
      if (failure) throw failure.reason;
      telemetry?.close();
      release();
    } finally {
      clearTimeout(grace);
    }
  })();
  try{
    const {mode,nodes,maxConcurrent,port,monitoring={}}=options;
    if (monitoring.windowsLocal&&process.platform!=='win32') throw Error('WINDOWS_MONITOR_PLATFORM_REQUIRED');
    controller=openController({dataDir,mode,nodes,maxConcurrent});
    telemetry=openTelemetry(dataDir);

    const observations=createObservationStore({sources:monitoring.sources,telemetry});
    const linuxPersonal=process.platform==='linux'&&options.personal===true;
    const localMonitor=linuxPersonal||monitoring.windowsLocal?createLocalMonitor(dataDir,{linux:linuxPersonal}):null;
    const scheduledIds=new Set(controller.nodes().map(node=>node.id.toLowerCase()));
    const monitoredIds=[...(localMonitor?[linuxPersonal?'controller-local':'windows-local']:[]),
      ...observations.nodes().map(node=>node.id.toLowerCase())];
    if (monitoredIds.some(id=>scheduledIds.has(id))) throw Error('MONITORING_NODE_COLLISION');
    const managementIds=new Set([...scheduledIds,...monitoredIds]);
    const unclaimed=samples=>samples.filter(row=>!managementIds.has(row.id.toLowerCase()));
    function observedNodes(){
      return [...observations.nodes(),...unclaimed(personalSamples).map(sshObservation)];
    }
    function observedResources(){return observations.nodes().map(row=>personalObservation(row,Date.now()));}
    if(options.personal){
      let siteError,libraryIssue;
      if(sitePath){
        try{
          const {openSshBackend}=await import('./src/personal-ssh.mjs');
          site=openSshBackend(sitePath);
        }catch(error){
          if(error.code==='SSH_TRUST_CHANGED') siteError=error.code;
          else if(error.code==='ENOENT') siteError='SITE_FILE_MISSING';
          else if(['EACCES','EPERM','WINDOWS_STORAGE_ACL_UNSAFE','UNSAFE_PARENT_PERMISSIONS','PRIVATE_PERMISSIONS_REQUIRED']
            .some(code=>code===error.code||code===error.message)) siteError='SITE_FILE_PERMISSIONS';
          else siteError='PERSONAL_SITE_UNAVAILABLE';
        }
      }
      if(options.modelLibrary){
        try{
          const path=absoluteLocalPath(options.modelLibrary),installation=dirname(dataDir);
          if(containedIn(installation,path)||containedIn(path,installation)) throw Error('MODEL_LIBRARY_PATH_OVERLAP');
          library=openModelLibrary(path,{limits:options.modelLibraryCapacity});
        }catch(error){
          // 檔案錯誤的原始訊息可能帶有帳號與路徑，只傳出已知的處置類別。
          const causes={MODEL_LIBRARY_PATH_OVERLAP:'PATH_OVERLAP',INSTALLATION_LOCKED:'LOCKED',
            ENOENT:'MISSING',EACCES:'PERMISSIONS',EPERM:'PERMISSIONS',WINDOWS_STORAGE_ACL_UNSAFE:'PERMISSIONS',
            PRIVATE_PERMISSIONS_REQUIRED:'PERMISSIONS',UNSAFE_PARENT_PERMISSIONS:'PERMISSIONS'};
          libraryIssue=causes[error.code]??causes[error.message]??'VALIDATION_FAILED';
        }
      }
      const backend={
        siteConfigured:!!site,
        maxParallel:site?.maxParallel??1,
        devices:async options=>await site?.devices(options)??[],
        modelDisk:id=>site?.modelDisk(id)??null,
        changeModel:(...args)=>{
          if(!site) throw fail('MANAGED_MODELS_UNAVAILABLE');
          return site.changeModel(...args);
        },
        resources:async()=>{
          const pinned=personalSamples.length?personalSamples:await site?.devices()??[];
          const existing=new Set(pinned.map(row=>row.id.toLowerCase()));
          const now=Date.now();
          return [...observedResources().filter(row=>!existing.has(row.id.toLowerCase())),...pinned.map(row=>workspaceSample(row,now))];
        },
        generate:(...args)=>{
          if(!site) throw fail('PERSONAL_SITE_UNAVAILABLE');
          return site.generate(...args);
        },
        hold:()=>site?.hold()??siteError??(!site?'PERSONAL_SITE_UNAVAILABLE':null)
      };
      const store=openPersonalStore(dataDir);
      personal=createPersonalApi({store,backend,keys:createPersonalKeys(tokenRegistry,store),library,
        libraryConfigured:!!options.modelLibrary,libraryIssue,libraryLimits:options.modelLibraryCapacity,
        requestStop:requestStop?()=>requestStop(close):undefined});
    }
    recordStorageReady();
    server=createHttpApp({controller,mode,tokens,verifyRegistry,telemetry,legacy,audit,personal,privateWorkspaceOrigin:options.privateWorkspaceOrigin,
      observations:observedNodes,telemetryIngress:observations.ingest});
    server.listen({host:listeningHost,port,exclusive:true});
    await once(server,'listening');
    function collect() {
      if (localMonitor) observations.setLocal(localMonitor());
      if (mode==='simulation') telemetry.record(controller.nodes());
      if(site&&!sampling&&performance.now()>=nextPersonalSample){
        nextPersonalSample=performance.now()+10_000;
        sampling=site.resources().then(samples=>{
          if(stop) return;
          personalSamples=samples;
          const history=unclaimed(samples).filter(row=>row.status==='ONLINE'&&Number.isSafeInteger(row.sampledAt));
          if(history.length) telemetry.record(history.map(sshObservation));
        }).catch(()=>{ /* 上一筆保留原始採樣時間，前端可見過期狀態。 */ })
          .finally(()=>{sampling=null;});
      }
    }
    collect();
    timer=setInterval(()=>{
      try {
        if (!verifyRegistry()) throw Error('SESSION_INTEGRITY_CHANGED');
        collect();
      }catch{close().catch(()=>console.error('ACM_STOP_HOLD 安裝資料仍需核對'));}
    },5000);
    timer.unref();
    const boundPort=server.address().port;
    return {server,close,info:{host:listeningHost,port:boundPort,mode,pid:process.pid,
      ...(personal?{workspace:'http://'+listeningHost+':'+boundPort+'/personal'}:{})}};
  } catch(cause){
    await close();
    throw cause;
  }
}

export async function startForeground(configPath,options){
  const service=await startService(configPath,options);
  const stop=()=>service.close().catch(()=>{process.exitCode=1;console.error('ACM_STOP_HOLD 安裝資料仍需核對');});
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  return service.info;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  try {
    const [, , flag,configPath,siteFlag,sitePath,...extra]=process.argv;
    if (flag!=='--config'||!configPath||extra.length||
      (siteFlag!==undefined&&(siteFlag!=='--site'||!sitePath))) throw Error('EXPECTED_CONFIG_ARGUMENT');
    console.log('ACM_LISTEN='+JSON.stringify(await startForeground(configPath,{sitePath})));
  } catch(cause){
    // 啟動診斷只發布內部固定錯誤識別，不回傳例外內的配置或機密。
    const systemErrors={EADDRINUSE:'PORT_ALREADY_IN_USE',ENOENT:'INSTALLATION_PATH_MISSING',
      EACCES:'INSTALLATION_ACCESS_DENIED',EPERM:'INSTALLATION_ACCESS_DENIED',ENOSPC:'STORAGE_FULL',EROFS:'STORAGE_READ_ONLY'};
    const message=/^[A-Z0-9_]+$/.test(cause?.message??'')?cause.message:
      systemErrors[cause?.code]??'STARTUP_VALIDATION_FAILED';
    console.error('ACM_START_HOLD '+message);
    process.exitCode=1;
  }
}

import {spawn} from 'node:child_process';
import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {startService} from '../server.mjs';
import {openSshBackend} from '../src/personal-ssh.mjs';
import {readJson} from './files.mjs';
import {desktopCommand} from './desktop-control.mjs';
import {assertPrivateInstallation,createPrivateRoot} from './lock.mjs';

const [action,path,site,option]=process.argv.slice(2);
function die(code){throw Error(code);}

try {
  if(action==='private-root'){
    if(existsSync(path)) assertPrivateInstallation(path);
    else createPrivateRoot(path);
  } else {
    assertPrivateInstallation(fileURLToPath(new URL('..',import.meta.url)));
    const config=readJson(path),options=config.value;
    if(options.personal!==true||options.mode!=='read-only'||options.port!==8793) die('PERSONAL_CONFIG_REQUIRED');
    if(action==='remote'){
      const scope=new AbortController();
      const stop=()=>scope.abort();
      process.once('SIGINT',stop);
      process.once('SIGTERM',stop);
      await openSshBackend(site).relay(option,options.port,{signal:scope.signal,onReady:socket=>{
        console.log('ACM_PRIVATE_SOCKET='+socket);
      }});
    }else {
      const token=readFileSync(0,'utf8').trim();
      if(!/^[A-Za-z0-9_-]{43}$/.test(token)) die('PERSONAL_OPERATOR_TOKEN_INVALID');
      const url='http://127.0.0.1:'+options.port;
      const call=action=>desktopCommand(config,options.port,action,token);
      if(action==='stop'){
        await call('stop');
        console.log('ACM_PERSONAL_STOPPING');
      }else if(action==='start'){
        let service;
        const stop=close=>{void close().catch(()=>{process.exitCode=1;console.error('ACM_PERSONAL_STOP_HOLD');});};
        try{
          service=await startService(path,{sitePath:site==='-'?undefined:site,requestStop:stop});
        }catch(error){
          if(error.code!=='EADDRINUSE'&&error.message!=='INSTALLATION_LOCKED') throw error;
        }
        try{
          if(service){
            process.once('SIGINT',()=>stop(service.close));
            process.once('SIGTERM',()=>stop(service.close));
          }
          const {ticket}=await call('browser-ticket');
          if(service) console.log('ACM_LISTEN='+JSON.stringify(service.info));
          if(option!=='--no-browser'){
            const browser=spawn(join(process.env.SystemRoot,'explorer.exe'),[url+'/personal#launch='+ticket],
              {windowsHide:true,stdio:'ignore'});
            browser.on('error',()=>console.error('ACM_PERSONAL_BROWSER_UNAVAILABLE'));
            browser.unref();
          }
          console.log('ACM_PERSONAL_READY '+url+'/personal');
        }catch(error){await service?.close();throw error;}
      }else die('PERSONAL_USAGE');
    }
  }
}catch(error){
  const code=[error.code,error.message].find(value=>/^[A-Z][A-Z0-9_]{2,80}$/.test(value??''));
  console.error('ACM_PERSONAL '+(code??'OPERATION_FAILED'));
  if(code==='PERSONAL_OWNER_UNVERIFIED') console.error('無法核對本機控制器，未傳送憑證。請確認啟動槽及連線埠，使用遠端轉送時請從遠端入口登入。');
  process.exitCode=1;
}

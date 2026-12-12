import {existsSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {validateConfig,validateTokens} from '../tools/config.mjs';
import {digest,jsonBytes,readJson,replaceJson,snapshotFile} from '../tools/files.mjs';
import {inventoryData,storageSealName,writeStorageSeal} from '../tools/storage.mjs';
import {verifyInstallationManifest,marker} from '../tools/manifest.mjs';
import {acquireInstallationLock,assertPinned,assertPrivateInstallation,pinPath,sameIdentity,samePin} from '../tools/lock.mjs';
import {parseLegacyHistory} from './legacy-history.mjs';

const snapshotLimit=1024*1024;

export function openSettings(configPath,{requiredConfigSha256}={}){
  const config=pinPath(configPath,'file');
  if (basename(config.path)!=='config.json') throw Error('EXPECTED_CONFIG_JSON');
  const root=dirname(config.path);
  const tokenPath=join(root,'tokens.json');
  const data=pinPath(join(root,'data'),'directory');
  const archivePath=join(data.path,'legacy-history.json');
  const paths=[config.path,tokenPath,join(root,marker),data.path];
  assertPrivateInstallation(root,paths);
  const release=acquireInstallationLock(config.path);
  try {
    const manifest=verifyInstallationManifest(root);
    const layout=inventoryData(root);
    const sealPath=join(root,storageSealName);
    const configFile=readJson(config.path);
    let tokenFile=readJson(tokenPath);
    if (!sameIdentity(config.id,configFile.pin.id)) throw Error('INSTALLATION_SETTINGS_CHANGED');
    if (requiredConfigSha256!==undefined&&requiredConfigSha256!==configFile.sha256) throw Error('REVIEWED_CONFIGURATION_CHANGED');
    const options=validateConfig(configFile.value);
    validateTokens(tokenFile.value);
    const archive=existsSync(archivePath)?readJson(archivePath):null;
    const legacy=archive?parseLegacyHistory(archive.value):null;
    let seal=layout.files.includes(storageSealName)?readJson(sealPath):null;
    const files=[manifest,configFile,...(archive?[archive]:[])];
    if (seal) files.push(seal);
    function recordStorageReady(){
      if (seal) return;
      // 開始接收請求前，把資料庫曾啟用的證據留在資料目錄之外。
      writeStorageSeal(root);
      seal=readJson(sealPath);
      files.push(seal);
    }
    function verifyRegistry(){
      try {
        assertPinned(data);
        if (existsSync(archivePath)!==Boolean(archive) || existsSync(sealPath)!==Boolean(seal)) return false;
        return [...files,tokenFile].every(file=>{
          const current=snapshotFile(file.pin.path,snapshotLimit);
          // snapshotFile 已在開啟前與讀完後核對整條實體路徑，直接和啟動時的每層身分比對。
          return samePin(file.pin,current.pin)&&file.sha256===current.sha256;
        });
      } catch {return false;}
    }
    if (!verifyRegistry()) throw Error('INSTALLATION_SETTINGS_CHANGED');
    function saveRegistry(next){
      if(!options.personal||!verifyRegistry()) throw Error('INSTALLATION_SETTINGS_CHANGED');
      validateTokens(next);
      const staged=replaceJson(tokenFile,next);
      // 只接納此程序剛授權寫入的完整內容。外部換檔仍然採失敗停機。
      const updated=readJson(tokenPath);
      if(!sameIdentity(staged.id,updated.pin.id)||updated.sha256!==digest(jsonBytes(next)))
        throw Error('INSTALLATION_SETTINGS_CHANGED');
      tokenFile=updated;
    }
    return {options,tokens:()=>tokenFile.value.tokens,tokenRegistry:{read:()=>tokenFile.value,save:saveRegistry},
      legacy,dataDir:data.path,verifyRegistry,recordStorageReady,release};
  } catch(cause){
    release();
    throw cause;
  }
}

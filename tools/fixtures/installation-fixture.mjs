import {join} from 'node:path';
import {createWorkspaceFixture} from './workspace-fixture.mjs';

const contents=['config.json','tokens.json','storage-seal.json',
  ...['controller','telemetry','personal'].flatMap(db=>['','-wal','-shm','-journal'].map(ext=>join('data',db+'.sqlite'+ext)))];

export function installationFixture(prefix,installs,backups=[]){
  const paths=[...installs,...backups].flatMap(name=>
    [...contents,backups.includes(name)?'backup-manifest.json':'install-manifest.json'].map(file=>join(name,file)));
  return createWorkspaceFixture(prefix,paths);
}

// 在建立指令完成時登記。發生未預期的部分建立時，保留原物件，清理時不另行採認。
export async function recordSlot(fixture,slot){
  await fixture.recordDirectory(slot);
  await fixture.recordDirectory(join(slot,'data'));
}

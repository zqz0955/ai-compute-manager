// 在欲量測的版本目錄執行。相同資料與寫入間隔，使用本機 SQLite 和原本的 FULL 同步策略。
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createWorkspaceFixture} from './workspace-fixture.mjs';

const {openTelemetry}=await import(pathToFileURL(resolve('src/telemetry.mjs')));
const fixture=await createWorkspaceFixture('jcm-telemetry-cost-',
  ['','-wal','-shm','-journal'].map(suffix=>'telemetry.sqlite'+suffix));
const at=1700000000000;
const size=20000, ticks=60;
const sample=(id,sampledAt)=>({id,source:'PINNED_SSH',status:'ONLINE',identityVerified:true,
  ramBytes:8589934592,metrics:{sampledAt,cpuPercent:20,ramUsedBytes:2147483648}});
const ledger=openTelemetry(fixture.root);
const observer=new DatabaseSync(join(fixture.root,'telemetry.sqlite'));
try{
  ledger.record(Array.from({length:size},(_,i)=>sample(i%2?'peer':'host',at-size/2+Math.floor(i/2))),at);
  // 只在新建的量測庫重設 WAL，避免把檔案重用誤算成零寫入。
  assert.equal(observer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0);
  const timings=[],start=process.cpuUsage();
  for(let i=1;i<=ticks;i++){
    const now=at+i*5000;
    const started=performance.now();
    ledger.record([sample('host',now),sample('peer',now)],now);
    timings.push(performance.now()-started);
  }
  const cpu=process.cpuUsage(start);
  const rows=ledger.history({limit:size+1,to:at+ticks*5000});
  assert.equal(rows.length,size);
  assert.equal(rows[0].sampledAt,at-size/2+ticks);
  assert.equal(rows.at(-1).sampledAt,at+ticks*5000);
  assert.equal(rows.filter(row=>row.nodeId==='peer').length,size/2);
  const totalMs=timings.reduce((a,b)=>a+b,0);
  timings.sort((a,b)=>a-b);
  console.log(JSON.stringify({node:process.version,sqlite:process.versions.sqlite,platform:process.platform,
    retainedSamples:rows.length,transactions:ticks,insertedPerTransaction:2,cpuMs:(cpu.user+cpu.system)/1000,
    totalMs,medianMs:timings[Math.floor(ticks/2)],p95Ms:timings[Math.ceil(.95*ticks)-1],
    walFrames:observer.prepare('PRAGMA wal_checkpoint(PASSIVE)').get().log,
    pageSize:observer.prepare('PRAGMA page_size').get().page_size}));
}finally{observer.close();ledger.close();await fixture.clean();}

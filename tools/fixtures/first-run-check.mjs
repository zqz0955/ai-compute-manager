// 只在獨立終端執行。實際啟動全新安裝，將本次憑證保留在程序記憶體，從不傳給外部服務。
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createWorkspaceFixture} from './workspace-fixture.mjs';

if(!process.stdin.isTTY||!process.stdout.isTTY) throw Error('PRIVATE_TERMINAL_REQUIRED');
const require=createRequire(import.meta.url);
const {chromium}=require(require.resolve('playwright',{paths:[resolve(dirname(process.execPath),'../node_modules')]}));
const files=['config.json','tokens.json','install-manifest.json','storage-seal.json',
  ...['controller','telemetry','personal'].flatMap(db=>['','-wal','-shm','-journal'].map(ext=>join('data',db+'.sqlite'+ext)))];
const fixture=await createWorkspaceFixture('jcm-first-run-',files.map(name=>join('slot',name)));
const slot=join(fixture.root,'slot'),lock=join(slot,'maintenance.lock');
const report={database:'isolated',inference:false};
const lines=[],original=console.log;
let browser;
try{
  process.argv=[process.execPath,fileURLToPath(new URL('../rc.mjs',import.meta.url)),'first-run',slot];
  console.log=line=>lines.push(...line.split('\n'));
  try{await import('../rc.mjs');}finally{console.log=original;}
  assert.ok(!process.exitCode&&existsSync(lock));
  const url=lines.find(s=>/^http:\/\/127\.0\.0\.1:\d+\/personal$/.test(s));
  const owner=lines.find(s=>/^[a-zA-Z0-9_-]{43}$/.test(s));
  assert.ok(url&&owner);
  const {origin}=new URL(url);
  const query=(path,key)=>fetch(origin+path,{headers:{authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(5000)});
  const errors=[];
  browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--disable-component-update','--no-first-run']});
  const page=await browser.newPage();
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  page.on('pageerror',()=>errors.push('page'));
  page.setDefaultTimeout(6000);
  const element=id=>page.locator('#'+id);
  const visit=async name=>{
    await page.locator('[data-page="'+name+'"]').click();
    await element(name+'-page').waitFor();
    assert.equal(await page.locator('#pages > .page:visible').count(),1);
  };
  await page.goto(url);
  await element('access-token').fill(owner);
  await page.locator('#login-form button').click();
  await page.locator('#overview-grid article').first().waitFor();
  const pages=await page.locator('[data-page]').evaluateAll(nodes=>nodes.map(item=>item.dataset.page));
  assert.equal(pages.length,9);
  for(const name of pages) await visit(name);
  report.pages=pages.length;
  await visit('api');
  await element('create-api-key').click();
  await element('key-editor-name').fill('local-test');
  await element('key-editor-submit').click();
  await element('key-secret').waitFor();
  const key=await element('key-secret').inputValue();
  assert.ok(key.length===43&&key!==owner);
  await element('key-secret-done').click();
  const connection=await query('/v1/acm-connection',key);
  assert.equal(connection.status,200);
  assert.equal((await connection.json()).inferenceReady,false);
  const catalog=await query('/v1/models',key);
  assert.equal(catalog.status,200);
  assert.equal((await catalog.json()).data.length,0);
  assert.equal((await query('/acm/v2/devices',key)).status,403);
  page.once('dialog',dialog=>dialog.accept());
  await element('api-key-rows').getByRole('button',{name:'撤銷'}).click();
  await element('api-key-rows').getByText(/已撤銷/).waitFor();
  assert.equal((await query('/v1/models',key)).status,401);
  report.keyScopeAndRevocation=true;
  let reading;
  for(let attempt=0;attempt<12;attempt++){
    const state=await (await query('/acm/v2/devices',owner)).json();
    assert.equal(state.siteConfigured,false);
    assert.equal(state.inferenceReady,false);
    reading=state.devices.find(row=>['WINDOWS_LOCAL','LINUX_LOCAL'].includes(row.source));
    if(Number.isFinite(reading?.metrics?.cpuPercent)) break;
    await delay(500);
  }
  assert.equal(reading?.status,'ONLINE');
  for(const field of ['cpuPercent','ramUsedBytes','diskUsedBytes']) assert.ok(Number.isFinite(reading.metrics[field]),field);
  report.measuredLocalHost=true;
  assert.deepEqual(errors,[]);
  const registry=readFileSync(join(slot,'tokens.json'),'utf8');
  assert.ok(!registry.includes(key)&&!registry.includes(owner));
}finally{
  await browser?.close();
  if(existsSync(lock)) process.emit('SIGINT');
  for(let i=0;i<100&&existsSync(lock);i++) await delay(100);
  assert.equal(existsSync(lock),false);
  for(const path of [slot,join(slot,'data')]) if(existsSync(path)) await fixture.recordDirectory(path);
  await fixture.clean();
}
console.log('ACM_FIRST_RUN_VERIFIED='+JSON.stringify({...report,lockReleased:true}));

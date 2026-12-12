import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {launchChrome} from '../tools/fixtures/browser-fixture.mjs';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createHttpApp} from '../src/http-app.mjs';
import {createPersonalApi} from '../src/personal-api.mjs';
import {createPersonalKeys} from '../src/personal-keys.mjs';
import {openPersonalStore} from '../src/personal-store.mjs';
import {openTelemetry} from '../src/telemetry.mjs';
import {sshObservation} from '../src/personal-observations.mjs';
import {digest} from '../tools/files.mjs';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';

test('隔離 Chrome：九頁、手機寬度、歷史翻頁、獨立比較與鎖定，推論為測試替身',
  {skip:process.env.ACM_DASHBOARD_BROWSER!=='1',timeout:60000},async t=>{
  const dir=await createWorkspaceFixture('jcm-personal-browser-',
    ['personal.sqlite','telemetry.sqlite'].flatMap(name=>['','-wal','-shm','-journal'].map(s=>name+s)));
  const store=openPersonalStore(dir.root),telemetry=openTelemetry(dir.root);
  const secret=randomBytes(32).toString('base64url');
  let registry={version:1,tokens:[{id:'owner',sha256:digest(secret),scopes:['personal:read','personal:run','personal:stop','manage:read'],
    expiresAt:Date.now()+3600000}]};
  const keys=createPersonalKeys({read:()=>registry,save:next=>{registry=next;}},store);
  const devices=()=>['alpha','beta'].map(id=>({id,label:id,source:'PINNED_SSH',platform:'linux-x64',status:'ONLINE',
    sampledAt:Date.now(),metrics:{cpuCores:4,ramBytes:8*1024**3,ramUsedBytes:2*1024**3,cpuPercent:30},
    resident:[],ollama:'ONLINE',models:[{name:'sample:1',eligible:true,maxContext:4096,maxOutput:512}]}));
  const calls=[];
  const backend={maxParallel:2,devices:async()=>devices(),async generate(job,delta){
    calls.push(job.device);
    delta('fixture ');await delay(30);delta(job.device);
    return {output:'fixture '+job.device,finishReason:'stop',tokensPerSecond:5,usage:{prompt_tokens:3,completion_tokens:2,total_tokens:5}};
  }};
  const personal=createPersonalApi({store,keys,backend});
  const controller={nodes:()=>[],snapshot:()=>({nodes:[],jobs:[],locks:[],events:[]})};
  const observations=()=>devices().map(sshObservation);
  const server=createHttpApp({controller,telemetry,observations,mode:'read-only',personal,tokens:()=>registry.tokens});
  let browser;
  t.after(async()=>{
    await browser?.close();
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    await personal.close();telemetry.close();await dir.clean();
  });
  telemetry.record(observations());
  for(let i=0;i<101;i++){
    const pair=store.createComparison('pair '+i);
    const job=store.begin({thread:pair.left_thread,device:'alpha',model:'sample:1',prompt:'test '+i});
    store.finish(job.id,'SUCCEEDED','answer '+i,{tokensPerSecond:i===0?5000:10},null);
  }
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  // 只使用一次性瀏覽器與本機服務。測試不讀取日常設定檔或連線外部模型庫。
  browser=await launchChrome(dir);
  const page=await browser.newPage({viewport:{width:1366,height:850},locale:'zh-TW'});
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('response',response=>{if(response.status()>=400) errors.push([new URL(response.url()).pathname,response.status()]);});
  const find=id=>page.locator('#'+id);
  const visit=name=>page.locator('[data-page="'+name+'"]').click();
  const flip=async(id,label,number)=>{
    await find(id).getByRole('button',{name:label,exact:true}).click();
    await find(id).getByText('第 '+number+' 頁',{exact:true}).waitFor();
  };
  await page.goto(origin+'/personal');
  await find('access-token').fill(secret);
  await page.locator('#login-form button').click();
  await page.locator('#overview-grid article').first().waitFor();
  const available=backend.devices;
  backend.devices=async()=>devices().map(row=>({...row,models:[],ollama:'OLLAMA_OFFLINE'}));
  await visit('overview');
  await find('overview-status').getByText('沒有可用的聊天模型',{exact:true}).waitFor();
  await visit('settings');
  await find('settings-checks').getByText(/Ollama 未回應/).first().waitFor();
  backend.devices=available;
  await visit('overview');
  await find('overview-status').getByText('可受理',{exact:true}).waitFor();
  const pages=await page.locator('[data-page]').evaluateAll(items=>items.map(row=>row.dataset.page));
  assert.equal(pages.length,9);
  for(const width of [1366,390]){
    await page.setViewportSize({width,height:850});
    for(const name of pages){
      await visit(name);
      assert.equal(await page.locator('#pages > .page:visible').count(),1,name);
      assert.equal(await find(name+'-page').isVisible(),true);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' overflows '+width);
    }
  }
  await visit('history');await page.locator('#monitor-charts svg').first().waitFor();
  await visit('tasks');
  await flip('task-pages','較早',2);
  assert.equal(await page.locator('#task-rows tr').count(),1);
  await visit('performance');
  await find('performance-rows').getByText('100',{exact:true}).waitFor();
  await visit('tasks');
  await page.locator('#task-rows button').first().click();
  await find('messages').getByText('answer 0',{exact:true}).waitFor();
  await flip('thread-pages','較早',2);await flip('thread-pages','較早',3);
  await page.locator('#threads button').last().click();
  await page.locator('#threads [aria-current]').waitFor();
  assert.equal(await page.locator('#threads button').count(),2);
  await flip('thread-pages','最新',1);
  await find('compare-toggle').click();await flip('compare-pages','較早',2);
  await find('compare-history').selectOption({label:'pair 0'});
  await find('compare-answer-a').getByText('answer 0',{exact:true}).waitFor();
  await flip('compare-pages','較新',1);
  await find('compare-prompt').fill('dual');await find('compare-send').click();
  for(const [lane,id] of [['a','alpha'],['b','beta']]){
    await find('compare-answer-'+lane).getByText('fixture '+id,{exact:true}).waitFor();
  }
  // 一軌完成得快時，較慢一軌的模型資格可能暫時過期。不可把已選工作改送到另一台。
  const sendPair=find('compare-send'),laneB=find('compare-model-b');
  await page.locator('#compare-send:enabled').waitFor();
  const selected=await laneB.inputValue();
  assert.equal(selected,'beta/sample:1');
  backend.devices=async()=>devices().map(row=>row.id==='beta'?{...row,modelDataStale:true,
    ollama:'UNKNOWN',models:row.models.map(m=>({...m,eligible:false}))}:row);
  await visit('monitor');await find('refresh-monitor').click();
  await page.waitForFunction(()=>!document.querySelector('#compare-model-b option[value="beta/sample:1"]:enabled'));
  assert.equal(await laneB.inputValue(),selected);
  assert.equal(await laneB.evaluate(select=>select.selectedOptions[0]?.disabled),true);
  assert.equal(await sendPair.isDisabled(),true);
  backend.devices=available;
  await visit('chat');
  await page.locator('#compare-send:enabled').waitFor();
  assert.equal(await laneB.inputValue(),selected);
  await find('compare-toggle').click();
  await find('new-thread').click();await find('prompt').fill('single');await find('send').click();
  await find('messages').getByText('fixture alpha',{exact:true}).waitFor();
  assert.deepEqual(calls.slice(0,2).sort(),['alpha','beta']);assert.equal(calls.length,3);
  await visit('api');
  const localSocket='127.0.0.1:'+server.address().port;
  const forwarding=page.locator('[aria-labelledby="api-remote-title"]');
  const ssh=await forwarding.locator('pre').first().textContent();
  assert.ok(ssh.includes('StrictHostKeyChecking=yes'));
  assert.ok(ssh.endsWith('-L '+localSocket+':'+localSocket+' acm-controller'));
  assert.ok((await forwarding.textContent()).includes(origin+'/v1'));
  assert.ok(!(await forwarding.textContent()).includes('分別調整'));
  const python=await find('api-python').textContent(),curl=await find('api-curl').textContent();
  assert.ok(python.includes('trust_env=False')&&python.includes('follow_redirects=False'));
  assert.equal(curl.match(/curl --disable --noproxy '\*'/g)?.length,2);
  for(const sample of [python,curl]){
    assert.ok(sample.includes(new URL(page.url()).origin+'/v1')&&sample.includes('Idempotency-Key'));
    assert.ok(!sample.includes(secret));
  }
  await page.locator('#api-budget summary').click();
  await find('api-budget-content').fill('budget');
  await find('api-budget-submit').click();
  await find('api-budget-result').getByText(/198.*4096/).waitFor();
  assert.equal(calls.length,3);
  await find('create-api-key').click();
  await find('key-editor-name').fill('offline test');await find('key-editor-submit').click();
  await find('key-secret').waitFor();assert.ok((await find('key-secret').inputValue()).length>0);
  await find('key-secret-done').click();
  // 已離開的簽發回應不得在另一個編輯視窗呈現。
  const intercepted=Promise.withResolvers(),resume=Promise.withResolvers();
  await page.route('**/acm/v2/api-keys',async route=>{
    if(route.request().method()!=='POST') return route.continue();
    const response=await route.fetch();
    intercepted.resolve();
    await resume.promise;
    await route.fulfill({response});
  });
  await find('create-api-key').click();await find('key-editor-name').fill('before leaving');
  await find('key-editor-submit').click();
  try{
    await intercepted.promise;
    await page.goBack();await find('chat-page').waitFor();
    await visit('api');await find('create-api-key').click();
  }finally{resume.resolve();}
  await page.waitForFunction(()=>!document.querySelector('#key-editor-submit').disabled);
  assert.equal(await find('key-reveal').isVisible(),false);
  assert.equal(await find('key-secret').inputValue(),'');
  await find('key-edit-cancel').click();
  await find('sign-out').click();await find('login').waitFor();
  assert.equal(await find('key-secret').inputValue(),'');
  assert.equal(await page.locator('#threads button, #task-rows tr, #compare-model-a option, #compare-model-b option').count(),0);
  assert.deepEqual(errors,[]);
});

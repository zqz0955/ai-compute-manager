import {renderMarkdown} from './personal-markdown.js';
import {createApiCenter} from './personal-keys.js';
import {createComparison} from './personal-comparison.js';
import {historyPager} from './personal-history.js';
import {createModelCatalog} from './personal-catalog.js';
import {createModelLibrary} from './personal-library.js';
import {resourceMetrics,renderResourceCharts} from './resource-charts.js';

const el=id=>document.getElementById(id);
const prompts=el('messages'),device=el('device'),model=el('model'),processor=el('processor');
const sessionKey='acm-v2-operator';
const notice=message=>{el('notice').textContent=message;el('notice').hidden=!message;};
const fromLauncher=new URLSearchParams(location.hash.slice(1)).get('launch');
if(fromLauncher) history.replaceState(null,'',location.pathname);
let token='',nodes=[],thread=null,busy=false,workspaceState={},threadVersion=0,devicesVersion=0,threadView=null,chatJob=null;
let tasks=[],recentTasks=[],taskVersion=0,historyVersion=0,activeListKey=null;
const pageButtons=[...document.querySelectorAll('[data-page]')];
const states={SUCCEEDED:'完成',FAILED:'失敗',HOLD:'待核對',RUNNING:'執行中'};
const errorNames={
  PERSONAL_SITE_UNAVAILABLE:'個人設備設定尚未就緒。',
  NO_LIVE_DEVICE:'沒有有效的設備採樣',
  NO_ELIGIBLE_MODEL:'沒有可用的聊天模型',
  SITE_FILE_MISSING:'站點設定或信任檔案缺失。請核對 --site 路徑與檔案。',
  SITE_FILE_PERMISSIONS:'控制器無法安全開啟站點檔案。請核對擁有者與私有目錄權限。',
  DISPATCH_AUTHORITY_REQUIRED:'僅供監控，尚未取得設備派送權。',
  LINUX_PERSONAL_CUTOVER_REQUIRED:'Linux 控制器可讀取設備，個人推論須完成原站點交接。',
  PERSONAL_PENDING_HOLD:'先前工作需要核對，後續推論暫停。',
  FORMAL_STATE_NEEDS_CHECK:'有可能使用同一資源的服務，個人推論暫停。',
  FORMAL_STATE_CHANGED:'正式工作資料已變更，個人推論暫停。',
  FORMAL_RESOURCE_HOLD:'既有受控資源仍保留，個人推論暫停。',
  SSH_TRUST_CHANGED:'SSH 信任設定已變更，請聯絡設備管理員。',
  UPSTREAM_BUSY_OR_UNVERIFIED:'設備忙碌、記憶體不足或狀態待核對。',
  UPSTREAM_MODEL_CHANGED:'模型尚待核對，請重新整理模型清單。',
  UPSTREAM_RESOURCE_UNKNOWN:'Ollama 終態需要核對。',
  PERSONAL_INTERRUPTED:'擱置於上次服務結束時。',
  SSH_OR_OLLAMA_UNAVAILABLE:'SSH 或 Ollama 暫無法回應。',
  OLLAMA_OFFLINE:'Ollama 未回應',
  READ_ONLY_SAMPLED:'唯讀模型清單',
  OBSERVATION_ONLY:'監控來源尚無個人推論資格',
  WINDOWS_OLLAMA_UNCONFIGURED:'Windows Ollama 尚未就緒',
  OLLAMA_RESPONSE:'Ollama 回應需核對',
  GPU_OFFLOAD_UNVERIFIED:'GPU 資格或本次 offload 尚未確認。',
  GPU_ASSET_HOLD:'獨立 GPU 引擎或資產需核對。',
  GPU_POOL_UNKNOWN:'無法讀取本機 GPU 的唯讀頁池計數，可選 CPU 或 Auto。',
  GPU_POOL_COLD:'GPU 閒置頁不足，可選 CPU 或 Auto。',
  CAPACITY_UNKNOWN:'目前無法判定可用記憶體。',
  CAPACITY_UNAVAILABLE:'可用記憶體不足。可降低上下文或選擇較小的模型。',
  MODEL_CHAT_UNVERIFIED:'Ollama 尚未回報可用的文字聊天能力或模型上下文。',
  CONTEXT_LIMIT:'訊息超出本機模型的上下文容量，請縮短內容。',
  JOB_CANCELLED:'已取消輸出，設備已完成收尾。',
  BUSY:'有工作正在處理，請稍候。',
  UNAUTHENTICATED:'存取憑證已失效，請重新從桌面開啟或登入。',
  SCOPE_REQUIRED:'此憑證缺少工作區權限。',
  TOKEN_REGISTRY_UNAVAILABLE:'服務需重新核對憑證與設定。'
};
const stateText=code=>errorNames[code]??code??'未知';
const node=(tag,text,css)=>{
  const item=document.createElement(tag);
  if(text!==undefined) item.textContent=text;
  if(css) item.className=css;
  return item;
};
const time=value=>value==null?'未知':new Intl.DateTimeFormat('zh-TW',{
  month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false
}).format(value);
const percent=value=>Number.isFinite(value)?value.toFixed(1)+'%':'未知';
const gib=value=>Number.isFinite(value)?(value/1024**3).toFixed(1)+' GiB':'未知';
const capacity=(used,total)=>Number.isFinite(used)&&Number.isFinite(total)?gib(used)+' / '+gib(total):gib(total);
const combined=item=>[
  item?.processor?item.processor.toUpperCase():null,
  item?.gpuStats?item.gpuStats.offloadedLayers+'/'+item.gpuStats.totalLayers+' 層 GPU offload':null,
  Number.isFinite(item?.firstTokenMs)?'首段回應 '+(item.firstTokenMs/1000).toFixed(2)+' 秒':null,
  Number.isFinite(item?.loadMs)?'載入 '+(item.loadMs/1000).toFixed(2)+' 秒':null,
  Number.isFinite(item?.wallMs)?(item.wallMs/1000).toFixed(2)+' 秒':null,
  Number.isFinite(item?.tokensPerSecond)?item.tokensPerSecond.toFixed(2)+' tokens/s':null,
  item?.usage?'輸入 '+item.usage.prompt_tokens+' · 輸出 '+item.usage.completion_tokens+' tokens':null,
  item?.finishReason==='length'?'已達輸出上限':null
].filter(Boolean).join(' · ');

async function request(path,body,method=body===undefined?'GET':'POST'){
  const headers={authorization:'Bearer '+token};
  if(body!==undefined) headers['content-type']='application/json';
  const response=await fetch(path,{method,headers,cache:'no-store',redirect:'error',...(body===undefined?{}:{body:JSON.stringify(body)})});
  if(!response.ok){
    const data=await response.json().catch(()=>null);
    throw Object.assign(Error(data?.error?.message??('HTTP '+response.status)),{details:data?.error?.details});
  }
  return response;
}
const get=async path=>(await request(path)).json();
const post=async(path,body)=>(await request(path,body)).json();
const apiCenter=createApiCenter({get,post,request,notice,stateText});
const modelLibrary=createModelLibrary({el,node,get,post,gib});
const modelCatalog=createModelCatalog({el,node,post,deviceOptions,gib,planDownload:modelLibrary.planDownload});
window.addEventListener('pagehide',()=>apiCenter.clear());

function routePage(){
  const value=new URLSearchParams(location.hash.slice(1)).get('page');
  return pageButtons.some(button=>button.dataset.page===value)?value:'overview';
}
function page(name,writeUrl=true){
  if(!pageButtons.some(button=>button.dataset.page===name)) return;
  const hash='#page='+name;
  if(writeUrl&&location.hash!==hash) history.pushState(null,'',location.pathname+hash);
  for(const button of pageButtons){
    const selected=button.dataset.page===name;
    button.classList.toggle('current',selected);
    if(selected) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
    el(button.dataset.page+'-page').hidden=!selected;
  }
  el('history-holder').hidden=name!=='chat'||!token;
  document.title=pageButtons.find(button=>button.dataset.page===name).textContent+' · AI Compute Manager';
  window.scrollTo(0,0);
  if(['overview','monitor','history','devices','settings','chat'].includes(name)) void refreshDevices();
  if(name==='devices') void modelLibrary.refresh();
  if(name==='tasks'||name==='performance') void refreshTasks();
  if(name==='tasks') void refreshArchive();
  if(name==='api') void apiCenter.refresh();
  else apiCenter.clear();
}

function selectedModels(){
  const available=nodes.filter(item=>item.status==='ONLINE'&&(device.value==='auto'||device.value===item.id));
  const models=new Map();
  for(const item of available) for(const row of item.models.filter(model=>model.eligible)){
    const prior=models.get(row.name);
    models.set(row.name,prior?{...prior,maxContext:Math.max(row.maxContext,prior.maxContext),
      maxOutput:Math.max(row.maxOutput,prior.maxOutput),gpu:row.gpu?.available?row.gpu:prior.gpu??row.gpu}:row);
  }
  return [...models.values()];
}

function controls(){
  const eligible=selectedModels();
  const working=busy||comparison.running;
  const selected=eligible.find(row=>row.name===model.value);
  const gpuBlocked=processor.value==='gpu'&&!selected?.gpu?.available;
  const contextBlocked=el('model-context').selectedOptions[0]?.disabled;
  const availability=device.selectedOptions[0]?.disabled?'所選設備目前無法接收工作。請等待設備恢復，或選擇其他設備。':
    model.value&&!selected?'所選模型目前無法在這台設備推論。請等待模型恢復，或選擇其他模型。':
    gpuBlocked?'所選 GPU 目前無法使用。'+stateText(selected?.gpu?.reason??'GPU_OFFLOAD_UNVERIFIED'):
    contextBlocked?'所選上下文超過目前可用容量。請選擇自動或較小的上下文。':'';
  const status=el('chat-availability');
  if(status.textContent!==availability) status.textContent=availability;
  status.hidden=!availability;
  el('send').disabled=!token||working||workspaceState.busy||Boolean(workspaceState.hold)||!selected||Boolean(availability);
  el('cancel-job').hidden=!busy;
  el('cancel-job').disabled=!chatJob||chatJob.cancelRequested;
  device.disabled=busy;
  model.disabled=busy||!eligible.length;
  processor.disabled=busy||!eligible.length;
  el('stop').disabled=working||workspaceState.busy||workspaceState.concurrency?.active>0;
  el('new-thread').disabled=working||!token;
  el('sign-out').disabled=working;
  if(busy) el('compare-toggle').disabled=true;
  else if(!comparison.running) el('compare-toggle').disabled=false;
  for(const button of el('threads').querySelectorAll('button')) button.disabled=working;
  threadPages.lock(working);
}
function modelParameters(){
  const selected=selectedModels().find(item=>item.name===model.value);
  const context=el('model-context'),output=el('max-tokens');
  processor.querySelector('[value="gpu"]').disabled=!selected?.gpu?.available;
  const gpu=processor.value==='gpu'?selected?.gpu:null;
  const previous=context.value||'auto',max=gpu?.maxContext??selected?.maxContext??0;
  const allowed=[2048,4096,8192,16384,32768].filter(value=>value<=max);
  context.replaceChildren(new Option('自動','auto'),
    ...allowed.map(value=>new Option(value.toLocaleString()+' tokens',value)));
  // 採樣或切換設備時保留明確指定的參數，讓使用者自行決定是否改用自動。
  if(previous!=='auto'&&!allowed.includes(Number(previous))){
    const unavailable=new Option(Number(previous).toLocaleString()+' tokens（目前不可用）',previous);
    unavailable.disabled=true;context.add(unavailable);
  }
  context.value=previous;
  context.disabled=!allowed.length;
  output.max=String(gpu?.maxOutput??selected?.maxOutput??512);
  controls();
}
function keepChatSelection(select,value){
  if(!value) return;
  if(!Array.from(select.options).some(option=>option.value===value)){
    const unavailable=new Option(value+'（目前不可用）',value);
    unavailable.disabled=true;
    select.add(unavailable);
  }
  select.value=value;
}
function renderModel(){
  const selected=model.value;
  const items=selectedModels();
  model.replaceChildren(...items.map(item=>new Option(item.name,item.name)));
  if(!items.length) model.add(new Option('無可用模型',''));
  keepChatSelection(model,selected);
  modelParameters();
}

const sourceName=source=>({PINNED_SSH:'受信 SSH',WINDOWS_LOCAL:'Windows 本機',LINUX_LOCAL:'Linux 控制器',JETSON_AGENT:'Jetson Agent',
  V06_V07_BRIDGE:'既有監控轉接'})[source]??'未知';
const visible=name=>!el(name+'-page').hidden;
function deviceOptions(id,list,emptyLabel){
  const select=el(id),value=select.value;
  select.replaceChildren(...(emptyLabel?[new Option(emptyLabel,'')]:[]),
    ...list.map(item=>new Option(item.label,item.id)));
  if([...select.options].some(option=>option.value===value)) select.value=value;
}
function renderDevices(){
  function card(item,mode){
    const stale=item.status!=='ONLINE'||Date.now()-(item.sampledAt??0)>15000;
    const box=node('article',undefined,'device-card');
    const metrics=stale?{}:item.metrics??{};
    box.append(node('h2',item.label),
      node('p',[stale?'等候新採樣':'即時採樣',item.ollama==='ONLINE'?'Ollama 在線':stateText(item.ollama)].join(' · '),'muted'));
    const list=node('dl');
    const readings=[
      ['CPU',percent(metrics.cpuPercent)],['GPU',percent(metrics.gpuPercent)],
      ['記憶體',capacity(metrics.ramUsedBytes,metrics.ramBytes)],['可用記憶體',metrics.availableKiB==null?'未知':gib(metrics.availableKiB*1024)],['磁碟',capacity(metrics.diskUsedBytes,metrics.diskBytes)],
      ['交換空間',capacity(metrics.swapUsedBytes,metrics.swapBytes)],
      ['溫度',Number.isFinite(metrics.temperatureC)?metrics.temperatureC.toFixed(1)+' °C':'未知']
    ];
    for(const [label,value] of mode==='overview'?readings.slice(0,3):readings){
      const row=node('div');row.append(node('dt',label),node('dd',value));
      if(mode==='monitor'){
        const used={CPU:metrics.cpuPercent,GPU:metrics.gpuPercent,
          記憶體:Number.isFinite(metrics.ramUsedBytes)?metrics.ramUsedBytes/metrics.ramBytes*100:null,
          磁碟:Number.isFinite(metrics.diskUsedBytes)?metrics.diskUsedBytes/metrics.diskBytes*100:null}[label];
        if(Number.isFinite(used)&&used>=0&&used<=100){
          const bar=node('meter');bar.min=0;bar.max=100;bar.value=used;
          bar.setAttribute('aria-label',label+' 使用率');row.append(bar);
        }
      }
      list.append(row);
    }
    const platform=({'linux-arm64':'Linux ARM64','linux-x64':'Linux x86-64'})[item.platform];
    const host=item.source==='PINNED_SSH'?[platform??'未知平台',metrics.cpuCores?metrics.cpuCores+' 個邏輯 CPU':null]:[];
    box.append(list,node('p',[sourceName(item.source),...host,time(item.sampledAt)].filter(Boolean).join(' · '),'muted'));
    if(mode==='overview'){
      const button=node('button','歷史曲線');
      button.type='button';
      button.addEventListener('click',()=>{el('monitor-node').value=item.id;historyOptions();page('history');});
      box.append(button);
    }
    if(mode!=='models') return box;
    box.append(node('p','駐留模型　'+(stale||item.resident===null?'未知':item.resident?.join('、')||'目前無駐留')));
    if(stale||item.modelDataStale) box.append(node('p','模型清單沿用最近取得的資料。','muted'));
    if(item.inventorySampledAt) box.append(node('small','模型盤點時間　'+time(item.inventorySampledAt)));
    const models=node('ul');
    for(const entry of item.models??[]){
      const row=node('li',entry.name);
      row.append(node('small',[entry.eligible?(entry.gpu?.available?'CPU / GPU · 上下文 ':'CPU · 上下文 ')+entry.maxContext+' · 輸出 '+entry.maxOutput:
        stateText(entry.reason??'未開放'),gib(entry.size)].join(' · ')));
      if(entry.minimumKiB) row.append(node('small','目前至少需 '+gib(entry.minimumKiB*1024)+' 可用記憶體'));
      if(entry.gpu?.reason?.startsWith('GPU_POOL_')) row.append(node('small',stateText(entry.gpu.reason)));
      if(entry.capacityEstimates?.length) row.append(node('small','CPU 容量估算 · '+entry.capacityEstimates
        .map(item=>item.context.toLocaleString()+' tokens '+gib(item.requiredKiB*1024)).join(' · ')));
      if(entry.details?.length) row.append(node('small',entry.details.join(' · ')));
      if(entry.digest) row.append(node('small',entry.digest));
      models.append(row);
    }
    if(models.childElementCount) box.append(models);
    return box;
  }
  const modelNode=el('models-node').value;
  for(const [grid,list,mode] of [
    [el('overview-grid'),nodes,'overview'],[el('monitor-grid'),nodes,'monitor'],
    [el('device-grid'),nodes.filter(item=>!modelNode||item.id===modelNode),'models']
  ]){
    grid.replaceChildren(...(list.length?list.map(item=>card(item,mode)):[node('p','目前沒有可核對的設備。','muted')]));
  }
}
async function refreshHistory(){
  if(!token||!visible('history')) return;
  const version=++historyVersion;
  const ids=[el('monitor-node').value,el('monitor-compare').value].filter(Boolean);
  const window=el('monitor-range').value;
  const name=id=>nodes.find(row=>row.id===id)?.label??id;
  const results=await Promise.allSettled(ids.map(id=>get('/acm/v1/dashboard/history?'+new URLSearchParams({nodeId:id,window}))));
  if(version!==historyVersion||!token||!visible('history')) return;
  const groups=results.map((result,index)=>({id:ids[index],samples:result.value?.samples??[]}));
  const charts=el('monitor-charts');
  charts.classList.toggle('comparing',groups.length===2);
  renderResourceCharts(charts,groups,{name,time});
  el('monitor-history-status').textContent=groups.length?groups.map((group,index)=>{
    const result=results[index];
    if(result.status==='rejected') return name(group.id)+' · '+result.reason.message;
    const count=result.value.totalSamples??group.samples.length;
    return name(group.id)+' · '+(count===0?'尚無採樣':group.samples.length+' 筆顯示採樣'+(count>group.samples.length?'（共 '+count+' 筆）':''));
  }).join(' ／ '):'等候設備樣本。';
  const samples=groups.flatMap(group=>group.samples).sort((a,b)=>b.sampledAt-a.sampledAt);
  el('monitor-sample-details').hidden=!samples.length;
  el('monitor-samples').replaceChildren(...samples.map(sample=>{
    const row=node('tr');
    row.append(node('td',time(sample.sampledAt)),node('td',name(sample.nodeId)+' · '+sourceName(sample.source)),
      ...resourceMetrics.map(spec=>{const value=spec.get(sample);return node('td',value===null?'未知':value.toFixed(1));}));
    return row;
  }));
}
function historyOptions(){
  deviceOptions('monitor-node',nodes);
  deviceOptions('monitor-compare',nodes.filter(item=>item.id!==el('monitor-node').value),'單一設備');
}
async function refreshDevices(){
  const latest=++devicesVersion;
  try{
    const state=await get('/acm/v2/devices');
    if(latest!==devicesVersion||!token) return;
    const previous=device.value;
    const priorHold=workspaceState.hold;
    workspaceState=state;
    nodes=state.devices;
    comparison.update(nodes,state);
    modelCatalog.update(nodes);
    deviceOptions('models-node',nodes,'全部設備');
    historyOptions();
    const online=nodes.filter(row=>row.status==='ONLINE'&&Date.now()-(row.sampledAt??0)<=15000).length;
    const active=state.concurrency?.active??0;
    el('monitor-status').textContent=active+' 份個人工作執行中';
    const ready=state.inferenceReady?'可受理':stateText(state.inferenceReason??state.hold);
    el('settings-site').textContent=(state.siteConfigured?'已載入站點。':'目前未載入站點。')+' 個人派送 · '+ready;
    const checks=nodes.map(item=>{
      const eligible=item.models?.filter(row=>row.eligible).length??0;
      const reason=item.status!=='ONLINE'?'採樣過期或無法連線，請核對設備及 SSH 連線。':
        item.dispatchAuthority==='UNVERIFIED'?'派送權未確認，請核對控制器交接。':
        eligible?eligible+' 個聊天模型符合最近一次盤點。':
        item.ollama!=='ONLINE'?stateText(item.ollama):
        item.dispatchAuthority==='MONITOR_ONLY'?'唯讀監控，尚未取得派送權。':
        '未找到可用模型，請到模型中心查看安裝與容量。';
      return node('li',item.label+' · '+reason);
    });
    if(state.hold==='PERSONAL_PENDING_HOLD')
      checks.unshift(node('li','保留未完成標記。請在任務中心查看待核對工作，逐台確認派送權、引擎終態及資源清場。重新啟動不會解除保留。'));
    el('settings-checks').replaceChildren(...checks);
    el('stop').hidden=!state.browserStopAvailable;
    el('host-stop').hidden=state.browserStopAvailable;
    el('overview-status').replaceChildren(...[
      ['設備採樣有效',online+' / '+nodes.length],
      ['個人工作',active+' / '+(state.concurrency?.limit??1)],
      ['個人派送',ready]
    ].map(([label,value])=>{
      const card=node('dl',undefined,'panel');card.append(node('dt',label),node('dd',String(value)));return card;
    }));
    device.replaceChildren(...nodes.map(item=>{
      const option=new Option(item.label,item.id);
      option.disabled=item.status!=='ONLINE'||!item.models?.some(entry=>entry.eligible);
      return option;
    }));
    if(nodes.some(item=>item.status==='ONLINE'&&item.models?.some(entry=>entry.eligible)))
      device.add(new Option('自動選擇設備','auto'));
    if(previous) keepChatSelection(device,previous);
    else device.value=Array.from(device.options).find(option=>!option.disabled)?.value??'';
    el('model-policy').textContent=state.modelChanges.reason;
    el('controlled').textContent='等待 '+state.controlled.reason+' 資格與資源狀態核對。';
    if(!busy&&state.hold&&state.hold!==priorHold) notice(stateText(state.hold));
    if(!state.hold&&priorHold&&el('notice').textContent===stateText(priorHold)) notice('');
    renderModel();
    renderDevices();
    void refreshHistory();
  }catch(error){if(latest===devicesVersion&&token) notice(error.message);}
}

function renderMessage(role,text,meta=''){
  const box=node('article',undefined,'message '+role),body=node('div',text,'text');
  box.append(node('header',role==='user'?'你':'助手'),body);
  if(role==='assistant'&&text) renderMarkdown(body,text);
  if(meta) box.append(node('footer',meta));
  prompts.append(box);
  return body;
}
function renderThread(data,scroll=true){
  threadView=data;
  el('chat-title').textContent=data?.title??'新對話';
  prompts.replaceChildren();
  if(data?.before){
    const older=node('button','載入更早對話');
    older.type='button';
    older.addEventListener('click',async()=>{
      older.disabled=true;
      try{
        const page=await get('/acm/v2/threads/'+data.id+'?before='+data.before);
        if(threadView!==data) return;
        const previousHeight=prompts.scrollHeight,previousTop=prompts.scrollTop;
        renderThread({...data,before:page.before,turns:[...page.turns,...data.turns]},false);
        prompts.scrollTop=previousTop+prompts.scrollHeight-previousHeight;
      }catch(error){notice(error.message);older.disabled=false;}
    });
    prompts.append(older);
  }
  for(const turn of data?.turns??[]){
    renderMessage('user',turn.prompt??'');
    renderMessage('assistant',turn.output??(turn.error?stateText(turn.error):states[turn.state]),
      [turn.device,turn.model,turn.parameters?.context?turn.parameters.context+' ctx':null,combined(turn.metrics)].filter(Boolean).join(' · '));
  }
  if(!prompts.childElementCount) prompts.append(node('p','選擇設備和模型，開始一段對話。','empty'));
  if(scroll) prompts.scrollTop=prompts.scrollHeight;
}
const threadPages=historyPager({container:el('thread-pages'),path:'/acm/v2/threads',get,notice,render:renderThreads});
function renderThreads({threads}){
  el('threads').replaceChildren(...threads.map(item=>{
    const button=node('button',item.title,'thread');
    button.type='button';
    button.dataset.thread=item.id;
    button.title=item.title+' · '+time(item.created);
    button.addEventListener('click',()=>void selectThread(item.id));
    return button;
  }));
  el('threads').scrollTop=el('threads').scrollLeft=0;
  markCurrentThread();controls();
}
function markCurrentThread(){
  for(const button of el('threads').children){
    const selected=button.dataset.thread===thread;
    button.classList.toggle('current',selected);
    if(selected) button.setAttribute('aria-current','true');
    else button.removeAttribute('aria-current');
  }
}
async function selectThread(id,changePage=true){
  if(busy||comparison.running||!token) return;
  const epoch=++threadVersion;
  try{
    const data=id?await get('/acm/v2/threads/'+id):null;
    if(epoch!==threadVersion||!token) return;
    thread=id;
    if(changePage){comparison.show(false);page('chat');}
    renderThread(data);
    markCurrentThread();
    el('prompt').focus();
  }catch(error){notice(error.message);}
}
function taskOptions(select,items){
  const ids=[...new Set(items.map(row=>row.device))];
  deviceOptions(select,ids.map(id=>({id,label:nodes.find(row=>row.id===id)?.label??id})),'全部設備');
}
const taskPages=historyPager({container:el('task-pages'),path:'/acm/v2/tasks',get,notice,render:data=>{
  tasks=data.tasks;
  taskOptions('tasks-node',tasks);
  renderTasks();
}});
function renderTasks(){
  const id=el('tasks-node').value,state=el('tasks-state').value;
  const filtered=tasks.filter(task=>(!id||task.device===id)&&(!state||task.state===state));
  el('no-tasks').hidden=Boolean(filtered.length);
  el('task-rows').replaceChildren(...filtered.map(task=>{
      const row=node('tr');
      row.append(node('td',time(task.created)),node('td',task.device+' / '+task.model),
        node('td',states[task.state]+(task.error?' · '+stateText(task.error):'')),node('td',combined(task.metrics)||'—'));
      const last=node('td');
      if(task.thread){
        const button=node('button','開啟對話');button.type='button';
        button.addEventListener('click',()=>void selectThread(task.thread));last.append(button);
      }else last.textContent='API';
      row.append(last);return row;
  }));
}
function renderPerformance(){
  const groups=new Map();
  const perfId=el('performance-node').value;
  for(const task of recentTasks.filter(row=>(!perfId||row.device===perfId)&&row.state==='SUCCEEDED'&&row.metrics)){
    const label=task.device+' / '+task.model+' · '+(task.metrics.processor??task.parameters?.processor??'未知').toUpperCase();
    const group=groups.get(label)??[];
    group.push(task.metrics);groups.set(label,group);
  }
  const average=(group,key,suffix,divisor=1)=>{
    const values=group.map(row=>row[key]).filter(Number.isFinite);
    return values.length?(values.reduce((a,b)=>a+b,0)/values.length/divisor).toFixed(2)+suffix:'—';
  };
  el('performance-empty').hidden=Boolean(groups.size);
  el('performance-rows').replaceChildren(...[...groups].map(([label,group])=>{
    const row=node('tr');
    row.append(node('td',label),node('td',String(group.length)),
      node('td',average(group,'firstTokenMs',' 秒',1000)),node('td',average(group,'loadMs',' 秒',1000)),
      node('td',average(group,'tokensPerSecond',' tokens/s')));
    return row;
  }));
}
async function refreshTasks(automatic=false){
  if(!token||!visible('tasks')&&!visible('performance')) return;
  const version=++taskVersion;
  try{
    if(visible('performance')){
      const history=await get('/acm/v2/tasks');
      if(version!==taskVersion||!token||!visible('performance')) return;
      recentTasks=history.tasks;
      taskOptions('performance-node',recentTasks);
      renderPerformance();
      return;
    }
    // 停留在舊頁時只輪詢執行中的工作，避免新任務讓歷史列表跳頁。
    const reload=!taskPages.pending&&(!automatic||taskPages.first);
    const [activity]=await Promise.all([get('/acm/v2/activity'),reload&&taskPages.load()]);
    if(version!==taskVersion||!token||!visible('tasks')) return;
    const fingerprint=JSON.stringify(activity.jobs.map(job=>[job.id,job.cancelRequested]));
    if(activeListKey===fingerprint) return;
    activeListKey=fingerprint;
    el('active-jobs').replaceChildren(...(activity.jobs.length?activity.jobs.map(job=>{
      const row=node('div',undefined,'active-job-row'),button=node('button',job.cancelRequested?'正在收尾':'取消輸出');
      row.append(node('span',job.device+' / '+job.model+' · '+job.processor.toUpperCase()),button);
      button.type='button';button.disabled=job.cancelRequested;
      button.addEventListener('click',async()=>{
        button.disabled=true;
        try{await request('/acm/v2/jobs/'+job.id+'/cancel',undefined,'POST');await refreshTasks();}
        catch(error){notice(error.message);button.disabled=false;}
      });
      return row;
    }):[node('p','目前沒有執行中的工作。','muted')]));
  }catch(error){if(version===taskVersion&&token) notice(error.message);}
}
async function refreshArchive(){
  try{
    const {archive}=await get('/acm/v1/dashboard');
    if(!token||!visible('tasks')) return;
    el('management-archive-status').textContent=archive?archive.source+' · '+archive.tasks.length+' 筆歷史工作':'目前無已匯入的管理工作。';
    el('management-archive').hidden=!archive?.tasks.length;
    el('management-archive-rows').replaceChildren(...(archive?.tasks??[]).map(task=>{
      const row=node('tr');
      row.append(node('td',time(task.createdAt)),node('td',task.nodeId),node('td',task.model??task.kind),
        node('td',states[task.state]??task.state));
      return row;
    }));
  }catch(error){if(token&&visible('tasks')) el('management-archive-status').textContent=error.message;}
}

async function readStream(response,onDelta){
  const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
  let remaining='',done=false,finish=false;
  function take(chunk){
    for(const line of chunk.split('\n')){
      if(!line.startsWith('data: ')) continue;
      const data=line.slice(6);
      if(data==='[DONE]'){done=true;continue;}
      const frame=JSON.parse(data);
      if(frame.error) throw Error(frame.error.message);
      const choice=frame.choices?.[0];
      if(choice?.delta?.content) onDelta(choice.delta.content);
      if(choice?.finish_reason) finish=true;
    }
  }
  try{
    while(true){
      const chunk=await reader.read();
      if(chunk.done) break;
      remaining+=decoder.decode(chunk.value,{stream:true});
      let boundary=remaining.indexOf('\n\n');
      while(boundary>=0){
        take(remaining.slice(0,boundary));
        remaining=remaining.slice(boundary+2);
        boundary=remaining.indexOf('\n\n');
      }
    }
    take(remaining+decoder.decode());
    if(!done||!finish) throw Error('連線在接收完成確認前中斷，請查看工作紀錄。');
  }finally{await reader.cancel().catch(()=>{});}
}

const comparison=createComparison({el,node,get,post,request,readStream,combined,stateText,keepChatSelection,changed:()=>{
  controls();
  if(!comparison.running){void threadPages.load().catch(error=>notice(error.message));void refreshDevices();}
}});

el('composer').addEventListener('submit',async event=>{
  event.preventDefault();
  if(el('send').disabled) return;
  const content=el('prompt').value.trim();
  if(!content) return;
  const selectedContext=el('model-context').value,output=el('max-tokens').valueAsNumber;
  const selection={device:device.value,model:model.value,content,temperature:el('temperature').valueAsNumber,
    processor:processor.value,top_p:el('top-p').valueAsNumber,
    ...(selectedContext==='auto'?{}:{context:Number(selectedContext)}),
    ...(Number.isNaN(output)?{}:{max_tokens:output})};
  busy=true;chatJob=null;controls();notice('');
  try{
    if(!thread){
      const title=[...content.split('\n')[0]].slice(0,35).join('');
      const created=await post('/acm/v2/threads',{title});
      thread=created.id;
      renderThread(created);
      await threadPages.latest();
    }
    prompts.querySelector('.empty')?.remove();
    renderMessage('user',content);
    const answer=renderMessage('assistant','');
    let text='';
    notice('正在等待設備回覆…');
    const response=await request('/acm/v2/threads/'+thread+'/turns',selection);
    const context=response.headers.get('x-acm-context-turns');
    const availableTurns=response.headers.get('x-acm-available-context-turns');
    const actualProcessor=response.headers.get('x-acm-processor');
    el('chat-hint').textContent='本輪帶入 '+(context??'0')+(availableTurns===null?'':' / '+availableTurns)+' 組先前對話 · '+(response.headers.get('x-acm-context')??selection.context)+' token 上下文 · 輸出上限 '+response.headers.get('x-acm-max-tokens')+' tokens · '+(response.headers.get('x-acm-device')??selection.device)+' · '+(actualProcessor??'cpu').toUpperCase();
    await readStream(response,fragment=>{
      text+=fragment;
      answer.textContent=text;
      prompts.scrollTop=prompts.scrollHeight;
    });
    renderMarkdown(answer,text);
    el('prompt').value='';
    notice('');
  }catch(error){notice(error.message);}
  finally{
    busy=false;chatJob=null;controls();el('activity').hidden=true;
    const epoch=threadVersion;
    if(thread){
      try{
        const data=await get('/acm/v2/threads/'+thread);
        if(!token||epoch!==threadVersion||busy) return;
        renderThread(data);
      }catch(error){if(token&&epoch===threadVersion) notice(error.message);}
    }
    if(!token||epoch!==threadVersion) return;
    void refreshDevices();
    el('prompt').focus();
  }
});

function connected(value){
  el('login').hidden=value;el('pages').hidden=!value;el('history-holder').hidden=!value;el('sign-out').hidden=!value;
  el('connection').textContent=value?'已連線':'待登入';
  el('connection').classList.toggle('online',value);
  for(const item of pageButtons) item.disabled=!value;
}
async function login(value){
  if(!/^[A-Za-z0-9_-]{43}$/.test(value)){notice('存取憑證格式不符。');return;}
  token=value;
  try{
    if(!await threadPages.latest()) return;
    sessionStorage.setItem(sessionKey,token);
    el('access-token').value='';
    connected(true);notice('');renderThread(null);page(routePage(),false);
  }catch(error){token='';sessionStorage.removeItem(sessionKey);connected(false);notice(error.message);}
}
el('login-form').addEventListener('submit',event=>{event.preventDefault();void login(el('access-token').value.trim());});
el('sign-out').addEventListener('click',()=>{
  token='';thread=null;threadVersion++;devicesVersion++;historyVersion++;taskVersion++;nodes=[];tasks=[];activeListKey=null;workspaceState={};
  recentTasks=[];threadPages.clear();taskPages.clear();
  sessionStorage.removeItem(sessionKey);el('threads').replaceChildren();renderThread(null);
  for(const id of ['overview-grid','overview-status','device-grid','monitor-grid','monitor-charts','monitor-samples','task-rows','active-jobs','performance-rows','management-archive-rows']) el(id).replaceChildren();
  el('settings-site').textContent='';
  el('settings-checks').replaceChildren();
  el('prompt').value='';
  comparison.clear();
  comparison.update([],{});
  modelCatalog.clear();
  modelLibrary.clear();
  modelCatalog.update([]);
  apiCenter.clear();notice('');connected(false);
});
el('new-thread').addEventListener('click',()=>void selectThread(null));
for(const item of pageButtons) item.addEventListener('click',()=>page(item.dataset.page));
function visitLocation(){if(token) page(routePage(),false);}
window.addEventListener('hashchange',visitLocation);
device.addEventListener('change',renderModel);
model.addEventListener('change',modelParameters);
processor.addEventListener('change',modelParameters);
el('model-context').addEventListener('change',controls);
el('refresh-devices').addEventListener('click',()=>void refreshDevices());
el('refresh-monitor').addEventListener('click',()=>void refreshDevices());
el('models-node').addEventListener('change',renderDevices);
el('monitor-node').addEventListener('change',()=>{historyOptions();void refreshHistory();});
for(const id of ['monitor-compare','monitor-range']) el(id).addEventListener('change',()=>void refreshHistory());
for(const id of ['tasks-node','tasks-state']) el(id).addEventListener('change',renderTasks);
el('performance-node').addEventListener('change',renderPerformance);
for(const id of ['refresh-tasks','refresh-performance']) el(id).addEventListener('click',()=>void refreshTasks());
el('stop').addEventListener('click',async()=>{
  try{
    await request('/acm/v2/stop',undefined,'POST');
    token='';sessionStorage.removeItem(sessionKey);connected(false);notice('服務已要求正常停止。');
  }catch(error){notice(error.message);}
});

connected(false);
if(fromLauncher) {
  fetch('/acm/v2/local-session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ticket:fromLauncher})})
    .then(async res=>{
      if(!res.ok) throw Error('桌面登入連結已失效，請從桌面重新開啟。');
      await login((await res.json()).token);
    }).catch(error=>notice(error.message));
}else{
  const restored=sessionStorage.getItem(sessionKey);
  if(restored) void login(restored);
}
async function showActivity(){
  if(!token||!busy) return;
  try{
    const {jobs}=await get('/acm/v2/activity');
    if(!busy) return;
    const active=jobs.find(job=>job.thread===thread);
    if(!active) return;
    if(chatJob?.id===active.id&&chatJob.cancelRequested) active.cancelRequested=true;
    chatJob=active;
    controls();
    const values=[active.device,active.processor.toUpperCase(),active.cancelRequested?'正在收尾':'生成中',Math.max(0,Math.floor((Date.now()-active.startedAt)/1000))+' 秒',
      active.fragments+' 個串流片段'];
    if(active.resource) values.push('可用 RAM '+gib(active.resource.availableKiB*1024),
      'GPU 駐留採樣最高 '+gib(active.resource.sizeVram),'溫度採樣最高 '+active.resource.temperatureC.toFixed(1)+' °C');
    el('activity').textContent=values.join(' · ');
    el('activity').hidden=false;
  }catch{el('activity').hidden=true;}
}
el('cancel-job').addEventListener('click',async()=>{
  const job=chatJob;
  if(!job||job.cancelRequested) return;
  job.cancelRequested=true;
  controls();
  try{
    await request('/acm/v2/jobs/'+job.id+'/cancel',undefined,'POST');
    if(busy&&chatJob?.id===job.id) notice('已要求取消，設備正在收尾。');
  }catch(error){
    if(busy&&chatJob?.id===job.id){chatJob.cancelRequested=false;controls();notice(error.message);}
  }
});
setInterval(()=>{void showActivity();},1500);
setInterval(()=>{if(token&&visible('devices')) modelLibrary.poll();},1500);
setInterval(()=>{if(token&&(!busy||visible('monitor')||visible('history')))void refreshDevices();},10000);
setInterval(()=>{if(token&&(visible('tasks')||visible('performance')))void refreshTasks(true);},5000);

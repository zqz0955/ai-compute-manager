import {renderMarkdown} from './personal-markdown.js';

const el=id=>document.getElementById(id);
const prompts=el('messages'),device=el('device'),model=el('model'),processor=el('processor');
const sessionKey='acm-v2-operator';
const notice=message=>{el('notice').textContent=message;el('notice').hidden=!message;};
const fromLauncher=new URLSearchParams(location.hash.slice(1)).get('launch');
if(fromLauncher) history.replaceState(null,'',location.pathname);
let token='',nodes=[],thread=null,busy=false,workspaceState={},threadVersion=0,devicesVersion=0,threadView=null,chatJob=null;
const pageButtons=[...document.querySelectorAll('[data-page]')];
const states={SUCCEEDED:'完成',FAILED:'失敗',HOLD:'待核對',RUNNING:'執行中'};
const errorNames={
  PERSONAL_SITE_UNAVAILABLE:'個人設備設定尚未就緒。',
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
  WINDOWS_OLLAMA_UNCONFIGURED:'Windows Ollama 尚未就緒',
  OLLAMA_RESPONSE:'Ollama 回應需核對',
  GPU_OFFLOAD_UNVERIFIED:'GPU 資格或本次 offload 尚未確認。',
  GPU_ASSET_HOLD:'獨立 GPU 引擎或資產需核對。',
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
  const response=await fetch(path,{method,headers,cache:'no-store',...(body===undefined?{}:{body:JSON.stringify(body)})});
  if(!response.ok){
    const data=await response.json().catch(()=>null);
    throw Error(data?.error?.message??('HTTP '+response.status));
  }
  return response;
}
const get=async path=>(await request(path)).json();
const post=async(path,body)=>(await request(path,body)).json();

function page(name){
  for(const button of pageButtons){
    const selected=button.dataset.page===name;
    button.classList.toggle('current',selected);
    if(selected) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
    el(button.dataset.page+'-page').hidden=!selected;
  }
  if(name==='devices') void refreshDevices();
  if(name==='tasks') void refreshTasks();
}

function selectedModels(){
  const available=nodes.filter(item=>item.status==='ONLINE'&&(device.value==='auto'||device.value===item.id));
  const models=new Map();
  for(const item of available) for(const row of item.models.filter(model=>model.eligible)){
    const prior=models.get(row.name);
    models.set(row.name,prior?{...prior,maxContext:Math.max(row.maxContext,prior.maxContext),
      maxOutput:Math.max(row.maxOutput,prior.maxOutput),gpu:row.gpu?.available?row.gpu:prior.gpu}:row);
  }
  return [...models.values()];
}

function controls(){
  const eligible=selectedModels();
  el('send').disabled=!token||busy||workspaceState.busy||Boolean(workspaceState.hold)||!eligible.length||!model.value;
  el('cancel-job').hidden=!busy;
  el('cancel-job').disabled=!chatJob||chatJob.cancelRequested;
  device.disabled=busy;
  model.disabled=busy||!eligible.length;
  processor.disabled=busy||!eligible.length;
  el('stop').disabled=busy||workspaceState.busy||workspaceState.concurrency?.active>0;
  el('new-thread').disabled=busy||!token;
  el('sign-out').disabled=busy;
  for(const button of el('threads').querySelectorAll('button')) button.disabled=busy;
}
function modelParameters(){
  const selected=selectedModels().find(item=>item.name===model.value);
  const context=el('model-context'),output=el('max-tokens');
  processor.querySelector('[value="gpu"]').disabled=!selected?.gpu?.available;
  if(processor.value==='gpu'&&!selected?.gpu?.available) processor.value='auto';
  const gpu=processor.value==='gpu'?selected?.gpu:null;
  const previous=context.value,max=gpu?.maxContext??selected?.maxContext??0;
  const allowed=[2048,4096,8192].filter(value=>value<=max);
  context.replaceChildren(...allowed.map(value=>new Option(value.toLocaleString()+' tokens',value)));
  if(allowed.includes(Number(previous))) context.value=previous;
  else context.value=String(Math.min(4096,max));
  context.disabled=!allowed.length;
  output.max=String(gpu?.maxOutput??selected?.maxOutput??512);
  if(output.valueAsNumber>Number(output.max)) output.value=output.max;
  controls();
}
function renderModel(){
  const selected=model.value;
  const items=selectedModels();
  model.replaceChildren(...items.map(item=>new Option(item.name,item.name)));
  if(!items.length) model.add(new Option('無可用模型',''));
  if(items.some(item=>item.name===selected)) model.value=selected;
  modelParameters();
}

function renderDevices(){
  const grid=el('device-grid');
  const cards=nodes.map(item=>{
    const box=node('article',undefined,'device-card');
    const metrics=item.metrics??{};
    box.append(node('h2',item.label),
      node('p',[item.status==='ONLINE'?'資源在線':'資源未知',item.ollama==='ONLINE'?'Ollama 在線':stateText(item.ollama)].join(' · '),'muted'));
    const list=node('dl');
    for(const [label,value] of [
      ['CPU',percent(metrics.cpuPercent)],['GPU',percent(metrics.gpuPercent)],
      ['記憶體',capacity(metrics.ramUsedBytes,metrics.ramBytes)],['可用記憶體',metrics.availableKiB==null?'未知':gib(metrics.availableKiB*1024)],['磁碟',capacity(metrics.diskUsedBytes,metrics.diskBytes)],
      ['交換空間',capacity(metrics.swapUsedBytes,metrics.swapBytes)],
      ['溫度',Number.isFinite(metrics.temperatureC)?metrics.temperatureC.toFixed(1)+' °C':'未知']
    ]){
      const row=node('div');row.append(node('dt',label),node('dd',value));list.append(row);
    }
    box.append(list,node('p',(item.source==='PINNED_SSH'?'SSH 採樣':'Windows 本機')+' · '+time(item.sampledAt),'muted'),
      node('p','駐留模型　'+(item.resident===null?'未知':item.resident?.join('、')||'目前無駐留')));
    const models=node('ul');
    for(const entry of item.models??[]){
      const row=node('li',entry.name);
      row.append(node('small',[entry.eligible?(entry.gpu?.available?'CPU / GPU · 上下文 ':'CPU · 上下文 ')+entry.maxContext+' · 輸出 '+entry.maxOutput:
        stateText(entry.reason??'未開放'),gib(entry.size)].join(' · ')));
      if(entry.minimumKiB) row.append(node('small','目前至少需 '+gib(entry.minimumKiB*1024)+' 可用記憶體'));
      if(entry.details?.length) row.append(node('small',entry.details.join(' · ')));
      if(entry.digest) row.append(node('small',entry.digest));
      models.append(row);
    }
    if(models.childElementCount) box.append(models);
    return box;
  });
  grid.replaceChildren(...(cards.length?cards:[node('p','目前沒有可核對的設備。','muted')]));
}
async function refreshDevices(){
  const latest=++devicesVersion;
  try{
    const state=await get('/acm/v2/devices');
    if(latest!==devicesVersion||!token) return;
    const previous=device.value;
    workspaceState=state;
    nodes=state.devices;
    device.replaceChildren(...nodes.map(item=>{
      const option=new Option(item.label,item.id);
      option.disabled=item.status!=='ONLINE'||!item.models?.some(entry=>entry.eligible);
      return option;
    }));
    if(nodes.some(item=>item.status==='ONLINE'&&item.models?.some(entry=>entry.eligible)))
      device.add(new Option('自動選擇設備','auto'));
    const available=[...device.options].filter(option=>!option.disabled);
    device.value=available.some(option=>option.value===previous)?previous:available[0]?.value??'';
    el('model-policy').textContent=state.modelChanges.reason;
    el('controlled').textContent='等待 '+state.controlled.reason+' 資格與資源狀態核對。';
    if(!busy && state.hold) notice(stateText(state.hold));
    renderModel();
    renderDevices();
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
async function loadThreads(){
  const {threads}=await get('/acm/v2/threads');
  if(!token) return;
  el('threads').replaceChildren(...threads.map(item=>{
    const button=node('button',item.title,'thread'+(item.id===thread?' current':''));
    button.type='button';
    if(item.id===thread) button.setAttribute('aria-current','true');
    button.addEventListener('click',()=>void selectThread(item.id));
    return button;
  }));
  controls();
}
async function selectThread(id,changePage=true){
  if(busy||!token) return;
  const epoch=++threadVersion;
  try{
    const data=id?await get('/acm/v2/threads/'+id):null;
    if(epoch!==threadVersion||!token) return;
    thread=id;
    if(changePage) page('chat');
    renderThread(data);
    await loadThreads();
    el('prompt').focus();
  }catch(error){notice(error.message);}
}
async function refreshTasks(){
  try{
    const {tasks}=await get('/acm/v2/tasks');
    if(!token) return;
    el('no-tasks').hidden=Boolean(tasks.length);
    const running=tasks.filter(task=>task.state==='RUNNING');
    el('running-tasks').textContent=running.length?'執行中 · '+running.map(task=>task.device+' / '+task.model).join('、'):'';
    el('task-rows').replaceChildren(...tasks.map(task=>{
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
  }catch(error){notice(error.message);}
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

el('composer').addEventListener('submit',async event=>{
  event.preventDefault();
  if(el('send').disabled) return;
  const content=el('prompt').value.trim();
  if(!content) return;
  const selection={device:device.value,model:model.value,content,temperature:el('temperature').valueAsNumber,
    processor:processor.value,context:Number(el('model-context').value),top_p:el('top-p').valueAsNumber,max_tokens:el('max-tokens').valueAsNumber};
  busy=true;chatJob=null;controls();notice('');
  try{
    if(!thread){
      const title=[...content.split('\n')[0]].slice(0,35).join('');
      const created=await post('/acm/v2/threads',{title});
      thread=created.id;
      renderThread(created);
      await loadThreads();
    }
    prompts.querySelector('.empty')?.remove();
    renderMessage('user',content);
    const answer=renderMessage('assistant','');
    let text='';
    notice('正在等待設備回覆…');
    const response=await request('/acm/v2/threads/'+thread+'/turns',selection);
    const context=response.headers.get('x-acm-context-turns');
    const actualProcessor=response.headers.get('x-acm-processor');
    el('chat-hint').textContent='本輪帶入 '+(context??'0')+' 組先前對話 · '+(response.headers.get('x-acm-context')??selection.context)+' token 上下文 · '+(response.headers.get('x-acm-device')??selection.device)+' · '+(actualProcessor??'cpu').toUpperCase();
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
    if(thread){
      try{renderThread(await get('/acm/v2/threads/'+thread));}
      catch(error){notice(error.message);}
    }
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
    await loadThreads();
    sessionStorage.setItem(sessionKey,token);
    el('access-token').value='';
    connected(true);notice('');renderThread(null);page('chat');await refreshDevices();
  }catch(error){token='';sessionStorage.removeItem(sessionKey);connected(false);notice(error.message);}
}
el('login-form').addEventListener('submit',event=>{event.preventDefault();void login(el('access-token').value.trim());});
el('sign-out').addEventListener('click',()=>{
  token='';thread=null;threadVersion++;devicesVersion++;nodes=[];workspaceState={};
  sessionStorage.removeItem(sessionKey);el('threads').replaceChildren();renderThread(null);
  el('device-grid').replaceChildren();el('task-rows').replaceChildren();el('prompt').value='';
  notice('');connected(false);
});
el('new-thread').addEventListener('click',()=>void selectThread(null));
for(const item of pageButtons) item.addEventListener('click',()=>page(item.dataset.page));
device.addEventListener('change',renderModel);
model.addEventListener('change',modelParameters);
processor.addEventListener('change',modelParameters);
el('refresh-devices').addEventListener('click',()=>void refreshDevices());
el('refresh-tasks').addEventListener('click',()=>void refreshTasks());
el('stop').addEventListener('click',async()=>{
  try{
    await request('/acm/v2/stop',undefined,'POST');
    token='';sessionStorage.removeItem(sessionKey);connected(false);notice('服務已要求正常停止。');
  }catch(error){notice(error.message);}
});
el('base-url').textContent=location.origin+'/v1';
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
setInterval(()=>{if(token&&!busy)void refreshDevices();},20000);

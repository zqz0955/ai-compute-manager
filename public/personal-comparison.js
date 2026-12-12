import {renderMarkdown} from './personal-markdown.js';
import {historyPager} from './personal-history.js';

export function createComparison({el,node,get,post,request,readStream,combined,stateText,keepChatSelection,changed}){
  const section=el('compare-chat'),toggle=el('compare-toggle'),history=el('compare-history');
  const lanes=['a','b'].map(side=>({model:el('compare-model-'+side),answer:el('compare-answer-'+side),
    status:el('compare-status-'+side),stop:el('compare-stop-'+side),job:null,cancelled:false,targets:new Map()}));
  const endpoint='/acm/v2/comparisons';
  const threadPath=id=>'/acm/v2/threads/'+id;
  let running=false,rows=[],current=null,state={},devices=[],generation=0;
  const pages=historyPager({container:el('compare-pages'),path:endpoint,get,
    notice:message=>{el('compare-readiness').textContent=message;},
    render:data=>{rows=data.comparisons;listChoices();}});

  function controls(){
    const [a,b]=lanes.map(lane=>lane.targets.get(lane.model.value));
    const problem=state.hold?stateText(state.hold):state.concurrency?.limit!==2?'雙軌需要兩台已通過個人 CPU 並行驗收的設備。':
      !a||!b?'請選擇兩個可用的設備與模型。':a.device===b.device?'每軌須使用不同設備。':
      state.concurrency.active>0?'設備仍有工作執行中。':'';
    el('compare-readiness').textContent=running?'雙軌工作執行中，各軌可個別停止。':problem;
    el('compare-send').disabled=running||Boolean(problem);
    el('compare-budget').max=String(a&&b?Math.min(a.maxOutput,b.maxOutput):1024);
    for(const field of [history,el('compare-prompt'),el('compare-budget'),...lanes.map(lane=>lane.model)]) field.disabled=running;
    toggle.disabled=running;
    pages.lock(running);
  }

  function update(nextDevices,nextState){
    devices=nextDevices;state=nextState;
    if(running){controls();return;}
    const available=devices.filter(device=>device.status==='ONLINE'&&!device.modelDataStale);
    for(const [i,lane] of lanes.entries()){
      const previous=lane.model.value;
      lane.targets=new Map(available.flatMap(device=>device.models.filter(row=>row.eligible).map(row=>[
        device.id+'/'+row.name,{device:device.id,model:row.name,label:device.label,maxOutput:row.maxOutput}
      ])));
      lane.model.replaceChildren(...[...lane.targets].map(([key,target])=>new Option(target.label+' / '+target.model,key)));
      // 盤點過期時只停用原選項，避免雙軌結束後換到另一台設備。只有尚未選過的軌道才選預設值。
      const peer=lanes[1-i].model.value.split('/')[0];
      const fallback=[...lane.targets].find(([,target])=>target.device!==peer)?.[0];
      lane.model.value='';
      keepChatSelection(lane.model,previous||fallback);
    }
    controls();
  }

  function renderTurns(lane,data){
    lane.answer.replaceChildren(...data.turns.map(turn=>{
      const article=node('article'),answer=node('div');
      article.append(node('strong',turn.prompt??''),answer);
      if(turn.output) renderMarkdown(answer,turn.output);
      else answer.textContent=turn.error?stateText(turn.error):'等候終態';
      article.append(node('p',[turn.device,turn.model,combined(turn.metrics)].filter(Boolean).join(' · '),'muted'));
      return article;
    }));
    if(data.before){
      const older=node('button','載入更早對話');
      older.type='button';
      older.onclick=async()=>{
        const epoch=generation;
        older.disabled=true;
        try{
          const page=await get(threadPath(data.id)+'?before='+data.before);
          if(epoch===generation) renderTurns(lane,{...page,turns:[...page.turns,...data.turns]});
        }catch(error){if(epoch===generation){lane.status.textContent=error.message;older.disabled=false;}}
      };
      lane.answer.prepend(older);
    }
    lane.answer.scrollTop=lane.answer.scrollHeight;
  }

  async function select(id){
    const epoch=++generation;
    current=rows.find(row=>row.id===id)??null;
    for(const lane of lanes){lane.answer.replaceChildren();lane.status.textContent='';}
    if(!current) return;
    const ids=[current.left_thread,current.right_thread];
    await Promise.all(lanes.map(async(lane,i)=>{
      try{
        const data=await get(threadPath(ids[i]));
        if(epoch!==generation) return;
        renderTurns(lane,data);
        const last=data.turns.at(-1);
        const key=last?last.device+'/'+last.model:null;
        keepChatSelection(lane.model,key);
      }catch(error){if(epoch===generation) lane.status.textContent=error.message;}
    }));
    if(epoch===generation) controls();
  }

  function show(value){
    section.hidden=!value;
    el('chat-page').classList.toggle('comparing',value);
    for(const id of ['chat-pickers','messages','composer']) el(id).hidden=value;
    toggle.setAttribute('aria-expanded',String(value));
    toggle.textContent=value?'返回單模型對話':'雙模型對話';
  }

  function listChoices(){
    // 翻頁時保留目前的對話，送出不會在使用者未選取的情況下換組。
    const pinned=current&&!rows.some(row=>row.id===current.id)?[new Option('目前 · '+current.title,current.id)]:[];
    history.replaceChildren(new Option('新比較',''),...pinned,...rows.map(row=>new Option(row.title,row.id)));
    history.value=current?.id??'';
  }

  toggle.onclick=async()=>{
    show(section.hidden);
    if(section.hidden) return;
    try{await pages.load();}
    catch(error){if(!section.hidden) el('compare-readiness').textContent=error.message;}
  };
  history.onchange=()=>{void select(history.value);listChoices();};
  for(const lane of lanes){
    lane.model.onchange=controls;
    lane.stop.onclick=async()=>{
      const job=lane.job;
      if(!job||lane.cancelled) return;
      lane.cancelled=true;
      lane.stop.disabled=true;
      try{
        await request('/acm/v2/jobs/'+job+'/cancel',undefined,'POST');
        if(lane.job===job) lane.status.textContent='已要求停止，正在清場。';
      }catch(error){if(lane.job===job){lane.cancelled=false;lane.stop.disabled=false;lane.status.textContent=error.message;}}
    };
  }

  el('compare-composer').onsubmit=async event=>{
    event.preventDefault();
    const content=el('compare-prompt').value.trim(),budget=el('compare-budget').valueAsNumber;
    if(!content||el('compare-send').disabled) return;
    ++generation;
    running=true;controls();changed();
    try{
      if(!current){
        const title=[...content.split('\n')[0]].slice(0,30).join('');
        current=await post(endpoint,{title});listChoices();
        void pages.latest().catch(error=>{el('compare-readiness').textContent=error.message;});
      }
      const ids=[current.left_thread,current.right_thread];
      const results=await Promise.all(lanes.map(async(lane,i)=>{
        const {device,model}=lane.targets.get(lane.model.value);
        const article=node('article'),answer=node('div');
        article.append(node('strong',content),answer);lane.answer.append(article);
        lane.status.textContent='等待設備回應…';
        lane.cancelled=false;
        let text='',submitted=false;
        try{
          const response=await request(threadPath(ids[i])+'/turns',{device,model,content,processor:'cpu',
            ...(Number.isNaN(budget)?{}:{max_tokens:budget})});
          submitted=true;
          lane.job=response.headers.get('x-acm-job-id');
          lane.stop.disabled=!lane.job||lane.cancelled;
          if(!lane.cancelled) lane.status.textContent='生成中';
          await readStream(response,fragment=>{text+=fragment;answer.textContent=text;lane.answer.scrollTop=lane.answer.scrollHeight;});
          renderMarkdown(answer,text);
          lane.status.textContent='完成';
        }catch(error){lane.status.textContent=error.message;}
        finally{lane.job=null;lane.stop.disabled=true;}
        try{renderTurns(lane,await get(threadPath(ids[i])));}catch{}
        return submitted;
      }));
      if(results.some(Boolean)) el('compare-prompt').value='';
    }catch(error){for(const lane of lanes) lane.status.textContent=error.message;}
    finally{running=false;update(devices,state);changed();}
  };

  return {get running(){return running;},update,show,
    clear(){
      pages.clear();rows=[];void select('');listChoices();
      for(const lane of lanes) lane.model.replaceChildren();
      el('compare-prompt').value='';show(false);
    }};
}

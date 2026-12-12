const label={models:'列出模型',chat:'執行聊天'};
const states={active:'有效',expired:'已到期',revoked:'已撤銷'};
const number=new Intl.NumberFormat('zh-TW');
const clock=new Intl.DateTimeFormat('zh-TW',{dateStyle:'medium',timeStyle:'short'});
const timestamp=value=>Number.isFinite(value)?clock.format(value):'—';
const element=(tag,text)=>{
  const node=document.createElement(tag);
  if(text!==undefined) node.textContent=text;
  return node;
};

export function createApiCenter({get,post,request,notice,stateText}){
  const el=id=>document.getElementById(id);
  const root='/acm/v2/api-keys';
  const editor=el('key-editor'),reveal=el('key-reveal'),secret=el('key-secret');
  const models=el('api-model-id');
  const url=location.origin+'/v1';
  const budget=el('api-budget-form'),result=el('api-budget-result'),estimate=el('api-budget-submit');
  let selected=null,generation=0,estimateVersion=0,view=0;
  el('base-url').textContent=url;
  // 工作區會核對 Host 和 Origin。私人 HTTPS 代理的埠無法用來推斷上游監聽埠。
  const local=location.protocol==='http:'&&location.hostname==='127.0.0.1'&&location.port;
  const socket='127.0.0.1:'+(local||'PORT');
  if(local) el('ssh-port-hint').textContent='已代入目前控制器的連線埠。若採動態埠，每次重啟後請重新核對。';
  el('ssh-forward').textContent='ssh -N -T -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=yes '+
    '-o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L '+socket+':'+socket+' acm-controller';
  el('ssh-base-url').textContent='http://'+socket+'/v1';

  function examples(){
    const model=models.value||'<MODEL_ID>';
    el('api-python').textContent=[
      'import os, uuid','import httpx','from openai import OpenAI','',
      'request_id = str(uuid.uuid4())','print(request_id, flush=True)',
      'with OpenAI(',
      '    base_url='+JSON.stringify(url)+', api_key=os.environ["ACM_API_KEY"],',
      '    http_client=httpx.Client(trust_env=False, follow_redirects=False),',
      '    max_retries=0, timeout=330,',
      ') as client:',
      '    reply = client.chat.completions.create(',
      '        extra_headers={"Idempotency-Key": request_id},',
      '        model='+JSON.stringify(model)+',',
      '        messages=[{"role": "user", "content": "Hello"}],',
      '        max_completion_tokens=128,',
      '    )','    print(reply.choices[0].message.content)'
    ].join('\n');
    const auth="printf 'Authorization: Bearer %s\\n' \"$ACM_API_KEY\" |";
    el('api-curl').textContent=[
      'read -rs ACM_API_KEY',
      'request_id="cli-$(date +%s)-$RANDOM-$RANDOM-$RANDOM-$RANDOM"',
      'echo "$request_id"',
      auth,
      "  curl --disable --noproxy '*' --fail-with-body --silent --show-error -H @- '"+url+"/models'",
      '',
      auth,
      "  curl --disable --noproxy '*' --fail-with-body --silent --show-error -H @- -H \"Idempotency-Key: $request_id\" -H 'Content-Type: application/json' --data '"+JSON.stringify({model,messages:[{role:'user',content:'Hello'}],max_completion_tokens:128})+"' "+
        "'"+url+"/chat/completions'",
      'unset ACM_API_KEY'
    ].join('\n');
  }

  function actionButton(text,callback){
    const button=element('button',text);
    button.type='button';
    button.addEventListener('click',callback);
    return button;
  }
  function render(keys){
    el('api-empty').hidden=Boolean(keys.length);
    el('api-key-rows').replaceChildren(...keys.map(key=>{
      const row=element('tr');
      const name=element('th',key.name);
      name.scope='row';
      name.append(element('small',key.masked+' · '+states[key.status]));
      const permissions=element('td',key.permissions.map(id=>label[id]).join('、'));
      const dates=element('td');
      for(const [title,value] of [['建立',key.createdAt],['到期',key.expiresAt],['最後使用',key.lastUsedAt]]){
        dates.append(element('small',title+' '+timestamp(value)));
      }
      const counts=element('td');
      counts.append(element('small',number.format(key.requests)+' 次請求'),
        element('small',number.format(key.completed)+' 成功聊天 · '+number.format(key.failed)+' 失敗'),
        element('small','輸入 '+number.format(key.promptTokens)+' · 輸出 '+number.format(key.completionTokens)+' token'));
      const actions=element('td');
      if(key.status!=='revoked'){
        actions.append(actionButton('輪替',()=>editKey(key)),actionButton('撤銷',async()=>{
          if(!window.confirm('撤銷「'+key.name+'」？這會立即阻止此 Key 的新請求。')) return;
          const started=view;
          try{
            await request(root+'/'+encodeURI(key.id)+'/revoke',undefined,'POST');
            if(started!==view) return;
            await refresh();
            if(started===view) notice('API Key 已撤銷。');
          }catch(error){if(started===view) notice(error.message);}
        }));
      }
      row.append(name,permissions,dates,counts,actions);
      return row;
    }));
  }

  async function refresh(){
    const epoch=++generation;
    const [keys,catalog]=await Promise.allSettled([get(root),get('/v1/models')]);
    if(epoch!==generation) return;
    if(keys.status==='fulfilled') render(keys.value.keys);
    else notice(keys.reason.message);
    const former=models.value;
    const choices=catalog.status==='fulfilled'?catalog.value.data.map(row=>row.id):[];
    models.replaceChildren(...(choices.length?choices.map(value=>new Option(value,value)):[new Option('目前無可用模型','')]));
    if(choices.includes(former)) models.value=former;
    models.disabled=!choices.length;
    resetEstimate();
    examples();
  }

  function editKey(key=null){
    selected=key;
    el('key-editor-form').reset();
    el('key-editor-error').textContent='';
    el('key-editor-title').textContent=key?'輪替「'+key.name+'」':'建立 API Key';
    el('key-editor-name-box').hidden=Boolean(key);
    el('key-editor-name').disabled=Boolean(key);
    el('key-editor-permissions').hidden=Boolean(key);
    el('key-editor-submit').textContent=key?'立即輪替':'建立 Key';
    el('key-rotation-note').hidden=!key;
    editor.showModal();
  }
  function dismissSecret(){
    secret.value='';
    if(reveal.open) reveal.close();
  }
  el('create-api-key').addEventListener('click',()=>editKey());
  el('refresh-api').addEventListener('click',()=>void refresh());
  el('key-edit-cancel').addEventListener('click',()=>editor.close());
  el('key-editor-form').addEventListener('submit',async event=>{
    event.preventDefault();
    const started=view;
    const submit=el('key-editor-submit');
    const error=el('key-editor-error');
    const body={ttlHours:el('key-editor-ttl').valueAsNumber};
    if(!selected){
      body.name=el('key-editor-name').value;
      body.permissions=[...el('key-editor-permissions').querySelectorAll('input:checked')].map(input=>input.value);
      if(!body.permissions.length){error.textContent='至少選擇一個權限。';return;}
    }
    const path=selected?root+'/'+encodeURI(selected.id)+'/rotate':root;
    submit.disabled=true;
    el('key-edit-cancel').disabled=true;
    error.textContent='';
    try{
      const result=await post(path,body);
      // 返回相同頁面可能已開啟另一個表單，舊簽發結果不能交給新視窗。
      if(started!==view||!editor.open) return;
      editor.close();
      secret.value=result.secret;
      el('key-copy-status').textContent='';
      reveal.showModal();
      void refresh();
    }catch(fault){if(started===view) error.textContent=fault.message;}
    finally{submit.disabled=false;el('key-edit-cancel').disabled=false;}
  });
  editor.addEventListener('cancel',event=>{if(el('key-editor-submit').disabled) event.preventDefault();});
  el('key-secret-done').addEventListener('click',dismissSecret);
  reveal.addEventListener('close',()=>{secret.value='';});
  el('key-copy').addEventListener('click',async()=>{
    try{
      await navigator.clipboard.writeText(secret.value);
      el('key-copy-status').textContent='已複製。';
    }catch{
      secret.select();
      el('key-copy-status').textContent='瀏覽器拒絕剪貼簿存取。已選取文字，可手動複製。';
    }
  });
  el('api-test-form').addEventListener('submit',async event=>{
    event.preventDefault();
    const started=view;
    const input=el('api-test-key'),button=el('api-test-submit'),status=el('api-test-result');
    const key=input.value.trim();
    input.value='';
    if(!/^[A-Za-z0-9_-]{43}$/.test(key)){status.textContent='API Key 格式不符。';return;}
    button.disabled=true;
    status.textContent='正在驗證…';
    try{
      const reply=await fetch('/v1/acm-connection',{headers:{authorization:'Bearer '+key},cache:'no-store',
        redirect:'error',signal:AbortSignal.timeout(15_000)});
      const result=await reply.json();
      if(started!==view) return;
      if(!reply.ok) throw Error(result.error?.message??('HTTP '+reply.status));
      status.textContent='連線成功 · '+result.permissions.map(id=>label[id]).join('、')+
        (result.inferenceReady?' · 有可用推論設備':' · '+stateText(result.inferenceReason));
    }catch(error){if(started===view) status.textContent=error.message;}
    finally{button.disabled=false;if(started===view) void refresh();}
  });
  function resetEstimate(){
    estimateVersion++;
    result.textContent='';
    estimate.disabled=!models.value;
  }
  budget.addEventListener('input',resetEstimate);
  budget.addEventListener('submit',async event=>{
    event.preventDefault();
    const content=el('api-budget-content').value;
    if(!models.value||!content.trim()||estimate.disabled) return;
    const version=++estimateVersion;
    estimate.disabled=true;result.textContent='核對設備容量中…';
    const output=el('api-budget-output').valueAsNumber;
    try{
      const plan=await post('/v1/acm-preflight',{model:models.value,processor:el('api-budget-mode').value,
        messages:[{role:'user',content}],...(Number.isNaN(output)?{}:{max_completion_tokens:output})});
      if(version!==estimateVersion) return;
      result.textContent=plan.model+' · '+plan.processor.toUpperCase()+' · 估計輸入 '+plan.estimated_input_tokens+
        ' · 預留輸出 '+plan.max_tokens+' · 上下文 '+plan.context+' · 尚餘 '+plan.remaining_input_tokens+' tokens。未預約設備。';
    }catch(error){
      if(version!==estimateVersion) return;
      const info=error.details;
      result.textContent=error.message+(info?.availableInputTokens!=null?'。估計輸入 '+info.estimatedInputTokens+
        '，最多可用 '+info.availableInputTokens+' tokens。':info?.limitBytes?'。上限 '+info.limitBytes+' bytes。':
        info?.maxOutputTokens?'。目前最多輸出 '+info.maxOutputTokens+' tokens。':'');
    }finally{if(version===estimateVersion) estimate.disabled=!models.value;}
  });
  models.addEventListener('change',()=>{resetEstimate();examples();});
  examples();
  return {refresh,clear(){
    generation++;view++;
    dismissSecret();
    if(editor.open) editor.close();
    selected=null;el('key-editor-form').reset();
    el('api-test-key').value='';
    el('api-test-result').textContent='';
    el('api-key-rows').replaceChildren();
    models.replaceChildren();
    budget.reset();resetEstimate();el('api-budget').open=false;
    examples();
  }};
}

import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import pkg from '../package.json' with {type:'json'};
import {validatePrivateOrigin} from '../tools/config.mjs';
import {fail,publicError} from './api-error.mjs';
import {isQualificationController} from './controller.mjs';
import {bodyLimit,personalBodyLimit,preflightPath,complete,createCompletionStream,jobView,readJson,requestFor} from './inference-http.mjs';
import {createManagementApi,createTokenAuthenticator} from './management.mjs';
import {dashboardView,legacyViews} from './management-view.mjs';

const staticFiles=new Map([
  ['/',['index.html','text/html']],
  ['/style.css',['style.css','text/css']],
  ['/v06.css',['v06.css','text/css']],
  ['/workbench.css',['workbench.css','text/css']],
  ['/dashboard.js',['dashboard.js','text/javascript']],
  ['/resource-charts.js',['resource-charts.js','text/javascript']]
]);
const personalFiles=[
  ['/',['personal.html','text/html']],
  ['/personal',['personal.html','text/html']],
  ['/management',['index.html','text/html']],
  ['/personal.css',['personal.css','text/css']],
  ['/personal.js',['personal.js','text/javascript']],
  ['/personal-history.js',['personal-history.js','text/javascript']],
  ['/personal-comparison.js',['personal-comparison.js','text/javascript']],
  ['/personal-catalog.js',['personal-catalog.js','text/javascript']],
  ['/personal-library.js',['personal-library.js','text/javascript']],
  ['/personal-markdown.js',['personal-markdown.js','text/javascript']],
  ['/personal-keys.js',['personal-keys.js','text/javascript']]
];
const managementPath=/^\/acm\/v1\/(?:health|history|tasks|duals|nodes(?:\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:\/(?:models|resident))?)?)$/;
const ingressPaths=new Set(['/acm/v1/telemetry/challenge','/acm/v1/telemetry/snapshot']);
const chatPath='/v1/chat/completions';
const invalidChatBase=chatPath+'/chat/completions';
const jobPath=/^\/acm\/v1\/jobs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/cancel)?$/;
const singletonHeaders=['host','authorization','origin','sec-fetch-site','content-length','transfer-encoding','content-encoding','content-type','idempotency-key'];
const headers={
  'Cache-Control':'no-store',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer'
};
const requireScope=(token,scope)=>{if (!token.scopes.has(scope)) throw fail('SCOPE_REQUIRED');};
const requireMethod=(req,res,method)=>{
  if (req.method===method) return;
  res.setHeader('Allow',method);
  throw fail('METHOD_NOT_ALLOWED');
};
const requireNoBody=req=>{
  if (req.headers['content-length']!==undefined && req.headers['content-length']!=='0') throw fail('BODY_LIMIT');
};

export function createHttpApp({controller,mode,tokens,verifyRegistry=()=>true,telemetry,legacy=null,observations,
  telemetryIngress,audit=()=>{},qualificationMode,personal,privateWorkspaceOrigin,
  now=Date.now,clock=()=>performance.now(),waitMs=90000}){
  const qualification=mode==='engine-qualification';
  if ((!['read-only','simulation'].includes(mode) && !qualification) ||
      qualification!==isQualificationController(controller) ||
      (qualificationMode!==undefined&&(!qualification||!['legacy-json','legacy-sse'].includes(qualificationMode))) ||
      (privateWorkspaceOrigin!==undefined&&(!personal||mode!=='read-only')) ||
      !Number.isSafeInteger(waitMs) || waitMs<1 || waitMs>90000)
    throw Error('HTTP_CONFIGURATION_INVALID');
  const privateOrigin=privateWorkspaceOrigin===undefined?null:validatePrivateOrigin(privateWorkspaceOrigin);
  const assets=new Map([...staticFiles,...(personal?personalFiles:[])].map(([path,[name,type]])=>
    [path,{body:readFileSync(new URL('../public/'+name,import.meta.url)),type:type+'; charset=utf-8'}]));
  const authenticate=createTokenAuthenticator(tokens,now);
  const management=createManagementApi({tokens,audit,now,clock,verifyRegistry});
  const buckets=new Map();
  let waiting=0;
  let active=0;
  function rateLimit(key,limit) {
    const index=Math.floor(clock()/60000);
    if (buckets.get(key)?.index!==index) buckets.set(key,{index,used:0});
    if (++buckets.get(key).used>limit) throw fail('RATE_LIMIT');
  }
  function trustedRegistry(){
    if (!verifyRegistry()) throw fail('TOKEN_REGISTRY_UNAVAILABLE');
  }

  async function handle(req,res,expectContinue=false){
    const id=randomUUID(),start=clock();
    for (const [key,value] of Object.entries(headers)) res.setHeader(key,value);
    res.setHeader('X-Request-Id',id);
    let token,stream,details,route='unknown',status=500,code='INTERNAL',counted=false,delegated=false;
    const json=(http,value)=>{
      const payload=JSON.stringify(value);
      if (Buffer.byteLength(payload)>262144) throw fail('RESPONSE_LIMIT');
      if (res.destroyed) return;
      res.writeHead(http,{'Content-Type':'application/json; charset=utf-8'});
      res.end(payload);
    };
    try {
      rateLimit('local',320);
      const localHost='127.0.0.1:'+server.address()?.port;
      const host=req.headers.host;
      const local=host===localHost;
      const origin=local?'http://'+localHost:privateOrigin&&host===privateOrigin.host?privateOrigin.origin:null;
      // 代理只能用預先設定的 Host 和 Origin，轉送來源標頭不參與信任判斷。
      if (req.socket.remoteAddress!=='127.0.0.1'||!origin ||
          (req.headers.origin!==undefined && req.headers.origin!==origin) ||
          ![undefined,'none','same-origin'].includes(req.headers['sec-fetch-site'])) throw fail('ORIGIN_DENIED');
      if (singletonHeaders.some(key=>(req.headersDistinct[key]?.length ?? 0)>1)) throw fail('BAD_REQUEST');
      if (typeof req.url!=='string' || req.url.length>2048 || !req.url.startsWith('/') ||
          req.url.startsWith('//') || /[\\#\u0000-\u0020\u007f]/.test(req.url)) throw fail('BAD_REQUEST');
      const question=req.url.indexOf('?');
      const path=question<0?req.url:req.url.slice(0,question);
      const search=question<0?'':req.url.slice(question+1);
      if(!local&&(ingressPaths.has(path)||['/acm/v2/local-session','/acm/v2/browser-ticket','/acm/v2/stop'].includes(path)))
        throw fail('NOT_FOUND');
      const personalMode=Boolean(personal&&mode==='read-only');
      if(personalMode&&path===invalidChatBase){
        route=invalidChatBase;
        const length=Number(req.headers['content-length']);
        if(req.method==='POST'&&!expectContinue&&!req.headers['transfer-encoding']&&
          Number.isSafeInteger(length)&&length>0&&length<=personalBodyLimit){
          trustedRegistry();
          token=authenticate(req.headers.authorization);
          requireScope(token,'personal:run');
          rateLimit('token:'+token.id,90);
          if(active>=16) throw fail('BUSY');
          counted=true;
          active++;
          // 讀完有界的固定長度傳輸再拒絕，避免 Windows 大檔上傳把診斷重置成斷線。
          for await(const _chunk of req) { /* 只消耗傳輸，無解析、保存或派送。 */ }
        }
        throw fail('CHAT_BASE_URL');
      }
      const personalChat=personalMode&&(path===chatPath||path===preflightPath);
      if(personalChat){
        route=path;
        requireMethod(req,res,'POST');
      }
      const limit=personalChat?personalBodyLimit:bodyLimit;
      const transfer=req.headers['transfer-encoding']?.toLowerCase();
      const chunked=personalChat&&transfer==='chunked'&&req.headers['content-length']===undefined;
      if(transfer&&!chunked) throw fail(personalChat?'TRANSFER_ENCODING_UNSUPPORTED':'BODY_LIMIT',
        {reason:'transfer_encoding',limitBytes:limit});
      const announced=Number(req.headers['content-length']??0);
      if(announced>limit) throw fail('BODY_LIMIT',{reason:'content_length',limitBytes:limit,receivedBytes:announced});
      if(expectContinue&&!personalChat) throw fail('EXPECT_UNSUPPORTED');
      const asset=assets.get(path);
      if (asset){
        requireNoBody(req);
        if (req.method!=='HEAD') requireMethod(req,res,'GET');
        route='static';
        status=200;code=null;
        res.writeHead(200,{'Content-Type':asset.type,'Content-Length':asset.body.length});
        return res.end(req.method==='HEAD'?undefined:asset.body);
      }
      if (active>=16) throw fail('BUSY');
      counted=true;
      active++;
      if (managementPath.test(path)){
        delegated=true;
        return await management(req,res,{expectedHost:host,expectedOrigin:origin,ready:true,...legacyViews(controller,telemetry,mode,now(),legacy,observations)});
      }
      trustedRegistry();
      if(personal&&mode==='read-only'&&path==='/acm/v2/local-session'){
        route=path;
        requireMethod(req,res,'POST');
        if(req.headers.origin!==origin||search) throw fail('ORIGIN_DENIED');
        const {ticket}=await readJson(req)??{};
        trustedRegistry();
        if(typeof ticket!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw fail('UNAUTHENTICATED');
        const authorization=personal.redeem(ticket);
        token=authenticate(authorization);
        requireScope(token,'personal:read');
        json(200,{token:authorization.slice(7)});
        status=200;code=null;
        return;
      }
      token=authenticate(req.headers.authorization);
      rateLimit('token:'+token.id,90);

      if (personal && mode==='read-only' && personal.owns(path)){
        if(!personalChat) route='/acm/v2/personal';
        await personal.handle({req,res,path,search,token,local,requireScope,requireMethod,requireNoBody,
          json:(http,value)=>{json(http,value);status=http;code=null;},
          recheck:()=>{trustedRegistry();authenticate(req.headers.authorization);},
          readBody:()=>readJson(req,{limit,chunked,start:expectContinue?()=>res.writeContinue():undefined}),
          setStream:value=>{stream=value;}});
        status=res.statusCode;code=null;
      } else if (ingressPaths.has(path)){
        route=path;
        if (!telemetryIngress) throw fail('NOT_FOUND');
        requireScope(token,'telemetry:publish');
        requireMethod(req,res,'POST');
        if (search) throw fail('BAD_REQUEST');
        const body=await readJson(req);
        trustedRegistry();
        token=authenticate(req.headers.authorization);
        if (res.destroyed) return;
        const receipt=await telemetryIngress({path,token,body});
        trustedRegistry();
        authenticate(req.headers.authorization);
        json(200,receipt);
      } else if (path==='/acm/v1/dashboard' || path==='/acm/v1/dashboard/history'){
        route=path;
        requireScope(token,'manage:read');
        requireMethod(req,res,'GET');
        requireNoBody(req);
        if (path.endsWith('/history')){
          const query=new URLSearchParams(search),nodeId=query.get('nodeId'),window=query.get('window');
          if(query.size!==(window===null?1:2)||query.getAll('nodeId').length!==1||
            !nodeId||!/^[A-Za-z0-9._:-]{1,128}$/.test(nodeId)||window!==null&&!['15','60','240'].includes(window))
            throw fail('BAD_REQUEST');
          if (!controller.nodes().some(row=>row.id===nodeId) &&
              !observations?.().some(row=>row.id===nodeId)) throw fail('NOT_FOUND');
          const to=now();
          const rows=telemetry.history({nodeId,to,from:window===null?0:to-Number(window)*60_000,limit:window===null?120:3000});
          const step=Math.max(1,Math.ceil(rows.length/180));
          let continuous=false;
          const samples=[];
          for(const [index,row] of rows.entries()){
            const previous=rows[index-1];
            if(!previous||row.sampledAt-previous.sampledAt>15000||row.source!==previous.source) continuous=false;
            if(index%step===0||index===rows.length-1){samples.push({...row,continuous});continuous=true;}
          }
          json(200,{samples,totalSamples:rows.length});
        } else {
          if (search) throw fail('BAD_REQUEST');
          json(200,dashboardView(controller,mode,pkg.version,now(),legacy,observations));
        }
      } else if (path==='/v1/models'){
        route=path;
        requireScope(token,'models:run');
        requireMethod(req,res,'GET');
        requireNoBody(req);
        if (search) throw fail('BAD_REQUEST');
        json(200,{object:'list',data:(mode==='read-only'?[]:controller.models({eligibleOnly:true})).map(model=>
          ({id:model.id,object:'model',created:0,owned_by:qualification?'acm-isolated-qualification':'acm-simulation'}))});
      } else if (path==='/acm/v1/jobs' || path==='/v1/chat/completions' || path==='/v1/completions'){
        route=path;
        requireScope(token,'models:run');
        requireMethod(req,res,'POST');
        if (mode==='read-only') throw fail('INFERENCE_DISABLED');
        if (search) throw fail('BAD_REQUEST');
        const kind=path==='/acm/v1/jobs'?'job':path.includes('/chat/')?'chat':'completion';
        const body=await readJson(req);
        trustedRegistry();
        token=authenticate(req.headers.authorization);
        if (res.destroyed) return;
        if (qualificationMode!==undefined&&(kind!=='completion'||(body?.stream===true)!==(qualificationMode==='legacy-sse')))
          throw fail('INFERENCE_DISABLED');
        if (kind!=='job' && waiting>=8) throw fail('BUSY');
        const request=requestFor(body,kind,controller.models(),token,req.headers['idempotency-key']);
        const job=controller.submit(request);
        res.setHeader('X-ACM-Job-Id',job.id);
        if (kind==='job'){
          status=202;code=null;
          return json(202,{job:jobView(job,true)});
        }
        const client=new AbortController(),expiry=new AbortController();
        const disconnected=()=>client.abort(fail('CLIENT_DISCONNECTED'));
        const validity=token.expiresAt-now();
        const expiration=validity<=waitMs?
          setTimeout(()=>expiry.abort(fail('UNAUTHENTICATED')),Math.max(0,validity)):null;
        if (body.stream) stream=createCompletionStream(res,job,kind,body.stream_options?.include_usage);
        res.once('close',disconnected);
        waiting++;
        let result;
        try {
          const signal=AbortSignal.any([client.signal,expiry.signal,AbortSignal.timeout(waitMs)]);
          result=await controller.wait(job.id,{signal,onDelta:stream?fragment=>{
            signal.throwIfAborted();
            trustedRegistry();
            authenticate(req.headers.authorization);
            stream.delta(fragment);
          }:undefined});
        } finally {
          clearTimeout(expiration);
          res.off('close',disconnected);
          waiting--;
        }
        if (res.destroyed) return;
        trustedRegistry();
        authenticate(req.headers.authorization);
        if (stream) stream.finish(result);
        else json(200,complete(result,kind));
      } else {
        const match=jobPath.exec(path);
        if (!match) throw fail('NOT_FOUND');
        route='/acm/v1/jobs/:id'+(match[2]??'');
        if (search) throw fail('BAD_REQUEST');
        requireNoBody(req);
        if (match[2]){
          requireScope(token,'models:run');
          requireMethod(req,res,'POST');
          if (mode==='read-only') throw fail('INFERENCE_DISABLED');
        } else {
          requireMethod(req,res,'GET');
          if (!token.scopes.has('manage:read')) requireScope(token,'models:run');
        }
        const job=controller.get(match[1]);
        if (!job) throw fail('NOT_FOUND');
        const mine=job.clientId===token.id && token.scopes.has('models:run');
        if (!mine && (match[2]||!token.scopes.has('manage:read'))) throw fail('NOT_FOUND');
        json(200,{job:jobView(match[2]?controller.cancel(job.id):job,mine)});
      }
      status=200;code=null;
    } catch (cause) {
      const fault=publicError(cause);
      status=fault.status;code=fault.code;details=fault.details;
      if (res.destroyed) return;
      if (res.headersSent){
        if (stream) return stream.error(fault,id);
        return res.destroy();
      }
      if (status===401) res.setHeader('WWW-Authenticate','Bearer realm="ACM"');
      if (status===429) res.setHeader('Retry-After','60');
      if (!req.complete) res.setHeader('Connection','close');
      json(status,{error:{code,message:fault.message,...(details?{details}:{})},requestId:id});
    } finally {
      if (counted) active--;
      if (!delegated){
        // 審計保留固定路由模板與驗證結果，排除未驗證的請求欄位。
        try {audit({at:new Date(now()).toISOString(),requestId:id,route,method:['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'].includes(req.method)?req.method:'OTHER',
          tokenId:token?.id??null,
          status,code,...(details?{details}:{}),durationMs:Math.max(0,Math.round(clock()-start))});} catch { /* 審計介面以外的錯誤不輸出請求資料。 */ }
      }
    }
  }
  const server=createServer({maxHeaderSize:8192,requestTimeout:10000,headersTimeout:5000,keepAliveTimeout:5000,
    connectionsCheckingInterval:1000},handle);
  server.maxConnections=64;
  server.maxRequestsPerSocket=100;
  server.on('checkContinue',(req,res)=>void handle(req,res,true));
  return server;
}

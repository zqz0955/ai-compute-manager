import {randomBytes,randomUUID} from 'node:crypto';
import {apiKeyPermissions,isPersonalApiToken,validateTokens} from '../tools/config.mjs';
import {digest} from '../tools/files.mjs';
import {fail} from './api-error.mjs';
import {hasKeys} from './inference-http.mjs';

const collection='/acm/v2/api-keys';
const item=/^\/acm\/v2\/api-keys\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/(rotate|revoke)$/;
const ttl=value=>Number.isSafeInteger(value)&&value>=1&&value<=720;
const validPermissions=values=>Array.isArray(values)&&values.length>0&&values.length<=apiKeyPermissions.length&&
  values.every(value=>apiKeyPermissions.includes(value))&&new Set(values).size===values.length;

export function createPersonalKeys({read,save,now=Date.now}){
  const profile=(id,registry=read())=>registry.apiKeys?.find(row=>row.id===id);
  const defaults=id=>({id,name:id.slice(0,80),suffix:null,permissions:[...apiKeyPermissions],createdAt:null,rotatedAt:null,
    lastUsedAt:null,requests:0,completed:0,failed:0,promptTokens:0,completionTokens:0});
  function project(key,credential){
    return {id:key.id,name:key.name,masked:key.suffix?'••••'+key.suffix:'••••',
      permissions:key.permissions,createdAt:key.createdAt,rotatedAt:key.rotatedAt,
      expiresAt:credential?.expiresAt??null,lastUsedAt:key.lastUsedAt,requests:key.requests,
      completed:key.completed,failed:key.failed,promptTokens:key.promptTokens,completionTokens:key.completionTokens,
      status:!credential?'revoked':credential.expiresAt<=now()?'expired':'active'};
  }
  function update(registry,key,patch={}){
    const rows=(registry.apiKeys??[]).filter(row=>row.id!==key.id);
    if(rows.length>=256){
      const ids=new Set(rows.map(row=>row.id));
      const retired=registry.revokedIds?.find(id=>ids.has(id));
      const oldest=rows.findIndex(row=>row.id===retired);
      if(oldest<0) throw fail('API_KEY_LIMIT');
      rows.splice(oldest,1);
    }
    persist({...registry,...patch,apiKeys:[...rows,key]});
  }
  function persist(next){
    try{save(validateTokens(next));}
    catch{throw fail('TOKEN_REGISTRY_UNAVAILABLE');}
  }
  function list(){
    const registry=read();
    const credentials=new Map(registry.tokens.filter(isPersonalApiToken).map(row=>[row.id,row]));
    const metadata=new Map((registry.apiKeys??[]).map(row=>[row.id,row]));
    return [...new Set([...credentials.keys(),...metadata.keys()])]
      .map(id=>project(metadata.get(id)??defaults(id),credentials.get(id)))
      .sort((a,b)=>(b.createdAt??0)-(a.createdAt??0)||a.name.localeCompare(b.name));
  }
  function issue(body,id){
    const registry=read();
    const existing=id?registry.tokens.find(row=>row.id===id&&isPersonalApiToken(row)):null;
    if(id&&!existing) throw fail('NOT_FOUND');
    if(!(id?hasKeys(body,['ttlHours']):hasKeys(body,['name','ttlHours','permissions']))||!ttl(body.ttlHours))
      throw fail('BAD_REQUEST');
    if(!id&&(typeof body.name!=='string'||!body.name.isWellFormed()||!body.name.trim()||
      body.name.trim().length>80||/[\u0000-\u001f\u007f-\u009f]/u.test(body.name)||
      !validPermissions(body.permissions))) throw fail('BAD_REQUEST');
    if(!id&&(registry.tokens.length>=256||registry.tokens.length+(registry.revokedIds?.length??0)>=4096)) throw fail('API_KEY_LIMIT');
    const time=now();
    const secret=randomBytes(32).toString('base64url');
    const keyId=id??'api-'+randomUUID();
    const prior=profile(keyId,registry)??defaults(keyId);
    const key={...prior,suffix:secret.slice(-4),
      ...(id?{rotatedAt:time}:{name:body.name.trim(),permissions:body.permissions,createdAt:time})};
    const credential={id:keyId,sha256:digest(secret),scopes:['personal:run'],expiresAt:time+body.ttlHours*3_600_000};
    update(registry,key,{tokens:[...registry.tokens.filter(row=>row.id!==keyId),credential]});
    return {...project(key,credential),secret};
  }
  function revoke(id){
    const registry=read();
    if(!registry.tokens.some(row=>row.id===id&&isPersonalApiToken(row))) throw fail('NOT_FOUND');
    const patch={tokens:registry.tokens.filter(row=>row.id!==id),revokedIds:[...(registry.revokedIds??[]),id]};
    update(registry,profile(id,registry)??defaults(id),patch);
    return {id,status:'revoked'};
  }
  function isApi(token){
    return token.scopes.size===1&&token.scopes.has('personal:run');
  }
  function permissions(token){
    return isApi(token)?profile(token.id)?.permissions??apiKeyPermissions:apiKeyPermissions;
  }
  function record(token,result){
    if(!isApi(token)) return;
    const registry=read();
    const existing=profile(token.id,registry);
    if(!existing&&!registry.tokens.some(row=>row.id===token.id)) return;
    const row=existing??defaults(token.id);
    if(result===undefined){
      update(registry,{...row,lastUsedAt:now(),requests:row.requests+1});
    }else{
      const {ok,usage}=result;
      update(registry,{...row,completed:row.completed+Number(ok),failed:row.failed+Number(!ok),
        promptTokens:row.promptTokens+(usage?.prompt_tokens??0),completionTokens:row.completionTokens+(usage?.completion_tokens??0)});
    }
  }
  return {isApi,permissions,record,owns:path=>path===collection||item.test(path),
    async handle({req,res,path,token,get,post,requireScope,requireMethod,requireNoBody,json}){
      // 只有既有工作區擁有者可以改登錄，推論 Key 永遠無法取得此權限。
      requireScope(token,'personal:read');
      requireScope(token,'personal:stop');
      if(path===collection){
        if(req.method==='POST') return json(201,issue(await post('personal:stop')));
        get('personal:stop');
        return json(200,{keys:list()});
      }
      const [,id,action]=item.exec(path);
      if(action==='rotate') return json(200,issue(await post('personal:stop'),id));
      requireMethod(req,res,'POST');
      requireNoBody(req);
      return json(200,revoke(id));
    }
  };
}

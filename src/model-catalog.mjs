import snapshot from './catalog.json' with { type: 'json' };
import { catalogProblem as problem, badMetadata, manifestType, layerType, maxManifest, sha,
  readBytes, parseObject, checkDescriptors } from './catalog-metadata.mjs';
import { createDiscovery, sizeLimits } from './online-catalog.mjs';

const localLayers = new Set(['model', 'projector', 'template', 'params', 'system', 'license', 'messages'].map(type => layerType + type));
const registry = 'https://registry.ollama.ai/v2/library/';
const configStorage = 'https://dd20bb891979d25aebc8bec07b2b3bbc.r2.cloudflarestorage.com';
const tagPattern = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?:[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$/;
const isTag = name => typeof name === 'string' && tagPattern.test(name) && !name.includes('..');
const curatedFor = name => typeof name === 'string' && name.length <= 161 && /^[\x21-\x7e]+$/.test(name) &&
  snapshot.models.find(row => row.name.toLowerCase() === name.toLowerCase());
const features = [
  ['chinese', /中文|繁中|繁體|正體|漢語|\b(?:chinese|mandarin|zh-tw|zh-hant)\b/i],
  ['english', /英文|英語|\benglish\b/i],
  ['tools', /工具|代理|智能體|助理程式|\b(?:agents?|agentic|tools?|function call(?:ing)?)\b/i],
  ['vision', /視覺|圖像|圖片|影像|看圖|多模態|\b(?:vision|images?|multimodal)\b/i],
  ['reasoning', /推理|思考|\b(?:reasoning|thinking)\b/i],
  ['chat', /對話|聊天|指令|問答|\b(?:chat|instruct|instructions?)\b/i],
];

function rankedModels(query) {
  const input = query.normalize('NFKC').toLowerCase();
  const requested = features.filter(([, pattern]) => pattern.test(input)).map(([name]) => name);
  const wantsAgent = /代理|智能體|\bagent(?:s|ic)?\b/.test(input);
  const smallFirst = /輕量|小型|小模型|最小|省空間|省容量|省記憶體|\b(?:small(?:est)?|lightweight|tiny)\b/.test(input);
  const names = snapshot.models.filter(row => {
    const family = row.name.split(':')[0];
    return input.includes(family) || (/^[a-z0-9._-]+$/.test(input) && row.name.toLowerCase().includes(input));
  }).map(row => row.name);

  const {maxFile, memory} = sizeLimits(input);
  if (input && !requested.length && !smallFirst && !names.length && maxFile === Infinity && memory === Infinity &&
      !/^(?:jetson|ollama|模型|全部|所有模型|all|models?|熱門模型)$/.test(input)) return [];
  const rows = snapshot.models.filter(row =>
    (!names.length || names.includes(row.name)) && requested.every(feature => row.features.includes(feature)) &&
    row.size <= maxFile && row.size <= memory);
  // 記憶體數字只用來粗篩下載體積，實際剩餘 RAM 與模型載入開銷需由節點檢查。
  return rows.sort((left, right) => {
    if (wantsAgent && left.features.includes('agents') !== right.features.includes('agents')) {
      return left.features.includes('agents') ? -1 : 1;
    }
    return smallFirst ? left.size - right.size : 0;
  });
}

function snapshotRow(row) {
  const { features, licenseDigest, ...publicRow } = row;
  return {
    ...publicRow, capabilities:[...features],
    compatibility: row.minimumVersion ? 'Ollama GGUF，最低版本 ' + row.minimumVersion : 'Ollama GGUF，官方設定未宣告最低版本',
    installable: true, reason: null, origin: 'curated-snapshot', checkedOn: snapshot.checkedOn,
  };
}

async function registryBlob(base, descriptor, fetchImpl, signal, offset=0) {
  const headers={Accept:'application/octet-stream, application/json','Accept-Encoding':'identity'};
  if(offset) headers.Range='bytes='+offset+'-';
  const get=url=>fetchImpl(url,{headers,signal,
    method:'GET',credentials:'omit',redirect:'manual',cache:'no-store'});
  let response=await get(base+'/blobs/'+descriptor.digest);
  if(![302,307].includes(response.status)) return response;
  const location=response.headers.get('location');
  await response.body?.cancel();
  if(!location||location.length>4096||!URL.canParse(location)) throw badMetadata('官方模型層轉址無效');
  const url=new URL(location),hash=descriptor.digest.slice(7);
  // 只接受官方儲存主機上同一個摘要的物件。
  if(url.origin!==configStorage||url.username||url.password||url.hash||
    url.pathname!=='/ollama/docker/registry/v2/blobs/sha256/'+hash.slice(0,2)+'/'+hash+'/data')
    throw badMetadata('模型層轉址不符合官方儲存主機與摘要路徑');
  return get(url);
}

async function registryModel(name, fetchImpl, library=false) {
  const [family, tag] = name.split(':');
  const base = registry + family;
  const signal = AbortSignal.timeout(8000);
  const get = (url, accept) => fetchImpl(url, { headers: { Accept: accept }, signal,
    method: 'GET', credentials: 'omit', redirect: 'manual', cache: 'no-store' });
  const manifestResponse = await get(base + '/manifests/' + tag, manifestType);
  if (manifestResponse.status === 404) {
    await manifestResponse.body?.cancel();
    throw problem(404, 'CATALOG_NOT_FOUND', '官方目錄找不到這個模型標籤');
  }
  const raw = await readBytes(manifestResponse, maxManifest);
  const digest = sha(raw);
  const advertised = manifestResponse.headers.get('docker-content-digest');
  if (advertised !== null && advertised !== 'sha256:' + digest) throw badMetadata('官方 manifest 摘要不符');
  const manifest = parseObject(raw);
  const size = checkDescriptors(manifest);
  const descriptor = manifest.config;
  const response = await registryBlob(base,descriptor,fetchImpl,signal);
  const configBytes = await readBytes(response, descriptor.size);
  if (configBytes.length !== descriptor.size || 'sha256:' + sha(configBytes) !== descriptor.digest) {
    throw badMetadata('官方設定檔的大小或 SHA-256 不符');
  }
  const config = parseObject(configBytes);
  const curated = snapshot.models.find(row => row.name === name && row.digest === digest);
  const version = config.requires;
  const validVersion = typeof version === 'string' && /^v?(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(version);
  const minimumVersion = validVersion ? version.replace(/^v/, '') : null;
  const format = ['gguf', 'safetensors'].includes(config.model_format) ? config.model_format : 'UNKNOWN';
  let reason = null;
  if (/(?:^|-)cloud$/i.test(tag) || config.remote_host || config.remote_model) reason = '該模型指向遠端推論服務';
  else if (format !== 'gguf' || (manifest.format !== undefined && manifest.format !== 'gguf') ||
           ![undefined, 'ggml', 'llamacpp'].includes(manifest.runner)) reason = '無法確認支援本機 Ollama GGUF';
  else if (!manifest.layers.some(row => row.mediaType === layerType + 'model') ||
           !manifest.layers.every(row => localLayers.has(row.mediaType))) reason = '模型缺少本機權重或含未支援的內容層';
  else if (version !== undefined && version !== '' && !validVersion) reason = '官方最低版本的格式無法比較';

  const licenseLayers = manifest.layers.filter(row => row.mediaType === layerType + 'license');
  const licenses = licenseLayers.map(layer => snapshot.models.find(row => 'sha256:' + row.licenseDigest === layer.digest)?.license);
  const license = licenses[0] && licenses.every(value => value === licenses[0]) ? licenses[0] : 'UNKNOWN';
  const source = 'https://ollama.com/library/' + name;
  let limitations = curated?.limitations ?? '請在官方標籤頁核對用途與語言。Jetson 端的記憶體需求、速度及輸出品質待實測。';
  if (!curated && (version === undefined || version === '')) limitations += '官方設定未宣告最低 Ollama 版本。';
  if (license === 'UNKNOWN') limitations += '授權條款待人工核對。';
  const declared = Array.isArray(config.capabilities) ? config.capabilities.filter(value =>
    typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)).slice(0, 20) : [];
  return {
    name, digest, size, source, license,
    quantization: typeof config.file_type === 'string' && /^[a-z0-9_+-]{1,32}$/i.test(config.file_type) ? config.file_type : 'UNKNOWN',
    capabilities: declared.length ? declared : [...(curated?.features || [])],
    capabilitySource: declared.length ? '本機標籤的官方設定' : curated ? '同一 manifest 對應的已核模型卡' : null,
    use: curated?.use ?? '依完整標籤查詢的官方模型，詳見官方說明頁。',
    compatibility: reason || (minimumVersion ? 'Ollama GGUF，最低版本 ' + minimumVersion : 'Ollama GGUF，官方設定未宣告最低版本'),
    minimumVersion, format, installable: reason === null, reason, limitations, origin: 'official-registry',
    approvedLayers: [manifest.config, ...manifest.layers].map(({digest,size})=>({digest,size})),
    ...(library ? {raw,readLayer:(item,transferSignal,offset)=>registryBlob(base,item,fetchImpl,transferSignal,offset)} : {}),
    ...(curated ? { modelCard: curated.modelCard } : {}),
  };
}

export function createCatalog({ offline = false, fetchImpl = globalThis.fetch } = {}) {
  const cache = new Map();
  let active = 0;
  async function withSlot(operation) {
    if (active >= 4) throw problem(429, 'CATALOG_BUSY', '正在查詢其他模型，請稍後再試');
    active++;
    try { return await operation(); }
    finally { active--; }
  }
  async function resolve(name, { fresh = false, revision } = {}) {
    if (typeof name === 'string' && name.startsWith('hf.co/')) return discovery.resolveHubPull(name, revision);
    const curated = curatedFor(name);
    if (curated) name = curated.name;
    if (!isTag(name)) throw problem(400, 'CATALOG_NAME', '請輸入官方 Ollama Library 的完整名稱與標籤');
    if (offline) {
      if (curated) return snapshotRow(curated);
      throw problem(404, 'CATALOG_NOT_FOUND', '離線快照未收錄此模型標籤');
    }
    const saved = cache.get(name);
    if (!fresh && saved && saved.expires > Date.now()) return { ...saved.row };
    if (!fresh && curated) return snapshotRow(curated);
    return withSlot(async () => {
      let row;
      try { row = await registryModel(name, fetchImpl); }
      catch (cause) {
        if (cause.status && cause.code?.startsWith('CATALOG_')) throw cause;
        if (['TimeoutError', 'AbortError'].includes(cause.name)) throw problem(504, 'CATALOG_TIMEOUT', '讀取官方中繼資料逾時');
        throw Object.assign(badMetadata('無法連線至官方目錄或驗證中繼資料'), {offline: true});
      }
      cache.delete(name);
      if (cache.size >= 64) cache.delete(cache.keys().next().value);
      cache.set(name, { row, expires: Date.now() + 300000 });
      return {...row};
    });
  }
  const discovery = createDiscovery({fetchImpl, withSlot, isTag, offline, resolve,
    snapshot:snapshot.models, offlineRows:query => rankedModels(query).map(snapshotRow)});
  return {
    discover:discovery.discover,
    detail:discovery.detail,
    resolve,
    async libraryModel(name){
      name=curatedFor(name)?.name??name;
      if(offline||!isTag(name)) throw problem(400,'CATALOG_NAME','模型庫目前接受 Ollama 官方名稱與標籤');
      return withSlot(()=>registryModel(name,fetchImpl,true));
    },
    async search(query = '') {
      if (typeof query !== 'string' || query.length > 256 || /[\u0000-\u001f\u007f]/.test(query)) {
        throw problem(400, 'CATALOG_QUERY', '搜尋限 256 個字元，請移除控制字元');
      }
      const input = query.trim();
      if (isTag(input) || curatedFor(input) || /^\w+:\/\//.test(input) || (/^[\w./:\\@%+-]+$/.test(input) && /[/:\\@%]/.test(input))) {
        try { return [await resolve(input)]; }
        catch (cause) { if (cause.code === 'CATALOG_NOT_FOUND') return []; throw cause; }
      }
      return rankedModels(input).map(snapshotRow);
    },
  };
}

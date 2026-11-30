import {catalogProblem, readBytes} from './catalog-metadata.mjs';
import {verifyHfOllama} from './hf-ollama.mjs';

const hub = 'https://huggingface.co';
const cloud = 'https://ollama.com';
const sources = ['ollama', 'huggingface'];
const revisionPattern = /^[a-f0-9]{40}$/;
const fileDigestPattern = /^[a-f0-9]{64}$/;
const quantizationPattern = /(?:^|[./_-])(I?Q[1-8](?:_[a-z0-9]+)*|BF16|F(?:P)?(?:16|32)|MXFP4|NVFP4)(?=$|[.-])/i;
const textTasks = new Set(['text-generation','text2text-generation','conversational','image-text-to-text','image-to-text',
  'feature-extraction','sentence-similarity','translation','summarization','automatic-speech-recognition']);
const byteUnits = {mb:1e6, gb:1e9, mib:2 ** 20, gib:2 ** 30};
const indexScope = 'Ollama 的雲端索引與官方精選只涵蓋部分 Library。完整名稱或標籤可直接查官方 registry。';
const intents = [
  [/繁[體中]|正體|中文|漢語|\b(?:chinese|mandarin|zh-hant|zh-tw)\b/i, 'zh'],
  [/英文|英語|\benglish\b/i, 'en'],
  [/工具|代理|智能體|\b(?:agents?|agentic|tools?|function[- ]calling)\b/i, 'function-calling', 'tools'],
  [/視覺|圖像|圖片|影像|看圖|多模態|\b(?:vision|images?|multimodal)\b/i, 'image-text-to-text', 'vision'],
  [/推理|思考|\b(?:reasoning|thinking)\b/i, 'reasoning', 'thinking'],
  [/嵌入|向量|語意搜尋|語義搜尋|\b(?:embeddings?|semantic search)\b/i, 'feature-extraction', 'embedding'],
  [/程式|編碼|寫碼|撰碼|(?:寫|除錯)\s*(?:python|javascript|java|c\+\+)|\b(?:code|coder|coding|programming)\b/i, 'code', 'coding'],
  [/摘要|總結|\bsummari[sz](?:e|ation)\b/i, 'summarization'],
  [/翻譯|\btranslat(?:e|ion)\b/i, 'translation'],
  [/聊天|對話|問答|指令|\b(?:chat|instruct|conversational)\b/i, 'conversational', 'completion'],
];

const invalid = message => catalogProblem(400, 'CATALOG_QUERY', message);
const metadataProblem = () => catalogProblem(502, 'CATALOG_METADATA', '官方目錄回應格式或身分無法核對');
const shortText = (value, limit = 100) => typeof value === 'string' && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value);
const unique = values => [...new Set(values)];

export function sizeLimits(query) {
  const input = query.toLowerCase();
  let maxFile = Infinity;
  let memory = Infinity;
  for (const match of input.matchAll(/(\d+(?:\.\d+)?)\s*(gib|mib|gb|mb)(?![a-z])/g)) {
    const size = Number(match[1]) * byteUnits[match[2]];
    const before = input.slice(0, match.index).trimEnd();
    const after = input.slice(match.index + match[0].length).trimStart();
    if (/(?:小於|低於|不到|under|less than|<)$/.test(before)) maxFile = Math.min(maxFile, Math.ceil(size) - 1);
    else if (/(?:不超過|至多|上限|下載|最多|at most|max|<=|≤)$/.test(before) ||
             /^(?:以下|以內|內|or less)/.test(after)) maxFile = Math.min(maxFile, size);
    else if (/(?:jetson|ram|記憶體|內存)[\s\w-]{0,18}$/.test(before) ||
             /^(?:jetson|ram|記憶體|內存)/.test(after)) memory = Math.min(memory, size);
  }
  return {maxFile, memory};
}

function isRepo(name) {
  if (typeof name !== 'string') return false;
  const segments = name.split('/');
  return segments.length <= 2 && segments.every(segment => segment.length <= 96 &&
    /^[\w](?:[\w.-]*[\w])?$/.test(segment) && !/--|\.\.|\.git$/i.test(segment));
}

function makePlan(query) {
  if (!shortText(query, 256)) throw invalid('搜尋限 256 個字元，請移除控制字元');
  const input = query.normalize('NFKC').trim();
  if (/(?:\b[a-z][a-z0-9+.-]*:\/\/|^\/\/|\\)/i.test(input)) throw invalid('請輸入模型名稱、倉庫或需求文字');
  const exactRepo = input.includes('/') && isRepo(input);
  // 名稱裡的 Instruct、Coder 等片段不等於使用者另設用途條件。
  const compoundName = /^[\w.+:-]+$/.test(input) && /[\d.:_-]/.test(input);
  const matches = exactRepo || compoundName ? [] : intents.filter(([pattern]) => pattern.test(input));
  const filters = matches.map(([, filter]) => filter);
  const capabilities = matches.map(([, , capability]) => capability).filter(Boolean);
  const {maxFile, memory} = sizeLimits(input);
  const light = /輕量|小型|小模型|省記憶體|\b(?:lightweight|small(?:est)?|tiny)\b/i.test(input);
  const generic = /^(?:|全部|所有模型|模型|熱門模型|all|models?|ollama|jetson)$/i.test(input);
  const embeddedName = input.match(/(?:^|[^A-Za-z0-9._-])((?:qwen|llama|gemma|deepseek|smollm|mistral|phi|gpt-oss)[\w.-]*)(?=$|[^A-Za-z0-9._-])/i)?.[1];
  const name = exactRepo ? input : embeddedName || (!generic && !filters.length && !light && maxFile === Infinity && memory === Infinity ? input : '');
  return {input, filters, capabilities, name, exactRepo, light, maxFile, memory};
}

function respectSize(row, plan) {
  if (plan.maxFile === Infinity && plan.memory === Infinity && (!plan.light || row.size !== null)) return row;
  if (row.size !== null && row.size > Math.min(plan.maxFile, plan.memory)) return null;
  const notes = [row.limitations];
  if (row.size === null) notes.push('此結果未提供可核對的下載大小，尚無法確認符合輸入的容量。');
  if (plan.memory < Infinity) notes.push('裝置 RAM 僅作檔案大小初篩，實際載入容量仍需在節點核對。');
  return {...row, limitations:notes.filter(Boolean).join(' ')};
}

const relatedTags = {
  'function-calling':['function-calling','tool-calling','tool-use','tools','function_calling'],
  'feature-extraction':['feature-extraction','sentence-similarity','embeddings'],
  'image-text-to-text':['image-text-to-text','image-to-text','vision','multimodal'],
  code:['code','coding','code-generation'], zh:['zh','zh-tw','zh-hant','zh-cn','zh-hans'],
};
function matchesHub(row, filters) {
  const tags = new Set([...row.tags, ...row.capabilities].map(tag => tag.toLowerCase()));
  return filters.every(filter => (relatedTags[filter] || [filter]).some(tag => tags.has(tag)));
}

function hubRow(item) {
  if (!item || !isRepo(item.id) || typeof item.sha !== 'string' || !revisionPattern.test(item.sha) || !Array.isArray(item.tags)) throw metadataProblem();
  const tags = unique(item.tags.filter(tag => shortText(tag))).slice(0, 80);
  const capability = shortText(item.pipeline_tag) ? item.pipeline_tag : null;
  const capabilities = unique([capability, ...tags.filter(tag => intents.some(([, filter]) => filter === tag))].filter(Boolean));
  const restricted = item.private || item.gated || item.disabled;
  const unsupportedTask = capability && !textTasks.has(capability);
  const originalOnly = tags.includes('safetensors') && !tags.includes('gguf');
  const installClass = restricted || unsupportedTask ? 'unsupported' : originalOnly ? 'conversion' : 'verify';
  const reason = restricted ? '此倉庫已停用或限制存取。' : unsupportedTask ? '此模型的任務不在本機執行範圍。'
    : tags.includes('gguf') ? 'GGUF 候選，須核對指定版本與量化檔案。'
    : installClass === 'conversion' ? '需核對架構並轉換或另行建立 Ollama 模型。' : '列表未標示權重格式，請查指定版本的檔案。';
  return {
    provider: 'huggingface', name: item.id, version: item.sha, versions: [item.sha],
    source: hub + '/' + item.id + '/tree/' + item.sha, size: null, quantization: 'UNKNOWN',
    capabilities, tags, license: tags.find(tag => tag.startsWith('license:'))?.slice(8) || 'UNKNOWN',
    use: capability || '請參閱發布者的模型卡。', installClass, installable: false, reason, origin: 'huggingface-hub',
  };
}

function weightFile(item) {
  const name = item?.rfilename;
  if (!shortText(name, 512) || /[\\?#:]|(?:^|\/)\.{1,2}(?:\/|$)|^\/|\/\//.test(name) ||
      !/\.(?:gguf|safetensors|bin)$/i.test(name)) return null;
  const size = Number.isSafeInteger(item.size) && item.size > 0 ? item.size : null;
  const sha256 = size && item.lfs?.size === size && typeof item.lfs.sha256 === 'string' &&
    fileDigestPattern.test(item.lfs.sha256) ? item.lfs.sha256 : null;
  return {name, rfilename:name, size, sha256, quantization:name.match(quantizationPattern)?.[1].toUpperCase() || null};
}

function hubDetailRow(item) {
  const row = hubRow(item);
  if (!Array.isArray(item.siblings)) throw metadataProblem();
  const files = item.siblings.map(weightFile).filter(Boolean);
  const ggufs = files.filter(file => /\.gguf$/i.test(file.name) && !/(?:^|[./_-])(?:mmproj|projector|lora|adapter)(?:[./_-]|$)/i.test(file.name));
  const supported = !item.pipeline_tag || textTasks.has(item.pipeline_tag);
  const original = files.filter(file => /(?:\.safetensors|(?:^|\/)pytorch_model(?:-[^/]+)?\.bin)$/i.test(file.name) && !/adapter_model/i.test(file.name));
  const filesComplete = files.length <= 96 && !item.siblings.some(file =>
    typeof file?.rfilename !== 'string' || /\.gguf$/i.test(file.rfilename) && !weightFile(file));
  const quantizations = unique(ggufs.map(file => file.quantization).filter(Boolean));
  let installClass = 'unsupported';
  let reason = '此版本沒有可辨識的本機語言模型權重。';
  if (item.private || item.gated || item.disabled) reason = '此倉庫已停用或限制存取，請先至發布者頁面查看條件。';
  else if (!supported) reason = '此模型的任務或架構不在工作台支援範圍。';
  else if (ggufs.length) {
    installClass = 'import';
    reason = '此版本提供 GGUF；尚未核實可直接拉取的單一量化，需另行匯入。';
  } else if (original.length) {
    installClass = 'conversion';
    reason = '此版本提供原始權重；需核對架構並轉換或另行建立 Ollama 模型。';
  }
  const relevant = ggufs.length ? ggufs : original;
  return {...row, revision:item.sha, quantization:quantizations.join('、') || 'UNKNOWN', quantizations,
    size:relevant.length === 1 && filesComplete ? relevant[0].size : null,
    license:shortText(item.cardData?.license) && item.cardData.license || row.license,
    files:files.slice(0,96), filesComplete, installClass, reason,
    limitations:'大小與 SHA-256 來自指定版本的檔案中繼資料；不同量化為不同檔案。' +
      (filesComplete ? '' : '僅顯示有限的檔案資料，未提供直接安裝。')};
}

function ollamaModel(row, versions) {
  const version = row.name.split(':')[1];
  const snapshot = row.origin === 'curated-snapshot';
  const verified = row.origin === 'official-registry' && row.installable;
  const blocked = !row.installable && !!row.reason && row.installClass !== 'verify';
  return {...row, provider:'ollama', version, versions:unique([version, ...versions]),
    capabilities:row.capabilities || [], tags:row.tags || [], quantization:row.quantization || 'UNKNOWN',
    installClass:verified ? 'direct' : blocked ? 'unsupported' : 'verify', installable:!!verified,
    reason:verified ? null : row.reason || (snapshot ? '此筆來自離線快照，安裝前仍須核對官方工件。' : '須核對本機模型的 manifest 與設定。')};
}

function statusFor(error) {
  return error.offline || ['CATALOG_OFFLINE','CATALOG_TIMEOUT'].includes(error.code) ? 'offline' : 'error';
}

export function createDiscovery({fetchImpl, withSlot, isTag, offline, resolve, snapshot, offlineRows}) {
  let indexPromise;
  let indexExpires = 0;
  let latestIndex = [];

  async function getJSON(url, limit) {
    let response;
    try {
      response = await fetchImpl(url, {method:'GET', redirect:'manual', credentials:'omit', cache:'no-store',
        headers:{Accept:'application/json'}, signal:AbortSignal.timeout(8000)});
      if (response.redirected || (response.url && response.url !== String(url))) {
        await response.body?.cancel();
        throw metadataProblem();
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 404) throw catalogProblem(404, 'CATALOG_NOT_FOUND', '官方來源找不到指定的目錄項目（HTTP 404）');
        const status = [401,403,429].includes(response.status) ? response.status : 502;
        throw catalogProblem(status, 'CATALOG_UPSTREAM', '官方來源回覆 HTTP ' + response.status);
      }
      if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) {
        await response.body?.cancel();
        throw metadataProblem();
      }
      const bytes = await readBytes(response, limit);
      try { return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes)); }
      catch { throw metadataProblem(); }
    } catch (error) {
      if (error.code?.startsWith?.('CATALOG_')) throw error;
      throw catalogProblem(503, 'CATALOG_OFFLINE', '無法連線至官方來源或讀取逾時');
    }
  }
  async function searchHub(plan) {
    const url = new URL('/api/models', hub);
    url.searchParams.set('limit', '24');
    url.searchParams.set('sort', 'downloads');
    if (plan.name) url.searchParams.set('search', plan.name);
    for (const tag of plan.filters) url.searchParams.append('filter', tag);
    for (const field of ['sha','tags','pipeline_tag','private','gated','disabled']) url.searchParams.append('expand', field);
    const rows = await withSlot(() => getJSON(url, 512 * 1024));
    if (!Array.isArray(rows) || rows.length > 24) throw metadataProblem();
    return rows.map(hubRow).filter(row => matchesHub(row, plan.filters)).map(row => respectSize(row, plan)).filter(Boolean);
  }

  async function hubDetail(name, version, quantization, includeRefs = true) {
    if (!isRepo(name) || (version !== undefined && (typeof version !== 'string' || !revisionPattern.test(version)))) {
      throw catalogProblem(400, 'CATALOG_NAME', '請指定有效的 Hugging Face 倉庫及完整 commit SHA');
    }
    if (quantization !== undefined && (typeof quantization !== 'string' || !/^[A-Z0-9][A-Z0-9_]{0,31}$/i.test(quantization))) {
      throw invalid('量化識別無效');
    }
    if (offline) throw catalogProblem(503, 'CATALOG_OFFLINE', '離線模式沒有此 Hub 倉庫的中繼資料');
    const path = '/api/models/' + name;
    const url = new URL(path + (version ? '/revision/' + version : ''), hub);
    url.searchParams.set('blobs','true');
    const item = await withSlot(() => getJSON(url, 1024 * 1024));
    if (typeof item?.id !== 'string' || item.id.toLowerCase() !== name.toLowerCase() || (version && item.sha !== version)) throw metadataProblem();
    const row = hubDetailRow(item);
    if (row.installClass === 'import' && row.filesComplete) {
      if (quantization) {
        const files = row.files.filter(file => file.quantization === quantization.toUpperCase());
        if (files.length === 1) {
          row.filename = files[0].name;
          row.quantization = files[0].quantization;
          row.size = files[0].size;
        }
      }
      try {
        const verified = await withSlot(() => verifyHfOllama({repo:item.id, revision:item.sha, files:row.files, quantization,
          gated:item.gated, private:item.private, disabled:item.disabled, fetchImpl}));
        if (verified) Object.assign(row, verified, {installable:true, installClass:'direct', reason:null,
          compatibility:'已依固定 Hub 版本核對 GGUF 與 Ollama manifest；最低 Ollama 版本 ' + verified.minimumVersion + '。'});
      } catch (error) {
        if (!includeRefs) throw error;
        row.installClass = 'verify';
        row.verificationStatus = statusFor(error);
        row.reason = '直接安裝的 registry 核對暫不可用，請稍後重試。' + error.message;
      }
    }
    if (includeRefs && !item.private && !item.gated && !item.disabled) {
      try {
        const refs = await withSlot(() => getJSON(new URL(path + '/refs', hub), 128 * 1024));
        if (!Array.isArray(refs?.tags) || !Array.isArray(refs?.branches)) throw metadataProblem();
        const commits = [...refs.tags, ...refs.branches].map(ref => ref?.targetCommit)
          .filter(sha => typeof sha === 'string' && revisionPattern.test(sha));
        row.versions = unique([row.version, ...commits]).slice(0, 48);
      } catch (error) { row.limitations += ' 其他版本清單暫不可用。' + error.message; }
    }
    return row;
  }

  function versionsFor(name) {
    const family = name.split(':')[0] + ':';
    return unique([...latestIndex, ...snapshot].filter(row => row.name.startsWith(family))
      .map(row => row.name.slice(family.length))).slice(0, 128);
  }

  function indexRow(item, recommended) {
    const label = recommended ? item?.model : item?.name;
    if (typeof label !== 'string') throw metadataProblem();
    const name = label.includes(':') ? label : label + ':latest';
    if (!isTag(name)) return null;
    const description = shortText(item.description, 1200) ? item.description : '';
    const capabilities = Array.isArray(item.capabilities) ? item.capabilities.filter(value => shortText(value, 40)).slice(0, 24) : [];
    const cloudOnly = /(?:^|[-:])cloud$/i.test(name);
    return {
      name, source:cloud + '/library/' + name, origin:recommended ? 'ollama-recommendations' : 'ollama-cloud-index',
      capabilities, tags:[], size:Number.isSafeInteger(item.size) && item.size > 0 ? item.size : null,
      quantization:shortText(item.details?.quantization_level, 40) && item.details.quantization_level || 'UNKNOWN',
      license:'UNKNOWN', use:description || (capabilities.length ? '雲端目錄列出的能力：' + capabilities.join('、') : '請參閱官方模型卡。'),
      installClass:cloudOnly ? 'unsupported' : 'verify', installable:false,
      reason:cloudOnly ? '此標籤提供雲端推論。' : '須核對本機標籤的 manifest 與設定。',
      limitations:'雲端索引的大小與功能不保證本機標籤相同。語言品質及節點適用性待核對。',
    };
  }

  function loadIndex() {
    if (indexPromise && Date.now() < indexExpires) return indexPromise;
    const endpoints = [['/api/tags','models'], ['/api/experimental/model-recommendations','recommendations']];
    indexExpires = Date.now() + 300000;
    indexPromise = Promise.allSettled(endpoints.map(([path, key]) => withSlot(async () => {
      const payload = await getJSON(new URL(path, cloud), 256 * 1024);
      if (!Array.isArray(payload?.[key]) || payload[key].length > 1024) throw metadataProblem();
      return payload[key].map(row => indexRow(row, key === 'recommendations')).filter(Boolean);
    }))).then(results => {
      const rows = results.filter(result => result.status === 'fulfilled').flatMap(result => result.value);
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) indexExpires = 0;
      latestIndex = rows;
      return {rows, errors};
    });
    return indexPromise;
  }

  function matchOllama(row, plan) {
    if (plan.name && !row.name.toLowerCase().includes(plan.name.toLowerCase())) return false;
    const description = row.name + ' ' + row.use;
    for (const [pattern, filter] of intents) {
      if ((filter === 'summarization' || filter === 'translation') && plan.filters.includes(filter) && !pattern.test(description)) return false;
    }
    const aliases = {thinking:'reasoning', completion:'chat'};
    return plan.capabilities.every(capability => row.capabilities.includes(capability) ||
      row.capabilities.includes(aliases[capability]) || (capability === 'coding' && /\b(?:code|coder|coding)\b/i.test(description)));
  }

  async function ollamaDetail(name, version) {
    if (typeof name !== 'string') throw catalogProblem(400, 'CATALOG_NAME', 'Ollama 模型名稱無效');
    const fullName = name.includes(':') ? name : name + ':latest';
    if (!isTag(fullName)) throw catalogProblem(400, 'CATALOG_NAME', '請指定官方 Library 的模型名稱或標籤');
    const exact = version === undefined ? fullName : fullName.split(':')[0] + ':' + version;
    if ((version !== undefined && typeof version !== 'string') || !isTag(exact)) throw invalid('Ollama 標籤無效');
    const hint = latestIndex.find(item => item.name === exact);
    let row;
    try { row = ollamaModel(await resolve(exact, {fresh:true}), versionsFor(exact)); }
    catch (error) {
      if (!hint || error.code !== 'CATALOG_NOT_FOUND') throw error;
      return ollamaModel({...hint, installClass:'unsupported', capabilitySource:'官方雲端目錄',
        reason:'官方 registry 查無同名本機標籤，無法安裝至節點。'}, versionsFor(exact));
    }
    if (row.capabilities.length && !row.capabilitySource) row.capabilitySource = row.origin === 'official-registry' ? '本機標籤的官方設定' : '離線快照';
    const indexed = latestIndex.find(item => item.name === exact && item.capabilities.length);
    if (indexed) {
      row.indexCapabilities = [...indexed.capabilities];
      if (!row.capabilities.length) {
        row.capabilities = [...indexed.capabilities];
        row.capabilitySource = '同名標籤的 Ollama 雲端索引，本機能力待驗證';
        row.limitations += ' 此處的能力資料來自雲端索引。';
      }
    }
    return row;
  }

  async function searchOllama(plan) {
    if (plan.exactRepo) return {models:[], source:{provider:'ollama', status:'empty', message:'此查詢是 Hugging Face 倉庫名稱；Ollama 搜尋範圍為官方 Library。'}};
    const exactTag = isTag(plan.input);
    const family = !plan.filters.length && plan.name && plan.name === plan.input && isTag(plan.input.toLowerCase() + ':latest');
    if (exactTag) {
      try { return {models:[await ollamaDetail(plan.input)], source:{provider:'ollama', status:'ok', message:'已核對指定標籤的官方 registry。'}}; }
      catch (error) {
        if (error.code !== 'CATALOG_NOT_FOUND') throw error;
        return {models:[], source:{provider:'ollama', status:'empty', message:'官方 registry 找不到指定標籤。'}};
      }
    }
    const [index, exact] = await Promise.all([loadIndex(), family ? ollamaDetail(plan.input.toLowerCase())
      .then(row => ({row}), error => error.code === 'CATALOG_NOT_FOUND' ? {} : {error}) : {}]);
    const byName = new Map();
    if (exact.row) byName.set(exact.row.name, ollamaModel(exact.row, versionsFor(exact.row.name)));
    for (const row of index.rows) {
      if (!byName.has(row.name) && matchOllama(row, plan)) byName.set(row.name, ollamaModel(row, versionsFor(row.name)));
    }
    for (const row of offlineRows(plan.input)) {
      if (!byName.has(row.name) && matchOllama(row, plan)) byName.set(row.name, ollamaModel(row, versionsFor(row.name)));
    }
    let models = [...byName.values()].map(row => respectSize(row, plan)).filter(Boolean);
    if (plan.light || plan.maxFile < Infinity || plan.memory < Infinity) models.sort((a, b) => (a.size ?? Infinity) - (b.size ?? Infinity));
    models = models.slice(0, 32);
    const errors = [...index.errors, ...(exact.error ? [exact.error] : [])];
    const onlineMatch = models.some(row => row.origin !== 'curated-snapshot');
    const status = errors.length ? (errors.some(error => statusFor(error) === 'error') ? 'error' : 'offline') : onlineMatch ? 'ok' : 'empty';
    const extras = plan.filters.length ? '依可辨識的用途標籤比對；雲端來源未提供語言與品質驗證。' : '';
    const saved = models.some(row => row.origin === 'curated-snapshot') ? '另列本機保存的候選，需在詳情重新核對。' : '';
    return {models, source:{provider:'ollama', status, message:[indexScope, extras, saved, ...unique(errors.map(error => error.message))].filter(Boolean).join(' ')}};
  }

  return {
    async resolveHubPull(name, revision) {
      const match = typeof name === 'string' && /^hf\.co\/([^/:]+\/[^/:]+):([A-Z0-9_]{1,24})$/.exec(name);
      if (!match || !isRepo(match[1]) || typeof revision !== 'string' || !revisionPattern.test(revision)) {
        throw catalogProblem(400, 'CATALOG_NAME', 'Hugging Face 安裝須指定官方倉庫、量化及完整 commit SHA');
      }
      // 核准與派送各自從固定版本重驗，避免 tag 移動後裝入另一份權重。
      const row = await hubDetail(match[1], revision, match[2], false);
      if (!row.installable || row.pullName !== name) throw catalogProblem(409, 'CATALOG_UNVERIFIED', '固定版本與目前 registry 工件無法核對');
      return {...row, name:row.pullName};
    },
    async detail(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('請指定模型來源及名稱');
      const {provider, name, version, quantization} = input;
      if (provider === 'ollama') return ollamaDetail(name, version);
      if (provider === 'huggingface') return hubDetail(name, version, quantization);
      throw invalid('未知的模型目錄來源');
    },
    async discover(query = '', {source = 'all'} = {}) {
      const plan = makePlan(query);
      if (source !== 'all' && !sources.includes(source)) throw invalid('未知的模型目錄來源');
      const selected = source === 'all' ? sources : [source];
      const groups = await Promise.all(selected.map(async provider => {
        try {
          if (offline) {
            const models = provider === 'ollama' ? offlineRows(plan.input).map(row => ollamaModel(row, versionsFor(row.name))) : [];
            return {models, source:{provider, status:'offline', message:provider === 'ollama' ? '離線模式只顯示本機快照。' : '離線模式無 Hugging Face 索引。'}};
          }
          if (provider === 'ollama') return await searchOllama(plan);
          const models = await searchHub(plan);
          const message = 'Hub 最多取 24 筆，以模型名稱或用途標籤搜尋。' +
            (plan.filters.length ? '結果已逐筆比對所要求的語言及用途標籤。' : '') +
            (plan.light || plan.memory < Infinity || plan.maxFile < Infinity ? '索引缺少各量化檔案大小，容量需在詳情核對。' : '');
          return {models, source:{provider, status:models.length ? 'ok' : 'empty', message}};
        } catch (error) {
          return {models:[], source:{provider, status:statusFor(error), message:error.message}};
        }
      }));
      return {models:groups.flatMap(group => group.models), sources:groups.map(group => group.source)};
    },
  };
}

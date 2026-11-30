import { badMetadata, catalogProblem, checkDescriptors, configType, layerType, manifestType, maxConfig, maxManifest,
  parseObject, readBytes, sha } from './catalog-metadata.mjs';

const repoPattern = /^[a-z0-9_](?:[a-z0-9_-]{0,78}[a-z0-9_])?\/[a-z0-9_](?:[a-z0-9._-]{0,78}[a-z0-9_])?$/i;
const fileQuant = /(?:^|[._-])((?:IQ[1-4]|Q[1-8])(?:_[A-Z0-9]{1,4}){1,2}|BF16|F16|F32)(?:-\d+-of-\d+)?\.gguf$/i;
const allowedLayers = new Set(['model', 'template', 'params', 'system', 'license', 'messages'].map(type => layerType + type));
const descriptorKeys = new Set(['digest', 'mediaType', 'size']);
const manifestKeys = new Set(['schemaVersion', 'mediaType', 'config', 'layers']);
const minimumClient = '0.19.0';

function selectedFile(files, requested) {
  if (!Array.isArray(files) || !files.length || files.length > 4096) return null;
  const candidates = [];
  for (const file of files) {
    const filename = file?.rfilename ?? file?.name;
    const match = typeof filename === 'string' && filename.length <= 512 && fileQuant.exec(filename);
    if (match) candidates.push({ file, filename, quantization: match[1].toUpperCase() });
  }
  const quants = new Set(candidates.map(candidate => candidate.quantization));
  let quant;
  if (typeof requested === 'string' && requested.length > 0 && requested.length <= 24) quant = requested.toUpperCase();
  else if (requested == null || requested === '') {
    if (quants.has('Q4_K_M')) quant = 'Q4_K_M';
    else if (quants.size === 1) quant = quants.values().next().value;
  }
  const matches = candidates.filter(row => row.quantization === quant);
  if (matches.length !== 1) return null;
  const { file, filename, quantization } = matches[0];
  if (!/^[a-z0-9_][\w.-]{0,239}\.gguf$/i.test(filename) || filename.includes('..') ||
      /(?:^|[._-])(?:mmproj|projector|adapter|lora|imatrix|mtp|draft)(?:[._-]|$)|-\d+-of-\d+\.gguf$/i.test(filename) ||
      (file.rfilename != null && file.name != null && file.rfilename !== file.name) ||
      (file.quantization != null && (typeof file.quantization !== 'string' || file.quantization.toUpperCase() !== quantization)) ||
      typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.size) || file.size <= 0) return null;
  const sameContent = files.filter(other => other?.sha256 === file.sha256);
  if (sameContent.some(other => other.size !== file.size)) return null;
  return { ...matches[0], checkFilename: sameContent.length > 1 };
}

function minimumVersion(declared) {
  if (declared === undefined || declared === '') return minimumClient;
  if (typeof declared !== 'string' || !/^v?(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(declared)) return null;
  const version = declared.replace(/^v/, '');
  const [major, minor] = version.split('.').map(Number);
  return major > 0 || minor >= 19 ? version : minimumClient;
}

export async function verifyHfOllama({ repo, revision, files, quantization, gated,
  private: isPrivate, disabled, fetchImpl = globalThis.fetch } = {}) {
  if (gated !== false || isPrivate !== false || disabled !== false ||
      typeof repo !== 'string' || !repoPattern.test(repo) || /--|\.\.|\.git(?:\/|$)/i.test(repo) ||
      typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision)) return null;
  const selected = selectedFile(files, quantization);
  if (!selected) return null;
  const { file, filename } = selected;
  const base = 'https://huggingface.co/v2/' + repo;
  const signal = AbortSignal.timeout(8000);
  function connectionError(error) {
    if (signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return catalogProblem(504, 'CATALOG_TIMEOUT', 'Hugging Face 的 Ollama registry 查詢逾時，可稍後重試');
    }
    return catalogProblem(503, 'CATALOG_OFFLINE', '無法連線或讀完 Hugging Face 的 Ollama registry 回應，可稍後重試');
  }

  async function metadata(path, accepted, limit) {
    const url = base + path;
    let response;
    try {
      response = await fetchImpl(url, { method: 'GET', redirect: 'manual', credentials: 'omit',
        headers: { Accept: accepted.join(', ') }, cache: 'no-store', signal });
    } catch (error) { throw connectionError(error); }
    const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (response.status !== 200 || !accepted.includes(type) || response.redirected || (response.url && response.url !== url)) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 429) throw catalogProblem(429, 'CATALOG_RATE_LIMIT', 'Hugging Face 的 Ollama registry 暫時限制查詢次數，可稍後重試');
      if (response.status === 408 || response.status === 504) throw catalogProblem(504, 'CATALOG_TIMEOUT', 'Hugging Face 的 Ollama registry 查詢逾時，可稍後重試');
      if (response.status === 401 || response.status === 403) throw catalogProblem(403, 'CATALOG_ACCESS', 'Hugging Face 的 Ollama registry 拒絕匿名查詢');
      if (response.status >= 400 && response.status !== 404) throw catalogProblem(502, 'CATALOG_UPSTREAM', 'Hugging Face 的 Ollama registry 回覆服務錯誤，可稍後重試');
      throw badMetadata('Hugging Face 的 Ollama registry 未提供可核對的中繼資料');
    }
    let bytes;
    try { bytes = await readBytes(response, limit); }
    catch (error) {
      if (error?.code === 'CATALOG_METADATA') throw error;
      throw connectionError(error);
    }
    return { bytes, advertised: response.headers.get('docker-content-digest') };
  }

  try {
    const fetched = await metadata('/manifests/' + selected.quantization, [manifestType, 'application/json'], maxManifest);
    const digest = sha(fetched.bytes);
    if (fetched.advertised !== null && fetched.advertised !== 'sha256:' + digest) return null;
    const manifest = parseObject(fetched.bytes);
    const size = checkDescriptors(manifest);
    const descriptors = [manifest.config, ...manifest.layers];
    // 只核對單一權重，禁止外部 URL、額外投影器或其他需要第二份權重的組合。
    if (Object.keys(manifest).some(key => !manifestKeys.has(key)) ||
        descriptors.some(item => Object.keys(item).some(key => !descriptorKeys.has(key))) ||
        manifest.layers.some(item => !allowedLayers.has(item.mediaType))) return null;
    const models = manifest.layers.filter(item => item.mediaType === layerType + 'model');
    if (models.length !== 1 || models[0].digest !== 'sha256:' + file.sha256 || models[0].size !== file.size) return null;
    // 不同量化名稱可能共用同一 LFS 物件；用完整檔名再核對一次，避免選錯別名。
    if (selected.checkFilename) {
      const named = await metadata('/manifests/' + filename, [manifestType, 'application/json'], maxManifest);
      if (sha(named.bytes) !== digest || (named.advertised !== null && named.advertised !== 'sha256:' + digest)) return null;
    }

    const descriptor = manifest.config;
    const configResult = await metadata('/blobs/' + descriptor.digest,
      ['application/octet-stream', 'application/json', configType], Math.min(descriptor.size, maxConfig));
    if (configResult.bytes.length !== descriptor.size || 'sha256:' + sha(configResult.bytes) !== descriptor.digest ||
        (configResult.advertised !== null && configResult.advertised !== descriptor.digest)) return null;
    const config = parseObject(configResult.bytes);
    const minimum = minimumVersion(config.requires);
    // Ollama 的 Go JSON 解碼亦接受欄位大小寫變體；拒絕影響實際執行但可能逃過此處判讀的變體。
    if (!minimum || Object.keys(config).some(key => key !== key.toLowerCase()) ||
        config.model_format !== 'gguf' || config.remote_model || config.remote_host ||
        (config.config?.format !== undefined && config.config.format !== 'gguf') ||
        (config.file_type !== undefined && config.file_type !== 'unknown' &&
         (typeof config.file_type !== 'string' || config.file_type.toUpperCase() !== selected.quantization))) return null;
    if (config.rootfs !== undefined && (config.rootfs?.type !== 'layers' || !Array.isArray(config.rootfs.diff_ids) ||
        config.rootfs.diff_ids.length !== manifest.layers.length ||
        manifest.layers.some((layer, i) => layer.digest !== config.rootfs.diff_ids[i]))) return null;
    return { pullName: 'hf.co/' + repo + ':' + selected.quantization, revision, filename, quantization: selected.quantization,
      digest, size, format: 'gguf', minimumVersion: minimum, approvedLayers: descriptors.map(({digest, size}) => ({digest, size})) };
  } catch (error) {
    if (error?.code === 'CATALOG_METADATA') return null;
    throw error;
  }
}

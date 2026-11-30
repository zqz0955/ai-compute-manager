import { createHash } from 'node:crypto';

export const catalogProblem = (status, code, message) => Object.assign(new Error(message), {status, code});
export const badMetadata = message => catalogProblem(502, 'CATALOG_METADATA', message);
export const manifestType = 'application/vnd.docker.distribution.manifest.v2+json';
export const configType = 'application/vnd.docker.container.image.v1+json';
export const layerType = 'application/vnd.ollama.image.';
export const maxManifest = 64 * 1024;
export const maxConfig = 16 * 1024;
export const digestPattern = /^sha256:[a-f0-9]{64}$/;
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export async function readBytes(response, limit) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw badMetadata('官方中繼資料無法讀取，HTTP ' + response.status);
  }
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    await response.body.cancel();
    throw badMetadata('官方中繼資料超過大小上限');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw badMetadata('官方中繼資料超過大小上限');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function parseObject(bytes) {
  let object;
  try { object = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw badMetadata('官方中繼資料並非有效 UTF-8 JSON'); }
  if (!object || Array.isArray(object) || typeof object !== 'object') throw badMetadata('官方中繼資料缺少物件');
  return object;
}

export function checkDescriptors(manifest) {
  if (manifest.schemaVersion !== 2 || manifest.mediaType !== manifestType || 'manifests' in manifest ||
      manifest.config?.mediaType !== configType || !Array.isArray(manifest.layers) ||
      !manifest.layers.length || manifest.layers.length > 128 || manifest.config.size > maxConfig) {
    throw badMetadata('此目錄只支援含小型設定檔的單一 Ollama 模型 manifest');
  }
  let total = 0;
  const used = new Set();
  for (const item of [manifest.config, ...manifest.layers]) {
    if (!item || typeof item.mediaType !== 'string' || typeof item.digest !== 'string' || !digestPattern.test(item.digest) ||
        !Number.isSafeInteger(item.size) || item.size <= 0 || used.has(item.digest) ||
        'urls' in item || 'url' in item || 'data' in item ||
        (item.name !== undefined && (typeof item.name !== 'string' ||
          !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(item.name) || item.name.includes('..'))) ||
        // 舊版 from 可能記錄發布者的本機檔案路徑，只讀取 registry 的 digest，不使用該路徑。
        (item.from !== undefined && (typeof item.from !== 'string' || item.from.length > 512 ||
          /[:\\@?#\x00-\x1f]|\.\.|^\/\//.test(item.from)))) {
      throw badMetadata('官方 manifest 的內容位置、SHA-256 或位元組數無法核對');
    }
    used.add(item.digest);
    total += item.size;
  }
  if (!Number.isSafeInteger(total)) throw badMetadata('模型大小無法精確表示');
  return total;
}

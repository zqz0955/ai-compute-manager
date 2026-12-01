import {fail} from './api-error.mjs';

export const transportError = (code, message) => Object.assign(new Error(message), { code });
const invalid = () => transportError('OLLAMA_RESPONSE', 'Ollama 串流格式錯誤');

export function jsonStream(onFrame, maxBytes) {
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let total = 0, headerBytes = 0, pendingBytes = 0;
  let pending = [], status = null, body = false, terminalError, operationDone = false, opaqueErrorBody = false;

  function completeLine() {
    let bytes = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    if (bytes.at(-1) === 13) bytes = bytes.subarray(0, -1);
    if (!body) {
      headerBytes += bytes.length + 2;
      if (headerBytes > 16384) throw invalid();
      if (status === null) {
        const match = /^HTTP\/1\.[01] (\d{3})(?:[ \t].*)?$/.exec(bytes.toString('latin1'));
        if (!match) throw invalid();
        status = Number(match[1]);
        if (status < 100 || status === 101 || status > 599) throw invalid();
      } else if (!bytes.length) {
        body = status >= 200;
        if (!body) status = null;
      }
      return;
    }
    if (!bytes.length) return;
    if (terminalError || operationDone) throw invalid();
    let value;
    try { value = JSON.parse(utf8.decode(bytes)); } catch { if (status === 200) throw invalid(); }
    if (typeof value?.error === 'string' && value.error.trim()) {
      terminalError = status === 200 ? transportError('OLLAMA_UPSTREAM', 'Ollama 回報串流操作失敗') :
        transportError('OLLAMA_HTTP', 'Ollama HTTP ' + status);
      return;
    }
    if (status !== 200) { opaqueErrorBody = true; return; }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.hasOwn(value, 'error')) throw invalid();
    operationDone = onFrame(value) === true;
  }
  return {
    write(chunk) {
      total += chunk.length;
      if (total > maxBytes) throw transportError('SSH_OUTPUT_LIMIT', '遠端回應超出大小限制');
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
        pendingBytes += part.length;
        if (pendingBytes > 65536) throw transportError('SSH_OUTPUT_LIMIT', '遠端單行超出大小限制');
        if (part.length) pending.push(part);
        if (newline < 0) break;
        completeLine();
        start = newline + 1;
      }
    },
    finish() {
      if (pendingBytes) completeLine();
      if (!body) throw invalid();
      if (terminalError) {
        // 只有明確終止錯誤之後乾淨 EOF、curl 正常退出，才足以解除不確定狀態。
        if (!opaqueErrorBody) terminalError.upstreamTerminated = true;
        throw terminalError;
      }
      if (status !== 200) throw transportError('OLLAMA_HTTP', 'Ollama HTTP ' + status);
    },
  };
}

export function generationFrames(model, { onChunk, onActivity, onUpstreamEnd }) {
  const answer = [], thinking = [];
  let terminal, active = false;
  return {
    get ended() { return Boolean(terminal); },
    accept(frame) {
      if (terminal || typeof frame.done !== 'boolean') throw invalid();
      if (frame.model !== model) throw transportError('OLLAMA_MODEL_MISMATCH', 'Ollama 串流模型與請求不符');
      if ((frame.response !== undefined && typeof frame.response !== 'string') ||
          (frame.thinking !== undefined && typeof frame.thinking !== 'string')) throw invalid();
      if (frame.done) terminal = frame;
      if (!active) { active = true; onActivity?.(); }
      if (frame.thinking) thinking.push(frame.thinking);
      if (frame.response) { answer.push(frame.response); onChunk(frame.response); }
      if (terminal) onUpstreamEnd?.();
      return frame.done;
    },
    result(gpuContext) {
      if (!terminal) throw transportError('OLLAMA_INCOMPLETE', 'Ollama 串流缺少完成旗標');
      if (gpuContext !== undefined) {
        const stats = terminal.acm_gpu;
        // 缺欄位或字串數字不能當成實機證據，維持呼叫端的清場保留。
        if (stats?.engineGroupExited !== true || stats.emptyBeforeStop !== true || stats.context !== gpuContext ||
            ![stats.samples, stats.offloadedLayers, stats.totalLayers, stats.maxSizeVram]
              .every(value => Number.isSafeInteger(value) && value > 0) || stats.offloadedLayers > stats.totalLayers) {
          throw fail('UPSTREAM_RESOURCE_UNKNOWN');
        }
      }
      return { ...terminal, response: answer.join(''), thinking: thinking.join('') };
    },
  };
}

const pullStatuses = new Set(['pulling manifest', 'verifying sha256 digest', 'writing manifest', 'removing unused layers', 'success']);
export function pullProgress(frame) {
  if (typeof frame.status !== 'string') throw invalid();
  const status = frame.status;
  if (pullStatuses.has(status)) {
    if (['digest', 'total', 'completed'].some(key => Object.hasOwn(frame, key))) throw invalid();
    return { status };
  }
  const layer = /^pulling ([a-f0-9]{12})$/.exec(status);
  const aggregate = status === 'pulling model';
  // 忽略新版額外訊息，避免把上游帶入的路徑、網址或任意文字送到瀏覽器。
  if (!layer && !aggregate) {
    if (['digest', 'total', 'completed'].some(key => Object.hasOwn(frame, key))) throw invalid();
    return null;
  }
  if (aggregate ? frame.digest !== 'sha256:model' :
      typeof frame.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(frame.digest) ||
      !frame.digest.slice(7).startsWith(layer[1])) throw invalid();
  const { total, completed } = frame;
  if ((total !== undefined && (!Number.isSafeInteger(total) || total < 0)) ||
      (completed !== undefined && (!Number.isSafeInteger(completed) || completed < 0 || total === undefined || completed > total))) {
    throw invalid();
  }
  return { status, ...(!aggregate ? { digest: frame.digest } : {}),
    ...(total !== undefined ? { total } : {}), ...(completed !== undefined ? { completed } : {}) };
}

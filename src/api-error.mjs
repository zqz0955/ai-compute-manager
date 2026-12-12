const errors = {
  BAD_REQUEST:[400,'請求格式不符'], CONTEXT_LIMIT:[400,'請求超出模型 Context 上限'],
  UNAUTHENTICATED:[401,'需要有效的 API Token'], SCOPE_REQUIRED:[403,'Token 權限不足'],
  ORIGIN_DENIED:[403,'只接受 IPv4 本機同源請求'], INFERENCE_DISABLED:[403,'推論尚未取得資格'],
  CHAT_BASE_URL:[404,'Chat Completions 路徑重複。請從 API 中心複製以 /v1 結尾的 Base URL'],
  NOT_FOUND:[404,'查無接口或工作'], MODEL_UNAVAILABLE:[404,'查無已啟用的模型'],
  METHOD_NOT_ALLOWED:[405,'此接口不接受指定方法'], CONTENT_TYPE:[415,'需要 UTF-8 JSON'],
  BODY_LIMIT:[413,'請求內容超出上限'],
  TRANSFER_ENCODING_UNSUPPORTED:[400,'此路由不支援指定的 HTTP 傳輸編碼'],
  CONTENT_ENCODING_UNSUPPORTED:[415,'請使用未壓縮的 JSON 內容'],
  EXPECT_UNSUPPORTED:[417,'此路由不支援 Expect: 100-continue'],
  OUTPUT_LIMIT:[400,'輸出 Token 超過上限'],
  CONTEXT_UNSUPPORTED:[400,'不支援所要求的 Context 設定'],
  RATE_LIMIT:[429,'超出請求頻率上限'],
  BUSY:[429,'並行作業達上限'], QUEUE_FULL:[429,'工作佇列已滿'], CONFLICT:[409,'工作狀態不允許此操作'],
  REQUEST_CONFLICT:[409,'相同請求識別綁定不同內容'], WORKER_UNAVAILABLE:[503,'沒有合格的執行節點'],
  REQUEST_ALREADY_ACCEPTED:[409,'此請求識別已受理，請使用相同 Idempotency-Key 查詢 /v1/acm-request'],
  API_KEY_LIMIT:[409,'API Key 數量已達上限'],
  TOKEN_REGISTRY_UNAVAILABLE:[503,'Token 登錄或安裝設定需要重新驗證'],
  READ_TIMEOUT:[504,'等待工作超過上限，請查詢已建立的工作'],
  JOB_FAILED:[502,'工作未完成，請查詢工作狀態'], RESPONSE_LIMIT:[502,'回應內容超出上限'],
  JOB_CANCELLED:[409,'工作已取消'], JOB_INTERRUPTED:[503,'工作狀態仍待核對，請查詢原工作'],
  STREAM_MISMATCH:[502,'暫定串流與已核對終態不一致'], CLIENT_DISCONNECTED:[499,'客戶端已中斷等待'],
  TELEMETRY_REJECTED:[400,'遙測格式或驗證不符'], TELEMETRY_SCOPE_DENIED:[403,'遙測身分不符'],
  TELEMETRY_BUSY:[429,'遙測接收暫時無法使用'],
  PERSONAL_RELAY_UNAVAILABLE:[503,'SSH 私人轉送無法建立或已中斷'],
  PERSONAL_RELAY_CLEANUP:[503,'SSH 私人轉送的暫存目錄待核對'],
  PERSONAL_SITE_UNAVAILABLE:[503,'個人設備設定未通過核對'],
  LINUX_PERSONAL_CUTOVER_REQUIRED:[503,'Linux 控制器可監控設備，個人推論須完成原站點交接核對'],
  DISPATCH_AUTHORITY_REQUIRED:[503,'此站點只能監控，請核對設備端派送身分與已授權世代'],
  SITE_FILE_MISSING:[503,'找不到已設定的站點、SSH 信任檔或身分檔'],
  SITE_FILE_PERMISSIONS:[503,'請核對站點目錄與 SSH 檔案的私有存取權限'],
  PERSONAL_PENDING_HOLD:[409,'上次個人工作終態待核對'],
  PERSONAL_INTERRUPTED:[503,'個人工作中途結束，需核對設備'],
  PERSONAL_STORAGE_INVALID:[503,'個人工作資料未通過核對'],
  FORMAL_STATE_CHANGED:[409,'正式工作資料已變更，個人派送等待核對'],
  FORMAL_RESOURCE_HOLD:[409,'既有受控資源占用待核對'],
  FORMAL_STATE_NEEDS_CHECK:[409,'偵測到可能使用同一資源的服務'],
  SSH_TRUST_CHANGED:[503,'SSH 主機信任設定已變更'],
  SSH_OR_OLLAMA_UNAVAILABLE:[503,'SSH 或 Ollama 無法取得回應'],
  OLLAMA_OFFLINE:[503,'Ollama 未回應'],
  UPSTREAM_BUSY_OR_UNVERIFIED:[409,'設備正忙或無法核對可用資源'],
  GPU_OFFLOAD_UNVERIFIED:[503,'個人 GPU 尚未取得本次 offload 或容量證據'],
  GPU_ASSET_HOLD:[503,'獨立 GPU 引擎或模型資產需核對'],
  GPU_POOL_UNKNOWN:[503,'無法核對本機 GPU 閒置頁數，可選 CPU 或 Auto'],
  GPU_POOL_COLD:[409,'GPU 閒置頁不足，這次工作請選 CPU 或 Auto'],
  CAPACITY_UNKNOWN:[503,'目前無法核對設備可用記憶體'],
  CAPACITY_UNAVAILABLE:[409,'設備可用記憶體不足，或超出已驗證的模型參數範圍'],
  MODEL_CHAT_UNVERIFIED:[409,'Ollama 尚未回報該模型支援文字聊天'],
  UPSTREAM_MODEL_CHANGED:[409,'已安裝模型摘要變更或尚未核對'],
  UPSTREAM_TIMEOUT:[504,'等待 Ollama 回應逾時'],
  UPSTREAM_RESOURCE_UNKNOWN:[503,'Ollama 終態或卸載需人工核對'],
  OLLAMA_MODEL_MISMATCH:[502,'Ollama 回應的模型與選擇不符'],
  OLLAMA_INCOMPLETE:[502,'Ollama 連線缺少完成旗標'],
  OLLAMA_RESPONSE:[502,'Ollama 回應格式不符'],
  CATALOG_UNAVAILABLE:[502,'目前無法核對官方模型目錄'],
  MODEL_LIBRARY_UNAVAILABLE:[503,'私人模型庫未啟用或需要核對'],
  MODEL_LIBRARY_FULL:[409,'私人模型庫已達容量或保留空間上限'],
  MODEL_DOWNLOAD_CHANGED:[409,'官方模型內容或容量與已確認的下載計畫不符'],
  MANAGED_MODELS_UNAVAILABLE:[503,'設備私人模型庫未啟用或需要維護核對'],
  DEVICE_MODEL_CONFLICT:[409,'設備模型的摘要、格式或名稱不符'],
  MODEL_INSTALL_COMMITTED:[409,'設備已開始最終核對，這次安裝已無法取消'],
  MODEL_LAYER_MISMATCH:[502,'模型層大小或 SHA-256 不符'],
  OLLAMA_UPSTREAM:[502,'Ollama 回報推論失敗'],
  OLLAMA_HTTP:[502,'Ollama HTTP 請求失敗'],
  SSH_OUTPUT_LIMIT:[502,'SSH 回應超出限制'],
  STORAGE_UNAVAILABLE:[503,'工作資料目前沒有通過核對'], INTERNAL:[500,'作業失敗']
};

const detailNumbers=['limitBytes','receivedBytes','maxMessages','contextTokens','maxContextTokens','estimatedInputTokens',
  'requestedOutputTokens','maxOutputTokens','availableInputTokens'];
const detailReasons=['content_length','received_bytes','transfer_encoding','message_size','message_count','utf8_context_estimate','device_budget'];

export function realInferenceDisabled() {
  return Object.assign(new Error('此模式鎖定真實 CPU 與 GPU 推論。'), { code: 'INFERENCE_DISABLED', status: 403 });
}

export function fail(code,details) {
  const known=Object.hasOwn(errors,code)?code:'INTERNAL';
  const [status,message]=errors[known];
  const safe={};
  if(details&&typeof details==='object'){
    if(detailReasons.includes(details.reason)) safe.reason=details.reason;
    for(const key of detailNumbers) if(Number.isSafeInteger(details[key])&&details[key]>=0) safe[key]=details[key];
  }
  return Object.assign(Error(message),{status,code:known,...(Object.keys(safe).length?{details:safe}:{})});
}

export function publicError(cause) {
  if (['TimeoutError','AbortError'].includes(cause?.name)) return fail('READ_TIMEOUT');
  if (Object.hasOwn(errors,cause?.code) && cause.status===errors[cause.code][0]) return fail(cause.code,cause.details);
  const aliases={
    JOB_NOT_FOUND:'NOT_FOUND', REQUEST_ID_CONFLICT:'REQUEST_CONFLICT',
    IDEMPOTENCY_CONFLICT:'REQUEST_CONFLICT', NODE_UNAVAILABLE:'WORKER_UNAVAILABLE',
    JOB_NOT_CANCELLABLE:'CONFLICT', MODEL_NOT_FOUND:'MODEL_UNAVAILABLE', INVALID_REQUEST:'BAD_REQUEST',
    MODEL_LIMIT_EXCEEDED:'CONTEXT_LIMIT', MODEL_UNAVAILABLE:'WORKER_UNAVAILABLE', CONTROLLER_BUSY:'CONFLICT',
    DURABLE_STATE_INVALID:'STORAGE_UNAVAILABLE', STORAGE_UNSAFE:'STORAGE_UNAVAILABLE',
    STORAGE_FORMAT_UNSUPPORTED:'STORAGE_UNAVAILABLE', CONTROLLER_CLOSED:'STORAGE_UNAVAILABLE'
  };
  const code=Object.hasOwn(aliases,cause?.code)?aliases[cause.code]:cause?.code;
  return fail(Object.hasOwn(errors,code)?code:'INTERNAL');
}

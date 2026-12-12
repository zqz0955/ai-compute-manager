# 本機 API

V2 個人模式使用啟動畫面或 API 管理頁顯示的 Base URL。已接入的站點提供真實 `GET /v1/models` 與 `POST /v1/chat/completions`，使用專用 API Key 及 `device/model` 或 `auto/model` 識別。回應標頭包含 `X-ACM-Device`、`X-ACM-Processor` 及 `X-ACM-Job-Id`。[個人 API 契約與範例](V2-OPERATIONS.md#openai-相容-api)

`LEGACY_KERNEL_BOUNDED_CPU_V1` 僅供固定隔離准入工具使用，沒有新增公開 API 或一般安裝模式。模型 scope 不授予該資格。模式、終態、記憶體證據、R1 release 和產品提交均須同次綁定；不完整／事件異常時保持持久 HOLD。原 R1 精確模式與只讀拒絕不變。

一般管理服務預設使用 IPv4 loopback 的 8787，手動個人安裝預設 8793，`first-run` 使用動態埠。以 Authorization Bearer 傳送本機配發的憑證。禁止跟隨轉址、把憑證放進網址或傳給其他來源。[OpenAPI](openapi.json)

## 個人 API Key

自 2.1 起，用量以 schema 4 和工作一起提交。API Key 的即時權限、輪替與撤銷仍由已核對的憑證登錄決定。

工作區擁有者可透過 `/acm/v2/api-keys` 建立和查詢 Key，以 `/{id}/rotate` 和 `/{id}/revoke` 輪替或撤銷。此介面須具 `personal:read` 與 `personal:stop`。Key 可別授權 `models`（列出模型）與 `chat`（Chat Completions 和自有工作的取消）。舊 `personal:run` 專用憑證對應兩種權限，建立時間及遮蔽尾碼可能缺資料。

`GET /v1/acm-connection` 使用專用 Key，驗證有效性、可用權限及目前是否有合格推論設備，無模型載入。請求總數計入已授權且完成核對的模型清單、連線測試與已受理聊天。完成後記錄成功或失敗，以及引擎實際回報的輸入與輸出 token。用量按 Key 識別累積，輪替保留歷史。工作區登入憑證不列入統計。登錄保留最近的撤銷用量，累計明細滿 256 筆會先移除最早的撤銷明細，撤銷記錄仍有效。

## SDK Base URL 與容量查詢

請在 API 中心複製目前連線的 Base URL。它包含私人入口使用的主機、埠及 `/v1`，例如預設桌面轉送的 `http://127.0.0.1:8793/v1`。SDK 會附加 `/chat/completions`。直接以 HTTP 呼叫時使用 `POST /v1/chat/completions`。路段重複會得到 `404 CHAT_BASE_URL`，ACM 會在讀取訊息之前拒絕請求。對正確端點使用其他方法會回傳 `405`。

`GET /v1/models` 的 `acm_limits` 提供傳輸位元組、訊息原文字節及訊息數限制，以及保守 Context 估算參數。個別模型的 `acm_context` 與 `acm_max_output` 描述目前合格的資源預算。客戶端可用兩者在送出前判定整份資料是否可容納，實際派送仍重新核對設備。請保留原始訊息，依預算明確回報不足。

當模型回傳 `acm_gpu` 時，請先檢查 `available`。可用時，`maxContext` 與 `maxOutput` 同時反映該設備的站點設定、模型容量與個人 GPU 實測上限。不可用時這兩欄為 `null`，原因在 `reason`。GPU 工作須具備本次 Context 的 offload、駐留用量及卸載退出紀錄，控制器才會回報成功。

When a model includes `acm_gpu`, check `available` before using its budgets. The reported limits combine site settings, model capacity and the device's qualified GPU limits. An unavailable GPU reports null budgets and a reason. GPU completion requires evidence of offloaded layers, GPU residency, the requested context, model unload and engine exit.

## 個人 Chat Completions 請求預算

2.2 審查版的 `GET /v1/models` 提供 `acm_extensions` 和 `acm_readiness`。後者與連線測試均回報 `inferenceReady` 及 `inferenceReason`。只有讀模型權限的 Key 可以取得清單，但不能啟動聊天。預檢需要聊天權限。它使用下列相同的傳輸、輸入和容量檢查。

個人 `POST /v1/chat/completions` 及 `POST /v1/acm-preflight` 接受至 256 KiB 原始 UTF-8 JSON，可使用固定 Content-Length 或單一 HTTP/1.1 chunked，並在基本驗證後接受 Expect: 100-continue。其餘路由保留 64 KiB 及原傳輸限制。壓縮內容、衝突的 framing 資訊及不支援的傳輸編碼會被拒絕。每次最多 64 則訊息，內容合計至 128 KiB。個人 CPU 路徑的設定上限為 32,768 Context 與 4,096 輸出。實際額度依設備設定、模型 metadata、目前可用記憶體及訊息長度決定。工作區每則訊息上限為 32 KiB。

使用 `processor: "auto"` 會分別評估 CPU 與 GPU 的預算，優先保留已完成的多輪內容。明確指定的 Context 或輸出上限必須完整被設備接受，超出設備預算回報 `409 CAPACITY_UNAVAILABLE`。單次生成的保存回應另受位元組上限保護。Linux NX 個人 GPU 只提供有獨立資格的模型、權限與資產組合。 [個人 GPU 操作](V2-LINUX-CONTROLLER.md#nx-個人-gpu)

`413 BODY_LIMIT` 附 `details.reason` 以及適用的 `limitBytes`、`receivedBytes` 或 `maxMessages`。固定長度的 receivedBytes 來自 Content-Length，chunked 則為收到的資料量。`400 CONTEXT_LIMIT` 回傳估算輸入、選定 Context、預留輸出及可用輸入預算。估算以 UTF-8 位元組和額外模板餘裕計算，實際 token 用量由 Ollama 終態回報。ACM API 拒絕整份超限請求，並要求 Ollama 停用自動截斷及 Context shifting。使用較小批次或較高且合格的 Context 再送出。

稽核只記 request ID、固定路由、狀態及數值分類。客戶端應保留 request ID 與診斷欄，避免在共用紀錄保存明文 Key 或分析內容。

## 預檢與斷線後查詢

兩個擴充端點都限個人模式的聊天權限。預檢與查詢不增加 Key 用量，仍遵守認證與請求頻率上限。

1. `POST /v1/acm-preflight` 傳送與實際聊天相同的 JSON。傳回當下選定的 `model`、`device`、`processor`、`context`、`max_tokens` 及依 UTF-8 位元組估計的 `estimated_input_tokens` 與 `remaining_input_tokens`。`reserved: false` 表示未建立工作，真正送出時會重新判斷。
2. 每個獨立聊天請求先產生一個不可猜測、不含個資的識別，例如 UUID，並保留至結果確認。將其置於選用的 `Idempotency-Key` 標頭。接受 1～96 個 ASCII 字元，首字元為英數，其餘可含 `.`、`_`、`:` 和 `-`。未帶標頭時，每次送出都可成為新工作。
3. 在同一個人資料庫與同一個邏輯 Key 下，已受理的識別再次送出會得到 `409 REQUEST_ALREADY_ACCEPTED`、原 `X-ACM-Job-Id` 及 `X-Should-Retry: false`。改變模型或內容仍會被拒絕。這項保護涵蓋受理後的失敗及取消。格式與容量檢查尚未受理的請求不會佔用識別。
4. 斷線後，用同一個 Key 和同一標頭 `GET /v1/acm-request`。回應含工作 ID、設備、模型、狀態、錯誤和可取得的用量，不保存 API 問答原文，也無法補發遺失的串流文字。404 僅表示本次查無收據。請等待或以**相同**識別重送，勿直接換新識別。輪替可保留原邏輯 Key，撤銷後不可查。更換資料庫、憑證身分或退回舊版時必須另行核對。

[Python 用法與支援範圍](V2.2-REVIEW.md#python-client)

## 工作區歷史

以登入憑證的 `personal:read` 存取 `GET /acm/v2/threads`、`GET /acm/v2/comparisons`、`GET /acm/v2/tasks`。各回傳同名陣列，最新在前，每次至多 100 筆。將回傳的 `before` 當作下一頁唯一查詢參數。值為 null 時已讀完。工作摘要不含問答原文。工作區效能彙整以最新 100 筆為範圍。

## 受控管理與模擬的權限及路由

| 方法與路由 | Scope | 行為 |
|---|---|---|
| GET /acm/v1/health | manage:read | 服務狀態與來源 |
| GET /acm/v1/nodes | manage:read | 節點、資源與時間 |
| GET /acm/v1/nodes/{id} | manage:read | 節點細節及資料可用性 |
| GET /acm/v1/nodes/{id}/models | manage:read | 固定節點模型清單 |
| GET /acm/v1/nodes/{id}/resident | manage:read | 新鮮駐留清單 |
| GET /acm/v1/history | manage:read | 合格採樣按 nodeId、from、to、limit 篩選 |
| GET /acm/v1/tasks | manage:read | 本機近期或已匯入的工作摘要 |
| GET /acm/v1/duals | manage:read | 已匯入的雙模型摘要 |
| GET /acm/v1/dashboard | manage:read | 模式、節點、工作、資格、鎖及稽核摘要 |
| GET /acm/v1/dashboard/history?nodeId=… | manage:read | 指定節點近期採樣 |
| GET /v1/models | models:run | 模擬模式下符合排程資格的模型。唯讀模式回傳空清單 |
| POST /v1/chat/completions | models:run | 模擬 Chat JSON 或 SSE |
| POST /v1/completions | models:run | 模擬 Completion JSON 或 SSE |
| POST /acm/v1/jobs | models:run | 建立模擬工作並回傳 202 |
| GET /acm/v1/jobs/{id} | models:run 或 manage:read | 工作擁有者取回輸出。管理讀取只有摘要 |
| POST /acm/v1/jobs/{id}/cancel | models:run | 只有工作擁有者可取消 |

既有八個管理讀取路由保留 requestId、data、error 的回應框架。來源明示 SIMULATION、CONFIGURED_ONLY、WINDOWS_LOCAL、JETSON_AGENT 或 V06_V07_BRIDGE。總覽可另以 OBSERVED 或 MIXED 彙整新鮮觀測。jobs/duals 的 coverage 為 LOCAL_RECENT 或 LOCAL_AND_ARCHIVED。V1 使用自己的資料來源，V0.7 bridge 的 sourceStatus、historySource 及 LATEST_UPSTREAM_PAGE 不適用。legacy 兩個工作清單皆為快照，不提供跨頁 before。

## 受控工作與模擬推論請求

Chat 接受 model、messages、max_tokens 或 max_completion_tokens、stream、stream_options。messages 為 1–32 筆，角色限 system、user、assistant，最後一筆為 user。各內容必須是非空字串。Completion 使用 prompt。stream_options 只接受 include_usage 布林值，且 stream 必須為 true。未知欄位回 400。

非同步 jobs 接受 model、input、max_tokens 與 priority（−10 到 10，同優先級依入列順序）。Idempotency-Key 的有效範圍是該客戶端，鍵最多 96 個 ASCII 字元。重送同一鍵且內容一致會回同一份工作，變更內容回 409。同步等待超時後，使用 X-ACM-Job-Id 讀取原工作。關閉連線不等於取消。

預覽的 Context 預算按 UTF-8 內容與序列化開銷保守限制，max_tokens 也受模型規格約束。同步回應包含 usage、choices、finish_reason 及 acm_source。SSE 在工作期間即時傳出 acm_provisional 片段。等簽章終態及資源證據提交後才送出 finish_reason、可選正式用量及 [DONE]。中途拒絕或終態不明回 SSE error 並結束。客戶端應把未完成片段當成預覽，依工作識別查詢最終狀態。一般服務仍只有合成可執行。

## 受控管理的狀態、限制與錯誤

- 服務入口僅接受 IPv4 loopback 與自身 Host／Origin。要求 UTF-8 JSON，HTTP header 上限 8 KiB、body 64 KiB、response 256 KiB、同步等待 90 秒。每分鐘與同時請求上限在本機運作。
- 未登入或過期使用 401。缺 scope、來源不符、推論停用使用 403。工作歸屬不符對一般工作 Token 回 404。超界回 413，頻率或並行限制回 429，工作等待超時回 504。
- API 回傳固定錯誤碼與訊息。普通錯誤格式為 {error:{code,message},requestId}，可用 X-Request-Id 對照。API 審計只保留路由模板、時間、客戶端識別碼與結果。工作鎖及復原詳情由本機維運者核對。
- 空模型清單表示取得有效的零筆結果。節點無法核對時回 503，監控缺值用 null，過期數值不以已知狀態提供。
- 登錄、設定或檔案身分漂移會拒絕回應。設定維護需先正常停止。電源、終端、模型安裝與卸載沒有公開操作路由。

[JavaScript 範例](examples/client.mjs)使用 Node 內建 HTTP。只在可信本機程序環境提供 ACM_API_TOKEN。 [Python 範例](examples/client.py)以不回顯的本機提示取得憑證。兩者目的地均固定於 IPv4 loopback。

Chat 請求與回應參考 [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)。

## 工作區雙軌與模型目錄

`GET /acm/v2/comparisons` 列出工作區的比較紀錄。`POST /acm/v2/comparisons` 接受 `title`，要求 `personal:read` 和 `personal:run`，建立各自持久化的 `left_thread` 與 `right_thread`。兩軌沿用各自的 `/acm/v2/threads/<id>/turns` 串流和工作取消 API。比較視圖限定兩台合格 CPU 設備。同一設備的排他守門仍適用。

`POST /acm/v2/model-catalog/search` 接受 `query` 和 `source`（`all`、`ollama` 或 `huggingface`）。`POST /acm/v2/model-catalog/detail` 查詢選定 `provider`、`name`、可選 `version` 和 `quantization` 的中繼資料。`POST /acm/v2/model-catalog/preflight` 接受 `device`、`model` 及適用時的 Hugging Face `revision`。這些端點要求工作區讀取權限。搜尋會聯絡所選公開來源。容量預檢只讀取模型庫資訊，無法確認實際模型磁區時回傳 null。

`/v1/models` 的 personal 模式 ID 以第一個 `/` 分隔設備及模型。模型名稱本身可包含 Ollama 命名空間。個人 API 的請求容量與模型預算契約同時適用。

`GET /acm/v2/model-library` 以 `personal:read` 回傳私人模型庫狀態。`POST` 另需 `personal:stop`，可用 `action: plan` 重新讀取官方資料，`start` 提交 `name`、`digest`、`maxBytes`、`confirmed: true`，`cancel` 以 `digest` 取消，或以 `remove`、`digest`、`confirmed: true` 移除本機副本。`202` 表示受理，完成狀態以 `GET` 的 `READY` 為準。 [私人模型庫操作](V2-MODEL-LIBRARY.md)

## 遙測發送

`GET /acm/v1/dashboard` 的 `placement` 是唯讀准入診斷，不是另一個派送入口。`kind=READ_ONLY_ADMISSION`，唯讀模式下 `status=REJECTED`、`selection=[]`；每節點 `eligible=false`，並列出 `READ_ONLY_MODE`、`OBSERVATION_NOT_EXECUTION_QUALIFICATION`、`TELEMETRY_STALE`、`TELEMETRY_UNKNOWN` 或 `NODE_OFFLINE` 等適用原因。`executionQualification=NOT_EVALUATED` 表示此視圖沒有替該節點發行執行資格。原始 source/status/freshness 同時保留。

`reservationPerformed=false`、`dispatchPerformed=false` 只表示這個診斷沒有執行資源操作，不代替既有工作／鎖查詢。在非唯讀模式，此視圖明確回 `status=NOT_EVALUATED`、`selection=null`、`evaluatedAt=null`，不推測真正 Scheduler 的選擇。實際提交仍由原 Controller、Worker 資格與持久鎖守門。

POST /acm/v1/telemetry/challenge 接受 nodeId，回傳短效 challenge。POST /acm/v1/telemetry/snapshot 接受相同 nodeId 及簽章 snapshot。需要獨立的 telemetry:publish scope、已核對節點公鑰與預期發送者。發送憑證無法查閱 Dashboard 或派送工作。詳見 [遙測指南](TELEMETRY.md)。

[Python 官方 OpenAI SDK 範例](examples/openai-client.py)使用當次隔離服務的 IPv4 loopback，停用環境代理與自動重試。真實 OpenAI SDK 與本機 API 的測試範圍另列於驗收報告。

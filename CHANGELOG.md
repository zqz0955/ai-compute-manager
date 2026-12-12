# 版本紀錄

## 2.2.0

- 私人終端可建立獨立工作區，從已核對的 SSH 主機公鑰離線建立唯讀站點。Windows 桌面操作會確認已連線的本機程序再送憑證。
- 個人 Chat Completions 可先預檢預算，也可選用請求識別查詢工作狀態並阻止重複受理。沿用 schema 4。
- 單軌、雙軌與工作歷史可翻頁。私人模型下載可在確認後接續不完整的模型層。離開 API 管理時取消顯示先前操作的完整 Key。
- 減少遙測保留上限附近的資料庫工作、閒置 SSH 連線與重複檔案檢查。只重試有條件的唯讀收尾核對，無法確認時保留 HOLD。
- 修正設備忙碌與過期狀態、異常終態用量、模型操作回條、同長改寫與續傳完整性。
- 雙軌對話保留每軌已選的設備與模型。暫時無法確認資格時停用送出，盤點恢復後可繼續原本的比較。

### English

- Set up a new loopback workspace from a private terminal. Pin SSH host keys for monitor-only enrollment. Windows local desktop controls check the connected process before sending a credential.
- Preflight personal Chat Completions, protect submissions with a caller-provided ID and retrieve job status after a disconnect. Retain known usage on unsuccessful jobs. Personal schema stays at 4.
- Page through history and resume partial private model layers where supported. Verify the entire stored layer before making it available.
- Reduce telemetry pruning and repeated path checks, combine idle sampling and inventory, and account for busy or stale devices. Only recognized interruptions of final read-only checks can trigger bounded rechecks. Unknown release evidence keeps the device on hold.
- Preserve each lane’s device and model when inventory expires during a comparison. Sending stays disabled until both selections are eligible on different devices.
- [使用與回滾 / Changes, limits and rollback](docs/V2.2-REVIEW.md)

## 2.1.0

- 分開憑證登錄與用量統計。個人資料庫 schema 4 在同一交易寫入工作與用量，保留歷史 Key 的基數。
- 合併 SSH 模型盤點，保留 10 秒採樣。個人串流以批次核對即時授權，處理長輸出、斷線及終態不符。一般服務按需載入歷史資格模組。
- Windows、Linux 均可從唯讀站點起步。Windows v4 CPU 站點須另經設備端排他交接與實機驗收。
- 容量預檢顯示私人模型庫啟動失敗的原因，保留設備已安裝的模型資訊。 [技術變更與基準量測](docs/V2-DEBT-REVIEW.md)

## 2.0.0

- Auto 分別核對 CPU 與 GPU 的容量，保留可容納的完整對話。提高可配置的 CPU 輸出額度並顯示每筆工作的實際預算。
- 搜尋核對的模型與設備可直接帶入私人下載，保留來源摘要確認及設備上的獨立安裝確認。
- 新增 NX 個人 GPU 的限時 offload、清場、權限回復及常駐資格流程。裝置 ACL 限指定設備與專用派送帳號。
- 同機 Linux 控制器在 GPU 派送前讀取驅動的閒置頁數。冷啟動或讀值缺失時，Auto 可選 CPU，手動 GPU 會顯示原因。
- 改善手機表單的輸入與觸控尺寸。

## 2.0.0-rc.7

- Linux 常駐站點可啟用設備私人模型庫。網頁下載後可選擇設備安裝、查看容量和資格、供聊天與 API 使用，亦可移除各設備的私人副本。
- 私人模型庫回報實際可用磁碟、預留空間及管理員配置的額度。合格的 CPU 設備與模型可使用較大的 Context。
- NX 個人 GPU 增加常駐站點選用入口，依已核對的模型、資產及設備權限啟用。每筆工作須核對 offload 和卸載，受控 GPU 硬性隔離資格仍維持原守門。

## 2.0.0-rc.6

- 新增私人模型庫，可核對官方模型、下載、取消、接續和移除，並能將已驗證的模型安裝到新建 Ollama 儲存體。
- 自動派送會在合格容量內選擇能保留較多完整對話的設備，畫面顯示本輪帶入組數。
- Linux 安裝工具支援 x86-64 與 ARM64。

## 2.0.0-rc.5

- 恢復 V0.4 模型目錄搜尋、容量預檢及 V2 雙模型對話。對照詳見 `docs/V2-FEATURE-HISTORY.md`。
- 個人站點從標準 Ollama `/api/show` 補取可核對的模型能力，維持原摘要及資源守門。
- 增加私人 HTTPS origin 設定，方便私人網路的反向代理轉送工作區與 API。本機維護入口維持隔離。
- 比較紀錄使用個人資料庫 schema 3。還原到僅支援 schema 2 的版本請使用升級前的冷備份。

## 2.0.0-rc.4

- 新增 Linux ARM64 工作區、釘選 SSH 唯讀接入、前景啟動流程及 systemd 安裝範本。推論交接保留守門。
- 支援由離線 Windows 個人站點備份建立新的 Linux 資料槽。保留歷史與 Key 用量，重新核發執行憑證。
- 在裝置與模型額度內自動選擇 Context 與預設輸出，顯示容量估算。明確指定的輸出額度仍完整核對。
- 正常停止先等執行中的工作提交終態，再關閉 HTTP。設備失聯時保留最後採樣並標示過期。

## 2.0.0-rc.3

- 個人 Chat Completions 區分重複 SDK 路徑、錯誤 method、傳輸上限及訊息原文上限。
- 模型清單提供整體 API 預算，供分析客戶端送出前核對。

## 2.0.0-rc.2

- 工作區新增 API 管理。線上建立、輪替與撤銷，支援名稱、效期，以及模型清單與聊天兩項權限。
- 顯示遮蔽 Key、時間與累計用量。加入不啟動模型的連線測試、Python／curl 範例及私人 SSH 客戶端步驟。
- 備份保留用量並於還原時撤銷封存的 API Key。維護工具可選擇舊版程式還原相容的舊備份。
- 恢復獨立功能頁面。設備總覽、即時監控、監控歷史、模型、工作與效能沿用實際資料，並復用 V1 共用圖表與採樣庫。
- 個人 Chat Completions 提高 JSON 傳輸上限，支援有限 chunked 與 Expect: 100-continue，明確回報傳輸與實際模型預算超限。

## 2.0.0-rc.1

- 整合 Windows 個人工作區、Jetson 真實文字對話、串流、持久歷史與 OpenAI 相容 API。
- 支援合格設備的個人自動選擇、獨立 CPU 並行、取消輸出、首段回應與模型載入時間。
- 增加分權憑證、保留原槽的程式更新、私人 SSH 轉送及冷備份復原。
- 個人 GPU 依設備與模型啟用。正式受控派送、Nano A GPU 及外網客戶端仍留在各自資格範圍。

## 1.0.0-preview.1

- 準備公開預覽：唯讀監控、模擬 API 與排程、持久工作及安裝維護。
- 真實跨主機推論與 GPU 仍未取得資格；單次 NX CPU 驗收不代表正式推論合格。

## 1.0.0-rc.2 最終實機准入候選

- 補上受保護 V0.6 來源核對、真實雙節點簽章投影與本機 Chrome 驗收工具；不更動正式服務。
- Dashboard 新增逐節點唯讀准入理由、採樣品質及空選擇集合。此視圖不改變 Controller／Worker 的資格、資源鎖或派送流程。
- 同步 P2 標準帳號、R3 隔離真實 JSON／SSE 與目前 NX 核心資格的文件，舊封包及失敗回條保留。
- 整理受限跨主機、GPU、部署遷移與完整回滾條件。NX 精確峰值、真實跨主機與 GPU 資格保持 HOLD；未開放正式推論。

## 1.0.0-rc.1

- 新增持久工作、實體別名排他與模擬 CPU/GPU 調度，驗證簽章終態及資源狀態。
- 新增本機 OpenAI 相容模型、Chat、Completion、SSE 與工作狀態。保留原有八個管理讀取路由。
- 在既有 Dashboard 佈局新增資料來源、並列監控、模擬測試、HOLD、診斷與歷史快照。
- 提供可攜手動安裝、憑證、冷備份、回復與資產核對。保留固定 R1 引擎介面及既有證據。
- 真實 CPU、GPU、全域 CLEANUP、遠端接入、正式部署與公開發布各保留單獨准入。

## 1.0.0-rc.2

- 新增可安裝與安全退役的 Linux ARM64 唯讀 Agent、Windows 本機採樣及已核對設備遙測。
- 加入 V0.6／V0.7 唯讀來源投影、簽章發送、持久遙測序號與資料新鮮度。
- 加入短效、單次且隔離的真實 Worker 准入介面，以及終態守門的即時 SSE。
- 增加祖先路徑驗證、RC1 冷備份升級、初次設定、模型來源標籤、發布畫面及 SBOM。

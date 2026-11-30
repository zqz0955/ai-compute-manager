# V0.2 至 V2.0 功能對照

V0.2 至 V0.8 的依據為各版本的本機原始碼、規格與驗收邊界。V1 公開基準為 `v1.0.0-preview.1`，V2 公開基準為 `v2.0.0-rc.2`。下表區分歷史候選實作、公開支援與目前工作區的能力。

| 版本與歷史功能 | V2 工作區與處置 |
| --- | --- |
| V0.2～V0.2.2 的節點新增、編輯、停用、別名、模型清單與單模型串流 | 單模型功能已延續。控制器的站點接入改由擁有者離線配置與驗證 SSH、主機身分及摘要。舊的線上修改正式派送目標入口維持停用。 |
| V0.3 的優先級及排程規格，V0.4 的 SQLite 工作、實體節點互斥、取消及復原 | 工作及終態已延續。個人模式依容量、設備負載和歷史速度選點，最多兩台合格設備並行。正式佇列、優先級及受控多 Worker 依其資格矩陣提供。 |
| V0.4 模型中心的 Ollama／Hugging Face 搜尋、來源分類、下載預檢和安裝 | 恢復公開目錄搜尋、摘要、RAM 估算與模型磁區容量預檢。磁區無法核對時顯示未知。舊驗收實測官方中繼資料，以模擬節點驗證 `/api/pull`、安裝隊列和確認單。常駐站點的共用模型庫寫入仍屬設備維護。 |
| V0.4 雙模型對話的共同提示、A/B 串流、個別停止、完成狀態和速度 | 恢復在同一個 AI 聊天頁獨立切換。兩軌各自保存多輪脈絡和用量。雙軌只派送至兩台不同、已核對的 CPU 節點。已有開始執行的工作在停止傳送後仍須等候上游清場。 |
| V0.5 推論中的唯讀採樣、長輸出及網頁 SSH 終端 | 推論中保留主機採樣，模型駐留清場期間不以額外 Ollama 查詢干擾工作。上下文及輸出按模型與容量配置。終端機保留在獨立可信 SSH 管理通道。 |
| V0.6 獨立頁面、歷史比較、Windows 保護啟動器及其他採樣來源 | 九個工作頁、設備比較、歷史及所有資源的共同呈現均延續。Windows 保護啟動器及 Linux 服務各留其維護入口。 |
| V0.7～V0.8 簽章遙測、多設備唯讀資料、復原與受控推論守門 | 原讀取和復原契約保留。真實個人 CPU 與受控調度各使用原守門。 |
| V1 公開預覽的管理 API、模型駐留、持久化、模擬、歷史及備份 | 統一工作區讀取資源、歷史和工作。管理 API 與模擬模式各有入口。模擬證據只適用於模擬。 |
| V2 RC1～RC4 個人推論、API Key、九頁、動態預算、Linux 冷還原及私人轉送 | 延續 Linux ARM64 CPU 常駐和 Windows SSH 客戶端。私人 HTTPS 加入工作區來源設定，可搭配經批准的私人代理。Linux GPU 和手機實機仍須獨立驗收。 |

## English summary

The V0.4 model catalog and compare view were practical capabilities missing from the RC4 workspace. This candidate restores catalog search and read-only install preflight alongside the installed inventory. The compare view uses two independent persisted chats, one CPU job per approved device, with individual streaming, cancellation and measured performance. The earlier shared-library installation queue and browser shell relied on separate write and host-admin trust. Their dependencies have to be evaluated against the current deployment before enabling those operations. Existing management, monitoring, backup and personal inference entry points retain their own acceptance scope.

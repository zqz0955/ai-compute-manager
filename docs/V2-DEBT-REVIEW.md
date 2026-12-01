# V2.0 技術債候選審查

比較基準為 `v2.0.0`，完整提交為 `9dcd74dbda4861e12aa18075a24b7862084ce901`。候選標示為 `2.1.0-review.1`。個人資料庫的結構與新 Windows 站點設定都有版本差異。正式部署、現役憑證及設備派送權維持原狀。

## 實測成本

| 相同工作負載 | Stable | 候選 |
|---|---:|---:|
| 4 次模型清單及 1 次串流聊天，原子替換憑證檔次數 | 6 | 0 |
| 同上，開啟 `tokens.json` 次數 | 158 | 14 |
| 該次聊天，HTTP 層執行完整性核對次數 | 132 | 6 |
| 128 個上游片段送出的 SSE 文字幀數 | 128 | 2 |
| 客戶端重組所得 UTF-8 文字位元組數 | 1,280 | 1,280 |
| 唯讀設備以 10 秒間隔採樣四次，要求啟動 SSH 的次數 | 12 | 8 |
| 同上，讀取 SSH 執行檔做雜湊的次數 | 12 | 8 |
| 一般程序載入服務入口時，已載入的 `src/worker` 模組數 | 9 | 1 |

HTTP 量測使用真正的 loopback HTTP、私有安裝、憑證檔及 SQLite。固定引擎在同一輪提供相同文字，逐字核對重組結果與完成幀。每一批實際送出的內容都重新檢查憑證。當引擎慢慢吐出文字時，實際幀數與檢查數隨到達時間改變。輸出速度、磁碟耗時、設備功耗與常駐 RAM 仍需各自量測。

SSH 量測使用 Linux 唯讀站點，替身提供傳輸結果及四個採樣時間，實際執行程式身分和雜湊核對。每輪獨立讀取主機資源，一次 SSH 取得 Ollama 的模型清單與駐留清單。已知無資料、模型服務離線、舊樣本及零值在 API 與圖表中各有對應表示。活動工作仍只採主機資源，派送和清場仍獨立即時核對。

如要重現，在 Stable 和候選開兩個工作樹，分別以該樹為目前目錄，用同一 Node.js 24.22.3 執行下列**候選目錄**內的工具。Windows 檔案測試須依既有開發設定使用私有的 `tools/fixtures/work`。Linux SSH 計數使用同名結尾的私有測試目錄及系統 OpenSSH。

```text
node <candidate>/tools/fixtures/personal-cost.mjs
node <candidate>/tools/fixtures/ssh-poll-cost.mjs
```

## 八項發現與處理

| 原審查項目 | 核對及改動 |
|---|---|
| Windows 依賴 V0.4 | 舊版站點確實核對歷史 SQLite、WAL 與節點檔。保留原有站點設定，新增跨平台唯讀站點與具設備端排他權的 Windows CPU 設定。新站點可沒有這些歷史檔。四個保護埠仍在派送前核對。 |
| 憑證與統計 | Stable 的一般用量會重寫憑證檔。schema 4 改用既有個人 SQLite，開始與終態各自把工作和對應用量一併提交。原登錄的統計當作基數。輪替、撤銷及外部換檔拒絕仍由憑證登錄決定。 |
| SSE 完整性檢查 | 個人聊天首段立即送出，後續相鄰文字可共用一次送出前核對。撤銷後尚未送出的內容與完成幀均受阻。歷史受控路徑保留原有核對。 |
| 長輸出與終態 | 個人聊天以實際 JSON 跳脫後位元組檢查既有 49,152 上限，處理跨片段 Unicode。超限停止展示，繼續接收可信終態與清場結果。比對已送文字和最終答案後才記成功。取消、逾時、輸出不符及清場未證實各保有原工作結果或 HOLD。 |
| SSH 採樣 | 合併模型清單與駐留查詢。保留主機資源採樣與逐次主機身分核對，個人 GPU 派送所要求的最新容量查詢也會傳到實際後端。 |
| 診斷 | 顯示模型庫路徑重疊、目錄遺失、權限及鎖定原因。服務啟動對埠占用、路徑遺失、權限、磁碟滿及唯讀儲存提供可辨識的代碼，隱去私人路徑。 |
| 歷史驗證 | 一般服務載入時略過真實單次 Worker、還原、清場與准入模組。進入引擎資格模式才載入准入。既有模擬 Worker 仍參與舊帳本收據驗證。H3／H4／H5／CLEANUP 及已存在的 HOLD 繼續有效。 |
| 通用安裝、API 與介面 | Windows 啟動器和 Linux 一樣可指定站點。API 中心依目前連線提供 Base URL。Linux 沒有 `MemAvailable` 時仍可顯示已知的 RAM 總量，可用量及使用率維持未知。Chrome 驗證九頁切換及行動寬度。 |

### 設備並行的爭議

在兩版以相同 HTTP 測試同步放行設備查詢。同一台設備同時收到四份工作，只有一份受理。兩台 CPU 各收到兩份工作，共兩份受理。已有 GPU 個人工作時另一台 CPU 也被拒。工作記錄的件數和 HTTP 結果一致。`placePersonal()` 等待設備查詢後以當下的工作重新判定，至登記之間沒有非同步等待。這些結果支持保留原有邏輯。跨程序或跨控制器排他仍依設備身分、設備鎖及持久化標記。

## 全新站點與回滾

1. 在新的私有安裝根執行 `node tools/rc.mjs setup <install> --personal`。在私人終端使用 `node tools/rc.mjs token issue <install> workspace-owner manage:read,personal:read,personal:run,personal:stop 720` 取得工作區登入憑證，在 API 中心簽發另有權限範圍的推論 Key。
2. 註冊設備描述可使用 `node tools/rc.mjs node enroll <install> <descriptor.json>`。範例位於 [設備描述](examples/descriptor.example.json)。註冊後顯示配置與資格狀態，實際監控與派送分別需要受信採樣及設備准入。
3. 在站點私有目錄保存 SSH 信任資料。用 `node tools/controller-linux.mjs check-site <site.json>` 盤點每台設備的主機狀態、Ollama 及 `dispatchAuthority`。Windows 和 Linux 均能用該指令。啟動器的第一個參數為私有安裝內的 `config.json`，第二個可選參數為私有 `site.json`。站點身分及各摘要依現場資料設定。 [SSH 站點欄位](V2-LINUX-CONTROLLER.md)

| 站點設定版本 | 可使用的範圍 |
|---|---|
| 1，既有 Windows | 保留原歷史基準與服務保護。 |
| 2，Windows 或 Linux | 只盤點。必要欄位有 `sshSha256`、`knownHosts`、`knownSha256`、`key`、`nodes` 及版本。未授權派送時能先使用工作區。 |
| 3，Linux 常駐 | 原設備端 Linux 排他權、各設備專用派送身分，CPU、私人模型庫及 GPU 依各自資格。 |
| 4，Windows | 僅供已完成設備端交接的 CPU 站點。沿用版本 2 的 SSH 與主機公鑰摘要，把 `key` 移至各設備，加入各自的 `machineSha256`、`revocationSha256` 和站點私有 `pending.json` 的絕對路徑（`pending`）。每台設備使用獨立非 root 身分、私鑰、模型摘要和容量門檻。只有已授予 `windows` 的正世代且撤銷檔摘要相符時才能派送。兩台分別取得資格後，才可設定 `parallel: 2`。 |

站點交接須經設備端 `held`、清場、舊派送 Key 實際被拒、新 Key 受理及獨立維護入口核對。設備端撤銷、設備主機金鑰、限定監聽位址、持久化標記及推論終態共同決定是否可執行。新增 Windows 路徑在本輪取得隔離契約測試證據，真實設備換持有人需另行驗收。 [設備端權責交接](V2-DISPATCH-OWNERSHIP.md)

review.1 的隔離驗收使用 V2.0 冷備份。候選開啟副本時將個人 schema 3 遷至 4，舊憑證依當時的還原契約退休，新發憑證的用量可跨冷備份保留。該次演練分開保存兩代資料。V2.1 維護工具另外以 `--retire-from` 保留升級後的憑證退休紀錄。日常操作請依[現行冷備份及回滾指引](INSTALL.md#備份升級與回滾)。

## 審查與採用範圍

可獨立回移至 2.0.1 的變更包括採樣合併、個人串流輸出核對、診斷、空值呈現及按模式載入。用量移轉至 schema 4 與 Windows 新派送設定一起納入 2.1 候選。全新 Linux 隔離安裝、資料遷移與回滾使用真實檔案、權限和 HTTP。Windows 站點測試使用實際 OpenSSH 執行檔、NTFS 權限及持久化標記，設備回應由受控替身提供。

建議審查先看 `src/personal-store.mjs` 與 `src/personal-keys.mjs` 的原子性，再核對 `src/personal-api.mjs` 的送出邊界，最後查 `src/personal-ssh.mjs` 與 `test/personal-site.test.mjs` 的派送及清場。設備上的 ARM64、真實模型、外網轉送及長時負載尚待發版階段驗收。四個歷史埠的替代證據、舊收據驗證的抽離，以及遺失引擎終態後的自動復原仍保留為後續技術債。

# AI Compute Manager v2.2.0

ACM 提供可由 Windows 或 Linux 控制器執行的私人 AI 工作區。可檢視 Windows 與 Jetson 資源，在已配置的 Jetson 執行 Ollama 多輪對話，並用個人 API 憑證連接 OpenAI 相容客戶端。受控管理 Dashboard 另提供簽章遙測、持久化工作及模擬調度。

已核對的個人設備可以手動選擇或使用自動選擇。啟用兩台獨立設備後，可各跑一份 CPU 工作。NX 個人 GPU 只適用已完成實機 offload 與清場驗收的硬體、模型及設備權限組合。

在工作區的 **API 管理** 可線上建立、輪替與撤銷 Key，設定名稱、1～720 小時效期及模型讀取／聊天權限。連線測試、模型 ID 和串接範例都在同一頁。

**從 2.1 升級**　沿用個人 schema 4，先停機冷備份，另存站點與模型庫。還原到新資料槽時必須重新簽發憑證。[升級與安全回復](docs/INSTALL.md#備份升級與回滾)

**本版重點**　API 管理可以在送出前估算容量。外部應用以唯一的 `Idempotency-Key` 送出聊天，斷線後可查詢工作狀態與用量。收據不含回答。工作區支援查找較早的對話、雙軌比較及任務，私人模型庫可在重新確認後接續下載。[操作與驗證範圍](docs/V2.2-REVIEW.md)

## 第一次使用

`check-target` 只讀取父層權限，不建立檔案。若預設位置不符合政策，改用其他已核准的本機私有位置，勿停用權限檢查。既有槽請使用下方的再次啟動指令。

將已核對摘要的來源解到新的受保護目錄。使用已驗證的 Node.js 24.22.3，不需安裝 npm 套件。從程式目錄，在私人終端機選一種方式執行。資料目錄必須全新，父目錄僅限本人或系統管理者寫入。

~~~powershell
# Windows PowerShell
$slot = Join-Path $env:LOCALAPPDATA 'ACM-2.2'
node tools/rc.mjs check-target $slot
if ($LASTEXITCODE -eq 0) { node tools/rc.mjs first-run $slot }
~~~

~~~sh
# Linux
slot="$HOME/ACM-2.2"
node tools/rc.mjs check-target "$slot" && node tools/rc.mjs first-run "$slot"
~~~

開啟終端顯示的本機網址。貼上只顯示一次、24 小時有效的工作區登入憑證。這是獨立的新工作區，可先查看本機監控，在「API 管理」建立專用 Key。未設定合格站點時無法推論。按 Ctrl+C 正常停止。再次使用請執行 `node server.mjs --config "$slot/config.json"`，並以這次顯示的網址登入。

- [加入第一台唯讀設備、簽發憑證及確認能否推論](docs/V2.2-REVIEW.md#加入唯讀設備)
- [安裝與資料回滾](docs/INSTALL.md) · [已發布的穩定版本](https://github.com/zqz0955/ai-compute-manager/releases)
- [登入、設備、對話、私人 SSH 轉送及備份回滾](docs/V2-OPERATIONS.md)
- [工作區與 V1 對照](docs/V2-WORKSPACE.md) · [API 與 OpenAPI](docs/API.md) · [架構](docs/ARCHITECTURE.md) · [支援矩陣](docs/COMPATIBILITY.md)
- [私人模型庫與驗證安裝](docs/V2-MODEL-LIBRARY.md)
- [V0.2 至 V2.0 功能對照](docs/V2-FEATURE-HISTORY.md) · [手機及私人 HTTPS](docs/V2-PRIVATE-HTTPS.md)
- [唯讀基礎服務與模擬試用](docs/INSTALL.md) · [Jetson Agent](docs/AGENT-INSTALL.md)
- [安全政策](SECURITY.md) · [授權與第三方元件](docs/LICENSE-REVIEW.md) · [版本紀錄](CHANGELOG.md)
- [English](README.en.md)

Linux ARM64 參考部署已驗證常駐服務重開機、NX 與 Nano A 的個人 CPU 並行，以及 Windows 筆電經私人網路的行動熱點連線。手機私人 HTTPS 可採用經核准的私人代理。GPU 能力按設備獨立驗收。共用模型庫變更與 H3、H4、H5、CLEANUP 依各自守門處理。[Linux 控制器操作與回復](docs/V2-LINUX-CONTROLLER.md)

ACM 專案原創且可授權的檔案採 [Apache-2.0](LICENSE)。安裝檔不含 Node.js、Ollama、模型及私人站點資料。

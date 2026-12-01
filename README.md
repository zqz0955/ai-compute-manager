# AI Compute Manager v2.1.0

ACM 提供可由 Windows 或 Linux 控制器執行的私人 AI 工作區。可檢視 Windows 與 Jetson 資源，在已配置的 Jetson 執行 Ollama 多輪對話，並用個人 API 憑證連接 OpenAI 相容客戶端。受控管理 Dashboard 另提供簽章遙測、持久化工作及模擬調度。

已核對的個人設備可以手動選擇或使用自動選擇。啟用兩台獨立設備後，可各跑一份 CPU 工作。NX 個人 GPU 只適用已完成實機 offload 與清場驗收的硬體、模型及設備權限組合。

在工作區的 **API 管理** 可線上建立、輪替與撤銷 Key，設定名稱、1～720 小時效期及模型讀取／聊天權限。連線測試、模型 ID 和串接範例都在同一頁。

2.1 將推論 Key 用量移至個人 SQLite，合併設備的模型清單與駐留盤點，並在每批串流送出前核對憑證。升級前請建立 2.0 冷備份。回滾時先完整保存 2.1 的新資料，使用 2.0 冷備份還原至新位置並重新簽發憑證。 [安裝與回滾](docs/INSTALL.md)

## Windows 開始使用

1. 從 [GitHub Releases](https://github.com/zqz0955/ai-compute-manager/releases) 下載版本與 SHA-256，核對後解開到新的私有程式目錄。先準備已驗證的 Node.js 24.22.3。
2. 執行下方指令。服務只監聽 IPv4 loopback，工作區預設為 http://127.0.0.1:8793/personal。
3. 已配置的安裝可從桌面啟動、取得登入憑證與另外簽發 API 憑證。新站點先依操作文件核對 SSH、Ollama 模型摘要與安全基線，再加入推論設備。

~~~powershell
$root = Join-Path $env:LOCALAPPDATA 'ACM-Personal-V2'
$node = (Get-Command node).Source
.\tools\personal-windows.ps1 -Action Start -Root $root -Node $node
~~~

- [登入、設備、對話、私人 SSH 轉送及備份回滾](docs/V2-OPERATIONS.md)
- [工作區與 V1 對照](docs/V2-WORKSPACE.md) · [API 與 OpenAPI](docs/API.md) · [架構](docs/ARCHITECTURE.md) · [支援矩陣](docs/COMPATIBILITY.md)
- [私人模型庫與驗證安裝](docs/V2-MODEL-LIBRARY.md)
- [V0.2 至 V2.0 功能對照](docs/V2-FEATURE-HISTORY.md) · [手機及私人 HTTPS](docs/V2-PRIVATE-HTTPS.md)
- [唯讀基礎服務與模擬試用](docs/INSTALL.md) · [Jetson Agent](docs/AGENT-INSTALL.md)
- [安全政策](SECURITY.md) · [授權與第三方元件](docs/LICENSE-REVIEW.md) · [版本紀錄](CHANGELOG.md)
- [English](README.en.md)

Linux ARM64 參考部署已驗證常駐服務重開機、NX 與 Nano A 的個人 CPU 並行，以及 Windows 筆電經私人網路的行動熱點連線。手機私人 HTTPS 可採用經核准的私人代理。GPU 能力按設備獨立驗收。共用模型庫變更與 H3、H4、H5、CLEANUP 依各自守門處理。[Linux 控制器操作與回復](docs/V2-LINUX-CONTROLLER.md)

ACM 專案原創且可授權的檔案採 [Apache-2.0](LICENSE)。安裝檔不含 Node.js、Ollama、模型及私人站點資料。

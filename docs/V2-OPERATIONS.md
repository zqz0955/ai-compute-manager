# ACM V2.0 Windows 私人工作區

## 日常操作

在桌面 `ai lab\AI Compute Manager` 雙擊 **啟動 ACM V2.0 候選**。Windows 開啟 `http://127.0.0.1:8793/personal` 並使用一次性票證登入。對話頁可選設備、模型和參數。選單提供設備與模型、工作紀錄、API 與維護。工作紀錄保留完成、失敗與未確認的工作，對話保留每輪內容。API 呼叫保留工作及效能，省略輸入與完整回覆的歷史存檔。

雙擊 **正常停止 ACM V2.0 候選** 或使用頁面的正常停止。執行中若有工作，停止按鈕等候工作收尾後才可使用。控制台 Ctrl+C 會停止接收新工作並等候已送出工作收尾。關閉分頁只停止本次瀏覽器讀取。個人工作可手動或自動選擇設備。瀏覽器顯示實際設備及運算模式。

兩台 Jetson 使用固定 SSH 身分、主機金鑰與已設定的 Ollama 端點。Windows 提供本機資源觀測。設備與模型頁顯示可讀取的真實 CPU、記憶體、磁碟、溫度及 GPU 負載、模型摘要與駐留。缺值會顯示未知。個人 CPU 推論預設選擇 4,096 context 和最多 512 個輸出 token，NX 可選至 8,192 和 1,024。模型與上下文清單依已核對摘要、Ollama 文字能力及目前可用記憶體調整。派送前用設備當下的記憶體再次核對。對話自動選取可容納的最近完整輪次，舊內容可從聊天頁往前載入。管理 Dashboard 使用原有的分權憑證入口。

## 登入及 API 憑證

**取得 ACM V2.0 登入憑證** 使用當前安裝槽既有的 Windows DPAPI 憑證。是同一台 Windows、同一登入帳號可解密的工作區擁有者憑證。從本機剪貼簿貼到工作區的「存取憑證」。該項目排除 Windows 剪貼簿歷程和跨裝置同步，若仍相同會在 90 秒後清除。直接按桌面啟動仍會使用一次性登入票證。

**更新 ACM V2.0 登入憑證** 用於到期或需要輪替的情況。先正常停止服務，再開啟更新入口。工作區權限不變，重新啟動後使用更新後的憑證。

**簽發 ACM V2.0 API 憑證** 只核發 personal:run。效期 7 天，可列模型及執行推論，用於相容客戶端與私人轉送。在維護前先停服務，簽發後重新啟動。登入憑證具管理讀取及停機權限，API 客戶端請使用獨立簽發的憑證。

## 本機安裝及維護

桌面 **ACM V2.0 候選維護** 提供冷備份、還原、升級、切回既有安裝及 API 憑證。同資料格式版本可在離線維護時選擇「更新程式（保留憑證）」，保留原安裝槽、登錄憑證和對話。備份前先正常停止。工具驗證檔案、SQLite 結構和運行鎖。還原或升級產生新的資料位置並簽發新的桌面憑證，資料檢查完成才切換啟動位置。原資料、原備份及原程式可供切回。備份內含聊天內容，請放在私有位置。

在另一台已核對的 Windows 電腦將 SHA-256 核對過的封包解開到受保護的程式目錄，使用 Node v24.22.3。選擇受保護的資料父層後執行：

~~~powershell
$root = Join-Path $env:LOCALAPPDATA 'ACM-Personal-V2'
$node = (Get-Command node).Source
.\tools\personal-windows.ps1 -Action Start -Root $root -Node $node
~~~

首次啟動建立個人安裝及 Windows 資源監控。Jetson 使用受保護的 `site.json`。現有 Windows 安裝已依既有私人站點填妥。新站點應先核對 SSH 執行檔 SHA、known_hosts SHA、原資源治理狀態的 SHA、共用待完成標記、固定設備位址、帳號、Ollama 綁定位址及其已核對模型摘要，再提供對應設定。此設定引用本機 SSH 私鑰路徑，備份與發行包各自只包含候選資料或原始碼。

如出現 `PERSONAL_PENDING_HOLD`，保留待完成標記、歷史工作與相關輸出。先沿既有運維程序核對 SSH、上游請求終態、駐留與共享資源，雙設備標記列出必須核對的全部設備，逐台確認。無法證明全部清場時保持 HOLD。切換候選資料槽仍使用同一份站點待完成標記。

## OpenAI 相容 API

Base URL 為 `http://127.0.0.1:8793/v1`。停止服務後可透過維護入口簽發有效期 7 天的 `personal:run` 憑證，重新啟動後在客戶端使用。此憑證可查模型及執行純文字 Chat Completions。使用模型清單回傳的完整設備／模型 ID。

~~~python
import os
from openai import OpenAI

with OpenAI(
    base_url="http://127.0.0.1:8793/v1",
    api_key=os.environ["ACM_API_KEY"],
    max_retries=0,
    timeout=275,
) as api:
    model = api.models.list().data[0].id
    stream = api.chat.completions.create(
        model=model,
        messages=[{"role": "user", "content": "請用一句話解釋什麼是 Jetson。"}],
        max_completion_tokens=48,
        stream=True,
        stream_options={"include_usage": True},
    )
    for event in stream:
        if event.choices:
            print(event.choices[0].delta.content or "", end="", flush=True)
~~~

支援純文字 system、user、assistant 訊息、temperature 0 到 1、top_p、max_tokens 或 max_completion_tokens，以及 ACM 的 context 與 processor 參數、非串流及 SSE。processor 可傳 cpu、gpu 或 auto，API 未指定時使用 CPU。真正使用的模式在 X-ACM-Processor 和回應的 acm_processor。串流完成事件代表 Ollama 提供終態、駐留核對與本機工作寫入成功。工具呼叫、圖片、Responses API 與 embeddings 超出候選接口範圍。[OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat) · [Ollama Chat](https://docs.ollama.com/api/chat)

## 私人遠端使用

若還沒有 API 憑證，先停止 ACM，從維護選單簽發獨立的 personal:run 憑證，再啟動 ACM。在 Windows 的維護入口選「開啟私人 SSH 轉送」，輸入已登錄的 Jetson 識別。控制台會顯示 ACM_PRIVATE_SOCKET。轉送使用既有 SSH 身分，在該 Jetson 帳號的私有目錄建立 Unix socket，最長兩小時，可用 Ctrl+C 結束。Windows 仍使用 loopback，Jetson 使用 Unix socket。

從能登入該 Jetson 同一帳號的電腦連上後，可在 Jetson 的 Bash 執行：

~~~sh
read -s ACM_API_KEY
printf 'Authorization: Bearer %s\n' "$ACM_API_KEY" |
  curl --unix-socket "$ACM_SOCKET" -H @- http://127.0.0.1:8793/v1/models
unset ACM_API_KEY
~~~

ACM_SOCKET 使用控制台顯示的實際路徑。也可由支援 Unix socket 轉送的 OpenSSH 客戶端使用 `-L 127.0.0.1:8793:遠端socket`，再將 Chat Completions 客戶端設定為 `http://127.0.0.1:8793/v1`。[OpenSSH 轉送](https://man.openbsd.org/ssh.1)

轉送依賴 Windows 控制器持續在家中在線。筆電離家時，可由另一台低功耗常駐 Windows 管理家中 Jetson，沿用 DPAPI、SSH 與復原流程。Jetson 擔任控制中心需先驗證 Linux 的個人站點、密鑰、持久化工作與守門。兩種方案都應把 ACM 留在 loopback，再經私有網路及 SSH 連接。手機、外部網路與常駐控制器尚待驗收。

## 取消與量測

工作區可取消輸出，API 可用回應的 `X-ACM-Job-Id` 向 `POST /acm/v2/jobs/{id}/cancel` 送出空 body。使用原憑證或具工作區讀取及推論範圍的擁有者憑證。在設備執行中的工作繼續收尾，ACM 抑制新文字，在確認終態後回復容量。SSE 以結構化錯誤結束取消。無法核對清場時保留 HOLD。

首段回應時間從引擎派送到 ACM 收到第一段文字。載入時間、輸入輸出 token 和生成速度使用 Ollama 終態欄位。缺少可靠值時省略。設備樣本與容量估算各自標示。

## 容量與升級

容量是保守的派送前估算，納入模型權重餘裕、系統預留和上下文，CPU 使用共用 Ollama 的既有資源守門，完成後卸載。具備本站個人 GPU 資格的模型可選 GPU，使用 Jetson 的獨立短時引擎、私有已驗權重複本，空駐留和程序回收確認後才提交終態。Auto 按相同模型與請求預算挑選可用模式。站點預設一份工作。只有核對兩台獨立主機後，才在私有站點設定 `parallel: 2`，並各自填入經固定 SSH 核對的 `machineSha256`（`/etc/machine-id` 的 SHA-256）。兩筆摘要必須相異，每次派送再次核對。兩台各跑一份 CPU，GPU 獨占。無合格空閒節點時回覆繁忙或容量不足。共用 Ollama 仍受既有待完成標記、設備狀態及正式服務守門約束。GPU 可行性與生產資格另見 [H4 准入](GPU-ADMISSION.md)。

部署只變更程式且格式相容時，可保留現有工作區憑證。從 candidate.1 升級時，候選維護會查驗冷備份並遷移新資料槽的個人 SQLite 至 v2。歷史工作保留原狀及空參數，之後的新工作保存實際參數。舊程式和舊 SQLite 可成對切回，切回點之後的候選資料保留在對應的資料槽。

模型新增或刪除涉及共用 Ollama 模型庫，留在設備維護流程。受控自動派送、GPU 及生產多設備資格依 H3、H4、H5 和 CLEANUP 判定。

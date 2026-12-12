# ACM V2 私人工作區

全新審查環境從 [first-run](../README.md#第一次使用) 開始。下方既有桌面名稱只適用先前已安裝的站點。程式與資料槽可分開升級，請勿用正式桌面入口測試候選。

## 日常操作

使用 Linux 常駐控制器的參考站點，在 Windows 桌面 `ai lab\AI Compute Manager` 雙擊 **AI Compute Manager V2.0**。啟動器核對私人網路與 SSH 主機身分，建立本機轉送後，瀏覽器開啟 `http://127.0.0.1:8793/personal`。首次登入可用同資料夾的 **取得 ACM 遠端登入憑證**。**停止 ACM 遠端轉送** 會關閉這台電腦的連線，NX 繼續提供服務。

側欄提供設備總覽、即時監控、AI 聊天、模型中心、任務中心、監控歷史、效能分析、API 管理與設定。聊天與雙軌比較各自保存完整輪次。API 呼叫保存工作及效能統計，省略輸入與完整回覆的歷史存檔。

自行部署 Windows 本機控制器時，可使用其啟動入口與一次性登入票證。正常停止會等候已送出的工作收尾。Linux 常駐控制器由部署主機的 systemd 管理。推論進行中可在工作區個別取消，回到任務中心確認終態。關閉分頁後仍可能有工作正在設備上收尾。

兩台 Jetson 使用固定 SSH 身分、主機金鑰與已設定的 Ollama 端點。Windows 提供本機資源觀測。即時監控顯示可讀取的真實 CPU、記憶體、磁碟、溫度及 GPU 負載、模型摘要與駐留。缺值會顯示未知。工作區省略輸出上限時，依所選設備與 Context 計算預算。設定上限為 32,768 Context 及 4,096 個輸出 token，實際可用範圍依站點、模型和記憶體決定。派送前再次核對設備資源。Auto 優先保留可容納的最近完整輪次，舊內容可從聊天頁往前載入。管理 Dashboard 使用原有的分權憑證入口。

## 登入及 API 憑證

遠端 Windows 客戶端的 **取得 ACM 遠端登入憑證** 會解密此登入帳號保存的工作區憑證。請在終端視窗開啟期間將它貼入工作區。個別客戶端使用 API 管理頁簽發的專用 Key。自行安裝 Linux 站點的擁有者可依 Linux 安裝指南在主機私有終端建立第一把工作區憑證。[Linux 帳號、憑證與安裝](V2-LINUX-CONTROLLER.md)

**取得 ACM V2.0 登入憑證** 使用當前安裝槽既有的 Windows DPAPI 憑證。是同一台 Windows、同一登入帳號可解密的工作區擁有者憑證。從本機剪貼簿貼到工作區的「存取憑證」。該項目排除 Windows 剪貼簿歷程和跨裝置同步，若仍相同會在 90 秒後清除。直接按桌面啟動仍會使用一次性登入票證。

**更新 ACM V2.0 登入憑證** 用於到期或需要輪替的情況。先正常停止服務，再開啟更新入口。工作區權限不變，重新啟動後使用更新後的憑證。

在工作區選 **API 管理 → 建立 API Key**，設定名稱、1～720 小時效期及適用的模型清單／聊天權限。立即複製完整 Key，關閉顯示窗後只能查閱遮蔽識別。輪替使舊 Key 即時失效，歷史用量隨同一識別保留。撤銷後該 Key 無法發出新請求。三項操作均可在線完成。現有桌面 **簽發 ACM V2.0 API 憑證** 適用於離線維護時簽發兼容兩種權限的 Key。工作區憑證仍用於登入與管理。

## 本機安裝及維護

桌面維護提供冷備份、還原、升級、回滾及 API 憑證。同資料格式版本可在離線維護時選擇「更新程式（保留憑證）」。回滾前正常停止工作區，選擇「備份目前資料並還原舊槽」。工具會核對目前資料的冷備份，從舊槽建立新副本、退休備份中的憑證，再簽發新的桌面憑證。新舊資料槽及備份都會保留。用新的桌面憑證登入後，可在 API 中心重新簽發所需的 Key。含聊天內容的備份請留在私有位置。

在另一台已核對的 Windows 電腦將 SHA-256 核對過的封包解開到受保護的程式目錄，使用 Node v24.22.3。選擇受保護的資料父層後執行：

~~~powershell
$root = Join-Path $env:LOCALAPPDATA 'ACM-Personal-V2'
$node = (Get-Command node).Source
.\tools\personal-windows.ps1 -Action Start -Root $root -Node $node
~~~

首次啟動建立個人安裝及 Windows 資源監控。Jetson 使用受保護的 `site.json`。現有 Windows 安裝已依既有私人站點填妥。新站點應先核對 SSH 執行檔 SHA、known_hosts SHA、原資源治理狀態的 SHA、共用待完成標記、固定設備位址、帳號、Ollama 綁定位址及其已核對模型摘要，再提供對應設定。此設定引用本機 SSH 私鑰路徑，備份與發行包各自只包含候選資料或原始碼。

如出現 `PERSONAL_PENDING_HOLD`，保留待完成標記、歷史工作與相關輸出。先沿既有運維程序核對 SSH、上游請求終態、駐留與共享資源，雙設備標記列出必須核對的全部設備，逐台確認。無法證明全部清場時保持 HOLD。切換候選資料槽仍使用同一份站點待完成標記。

## OpenAI 相容 API

從 API 管理複製實際的 Base URL 與完整模型 ID。預設桌面轉送為 `http://127.0.0.1:8793/v1`。以專用的聊天 Key 執行以下範例。預先在本機私密環境設定 `ACM_BASE_URL`、`ACM_MODEL` 與 `ACM_API_KEY`。先用同頁連線測試核對 Key，或呼叫 `GET /v1/acm-connection`。2.2 審查版另支援[容量預檢與斷線查詢](API.md#預檢與斷線後查詢)。

~~~python
import os
import httpx
import uuid
from openai import OpenAI

with OpenAI(
    base_url=os.environ["ACM_BASE_URL"],
    api_key=os.environ["ACM_API_KEY"],
    http_client=httpx.Client(trust_env=False, follow_redirects=False),
    max_retries=0,
    timeout=330,
) as api:
    request_id = str(uuid.uuid4())
    print(request_id, flush=True)
    stream = api.chat.completions.create(
        model=os.environ["ACM_MODEL"],
        extra_headers={"Idempotency-Key": request_id},
        messages=[{"role": "user", "content": "請用一句話解釋什麼是 Jetson。"}],
        max_completion_tokens=48,
        stream=True,
        stream_options={"include_usage": True},
    )
    finished = False
    for event in stream:
        if event.choices:
            finished |= event.choices[0].finish_reason is not None
            print(event.choices[0].delta.content or "", end="", flush=True)
    if not finished:
        raise RuntimeError("Missing terminal result. Check the request ID before retrying.")
~~~

支援純文字 system、user、assistant 訊息、temperature 0 到 1、top_p、max_tokens 或 max_completion_tokens，以及 ACM 的 context 與 processor 參數、非串流及 SSE。processor 可傳 cpu、gpu 或 auto，API 未指定時使用 CPU。真正使用的模式在 X-ACM-Processor 和回應的 acm_processor。串流完成事件代表 Ollama 提供終態、駐留核對與本機工作寫入成功。工具呼叫、圖片、Responses API 與 embeddings 超出候選接口範圍。[OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat) · [Ollama Chat](https://docs.ollama.com/api/chat)

## 私人遠端使用

**Linux 常駐控制器。** 筆電、桌機或具本機轉送功能的手機 SSH 客戶端，可使用已核對的 SSH 主機別名建立下列轉送。私人網路可由既有 VPN 或可信 LAN 提供。在瀏覽器使用 `http://127.0.0.1:8793/personal`，程式使用 `http://127.0.0.1:8793/v1`。Windows 參考客戶端會於網路切換後重新核對路由及主機金鑰。手機直接使用 HTTPS 需要綁定私人位址的代理、可驗證的憑證與實機連線驗收。[私人 HTTPS 部署](V2-PRIVATE-HTTPS.md)

~~~sh
ssh -N -T -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -L 127.0.0.1:8793:127.0.0.1:8793 acm-controller
~~~

ACM 會核對 Host 與 Origin。自訂埠時，請將 SSH 轉送兩端、瀏覽器網址及 API Base URL 的 8793 全部換成控制器實際監聽埠。動態埠每次啟動後可能改變。私人 HTTPS 的外部埠由代理設定，請另行核對控制器的本機埠。

**Windows 擔任控制器。** 下列 Unix socket 流程供仍將控制器與資料安裝在 Windows 的站點使用。

先從 **API 管理** 建立一把名稱對應該客戶端的專用 Key。在 Windows 的維護入口選「開啟私人 SSH 轉送」，輸入已登錄的 Jetson 識別。控制台會顯示 ACM_PRIVATE_SOCKET。轉送使用既有 SSH 身分，在該 Jetson 帳號的私有目錄建立 Unix socket，最長兩小時，可用 Ctrl+C 結束。Windows 仍使用 loopback，Jetson 使用 Unix socket。

從能登入該 Jetson 同一帳號的電腦連上後，可在 Jetson 的 Bash 執行：

~~~sh
read -s ACM_API_KEY
printf 'Authorization: Bearer %s\n' "$ACM_API_KEY" |
  curl --unix-socket "$ACM_SOCKET" -H @- http://127.0.0.1:8793/v1/models
unset ACM_API_KEY
~~~

ACM_SOCKET 使用控制台顯示的實際路徑。另一台電腦先透過已配置的私人網路連到同一個已核對的 SSH 主機。在該電腦保持以下 SSH 工作階段：

~~~sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8793:SOCKET user@jetson
~~~

將 SOCKET 換成實際 Unix socket 路徑，並用可驗證主機金鑰的設備名稱及原獲授權帳號。轉送用戶端的本機埠固定為 8793。此埠若已被占用，先確認負責該埠的本機服務。成功後在第二台電腦使用 `http://127.0.0.1:8793/v1` 與專用 API Key，先請求 `/v1/acm-connection`，再使用模型或 Chat Completions。日後 401 請檢查 Key 到期、輪替及撤銷，連線失敗請檢查兩端 SSH 與控制器是否在線。[OpenSSH 轉送](https://man.openbsd.org/ssh.1)

以上 Unix socket 流程需要 Windows 控制器在線。Linux 常駐站點可讓筆電離線或離家。每台運算設備各自核對現役控制器的排他派送權。[派送權與回滾](V2-DISPATCH-OWNERSHIP.md)

## 取消與量測

工作區可取消輸出，API 可用回應的 `X-ACM-Job-Id` 向 `POST /acm/v2/jobs/{id}/cancel` 送出空 body。使用原憑證或具工作區讀取及推論範圍的擁有者憑證。在設備執行中的工作繼續收尾，ACM 抑制新文字，在確認終態後回復容量。SSE 以結構化錯誤結束取消。無法核對清場時保留 HOLD。

首段回應時間從引擎派送到 ACM 收到第一段文字。載入時間、輸入輸出 token 和生成速度使用 Ollama 終態欄位。缺少可靠值時省略。設備樣本與容量估算各自標示。

## 容量與升級

容量是保守的派送前估算，納入模型權重餘裕、系統預留和上下文，CPU 使用共用 Ollama 的既有資源守門，完成後卸載。具備本站個人 GPU 資格的模型可選 GPU，使用 Jetson 的獨立短時引擎、私有已驗權重複本，空駐留和程序回收確認後才提交終態。Auto 按相同模型與請求預算挑選可用模式。站點預設一份工作。只有核對兩台獨立主機後，才在私有站點設定 `parallel: 2`，並各自填入經固定 SSH 核對的 `machineSha256`（`/etc/machine-id` 的 SHA-256）。兩筆摘要必須相異，每次派送再次核對。兩台各跑一份 CPU，GPU 獨占。無合格空閒節點時回覆繁忙或容量不足。共用 Ollama 仍受既有待完成標記、設備狀態及正式服務守門約束。GPU 可行性與生產資格另見 [H4 准入](GPU-ADMISSION.md)。

部署只變更程式且格式相容時，可保留現有工作區憑證。從 candidate.1 升級時，候選維護會查驗冷備份並遷移新資料槽的個人 SQLite 至 v2。歷史工作保留原狀及空參數，之後的新工作保存實際參數。舊程式和舊 SQLite 可成對切回，切回點之後的候選資料保留在對應的資料槽。

RC2 憑證登錄多了名稱、權限及用量欄。冷備份可保存這些資訊，還原後封存的 Key 維持撤銷。需回到 RC1 時，先冷備份目前 RC2，使用維護選項 8 並指定 RC1 程式與 RC2 升級前備份，在新的資料槽啟動。RC2 資料槽仍可切回，RC1 槽另行簽發登入憑證。

在「模型中心」搜尋模型、容量預檢、確認下載後，可將已驗證的私人副本安裝到選定設備。安裝成功後可在聊天、雙軌和 API 中使用。移除設備副本、刪除下載存檔各有個別確認。共用 Ollama 模型庫的寫入依設備政策；受控自動派送與 GPU 資格依 H3、H4、H5 和 CLEANUP 判定。[私人模型庫操作](V2-MODEL-LIBRARY.md)

聊天預設依設備與模型的可用容量選擇上下文。若你選定的設備離線、模型暫時無法載入，或指定的 GPU、上下文超出目前容量，聊天頁會保留選擇並顯示原因。可等待設備恢復或在頁面改選，輸入中的提示會留在原處。

## English quick start

For a resident Linux controller, open the Windows desktop launcher or establish the pinned SSH local forward above from a private network. Sign in at `http://127.0.0.1:8793/personal` with the workspace credential. Create a separate scoped key in **API Management** for each client and use the base URL `http://127.0.0.1:8793/v1`. Closing the client tunnel leaves the resident controller running.

Use **Model Center** to verify, download and install a private model on an eligible device. Chat selects a context from the model and device budgets by default. If your chosen device, model, GPU, or fixed context becomes unavailable, the composer keeps your draft and selection. Wait for capacity to recover or choose another setting. Dual chat uses separate eligible CPU devices. The browser shows the context used and how many earlier turns fit. For direct mobile HTTPS access, configure a trusted private gateway and verify it from the actual phone. [Private model library](V2-MODEL-LIBRARY.md) · [Private HTTPS](V2-PRIVATE-HTTPS.md)

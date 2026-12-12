# 私人模型庫

工作區擁有者可從 Ollama 官方 Registry 核對名稱、大小與 manifest SHA-256，再確認下載、查看進度、取消、接續或移除所選的私人副本。正式設備上的共用 Ollama 模型與推論資格仍由原設備守門管理。

2.2 審查版在取消或連線中斷後保留已存位元組。再次核對同一份 manifest 並確認接續後，ACM 依檔案長度要求剩餘範圍。範圍不符時拒絕拼接。若伺服器傳回完整內容，核對標頭後會從該層的開頭重新寫入。寫完並關閉檔案後，ACM 會讀回整層，確認長度及 SHA-256 才允許安裝。摘要不符的層須重新下載，其他已驗證層保留。已存大小包含未驗證的部分。

## 啟用與使用

1. 正常停止個人工作區後，使用安裝帳號執行 `node tools/rc.mjs model-library <安裝目錄> <私有模型庫目錄>`。請指定互不包含的絕對路徑。對已存在的私人模型庫，可使用同一命令重新接入。
2. 啟動工作區並登入「模型中心 → 私人模型庫」，輸入帶明確標籤的官方模型名稱，例如 `smollm2:135m-instruct-q4_K_M`。核對大小、授權與 SHA-256。有已開通的設備時可先從容量預檢選擇目標，再按「確認下載」。
3. 下載預設為單個 3 GiB、總量 8 GiB 和 16 筆，並保留 128 MiB。管理員可在工作區停用期間以 `node tools/rc.mjs model-library-capacity <安裝目錄> <單個-GiB> <總量-GiB> <筆數>` 設定額度。設備與工作區各自按實際檔案系統檢查空間。下載中斷後可接續同一 manifest 已核對的模型層。
4. 有已開通的設備時，在已驗證模型旁按「安裝到」並確認。設備接收資料時逐層校驗，在獨立 Ollama 檢查模型名稱、摘要、Context 和文字能力，再公開給聊天與 API。工作區模型名稱為 `private/<官方模型:標籤>`，API ID 為 `<設備>/private/<官方模型:標籤>`。模型在每筆工作按需載入，結束時卸載。
5. 「從設備移除」只作用於所選設備的私人副本，下載存檔可用於重新安裝。「移除」可另外處理工作區下載存檔。共用 Ollama 模型的操作仍按設備政策。

未開通設備時，仍可用 `node tools/model-library.mjs install <私有模型庫目錄> <manifest-sha256> <全新-Ollama-模型目錄>` 匯入全新 Ollama 儲存體。

`node tools/rc.mjs model-library <安裝目錄> off` 可停用介面，模型檔案留在原目錄。私人模型庫獨立管理備份。工作區冷備份的還原槽預設脫離原模型庫，避免共用同一寫入鎖。若服務非正常退出，可在確認舊程序已離開後執行 `node tools/model-library.mjs recover <私有模型庫目錄> <全新證據目錄>`。原鎖紀錄會先封存。

已設定的模型庫若無法開啟，容量預檢會顯示與模型庫相同的原因。設備上已安裝的模型仍可辨識，共用模型照常核對設備磁區。修復目錄、權限或鎖定問題後，正常重啟個人服務，再重新執行預檢。

## English

After an interruption, confirm the same manifest again. ACM requests the missing bytes and checks the [Content-Range](https://www.rfc-editor.org/rfc/rfc9110.html#section-14.4) before appending. A valid full response restarts that layer. After the writer closes, ACM reads the entire layer back to verify length and SHA-256. A wrong range or digest prevents publication. Saved bytes include unverified progress. Registry behavior may vary.

Stop the personal service and run `node tools/rc.mjs model-library <installation> <private-library>`. Change the default 3 GiB per model, 8 GiB total and 16 entries through `model-library-capacity <installation> <model-GiB> <total-GiB> <entries>`. Restart and use **Model Center → Private Model Library** to review the size, license and manifest digest. The downloader accepts exact tags from the official Ollama Library registry. A resumed download retains verified layers. Confirm **Install to** for a provisioned device once the download is ready.

A device verifies each layer and probes Ollama before the model is offered to Chat and the API. Its API ID is `<device>/private/<name:tag>`. Each job starts a private loopback engine, loads the model on demand and confirms unloading on exit. Removing the device copy leaves the controller's downloaded copy available for reinstall. If a transfer fails, retry from that verified controller copy. The offline CLI can still export to a new independent store. Workbench backups and the two model store layers are managed separately.

If the configured library cannot start, its capacity check reports the same startup reason as the library page. Device inventory still identifies installed models. Shared models retain their device disk check. Correct the reported problem, restart the personal service normally and repeat the capacity check before starting a download.

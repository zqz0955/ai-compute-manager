# 私人模型庫

RC6 新增從 Ollama 官方 Registry 下載與驗證完整模型。工作區擁有者可核對名稱、大小與 manifest SHA-256，再確認下載、查看進度、取消、接續或移除所選的私人副本。正式設備上的共用 Ollama 模型與推論資格仍由原設備守門管理。

## 啟用與使用

1. 正常停止個人工作區後，使用安裝帳號執行 `node tools/rc.mjs model-library <安裝目錄> <私有模型庫目錄>`。請指定互不包含的絕對路徑。對已存在的私人模型庫，可使用同一命令重新接入。
2. 啟動工作區並登入「模型中心 → 私人模型庫」，輸入帶明確標籤的官方模型名稱，例如 `smollm2:135m-instruct-q4_K_M`。核對大小、授權與 SHA-256，按「確認下載」。
3. 每次下載最多 3 GiB，模型庫最多配置 8 GiB 和 16 筆，預留 128 MiB 空間。一次執行一項下載。已驗證的模型層可在同一 manifest 下接續使用。下載中斷後保持未完成，待操作員確認再接續。
4. 已驗證的模型可用 `node tools/model-library.mjs install <私有模型庫目錄> <manifest-sha256> <全新-Ollama-模型目錄>` 匯入獨立的 Ollama 模型儲存體。命令會逐層重算並核對內容。由設備擁有者配置獨立 Ollama 的 `OLLAMA_MODELS` 指向該目錄，再確認新服務的資源、授權與派送資格。

`node tools/rc.mjs model-library <安裝目錄> off` 可停用介面，模型檔案留在原目錄。私人模型庫獨立管理備份。工作區冷備份的還原槽預設脫離原模型庫，避免共用同一寫入鎖。若服務非正常退出，可在確認舊程序已離開後執行 `node tools/model-library.mjs recover <私有模型庫目錄> <全新證據目錄>`。原鎖紀錄會先封存。

## English

Stop the personal service and run `node tools/rc.mjs model-library <installation> <private-library>`. Restart and use **Model Center → Private Model Library** to review the official artifact size, license and manifest digest. Confirm the download to monitor, cancel or resume it. The limit is 3 GiB per model and 8 GiB or 16 entries for the library. The current downloader accepts exact tags from the official Ollama Library registry.

Run `node tools/model-library.mjs install <private-library> <manifest-sha256> <new-ollama-store>` to verify and materialize a ready model into a fresh store. Point a separately configured Ollama service at that directory. Share or redistribute model files only under the provider's applicable terms. ACM backups and restores manage the workbench separately from this model store.

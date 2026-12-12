# 安裝、維護與回復

## 安裝前

新個人工作區從 [first-run](../README.md#第一次使用) 開始。需要指定埠或自訂權限時，才用下方手動流程。唯讀盤點見[加入設備](V2.2-REVIEW.md#加入唯讀設備)，新增派送站點另見[站點資格](V2-DEBT-REVIEW.md#全新站點與回滾)。升降版請依本頁的[備份、升級與回滾](#備份升級與回滾)。

- 下載或重用核對過的 Node v24.22.3。RC 接受同一個主版本的後續修補版，驗收版本與 SHA 另列在審查紀錄。Node 需提供內建 SQLite。
- 核對審查方獨立提供的封包 SHA。Windows 可使用 Get-FileHash，Linux 可使用 sha256sum。使用本機受保護的程式目錄，解開到新位置，再用該固定來源執行安裝。
- 使用已存在且無其他一般帳號可替換的本機父目錄。Windows 安裝器只在新目錄套用本帳號、SYSTEM 與本機 Administrators 的存取控制。Linux 以一般帳號開啟，使用私有目錄及檔案權限。
- 資料與程式分離。手動 `setup` 預設 8787，`--personal` 預設 8793。`first-run` 或 `setup ... --port=0` 由作業系統分配埠。僅監聽 IPv4 loopback。手動固定埠可用 `--port=數字` 選擇 1024～65535，避開 8765、8792、8875、8897 和現有服務。啟動後使用實際顯示的網址，既有桌面、代理及轉送若固定埠則須相符。
- 本機操作人應使用一般使用者帳號啟動，並自行選擇帳號、驗證 PATH 與父層權限。目前既有 Windows 專用帳號不在這套通用安裝器的管理範圍。

## 手動維護

先執行 `node tools/rc.mjs check-target <新槽絕對路徑>`。若是 `DESTINATION_EXISTS`，勿重複安裝。若為 `WINDOWS_STORAGE_ACL_UNSAFE` 或 `UNSAFE_PARENT_PERMISSIONS`，請選其他可信的本機父目錄。通過 `PARENT_POLICY_OK` 只代表父層通過檢查，仍需建立新目錄的權利。建立時會再次檢查，無需關閉安全功能或提高權限。

下列指令使用安裝的絕對路徑。先停止此次啟動的前景程序，確認控制視窗已結束。

~~~text
node tools/rc.mjs token issue <install> <id> <scope[,scope...]> [ttl-hours]
node tools/rc.mjs token rotate <install> <id> [ttl-hours]
node tools/rc.mjs token revoke <install> <id>
node tools/rc.mjs node list <install>
node tools/rc.mjs node enroll <install> <descriptor.json>
node tools/rc.mjs asset import <install> <file> <sha256>
node tools/rc.mjs migration-check <install>
node tools/rc.mjs upgrade <install> <new-backup-dir> <new-install-dir>
node tools/rc.mjs backup <install> <new-backup-dir>
node tools/rc.mjs restore <backup-dir> <new-install-dir>
node tools/rc.mjs rollback-check <install> <backup-dir>
node tools/rc.mjs uninstall <install>
node tools/rc.mjs uninstall <install> --apply
~~~

Windows 可用 setup --monitor-local 啟用本機採樣。Windows 使用 start.cmd，Linux 使用 sh start.sh，皆傳入安裝目錄內 config.json 的絕對路徑。憑證建立與輪替結果只在前景命令列顯示一次。憑證原文不存進設定。撤銷後不得重用識別碼。輪替保留同一個客戶端的 scope 及工作擁有者身分。憑證撤銷或輪替完成後再人工啟動。

節點註冊可傳入經核對的本機描述檔。descriptor.example.json 提供宣告格式。宣告的設備資源須取得實機資格。派送權限由另外的准入流程核對。asset import 只把使用者已取得及核對的本機資產放入雜湊存放區。取得模型／runtime 前由操作人核對來源與授權，RC 沒有自動下載或匯入後猜測執行的行為。

uninstall 預覽與 --apply 僅針對已核對的安裝入口與憑證。資料、SQLite、稽核及原始備份保存在受保護的安裝位置。遇到不明鎖或不明檔案時，先保存現況。不得用刪資料或重設 HOLD 的方式讓新版啟動。

## 備份、升級與回滾

### 2.1 與 2.2

兩者都用個人 schema 4。以下只適用獲准停機且所有在途工作均已核對的環境。不能同時啟用兩個派送控制器。

**原站點只換程式**　僅適用同一執行身分、資料路徑、站點及權責不變的已驗證安裝。正常停機，執行 `backup` 與 `rollback-check` 並保全設定、各模型庫及派送身分。以兩版 `doctor` 驗證同一份冷資料及獨立還原副本，確認均可讀取且來源沒有改變。原子切換程式目錄，保留原資料槽、憑證及撤銷集合。回退前再停機、核對清場與最新冷備份，確認 2.1 可讀取後僅換回舊程式。使用 2.1 前停止依賴新收據的客戶端重試。若資料或身分已不相容，保留兩份快照，勿直接啟動舊資料槽。

**遷移至新資料槽**　使用兩套獨立程式及全新絕對路徑。此路徑會退休來源憑證。

1. 先確認沒有進行中的工作、待核對標記或模型傳輸。正常停機後，用新程式執行 `node tools/rc.mjs upgrade <舊槽> <升級前冷備份> <新槽>`。用 `rollback-check <舊槽> <升級前冷備份>` 確認 `IDENTICAL_SNAPSHOT`。舊程式、原槽和備份都保留。
2. `doctor <新槽>` 檢查 schema、完整性、啟用憑證數。還原的槽會退休備份內的所有憑證，重新簽發全新識別。站點、模型庫、服務設定、SSH 身分及待完成標記須分別保全。還原不會自動接回模型庫。核對容量設定、權限及唯一持鎖者後再接入。只有完成獨立驗收和交接才切換。
3. 要退回 2.1，先正常停止新程式並用 `backup <新槽> <最新冷備份>` 與 `rollback-check <新槽> <最新冷備份>` 核對。優先使用 `restore <最新冷備份> <回復槽>`，再用 2.1 程式的 `doctor` 確認該槽。如此保留升級後的新資料。若 2.1 無法讀取，停止切換並保留現場。
4. 只有經確認接受時間點差異時，才可另用 `restore <升級前冷備份> <另一回復槽> --retire-from <最新冷備份>`。此路徑退休兩份備份的識別，但不合併新資料。最新備份與新槽須保留。無法核對最新憑證狀態時不得復用舊槽或既有憑證。

退回 2.1 會失去個人 API 請求去重和收據查詢。切換前暫停自動重送，逐一核對未結工作。若舊程式無法辨認未完成的模型檔，保全該私人庫，勿用移除或清鎖強行接入。

### 2.0 與 2.1 的歷史遷移

V2.1 使用個人資料庫 schema 4。回到 V2.0 前，先停止 V2.1，將完整 schema 4 安裝、升級後的對話、用量和模型庫另行冷備份並驗證。用 2.1 工具執行下列指令，從 2.0 備份還原對話，同時退休兩份備份中的所有憑證識別碼。以 2.0 程式驗證新槽後，再簽發新的工作區憑證和 API Key。保存 schema 4 副本供查閱或重新升級，V2.0 工作區只顯示該 schema 3 備份當時的資料。

```text
node tools/rc.mjs restore <schema-3-backup> <new-private-slot> --retire-from <latest-schema-4-backup>
```

V2.1 uses personal database schema 4. Before returning to V2.0, stop V2.1 and verify a cold copy of the entire upgraded installation and model stores, including conversations and key usage added after migration. Run the V2.1 command above to restore the pre-upgrade schema 3 data and retire credential IDs from both backups. Verify the new slot with V2.0 and issue fresh workspace and API credentials. Retain the schema 4 copy for retrieval or a later upgrade. The V2.0 workspace displays data up to the schema 3 backup.

1. 正常停止目前候選，取得 cold backup。備份核對主庫、存在的 sidecar、設定、資產及 SHA。
2. 準備新程式目錄及新資料目錄。核對新封包後，使用 restore 建立互不共用的資料副本。備份不重啟程式。
3. 在新副本執行 migration-check，再以獨立埠驗收版本、歷史、模型拒絕和 HOLD。未知 schema 版本維持 HOLD。既有保留紀錄、持久化鎖與稽核以原樣移交。
4. 還原副本會退休備份內的 Token 身分，避免以舊備份恢復已撤銷的憑證。為副本發新的客戶端識別碼及憑證。
5. 失敗時停止已核實的候選，保存新資料另供核對。先執行 rollback-check，再由操作者選擇完整的同代舊程式與舊資料。使用不同安裝根，不跨代覆寫 SQLite、WAL 或 SHM。

歷史交換使用明確取得的 V0.6 或 V0.7 唯讀投影。用 node tools/import-history.mjs <install> <snapshot.json> <sha256> 在停止時匯入。檔案格式見 [歷史快照範例](examples/legacy-history.example.json)。舊工作與雙模型紀錄只供查閱。來源請求與 HOLD 數量只作歷史註記。私人原始資料庫、原提示詞、回答及復原責任由原系統保留。

## Linux Agent 准入

使用發行包內的 node agent/cli.mjs install 為一般 Linux ARM64 帳號安裝唯讀 Agent，依[安裝與退役指南](AGENT-INSTALL.md)取得公開金鑰並完成遙測登錄。node tools/rc.mjs agent-plan 提供另外的執行設備評估。執行域、帳號、簽章身分、模型與 CPU/GPU 資源資格須另外核對。維運及真實工作 scope 必須分開。若之後採用管理 helper，只能接受固定動詞和物件身分，且由管理者安裝及持有。通用安裝不寫入 sudoers、SSH 權限或服務管理設定。

## 意外退出後的本機鎖復原

先用 node tools/rc.mjs lock-status <install> 核對鎖狀態及 SHA。原程序狀態不明、仍存活或有另一個復原程序時，保留 HOLD。PID 已明確不存在後才可用 node tools/rc.mjs recover-lock <install> <expected-lock-sha256> <new-backup-dir>。入口須先封存舊鎖和完整資料並驗證副本，再移除已核對的安裝鎖。已派送且未確認的資源封鎖仍由控制器保留。

首次成功開啟兩個資料庫後，程式在安裝根寫入 storage-seal.json。備份及還原一併保留。已建立回條的安裝若缺少一個或兩個 SQLite 主庫會保留 HOLD。

## RC1 升級至 RC2

使用 RC2 程式執行 upgrade，建立新冷備份和新資料根，原安裝保持可回復。新副本保留既有工作和監控歷史，遙測序號表以相容方式補入。電腦重啟後如有不明鎖，先保存同代資料和回條。

預設保護包含整條祖先路徑。Windows 核對未受信任的刪除、替換與權限修改，Linux 核對 owner、可寫權限與實際路徑。固定受管工作區若不符合多人部署資格，只能依開發者指南明確開啟隔離測試模式。doctor 所示 WORKSPACE_FIXTURE 為試驗範圍。可用安裝仍需 PRIVATE_ANCESTORS 及實際操作身分資格。

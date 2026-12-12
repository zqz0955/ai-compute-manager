# ACM V2 Linux 常駐控制器

首次使用可先[啟動前景工作區](../README.md#第一次使用)，再[建立僅監控的站點](V2.2-REVIEW.md#加入唯讀設備)。本頁涉及系統安裝與派送權交接的指令只適用核准的維護時段。歷史部署量測不代表審查版已取得同樣資格。

安裝工具可核對官方 Node.js 24.22.3 的 Linux ARM64 與 x86-64 發行檔。請選用符合 `uname -m` 的 `tar.xz`。下文的 Orin 實機驗收適用 ARM64。 [Node.js 發行檔及簽章摘要](https://nodejs.org/en/blog/release/v24.22.3)

Linux ARM64 可用原生 Node.js 24.22.3 執行個人工作區、讀取已釘選的 Jetson 資源與 Ollama 清單，以及還原跨平台離線備份。參考部署在 Orin NX 16 GB 驗證 systemd 重開機及 NX、Nano A 各一份個人 CPU 工作並行。服務在 root 擁有的程式目錄下，以獨立非 root 帳號執行，狀態目錄權限為 0700。安裝系統單元及配置 SSH 帳號屬部署操作。

## 初始設定、登入與設備接入

1. 核對 ACM 安裝 TAR 與 Node Linux ARM64 發行檔的 SHA-256。把它們解壓至不同的程式目錄，在可信控制器帳號下執行。
2. 用新路徑安裝，或依下方程序還原。維護指令會核對擁有者、目錄權限、安裝身分、鎖與 SQLite。
3. 在私有終端執行憑證命令。工作區使用管理憑證登入，API 中心再簽發有獨立名稱、效期與範圍的推論 Key。協力客戶端只取得 API Key。

```sh
umask 077
node tools/rc.mjs setup "$HOME/acm-install" --personal
node tools/rc.mjs token issue "$HOME/acm-install" workspace-owner \
  manage:read,personal:read,personal:run,personal:stop 720
sh start.sh "$HOME/acm-install/config.json"
```

完成 SSH 受信接入後，將私有清單建於服務帳號專屬的 0700 目錄，檔案採 0600。先透過已驗證的管理通道比對遠端主機公鑰；取得信任後才填入清單。使用專用 SSH 身分與別名，避免與其他服務共用私鑰。

| Linux site v2 欄位 | 內容 |
|---|---|
| `version`, `sshSha256` | 版本為 `2`，SSH 摘要為 `sha256sum /usr/bin/ssh` 核對後的十六進位值 |
| `knownHosts`, `knownSha256`, `key` | 已驗證的 known_hosts 絕對路徑、摘要及專用私鑰絕對路徑 |
| `nodes` | 1～8 筆設備。每筆包含 `id`、`name`、私有 IPv4 `ip`、`user`、`ollamaHost`、`memoryKiB` 和 `models` |
| `ollamaHost`, `models` | 優先使用遠端設備 loopback `127.0.0.1`。模型對照表可用空物件開啟唯讀盤點 |

```sh
node tools/controller-linux.mjs check-site "$HOME/acm-site/site.json"
sh start.sh "$HOME/acm-install/config.json" "$HOME/acm-site/site.json"
```

前檢回報連線與採樣狀態。SSH 或 Ollama 斷線期間，日常頁面保留最後採樣時間並標記過期。換 SSH 執行檔、主機金鑰或站點設定後，先重新核對信任。Linux 站點回報 `LINUX_PERSONAL_CUTOVER_REQUIRED`，待原控制器派送權、正式資源狀態、未完成的資源保留和同機服務衝突完成交接才可接管推論。

v2 站點供唯讀監控。個人 CPU 須使用完成設備端派送交接的 v3 站點，見[設備端派送權與回滾](V2-DISPATCH-OWNERSHIP.md)。

升級含雙軌聊天的版本前先正常停止、冷備份並保留既有程式。新版本會在個人資料庫新增雙軌配對表（schema 3）。回到僅支援 schema 2 的程式時，先另存升級後的資料，再使用升級前的冷備份啟動原版本。

## 私人連線、啟停與回復

可沿用 ZeroTier 或其他可信私人網路承載 SSH。參見 [ZeroTier 參考接入](V2-ZEROTIER.md)及[可替換私人網路的 HTTPS](V2-PRIVATE-HTTPS.md)。

在有核對過的 SSH 路徑上，由筆電或 API 客戶端建立 local forward。手機需支援本機轉送的 SSH 客戶端，並在實際外部網路驗證。跟原工作區一樣使用固定 loopback Base URL。

```sh
ssh -N -T -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -o StrictHostKeyChecking=yes -L 127.0.0.1:8793:127.0.0.1:8793 acm-controller
```

瀏覽器開啟 `http://127.0.0.1:8793/personal`，API Base URL 為 `http://127.0.0.1:8793/v1`。在路由器及私人網路守住 ACM、Ollama 的原始監聽埠。已核准的系統安裝可使用 [systemd 服務範本](../tools/linux/acm-controller.service)。在安裝前驗證固定 runtime 與原始碼、預備專用 UID、確認私有資料與站點檔的擁有者；日常用 `systemctl status acm-controller`、`journalctl -u acm-controller`、`systemctl stop acm-controller` 與 `systemctl start acm-controller`。

正常停止等工作提交終態後關閉 HTTP。異常退出留下鎖時，先執行 `node tools/rc.mjs lock-status <install>`。只在回報 `OWNER_EXITED_BACKUP_REQUIRED` 時使用回傳的 SHA-256 執行 `node tools/rc.mjs recover-lock <install> <sha256> <new-backup>`，並保留產生的封存。PID 仍在或狀態不明時維持鎖。

跨主機移轉要先正常停止來源，再使用來源版本的 `node tools/rc.mjs backup <install> <new-backup>`。以可信私有管道傳入完整備份，限制為控制器帳號讀取。在 Linux 執行 `node tools/rc.mjs restore <backup> <new-install> --linux-personal`。新槽保留 SQLite、Windows 歷史資料與 Key 用量，移除 Windows 即時採樣旗標。各類舊憑證在 Linux 槽已撤銷，登入與 API 都從新槽重新核發。原槽、備份與程式保留供回滾。源與目的資料分歧時，保留新寫入並先另存新備份。

## English quick reference

Use Node.js 24.22.3 for Linux ARM64, a protected installation directory, and private settings. Create a slot with `node tools/rc.mjs setup <new-dir> --personal`. Issue an owner token in a private terminal with `token issue <dir> <id> manage:read,personal:read,personal:run,personal:stop 720`. Sign in once and issue separate scoped inference keys in API Management.

Pin the OpenSSH executable and verified known-hosts file by SHA-256. Keep the site file and private key in owner-only directories. The v2 site table above lists the required fields. Run `node tools/controller-linux.mjs check-site <absolute-site>` and start with `sh start.sh <absolute-config> <absolute-site>`. Omit the site for a standalone workspace. A Linux site can observe devices and installed models. It reports `LINUX_PERSONAL_CUTOVER_REQUIRED` while dispatch authority and cleanup ownership remain on the original controller.

Forward local TCP port 8793 over verified SSH as shown above. Then use `http://127.0.0.1:8793/personal` and `http://127.0.0.1:8793/v1`. Keep application and Ollama listeners private. Offsite and phone use each require acceptance. Install the systemd unit only as an authorized deployment with a dedicated service identity and pinned code and runtime.

Use the offline `backup` command on the stopped source and transfer the full directory privately. Run `restore <backup> <new-install> --linux-personal` on Linux. This preserves SQLite and key usage metadata, drops Windows-only sampling, and revokes imported credentials in the copy. Issue fresh credentials from the new slot. Keep the source and backup for rollback. Use `lock-status` and the explicit, archival `recover-lock` command to recover an exited owner.

## NX 安裝與原控制器交接

正式切換前，依 [設備端派送權與回滾](V2-DISPATCH-OWNERSHIP.md) 核對 Windows 與 Linux 的獨立鑑權與各設備清場。

`tools/linux/install-controller.sh verify <source.tar> <source-sha256> <node-arm64.tar.xz>` 可以在 NX 上先核對兩個封裝。由有管理權的操作員把 `verify` 換成 `stage`，便可建立專用服務帳號、全新私有資料槽與停用的 systemd 單元。命令會拒絕同名安裝、已有服務帳號及占用的預設埠。重複執行前先查明已完成的階段，保留原始備份及既有程序。

啟動時，既有 Windows RC3 會因 NX 上的 `acm*.service` 而拒絕派送到 NX。啟動驗收應安排短維護窗口，開始前確認 NX 沒有執行中工作或清場保留。暫時用 `systemctl start acm-controller` 驗證，結束時用 `systemctl stop acm-controller`，然後確認原控制器的 NX 路徑恢復。跨重啟及這項相容性問題解決後，再啟用開機自啟。若要讀取資源開銷，可用 `systemctl show acm-controller -p CPUUsageNSec -p MemoryCurrent -p MemoryPeak -p IOReadBytes -p IOWriteBytes`，按兩次採樣差及實際間隔計算，平台缺少的計數標成未知。

正式資料移轉前，從來源控制器正常停止並完成離線封存。Linux 先用新資料槽驗證 SQLite 與憑證重新核發，任一階段失敗就保留原槽。Linux 的唯讀運作和復原驗收不能產生推論資格。要切換派送，須先證明原 Windows 路徑已失去派送能力、兩台設備各自的清場狀態可核對，以及回滾在 Linux 已停止且設備空閒後才恢復原派送。原 RC3 的本機資源狀態、保留標記與同機服務檢查持續生效。

### Staging and handover

Run `tools/linux/install-controller.sh verify` with the source tar, source SHA-256 and pinned ARM64 Node archive. An administrator can use the same arguments with `stage` to create a dedicated account, a fresh private slot and a disabled service. RC3 currently blocks dispatch to a host with a running ACM system unit. Use an agreed maintenance window for a temporary start, then stop the unit and verify that Windows can use NX again. Grant startup persistence only once the dispatch conflict is resolved. Keep the cold source backup and original slot. Handover requires positive source fencing and device cleanup evidence before enabling Linux dispatch.
### 設備私人模型庫

每台設備使用自己的專用非 root SSH 派送帳號。完成常駐派送權交接後，由管理員在設備上建立該帳號獨有、權限 0700 的 `/var/lib/acm-models`，並核對 root 擁有的 `/usr/local/bin/ollama`。在常駐站點的該設備加上 `privateModels: { "engineSha256": "<實際執行檔 SHA-256>", "quotaBytes": 8589934592 }`。站點檔須維持私有，停止控制器後再變更並重啟。安裝及推論都會核對設備派送權和原 Ollama 閒置狀態。執行時使用短期 loopback Ollama，磁碟保留 512 MiB。

設備中途故障留下 `active-engine` 時，請先檢查設備程序、專用監聽與派送留置狀態，再依現行清場程序復原。私人儲存體應另行備份。

After device dispatch handover, an administrator can create `/var/lib/acm-models` owned by the dedicated executor with mode 0700. Verify the root-owned Ollama binary and set `privateModels` on the opted-in resident site node with its `engineSha256` and `quotaBytes`. Enable this per device. The device uses the existing dispatch authority, reserves local free disk and keeps its private engine on loopback. If interruption leaves `active-engine`, follow device cleanup and dispatch-hold recovery before reuse.

### NX 個人 GPU

Linux NX 的資格試跑會先以派送帳號查詢 CUDA 驅動。`ACM_CUDA_DRIVER` 的 `stage` 指出載入驅動、初始化或列舉設備的階段，`status` 是驅動回傳碼，`count` 是成功列舉的設備數。試跑只在查到設備後載入模型，再以實際 offload 及清場驗收。結果不明時保留原有 HOLD。

Before loading a model, the Linux NX qualification trial queries the CUDA driver as the dispatch account. The `ACM_CUDA_DRIVER` line gives the stage, CUDA return code and device count when available. A detected device permits the inference trial to proceed. Qualification still requires measured offload and verified cleanup.

這個路徑適用已接管的 Orin NX、指定 Qwen 2B、固定 Ollama/CUDA 摘要及專用執行帳號。管理員完成冷備份、停止常駐控制器並核對排他派送權後，可使用 `sudo sh tools/linux/qualify-nx-gpu.sh trial <站點檔> <新證據目錄>`。初次執行由既有 Ollama 帳號讀取指定資產，派送帳號核對 manifest、各層 SHA-256 及完整傳輸後寫入自己的私人副本。試跑檢查實際 offload、共享記憶體餘裕、卸載及程序群結束。此模式完成後撤回本次裝置 ACL。

取得常駐授權後可使用 `enable` 模式。它在試跑通過後保存 root 擁有的現役回條，以及只適用這組 GPU 裝置和執行帳號的 udev 規則。JetPack 6 參考配置核對 `nvmap` 和 `nvidia-gpu-v2` 的 `ctrl`、`as`、`channel`、`tsg` 節點，以及已核對實體路徑、子系統和裝置類型的 host1x `/dev/dri/renderD128`。接著在已通過核對的 NX 站點加入 `gpu: true` 並啟動控制器。要停用，先正常停止服務，用建立資格回條的封裝與證據目錄執行 `restore`，再移除站點旗標。證據目錄位於本次 ACM 管理者擁有的發布目錄內，結尾為 `gpu-trial`。既有 H3、H4、H5 和 CLEANUP 守門繼續各自生效。

For the qualified NX configuration only, `trial` runs the pinned Qwen 2B model with temporary per-device ACLs while the controller is stopped. The JetPack 6 reference configuration verifies `nvmap` and the `nvidia-gpu-v2` nodes `ctrl`, `as`, `channel`, and `tsg`, plus the host1x DRM render node. The rule also matches its physical path and device type. `enable` additionally records a root-owned qualification and a narrow udev rule after successful offload and cleanup. Configure the matching resident site node with `gpu: true` after qualification. In a clean maintenance window, revoke the persistent integration with `restore` from the package that created the qualification record, using the original evidence directory. The device account and its ACL do not confer controlled GPU hard-memory isolation. [udev rules](https://www.freedesktop.org/software/systemd/man/latest/udev.html)

#### 同機控制器的 GPU 頁池

Jetson 的驅動會保留已卸載模型用過的閒置頁。管理員可在同機控制器的 `acm-controller.service` 專屬 drop-in 加入以下兩行，於正常維護時重新載入 systemd 並重啟 ACM。服務只能讀這一個計數。其他主機與 CPU 安裝可略過。

```ini
[Service]
BindReadOnlyPaths=-/sys/kernel/debug/nvmap/pagepool/page_pool_available_pages:/run/acm-nvmap-idle-pages
```

設備清單與派送前檢查會核對本機身分、唯讀掛載來源、頁面大小與實際數量。若頁池可能再增加超過 896 MiB，Auto 會選可用的 CPU，指定 GPU 會收到 `GPU_POOL_COLD`。無法核對讀值時顯示 `GPU_POOL_UNKNOWN`。原本對實際可用記憶體、卸載和程序退出的檢查仍然生效。撤回此設定時移除該 drop-in，重新載入 systemd 並在維護時重啟 ACM。 [NVIDIA Jetson 頁池實作](https://gitlab.com/nvidia/nv-tegra/linux-nv-oot/-/blob/jetson_36.4.3/drivers/video/tegra/nvmap/nvmap_pp.c)

For a controller running on the GPU node, an administrator can add the two lines above to a service-specific systemd drop-in, reload systemd and restart ACM during maintenance. ACM reads the idle page count inside its existing service namespace. It checks the local machine identity and read-only mount before placement and dispatch. A potential increase above 896 MiB would leave less than 128 MiB of the original 1 GiB cleanup allowance for other allocations, so GPU dispatch is declined. Auto selects an eligible CPU. An unavailable counter leaves CPU usable. Remove the drop-in and reload and restart the service to revert.

Auto 選定 GPU 後，若容量在引擎啟動前改變，該筆工作會以頁池原因結束。重新送出即可依當時容量選擇設備，或直接指定 CPU。

If capacity changes after Auto selects a GPU, the final check stops the job before engine startup and reports the pool reason. Submit it again for a fresh placement, or select CPU.

### 私人 HTTPS

手機可使用私人網路上的反向代理服務。反向代理只綁定該私人網路的位址，將外部 Host 原樣轉給本機 ACM 的 8793，停用自動 HTTP 導向監聽。為手機安裝信任的私人 CA，並以 `node tools/rc.mjs private-origin <安裝目錄> https://<私人主機名>:<埠>` 設定唯一來源。確認其他介面無法連到該代理埠，並獨立測試手機瀏覽器與 API 串流。

For phones, bind a reverse proxy exclusively to a private interface, preserve the original Host header and proxy to the ACM loopback port. Install a trusted private CA on the phone and configure the exact HTTPS origin with `private-origin`. Direct the proxy's restart policy and firewall at the private interface and verify both authenticated streaming and denial on other interfaces. [Caddy bind](https://caddyserver.com/docs/caddyfile/directives/bind) · [Caddy reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

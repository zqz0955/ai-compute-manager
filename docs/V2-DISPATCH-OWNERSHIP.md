# 設備端排他派送權

此候選把 Windows 與 Linux 的派送資格繫在每一台運算設備的 OpenSSH 公鑰驗證。設備持久保存單一撤銷清單，Windows 開機、舊程式啟動、控制器斷線與控制器重啟都不改變設備承認的派送者。兩台設備各自保存狀態。只有已逐台取得 Linux 角色的設備可納入 Linux 放行名單。

| 設備狀態 | Windows 派送 Key | Linux 派送 Key |
|---|---|---|
| `windows` | 由既有 SSH 授權與 Windows 派送守門決定 | 拒絕 |
| `held` | 拒絕新登入 | 拒絕新登入 |
| `linux` | 拒絕 | 仍須符合設備 SSH 授權與獨立的推論准入 |

狀態與撤銷條目存在同一個檔案。工具以設備內的排他鎖比對預期世代，寫入新檔並同步後再原子替換。更新失敗保留先前的有效狀態，且狀態資料遭刪除後無法沿用原鎖重新初始化 Windows。沒有依時鐘、網路存活或控制器心跳做自動接管。OpenSSH 對於無法讀取的 `RevokedKeys` 路徑會拒絕公鑰認證，需保留事先驗證的另一路管理入口。 [OpenSSH 設定手冊](https://man.openbsd.org/sshd_config#RevokedKeys)

## 正式安裝的前置條件

1. 在 NX、Nano A 各自準備獨立且已測試可登入的管理入口。原 Windows 派送 Key 如同時用於管理，先以另一把 Key 建立並驗證維護通道。Windows ZeroTier 工作區使用獨立轉送身分，該身分只允許連到控制器 loopback。
2. 每台設備準備只供 Linux 派送的獨立 SSH Key 與非 root 執行身分。Windows 端的派送 Key、Linux 派送 Key、管理 Key 及遠端工作區轉送 Key 使用不同身分。Nano A 的執行與資源能力須個別驗證。
3. 比對設備的 `/etc/machine-id` 摘要、兩把公鑰與實際 SSH 連線位址。盤點有效的 SSH 服務、舊版派送入口、備援 Key 或 SSH CA。任何能重新建立相同派送權的未知入口保持 HOLD。
4. 查明舊派送 Key 是否由 Windows SSH Agent、一般管理入口或其他工作共用。若有共用，先驗證兩台設備各自獨立的管理登入與 sudo，再把已知的一般管理入口遷至獨立身分。驗證缺項時保留原 Key 與 Windows 派送權。
5. 用 `python3 -I -B tools/linux/device-dispatch-fence.py <plan> render-match` 產生僅涵蓋兩個派送帳號的 `Match User` 設定片段。先在候選設定執行 `sshd -t`，並逐一比對兩個派送帳號與至少一個其他帳號的有效設定。載入前保留既有拒絕清單與完整備份。設備有不同的既有撤銷路徑、例外規則或其他 SSH 派送入口時，先解決衝突。派送帳號的有效設定應為下列路徑。

```text
RevokedKeys /etc/ssh/acm-dispatch-fence/revoked.keys
```

計畫為 JSON，含 `version`（1）、`deviceSha256`、`windowsKey`、`linuxKey`。兩個公鑰值只包含 `ssh-ed25519 <public-blob>`。另含 `windowsSsh`、`linuxSsh`，各自包含 `user`、來源 IPv4 `from`、目的 IPv4 `to`。目前交接工具適用於 TCP 22 的派送端點。將計畫和公鑰視為私人部署資料，只有衍生的驗收結果可進入公開報告。

## 成對交接與回滾

- 由已核准的設備管理入口建立 root 擁有、模式為 0755 的 `/etc/ssh/acm-dispatch-fence`。使用 `python3 -I -B tools/linux/device-dispatch-fence.py <plan> initialize` 初始化，並保留舊 Windows 角色。用 `sshd -t` 驗證完整設定，核對已載入配置與實際雙方公鑰登入結果。
- Windows 正常停派送後，兩台先執行 `hold <預期世代>`，實際驗證兩把派送 Key 均被拒。若任一設備拒絕狀態尚未證實，兩台保持暫停。
- 舊有已認證的 SSH 連線可能繼續運作。關閉 Windows 原派送程序、驗證工作終態與保留標記清除，同時核對設備清場與有限資源守門。授權之前用 `check-sshd` 核對兩個實際來源情境的有效設定。授予新角色時，工具在設備鎖內驗證 TCP 22 無已建立連線。請從本機管理終端或已審查、等管理 SSH 斷開後才執行的本機操作入口完成 `grant <預期世代> linux`。
- 在啟動任何 Linux 派送前，逐台做真實雙向鑑權，確認 Windows 舊派送 Key 被拒、Linux 的獨立 Key 被接受、管理及 ZeroTier 轉送不受影響。已核對的設備才加入放行名單。Windows 上的備用程式和資料可保留，不得復原舊 SSH 派送路徑。
- 回滾先停止 Linux 派送，待全部設備工作終態及資源清場確認，兩台回到 `held`，再逐台用當前世代授予 Windows。原資料與切換後的新資料各自保留，資料庫回復依現有 lineage 和完整性規則處理。

Linux 站點設定 v2 提供唯讀監控。交接通過後，才在服務帳號的私有目錄啟用 v3 CPU 站點。v3 將 `key` 移至各設備設定，另要求該設備的 `machineSha256`、以實際 `linux` 世代撤銷檔計算的 `revocationSha256`，以及該設備的既有 Ollama 監聽位址。Ollama 只接受 loopback 或相同設備的已釘選私有 IP，派送前即時核對單一監聽位置。站點指定私有目錄內的 `pending.json`，兩台各自通過實際驗收後可設定 `parallel: 2`。回滾或再次授權須重新核對設備端狀態與更新摘要。

CPU 入口在每次派送前及完成後驗證設備身分與撤銷檔，沿用資源鎖、模型與記憶體守門和未清場保留。共置設備只在機器身分相符、唯一執行中的 ACM 單元是 `acm-controller.service`，且單元主 PID 等於目前控制器時，才允許該單元與推論共存。Linux GPU 需獨立的准入與實機證據。

## Summary in English

Each compute device owns a single persistent OpenSSH revocation file. That file encodes the active dispatch identity and a monotonically increasing generation. Switch via a held state, drain existing SSH sessions and jobs, and positively verify both sides before activating a CPU site. The read-only Linux site stays at schema v2. Once commissioned, v3 uses per-device keys and pins each device identity and granted revocation-file SHA-256. Keep administrative and ZeroTier forwarding identities separate. Device approval, resource checks, cleanup gates and separate GPU qualification still apply.

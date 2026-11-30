# ACM 私人遠端連線與 ZeroTier

使用現有 ZeroTier 私人網路承載 SSH。ACM 仍監聽 `127.0.0.1:8793`。Ollama 使用設備上既有、受控的連線路徑。ZeroTier 成員資格授權、SSH 主機身分與 ACM 工作區／API 憑證各自核對。

## 接入前核對

1. 在既有 Windows 安裝用 `zerotier-cli -j listnetworks` 本機核對 `PRIVATE`、`OK` 與已分配 IPv4。在 Central 確認操作帳號管理的是同一網路，核對既有成員、路由和規則。CLI 的 Windows 管理員權限和 Central 的網路權限分開。
2. 待 NX 管理員核准並驗證 ACM 常駐部署後，再評估從官方來源安裝 ARM64 ZeroTier One。維持現有 LAN SSH 可用。加入前核對 ZeroTier 不接管預設路由、公開網段或 DNS，也不設定子網轉送或橋接。
3. 由網路擁有者比對 NX 實際產生的 ZeroTier 節點身分，只核准預定成員。檢查 SSH 對應的現有防火牆範圍，必要的介面或規則調整先取得授權。現有網路的成員、規則與付費層級沿用管理者決定。

[ZeroTier 用戶端 CLI](https://docs.zerotier.com/cli/) · [既有網路與成員管理](https://docs.zerotier.com/networks/) · [流量規則](https://docs.zerotier.com/rules/)

## 筆電與 API 客戶端

設定 `acm-nx-zt` 為可信 SSH 主機別名，指定 NX 的 ZeroTier 位址。主機公鑰須從已核對的 NX 管理路徑取得，再沿用受信儲存或核對指紋。

```sh
ssh -N -T -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -L 127.0.0.1:8793:127.0.0.1:8793 acm-nx-zt
```

瀏覽器用 `http://127.0.0.1:8793/personal`，API 用 `http://127.0.0.1:8793/v1` 與獨立 API Key。若本機 Windows RC3 已占用 8793，使用獨立客戶端，或在隔離驗收配置中將 NX 監聽和本機轉送兩側一起改為同一個測試埠。ACM 會核對 HTTP Host 與 Origin。

驗收時使用已核准的第二台設備，先檢查 SSH 身分與 API 管理頁的連線測試，再由實際外部網路重測工作區、API 鑑權與斷線重連。推論交接核准後才將實際生成、串流取消和工作終態納入遠端驗收。

## 手機瀏覽器

可先確認手機的 ZeroTier 用戶端及 SSH 用戶端是否能維持本機轉送，再用手機瀏覽器開啟本機轉送埠。若要直接在瀏覽器使用私有 HTTPS，候選做法是獨立 HTTPS 閘道，僅綁定 NX 的 ZeroTier 位址，配合已獲授權的成員與防火牆範圍，以及手機原生信任且名稱相符的憑證。

閘道須先驗證外部 Host 和 Origin，再把同來源請求轉送到 ACM 的固定 loopback 端點。既有 ACM 認證、範圍、請求限制、取消與串流契約繼續生效。TLS 設定與憑證驗證完成後，以實體手機及外部網路實測。新增入口服務、憑證信任與網路規則屬部署變更。

## English

Use the existing private ZeroTier network for a pinned SSH local forward. Keep ACM on IPv4 loopback and use its own workspace credential or scoped API key. Verify the Windows client's joined network separately from Central ownership. Obtain the operator's approval for the NX package and member enrollment. Keep the existing LAN route available and avoid default routes, DNS takeover and bridging.

For mobile browsers, first evaluate a client-side SSH forward. A direct private HTTPS endpoint requires a separately authorized gateway bound to the NX ZeroTier address, an exact trusted certificate and name, validated incoming Host and Origin, and an unchanged loopback ACM origin. Verify with a real phone on an external network before claiming availability.

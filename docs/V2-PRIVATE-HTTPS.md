# 私人 HTTPS 工作區

現有 SSH 轉送方式可繼續使用。手機可選擇經私人網路存取 HTTPS 代理，ACM 與 Ollama 的本機監聽方式維持原契約。ZeroTier、其他私人 VPN 或可信的私人 LAN 都可提供傳輸。這份配置需要管理員核准代理、私人名稱解析、憑證與成員存取範圍。

1. 準備只有獲准裝置可到達的 VPN 位址、解析到該位址的名稱，以及名稱相符且受客戶端信任的 TLS 憑證。憑證私鑰只授權代理服務讀取。
2. 先停止控制器並以原版本冷備份。由安裝擁有者執行以下指令再啟動控制器。使用確切 origin，包含非預設埠，結尾省略斜線。

```sh
node tools/rc.mjs private-origin "$ACM_INSTALL_DIR" https://acm.example.test
```

3. 代理只綁定私人網路位址，保留外部的 `Host` 與 `Origin`，將請求代理至 `127.0.0.1:8793`。代理需確認只有獲准的介面與成員能連線。以下是 Caddy 參考配置，`ACM_OVERLAY_IP`、`ACM_TLS_CERT`、`ACM_TLS_KEY` 由代理環境提供。

```caddyfile
{
    admin off
    auto_https disable_redirects
}

https://acm.example.test {
    bind {$ACM_OVERLAY_IP}
    tls {$ACM_TLS_CERT} {$ACM_TLS_KEY}
    reverse_proxy 127.0.0.1:8793
}
```

4. 手機加入私人網路後，開啟 `https://acm.example.test/personal`。登入使用控制器簽發的工作區憑證，API 客戶端使用獨立 Key 及 `https://acm.example.test/v1`。瀏覽器出現憑證警告時先核對憑證鏈與名稱。工作區仍驗證來源及權限，安裝維護、桌面短期登入與遙測寫入維持在原本的本機入口。
5. 以具備私人網路資格的實體手機從行動網路驗證登入、串流及重新連線，另核對非成員無法存取。回復時停用代理，正常停止 ACM 後執行 `node tools/rc.mjs private-origin "$ACM_INSTALL_DIR" off` 再啟動。SSH 轉送仍可使用。

[Caddy 私人位址綁定](https://caddyserver.com/docs/caddyfile/directives/bind) · [反向代理](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) · [TLS 憑證](https://caddyserver.com/docs/caddyfile/directives/tls)

## English

Use a private network with a local reverse proxy, an exact HTTPS hostname and a trusted certificate. Configure the approved origin with `node tools/rc.mjs private-origin <stopped-installation> <https-origin>`, then restart. Keep the ACM listener on loopback. Bind the proxy to the VPN interface address and preserve the original Host and Origin as in the Caddy example. Use the workspace credential at `/personal` and a scoped API key with base URL `/v1`. Verify access from the actual phone and client network. To remove the integration, stop the proxy and use `private-origin <stopped-installation> off` before restarting ACM.

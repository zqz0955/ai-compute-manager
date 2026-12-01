# ACM V2.0 產品整合

Windows 或 Linux 常駐控制器以同一個 Node.js 服務提供個人工作區和管理 Dashboard。個人工作、對話及容量結果保存在控制器的私有 SQLite。Jetson 資源經固定 SSH 身分觀測，模型來源及樣本時間在工作區可查。

個人推論使用已核對的 Ollama 模型摘要和有界參數。可手動或自動選擇符合資格的節點。兩台設備的 CPU 可以各自工作，單一 GPU 任務需獨占個人容量。無法確認終態時保留持久資源標記。受控派送依各自的資源、簽章及清理契約判定。

Windows 無可用引擎時仍能繼續監控。沒有站點設定時只顯示本機資源。個人 API 監聽 IPv4 loopback，可透過既有私有 SSH 轉送使用。外部網路與控制器常駐的限制見[操作手冊](V2-OPERATIONS.md)。

[流程與信任邊界](ARCHITECTURE.md) · [產品與設備支援](COMPATIBILITY.md) · [受控資格](QUALIFICATION-MATRIX.md)

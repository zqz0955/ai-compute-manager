#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Check','Copy','Renew','Api')][string]$Action,
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][string]$Node,
    [Parameter(Mandatory)][string]$NodeSha256,
    [Parameter(Mandatory)][string]$Verifier
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'personal-clipboard.ps1')
$ownerScopes='manage:read,personal:read,personal:run,personal:stop'
$origin='http://127.0.0.1:8793'

function Read-PrivateJson([string]$Path) {
    $item=Get-Item -LiteralPath $Path
    if ($item.PSIsContainer -or $item.Length -gt 1048576 -or
        ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw '檔案身分未通過核對。' }
    return (Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json)
}
function Assert-Private([string]$Path) {
    if (!(Test-Path -LiteralPath $Path -PathType Container)) { throw '私有安裝路徑不存在。' }
    & $Node $Verifier private-root $Path
    if ($LASTEXITCODE -ne 0) { throw '私有路徑核對失敗。' }
}
function Invoke-Token([string[]]$Operation) {
    $output=& $Node (Join-Path $code 'tools/rc.mjs') token @Operation
    if ($LASTEXITCODE -ne 0) { throw '維護工具拒絕此操作。請核對安裝狀態。' }
    return ($output -join [char]10 | ConvertFrom-Json)
}

try {
    if (!(Test-Path -LiteralPath $Verifier -PathType Leaf) -or (Get-FileHash -LiteralPath $Node).Hash -ne $NodeSha256) {
        throw '啟動程式核對失敗。'
    }
    Remove-Item Env:NODE_OPTIONS, Env:NODE_PATH, Env:ACM_TEST_ROOT, Env:ACM_INSTALL_WORKSPACE_FIXTURE -ErrorAction SilentlyContinue
    Assert-Private $Root
    if ($Action -in @('Copy','Api') -and [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
        throw '請使用 ACM 桌面捷徑開啟。'
    }
    $value=$null
    $guard=[IO.File]::Open((Join-Path $Root 'operator.lock'),'OpenOrCreate','ReadWrite','None')
    try {
        $slot=[IO.File]::ReadAllText((Join-Path $Root 'active.txt'))
        if ($slot -cnotmatch '^slot-[a-f0-9]{32}$') { throw '安裝槽識別無效。' }
        $folder=Join-Path $Root $slot
        $install=Join-Path $folder 'installation'
        Assert-Private $folder
        Assert-Private $install
        $code=(Read-PrivateJson (Join-Path $folder 'slot.json')).code
        Assert-Private $code
        $keyPath=Join-Path $folder 'desktop.json'
        $key=Read-PrivateJson $keyPath
        $registry=Read-PrivateJson (Join-Path $install 'tokens.json')
        $row=@($registry.tokens | Where-Object {$_.id -ceq $key.id})
        if ($row.Count -ne 1 -or ($row[0].scopes -join ',') -cne $ownerScopes) { throw '工作區權限需核對。' }
        $active=$null -ne (Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort 8793 -State Listen -ErrorAction SilentlyContinue)
        if ($Action -in @('Renew','Api')) {
            if ($active) { throw '請先從桌面正常停止 ACM，再執行憑證更新或 API 簽發。' }
            if ($Action -eq 'Renew') {
                $receipt=Invoke-Token @('rotate',$install,$key.id,'720')
                if ($receipt.status -cne 'ROTATED' -or $receipt.id -cne $key.id -or
                    ($receipt.scopes -join ',') -cne $ownerScopes) { throw '輪替回條需核對。' }
                $cipher=ConvertTo-SecureString $receipt.token -AsPlainText -Force | ConvertFrom-SecureString
                $record=@{id=$receipt.id;expiresAt=$receipt.expiresAt;encrypted=$cipher} | ConvertTo-Json -Compress
                $pending=Join-Path $folder ('desktop-'+[guid]::NewGuid().ToString('N')+'.json')
                $file=[IO.File]::Open($pending,'CreateNew','Write','None')
                try { $bytes=[Text.Encoding]::UTF8.GetBytes($record); $file.Write($bytes); $file.Flush($true) }
                finally { $file.Dispose() }
                [IO.File]::Move($pending,$keyPath,$true)
                Write-Host '工作區憑證已更新。請從桌面重新啟動 ACM。'
            } else {
                $receipt=Invoke-Token @('issue',$install,('api-'+[guid]::NewGuid().ToString('N')),'personal:run','168')
                if ($receipt.status -cne 'ISSUED' -or ($receipt.scopes -join ',') -cne 'personal:run') {
                    throw 'API 簽發回條需核對。'
                }
                $value=$receipt.token
            }
        } else {
            if ($row[0].expiresAt -ne $key.expiresAt -or $key.expiresAt -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) {
                throw '工作區憑證到期或登錄不同，請使用「更新 ACM V2.0 登入憑證」。'
            }
            $token=[Net.NetworkCredential]::new('',(ConvertTo-SecureString $key.encrypted)).Password
            $digest=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($token))).ToLowerInvariant()
            if ($digest -cne $row[0].sha256 -or $token -cnotmatch '^[A-Za-z0-9_-]{43}$') { throw '工作區憑證與登錄不符。' }
            if ($active) {
                $probe=Invoke-WebRequest ($origin+'/acm/v2/threads') -Headers @{authorization='Bearer '+$token} -NoProxy -MaximumRedirection 0 -TimeoutSec 8
                if ($probe.StatusCode -ne 200) { throw '工作區驗證未通過。' }
            }
            if ($Action -eq 'Check') {
                [pscustomobject]@{status='VALID';expires=[DateTimeOffset]::FromUnixTimeMilliseconds($key.expiresAt).ToLocalTime().ToString('o');
                    scopes=$row[0].scopes;workspaceHttp=$(if($active){200}else{$null})} | ConvertTo-Json -Compress
            } else { $value=$token }
        }
        if ($value) {
            Copy-AcmPrivateText $value
            if ($Action -eq 'Copy') {
                if ($active) { Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList ($origin+'/personal') -WindowStyle Hidden }
                Write-Host '登入憑證已複製。請在本機 ACM 工作區貼入「存取憑證」。'
                if (!$active) { Write-Host 'ACM 目前已停止，可從桌面啟動。' }
            } else {
                Write-Host ('API 憑證已複製，效期 7 天。憑證識別 '+$receipt.id)
                Write-Host '請貼入 OpenAI 相容客戶端，Base URL 為 http://127.0.0.1:8793/v1。'
            }
            Write-Host '此項目排除 Windows 剪貼簿歷程及同步，90 秒後會清除仍相同的內容。'
        }
    } finally { $guard.Dispose() }
    if ($value) { Wait-ClearAcmPrivateText $value }
} catch {
    $reason=$_.Exception.Message
    if ($reason -notmatch '^[\u4e00-\u9fff]') { $reason='操作未完成，請核對目前安裝、服務及 Windows 登入帳號。' }
    Write-Host $reason
    exit 1
}

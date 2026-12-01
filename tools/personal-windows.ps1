#Requires -Version 7.2
[CmdletBinding()]
param(
    [ValidateSet('Start','Stop','Setup','Backup','Restore','Upgrade','UpdateCode','Rollback','ApiKey','Remote','Menu')]
    [string]$Action = 'Start',
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][string]$Node,
    [string]$NodeSha256,
    [string]$Backup,
    [string]$Source,
    [string]$Slot,
    [ValidatePattern('^[a-z][a-z0-9-]{0,23}$')][string]$Peer = 'nx',
    [switch]$NoBrowser
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'personal-clipboard.ps1')
$publisherRoot = Split-Path -Parent $PSScriptRoot
if (-not [IO.Path]::IsPathFullyQualified($Root) -or -not [IO.Path]::IsPathFullyQualified($Node)) {
    throw '候選資料與 Node 必須使用本機絕對路徑。'
}
if ($NodeSha256 -and (Get-FileHash -LiteralPath $Node -Algorithm SHA256).Hash -ne $NodeSha256) {
    throw 'Node SHA-256 不符。'
}
Remove-Item Env:NODE_OPTIONS, Env:NODE_PATH, Env:ACM_TEST_ROOT, Env:ACM_INSTALL_WORKSPACE_FIXTURE -ErrorAction SilentlyContinue

function Invoke-AcmRc([string]$Code, [string[]]$Arguments) {
    $output = & $Node (Join-Path $Code 'tools/rc.mjs') @Arguments
    if ($LASTEXITCODE -ne 0) { throw 'ACM 維護指令被拒絕。請核對上方錯誤。' }
    return ($output -join "`n" | ConvertFrom-Json)
}
function Invoke-AcmPrivateRoot([string]$Path) {
    & $Node (Join-Path $publisherRoot 'tools/personal-live.mjs') private-root $Path
    if ($LASTEXITCODE -ne 0) { throw '候選資料夾未通過私有儲存檢查。' }
}
function Confirm-AcmCode([string]$Code) {
    if (![IO.Path]::IsPathFullyQualified($Code) -or
      !(Test-Path -LiteralPath (Join-Path $Code 'tools/personal-live.mjs') -PathType Leaf) -or
      !(Test-Path -LiteralPath (Join-Path $Code 'tools/rc.mjs') -PathType Leaf)) {
        throw '請指定已驗證的 ACM 程式資料夾。'
    }
    Invoke-AcmPrivateRoot $Code
}
function Test-AcmSlotName([string]$Name) {
    return $Name -match '^slot-[0-9a-f]{32}$'
}
function New-AcmSlot([string]$Code) {
    $name = 'slot-' + [guid]::NewGuid().ToString('N')
    $folder = Join-Path $Root $name
    Invoke-AcmPrivateRoot $folder
    return [pscustomobject]@{ name=$name; folder=$folder; install=(Join-Path $folder 'installation'); code=$Code }
}
function Read-AcmSlot([string]$Name) {
    if (!(Test-AcmSlotName $Name)) { throw '候選資料位置無效。' }
    $folder = Join-Path $Root $Name
    Invoke-AcmPrivateRoot $folder
    $value = Get-Content -LiteralPath (Join-Path $folder 'slot.json') -Raw | ConvertFrom-Json
    if ($value.name -cne $Name -or !(Test-Path -LiteralPath (Join-Path $value.code 'tools/personal-live.mjs') -PathType Leaf)) {
        throw '候選啟動檔位置無效。'
    }
    return [pscustomobject]@{ name=$Name; folder=$folder; install=Join-Path $folder 'installation'; code=$value.code }
}
function Set-AcmActive($Current) {
    $next = Join-Path $Root ('active-' + [guid]::NewGuid().ToString('N') + '.txt')
    [IO.File]::WriteAllText($next,$Current.name)
    [IO.File]::Move($next,$activePath,$true)
}
function Write-AcmKey($Current, $Receipt) {
    $secret = ConvertTo-SecureString $Receipt.token -AsPlainText -Force | ConvertFrom-SecureString
    $data = [ordered]@{ id=$Receipt.id; expiresAt=$Receipt.expiresAt; encrypted=$secret }
    $keyPath = Join-Path $Current.folder 'desktop.json'
    $next = Join-Path $Current.folder ('desktop-' + [guid]::NewGuid().ToString('N') + '.json')
    [IO.File]::WriteAllText($next,($data | ConvertTo-Json -Compress))
    [IO.File]::Move($next,$keyPath,$true)
    return $Receipt.token
}
function Complete-AcmSlot($Current) {
    Confirm-AcmCode $Current.code
    $configuration = Get-Content -LiteralPath (Join-Path $Current.install 'config.json') -Raw | ConvertFrom-Json
    if ($configuration.personal -ne $true -or $configuration.mode -cne 'read-only' -or $configuration.port -ne 8793) {
        throw '候選資料未使用 V2.0 個人模式，原安裝入口保持可用。'
    }
    $version=(Get-Content -LiteralPath (Join-Path $Current.code 'package.json') -Raw | ConvertFrom-Json).version
    if ($version -ne '2.0.0-candidate.1') { $null=Invoke-AcmRc $Current.code @('personal-migrate',$Current.install) }
    $receipt = Invoke-AcmRc $Current.code @('token','issue',$Current.install,('owner-' + [guid]::NewGuid().ToString('N')),
        'manage:read,personal:read,personal:run,personal:stop','720')
    $null = Write-AcmKey $Current $receipt
    $null = Invoke-AcmRc $Current.code @('doctor',$Current.install)
    [IO.File]::WriteAllText((Join-Path $Current.folder 'slot.json'),(@{ name=$Current.name; code=$Current.code } | ConvertTo-Json -Compress))
    Set-AcmActive $Current
}
function Get-AcmKey($Current,[bool]$AllowRotate) {
    $key = Get-Content -LiteralPath (Join-Path $Current.folder 'desktop.json') -Raw | ConvertFrom-Json
    if ($AllowRotate -and $key.expiresAt -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) {
        $receipt = Invoke-AcmRc $Current.code @('token','rotate',$Current.install,$key.id,'720')
        return (Write-AcmKey $Current $receipt)
    }
    return [Net.NetworkCredential]::new('',(ConvertTo-SecureString $key.encrypted)).Password
}
function Confirm-AcmOffline($Current) {
    $lock = Invoke-AcmRc $Current.code @('lock-status',$Current.install)
    if ($lock.status -notin @('NO_LOCK','OWNER_EXITED_BACKUP_REQUIRED')) {
        throw '候選服務仍在執行，或原程序狀態尚待核對。'
    }
}
function New-AcmBackupPath {
    return (Join-Path $Root ('backup-' + [DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0,8)))
}
function Backup-AcmCurrent($Current,[string]$Destination) {
    $null=Invoke-AcmRc $Current.code @('backup',$Current.install,$Destination)
    if ((Invoke-AcmRc $Current.code @('rollback-check',$Current.install,$Destination)).status -cne 'IDENTICAL_SNAPSHOT') {
        throw '目前資料與冷備份不同，已停止切換。'
    }
}
function Restore-AcmSlot($Next,[string]$Snapshot,[string]$Latest) {
    $restored=Invoke-AcmRc $publisherRoot @('restore',$Snapshot,$Next.install,'--retire-from',$Latest)
    if ($restored.status -cne 'RESTORED_OFFLINE' -or $restored.activeTokens -cne 0) {
        throw '還原槽的憑證退休狀態待核對，已停止切換。'
    }
    Complete-AcmSlot $Next
}

if ($Action -eq 'Menu') {
    Write-Host '1. 建立備份   2. 還原備份   3. 升級   4. 備份目前資料並還原舊槽   5. 簽發 API 憑證   6. 開啟私人 SSH 轉送   7. 更新程式（保留憑證）   8. 以舊版程式還原備份'
    switch (Read-Host '選擇操作') {
        '1' { $Action='Backup' }
        '2' { $Action='Restore'; $Backup=Read-Host '備份資料夾完整路徑' }
        '3' { $Action='Upgrade'; $Source=Read-Host '新版已驗證程式資料夾完整路徑' }
        '4' { $Action='Rollback'; $Slot=Read-Host '先前的 slot 名稱' }
        '5' { $Action='ApiKey' }
        '6' { $Action='Remote'; $Peer=Read-Host 'SSH 轉送設備識別（nx 或 nano）' }
        '7' { $Action='UpdateCode'; $Source=Read-Host '新版已驗證程式資料夾完整路徑' }
        '8' { $Action='Restore'; $Backup=Read-Host '對應舊版的備份資料夾完整路徑'; $Source=Read-Host '已驗證的舊版程式資料夾完整路徑'; if(!$Source){throw '請指定舊版程式資料夾。'} }
        default { return }
    }
}
Invoke-AcmPrivateRoot $Root
$activePath = Join-Path $Root 'active.txt'
$apiClipboard=$null
$guard = [IO.File]::Open((Join-Path $Root 'operator.lock'),'OpenOrCreate','ReadWrite','None')
try {
    if (!(Test-Path -LiteralPath $activePath -PathType Leaf)) {
        if ($Action -notin @('Start','Setup')) { throw '請先從桌面安裝 V2.0。' }
        Confirm-AcmCode $publisherRoot
        $current=New-AcmSlot $publisherRoot
        $null=Invoke-AcmRc $current.code @('setup',$current.install,'--monitor-local','--personal')
        Complete-AcmSlot $current
        Write-Host ('候選安裝 ' + $current.name)
    } else {
        $current=Read-AcmSlot ([IO.File]::ReadAllText($activePath))
    }
    switch ($Action) {
        'Remote' { Confirm-AcmCode $current.code }
        'Start' { Confirm-AcmCode $current.code; $token=Get-AcmKey $current $true }
        'Stop' { Confirm-AcmCode $current.code; $token=Get-AcmKey $current $false }
        'Backup' {
            Confirm-AcmCode $current.code
            if (!$Backup) { $Backup=New-AcmBackupPath }
            $result=Invoke-AcmRc $current.code @('backup',$current.install,$Backup)
            [pscustomobject]@{ status=$result.status; backup=$Backup; sqlite=$result.sqlite } | ConvertTo-Json -Depth 8
        }
        'Restore' {
            Confirm-AcmCode $current.code
            if (!$Backup) { throw '請指定既有的候選備份。' }
            Confirm-AcmOffline $current
            $restoreCode=if($Source){$Source}else{$current.code}
            Confirm-AcmCode $restoreCode
            $latest=New-AcmBackupPath
            Backup-AcmCurrent $current $latest
            $next=New-AcmSlot $restoreCode
            Restore-AcmSlot $next $Backup $latest
            Write-Host ('還原完成 ' + $next.name + '，原安裝 ' + $current.name + '，最新冷備份 ' + $latest)
        }
        'Upgrade' {
            Confirm-AcmCode $Source
            if (!$Backup) { $Backup=New-AcmBackupPath }
            $next=New-AcmSlot $Source
            $null=Invoke-AcmRc $next.code @('upgrade',$current.install,$Backup,$next.install)
            Complete-AcmSlot $next
            Write-Host ('升級完成 ' + $next.name + '，原安裝 ' + $current.name + '，備份 ' + $Backup)
        }
        'UpdateCode' {
            Confirm-AcmCode $current.code
            Confirm-AcmCode $Source
            Confirm-AcmOffline $current
            if (!$Backup) { $Backup=New-AcmBackupPath }
            $null=Invoke-AcmRc $current.code @('backup',$current.install,$Backup)
            $null=Invoke-AcmRc $Source @('doctor',$current.install)
            $slotPath=Join-Path $current.folder 'slot.json'
            $id=[guid]::NewGuid().ToString('N')
            [IO.File]::Copy($slotPath,(Join-Path $current.folder ('code-previous-'+$id+'.json')))
            $next=Join-Path $current.folder ('code-update-'+$id+'.json')
            [IO.File]::WriteAllText($next,(@{name=$current.name;code=$Source}|ConvertTo-Json -Compress))
            [IO.File]::Move($next,$slotPath,$true)
            Write-Host ('程式已更新，沿用此資料槽與工作區憑證。冷備份 '+$Backup)
        }
        'Rollback' {
            if ($Slot -ieq $current.name) { throw '請選擇先前的資料槽。' }
            Confirm-AcmCode $current.code
            Confirm-AcmOffline $current
            $previous=Read-AcmSlot $Slot
            Confirm-AcmCode $previous.code
            Confirm-AcmOffline $previous
            if (!$Backup) { $Backup=New-AcmBackupPath }
            Backup-AcmCurrent $current $Backup
            # 從舊資料建立新槽，避免重新啟用在升級後已撤銷的憑證。
            $snapshot=New-AcmBackupPath
            $null=Invoke-AcmRc $previous.code @('backup',$previous.install,$snapshot)
            $next=New-AcmSlot $previous.code
            Restore-AcmSlot $next $snapshot $Backup
            Write-Host ('已還原至 ' + $next.name + '，已簽發新工作區憑證。升級後的資料保存在 ' + $current.name + ' 和 ' + $Backup)
        }
        'ApiKey' {
            Confirm-AcmCode $current.code
            if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') { throw '請使用 ACM 桌面捷徑。' }
            $receipt=Invoke-AcmRc $current.code @('token','issue',$current.install,('api-' + [guid]::NewGuid().ToString('N')),'personal:run','168')
            Copy-AcmPrivateText $receipt.token
            $apiClipboard=$receipt.token
            Write-Host ('7 日 API 憑證已複製。請在 90 秒內貼入客戶端。憑證識別 ' + $receipt.id)
        }
    }
} finally {
    $guard.Dispose()
}
if ($apiClipboard) { Wait-ClearAcmPrivateText $apiClipboard }
if ($Action -in @('Start','Stop','Remote')) {
    $version=(Get-Content -LiteralPath (Join-Path $current.code 'package.json') -Raw | ConvertFrom-Json).version
    $sitePath=Join-Path $Root ('site-'+$version+'.json')
    if (!(Test-Path -LiteralPath $sitePath -PathType Leaf)) { $sitePath=Join-Path $Root 'site.json' }
    if (!(Test-Path -LiteralPath $sitePath -PathType Leaf)) { $sitePath='-' }
    $arguments = @($Action.ToLowerInvariant(),(Join-Path $current.install 'config.json'),$sitePath)
    if ($Action -eq 'Remote') {
        & $Node (Join-Path $current.code 'tools/personal-live.mjs') @arguments $Peer
        exit $LASTEXITCODE
    }
    if ($NoBrowser) { $arguments += '--no-browser' }
    $token | & $Node (Join-Path $current.code 'tools/personal-live.mjs') @arguments
    exit $LASTEXITCODE
}

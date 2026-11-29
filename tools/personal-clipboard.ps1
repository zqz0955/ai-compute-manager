#Requires -Version 7.2

function Copy-AcmPrivateText([string]$Value) {
    if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
        throw '請使用 ACM 桌面捷徑開啟。'
    }
    Add-Type -AssemblyName System.Windows.Forms
    $object = [Windows.Forms.DataObject]::new()
    $object.SetText($Value,[Windows.Forms.TextDataFormat]::UnicodeText)
    # 用 Windows 原生剪貼簿格式排除歷程及跨裝置同步。
    foreach ($format in @('ExcludeClipboardContentFromMonitorProcessing','CanIncludeInClipboardHistory','CanUploadToCloudClipboard')) {
        $object.SetData($format,$false,[IO.MemoryStream]::new([byte[]]::new(4)))
    }
    [Windows.Forms.Clipboard]::SetDataObject($object,$true,8,100)
    if (![Windows.Forms.Clipboard]::GetDataObject().GetDataPresent('ExcludeClipboardContentFromMonitorProcessing',$false)) {
        [Windows.Forms.Clipboard]::Clear()
        throw 'Windows 剪貼簿隱私格式核對失敗。'
    }
}

function Wait-ClearAcmPrivateText([string]$Value) {
    Start-Sleep -Seconds 90
    # 如果使用者已複製其他內容，保留新的剪貼簿內容。
    if ([Windows.Forms.Clipboard]::GetText([Windows.Forms.TextDataFormat]::UnicodeText) -ceq $Value) {
        [Windows.Forms.Clipboard]::Clear()
    }
}

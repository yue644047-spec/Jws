$ErrorActionPreference = 'Stop'
$executablePath = Join-Path $PSScriptRoot 'artifacts/desktop/个人工作台.exe'
if (-not (Test-Path -LiteralPath $executablePath)) { & (Join-Path $PSScriptRoot 'Build-Workbench.ps1') }
$desktopPath = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktopPath '个人工作台.lnk'
if (Test-Path -LiteralPath $shortcutPath) {
  $backupPath = Join-Path $PSScriptRoot ('artifacts/desktop/个人工作台-shortcut-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.lnk')
  Copy-Item -LiteralPath $shortcutPath -Destination $backupPath
}
$shortcutShell = New-Object -ComObject WScript.Shell
$shortcut = $shortcutShell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $executablePath
$shortcut.WorkingDirectory = $PSScriptRoot
$shortcut.IconLocation = Join-Path $PSScriptRoot 'desktop/assets/workbench.ico'
$shortcut.Description = '个人工作台 · 由 DeepSeek Harness 统一调度'
$shortcut.Save()
Write-Output ('已创建桌面入口：' + $shortcutPath)

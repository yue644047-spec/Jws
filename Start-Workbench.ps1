param(
  [string]$KernelRoot = (Join-Path (Split-Path $PSScriptRoot -Parent) 'deepseek-harness'),
  [string]$DataDir,
  [string]$ScreenshotPath,
  [switch]$DevTools,
  [switch]$Panel
)
$ErrorActionPreference = 'Stop'
$nodeCommand = Get-Command node -ErrorAction Stop
$electronPath = & $nodeCommand.Source -e "const p=require.resolve('electron',{paths:[require('node:path').join(process.argv[1],'apps/desktop')]});process.stdout.write(require(p));" $KernelRoot
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $electronPath)) { throw '未找到 DSH 已安装的 Electron。请先在 deepseek-harness 中安装依赖。' }
$env:WORKBENCH_NODE = $nodeCommand.Source
$env:ELECTRON_RUN_AS_NODE = $null
# Default view is the personal workbench; -Panel opens the Jws panel only.
$env:WORKBENCH_VIEW = if ($Panel) { 'panel' } else { 'workbench' }
if ($DataDir) { $env:WORKBENCH_DATA_DIR = [System.IO.Path]::GetFullPath($DataDir) }
if ($ScreenshotPath) { $env:WORKBENCH_SCREENSHOT = [System.IO.Path]::GetFullPath($ScreenshotPath) }
if ($DevTools) { $env:WORKBENCH_DEVTOOLS = '1' }
$appPath = Join-Path $PSScriptRoot 'desktop'
Start-Process -FilePath $electronPath -ArgumentList ('"' + $appPath + '"') -WorkingDirectory $PSScriptRoot -WindowStyle Normal

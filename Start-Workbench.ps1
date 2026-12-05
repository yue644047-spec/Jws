param(
  [string]$DataDir,
  [string]$ScreenshotPath,
  [switch]$DevTools,
  [switch]$Panel,
  [switch]$Dev
)
$ErrorActionPreference = 'Stop'
try {
  $nodeCommand = Get-Command node -ErrorAction Stop
  $electronPath = & $nodeCommand.Source -e "const p=require.resolve('electron',{paths:[require('node:path').join(process.argv[1],'desktop')]});process.stdout.write(require(p));" $PSScriptRoot
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $electronPath)) {
    throw '未找到 Jws 本地安装的 Electron，请先在 Jws 根目录执行 pnpm install。'
  }

  # Attempt to wake an existing responsive Jws Studio instance first.
  $wakeFile = Join-Path $PSScriptRoot 'artifacts\desktop\wake.json'
  if (Test-Path -LiteralPath $wakeFile) {
    try {
      $wake = Get-Content -LiteralPath $wakeFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($wake.pid -and $wake.port -and $wake.secret) {
        $proc = Get-Process -Id ([int]$wake.pid) -ErrorAction SilentlyContinue
        if ($proc -and $proc.MainWindowHandle -ne 0) {
          $res = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $wake.port + "/wake") -Method Post -Headers @{ 'x-jws-wake-secret' = [string]$wake.secret } -TimeoutSec 2
          if ($res -and $res.ok -eq $true) {
            exit 0
          }
        }
      }
    } catch {
      # Unresponsive or stale lock: clean up below and cold-start fresh.
    }
  }

  # Clean up any unresponsive or orphaned Jws Electron / workbench host before starting fresh.
  $appDir = Join-Path $PSScriptRoot 'desktop'
  $staleProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    ($_.Name -match '^electron\.exe$' -and $_.CommandLine -like "*$appDir*") -or
    ($_.Name -match '^node\.exe$' -and $_.CommandLine -like "*$PSScriptRoot*workbench*")
  }
  foreach ($sp in $staleProcs) {
    Stop-Process -Id $sp.ProcessId -Force -ErrorAction SilentlyContinue
  }
  if ($staleProcs) {
    Start-Sleep -Milliseconds 350
  }
  $userDataDir = if ($DataDir) { Join-Path ([System.IO.Path]::GetFullPath($DataDir)) 'electron' } else { Join-Path $PSScriptRoot 'hub\data\workbench\electron' }
  foreach ($lockName in @('SingletonLock', 'SingletonSocket', 'SingletonCookie')) {
    $lockPath = Join-Path $userDataDir $lockName
    if (Test-Path -LiteralPath $lockPath) {
      Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
    }
  }

  $env:WORKBENCH_NODE = $nodeCommand.Source
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  $env:WORKBENCH_VIEW = if ($Panel) { 'panel' } else { 'workbench' }
  if ($Dev) { $env:WORKBENCH_DEV = '1' } else { Remove-Item Env:WORKBENCH_DEV -ErrorAction SilentlyContinue }
  if ($DataDir) { $env:WORKBENCH_DATA_DIR = [System.IO.Path]::GetFullPath($DataDir) }
  if ($ScreenshotPath) { $env:WORKBENCH_SCREENSHOT = [System.IO.Path]::GetFullPath($ScreenshotPath) }
  if ($DevTools) { $env:WORKBENCH_DEVTOOLS = '1' }

  Start-Process -FilePath $electronPath -ArgumentList ('"' + $appDir + '"') -WorkingDirectory $PSScriptRoot -WindowStyle Normal
} catch {
  if ($env:WORKBENCH_LAUNCHER_ERR) {
    [System.IO.File]::WriteAllText($env:WORKBENCH_LAUNCHER_ERR, $_.Exception.Message, [System.Text.UTF8Encoding]::new($false))
  }
  throw
}

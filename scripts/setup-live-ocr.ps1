param([switch]$Start)
$ErrorActionPreference = 'Stop'
$taskRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$taskInstall = [IO.Path]::GetFullPath((Join-Path $taskRoot 'artifacts\live-interaction\umi'))
if (-not $taskInstall.StartsWith($taskRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'OCR 安装目录越界' }
New-Item -ItemType Directory -Force -Path $taskInstall | Out-Null
$taskArchive = Join-Path $taskInstall 'Umi-OCR_Rapid_v2.1.5.7z.exe'
$taskHash = '659c55896c32a5e019dc7bde1713d0e5c73186a2c653bed84c4480fa1795b722'
$taskExe = Join-Path $taskInstall 'Umi-OCR_Rapid_v2.1.5\Umi-OCR.exe'
if (-not (Test-Path -LiteralPath $taskExe)) {
  if (-not (Test-Path -LiteralPath $taskArchive)) {
    Write-Output '正在从 Umi-OCR 官方仓库下载 Rapid 便携版…'
    $taskPartial = $taskArchive + '.partial'
    Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/hiroi-sora/Umi-OCR/releases/download/v2.1.5/Umi-OCR_Rapid_v2.1.5.7z.exe' -OutFile $taskPartial
    if ((Get-FileHash -LiteralPath $taskPartial -Algorithm SHA256).Hash.ToLowerInvariant() -ne $taskHash) { throw 'Umi-OCR 校验失败，未运行下载文件' }
    Move-Item -LiteralPath $taskPartial -Destination $taskArchive -Force
  }
  if ((Get-FileHash -LiteralPath $taskArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $taskHash) { throw 'Umi-OCR 校验失败，未运行下载文件' }
  $taskExtract = Start-Process -FilePath $taskArchive -ArgumentList @('-y', ('-o' + $taskInstall)) -WindowStyle Hidden -Wait -PassThru
  if ($taskExtract.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $taskExe)) { throw 'Umi-OCR 解压未完成，请检查 artifacts/live-interaction/umi' }
}
Write-Output ('OCR 已准备：' + $taskExe)
if ($Start) {
  Start-Process -FilePath $taskExe -ArgumentList '--hide' -WorkingDirectory (Split-Path $taskExe -Parent) -WindowStyle Hidden | Out-Null
  Write-Output '已请求启动 Umi-OCR 本机服务。默认地址 http://127.0.0.1:1224'
}

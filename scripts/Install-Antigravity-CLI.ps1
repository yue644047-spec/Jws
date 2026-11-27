param([string]$ExistingArchive)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$artifactRoot = Join-Path $projectRoot 'artifacts\antigravity-cli'
$version = '1.5.17'
$expectedHash = '04df1f1c5eb4e60ad6cd26c4419645097b702aefee153e3fa0597f04749ad2c5'
$url = 'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.17/agy_cli_windows_x64.zip'
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw '此安装脚本仅支持 Windows x64；请使用 Antigravity 官方安装说明。' }
New-Item -ItemType Directory -Path $artifactRoot -Force | Out-Null
$nonce = [Guid]::NewGuid().ToString('N')
$archivePath = if ($ExistingArchive) { (Resolve-Path -LiteralPath $ExistingArchive).Path } else { Join-Path $artifactRoot ("download-$version-$nonce.zip") }
$target = Join-Path $artifactRoot ("$version-$nonce")
if (-not $ExistingArchive) {
  Write-Output '正在从 Antigravity 官方 GitHub 下载 CLI 并校验 SHA-256…'
  Invoke-WebRequest -Uri $url -OutFile $archivePath -TimeoutSec 180
}
$actualHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualHash -ne $expectedHash) { throw '下载文件校验失败，未解压或运行。' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($archivePath)
try {
  $targetPrefix = [IO.Path]::GetFullPath($target).TrimEnd('\') + '\'
  $size = 0L
  foreach ($entry in $zip.Entries) {
    $path = [IO.Path]::GetFullPath((Join-Path $target $entry.FullName))
    if (-not $path.StartsWith($targetPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw '压缩包包含越界路径，已停止。' }
    $size += $entry.Length
    if ($size -gt 1000000000) { throw '压缩包解压体积超过限制。' }
    $unixType = ($entry.ExternalAttributes -shr 16) -band 0xF000
    if ($unixType -eq 0xA000) { throw '压缩包含符号链接，已停止。' }
  }
  [IO.Compression.ZipFileExtensions]::ExtractToDirectory($zip, $target)
} finally { $zip.Dispose() }
$executables = @(Get-ChildItem -LiteralPath $target -File -Recurse | Where-Object { $_.Name -in @('agy.exe', 'antigravity.exe') })
if ($executables.Count -ne 1) { throw '压缩包没有唯一的 CLI 可执行文件，请检查解压结果。' }
if (-not $ExistingArchive) { Remove-Item -LiteralPath $archivePath }
Write-Output ('已安装：' + $executables[0].FullName)
Write-Output '请在可交互的终端首次运行该命令并登录；Jws 会在启动时检测 CLI。'

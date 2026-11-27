$ErrorActionPreference = 'Stop'
$assetsPath = Join-Path $PSScriptRoot 'desktop/assets'
$outputPath = Join-Path $PSScriptRoot 'artifacts/desktop'
[System.IO.Directory]::CreateDirectory($assetsPath) | Out-Null
[System.IO.Directory]::CreateDirectory($outputPath) | Out-Null
Add-Type -AssemblyName System.Drawing
$bitmap = New-Object System.Drawing.Bitmap 256,256
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$graphics.Clear([System.Drawing.ColorTranslator]::FromHtml('#141918'))
$brush = New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml('#B3DFC6'))
$font = New-Object System.Drawing.Font 'Segoe UI',142,([System.Drawing.FontStyle]::Bold),([System.Drawing.GraphicsUnit]::Pixel)
$graphics.DrawString('j.', $font, $brush, 48,26)
$bitmap.Save((Join-Path $assetsPath 'workbench.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$icon = [System.Drawing.Icon]::FromHandle($bitmap.GetHicon())
$stream = [System.IO.File]::Create((Join-Path $assetsPath 'workbench.ico'))
$icon.Save($stream)
$stream.Dispose(); $icon.Dispose(); $font.Dispose(); $brush.Dispose(); $graphics.Dispose(); $bitmap.Dispose()
$compilerPath = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (-not (Test-Path -LiteralPath $compilerPath)) { $compilerPath = Join-Path $env:WINDIR 'Microsoft.NET/Framework/v4.0.30319/csc.exe' }
$executablePath = Join-Path $outputPath '个人工作台.exe'
& $compilerPath /nologo /codepage:65001 /target:winexe /reference:System.Windows.Forms.dll ('/win32icon:' + (Join-Path $assetsPath 'workbench.ico')) ('/out:' + $executablePath) (Join-Path $PSScriptRoot 'desktop/Launcher.cs')
if ($LASTEXITCODE -ne 0) { throw '工作台启动器编译失败' }
& $executablePath --check
if ($LASTEXITCODE -ne 0) { throw '工作台启动器检查失败' }
Write-Output ('已构建：' + $executablePath)

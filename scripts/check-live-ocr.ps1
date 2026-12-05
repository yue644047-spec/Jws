$ErrorActionPreference = 'Stop'
$taskRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$taskOutput = Join-Path $taskRoot 'artifacts\live-interaction'
New-Item -ItemType Directory -Force -Path $taskOutput | Out-Null
Add-Type -AssemblyName System.Drawing
$taskBitmap = New-Object Drawing.Bitmap(840, 280)
$taskGraphics = [Drawing.Graphics]::FromImage($taskBitmap)
$taskFont = New-Object Drawing.Font('Microsoft YaHei UI', 23)
$taskBrush = New-Object Drawing.SolidBrush([Drawing.Color]::FromArgb(245,245,245))
try {
  $taskGraphics.Clear([Drawing.Color]::FromArgb(20,24,32))
  $taskGraphics.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $taskGraphics.DrawString('小鹿：现在做到哪一步了？', $taskFont, $taskBrush, 24, 28)
  $taskGraphics.DrawString('阿橙：能不能加一个深色模式？', $taskFont, $taskBrush, 24, 104)
  $taskGraphics.DrawString('系统：欢迎进入直播间', $taskFont, $taskBrush, 24, 180)
  $taskBitmap.Save((Join-Path $taskOutput 'ocr-calibration.png'), [Drawing.Imaging.ImageFormat]::Png)
} finally { $taskBrush.Dispose(); $taskFont.Dispose(); $taskGraphics.Dispose(); $taskBitmap.Dispose() }
Write-Output '已生成中文弹幕识别测试图片（不包含直播间或私人内容）'

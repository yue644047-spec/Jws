param([string]$ConfigPath)
$ErrorActionPreference = 'Stop'
$entry = Join-Path $PSScriptRoot 'hub/src/index.ts'
if ($ConfigPath) {
  node $entry --config $ConfigPath
} else {
  node $entry
}

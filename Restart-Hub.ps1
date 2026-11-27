$ErrorActionPreference = 'Stop'
$rootPath = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$entryPath = Join-Path $rootPath 'hub/src/index.ts'
$configPath = Join-Path $rootPath 'hub/config.json'
if (-not (Test-Path -LiteralPath $configPath)) { throw 'Start Jws once to create its config before using this restart helper.' }
$hubConfig = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
if ($null -eq $hubConfig.dashboardPort) { $hubConfig | Add-Member -NotePropertyName dashboardPort -NotePropertyValue 7787 }
$hubPorts = @([int]$hubConfig.port)
if ($hubConfig.dashboardPort) { $hubPorts += [int]$hubConfig.dashboardPort }
$owners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $hubPorts -contains $_.LocalPort } | Select-Object -ExpandProperty OwningProcess -Unique)
if ($owners.Count -gt 1) { throw 'The configured ports have different owners. No process was stopped.' }
if ($owners.Count -eq 1) {
  $oldHub = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $owners[0])
  $expectedEntry = [System.IO.Path]::GetFullPath($entryPath).Replace('/', '\')
  $actualCommand = [string]$oldHub.CommandLine
  $actualCommand = $actualCommand.Replace('/', '\')
  $absoluteEntryMatches = $actualCommand.IndexOf($expectedEntry, [StringComparison]::OrdinalIgnoreCase) -ge 0
  $relativeEntryMatches = $actualCommand -match '(?i)(?:^|[\s"])(?:\.\\)?(?:hub\\)?src\\index\.ts(?:[\s"]|$)'
  if ($oldHub.Name -ne 'node.exe' -or (-not $absoluteEntryMatches -and -not $relativeEntryMatches)) { throw 'Port owner has an unrecognized entry. No process was stopped.' }
  # Relative launch paths are accepted only after this workspace's unique token
  # authenticates to that Jws receiver. Never display the token or API body.
  $identity = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $hubConfig.port + '/api/health') -TimeoutSec 2
  $verifiedStats = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $hubConfig.port + '/api/stats') -Headers @{ Authorization = 'Bearer ' + $hubConfig.token } -TimeoutSec 2
  if ($identity.protocol -ne 'jws-push-v1' -or $null -eq $verifiedStats.total) { throw 'Workspace authentication did not match. No process was stopped.' }
  Stop-Process -Id $oldHub.ProcessId -ErrorAction Stop
  Wait-Process -Id $oldHub.ProcessId -ErrorAction SilentlyContinue
}
$logsPath = Join-Path $rootPath 'artifacts'
[System.IO.Directory]::CreateDirectory($logsPath) | Out-Null
$newHub = Start-Process -FilePath (Get-Command node).Source -ArgumentList ('"' + $entryPath + '"') -WorkingDirectory $rootPath -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logsPath 'hub-current.stdout.log') -RedirectStandardError (Join-Path $logsPath 'hub-current.stderr.log')
for ($attempt = 0; $attempt -lt 40; $attempt++) {
  try {
    $health = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $hubConfig.port + '/api/health') -TimeoutSec 1
    if ($health.ok -and $health.version -eq '0.10.0') { Write-Output ('Jws ' + $health.version + ' ready; process ' + $newHub.Id + '; dashboard http://127.0.0.1:' + $hubConfig.dashboardPort + '/#mobile'); exit 0 }
  } catch { }
  Start-Sleep -Milliseconds 250
}
throw 'The new hub did not become healthy. Check artifacts/hub-current.stderr.log. Existing data was preserved.'

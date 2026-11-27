param([string]$BaseUrl = 'https://api.deepseek.com/v1', [string]$Model)
$ErrorActionPreference = 'Stop'
$apiUri = [Uri]$BaseUrl
if ($apiUri.Scheme -ne 'https' -or $apiUri.UserInfo -or $apiUri.Query -or $apiUri.Fragment) { throw 'Use an HTTPS base URL without credentials or query parameters.' }
if ($Model -and ($Model -notmatch 'deepseek' -or $Model -notmatch '^[-\w./:]{1,160}$')) { throw 'Use the DeepSeek model ID supplied by the provider.' }
$secureApiKey = Read-Host 'DeepSeek API key (typing hidden)' -AsSecureString
$apiKeyText = [System.Net.NetworkCredential]::new('', $secureApiKey).Password
if ($apiKeyText.Length -lt 16 -or $apiKeyText -match '\s') { throw 'The API key is empty or contains whitespace.' }
$credentialPath = Join-Path $PSScriptRoot 'hub/model-api.env'
[System.IO.File]::WriteAllText($credentialPath, ('DEEPSEEK_API_KEY=' + $apiKeyText + [Environment]::NewLine), [System.Text.UTF8Encoding]::new($false))
$apiKeyText = $null
$secureApiKey.Dispose()
$configArgs = @('--base-url', $BaseUrl, '--credential-file', $credentialPath)
if ($Model) { $configArgs += @('--model', $Model) }
node (Join-Path $PSScriptRoot 'scripts/configure-deepseek-api.mjs') @configArgs
if ($LASTEXITCODE -ne 0) { throw 'The connection check failed. The key was not printed. Check the API address and provider status.' }
Write-Host 'DeepSeek configured. Restart the Jws hub to apply it.'

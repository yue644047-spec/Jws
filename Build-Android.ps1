param(
    [string]$AndroidSdk = $env:ANDROID_HOME,
    [string]$JavaHome = $env:JAVA_HOME
)

$ErrorActionPreference = 'Stop'
if (-not $AndroidSdk) { $AndroidSdk = $env:ANDROID_SDK_ROOT }
if (-not $AndroidSdk -or -not $JavaHome) { throw 'Set ANDROID_HOME (or ANDROID_SDK_ROOT) and JAVA_HOME. Requires SDK 35, Build Tools 35.0.1, JDK 17 or 21.' }
$taskRoot = $PSScriptRoot
$taskSource = Join-Path $taskRoot 'android/app/src/main'
$taskSdkJar = Join-Path $AndroidSdk 'platforms/android-35/android.jar'
$taskTools = Join-Path $AndroidSdk 'build-tools/35.0.1'
$taskJavac = Join-Path $JavaHome 'bin/javac.exe'
$taskJar = Join-Path $JavaHome 'bin/jar.exe'
$taskKeytool = Join-Path $JavaHome 'bin/keytool.exe'
foreach ($taskRequired in @($taskSdkJar, $taskJavac, $taskJar, $taskKeytool, (Join-Path $taskTools 'aapt2.exe'), (Join-Path $taskTools 'd8.bat'), (Join-Path $taskTools 'zipalign.exe'), (Join-Path $taskTools 'apksigner.bat'))) {
    if (-not (Test-Path -LiteralPath $taskRequired)) { throw "Missing build tool: $taskRequired" }
}

function Invoke-AndroidTool {
    param([string]$Executable, [string[]]$Arguments)
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Build failed with exit code $LASTEXITCODE at $Executable" }
}

# Every build has a separate workspace; no recursive deletion or external SDK writes.
$taskArtifacts = Join-Path $taskRoot 'artifacts/android'
$taskBuild = Join-Path $taskArtifacts ('build-' + [guid]::NewGuid().ToString('N'))
$taskGenerated = Join-Path $taskBuild 'generated'
$taskClasses = Join-Path $taskBuild 'classes'
$taskDex = Join-Path $taskBuild 'dex'
foreach ($taskDirectory in @($taskArtifacts, $taskBuild, $taskGenerated, $taskClasses, $taskDex)) {
    New-Item -ItemType Directory -Path $taskDirectory -Force | Out-Null
}
$taskUtf8 = [System.Text.UTF8Encoding]::new($false)
$taskManifest = Join-Path $taskBuild 'AndroidManifest.xml'
$taskManifestText = [IO.File]::ReadAllText((Join-Path $taskSource 'AndroidManifest.xml'))
$taskManifestText = $taskManifestText.Replace('<manifest ', '<manifest package="com.jws.collector" ').Replace('<application', '<application android:debuggable="true"')
[IO.File]::WriteAllText($taskManifest, $taskManifestText, $taskUtf8)
$taskCompiled = Join-Path $taskBuild 'resources.zip'
$taskUnsigned = Join-Path $taskBuild 'unsigned.apk'
$taskAligned = Join-Path $taskBuild 'aligned.apk'
$taskSigned = Join-Path $taskBuild 'signed.apk'

Write-Host 'Compiling Android resources and Java sources...'
Invoke-AndroidTool -Executable (Join-Path $taskTools 'aapt2.exe') -Arguments @('compile', '--dir', (Join-Path $taskSource 'res'), '-o', $taskCompiled)
Invoke-AndroidTool -Executable (Join-Path $taskTools 'aapt2.exe') -Arguments @('link', '-o', $taskUnsigned, '--manifest', $taskManifest, '-I', $taskSdkJar, '--java', $taskGenerated, '--min-sdk-version', '29', '--target-sdk-version', '35', '--version-code', '3', '--version-name', '0.3.0', $taskCompiled)
$taskSources = @((Get-ChildItem -LiteralPath (Join-Path $taskSource 'java') -Recurse -Filter '*.java').FullName) + @((Get-ChildItem -LiteralPath $taskGenerated -Recurse -Filter '*.java').FullName)
$taskSourceList = Join-Path $taskBuild 'sources.txt'
$taskQuotedSources = ($taskSources | ForEach-Object { '"' + $_.Replace('\', '/') + '"' }) -join [Environment]::NewLine
[IO.File]::WriteAllText($taskSourceList, $taskQuotedSources, $taskUtf8)
Invoke-AndroidTool -Executable $taskJavac -Arguments @('--release', '17', '-encoding', 'UTF-8', '-classpath', $taskSdkJar, '-d', $taskClasses, ('@' + $taskSourceList))
$taskClassesJar = Join-Path $taskBuild 'classes.jar'
Invoke-AndroidTool -Executable $taskJar -Arguments @('--create', '--file', $taskClassesJar, '-C', $taskClasses, '.')

# d8.bat/apksigner.bat resolve Java using JAVA_HOME; use the explicit script argument.
$taskPreviousJava = $env:JAVA_HOME
try {
    $env:JAVA_HOME = $JavaHome
    Invoke-AndroidTool -Executable (Join-Path $taskTools 'd8.bat') -Arguments @('--min-api', '29', '--lib', $taskSdkJar, '--lib', (Join-Path $taskTools 'core-lambda-stubs.jar'), '--output', $taskDex, $taskClassesJar)
    $taskDexFiles = @((Get-ChildItem -LiteralPath $taskDex -Filter '*.dex').Name)
    foreach ($taskDexFile in $taskDexFiles) {
        Invoke-AndroidTool -Executable $taskJar -Arguments @('--update', '--file', $taskUnsigned, '-C', $taskDex, $taskDexFile)
    }
    Invoke-AndroidTool -Executable (Join-Path $taskTools 'zipalign.exe') -Arguments @('-f', '-p', '4', $taskUnsigned, $taskAligned)
    $taskDebugKey = Join-Path $taskArtifacts 'debug.keystore'
    if (-not (Test-Path -LiteralPath $taskDebugKey)) {
        Invoke-AndroidTool -Executable $taskKeytool -Arguments @('-genkeypair', '-keystore', $taskDebugKey, '-storepass', 'android', '-keypass', 'android', '-alias', 'androiddebugkey', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000', '-dname', 'CN=Android Debug,O=Android,C=US', '-noprompt')
    }
    Invoke-AndroidTool -Executable (Join-Path $taskTools 'apksigner.bat') -Arguments @('sign', '--ks', $taskDebugKey, '--ks-key-alias', 'androiddebugkey', '--ks-pass', 'pass:android', '--key-pass', 'pass:android', '--out', $taskSigned, $taskAligned)
    Invoke-AndroidTool -Executable (Join-Path $taskTools 'apksigner.bat') -Arguments @('verify', '--verbose', $taskSigned)
} finally { $env:JAVA_HOME = $taskPreviousJava }

$taskOutput = Join-Path $taskArtifacts 'Jws-android-debug.apk'
Copy-Item -LiteralPath $taskSigned -Destination $taskOutput -Force
Write-Host "Android debug APK: $taskOutput"
Get-FileHash -LiteralPath $taskOutput -Algorithm SHA256 | Select-Object Hash, Path

# Builds the signed Android app -> Marginalia.apk in the project folder. See ANDROID.md.
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot
$android = Join-Path $root "android"
if (-not (Test-Path "$android\signing\marginalia.jks")) { throw "The signing key is missing: put your copy back in android\signing (see ANDROID.md)." }
if (-not (Test-Path "$android\local.properties")) {
  "sdk.dir=" + ("$env:LOCALAPPDATA\Android\Sdk" -replace "\\", "/") | Out-File "$android\local.properties" -Encoding ascii
}
$env:JAVA_HOME = "$env:ProgramFiles\Android\Android Studio\jbr"
# Java can fail to open its internal socket in some TEMP folders ("Unable to establish loopback connection")
$tmp = "$android\.gradle\tmp"
New-Item -ItemType Directory -Force $tmp | Out-Null
$env:JAVA_TOOL_OPTIONS = "-Djdk.net.unixdomain.tmpdir=`"$tmp`""
Push-Location $android
try {
  $ErrorActionPreference = "Continue"
  & .\gradlew.bat --no-daemon -q assembleRelease
  if ($LASTEXITCODE) { throw "The build failed." }
} finally { Pop-Location }
Copy-Item "$android\app\build\outputs\apk\release\app-release.apk" "$root\Marginalia.apk" -Force
Write-Host "Done: $root\Marginalia.apk"

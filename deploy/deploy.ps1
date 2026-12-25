# Puts Marginalia on your Oracle Cloud server (see DEPLOY.md). Run from PowerShell on the PC.
#
#   First time (code + your whole library + settings):
#     .\deploy\deploy.ps1 -Mode first  -Server 1.2.3.4 -Key C:\Users\you\.ssh\oracle.key
#   After changing the code (your library on the server is left alone):
#     .\deploy\deploy.ps1 -Mode update -Server 1.2.3.4 -Key C:\Users\you\.ssh\oracle.key
#   Copy the server's library back to this PC as a backup .tar file:
#     .\deploy\deploy.ps1 -Mode backup -Server 1.2.3.4 -Key C:\Users\you\.ssh\oracle.key
param(
    [Parameter(Mandatory)][ValidateSet("first", "update", "backup")][string]$Mode,
    [Parameter(Mandatory)][string]$Server,
    [Parameter(Mandatory)][string]$Key,
    [string]$Domain = "",     # default: <ip>.sslip.io, a free name that points at the server
    [switch]$NewPassword,     # update: ask for a new site password
    [switch]$Force            # first: replace a library that is already on the server
)
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$tmp = Join-Path $env:TEMP "marginalia-deploy"
New-Item -ItemType Directory -Force $tmp | Out-Null
if (-not $Domain) { $Domain = ($Server -replace "\.", "-") + ".sslip.io" }
$target = "ubuntu@$Server"
$sshArgs = @("-i", $Key, "-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=30")

function Invoke-Remote([string]$cmd) {
    & ssh @sshArgs $target $cmd
    if ($LASTEXITCODE -ne 0) { throw "Command on the server failed: $cmd" }
}
function Send-File([string]$file, [string]$dest) {
    & scp @sshArgs $file "${target}:$dest"
    if ($LASTEXITCODE -ne 0) { throw "Upload failed: $file" }
}
function New-Tar([string]$out, [string[]]$items) {
    & "$env:SystemRoot\System32\tar.exe" -cf $out --exclude=__pycache__ --exclude=.venv -C $root @items
    if ($LASTEXITCODE -ne 0) { throw "Could not pack $out" }
}

if ($Mode -eq "backup") {
    $stamp = Get-Date -Format "yyyy-MM-dd_HHmm"
    $out = Join-Path $root "marginalia-backup-$stamp.tar"
    Write-Host "Packing the library on the server (the site pauses for a moment)..."
    Invoke-Remote "sudo systemctl stop marginalia; tar -cf /tmp/backup.tar -C ~/marginalia data; sudo systemctl start marginalia"
    & scp @sshArgs "${target}:/tmp/backup.tar" $out
    if ($LASTEXITCODE -ne 0) { throw "Download failed" }
    Invoke-Remote "rm -f /tmp/backup.tar"
    Write-Host "Backup saved: $out"
    exit 0
}

if ($Mode -eq "first") {
    $has = (& ssh @sshArgs $target "test -f ~/marginalia/data/marginalia.db && echo yes") -join ""
    if ($has -eq "yes" -and -not $Force) {
        throw "The server already has a library (books added there would be lost). Use -Mode update, or add -Force to replace it."
    }
}

# settings for the server: your .env (Gemini key etc.) plus the site password
$envFile = $null
if ($Mode -eq "first" -or $NewPassword) {
    $p1 = Read-Host "Choose a password for the website" -AsSecureString
    $p2 = Read-Host "Type it again" -AsSecureString
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($p1))
    $plain2 = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($p2))
    if ($plain -ne $plain2) { throw "The passwords don't match." }
    if ($plain.Length -lt 8) { throw "Use at least 8 characters." }
    $lines = @()
    if (Test-Path "$root\.env") { $lines = Get-Content "$root\.env" | Where-Object { $_ -notmatch "^\s*(MARGINALIA_PASSWORD|OLLAMA_)" } }
    $lines += "MARGINALIA_PASSWORD=$plain"
    $envFile = Join-Path $tmp "env.upload"
    [IO.File]::WriteAllText($envFile, (($lines -join "`n") + "`n"))
}

try {
    Write-Host "Building the reader app..."
    Push-Location "$root\frontend"; npm run build | Out-Null; $ok = $LASTEXITCODE; Pop-Location
    if ($ok -ne 0) { throw "Frontend build failed (run 'npm run build' in frontend to see why)" }

    Write-Host "Packing the code..."
    $code = Join-Path $tmp "code.tar"
    $items = @("backend/app", "backend/requirements.txt", "frontend/dist", "tools", "deploy") +
        (Get-ChildItem $root -Filter *.md | ForEach-Object { $_.Name })
    New-Tar $code $items
    Invoke-Remote "mkdir -p ~/marginalia"
    Send-File $code "/tmp/code.tar"
    if ($envFile) { Send-File $envFile "marginalia/.env.upload" }

    if ($Mode -eq "first") {
        Write-Host "Packing your library (about 550 MB; uploading takes a while)..."
        $data = Join-Path $tmp "data.tar"
        New-Tar $data @("data")
        Send-File $data "/tmp/data.tar"
        Invoke-Remote "sudo systemctl stop marginalia 2>/dev/null; rm -rf ~/marginalia/data && tar -xf /tmp/data.tar -C ~/marginalia && rm /tmp/data.tar"
    }

    Write-Host "Installing on the server..."
    Invoke-Remote "rm -rf ~/marginalia/backend/app ~/marginalia/frontend/dist && tar -xf /tmp/code.tar -C ~/marginalia && rm /tmp/code.tar && bash ~/marginalia/deploy/setup.sh $Domain"
    Write-Host ""
    Write-Host "  Marginalia is live at https://$Domain"
    Write-Host "  (the first visit can take ~30 seconds while the HTTPS certificate is issued)"
}
finally {
    if ($envFile -and (Test-Path $envFile)) { Remove-Item $envFile -Force }
    Remove-Item (Join-Path $tmp "*.tar") -Force -ErrorAction SilentlyContinue
}

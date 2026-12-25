# Starts Marginalia on http://localhost:8000 (and on your Wi-Fi address for your phone).
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
Set-Location $root

if (-not (Test-Path "$root\.env")) { Copy-Item "$root\.env.example" "$root\.env"; Write-Host "Created .env - add your GEMINI_API_KEY there for the best answers." }

$dist = "$root\frontend\dist\index.html"
$newest = Get-ChildItem "$root\frontend\src" -Recurse -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not (Test-Path $dist) -or $newest.LastWriteTime -gt (Get-Item $dist).LastWriteTime) {
    Write-Host "Building the reader app..."
    Push-Location "$root\frontend"; npm run build | Out-Null; Pop-Location
}

$ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" -and $_.PrefixOrigin -ne "WellKnown" } |
    Select-Object -First 1).IPAddress
Write-Host ""
Write-Host "  Marginalia is running:"
Write-Host "    On this PC:   http://localhost:8000"
if ($ip) { Write-Host "    On your phone (same Wi-Fi): http://${ip}:8000" }
Write-Host "  Press Ctrl+C to stop."
Write-Host ""

Set-Location "$root\backend"
& "$root\backend\.venv\Scripts\python.exe" -m uvicorn app.main:app --host 0.0.0.0 --port 8000

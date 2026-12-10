# Starts the WoW Forever AH tracker: polls the Blizzard API and serves the dashboard.
# Run with:  powershell -ExecutionPolicy Bypass -File server.ps1   (or double-click start.bat)
param([switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

if (-not (Test-Path (Join-Path $root 'config.json'))) {
    Copy-Item (Join-Path $root 'config.example.json') (Join-Path $root 'config.json')
    Write-Host "Created config.json from config.example.json. It starts in Demo mode; add your Blizzard API keys to use live data." -ForegroundColor Yellow
}

$source = Get-Content -Raw (Join-Path $root 'src\AhServer.cs')
Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies @(
    'System.Net.Http', 'System.Web.Extensions', 'System.Core', 'System.Runtime.Serialization', 'System.IO.Compression'
)

try {
    [ForeverAH.App]::Start($root)
    if (-not $NoBrowser) { Start-Process ([ForeverAH.App]::Url()) }
    Write-Host "Press Ctrl+C to stop." -ForegroundColor DarkGray
    while ($true) { Start-Sleep -Seconds 1 }
}
finally {
    [ForeverAH.App]::Stop()
    Write-Host "Stopped."
}

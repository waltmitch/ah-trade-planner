# Opens the dashboard in its own app window (Edge, no tabs or address bar).
# Starts the server first if it isn't running. Used by the "Forever AH" desktop and Start menu shortcuts.
param([int]$Port = 8787)

$root = $PSScriptRoot
$url = "http://localhost:$Port/"

function Test-Server {
    try { return (Invoke-WebRequest ($url + 'api/status') -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200 } catch { return $false }
}

if (-not (Test-Server)) {
    Start-Process powershell -WindowStyle Hidden -WorkingDirectory $root `
        -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $root 'server.ps1'), '-NoBrowser'
    # the server compiles itself on start: give it up to 40 seconds
    for ($i = 0; $i -lt 40 -and -not (Test-Server); $i++) { Start-Sleep -Seconds 1 }
}

$edge = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe')
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($edge) { Start-Process $edge -ArgumentList "--app=$url" }
else { Start-Process $url }  # no Edge: the default browser

# Runs the dashboard server while WoW Forever is running.
# Started hidden at logon by the "Forever AH dashboard" scheduled task (see install-autostart.ps1).
# Every 20 seconds: if the game is running and the server isn't, start the server (hidden). If the game
# has been closed for $GraceMinutes and this watcher started the server, stop it.
param([int]$GraceMinutes = 5, [int]$Port = 8787)

$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
$log = Join-Path $root 'data\watch.log'

# one watcher at a time
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\ForeverAhWatcher', [ref]$created)
if (-not $created) { exit 0 }

function Write-Log([string]$msg) {
    try {
        if ((Test-Path $log) -and (Get-Item $log).Length -gt 200KB) { Move-Item $log "$log.old" -Force }
        Add-Content -Path $log -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  ' + $msg)
    } catch { }
}

function Test-Game {
    # the Forever client lives in a _forever_ folder; other WoW flavors don't count
    $p = Get-Process -Name 'Wow', 'WowT', 'WowB', 'Wow-64' -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path -like '*\_forever_\*' }
    return [bool]$p
}

function Test-Server {
    try {
        $r = Invoke-WebRequest "http://localhost:$Port/api/status" -UseBasicParsing -TimeoutSec 3
        return $r.StatusCode -eq 200
    } catch { return $false }
}

$ours = $null        # the server process this watcher started
$goneSince = $null   # when the game was last seen closing
Write-Log 'watcher started'

while ($true) {
    $game = Test-Game
    if ($game) {
        $goneSince = $null
        if (-not (Test-Server) -and -not ($ours -and -not $ours.HasExited)) {
            $ours = Start-Process powershell -WindowStyle Hidden -PassThru -WorkingDirectory $root `
                -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $root 'server.ps1'), '-NoBrowser'
            Write-Log "game running: started server (pid $($ours.Id))"
        }
    }
    elseif ($ours -and -not $ours.HasExited) {
        if (-not $goneSince) { $goneSince = Get-Date }
        elseif (((Get-Date) - $goneSince).TotalMinutes -ge $GraceMinutes) {
            Stop-Process -Id $ours.Id -Force -ErrorAction SilentlyContinue
            Write-Log "game closed for $GraceMinutes min: stopped server (pid $($ours.Id))"
            $ours = $null; $goneSince = $null
        }
    }
    Start-Sleep -Seconds 20
}

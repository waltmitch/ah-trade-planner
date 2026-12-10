# Sets up the dashboard to run on its own:
#  - a scheduled task, "Forever AH dashboard", that starts watch.ps1 hidden when you log in
#    (watch.ps1 runs the server while WoW Forever is running)
#  - "Forever AH" shortcuts on the desktop and in the Start menu that open the dashboard as an app window
# Undo with:  powershell -ExecutionPolicy Bypass -File install-autostart.ps1 -Remove
param([switch]$Remove)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$taskName = 'Forever AH dashboard'
$shortcuts = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Forever AH.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Forever AH.lnk')
)

if ($Remove) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    foreach ($s in $shortcuts) { Remove-Item $s -ErrorAction SilentlyContinue }
    Write-Host "Removed the scheduled task and the shortcuts. A watcher already running stops at your next logoff (or end it in Task Manager)."
    return
}

# --- scheduled task: at logon, hidden, no time limit, restarts if it crashes
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory $root `
    -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + (Join-Path $root 'watch.ps1') + '"')
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description 'Runs the WoW Forever auction house dashboard server while WoW Forever is running.' -Force | Out-Null
Write-Host "Scheduled task '$taskName' registered."

# --- shortcuts: open the dashboard as an app window
$edge = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe')
) | Where-Object { Test-Path $_ } | Select-Object -First 1
$shell = New-Object -ComObject WScript.Shell
foreach ($s in $shortcuts) {
    $lnk = $shell.CreateShortcut($s)
    $lnk.TargetPath = 'powershell.exe'
    $lnk.Arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + (Join-Path $root 'open-dashboard.ps1') + '"'
    $lnk.WorkingDirectory = $root
    $lnk.WindowStyle = 7  # minimized: no console flash
    $lnk.Description = 'WoW Forever auction house dashboard'
    if ($edge) { $lnk.IconLocation = "$edge,0" }
    $lnk.Save()
    Write-Host "Shortcut: $s"
}

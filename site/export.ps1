# Writes the hosted site's encrypted data files (d/key.json, d/*.bin, d/items/*.bin, d/backup.bin) from the collected history.
# The password comes from the SITE_PASSWORD environment variable (at least 10 characters). With -NoPoll no Blizzard
# API keys are needed; otherwise BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET (or config.json) are used for one fresh
# snapshot first. -RestoreFrom unpacks a history backup (d/backup.bin from the live site, or seed/seed.bin) into the
# data folder first; it must have been made with the same password.
# Run with:  powershell -ExecutionPolicy Bypass -File site\export.ps1 -Out _site\d [-DataDir <folder>] [-NoPoll] [-RestoreFrom <file>]
param(
    [Parameter(Mandatory = $true)][string]$Out,
    [string]$DataDir,
    [switch]$NoPoll,
    [string]$RestoreFrom
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

try {
    if ([string]::IsNullOrEmpty($env:SITE_PASSWORD)) { throw "SITE_PASSWORD is not set." }

    # .NET resolves relative paths against the process folder, not PowerShell's current location
    $outFull = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out)
    $dataFull = $null
    if ($DataDir) {
        $dataFull = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDir)
        if (-not $RestoreFrom -and -not (Test-Path $dataFull)) { throw "Data folder not found: $DataDir" }
    }
    $restoreFull = $null
    if ($RestoreFrom) {
        $restoreFull = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($RestoreFrom)
        if (-not (Test-Path $restoreFull -PathType Leaf)) { throw "Backup file not found: $RestoreFrom" }
    }

    $source = Get-Content -Raw (Join-Path $root 'src\AhServer.cs')
    Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies @(
        'System.Net.Http', 'System.Web.Extensions', 'System.Core', 'System.Runtime.Serialization', 'System.IO.Compression'
    )

    if ($restoreFull) {
        $into = if ($dataFull) { $dataFull } else { Join-Path $root 'data' }
        # without -DataDir the backup would unpack over the live dashboard's data folder: allowed only on the CI runner
        if (-not $dataFull -and $env:GITHUB_ACTIONS -ne 'true') { throw "-RestoreFrom needs -DataDir <scratch folder> here, so the backup never overwrites this PC's own history in data\." }
        try { [ForeverAH.App]::RestoreBackup($restoreFull, $env:SITE_PASSWORD, $into) }
        catch {
            $e = $_.Exception
            while ($e.InnerException) { $e = $e.InnerException }
            throw ($e.Message + " If SITE_PASSWORD was changed since the backup was made, run the workflow by hand with 'Start the history from scratch' ticked (or make a new seed\seed.bin with the new password).")
        }
    }

    [ForeverAH.App]::RunExport($root, $dataFull, $outFull, $env:SITE_PASSWORD, -not $NoPoll)
}
catch {
    $e = $_.Exception
    while ($e.InnerException) { $e = $e.InnerException }
    [Console]::Error.WriteLine("Export failed: " + $e.Message)
    exit 1
}
exit 0

# Packs the local price history into seed/seed.bin, so the hosted site starts with history instead of from zero.
# Run once (after the dashboard has collected a few days), then commit seed/seed.bin.
# The GitHub Actions job only uses it when it has neither its own cached history nor a backup on the live site.
#
# The file is encrypted with the site password, like everything on the site: set SITE_PASSWORD in this
# PowerShell window first (the same password as the repository's SITE_PASSWORD secret, at least 10 characters):
#   $env:SITE_PASSWORD = Read-Host 'Site password'
#   powershell -ExecutionPolicy Bypass -File site\make-seed.ps1
#
# What goes in: data/history_*.csv (last 30 days only), data/prev_*.csv, data/items.json and state.json
# without the ".own" keys (those are your own auction ids, which the hosted copy has no use for).
param(
    [string]$DataDir,
    [string]$Out,
    [int]$KeepDays = 30
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

try {
    $pw = $env:SITE_PASSWORD
    if ([string]::IsNullOrEmpty($pw)) { throw "SITE_PASSWORD is not set. Set it in this window first: `$env:SITE_PASSWORD = Read-Host 'Site password'" }
    if ($pw.Length -lt 10) { throw "SITE_PASSWORD must be at least 10 characters (it is $($pw.Length))." }

    if (-not $DataDir) { $DataDir = Join-Path $root 'data' }
    if (-not $Out) { $Out = Join-Path $root 'seed\seed.bin' }
    # .NET resolves relative paths against the process folder, not PowerShell's current location
    $DataDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDir)
    $Out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out)
    if (-not (Test-Path (Join-Path $DataDir 'items.json'))) { throw "No items.json in '$DataDir': run the dashboard with real data first." }

    $source = Get-Content -Raw (Join-Path $root 'src\AhServer.cs')
    Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies @(
        'System.Net.Http', 'System.Web.Extensions', 'System.Core', 'System.Runtime.Serialization', 'System.IO.Compression'
    )

    [ForeverAH.App]::WriteBackup($DataDir, $Out, $pw, $KeepDays)
}
catch {
    $e = $_.Exception
    while ($e.InnerException) { $e = $e.InnerException }
    [Console]::Error.WriteLine("Seed failed: " + $e.Message)
    exit 1
}

$mb = (Get-Item $Out).Length / 1MB
Write-Host ("Wrote {0} ({1:N1} MB)" -f $Out, $mb)
if ($mb -gt 95) { Write-Warning "GitHub refuses files over 100 MB: run again with a smaller -KeepDays." }
elseif ($mb -gt 50) { Write-Warning "Over 50 MB: GitHub will warn when you push it, but accepts it." }
exit 0

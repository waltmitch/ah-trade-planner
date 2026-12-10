# Builds the static part of the hosted share site: the page, its scripts and d/site.json.
# The encrypted data files (d/*.bin, d/key.json) are written afterwards by site/export.ps1.
# Run with:  powershell -ExecutionPolicy Bypass -File site\build-site.ps1 -Out _site -Repo owner/name
param(
    [Parameter(Mandatory = $true)][string]$Out,
    [Parameter(Mandatory = $true)][string]$Repo,
    [int]$KeepDays = 30
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$web = Join-Path $root 'web'
$utf8 = New-Object System.Text.UTF8Encoding($false)

if ($Repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { throw "Repo must look like owner/name, got '$Repo'." }
# The repository name is in the site's address: Blizzard's terms rule out their trademarks there.
if (($Repo.Split('/')[1]) -match '(?i)wow|warcraft') {
    [Console]::Error.WriteLine("Refusing to build: the repository name '" + $Repo.Split('/')[1] + "' contains 'wow' or 'warcraft', which would put a Blizzard trademark in the site's address. Rename the repository (Settings > General) and run again.")
    exit 1
}

# Start from an empty folder so files removed from web/ don't linger on the site.
if (Test-Path $Out) { Remove-Item -Recurse -Force $Out }
New-Item -ItemType Directory -Force $Out | Out-Null
$Out = (Resolve-Path $Out).Path

if (-not (Test-Path (Join-Path $web 'hosted.js'))) {
    Write-Warning "web\hosted.js does not exist yet: the page will try to call /api/... and find nothing."
}

$copied = @()
foreach ($pattern in @('*.js', '*.css', 'dungeons.json')) {
    foreach ($f in Get-ChildItem -Path $web -Filter $pattern -File) {
        Copy-Item $f.FullName (Join-Path $Out $f.Name)
        $copied += $f.Name
    }
}

# index.html: new title and heading (no game trademarks on the hosted copy), and the hosted.js
# shim loaded before plan.js so it can answer the page's /api/... requests from the d/ files.
$html = [IO.File]::ReadAllText((Join-Path $web 'index.html'), $utf8)
$anchor = '<script src="plan.js"></script>'
if (-not $html.Contains($anchor)) { throw "web\index.html has no '$anchor' line: cannot insert hosted.js." }
if ($html -notmatch '<title>[^<]*</title>') { throw "web\index.html has no <title>." }
if ($html -notmatch '<h1>[^<]*</h1>') { throw "web\index.html has no <h1>." }
$html = ([regex]'<title>[^<]*</title>').Replace($html, '<title>AH Trade Planner</title>', 1)
$html = ([regex]'<h1>[^<]*</h1>').Replace($html, '<h1>AH Trade Planner</h1>', 1)
$i = $html.IndexOf($anchor)
$html = $html.Substring(0, $i) + '<script src="hosted.js"></script>' + "`n" + $html.Substring($i)
# no referrer: links and images from other sites don't learn the site's address (first in <head>, before any request)
$headOpen = ([regex]'<head(\s[^>]*)?>').Match($html)
if (-not $headOpen.Success) { throw "web\index.html has no <head>." }
$at = $headOpen.Index + $headOpen.Length
$html = $html.Substring(0, $at) + "`n" + '<meta name="referrer" content="no-referrer">' + $html.Substring($at)
[IO.File]::WriteAllText((Join-Path $Out 'index.html'), $html, $utf8)

$d = Join-Path $Out 'd'
New-Item -ItemType Directory -Force $d | Out-Null
$built = [long][Math]::Floor(([DateTime]::UtcNow - (New-Object DateTime 1970, 1, 1, 0, 0, 0, ([DateTimeKind]::Utc))).TotalSeconds)
$site = '{"repo":"' + $Repo + '","built":' + $built + ',"keepDays":' + $KeepDays + '}'
[IO.File]::WriteAllText((Join-Path $d 'site.json'), $site, $utf8)

Write-Host ("Built {0}: index.html + {1} ({2} files), d/site.json" -f $Out, ($copied -join ' '), ($copied.Count + 2))

# Serves a built share site (see build-site.ps1 and export.ps1) on this PC only, to try it before it goes online.
# Run with:  powershell -ExecutionPolicy Bypass -File site\serve-local.ps1 -Dir _site [-Port 8790]
# Press Ctrl+C to stop.
param(
    [Parameter(Mandatory = $true)][string]$Dir,
    [int]$Port = 8790
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Dir -PathType Container)) { throw "No folder '$Dir'. Build it first with site\build-site.ps1." }
$base = (Resolve-Path $Dir).Path.TrimEnd('\') + '\'

$types = @{
    '.html' = 'text/html; charset=utf-8'
    '.js'   = 'text/javascript; charset=utf-8'
    '.css'  = 'text/css; charset=utf-8'
    '.json' = 'application/json; charset=utf-8'
    '.bin'  = 'application/octet-stream'
    '.svg'  = 'image/svg+xml'
    '.png'  = 'image/png'
    '.ico'  = 'image/x-icon'
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()
Write-Host "Serving $base at http://localhost:$Port/  (Ctrl+C to stop)"

function Send-Text($ctx, [int]$code, [string]$text) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($text)
    $ctx.Response.StatusCode = $code
    $ctx.Response.ContentType = 'text/plain; charset=utf-8'
    $ctx.Response.ContentLength64 = $bytes.Length
    $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
}

try {
    while ($listener.IsListening) {
        # Poll the async accept so Ctrl+C can break in between requests.
        $task = $listener.GetContextAsync()
        while (-not $task.AsyncWaitHandle.WaitOne(250)) { }
        $ctx = $task.GetAwaiter().GetResult()
        $code = 200
        $what = $ctx.Request.HttpMethod + ' ' + $ctx.Request.Url.PathAndQuery
        try {
            $rel = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath).TrimStart('/')
            if ($rel -eq '' -or $rel.EndsWith('/')) { $rel += 'index.html' }
            $rel = $rel.Replace('/', '\')
            $full = [IO.Path]::GetFullPath((Join-Path $base $rel))
            if (-not $full.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) {
                $code = 403; Send-Text $ctx 403 'Forbidden'
            }
            elseif (-not [IO.File]::Exists($full)) {
                $code = 404; Send-Text $ctx 404 'Not found'
            }
            elseif ($ctx.Request.HttpMethod -ne 'GET' -and $ctx.Request.HttpMethod -ne 'HEAD') {
                $code = 405; Send-Text $ctx 405 'Method not allowed'
            }
            else {
                $ext = [IO.Path]::GetExtension($full).ToLowerInvariant()
                $type = $types[$ext]
                if (-not $type) { $type = 'application/octet-stream' }
                $bytes = [IO.File]::ReadAllBytes($full)
                $ctx.Response.ContentType = $type
                $ctx.Response.Headers['Cache-Control'] = 'no-cache'
                $ctx.Response.ContentLength64 = $bytes.Length
                if ($ctx.Request.HttpMethod -eq 'GET') { $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length) }
            }
        }
        catch {
            $code = 500
            try { Send-Text $ctx 500 'Server error' } catch { }
        }
        finally {
            try { $ctx.Response.Close() } catch { }
        }
        Write-Host ("{0} {1}" -f $code, $what)
    }
}
finally {
    $listener.Stop()
    $listener.Close()
    Write-Host "Stopped."
}

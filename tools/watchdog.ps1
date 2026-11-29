<#
.SYNOPSIS
    Keeps Smart Context running: restarts it if nothing is listening on its port.

.DESCRIPTION
    Clients that route through the proxy (Codex via its `smartcontext` provider, Claude
    Code via ANTHROPIC_BASE_URL) cannot reach their APIs at all while it is down, so a
    crash must not wait for someone to notice. Every 30 seconds this checks whether
    anything is listening on 127.0.0.1:4711 and, after two misses in a row, starts it
    again through start-hidden.vbs (the same launcher the Startup shortcut uses).

    It deliberately does NOT restart a proxy that is listening but slow to answer
    /health: that usually means Ollama is busy or loading, and the proxy fails open by
    itself in that case. Killing it would only drop requests in flight.

    Runs one instance at a time (a named mutex) and logs restarts to
    %USERPROFILE%\.smartcontext\watchdog.log. Started at login by a Startup shortcut.
#>
param(
    [int]$Port = 4711,
    [int]$IntervalSeconds = 30
)

$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Global\SmartContextWatchdog', [ref]$created)
if (-not $created) { exit 0 }  # another watchdog is already running

$root = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $root 'start-hidden.vbs'
$log = Join-Path $env:USERPROFILE '.smartcontext\watchdog.log'
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null

function Write-Log([string]$message) {
    Add-Content -Path $log -Value ("{0:yyyy-MM-dd HH:mm:ss} {1}" -f (Get-Date), $message)
}

function Test-Listening {
    [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

Write-Log "watchdog started (port $Port, every ${IntervalSeconds}s)"
$misses = 0
while ($true) {
    if (Test-Listening) {
        $misses = 0
    } else {
        $misses++
        if ($misses -ge 2) {
            Write-Log "nothing listening on $Port for $misses checks; restarting Smart Context"
            Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$launcher`""
            $deadline = (Get-Date).AddSeconds(60)
            while (-not (Test-Listening) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
            Write-Log ($(if (Test-Listening) { 'Smart Context is back' } else { 'Smart Context did not come back within 60s' }))
            $misses = 0
        }
    }
    Start-Sleep -Seconds $IntervalSeconds
}

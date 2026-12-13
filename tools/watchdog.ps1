<#
.SYNOPSIS
    Keeps Smart Context and its intercept proxy running: restarts either one if
    nothing is listening on its port.

.DESCRIPTION
    Clients that route through the proxy (Codex via its `smartcontext` provider, Claude
    Code via ANTHROPIC_BASE_URL) cannot reach their APIs at all while it is down, so a
    crash must not wait for someone to notice. Every 30 seconds this checks whether
    anything is listening on 127.0.0.1:4711 and, after two misses in a row, starts it
    again through start-hidden.vbs (the same launcher the Startup shortcut uses).

    It deliberately does NOT restart a proxy that is listening but slow to answer
    /health: that usually means Ollama is busy or loading, and the proxy fails open by
    itself in that case. Killing it would only drop requests in flight.

    The intercept proxy (127.0.0.1:4712, start-intercept-hidden.vbs) is what routes the
    Claude desktop app's sessions into Smart Context; it is started on the first miss,
    so it also comes up right after login without a Startup shortcut of its own.

    Runs one instance at a time (a named mutex) and logs restarts to
    %USERPROFILE%\.smartcontext\watchdog.log. Started at login by a Startup shortcut.
#>
param(
    [int]$Port = 4711,
    [int]$DashboardPort = 4700,
    [int]$OllamaPort = 11434,
    [int]$IntervalSeconds = 30,
    [switch]$NoDashboard,
    [switch]$NoOllama
)

$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Global\SmartContextWatchdog', [ref]$created)
if (-not $created) { exit 0 }  # another watchdog is already running

$root = Split-Path -Parent $PSScriptRoot
$services = @(
    @{ Name = 'Smart Context'; Port = $Port; Launcher = (Join-Path $root 'start-hidden.vbs'); MissesBeforeRestart = 2; Misses = 0 },
    @{ Name = 'intercept proxy'; Port = 4712; Launcher = (Join-Path $root 'start-intercept-hidden.vbs'); MissesBeforeRestart = 1; Misses = 0 }
)
$dashServerModules = Join-Path $root 'dashboard\server\node_modules'
$dashClientDist = Join-Path $root 'dashboard\client\dist'
$dashLauncher = Join-Path $root 'dashboard\start-hidden.vbs'
if (-not $NoDashboard -and (Test-Path $dashServerModules) -and (Test-Path $dashClientDist) -and (Test-Path $dashLauncher)) {
    $services += @{ Name = 'LLM Usage Dash'; Port = $DashboardPort; Launcher = $dashLauncher; MissesBeforeRestart = 2; Misses = 0 }
}
$ollamaLauncher = Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama-serve-hidden.vbs'
if (-not $NoOllama -and (Test-Path $ollamaLauncher)) {
    $services += @{ Name = 'Ollama'; Port = $OllamaPort; Launcher = $ollamaLauncher; MissesBeforeRestart = 2; Misses = 0 }
}
$log = Join-Path $env:USERPROFILE '.smartcontext\watchdog.log'
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null

function Write-Log([string]$message) {
    Add-Content -Path $log -Value ("{0:yyyy-MM-dd HH:mm:ss} {1}" -f (Get-Date), $message)
}

function Test-Listening([int]$p) {
    [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)
}

Write-Log ("watchdog started (ports {0}, every {1}s)" -f (($services | ForEach-Object { $_.Port }) -join ', '), $IntervalSeconds)
while ($true) {
    foreach ($svc in $services) {
        if (Test-Listening $svc.Port) { $svc.Misses = 0; continue }
        $svc.Misses++
        if ($svc.Misses -lt $svc.MissesBeforeRestart) { continue }
        Write-Log ("nothing listening on {0} for {1} checks; starting {2}" -f $svc.Port, $svc.Misses, $svc.Name)
        Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$($svc.Launcher)`""
        $deadline = (Get-Date).AddSeconds(60)
        while (-not (Test-Listening $svc.Port) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
        Write-Log ($(if (Test-Listening $svc.Port) { "$($svc.Name) is up" } else { "$($svc.Name) did not come up within 60s" }))
        $svc.Misses = 0
    }
    Start-Sleep -Seconds $IntervalSeconds
}

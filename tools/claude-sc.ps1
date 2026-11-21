<#
.SYNOPSIS
  Run a Claude Code subagent as a separate CLI process whose API traffic goes
  through Smart Context.

.DESCRIPTION
  The Claude desktop app forces ANTHROPIC_BASE_URL to api.anthropic.com for
  its own sessions and the subagents they spawn in-process, so none of that
  traffic can reach the proxy. This runs the task as `claude -p` pointed at
  Smart Context instead. The tier's instructions come from the matching
  ~/.claude/agents/*.md file, so they live in one place.

  Prints the subagent's final answer, then one summary line:
    [claude-sc] tier=... turns=... cost_usd=... session=...

  Exit codes, so a caller can fall back to an in-process subagent:
    0  success
    2  bad arguments
    3  Smart Context is not answering
    4  Claude CLI missing or not signed in
    5  the run failed (output says why)

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File claude-sc.ps1 -Tier sonnet -PromptFile task.md -WorkDir C:\repo
#>
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("haiku", "sonnet", "opus", "fable")]
    [string]$Tier,

    [Parameter(Mandatory = $true)]
    [string]$PromptFile,

    [string]$WorkDir = (Get-Location).Path,

    [ValidateSet("auto", "acceptEdits", "plan", "bypassPermissions")]
    [string]$PermissionMode = "auto",

    [ValidateSet("", "low", "medium", "high", "xhigh", "max")]
    [string]$Effort = ""
)

$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 pipes text to native programs as ASCII by default,
# which turns every non-ASCII character in the prompt into '?'.
$utf8 = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = $utf8
[Console]::OutputEncoding = $utf8

$scUrl = if ($env:SMARTCONTEXT_URL) { $env:SMARTCONTEXT_URL } else { "http://127.0.0.1:4711" }

if (-not (Test-Path -LiteralPath $PromptFile)) {
    Write-Output "[claude-sc] prompt file not found: $PromptFile"
    exit 2
}
if (-not (Test-Path -LiteralPath $WorkDir)) {
    Write-Output "[claude-sc] working directory not found: $WorkDir"
    exit 2
}

try {
    $health = Invoke-RestMethod -TimeoutSec 3 -Uri "$scUrl/_smartcontext/health"
    if (-not $health.ok) { throw "health not ok" }
} catch {
    Write-Output "[claude-sc] SMART_CONTEXT_DOWN: $scUrl is not answering. Fall back to an in-process subagent."
    exit 3
}

# The npm package ships the native binary; calling it directly avoids the
# .cmd shim, whose quoting mangles multi-line arguments.
$exe = Join-Path $env:APPDATA "npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe"
if (-not (Test-Path -LiteralPath $exe)) {
    $cmd = Get-Command claude -ErrorAction SilentlyContinue
    if (-not $cmd) {
        Write-Output "[claude-sc] CLAUDE_CLI_MISSING: install with npm install -g @anthropic-ai/claude-code"
        exit 4
    }
    $exe = $cmd.Source
}

$scRoot = Split-Path -Parent $PSScriptRoot
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("claude-sc-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null

try {
    # Recall tool for whatever the proxy elides, loaded for this run only, so
    # desktop sessions are not handed a tool they have no use for.
    $mcp = @{ mcpServers = @{ "smart-context" = @{
        command = "uv"
        args    = @("run", "--no-sync", "--directory", $scRoot, "smart-context", "mcp")
    } } }
    $mcpFile = Join-Path $tmp "mcp.json"
    [System.IO.File]::WriteAllText($mcpFile, ($mcp | ConvertTo-Json -Depth 6), $utf8)

    $argList = @("-p", "--model", $Tier, "--permission-mode", $PermissionMode,
                 "--output-format", "json", "--mcp-config", $mcpFile)

    $agentFiles = @{ sonnet = "sonnet-mundane-to-difficult.md"; opus = "opus-complex.md"; fable = "fable-large-planning.md" }
    if ($agentFiles.ContainsKey($Tier)) {
        $agentPath = Join-Path $HOME (".claude\agents\" + $agentFiles[$Tier])
        if (Test-Path -LiteralPath $agentPath) {
            $persona = ([System.IO.File]::ReadAllText($agentPath) -replace '(?s)^---.*?---\s*', '').Trim()
            if ($persona) {
                $personaFile = Join-Path $tmp "persona.md"
                [System.IO.File]::WriteAllText($personaFile, $persona, $utf8)
                $argList += @("--append-system-prompt-file", $personaFile)
            }
        }
    }
    if ($Effort) { $argList += @("--effort", $Effort) }

    # Everything the desktop session exports to its children has to go:
    # inherited, it makes the CLI behave as a desktop-hosted child (host-side
    # auth refresh, the app's messaging socket, the app's entrypoint).
    Get-ChildItem env: |
        Where-Object { $_.Name -match '^(CLAUDE_CODE_|CLAUDE_AGENT_SDK_|CLAUDE_PREVIEW_)|^(CLAUDECODE|CLAUDE_PID)$' } |
        ForEach-Object { Remove-Item -LiteralPath ("env:" + $_.Name) }
    $env:ANTHROPIC_BASE_URL = $scUrl

    $prompt = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $PromptFile).Path)
    Push-Location -LiteralPath $WorkDir
    try {
        $raw = ($prompt | & $exe @argList 2>&1 | Out-String)
    } finally {
        Pop-Location
    }

    $json = $null
    $start = $raw.IndexOf("{")
    if ($start -ge 0) {
        try { $json = $raw.Substring($start) | ConvertFrom-Json } catch { $json = $null }
    }
    if (-not $json) {
        Write-Output $raw.Trim()
        if ($raw -match '(?i)not logged in|/login|invalid api key|authentication') {
            Write-Output "[claude-sc] CLAUDE_NOT_SIGNED_IN: run 'claude' once in a terminal and sign in."
            exit 4
        }
        Write-Output "[claude-sc] run failed: no JSON result from the CLI."
        exit 5
    }

    Write-Output $json.result
    $cost = if ($null -ne $json.total_cost_usd) { "{0:N4}" -f $json.total_cost_usd } else { "?" }
    Write-Output ("[claude-sc] tier={0} turns={1} cost_usd={2} session={3} via={4}" -f `
        $Tier, $json.num_turns, $cost, $json.session_id, $scUrl)
    if ($json.is_error) {
        if ("$($json.result)" -match '(?i)not logged in|/login|invalid api key') { exit 4 }
        exit 5
    }
    exit 0
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

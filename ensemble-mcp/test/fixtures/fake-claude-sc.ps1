param([string]$Tier, [string]$PromptFile, [string]$WorkDir, [string]$PermissionMode = "auto", [string]$Effort = "")
if ($env:FAKE_OUT) {
  $o = @{ tier = $Tier; promptFile = $PromptFile; workDir = $WorkDir; mode = $PermissionMode; effort = $Effort; depth = $env:ENSEMBLE_DEPTH; parent = $env:ENSEMBLE_PARENT_JOB; prompt = [System.IO.File]::ReadAllText($PromptFile) }
  [System.IO.File]::WriteAllText($env:FAKE_OUT, ($o | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
}
if ($env:FAKE_EXIT) { Write-Output "[claude-sc] fake failure"; exit ([int]$env:FAKE_EXIT) }
Write-Output "answer from fake claude"
Write-Output ("[claude-sc] tier={0} turns=2 cost_usd=0.1234 session=abc via=http://x" -f $Tier)
exit 0

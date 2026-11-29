@echo off
rem Starts the HTTPS intercept proxy on 127.0.0.1:4712 (REFERENCE.md "Claude desktop app sessions").
rem It hands Claude Code's api.anthropic.com traffic to Smart Context on 4711 and
rem tunnels every other host untouched. Started by tools\watchdog.ps1.
cd /d "%~dp0"
rem Never let the proxy route its own upstream calls through itself.
set HTTPS_PROXY=
set HTTP_PROXY=
if not exist "%USERPROFILE%\.smartcontext" mkdir "%USERPROFILE%\.smartcontext"
uv run --no-sync smart-context -v intercept >> "%USERPROFILE%\.smartcontext\intercept.log" 2>&1

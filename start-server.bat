@echo off
rem Starts the Smart Context proxy on 127.0.0.1:4711 (see README "Setup").
rem --no-sync: start from the existing .venv without touching the network, so
rem a login with no connectivity yet still brings the proxy up.
cd /d "%~dp0"
rem Local settings for this machine (mode, local model). Anything already set
rem in the environment wins.
if not defined SMARTCONTEXT_MODE set SMARTCONTEXT_MODE=prune
rem qwen3.8:27b (user's choice, 2026-11-21): tools\keepbench.py kept the answer
rem in 15/15 cases and cut 80% (qwen2.5:14b: 57%, gemma3:12b: 26%). It gets the
rem GPU to itself; the coding model's server runs from system RAM so the two do
rem not fight over the 16GB card (sharing it slowed trims to 150s+).
if not defined SMARTCONTEXT_LOCAL_MODEL set SMARTCONTEXT_LOCAL_MODEL=qwen3.8:27b
rem 90s, not 60: under steady load some trims took just over a minute and passed
rem through untrimmed (129 in one evening).
if not defined SMARTCONTEXT_LOCAL_TIMEOUT_S set SMARTCONTEXT_LOCAL_TIMEOUT_S=90
if not exist "%USERPROFILE%\.smartcontext" mkdir "%USERPROFILE%\.smartcontext"
uv run --no-sync smart-context serve >> "%USERPROFILE%\.smartcontext\server.log" 2>&1

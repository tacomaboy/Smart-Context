@echo off
rem Starts the Smart Context proxy on 127.0.0.1:4711 (see README "Setup").
rem --no-sync: start from the existing .venv without touching the network, so
rem a login with no connectivity yet still brings the proxy up.
cd /d "%~dp0"
rem Local settings for this machine (mode, local model). Anything already set
rem in the environment wins.
if not defined SMARTCONTEXT_MODE set SMARTCONTEXT_MODE=shadow
rem qwen3.8:27b won tools\keepbench.py on 2026-11-21: kept the answer in 15/15
rem cases and cut 80% of each big output (gemma3:12b: 9%). It spills into
rem system RAM on the 16GB card, so trims take ~9s typical, ~24s worst.
if not defined SMARTCONTEXT_LOCAL_MODEL set SMARTCONTEXT_LOCAL_MODEL=qwen3.8:27b
if not defined SMARTCONTEXT_LOCAL_TIMEOUT_S set SMARTCONTEXT_LOCAL_TIMEOUT_S=60
if not exist "%USERPROFILE%\.smartcontext" mkdir "%USERPROFILE%\.smartcontext"
uv run --no-sync smart-context serve >> "%USERPROFILE%\.smartcontext\server.log" 2>&1

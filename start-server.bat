@echo off
rem Starts the Smart Context proxy on 127.0.0.1:4711 (see README "Setup").
rem --no-sync: start from the existing .venv without touching the network, so
rem a login with no connectivity yet still brings the proxy up.
cd /d "%~dp0"
rem Local settings for this machine (mode, local model). Anything already set
rem in the environment wins.
if not defined SMARTCONTEXT_MODE set SMARTCONTEXT_MODE=prune
rem qwen2.5:14b since 2026-11-21: tools\keepbench.py kept the answer in 13/13
rem (57% cut, 2.2s median), fully on the GPU beside the always-loaded
rem qwen3-coder-next server. qwen3.8:27b cut 80% but cannot share the 16GB card (180s+ trims).
if not defined SMARTCONTEXT_LOCAL_MODEL set SMARTCONTEXT_LOCAL_MODEL=qwen2.5:14b
if not defined SMARTCONTEXT_LOCAL_TIMEOUT_S set SMARTCONTEXT_LOCAL_TIMEOUT_S=30
if not exist "%USERPROFILE%\.smartcontext" mkdir "%USERPROFILE%\.smartcontext"
uv run --no-sync smart-context serve >> "%USERPROFILE%\.smartcontext\server.log" 2>&1

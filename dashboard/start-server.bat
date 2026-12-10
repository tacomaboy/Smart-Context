@echo off
cd /d "%~dp0server"
node src\index.js >> data\server.log 2>&1

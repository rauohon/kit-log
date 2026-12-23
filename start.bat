@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starting Kitlog...
if not exist node_modules call npm install
if not exist web\dist\index.html call npm run build
start "" http://kitlog.localhost:4610
node --no-warnings=ExperimentalWarning server\index.js
pause

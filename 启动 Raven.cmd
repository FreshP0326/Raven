@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul || goto :missing_node

node scripts\raven-desktop-launcher.mjs
if errorlevel 1 goto :failed
exit /b 0

:missing_node
echo Node.js was not found. Install Node.js, then try again.
goto :failed

:failed
echo Raven could not start. See the message above for details.
pause
exit /b 1

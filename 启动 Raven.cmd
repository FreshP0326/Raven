@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul || goto :missing_node

if not exist "node_modules\electron\index.js" (
  where pnpm >nul 2>nul || goto :missing_pnpm
  echo [Raven] Installing desktop dependencies...
  call pnpm install --frozen-lockfile --prod=false || goto :failed
)

node scripts\raven-desktop-launcher.mjs
if errorlevel 1 goto :failed
exit /b 0

:missing_node
echo Node.js was not found. Install Node.js, then try again.
goto :failed

:missing_pnpm
echo pnpm was not found. Install pnpm, then try again.
goto :failed

:failed
echo Raven could not start. See the message above for details.
pause
exit /b 1

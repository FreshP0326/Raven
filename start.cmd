@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

where pnpm >nul 2>nul
if errorlevel 1 (
  echo [Raven] pnpm was not found. Install pnpm first.
  pause
  exit /b 1
)

where pwsh >nul 2>nul
if errorlevel 1 (
  set "TRAY_POWERSHELL=powershell.exe"
) else (
  set "TRAY_POWERSHELL=pwsh.exe"
)

if not exist ".env" (
  echo [Raven] No .env file found. Startup requires a private password and session secret.
  echo [Raven] Copy .env.example to .env and set VIEWER_PASSWORD and SESSION_SECRET.
)

findstr /I /C:"PUBLIC_URL=https://" .env >nul 2>nul
if not errorlevel 1 (
  findstr /I /C:"SECURE_COOKIES=true" .env >nul 2>nul
  if errorlevel 1 echo [Raven] WARNING: PUBLIC_URL is configured but SECURE_COOKIES is not true. HTTPS sessions may not be protected.
  findstr /I /C:"VIEWER_PASSWORD=eagle" /C:"VIEWER_PASSWORD=password" /C:"VIEWER_PASSWORD=12345678" .env >nul 2>nul
  if not errorlevel 1 echo [Raven] WARNING: PUBLIC_URL is configured with a weak administrator password.
)

if not exist "node_modules" (
  echo [Raven] Installing dependencies...
  call pnpm install || goto :error
)

node scripts\needs-build.mjs --daily
if errorlevel 1 (
  echo [Raven] Build missing. Building...
  call pnpm build || goto :error
) else (
  echo [Raven] Using existing build.
)

echo [Raven] Starting tray controller...
start "Raven" "%TRAY_POWERSHELL%" -NoProfile -Sta -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0scripts\raven-tray.ps1"
exit /b 0

:error
echo [Raven] Startup preparation failed.
pause
exit /b 1

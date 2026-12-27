@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
if not exist "node_modules\electron\dist\electron.exe" (
  echo [Triad Nexus] Run npm ci in the project folder before first launch.
  pause
  exit /b 1
)
start "" "node_modules\electron\dist\electron.exe" .

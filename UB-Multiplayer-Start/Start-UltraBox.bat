@echo off
setlocal
set UB_OPEN=1
title UltraBox Multiplayer
cd /d "%~dp0.."
where node >nul 2>&1 || (echo Install Node.js LTS first. & pause & exit /b 1)
if not exist node_modules\.bin\tsc.cmd (
    call npm ci --include=dev --ignore-scripts || exit /b 1
)
if not exist server\node_modules\ws (
    call npm ci --prefix server || exit /b 1
)
call npm run multiplayer
endlocal
pause

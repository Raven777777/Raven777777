@echo off
rem ============================================================
rem  WSAIFabric_Toggle.bat   (Windows AI Fabric / WorkloadsSessionHost)
rem
rem  Double-click = toggle (OFF <-> ON)
rem  bat off      = stop + disable the service, kill AI host processes
rem  bat on       = restore Automatic + start
rem
rem  OFF frees the RAM that WorkloadsSessionHost hoards; cost is
rem  on-device AI (Recall / Click to Do / semantic search).
rem ============================================================
setlocal EnableExtensions
set "SVC=WSAIFabricSvc"
set "KEY=HKLM\SYSTEM\CurrentControlSet\Services\%SVC%"
set "MODE=%~1"
if not defined MODE set "MODE=toggle"

rem ---- need admin: self-elevate ----
net session >nul 2>&1
if errorlevel 1 (
  echo Requesting administrator rights...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList '%MODE%' -Verb RunAs"
  exit /b
)

rem ---- service installed? ----
reg query "%KEY%" >nul 2>&1
if errorlevel 1 (
  echo [SKIP] %SVC% is not installed on this system.
  pause & exit /b 0
)

rem ---- startup type: 0x4 = disabled (locale independent) ----
set "START="
for /f "tokens=3" %%a in ('reg query "%KEY%" /v Start 2^>nul ^| findstr /i "REG_DWORD"') do set "START=%%a"

if /i "%MODE%"=="off" goto OFF
if /i "%MODE%"=="on"  goto ON
if /i "%START%"=="0x4" (goto ON) else (goto OFF)

:OFF
echo Turning OFF Windows AI Fabric ...
powershell -NoProfile -Command "Set-Service -Name %SVC% -StartupType Disabled -ErrorAction SilentlyContinue; Stop-Service -Name %SVC% -Force -ErrorAction SilentlyContinue; Get-Process -Name WorkloadsSessionHost -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue"
goto REPORT

:ON
echo Turning ON Windows AI Fabric ...
powershell -NoProfile -Command "Set-Service -Name %SVC% -StartupType Automatic -ErrorAction SilentlyContinue; Start-Service -Name %SVC% -ErrorAction SilentlyContinue"
goto REPORT

:REPORT
for /f "delims=" %%a in ('powershell -NoProfile -Command "$s=Get-Service -Name %SVC%; $n=@(Get-Process -Name WorkloadsSessionHost -ErrorAction SilentlyContinue).Count; 'Service  : '+$s.Name; 'Startup  : '+$s.StartType; 'State    : '+$s.Status; 'AI hosts : '+$n"') do echo   %%a
echo.
echo Done. Run again to reverse.
pause
exit /b 0

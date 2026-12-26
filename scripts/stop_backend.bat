@echo off
rem Stops the finance-new backend by killing whatever process listens on port 8000.
rem Works both for the autostart (pythonw) and the manual console run.

set FOUND=0
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8000" ^| findstr /I "LISTENING"') do (
    taskkill /PID %%a /F >nul 2>&1 && echo Stopped PID %%a && set FOUND=1
)
if "%FOUND%"=="0" echo Nothing is listening on port 8000.
pause

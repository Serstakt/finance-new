@echo off
rem Manual run of the finance-new backend with a visible console (for debugging).
rem Autostart at logon is handled by the Task Scheduler task "FinanceBackend"
rem (pythonw, no window) - see scripts\install_autostart.ps1.

set "ROOT=%~dp0.."
cd /d "%ROOT%"

rem If port 8000 is already busy, the server is probably already running.
netstat -ano | findstr ":8000" | findstr /I "LISTENING" >nul && (
    echo Port 8000 is already in use - the server is probably already running.
    echo Use scripts\stop_backend.bat to stop it.
    pause
    exit /b 0
)

echo Starting backend on http://127.0.0.1:8000
echo (close this window or press Ctrl+C to stop the server)
"venv\Scripts\python.exe" -m backend.main
pause

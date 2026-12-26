# Launcher for the finance-new backend, used by the Task Scheduler
# autostart task "FinanceBackend" (pythonw.exe = no console window).
#
# - Switches the working directory to the project root so "backend.main"
#   is importable (the task sets WorkingDirectory too, this is a safety net).
# - Redirects stdout/stderr to logs\backend.log: under pythonw they would
#   be None, so uvicorn output and tracebacks would be lost otherwise.
#
# Run manually with:  venv\Scripts\pythonw.exe scripts\start_backend.pyw

import os
import sys
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

# The task runs a copy of the base interpreter named "finance-new.exe"
# (so the process name matches the project in Task Manager). Such a copy
# is not venv-aware, so the venv site-packages are added explicitly.
VENV_SITE = os.path.join(ROOT, "venv", "Lib", "site-packages")
if os.path.isdir(VENV_SITE) and VENV_SITE not in sys.path:
    sys.path.insert(0, VENV_SITE)

LOG_DIR = os.path.join(ROOT, "logs")
os.makedirs(LOG_DIR, exist_ok=True)
sys.stdout = open(os.path.join(LOG_DIR, "backend.log"), "a", buffering=1, encoding="utf-8", errors="replace")
sys.stderr = sys.stdout

import uvicorn

if __name__ == "__main__":
    print(f"=== backend start: {datetime.now():%Y-%m-%d %H:%M:%S} ===")
    try:
        uvicorn.run("backend.main:app", host="127.0.0.1", port=8000)
    except Exception:
        import traceback
        traceback.print_exc()

# Registers the Task Scheduler task "FinanceBackend" that starts the
# finance-new backend at user logon (pythonw.exe + scripts\start_backend.pyw -
# no console window, output goes to logs\backend.log).
# Re-run any time to re-create the task. Does not require admin rights.
#
# Remove the task with:  Unregister-ScheduledTask -TaskName FinanceBackend

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

# The task runs a copy of the BASE interpreter named "finance-new.exe", so
# the process shows as "finance-new" in Task Manager (a venv launcher would
# still spawn a child named pythonw.exe, so the venv exe is not used).
# The copy must live next to python312.dll, i.e. in the base Python dir.
# It is a plain copy of pythonw.exe - safe to delete to revert.
$pyvenvCfg = Join-Path $root 'venv\pyvenv.cfg'
$baseDir   = ((Get-Content $pyvenvCfg | Where-Object { $_ -like 'home*' }) -replace '^home\s*=\s*', '').Trim()
$basePythonw = Join-Path $baseDir 'pythonw.exe'
$exe         = Join-Path $baseDir 'finance-new.exe'

if (-not (Test-Path $basePythonw)) { throw "base pythonw.exe not found: $basePythonw" }
if (-not (Test-Path $exe)) { Copy-Item $basePythonw $exe }

$launcher = Join-Path $root 'scripts\start_backend.pyw'

if (-not (Test-Path $launcher)) { throw "launcher not found: $launcher" }

$action   = New-ScheduledTaskAction -Execute $exe -Argument "`"$launcher`"" -WorkingDirectory $root
$trigger  = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName 'FinanceBackend' -Action $action -Trigger $trigger -Settings $settings -Description 'Autostart of finance-new backend at http://127.0.0.1:8000' -Force | Out-Null

Write-Host "Task 'FinanceBackend' registered. Start it now with: Start-ScheduledTask FinanceBackend"

<# Registers one sampler as a hidden logon task for the current user and starts it, in place of the one
   installed before: observe.py (also sends session states) with Python 3.9+, else sampler.ps1.
   Undo: Unregister-ScheduledTask -TaskName HubMachineStatus -Confirm:$false #>
$ErrorActionPreference = 'Stop'
$task = 'HubMachineStatus'
$dir = Join-Path $env:LOCALAPPDATA 'hub\machine-status'
$observe = Join-Path $PSScriptRoot 'observe.py'

# A Python 3.9+ that can take a reading here, as its windowless pythonw.exe. The reading stays on this machine.
# The Microsoft Store placeholder called python.exe fails this check.
function Find-Python {
  foreach ($name in 'py', 'python', 'python3') {
    if (-not (Get-Command $name -CommandType Application -ErrorAction SilentlyContinue)) { continue }
    try {
      $ErrorActionPreference = 'Continue'  # a line on stderr is not a failure
      $exe = & $name -I -c 'import sys; print(sys.executable if sys.version_info >= (3, 9) else str())' 2>$null | Select-Object -Last 1
      if ($LASTEXITCODE -ne 0 -or -not $exe) { continue }
      $quiet = Join-Path (Split-Path $exe) 'pythonw.exe'
      if (-not (Test-Path -LiteralPath $quiet)) { continue }
      & $exe -I $observe 2>$null | Out-Null
      if ($LASTEXITCODE -eq 0) { return $quiet }
    } catch {}
  }
}

$python = Find-Python
New-Item -ItemType Directory -Force -Path $dir | Out-Null
if ($python) {
  $file = 'observe.py'; $other = 'sampler.ps1'
  $script = Join-Path $dir $file
  $action = New-ScheduledTaskAction -Execute $python -Argument "-I `"$script`" --publish"
} else {
  Write-Warning 'No usable Python 3.9+: installing the older sampler, which sends no session states'
  $file = 'sampler.ps1'; $other = 'observe.py'
  $script = Join-Path $dir $file
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`""
}
# Replacing a task leaves its running copy alive, so stop that first.
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $task
  Start-Sleep -Seconds 1
}
Copy-Item (Join-Path $PSScriptRoot $file) $dir -Force
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) -Priority 7
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Remove-Item -LiteralPath (Join-Path $dir $other) -Force -ErrorAction SilentlyContinue
# A sampler started another way would overwrite this one's readings with its own.
$extra = @(Get-CimInstance Win32_Process -Filter "Name LIKE 'python%' OR Name = 'powershell.exe' OR Name = 'pwsh.exe'" |
  Where-Object { $_.CommandLine -match 'observe\.py"? --publish|machine-status\\sampler\.ps1' })
if ($extra) { Write-Warning "Another sampler is running too; stop it: pid $($extra.ProcessId -join ', ')" }
Start-ScheduledTask -TaskName $task
Write-Output "$task installed and started ($script)"

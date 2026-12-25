<#
  Machine status sampler for Windows. Posts one snapshot a
  second to the hub's /v1/machine-status, using this machine's hub node token
  (%APPDATA%\hub\node.json). No tokens, no model calls.

  Use -LocalOnly for one observation with no credential reads or uploads.

  Run:      powershell -NoProfile -ExecutionPolicy Bypass -File sampler.ps1
  Install:  powershell -NoProfile -ExecutionPolicy Bypass -File install-windows.ps1
#>
param([int]$IntervalMs = 1000, [switch]$Once, [switch]$LocalOnly)
$ErrorActionPreference = 'Stop'
if (-not $LocalOnly) {
  try { (Get-Process -Id $PID).PriorityClass = 'BelowNormal' } catch {}
}
$cores = [Environment]::ProcessorCount

$prevCpu = @{}; $prevAt = [DateTime]::UtcNow
$cmdCache = @{}; $parent = @{}; $cmdAt = [DateTime]::MinValue
$memTotal = 0; $memFree = 0

# Agent kinds, checked in order against "<process name> <exe path> <command line>".
# A process whose parent is the same kind is a helper of that session and is not counted again.
$Kinds = @(
  @('claude',   '^claude (?!.*(AnthropicClaude|--type=))'),
  @('claude',   '^node .*(claude-code[\\/]cli|@anthropic-ai[\\/]claude)'),
  @('codex',    '^codex '),
  @('codex',    '^node .*[\\/]codex(\.js)? '),
  @('agy',      '^(agy|antigravity) (?!.*--type=)'),
  @('openclaw', '^(openclaw|node .*openclaw)'),
  @('gemini',   '^(gemini|node .*[\\/]gemini(-cli)?[\\/])'),
  @('opencode', '^(opencode|node .*opencode)'),
  @('aider',    '^(aider|python3? .*aider)'),
  @('cursor',   '^cursor-agent'),
  @('godot',    '^godot'),
  @('blender',  '^blender ')
)
$CmdNames = "Name LIKE 'claude%' OR Name LIKE 'codex%' OR Name LIKE 'node%' OR Name LIKE 'bun%' OR Name LIKE 'python%' OR Name LIKE 'powershell%' OR Name LIKE 'pwsh%' OR Name LIKE 'agy%' OR Name LIKE 'antigravity%' OR Name LIKE 'openclaw%' OR Name LIKE 'gemini%' OR Name LIKE 'opencode%' OR Name LIKE 'aider%' OR Name LIKE 'cursor%' OR Name LIKE 'godot%' OR Name LIKE 'blender%'"

function Get-Kind($key) {
  foreach ($k in $Kinds) { if ($key -match $k[1]) { return $k[0] } }
  return $null
}

function Get-Label($kind, $cmd) {
  if ($kind -eq 'claude' -and $cmd -match 'remote-control|--sdk-url|--remote') { return 'Claude Remote Control' }
  if ($cmd -match '(?:\s-m|--model)[ =]"?([\w.-]+)') { return "$kind $($Matches[1])" }
  if ($kind -eq 'godot' -and $cmd -match '--headless') { return 'godot (headless)' }
  return $kind
}

while ($true) {
  try {
    $now = [DateTime]::UtcNow
    $cpu = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" -Property PercentProcessorTime).PercentProcessorTime
    if ($null -eq $cpu) { throw 'No CPU observation' }
    $os = Get-CimInstance Win32_OperatingSystem -Property TotalVisibleMemorySize,FreePhysicalMemory
    $memTotal = [double]$os.TotalVisibleMemorySize * 1024; $memFree = [double]$os.FreePhysicalMemory * 1024
    $procs = Get-Process
    if (($now - $cmdAt).TotalSeconds -ge 5) {
      $cmdCache = @{}; $parent = @{}
      Get-CimInstance Win32_Process -Filter $CmdNames -Property ProcessId, ParentProcessId, ExecutablePath, CommandLine |
        ForEach-Object { $cmdCache[[int]$_.ProcessId] = "$($_.ExecutablePath) $($_.CommandLine)"; $parent[[int]$_.ProcessId] = [int]$_.ParentProcessId }
      $cmdAt = $now
    }
    $dt = [Math]::Max(0.2, ($now - $prevAt).TotalSeconds); $prevAt = $now
    $nextCpu = @{}
    $counts = @{}
    $jobs = New-Object System.Collections.ArrayList
    $kindOf = @{}; $seen = New-Object System.Collections.ArrayList
    foreach ($p in $procs) {
      $t = 0.0; try { $t = $p.TotalProcessorTime.TotalSeconds } catch {}
      $nextCpu[$p.Id] = $t
      $d = 0.0; if ($prevCpu.ContainsKey($p.Id)) { $d = [Math]::Max(0, $t - $prevCpu[$p.Id]) }
      if (-not $cmdCache.ContainsKey($p.Id)) { continue }
      $cmd = $cmdCache[$p.Id]
      $kind = Get-Kind ("$($p.ProcessName.ToLower()) $cmd")
      if ($kind) { $kindOf[$p.Id] = $kind; [void]$seen.Add(@($p, $kind, $cmd, $d)) }
    }
    foreach ($e in $seen) {
      $p, $kind, $cmd, $d = $e
      $pp = $parent[$p.Id]; if ($pp -and $kindOf[$pp] -eq $kind) { continue }  # helper of a counted session
      $counts[$kind] = 1 + [int]$counts[$kind]
      if ($jobs.Count -lt 30) { [void]$jobs.Add(@{ kind = $kind; label = (Get-Label $kind $cmd); cpu = [Math]::Round(100 * $d / $dt, 1); mem = [double]$p.WorkingSet64 }) }
    }
    $prevCpu = $nextCpu
    $disks = @([System.IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and $_.DriveType -in 'Fixed', 'Removable' } |
      ForEach-Object { @{ name = $_.Name.TrimEnd('\'); total = [double]$_.TotalSize; free = [double]$_.AvailableFreeSpace } })
    $body = @{
      host = $env:COMPUTERNAME; os = 'windows'; cores = $cores
      cpu = [double]$cpu
      mem_total = $memTotal; mem_used = $memTotal - $memFree
      disks = $disks; counts = $counts; jobs = @($jobs)
    } | ConvertTo-Json -Depth 4 -Compress
    if ($LocalOnly) { Write-Output $body; break }
    $node = Get-Content (Join-Path $env:APPDATA 'hub\node.json') -Raw | ConvertFrom-Json
    $url = ($node.server_url.TrimEnd('/')) + '/v1/machine-status'
    $headers = @{ Authorization = "Bearer $($node.token)" }
    Invoke-RestMethod -Method Post -Uri $url -Headers $headers -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -MaximumRedirection 0 -TimeoutSec 3 | Out-Null
  } catch {
    if ($LocalOnly -or $Once) { throw }
    Write-Warning "Machine status sample failed ($($_.Exception.GetType().Name))"
    Start-Sleep -Seconds 5  # hub down or network blip: back off, never crash
  }
  if ($Once) { break }
  $elapsed = ([DateTime]::UtcNow - $now).TotalMilliseconds
  Start-Sleep -Milliseconds ([Math]::Max(100, $IntervalMs - $elapsed))
}

<#
.SYNOPSIS
  Space Automation SCADA (SpaceIoT): site PC gateway status at a glance.

.DESCRIPTION
  Shows the Scheduled Task / NSSM service state, the running gateway process (PID, start time,
  uptime), the SCADA Engine GET /health result and the last lines of the rotating log file.
  Read-only. Prints the engine URL (a public origin) but never the gateway token.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\gateway-status.ps1
#>
[CmdletBinding()]
param(
    [string]$EnvFile = (Join-Path $PSScriptRoot 'gateway.env'),
    [int]$Lines = 30,
    [int]$TimeoutSec = 5
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'gateway-common.ps1')

$desktopDir = Get-GatewayDesktopDir
$settings = @{}
if (Test-Path -LiteralPath $EnvFile -PathType Leaf) {
    try { $settings = Read-GatewayEnv $EnvFile }
    catch { Write-Host "gateway.env: cannot read ($($_.Exception.Message)); run as administrator?" }
} else {
    Write-Host "gateway.env: not found at $EnvFile"
}

Write-Host '== Space Automation SCADA gateway status =='

# Installation
$task = Get-GatewayTask
if ($task) {
    $info = Get-ScheduledTaskInfo -TaskName $script:GatewayTaskName
    Write-Host ("Scheduled Task : {0} (state {1}, last run {2}, last result 0x{3:X}, restarts on failure every 1 min)" -f `
        $script:GatewayTaskName, $task.State, $info.LastRunTime, $info.LastTaskResult)
} else {
    Write-Host 'Scheduled Task : not installed'
}
$svc = Get-GatewayService
if ($svc) {
    Write-Host ("Service (NSSM) : {0} ({1}, start type {2})" -f $script:GatewayServiceName, $svc.Status, $svc.StartType)
} else {
    Write-Host 'Service (NSSM) : not installed'
}

# Process
$procs = @(Get-GatewayProcess $desktopDir)
if ($procs.Count -eq 0) {
    Write-Host 'Gateway process: NOT running'
} else {
    foreach ($p in $procs) {
        $started = $p.CreationDate
        $uptime = (Get-Date) - $started
        Write-Host ("Gateway process: running, PID {0}, started {1:yyyy-MM-dd HH:mm:ss}, uptime {2}d {3:hh\:mm\:ss}" -f `
            $p.ProcessId, $started, [int]$uptime.TotalDays, $uptime)
    }
    if ($procs.Count -gt 1) { Write-Host 'WARNING: more than one gateway process is running for this install' }
}

# Engine health
$engineUrl = ''
if ($settings.ContainsKey('SCADA_ENGINE_URL')) { $engineUrl = ([string]$settings['SCADA_ENGINE_URL']).TrimEnd('/') }
if (-not $engineUrl) {
    Write-Host 'Engine /health: SCADA_ENGINE_URL not set'
} else {
    try {
        $r = Invoke-WebRequest -Uri "$engineUrl/health" -UseBasicParsing -TimeoutSec $TimeoutSec -MaximumRedirection 0
        $status = '?'
        try { $status = ($r.Content | ConvertFrom-Json).status } catch { $status = '?' }
        Write-Host "Engine /health: $engineUrl -> HTTP $($r.StatusCode), status $status"
    } catch {
        $resp = $null
        if ($_.Exception.PSObject.Properties['Response']) { $resp = $_.Exception.Response }
        if ($resp) {
            Write-Host "Engine /health: $engineUrl -> HTTP $([int]$resp.StatusCode) (engine reachable but unhealthy: check its MongoDB)"
        } else {
            Write-Host "Engine /health: $engineUrl -> NOT reachable ($($_.Exception.Message))"
        }
    }
}

# Log tail
$logFile = ''
if ($settings.ContainsKey('SCADA_GATEWAY_LOG_FILE')) { $logFile = [string]$settings['SCADA_GATEWAY_LOG_FILE'] }
if (-not $logFile) {
    Write-Host 'Log file      : SCADA_GATEWAY_LOG_FILE not set (console only)'
} elseif (-not (Test-Path -LiteralPath $logFile -PathType Leaf)) {
    Write-Host "Log file      : $logFile (not created yet)"
} else {
    Write-Host "== Last $Lines line(s) of $logFile =="
    Get-Content -LiteralPath $logFile -Tail $Lines
}

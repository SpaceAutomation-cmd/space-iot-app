<#
.SYNOPSIS
  Space Automation SCADA (SpaceIoT): run the read-only Modbus TCP PLC gateway on a site PC.

.DESCRIPTION
  Loads gateway.env into this process (values are never printed), uses the desktop\.venv Python
  (the same as activating the venv) and runs "python -m scada_gateway".

  -Supervise (used by the Scheduled Task): restarts the gateway when it exits, with a growing
  delay (5 s up to 60 s). A configuration error (exit code 2) is not retried in a fast loop: the
  script exits so the task shows the failure, and Task Scheduler retries it every minute.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\run-gateway.ps1
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\run-gateway.ps1 -CheckConfig
#>
[CmdletBinding()]
param(
    [string]$EnvFile = (Join-Path $PSScriptRoot 'gateway.env'),
    [string]$DesktopDir = '',
    [switch]$Supervise,
    [switch]$CheckConfig,
    [switch]$NoEngineCheck,
    [string]$LogLevel = 'INFO'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'gateway-common.ps1')

if (-not $DesktopDir) { $DesktopDir = Get-GatewayDesktopDir }
$EnvFile = (Resolve-Path -LiteralPath $EnvFile).Path
$python = Get-GatewayPython $DesktopDir
if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
    throw "Python venv not found at $python. Create it first (see deploy\windows\README.md, step 2)."
}

# Load gateway.env into this process only (never into the machine or user environment). Names only are shown.
$settings = Read-GatewayEnv $EnvFile
foreach ($key in $settings.Keys) {
    [Environment]::SetEnvironmentVariable($key, [string]$settings[$key], 'Process')
}
Write-Host "Loaded $($settings.Count) setting(s) from $EnvFile (values not shown)"

# Equivalent of activating the venv for the child process.
$env:VIRTUAL_ENV = Join-Path $DesktopDir '.venv'
$env:PATH = (Join-Path $env:VIRTUAL_ENV 'Scripts') + ';' + $env:PATH
$env:PYTHONUNBUFFERED = '1'
Set-Location -LiteralPath $DesktopDir   # relative SCADA_GATEWAY_CONFIG paths are relative to desktop\

$gatewayArgs = @('-m', 'scada_gateway', '--env-file', $EnvFile, '--log-level', $LogLevel)
if ($CheckConfig) {
    $gatewayArgs += '--check-config'
    if ($NoEngineCheck) { $gatewayArgs += '--no-engine-check' }
    & $python @gatewayArgs
    exit $LASTEXITCODE
}

if (-not $Supervise) {
    & $python @gatewayArgs
    exit $LASTEXITCODE
}

$delay = 5
while ($true) {
    $started = Get-Date
    & $python @gatewayArgs
    $code = $LASTEXITCODE
    if ($code -eq 2) {
        Write-Host "Gateway configuration error (exit 2): fix gateway.env, then check with run-gateway.ps1 -CheckConfig"
        exit 2
    }
    # A run that lasted more than 5 minutes resets the back-off.
    if (((Get-Date) - $started).TotalMinutes -gt 5) { $delay = 5 }
    Write-Host "Gateway exited with code $code; restarting in $delay s"
    Start-Sleep -Seconds $delay
    $delay = [Math]::Min($delay * 2, 60)
}

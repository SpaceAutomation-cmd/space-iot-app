<#
.SYNOPSIS
  Space Automation SCADA (SpaceIoT): install the site PC gateway so it starts with Windows and
  restarts after a failure. Idempotent: running it again updates the installation.

.DESCRIPTION
  -Mode ScheduledTask (default, no third-party software):
      Scheduled Task "SpaceAutomationScadaGateway", trigger At startup, runs as SYSTEM, no execution
      time limit, restart on failure every 1 minute (up to 999 times). The task runs
      run-gateway.ps1 -Supervise, which also restarts the gateway itself if it exits.
  -Mode NSSM:
      Windows Service "SpaceAutomationScadaGateway" through nssm.exe (on PATH or -NssmPath):
      automatic start, restart on exit after 10 s. The token stays in gateway.env (not in the
      service registry): the gateway reads the file with --env-file.

  Before installing, gateway.env is checked with "python -m scada_gateway --check-config"
  (including the engine /health and the token), unless -SkipCheck is given. gateway.env is then
  restricted to Administrators and SYSTEM (it holds the gateway token), unless -SkipAcl.
  Installing one mode removes the other one, so a PC never runs two gateways.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install-gateway-service.ps1
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install-gateway-service.ps1 -Mode NSSM -NssmPath C:\Tools\nssm.exe
#>
[CmdletBinding()]
param(
    [ValidateSet('ScheduledTask', 'NSSM')]
    [string]$Mode = 'ScheduledTask',
    [string]$EnvFile = (Join-Path $PSScriptRoot 'gateway.env'),
    [string]$NssmPath = '',
    [switch]$SkipCheck,
    [switch]$NoEngineCheck,
    [switch]$SkipAcl,
    [switch]$NoStart
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'gateway-common.ps1')

if (-not (Test-GatewayAdmin)) { throw 'Run this script from an elevated PowerShell (Run as administrator).' }

$desktopDir = Get-GatewayDesktopDir
$python = Get-GatewayPython $desktopDir
if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
    throw "Python venv not found at $python. Create it first (README.md, step 2)."
}
if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
    throw "$EnvFile not found. Copy gateway.env.template to gateway.env and fill it in (README.md, step 4)."
}
$EnvFile = (Resolve-Path -LiteralPath $EnvFile).Path
$runScript = Join-Path $PSScriptRoot 'run-gateway.ps1'
$settings = Read-GatewayEnv $EnvFile

# 1. Pre-flight check (prints PASS/WARN/FAIL lines; never the token).
if (-not $SkipCheck) {
    Write-Host '== Checking gateway.env (python -m scada_gateway --check-config) =='
    Push-Location -LiteralPath $desktopDir
    try {
        $checkArgs = @('-m', 'scada_gateway', '--check-config', '--env-file', $EnvFile)
        if ($NoEngineCheck) { $checkArgs += '--no-engine-check' }
        & $python @checkArgs
        $code = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($code -ne 0) {
        throw "Configuration check failed (exit $code). Fix gateway.env and run again (or -SkipCheck to install anyway)."
    }
}

# 2. Protect gateway.env: Administrators + SYSTEM only (SIDs, so it works on any Windows language).
if (-not $SkipAcl) {
    & icacls.exe $EnvFile /inheritance:r /grant:r '*S-1-5-32-544:(F)' '*S-1-5-18:(F)' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls failed on $EnvFile" }
    Write-Host 'gateway.env restricted to Administrators and SYSTEM'
}

# 3. Log folder (the gateway also creates it; done here so status works before the first start).
if ($settings.ContainsKey('SCADA_GATEWAY_LOG_FILE') -and $settings['SCADA_GATEWAY_LOG_FILE']) {
    $logDir = Split-Path -Parent $settings['SCADA_GATEWAY_LOG_FILE']
    if ($logDir -and -not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
}

function Remove-GatewayTask {
    if (Get-GatewayTask) {
        Write-Host "Removing Scheduled Task $script:GatewayTaskName"
        Stop-ScheduledTask -TaskName $script:GatewayTaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $script:GatewayTaskName -Confirm:$false
    }
}

function Remove-GatewayService([string]$Nssm) {
    $svc = Get-GatewayService
    if (-not $svc) { return }
    Write-Host "Removing service $script:GatewayServiceName"
    if ($svc.Status -ne 'Stopped') { Stop-Service -Name $script:GatewayServiceName -Force -ErrorAction SilentlyContinue }
    if ($Nssm) { & $Nssm remove $script:GatewayServiceName confirm | Out-Null }
    else { & sc.exe delete $script:GatewayServiceName | Out-Null }
}

if ($Mode -eq 'ScheduledTask') {
    # One gateway per PC: drop an NSSM install of it, and stop a running copy before re-registering.
    Remove-GatewayService (Resolve-GatewayNssm $NssmPath)
    if (Get-GatewayTask) { Stop-ScheduledTask -TaskName $script:GatewayTaskName -ErrorAction SilentlyContinue }
    Stop-GatewayProcess $desktopDir

    $argLine = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$runScript`" -EnvFile `"$EnvFile`" -Supervise"
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argLine -WorkingDirectory $desktopDir
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $taskSettings = New-ScheduledTaskSettingsSet `
        -RestartCount 999 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -StartWhenAvailable `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $script:GatewayTaskName -Description $script:GatewayDescription `
        -Action $action -Trigger $trigger -Principal $principal -Settings $taskSettings -Force | Out-Null
    Write-Host "Scheduled Task $script:GatewayTaskName registered (At startup, SYSTEM, restart every 1 min on failure, no time limit)"
    if (-not $NoStart) {
        Start-ScheduledTask -TaskName $script:GatewayTaskName
        Write-Host 'Started. Check it with: .\gateway-status.ps1'
    }
} else {
    $nssm = Resolve-GatewayNssm $NssmPath
    if (-not $nssm) { throw 'nssm.exe not found: put it on PATH or pass -NssmPath C:\path\to\nssm.exe (or use -Mode ScheduledTask).' }
    Remove-GatewayTask
    Remove-GatewayService $nssm
    Stop-GatewayProcess $desktopDir

    $svcLogDir = 'C:\ProgramData\SpaceIoT\ScadaGateway\logs'
    if ($settings.ContainsKey('SCADA_GATEWAY_LOG_FILE') -and $settings['SCADA_GATEWAY_LOG_FILE']) {
        $svcLogDir = Split-Path -Parent $settings['SCADA_GATEWAY_LOG_FILE']
    }
    if (-not (Test-Path -LiteralPath $svcLogDir)) { New-Item -ItemType Directory -Path $svcLogDir -Force | Out-Null }
    $serviceOut = Join-Path $svcLogDir 'service-console.log'

    & $nssm install $script:GatewayServiceName $python '-m' 'scada_gateway' '--env-file' $EnvFile | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'nssm install failed' }
    $nssmSettings = @(
        @('DisplayName', $script:GatewayDisplayName),
        @('Description', $script:GatewayDescription),
        @('AppDirectory', $desktopDir),
        @('Start', 'SERVICE_AUTO_START'),
        @('ObjectName', 'LocalSystem'),
        @('AppExit', 'Default', 'Restart'),
        @('AppRestartDelay', '10000'),
        @('AppThrottle', '15000'),
        @('AppStdout', $serviceOut),
        @('AppStderr', $serviceOut),
        @('AppRotateFiles', '1'),
        @('AppRotateOnline', '1'),
        @('AppRotateBytes', '10485760')
    )
    foreach ($s in $nssmSettings) {
        & $nssm set $script:GatewayServiceName @s | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "nssm set $($s[0]) failed" }
    }
    Write-Host "Service $script:GatewayServiceName installed with NSSM (automatic start, restart after 10 s)"
    if (-not $NoStart) {
        Start-Service -Name $script:GatewayServiceName
        Write-Host 'Started. Check it with: .\gateway-status.ps1'
    }
}

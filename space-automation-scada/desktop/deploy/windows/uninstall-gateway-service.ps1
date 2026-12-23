<#
.SYNOPSIS
  Space Automation SCADA (SpaceIoT): stop and remove the site PC gateway (Scheduled Task and/or
  NSSM service). Logs, gateway.env and the venv are kept unless -Purge is given.

.DESCRIPTION
  -Mode Auto (default) removes whichever is installed; ScheduledTask / NSSM remove only that one.
  -Purge also deletes gateway.env and the log folder (from SCADA_GATEWAY_LOG_FILE). It asks first;
  add -Confirm:$false to skip the question. Revoke the gateway token in the engine as well
  (POST /api/v1/scada/projects/{id}/gateways/{gatewayId}/revoke) when a PC is retired.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-gateway-service.ps1
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-gateway-service.ps1 -Purge
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param(
    [ValidateSet('Auto', 'ScheduledTask', 'NSSM')]
    [string]$Mode = 'Auto',
    [string]$EnvFile = (Join-Path $PSScriptRoot 'gateway.env'),
    [string]$NssmPath = '',
    [switch]$Purge
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'gateway-common.ps1')

if (-not (Test-GatewayAdmin)) { throw 'Run this script from an elevated PowerShell (Run as administrator).' }
$desktopDir = Get-GatewayDesktopDir
$removed = 0

if ($Mode -in @('Auto', 'ScheduledTask')) {
    if (Get-GatewayTask) {
        if ($PSCmdlet.ShouldProcess($script:GatewayTaskName, 'Stop and unregister the Scheduled Task')) {
            Stop-ScheduledTask -TaskName $script:GatewayTaskName -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $script:GatewayTaskName -Confirm:$false
            Write-Host "Scheduled Task $script:GatewayTaskName removed"
            $removed++
        }
    } elseif ($Mode -eq 'ScheduledTask') {
        Write-Host "Scheduled Task $script:GatewayTaskName is not installed"
    }
}

if ($Mode -in @('Auto', 'NSSM')) {
    $svc = Get-GatewayService
    if ($svc) {
        if ($PSCmdlet.ShouldProcess($script:GatewayServiceName, 'Stop and remove the Windows service')) {
            if ($svc.Status -ne 'Stopped') { Stop-Service -Name $script:GatewayServiceName -Force -ErrorAction SilentlyContinue }
            $nssm = Resolve-GatewayNssm $NssmPath
            if ($nssm) { & $nssm remove $script:GatewayServiceName confirm | Out-Null }
            else { & sc.exe delete $script:GatewayServiceName | Out-Null }
            Write-Host "Service $script:GatewayServiceName removed"
            $removed++
        }
    } elseif ($Mode -eq 'NSSM') {
        Write-Host "Service $script:GatewayServiceName is not installed"
    }
}

# Stopping the task ends powershell.exe; make sure its python child is gone too.
Stop-GatewayProcess $desktopDir
if ($removed -eq 0) { Write-Host 'Nothing was installed.' }

if ($Purge) {
    $logDir = $null
    if (Test-Path -LiteralPath $EnvFile -PathType Leaf) {
        $settings = Read-GatewayEnv $EnvFile
        if ($settings.ContainsKey('SCADA_GATEWAY_LOG_FILE') -and $settings['SCADA_GATEWAY_LOG_FILE']) {
            $logDir = Split-Path -Parent $settings['SCADA_GATEWAY_LOG_FILE']
        }
        if ($PSCmdlet.ShouldProcess($EnvFile, 'Delete gateway.env (holds the gateway token)')) {
            Remove-Item -LiteralPath $EnvFile -Force
            Write-Host "Deleted $EnvFile"
        }
    }
    if ($logDir -and (Test-Path -LiteralPath $logDir)) {
        if ($PSCmdlet.ShouldProcess($logDir, 'Delete the gateway log folder')) {
            Remove-Item -LiteralPath $logDir -Recurse -Force
            Write-Host "Deleted $logDir"
        }
    }
} else {
    Write-Host 'gateway.env and the logs were kept (use -Purge to delete them).'
}

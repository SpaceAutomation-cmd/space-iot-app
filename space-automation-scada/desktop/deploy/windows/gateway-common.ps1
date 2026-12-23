# Space Automation SCADA (SpaceIoT) - site PC gateway: shared helpers, dot-sourced by the other scripts.
# Windows PowerShell 5.1 and PowerShell 7. ASCII only (5.1 reads BOM-less files as ANSI).
#
# Secrets: Read-GatewayEnv returns the values in memory only. Nothing here prints a value; callers
# print names, counts and the engine URL (a public origin) only.

Set-StrictMode -Version Latest

$script:GatewayTaskName    = 'SpaceAutomationScadaGateway'
$script:GatewayServiceName = 'SpaceAutomationScadaGateway'
$script:GatewayDisplayName = 'Space Automation SCADA Gateway (SpaceIoT)'
$script:GatewayDescription = 'SpaceIoT Space Automation SCADA: read-only Modbus TCP PLC gateway (polls PLCs, pushes readings to the SCADA Engine).'

function Get-GatewayDesktopDir {
    # deploy\windows -> desktop (the folder that holds .venv and scada_gateway)
    return (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

function Get-GatewayPython([string]$DesktopDir) {
    return (Join-Path $DesktopDir '.venv\Scripts\python.exe')
}

function Read-GatewayEnv([string]$Path) {
    # KEY=VALUE lines; '#' comments and blank lines skipped; surrounding quotes removed.
    # Same rules as scada_gateway.config.load_dotenv_file.
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Env file not found: $Path (copy gateway.env.template to gateway.env and fill it in)"
    }
    $values = @{}
    foreach ($raw in [System.IO.File]::ReadAllLines($Path)) {
        $line = $raw.Trim()
        if ($line.Length -eq 0 -or $line.StartsWith('#')) { continue }
        $eq = $line.IndexOf('=')
        if ($eq -lt 1) { continue }
        $key = $line.Substring(0, $eq).Trim()
        $value = $line.Substring($eq + 1).Trim()
        if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
            $value = $value.Substring(1, $value.Length - 2)
        }
        if ($key -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { continue }
        $values[$key] = $value
    }
    return $values
}

function Get-GatewayProcess([string]$DesktopDir) {
    # python.exe processes of THIS install running "-m scada_gateway" (not the mock PLC, not --check-config).
    $python = Get-GatewayPython $DesktopDir
    $found = @()
    $procs = Get-CimInstance -ClassName Win32_Process -Filter "Name = 'python.exe'" -ErrorAction SilentlyContinue
    foreach ($p in @($procs)) {
        if ($null -eq $p -or $null -eq $p.CommandLine) { continue }
        $cmd = [string]$p.CommandLine
        if ($cmd -notmatch '-m\s+scada_gateway(\s|$)') { continue }
        if ($cmd -match '--check-config') { continue }
        if ($p.ExecutablePath -and ($p.ExecutablePath -ne $python)) { continue }
        $found += $p
    }
    return $found
}

function Stop-GatewayProcess([string]$DesktopDir) {
    foreach ($p in @(Get-GatewayProcess $DesktopDir)) {
        Write-Host "Stopping gateway process PID $($p.ProcessId)"
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
}

function Test-GatewayAdmin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Resolve-GatewayNssm([string]$NssmPath) {
    if ($NssmPath) {
        if (Test-Path -LiteralPath $NssmPath -PathType Leaf) { return (Resolve-Path -LiteralPath $NssmPath).Path }
        throw "nssm.exe not found at $NssmPath"
    }
    $cmd = Get-Command 'nssm.exe' -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Get-GatewayService {
    return (Get-Service -Name $script:GatewayServiceName -ErrorAction SilentlyContinue)
}

function Get-GatewayTask {
    return (Get-ScheduledTask -TaskName $script:GatewayTaskName -ErrorAction SilentlyContinue)
}

<#
Registers ONE ESP32 with SpaceIoT and makes a ready-to-flash scada_device folder for it (Windows).

  powershell -ExecutionPolicy Bypass -File esp32\tools\new_scada_unit.ps1 -Unit 1

It asks for the MAC address, the 6-character code from Devices > Add ESP32, and the MQTT broker host.
The API key is written only to device_secrets.h in the new folder. It is never shown and the server
cannot show it again, so keep that folder. Never commit it or send it to anyone.
#>
param(
  [Parameter(Mandatory = $true)][ValidateRange(1, 999)][int]$Unit,
  [string]$Mac,
  [string]$PairCode,
  [string]$MqttHost,
  [string]$BackendUrl = 'https://api.spaceautotech.com',
  [string]$OutputRoot = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'SpaceIoT-units')
)
$ErrorActionPreference = 'Stop'

if (-not $Mac)      { $Mac      = Read-Host 'MAC address (from the Arduino upload log)' }
if (-not $PairCode) { $PairCode = Read-Host '6-character code (web app > Devices > Add ESP32)' }
if (-not $MqttHost) { $MqttHost = Read-Host 'MQTT broker host (example: xxxx.s1.eu.hivemq.cloud)' }

$Mac = $Mac.Trim()
$PairCode = $PairCode.Trim().ToUpper()
$MqttHost = $MqttHost.Trim() -replace '^[a-zA-Z]+://', '' -replace '[:/].*$', ''
if (($Mac -replace '[:\-.\s]', '') -notmatch '^[0-9a-fA-F]{12}$') { throw 'The MAC address must have 12 hex digits, for example A4:CF:12:34:56:78.' }
if ($PairCode -notmatch '^[A-Z0-9]{6}$') { throw 'The code must have 6 letters or digits.' }
if ($MqttHost -notmatch '^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$' -or $MqttHost -match '^[\d.]+$') { throw 'The MQTT broker host must be a DNS name, not an IP address.' }
if ($BackendUrl -notmatch '^https://' -and $BackendUrl -notmatch '^http://(localhost|127\.0\.0\.1)(:\d+)?$') { throw 'The backend URL must start with https:// because the reply carries the API key.' }

# Prepare the folder first: the key is sent only once, so there must be a place to save it.
$source = Split-Path -Parent $PSScriptRoot
$folder = Join-Path (Join-Path $OutputRoot "unit-$Unit") 'scada_device'   # Arduino needs folder name = sketch name
$secrets = Join-Path $folder 'device_secrets.h'
if (Test-Path $secrets) { throw "Unit $Unit already has $secrets. Use that folder, or choose another unit number." }
New-Item -ItemType Directory -Force -Path $folder | Out-Null
foreach ($f in 'scada_device.ino', 'spaceiot_secure_transport.h', 'spaceiot_device_safety.h') {
  Copy-Item (Join-Path $source $f) $folder -Force
}
Set-Content -Path $secrets -Value '// registration not finished' -Encoding Ascii

$body = @{ mac = $Mac; pairCode = $PairCode; relayCount = 8; inputCount = 7 } | ConvertTo-Json
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $reply = Invoke-RestMethod -Method Post -Uri "$($BackendUrl.TrimEnd('/'))/api/devices/register" -ContentType 'application/json' -Body $body
} catch {
  Remove-Item $secrets
  $status = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }
  if ($status -eq 409) { throw 'This ESP32 is already registered. Use its existing folder, or delete the device in the web app and run this again.' }
  if ($status -eq 429) { throw 'Too many registrations (5 in 10 minutes). Wait 10 minutes and run this again.' }
  throw
}
if ($reply.deviceId -notmatch '^[0-9a-f]{24}$' -or -not $reply.apiKey) { Remove-Item $secrets; throw 'The server reply had no device id or key.' }

Set-Content -Path $secrets -Encoding Ascii -Value @(
  '// SECRET: this unit only. Never commit or share this file.',
  "#define SPACEIOT_DEVICE_ID      `"$($reply.deviceId)`"",
  "#define SPACEIOT_DEVICE_API_KEY `"$($reply.apiKey)`"",
  "#define SPACEIOT_MQTT_HOST      `"$MqttHost`""
)

Write-Host ''
Write-Host "Unit $Unit is registered."
Write-Host "  Device id : $($reply.deviceId)"
Write-Host "  Folder    : $folder"
Write-Host ''
Write-Host 'With an external broker (HiveMQ Cloud), create its login now in the broker console:'
Write-Host "  Username   : $($reply.deviceId)"
Write-Host '  Password   : SPACEIOT_DEVICE_API_KEY from device_secrets.h in that folder'
Write-Host "  Permission : publish and subscribe, topic filter devices/$($reply.deviceId)/#"
Write-Host 'Then open scada_device.ino from that folder in the Arduino IDE and upload it.'

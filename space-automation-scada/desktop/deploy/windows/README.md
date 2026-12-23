# Space Automation SCADA: site PC gateway on Windows

How to install the SpaceIoT SCADA gateway on the Windows PC next to the PLCs. Once installed, it starts with Windows, restarts itself after a failure, and keeps rotating log files.

The gateway **only reads** from the PLCs (Modbus TCP function codes 01-04). It never writes to a PLC. It makes outbound connections only: TCP 502 to the PLCs, and HTTPS to the SCADA Engine.

| File | Purpose |
|---|---|
| `gateway.env.template` | Configuration template. Copy it to `gateway.env` (git-ignored). |
| `run-gateway.ps1` | Loads `gateway.env` (never prints values) and runs `python -m scada_gateway` from `desktop\.venv`. `-CheckConfig` runs the pre-flight check only. |
| `install-gateway-service.ps1` | Checks the config, then installs the Scheduled Task (default) or an NSSM service. Safe to run again. |
| `uninstall-gateway-service.ps1` | Stops and removes it. Keeps `gateway.env` and logs unless `-Purge`. |
| `gateway-status.ps1` | Task/service state, PID and uptime, engine `/health`, last 30 log lines. |
| `gateway-common.ps1` | Helpers used by the scripts above. |

Supported: Windows 10/11 and Windows Server 2019/2022. Use Windows PowerShell 5.1 (built in) or PowerShell 7, from an **elevated** prompt (Run as administrator) for install and uninstall.

## 1. Network: a static PLC NIC

Use two network adapters:

- **PLC network:** static IP on the PLC subnet, with no default gateway and no DNS.
- **Uplink:** the normal network with internet or plant LAN access to the SCADA Engine.

Example: PLCs on `192.168.10.0/24`, this PC at `192.168.10.50`:

```powershell
Get-NetAdapter                                   # find the PLC adapter name, e.g. "Ethernet 2"
Rename-NetAdapter -Name "Ethernet 2" -NewName "PLC"
New-NetIPAddress -InterfaceAlias "PLC" -IPAddress 192.168.10.50 -PrefixLength 24   # no -DefaultGateway
Set-DnsClientServerAddress -InterfaceAlias "PLC" -ResetServerAddresses
Set-NetIPInterface -InterfaceAlias "PLC" -InterfaceMetric 50                       # uplink stays the default route
Set-NetConnectionProfile -InterfaceAlias "PLC" -NetworkCategory Private
Test-NetConnection 192.168.10.10 -Port 502       # each PLC: TcpTestSucceeded : True
```

Never bridge the PLC network to the uplink, and never route it to the internet.

## 2. Python and the gateway

1. Install Python 3.11, 3.12 or 3.13 (64-bit) from python.org, for all users, and tick "Add to PATH".
2. Copy the `space-automation-scada\desktop` folder to the PC, e.g. `C:\SpaceIoT\scada\desktop`.
3. Create the venv and install the gateway. This installs production dependencies only (`pymodbus`, `httpx`, both pinned in `pyproject.toml`):

```powershell
cd C:\SpaceIoT\scada\desktop
py -3.13 -m venv .venv
.venv\Scripts\python -m pip install --upgrade pip
.venv\Scripts\python -m pip install .
.venv\Scripts\python -m scada_gateway --help
```

If the PC has no internet access, build wheels on a connected PC with `pip download . -d wheels`, copy the `wheels` folder over, and install with `pip install --no-index --find-links wheels .`.

## 3. Gateway token (once per PC)

An engineer (or admin) of the SCADA project creates one **project-bound** token per gateway PC. `$access` is their own SpaceIoT access token, used for this call only:

```powershell
$engine = "https://scada-engine.example.com"
$r = Invoke-RestMethod -Method Post -Uri "$engine/api/v1/scada/projects/<project id>/gateways" `
       -Headers @{ Authorization = "Bearer $access" } -ContentType "application/json" -Body '{"name": "PH-01 control room PC"}'
$r.token   # sgw_... shown ONCE; paste it into gateway.env, then close the window
```

The token opens **only that project**. The engine stores only a hash of it, and records when the gateway last connected.
- **List tokens:** `GET .../projects/<id>/gateways`. This never shows a token.
- **Revoke:** `POST .../projects/<id>/gateways/<gatewayId>/revoke`. Do this when a PC is lost, replaced or retired.
- A SpaceIoT user access token (JWT) is refused, because it expires after about 15 minutes. The engine's shared development credential is refused in production.

## 4. Configure

```powershell
cd C:\SpaceIoT\scada\desktop\deploy\windows
copy gateway.env.template gateway.env
notepad gateway.env          # SCADA_ENGINE_URL, SCADA_PROJECT_ID, SCADA_GATEWAY_TOKEN; check the log path
powershell -NoProfile -ExecutionPolicy Bypass -File .\run-gateway.ps1 -CheckConfig
```

`-CheckConfig` prints one line per check, then `RESULT: OK` or `RESULT: FAIL` (exit code 0 or 1). It checks:
- the settings and their ranges;
- the PLC address map and the log settings;
- that `GET <engine>/health` answers;
- that the engine accepts the token for this project, and how many PLCs and tags the project has.

The token is never printed. Add `-NoEngineCheck` to skip the network checks.

To run the gateway in the foreground for a first test (Ctrl+C to stop):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\run-gateway.ps1
```

## 5. Install the auto-start service

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-gateway-service.ps1
```

The installer does four things:
1. It runs the config check. If the check fails, nothing is installed; `-SkipCheck` overrides this.
2. It restricts `gateway.env` to Administrators and SYSTEM (`-SkipAcl` to keep the current permissions).
3. It registers the Scheduled Task `SpaceAutomationScadaGateway`:
   - trigger **At startup**, running as SYSTEM;
   - **restart on failure every 1 minute, up to 999 times**;
   - **no execution time limit**.
4. It starts the task.

The task runs `run-gateway.ps1 -Supervise`, which also restarts the gateway when it exits (back-off of 5 s up to 60 s). It doesn't retry a configuration error in a loop: the task shows it as failed instead.

**NSSM alternative** (a real Windows Service). This needs `nssm.exe`, either on PATH or given with `-NssmPath`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-gateway-service.ps1 -Mode NSSM -NssmPath C:\Tools\nssm.exe
```

- The service starts automatically and is restarted 10 s after any exit.
- The token is not stored in the service registry: the gateway reads `gateway.env` itself.
- Console output goes to `service-console.log`, rotated by NSSM, next to the gateway log.

Installing one mode removes the other, so a PC never runs two gateways. Re-run the installer after changing `gateway.env` or updating the gateway.

## 6. Firewall

The gateway needs **no inbound** rules. If outbound traffic is restricted, allow only these:

```powershell
$py = "C:\SpaceIoT\scada\desktop\.venv\Scripts\python.exe"
New-NetFirewallRule -DisplayName "SpaceIoT SCADA gateway - Modbus TCP to PLCs" -Direction Outbound -Program $py `
  -Protocol TCP -RemotePort 502 -RemoteAddress 192.168.10.0/24 -Action Allow
New-NetFirewallRule -DisplayName "SpaceIoT SCADA gateway - HTTPS to SCADA Engine" -Direction Outbound -Program $py `
  -Protocol TCP -RemotePort 443 -Action Allow
```

On-premise engines on the plant LAN (`http://<server>:8001`) need TCP 8001 instead of 443. Also keep inbound Modbus (TCP 502) blocked on this PC: it is a client, not a PLC.

## 7. Operate

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\gateway-status.ps1                 # state, PID, uptime, /health, last 30 log lines
Get-Content C:\ProgramData\SpaceIoT\ScadaGateway\logs\gateway.log -Tail 50 -Wait          # follow the log
Stop-ScheduledTask SpaceAutomationScadaGateway; Start-ScheduledTask SpaceAutomationScadaGateway   # restart
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-gateway-service.ps1      # remove (keeps config and logs)
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-gateway-service.ps1 -Purge   # also deletes gateway.env and logs
```

Logs rotate at `SCADA_GATEWAY_LOG_MAX_MB` (default 10 MB), and `SCADA_GATEWAY_LOG_BACKUPS` old files are kept (default 5).

## Troubleshooting

| Symptom | Check |
|---|---|
| `RESULT: FAIL`, `SCADA_GATEWAY_TOKEN ... not a project-bound gateway token` | Create an `sgw_` token (step 3). User JWTs and the development shared credential are refused. |
| `engine accepts the token: ... HTTP 401/403` | Wrong project id, revoked token, or a typo. Create a new token and revoke the old one. |
| `engine /health: not reachable` | Check the uplink, DNS and proxy. Run `Test-NetConnection <engine host> -Port 443`. |
| `engine /health: HTTP 503` | The engine is up but its MongoDB is unreachable. Contact whoever runs the engine. |
| Every tag is BAD `comm_error` and a COMM_LOSS alarm is active | The PLC is off or unreachable. Run `Test-NetConnection <plc ip> -Port 502` and check the PLC NIC (step 1). |
| Task state `Ready` and process NOT running | Run `run-gateway.ps1 -CheckConfig`. A configuration error (exit 2) stops the supervisor; fix `gateway.env` and re-run the installer. |
| `gateway-status.ps1` cannot read `gateway.env` | It is restricted to Administrators: run the status script elevated. |
| Gateway silent for about 90 s | The engine raises COMM_LOSS (`gateway_silent`) by itself, so the alarm shows even with this PC off. |

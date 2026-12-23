# Space Automation SCADA Desktop: local Modbus TCP gateway (Phase 1C)

`scada_gateway` runs next to the PLCs. It polls them over Modbus TCP, **read-only**, and pushes raw values to the SpaceIoT SCADA Engine (`POST /api/v1/scada/projects/{id}/ingest`, format `spaceiot-plc-readings-v1`). The engine applies scaling, 4–20 mA wire-break detection, history and the WebSocket stream, and flags every value `simulation: false`.

The package also contains `scada_gateway.mock_plc`, a virtual Pump House PLC for testing without hardware.

Python 3.13. Dependencies: `pymodbus==3.16.3` and `httpx==0.29.0`.

## Install (Windows)

```powershell
cd space-automation-scada\desktop
py -3.13 -m venv .venv
.venv\Scripts\python -m pip install -r requirements-dev.txt   # editable install + test tools + engine test deps
copy .env.example .env                                         # then fill in SCADA_PROJECT_ID and SCADA_GATEWAY_TOKEN
```

## Run: virtual PLC → gateway → engine → web HMI

Use four terminals.

**1. Virtual PLC** (Modbus TCP on 127.0.0.1:5020; updates every second):

```powershell
cd space-automation-scada\desktop
.venv\Scripts\python -m scada_gateway.mock_plc --host 127.0.0.1 --port 5020
# options: --no-faults, --wire-break flow (repeatable: level, pressure, flow, current1..3), --seed N, --tick-ms 1000
```

**2. SCADA Engine** (see `../engine/README.md`):

```powershell
cd space-automation-scada\engine
$env:SCADA_CORS_ORIGINS = "http://127.0.0.1:5174,http://localhost:5174"
.venv\Scripts\python -m scada_engine
```

**3. Web HMI** (`../web/README.md`): `cd space-automation-scada\web; npm run dev`. Open http://127.0.0.1:5174, sign in, and click **Create Demo Pump House**. Copy the project id, and leave the simulator stopped: the gateway now provides the values. (While a gateway feeds the project, the engine refuses to start the simulator: 409 `LIVE_INGEST_ACTIVE`.)

**4. Gateway token** (once per gateway PC). Signed in as the project's engineer (or admin), create a project-bound token. `$access` is your SpaceIoT access token, used only for this call:

```powershell
$r = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:8001/api/v1/scada/projects/<project id>/gateways" `
       -Headers @{ Authorization = "Bearer $access" } -ContentType "application/json" -Body '{"name": "PH-01 control room PC"}'
$r.token   # sgw_... : shown ONCE, stored by the engine only as a hash. Keep it in the gateway PC's .env.
```

The token opens **only this project** (another project: 403), records `lastSeenAt`, and stops working immediately when revoked:
- revoke: `POST .../projects/<project id>/gateways/<gatewayId>/revoke`;
- list: `GET .../projects/<project id>/gateways` (never shows tokens).

**5. Gateway:**

```powershell
cd space-automation-scada\desktop
$env:SCADA_PROJECT_ID = "<project id>"
$env:SCADA_GATEWAY_TOKEN = "<the sgw_... token from step 4>"
$env:SCADA_PLC_ADDRESS_MAP = "192.168.10.10:502=127.0.0.1:5020"   # the demo PLC address -> the virtual PLC
.venv\Scripts\python -m scada_gateway
```

The mimic now shows live values with `simulation: false`. To test fault handling:
- **Comm loss:** stop the virtual PLC (Ctrl+C). Every tag goes BAD (`comm_error`), and the gateway reconnects with exponential backoff. Restart it and the tags return to GOOD.
- **Wire break:** start the virtual PLC with `--wire-break flow`. Flow shows BAD `wire_break` (1.5 mA).

**Alarms (Phase 2A):** with the demo's default alarm rules in place:
- `--wire-break flow` raises **FT-101 header flow 4–20 mA loop: wire break / out of range** (HIGH);
- stopping the virtual PLC raises **PH-01 PLC-1 communication lost** (CRITICAL) after the gateway reports `comm_error`;
- stopping the **gateway itself** (Ctrl+C, PC or network down) raises the same COMM_LOSS alarm about 90 s later (`SCADA_TAG_STALE_SECONDS`), from the engine's periodic sweep, even though no data arrives (journal reason `gateway_silent`);
- the periodic P-02 trip raises **Pump P-02 fault / trip** (CRITICAL).

Each one appears in the alarm banner and in **Alarms & Events**. Its equipment is marked on the mimic. It clears (and, if acknowledged, is archived) when the condition goes away. No desktop code changed for this.

## Gateway options

Settings come from the environment, or from a `.env` file (`--env-file`; the environment wins). See `.env.example`.

| Variable / flag | Default | Meaning |
|---|---|---|
| `SCADA_ENGINE_URL` / `--engine-url` | `http://127.0.0.1:8001` | Engine origin |
| `SCADA_PROJECT_ID` / `--project-id` | — | Project to supervise |
| `SCADA_GATEWAY_TOKEN` | — | Bearer credential, from the environment only (see Security) |
| `SCADA_GATEWAY_ID` | `gw-<host name>` | Sent as `gatewayId` |
| `SCADA_POLL_INTERVAL_MS` / `--interval-ms` | 1000 | Poll cycle (100–60000) |
| `SCADA_MODBUS_TIMEOUT_S` | 2 | Connect / read timeout |
| `SCADA_RECONNECT_MIN_S`, `SCADA_RECONNECT_MAX_S` | 1, 30 | Reconnect backoff: doubles per failure, ±20 % jitter |
| `SCADA_ENGINE_TIMEOUT_S` | 5 | HTTP timeout |
| `SCADA_PROFILE_REFRESH_S` | 60 | Re-reads the PLC profile; pollers are rebuilt only if it changed |
| `SCADA_GATEWAY_CONFIG` / `--config` | — | Local JSON profile (`spaceiot-gateway-config-v1`), used when the engine is unreachable at start-up |
| `--offline` | off | Use only `--config`; never fetch the profile from the engine |
| `--save-config PATH` | — | Write the fetched profile to PATH for later fallback / offline use |
| `SCADA_PLC_ADDRESS_MAP` / `--plc-map` | — | `FROM_HOST[:PORT]=TO_HOST[:PORT],...` overrides a PLC address |
| `--once` | off | One poll + push cycle, then exit |

### How it works

1. At start-up the gateway reads `GET .../plcs` and `GET .../tags`, or the local config if the engine is unreachable.
2. It groups each PLC's tags into contiguous read requests per table:

   | Area | Table | Function code |
   |---|---|---|
   | `do` | COIL | FC 01 |
   | `di` | DISCRETE_INPUT | FC 02 |
   | `ai` (`aiRegister: input`, the default) | INPUT_REGISTER | FC 04 |
   | `ai` (`aiRegister: holding`) | HOLDING_REGISTER | FC 03 |

3. Each enabled PLC has its **own poll loop**, so a slow or timing-out PLC never delays the others. Every poll interval the gateway pushes one batch with the latest reading of every PLC. A PLC still waiting on a reply after one interval plus a short grace (25 %, at least 50 ms; it absorbs timer jitter) is left out of that batch and counted in `late_plcs`.
4. If a PLC fails to connect, it is reported `comm_error` (all its tags BAD) and retried with backoff. On reconnect the tags return to GOOD.
5. A Modbus exception on one block marks only that block's tags BAD: `illegal_address`, `device_busy`, `timeout` or `read_error`. A **short or malformed reply** has the same effect: fewer registers than requested, missing or out-of-range values, or an unreadable response all give `read_error` for that block, and the connection stays up. The gateway never raises an `IndexError`.
6. An **unexpected error inside one PLC's poller** (a library or code bug) is isolated to that PLC. It is reported `comm_error`, its connection is reset and backed off, and the other PLCs are polled and pushed as usual. An unexpected error in a whole cycle is logged and retried with exponential backoff (poll interval × 2ⁿ⁻¹, capped at `SCADA_RECONNECT_MAX_S`). The process keeps running.
7. Engine errors (down, 5xx, 401) are counted and logged once per distinct error. Polling continues and nothing crashes. Values are not buffered while the engine is down; the engine marks them STALE on its own.
8. Ctrl+C stops cleanly and closes every Modbus connection.

**Data types (AI tags):** set per tag in the engine (`dataType`, `wordOrder`, `bitIndex`) or in the local config. `uint16` (default), `int16` (two's complement), `uint32` / `int32` / `float32` (two registers, word order `ABCD` default, `CDAB`, `BADC`, `DCBA`) and `bit` (`bitIndex` 0–15 of one register). Read blocks never split a two-register value. A float32 that is NaN or ±Inf is sent as `invalid_raw` (BAD).

**4–20 mA convention:** analog registers are µA counts, 4000..20000 = 4..20 mA. Scale the AI tags `rawMin 4000, rawMax 20000` with `diagnostics.kind = 4-20mA`; the web demo project does this.

## Virtual Pump House PLC (`mock_plc`)

The virtual PLC serves 21 points: 10 DI, 5 DO and 6 AI (4–20 mA). It is a small asyncio Modbus TCP server that answers FC 01–04 only. Any other function code, including every write, gets exception 01 and is counted in `write_attempts`.

| Area | Address | Signal |
|---|---|---|
| DI | 0–5 | P-01 / P-02 / P-03 run feedback and fault, alternating (run0, fault0, run1, fault1, run2, fault2) |
| DI | 6–9 | MBFV-01 open / closed, MBFV-02 open / closed limits |
| DO (coils) | 0–2 | P-01 / P-02 / P-03 run commands |
| DO (coils) | 3–4 | MBFV-01 open command (≥ 1 pump running), MBFV-02 open command (≥ 2 pumps running) |
| AI (IR, mirrored in HR) | 0 | Sump level, 0–6 m |
| AI | 1 | Discharge pressure, 0–10 bar |
| AI | 2 | Flow, 0–600 m³/h |
| AI | 3–5 | P-01 / P-02 / P-03 motor current, 0–150 A |

With `--typed-demo` the virtual PLC also serves typed registers (input and holding): temperature int16 at 6 (×0.1 °C, can be negative), active power float32 kW at 8–9 (ABCD), power factor float32 at 10–11 (CDAB), energy uint32 kWh at 12–13 (ABCD) and status bits at 14.

Plant logic:
- P-01 starts at ≥ 60 % level and P-02 at ≥ 75 %; both stop at ≤ 30 %.
- P-03 is the standby pump; it runs while a duty pump is tripped.
- With faults enabled (the default; `--no-faults` turns them off), P-02 trips for 25 s every 3 min of plant time.

## VIDC Lift Irrigation Pump House (`mock_plc --vidc`, Phase 3A)

`--vidc` turns the virtual PLC into the four PLCs of the VIDC template (`vidc-pump-house-v1`, contract §3H) on **one port**, told apart by Modbus unit id:

| Unit | Device | Serves |
|---|---|---|
| 1 | `VIDC-PLC-1` | coils 0–4, DI 0–30 (pumps, MBFVs, lube), 4–20 mA AI 0–7 (sump, header pressure / flow, motor currents, OHT) |
| 2 | `VIDC-HT-LT` | DI 0–15 (VCBs, 2-of-3 interlock, APFC earth fault, LT ACB), float32 ABCD multifunction meter at IR 0–11, APFC stages uint16 at 12, 4–20 mA LT voltage / current at 13–14 |
| 3 | `VIDC-TEMP` | int16 PT100 IR 0–23 (°C × 10), thrust oil low DI 0–3 |
| 4 | `VIDC-DCDB` | 4–20 mA DC bus voltage / load current / earth leakage IR 0–2, DI 0–4 (charger AC fail, charger fail, earth fault, DC fail) |

Holding registers mirror the input registers. An unknown unit id gets exception 0x0B; a table a device does not have (for example coils on unit 2) gets exception 02; writes get exception 01 on every unit. Values come from `scada_gateway/vidc_plant.py`, a byte-identical copy of the engine's VIDC simulator model.

Run it end to end (engine and web as in steps 2–3 above, but click **Create VIDC Pump House** instead of the demo):

```powershell
cd space-automation-scada\desktop
.venv\Scripts\python -m scada_gateway.mock_plc --host 127.0.0.1 --port 5020 --vidc
# fault scenarios (repeatable): --vidc-scenario power_cap  --vidc-scenario winding_overtemp  --vidc-scenario dc_undervoltage ...
```

Then create a gateway token for the VIDC project (step 4) and start the gateway with the template's PLC address mapped to the virtual PLC:

```powershell
$env:SCADA_PROJECT_ID = "<VIDC project id>"
$env:SCADA_GATEWAY_TOKEN = "<sgw_... token>"
$env:SCADA_PLC_ADDRESS_MAP = "192.168.10.20:502=127.0.0.1:5020"   # all four VIDC PLCs -> the virtual PLC (unit ids 1-4)
.venv\Scripts\python -m scada_gateway
```

All 105 tags arrive GOOD with `simulation: false`; the **Electrical & Health** tab shows the HT single-line diagram, power against the 2.15 MW cap, the PT100 matrix, DCDB and lube status. Scenario names: `power_cap`, `low_pf`, `capacitor_earth_fault`, `vcb_trip`, `trip_circuit_unhealthy`, `interlock_violation`, `winding_overtemp`, `bearing_overtemp`, `thrust_oil_low`, `lube_no_flow`, `booster_trip`, `filter_high_dp`, `oht_low`, `dc_undervoltage`, `dc_overvoltage`, `dc_earth_fault`, `charger_fail`, `mbfv_torque_trip`.

## Production on a Windows site PC (Phase 3B)

Rotating file logs (`SCADA_GATEWAY_LOG_FILE`, `SCADA_GATEWAY_LOG_MAX_MB` 1–100, default 10, `SCADA_GATEWAY_LOG_BACKUPS` 1–30, default 5), a pre-flight check (`python -m scada_gateway --check-config [--no-engine-check]`: PASS / WARN / FAIL per setting, exit 0 only when nothing fails, the token is never printed) and start-at-boot install scripts (Scheduled Task or NSSM): see `deploy/windows/README.md` and `../deploy/DEPLOYMENT_RUNBOOK.md`.

## Security

- **Read-only Modbus.** `ReadOnlyModbusClient` exposes only `read(table, start, count)` for FC 01/02/03/04; `assert_read_only` rejects any other function code. The pymodbus client is private to it, so no code path can issue FC 05/06/15/16. `tests/test_modbus_map.py` and `tests/test_poller.py` check this.
- **Credentials.** `SCADA_GATEWAY_TOKEN` is read from the environment only, never from a command-line flag, so it does not show in process lists. It is never logged, never written to the local config, and left out of `repr()`.
  - **Project-bound gateway token** (`sgw_…`, step 4): the production credential. It is long-lived, opens only its own project's ingest and two profile routes, and can be revoked at any time. The engine stores only its SHA-256 hash.
  - **SpaceIoT user access tokens (JWTs) are refused at start-up** (exit code 2, "looks like a SpaceIoT user access token"). They expire after about 15 minutes, after which every push would fail silently.
  - **Development only:** the engine's shared `SCADA_INGEST_SERVICE_TOKEN` still works against a non-production engine, and the gateway logs a warning. It opens every project of that engine, so a production engine refuses to start with it set.
- **Network.** The gateway connects only to the PLCs in its profile and to the engine URL, and it does not follow HTTP redirects. Use `https://` for an engine that is not on localhost.
- Never commit `.env`. `desktop/.env*` (except `.env.example`), `desktop/.venv/` and `desktop/gateway*.json` are git-ignored.

## Tests

```powershell
cd space-automation-scada\desktop
.venv\Scripts\python -m pytest -q
```

| File | Covers |
|---|---|
| `test_modbus_map.py` | Area ↔ table mapping, read-only enforcement, request planning |
| `test_mock_plc.py` | The Modbus server: FC 01–04, write and illegal-address exceptions, plant logic |
| `test_poller.py` | Live polling of the virtual PLC on an ephemeral port; FC 03 holding registers; exception blocks; disconnect → BAD → reconnect → GOOD; backoff |
| `test_profile_config.py` | Engine and local profiles, address map, settings, token hygiene |
| `test_gateway_e2e.py` | A real engine (uvicorn and mongomock on an ephemeral port), end to end: `simulation: false`, 4–20 mA scaling, wire break, the WebSocket broadcast, comm loss, a project-bound gateway token (created, used, revoked → 401) and a refused user JWT, engine outage and local-config fallback |
| `test_hardening.py` | Short / malformed PLC replies → `read_error` without crashing; one PLC's poller exception isolated as `comm_error`; cycle errors survived with backoff; user JWTs refused at start-up (also via the CLI) |
| `test_vidc_mock_plc.py` | Phase 3A `--vidc`: parity with the engine model, per-unit images and exceptions (0x0B / 02 / 01), scenarios, CLI, real TCP reads with typed decoding, and end to end: `vidc-demo` project → gateway with the address map → 4 PLCs, 105 GOOD readings, `simulation: false`, no writes |

## Later: PySide6 desktop client

A PySide6 client is planned; see `../docs/SPACEIOT_SCADA_ARCHITECTURE.md` §5. It will:
- sign in through SpaceIoT Core;
- edit projects in the shared format;
- talk only to the central server over HTTPS.

The gateway stays a separate headless process.

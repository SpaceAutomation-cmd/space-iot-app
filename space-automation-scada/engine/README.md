# SCADA Engine (Phase 0)

Python FastAPI service. It verifies SpaceIoT Core access tokens, reads Core collections read-only, and owns the `scada_*` collections.

## Run locally (Windows)

```powershell
cd space-automation-scada\engine
py -3.13 -m venv .venv
.venv\Scripts\python -m pip install -r requirements-dev.txt
# Configure through environment variables (see .env.example; never commit real values):
$env:MONGODB_URI = "mongodb://127.0.0.1:27017/iot-space"
$env:SPACEIOT_API_BASE_URL = "http://127.0.0.1:5000"
$env:SPACEIOT_INTERNAL_SERVICE_TOKEN = "<32+ random characters>"
$env:SPACEIOT_JWT_SECRET = "<the backend's JWT_SECRET>"
.venv\Scripts\python -m scada_engine        # http://127.0.0.1:8001/health
```

Python 3.11–3.13 (3.15 lacks wheels for some dependencies). The service binds to 127.0.0.1 by default; put it behind the reverse proxy in production.

## Tests

```powershell
.venv\Scripts\python -m pytest -rs
# Optional, against a real MongoDB (uses and then drops a throwaway scada_engine_test_* database):
$env:SCADA_TEST_MONGODB_URI = "mongodb://127.0.0.1:27017"; .venv\Scripts\python -m pytest tests\test_mongo_integration.py
```

`tests/test_core_parity.py` runs SpaceIoT Core's own TypeScript (`backend/src/utils/tokens.ts`, `models/modulePermissions.ts`, `models/User.ts`, read-only) and fails if the engine's port of the token and page-permission rules differs. It also compares the module rule (`canAccessSubpage` / `effectiveSubpages`). It needs Node and `backend/node_modules`; otherwise it is skipped.

## Endpoints

| Method | Path | Auth |
|---|---|---|
| GET | `/health` | public: overall status + each dependency's checked status (503 when MongoDB is down) |
| GET | `/api/v1/scada/health` | public: full report (latency, Core's reported database/broker state, check time) |
| GET | `/api/v1/scada/capabilities` | public: API version, project format versions, feature flags (control, PLC, MQTT all off) |
| GET | `/ready` | public (MongoDB ping only) |
| GET | `/api/v1/scada/me` | Core access token |
| GET | `/api/v1/scada/info` | token + `scada` page |
| GET, POST | `/api/v1/scada/projects` | token + `scada` page; owner-scoped |
| GET | `/api/v1/scada/projects/{id}` | token + `scada` page; another owner's project answers 404 |
| POST | `/api/v1/scada/projects/validate` | token + `scada` page; stores nothing |
| GET, POST | `/api/v1/scada/projects/{id}/tag-bindings` | token + `scada` page + `scada.controllers` / `scada.ground_monitoring`; own controllers only, ground sites as in Core; `read_write` refused (403 `CONTROL_DISABLED`) |
| GET | `/api/v1/scada/internal/ping` | `X-Internal-Token` (= `SPACEIOT_INTERNAL_SERVICE_TOKEN`) |

### Phase 1A: standalone PLC tag runtime (read-only supervision)

| Method | Path | Auth |
|---|---|---|
| GET, POST | `/api/v1/scada/projects/{id}/plc-devices` | token + `scada` page; own project only (404 otherwise) |
| GET, PUT, DELETE | `/api/v1/scada/projects/{id}/plc-devices/{deviceId}` | same |
| POST | `/api/v1/scada/projects/{id}/plc-devices/{deviceId}/sync-tags[?prune=true]` | same; keeps existing aliases / scaling |
| GET, POST | `/api/v1/scada/projects/{id}/plc-tags` | same |
| PUT | `/api/v1/scada/projects/{id}/plc-tags/{tagId}` | same (`tagId` = `modbus:<device_id>:<area>:<address>`) |
| POST | `/api/v1/scada/ingest/plc-tags` | `X-SpaceIoT-Service-Token`: a project-bound gateway token (or, outside production, `SCADA_INGEST_SERVICE_TOKEN`); body `spaceiot-plc-tags-v1` |
| POST | `/api/v1/scada/projects/{id}/simulator/start`, `/stop` | token + page; values flagged `simulation: true`; 409 `LIVE_INGEST_ACTIVE` on a project a gateway is feeding |
| GET | `/api/v1/scada/projects/{id}/live` | token + page |
| GET | `/api/v1/scada/projects/{id}/history?tagId=&from=&to=&limit=` | token + page |
| WS | `/api/v1/scada/projects/{id}/stream` | `Authorization` header or first message `{"type":"auth","token":...}`; Origin must be in `SCADA_CORS_ORIGINS` |

Run **one worker**: the live cache and simulators live in the engine process. The engine never connects to or writes to a PLC (`plcDirectPoll: false`, `control: false`). A local SpaceIoT PLC gateway or desktop collector pushes snapshots. Full contract: `../contracts/api/API_CONTRACTS.md` §3A.

Try it without hardware:

```powershell
$env:SCADA_INGEST_SERVICE_TOKEN = "<32+ random characters>"   # DEVELOPMENT ONLY shared gateway credential (refused in production)
.venv\Scripts\python -m scada_engine
# with a SpaceIoT access token: create a project, POST a plc-device, POST .../sync-tags,
# POST .../simulator/start, then GET .../live or open the WS stream.
```

### Phase 1C: local Modbus TCP gateway ingest

| Method | Path | Auth |
|---|---|---|
| GET | `/api/v1/scada/projects/{id}/plcs` | `Authorization: Bearer` with a project-bound gateway token (its own project only, else 403), a SpaceIoT access token (owner, `scada` page), or outside production the shared `SCADA_INGEST_SERVICE_TOKEN` |
| GET | `/api/v1/scada/projects/{id}/tags` | same |
| POST | `/api/v1/scada/projects/{id}/ingest` | same; body `spaceiot-plc-readings-v1`; values flagged `simulation: false`; 409 `SIMULATOR_RUNNING` while the project's simulator runs |

### Phase 2A hardening

| Method | Path | Auth |
|---|---|---|
| POST | `/api/v1/scada/projects/{id}/gateways` | token + page, own project, `engineer` / `admin` / `super_admin`: creates a project-bound gateway token, shown **once** (stored as a SHA-256 hash) |
| GET | `/api/v1/scada/projects/{id}/gateways` | token + page, own project: metadata, `lastSeenAt`, `revoked` (never a token) |
| POST | `/api/v1/scada/projects/{id}/gateways/{gatewayId}/revoke` | as create; effective immediately |

- **COMM_LOSS sweep:** every `SCADA_ALARM_SWEEP_SECONDS` (default 5) a background task raises COMM_LOSS for a PLC that delivered nothing for `SCADA_TAG_STALE_SECONDS`, even with no incoming data. Fresh data clears it.
- **Value limits:** `raw` values that are NaN, Infinity or beyond ±4 294 967 296 are rejected with 422.
- Full contract: `../contracts/api/API_CONTRACTS.md` §3E.

### Phase 2A hardening, Batch 2

| Method | Path | Auth |
|---|---|---|
| GET / POST | `/api/v1/scada/projects/{id}/members` | token + page, project role `owner` (the owner, or an admin / super_admin member): list; add or change a member by `email` (or `userId`) and `role` viewer / operator / engineer |
| DELETE | `/api/v1/scada/projects/{id}/members/{userId}` | as above |

- **Project roles** decide inside a project: viewer = read only, operator = + acknowledge, engineer = + rules, PLC / tag configuration, gateways, simulator; owner = everything (403 `ROLE_FORBIDDEN` below the need).
- **Modbus data types** on AI tags: `dataType` uint16 / int16 / uint32 / int32 / float32 / bit, `wordOrder` ABCD / CDAB / BADC / DCBA, `bitIndex`.
- **4–20 mA:** 3.6–4 mA and 20–21 mA are `UNCERTAIN` (`under_range` / `over_range`, value clamped); below 3.6 mA `BAD wire_break` and above 21 mA `BAD out_of_range` have no value. `unclampedValue` keeps the scaled value.
- **Alarm outbox:** alarm writes never block the live path. Acks are stored first (503 `ALARM_PERSISTENCE_FAILED` otherwise). `/health` reports `alarmWriteFailures` and `alarmOutboxPending`.
- **Retention:** `SCADA_HISTORY_RETENTION_DAYS` (90), `SCADA_ALARM_EVENTS_RETENTION_DAYS` (365), `SCADA_ARCHIVED_ALARMS_RETENTION_DAYS` (365) as TTL indexes. Production always creates indexes at start-up and refuses to start if that fails.
- Full contract: `../contracts/api/API_CONTRACTS.md` §3F.

The gateway is `../desktop/scada_gateway`. Contract: `../contracts/api/API_CONTRACTS.md` §3C. Stop the simulator for a project while a gateway pushes real values into it, otherwise both write the same tags.

### Phase 2B: trends, run-hours, shift / daily reports

| Method | Path | Auth |
|---|---|---|
| GET | `/api/v1/scada/projects/{id}/trends?tagIds=a,b&from=&to=&bucketSeconds=` | token + page, any project role: min / max / avg / last and quality counts per time bucket (1–10 tags, ≤ 31 days, ~300 buckets per tag by default) |
| GET | `/api/v1/scada/projects/{id}/run-hours?from=&to=` | as above: cumulative run-hours and starts per run-feedback tag; with a window also period hours / starts from history |
| GET | `/api/v1/scada/projects/{id}/reports/shift?mode=shift_a\|shift_b\|shift_c\|daily\|custom&date=&tz=&format=json\|csv` | as above: analog KPIs, pump run-hours and alarm summary for a shift (06–14, 14–22, 22–06), a day or a custom window; CSV with formula-injection guard |

- **Run-feedback tags:** boolean tags named `*.Run`, `*.Running` or `*.RunFeedback`, or with `trackRunHours: true` (PLC tag create / update). Starts are rising edges; running time adds up between GOOD samples, never across a gap longer than `SCADA_TAG_STALE_SECONDS`.
- **Persistence:** `scada_run_hours` (unique `(projectId, tagId)`), written every `SCADA_RUN_HOURS_FLUSH_SECONDS` (5) off the event loop, reloaded at start-up.
- **Report zone:** `SCADA_REPORT_TIMEZONE` (default `Asia/Kolkata`). No `tzdata` dependency: a fixed-offset table covers common zones when the system has no zone database.
- Full contract: `../contracts/api/API_CONTRACTS.md` §3G.

### Phase 3A: VIDC Lift Irrigation Pump House template

| Method | Path | Auth |
|---|---|---|
| POST | `/api/v1/scada/projects/vidc-demo` | token + page: creates (201) or tops up (200) the caller's `VIDC Lift Irrigation Pump House` project: 4 Modbus TCP PLCs (`VIDC-PLC-1`, `VIDC-HT-LT`, `VIDC-TEMP`, `VIDC-DCDB`, unit ids 1–4 at `192.168.10.20:502`), 105 `VIDC.*` tags and the 104 `vidc-pump-house-v1` alarm rules |

- **Template:** `scada_engine/vidc_plant.py` (tags, addresses, plant model; copied byte for byte to `desktop/scada_gateway/`), `vidc_template.py` (device bodies, tag specs, alarm rules), `api_vidc.py` (endpoint). The project stores `metadata.template`; `ProjectOut.template` returns it.
- **Run-hours:** `VIDC.P01..P04.Run` carry `trackRunHours: true`, so §3G run-hours and shift reports show P-01..P-04.
- **Simulator:** for a VIDC project the template devices follow the plant model: duty rotation with lube → pump → MBFV start / stop sequences, ~1.6–2.05 MW against the 2.15 MW cap, PF 0.97–0.99, 110–112 V DC, PT100 heating / cooling and protection trips. `POST .../simulator/faults` takes `scenarios` (e.g. `power_cap`, `winding_overtemp`, `dc_undervoltage`); other projects get 422 `INVALID_FAULT`.
- Read-only as everywhere else: no PLC writes.
- Full contract: `../contracts/api/API_CONTRACTS.md` §3H.

### Phase 2A: alarms, acknowledgement and events

| Method | Path | Auth |
|---|---|---|
| GET, POST | `/api/v1/scada/projects/{id}/alarm-rules` | token + page + own project; POST needs `engineer` / `admin` / `super_admin` (403 `ROLE_FORBIDDEN`) |
| PATCH, DELETE | `/api/v1/scada/projects/{id}/alarm-rules/{ruleId}` | same, rule managers only |
| POST | `/api/v1/scada/projects/{id}/alarm-rules/defaults` | rule managers; idempotent `pump-house` template |
| GET | `/api/v1/scada/projects/{id}/alarms[?severity=&state=]` | token + page + own project |
| GET | `/api/v1/scada/projects/{id}/alarm-events[?limit=&offset=&event=&alarmId=]` | same; newest first |
| POST | `/api/v1/scada/projects/{id}/alarms/{alarmId}/ack`, `/alarms/ack-all` | `operator` / `engineer` / `admin` / `super_admin`; body `{note?}` |
| POST | `/api/v1/scada/projects/{id}/simulator/faults` | token + page; simulation-only wire-break / comm-loss injection |

- **Evaluation:** `scada_engine/alarms.py` evaluates every rule on every tag update, from the simulator and from both gateway ingest routes alike (a `LiveRuntime` listener).
- **Rule types:** HIHI / HI / LO / LOLO (deadband, on-delay), DIGITAL_TRUE / DIGITAL_FALSE, WIRE_BREAK (4–20 mA diagnostics) and COMM_LOSS (PLC `comm_error`).
- **States:** ISA-18.2: `ACTIVE_UNACK` → `ACTIVE_ACK` → `CLEARED`, and `ACTIVE_UNACK` → `CLEARED_UNACK` → `CLEARED`.
- **Storage:** `scada_alarm_rules`, `scada_alarms` (instances; `CLEARED` is the archive) and `scada_alarm_events` (journal).
- **Stream:** it sends `alarm_snapshot` after `snapshot`, then `alarm_update` for each change.

Contract: `../contracts/api/API_CONTRACTS.md` §3D. Unit tests use `MemoryAlarmRepository`, and API tests use mongomock.

**Core permission parity:** `permissions.py` also ports Core's versioned module catalogue (`SUBPAGE_CATALOGUE_VERSION`, `SUBPAGE_ADDED_IN`, `defaultSubpagesForRole`), so the engine reads `users.subpagePermissionsVersion` exactly as Core does. `tests/test_core_parity.py` checks this against Core's TypeScript.

### Phase 1B: web Pump House HMI

The standalone web HMI (`../web/`, http://127.0.0.1:5174) calls this engine from the browser. Allow its origin for REST and the WebSocket stream: `SCADA_CORS_ORIGINS=http://127.0.0.1:5174,http://localhost:5174`. The HMI authenticates the stream with the first-message `{"type":"auth"}` protocol. See `../web/README.md`.

### Health statuses

Every status comes from a real check; results are cached for 5 s.

| Dependency | Check | Statuses |
|---|---|---|
| `mongodb` | `ping` on the shared database | `ok`, `unavailable`, `not_configured` |
| `mqtt` | the engine's own adapter | always `disabled` in Phase 0 (Core owns device MQTT); never reported healthy |
| `spaceiotApi` | `GET {SPACEIOT_API_BASE_URL}/api/health` (no redirects, timeout `SCADA_HEALTH_TIMEOUT_MS`) | `ok`, `degraded` (Core answered 503), `unreachable`, `not_configured`; Core's own database/broker view is shown as `reported` |

Overall: `ok` only when MongoDB and the Core API are both `ok`; `degraded` when MongoDB is fine but Core is not (or not configured); `unavailable` (HTTP 503) when MongoDB is down.

## Layout

`scada_engine/config.py` settings (weak-secret rules) · `health.py` dependency checks · `db.py` collection ownership guard · `auth.py` token + account checks · `permissions.py` port of Core's page + module rules · `scope.py` tenant / owner / project isolation · `plc.py` PLC registry models, tag ids, scaling and 4-20 mA rules · `live_runtime.py` live cache, quality, staleness, history throttling, update listeners · `simulator.py` offline PLC simulator (+ fault injection) · `api_plc.py` Phase 1A routes and the WebSocket stream · `alarms.py` Phase 2A alarm rules, ISA-18.2 evaluator, repositories, Pump House template · `api_alarms.py` alarm routes · `models.py` shared project format · `contracts.py` the four integration contracts · `api.py` routes · `main.py` app factory · `logging_setup.py` log redaction · `contract.py` JSON Schema export · `integrations/spaceiot_client.py` calls to Core's existing API · `integrations/mqtt_consumer.py` internal-event adapter (disabled in Phase 0).

See also `../contracts/api/API_CONTRACTS.md`, `../docs/DATABASE_AND_INDEXES.md`, `../docs/SECURITY.md`.

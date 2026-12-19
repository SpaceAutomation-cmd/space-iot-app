# Space Automation SCADA: Phase 0 final report

Date: 2026-12-19. Scope: everything inside `space-automation-scada/`. Nothing is committed or pushed.

Status legend: **Completed** (implemented and verified by an executed test or command), **Partial**, **Not implemented** (deliberately out of Phase 0), **Blocked** (needs a Core change or approval).

## 1. Audit summary
**Completed.** Details are in `docs/EXISTING_SYSTEM_AUDIT.md`.

- **Core:** Node/TS Express + Socket.IO + MQTT (local Aedes, AWS IoT or an external broker) + MongoDB (Mongoose 9).
- **Data ownership:** data is owned per user (`owner`). There is no organization model, and teams are not a data boundary.
- **Auth:** HS256 access tokens (`iss=spaceiot-api`, `aud=spaceiot:access`, 15 min) and a refresh cookie.
- **RBAC:** pages plus modules (`modulePermissions.ts`), with the `systemconfigs` admin access mode.
- **Device data:**
  - 4G controllers publish `controllers/{id}/state|ack` and receive `/cmd`.
  - Ground Monitoring uses `{capuf|glt500t}/{siteId}`.
  - Other device topics: `devices/*`, `manifolds/*`, `gsm/*`.
- **Commands** go only through `POST /api/controllers/:id/commands` (zod-strict, idempotent `clientRequestId`, 15 s timeout).
- **Collections that don't exist:** `organizations`, `controllers`, `telemetry` and `commands`. Real names are mongoose plurals (`networkdevices`, `controllertelemetries`, `controllercommands`, `groundsites`, `groundtelemetries`, and so on).

## 2. Architecture decisions
**Completed** (`docs/SPACEIOT_SCADA_ARCHITECTURE.md`).

- **Hybrid design.** SpaceIoT Core stays the single source of truth: registry, users, auth, RBAC and device MQTT. A separate Python FastAPI SCADA Engine shares the same MongoDB with strict ownership:
  - the engine writes only `scada_*` collections;
  - it reads an allow-list of Core collections, read-only.
- **No second login.** The engine verifies Core's own access tokens and reapplies Core's page and module rules. A tested port keeps them in parity.
- **Tenancy.** The tenant is the Core owner user id (`owner`; `organizationId` in contracts, marked PENDING until Core has organizations).
- **No second registry, no device MQTT.** The engine resolves devices from Core's `networkdevices` and `groundsites`. Future commands go through Core's existing command API with the user's own token.
- **Core → Engine events.** Proposed internal topics `spaceiot/internal/v1/*`, subscribe-only for an engine service identity, preferably made durable with Redis Streams or an outbox. Phase 1, needs a Core change.
- **Deviation from the brief:** integrations live at `engine/scada_engine/integrations/` rather than `engine/app/integrations/`, because the package is named `scada_engine`.

## 3. New files (all under `space-automation-scada/`)

- **Root:** `.gitignore`, `README.md`, `desktop/README.md`.
- **Docs:**
  - `docs/EXISTING_SYSTEM_AUDIT.md`
  - `docs/SPACEIOT_SCADA_ARCHITECTURE.md`
  - `docs/DATABASE_AND_INDEXES.md`
  - `docs/SECURITY.md`
  - `docs/PHASE0_REPORT.md`
  - `docs/PHASE0_REMAINING.md` was written by you.
- **Contracts:**
  - `contracts/README.md`
  - `contracts/api/API_CONTRACTS.md`
  - `contracts/scada-project.schema.json`
  - `contracts/examples/pump-station.project.json`
  - `contracts/{telemetry,tags,commands,events}/*.schema.json`, plus 7 example payloads under `*/examples/`.
- **Engine project files:** `engine/README.md`, `.env.example`, `pyproject.toml`, `requirements.txt`, `requirements-dev.txt`.
- **Engine package `engine/scada_engine/`:**
  - `__init__.py`, `__main__.py`, `main.py`, `api.py`
  - `config.py`, `health.py`, `db.py`, `auth.py`, `permissions.py`, `scope.py`
  - `models.py`, `contracts.py`, `contract.py`, `logging_setup.py`
  - `integrations/__init__.py`, `integrations/spaceiot_client.py`, `integrations/mqtt_consumer.py`
- **Engine tests `engine/tests/`:**
  - `conftest.py`
  - `test_auth.py`, `test_config_and_health.py`, `test_health_and_capabilities.py`
  - `test_ownership_and_projects.py`, `test_scope_and_tag_bindings.py`, `test_contracts.py`
  - `test_integrations.py`, `test_logging.py`, `test_core_parity.py`
  - `test_mongo_integration.py`, `test_repo_hygiene.py`

## 4. Existing files modified
**One, approved after Phase 0:** a single-line path fix in `backend/src/__tests__/auditFixBatch2.test.ts`. Otherwise `git status` shows only `?? space-automation-scada/`.

Nothing changed in `backend/`, `frontend/`, `firmware/`, `docs/`, `services/` or `shared/`. CSP, the Ground Monitoring iframe sandbox, RBAC and `allowedUsers` are untouched. The parity tests run Core's TypeScript read-only.

## 5. Database collections
- **Inspected read-only** (local `iot-space`; `listIndexes` and collection names only): users, systemconfigs, networkdevices, controllertelemetries, controllercommands, groundsites, groundtelemetries, alarms, projects, plants, sites, teams, devices, devicedatas.
- **Created in the shared database: none.** The `scada_*` indexes are created only when `SCADA_ENSURE_INDEXES=true` (default `false`).
- **Integration tests** created and then dropped their own throwaway `scada_engine_test_<random>` databases.
- **Engine-owned collections (defined, not yet created in `iot-space`):** scada_projects, scada_screens, scada_tag_bindings, scada_alarms, scada_events, scada_history.
- **Index work:** 8 indexes are proposed (`docs/DATABASE_AND_INDEXES.md`). No Core index is needed, and there are no migrations or destructive operations.

## 6. Endpoints
**Completed and tested.** All bind to `127.0.0.1:8001`.

| Endpoint | Auth | Live check |
|---|---|---|
| `GET /health`, `GET /ready` | public | yes |
| `GET /api/v1/scada/health` | public | yes: mongodb ok, mqtt disabled, Core API ok (Core reported database connected, mqtt disconnected) |
| `GET /api/v1/scada/capabilities` | public | yes |
| `GET /api/v1/scada/me`, `/info` | token | 401 without a token, live |
| `GET, POST /api/v1/scada/projects`, `GET /projects/{id}`, `POST /projects/validate` | token + `scada` page | tests |
| `GET, POST /api/v1/scada/projects/{id}/tag-bindings` | token + page + module | tests (mongomock and real MongoDB) |
| `GET /api/v1/scada/internal/ping` | `X-Internal-Token` | tests |

## 7. MQTT topics
- **Verified from code (Core's, unchanged):**
  - controllers: `controllers/{id}/state|ack|cmd`;
  - devices: `devices/{id}/online|data`;
  - manifolds: `manifolds/{id}/status|online|ack`;
  - GSM: `gsm/{id}/online|data|location`;
  - Ground Monitoring: `{capuf|glt500t}/{siteId}`, `/status`, `/calibration/cmd|ack`.
- **Proposed, not implemented:** `spaceiot/internal/v1/telemetry`, `spaceiot/internal/v1/device-status` and `spaceiot/internal/v1/command-events`.
  - Device credentials cannot reach them on the local broker (`mqttAcl.ts`) or under EMQX (deny-all ACL).
  - **Pending:** AWS IoT and HiveMQ ACLs are broker-side and unverified.
  - The engine has no broker identity yet. `mqtt_consumer` reports `disabled`.

## 8. Tests and actual results
- **Engine pytest: 142 passed, 0 failed, 0 skipped**, with `SCADA_TEST_MONGODB_URI=mongodb://127.0.0.1:27017`. Without that variable: 140 passed, 2 skipped (the real-MongoDB tests).
- **Per file:**

  | File | Tests |
  |---|---|
  | test_auth | 10 |
  | test_config_and_health | 14 |
  | test_contracts | 49 |
  | test_core_parity | 5 |
  | test_health_and_capabilities | 8 |
  | test_integrations | 8 |
  | test_logging | 2 |
  | test_mongo_integration | 2 |
  | test_ownership_and_projects | 17 |
  | test_repo_hygiene | 12 |
  | test_scope_and_tag_bindings | 15 |

- **Coverage of the Task 8 list:**
  - startup and the 3 endpoints;
  - config validation and weak-secret rejection;
  - MongoDB ok, unavailable and not_configured, plus a real MongoDB;
  - all 4 contracts (7 valid examples, 36 invalid payloads, schema staleness);
  - tenant and projectId isolation;
  - internal auth rejection;
  - Core parity: tokens both ways, more than 3,000 page cases, more than 10,000 module cases, collection names.
- **Live smoke run** via `python -m scada_engine` on port 8199: `/health` returned 200 ok, `/api/v1/scada/health` returned 200 ok, `/capabilities` returned 200, and `/projects` without a token returned 401 `NO_TOKEN`. The log contained no secrets. The server was stopped afterwards.

## 9. Build status (existing SpaceIoT, unchanged)

| Check | Backend | Frontend |
|---|---|---|
| `npx tsc --noEmit` | exit 0 | exit 0 |
| `npm run lint` | exit 0 | exit 0 |
| Tests | Node 22: 825/825 pass (after the path fix below) | `npm test`: 504/504 pass |
| `npm audit --omit=dev --audit-level=high` | 0 critical / 0 high (9 moderate) | 0 vulnerabilities |

**Backend failure (pre-existing, unrelated to Phase 0):** `src/__tests__/auditFixBatch2.test.ts:165` (Batch 1 carryover) still reads `firmware/groundwater_glt500t/glt500t_wifi.ino`. Commit 8f5f799 moved that sketch to `glt500t_wifi/glt500t_wifi.ino`. This is the same path update that was already made in `auditFixBatch1.test.ts`. With your approval, the path in that test was fixed (the only change outside this folder), and the full suite then passed 825/825.

## 10. Blockers (need a Core change and your approval; none block Phase 0)
1. Core does not publish normalized internal events. It needs a publisher, preferably with an outbox or Redis Stream.
2. The engine has no broker identity. It needs a subscribe-only `scada-engine` ACL on `spaceiot/internal/v1/#`.
3. AWS IoT and HiveMQ ACLs have not been verified (they live on the broker).
4. There is no organization model. `organizationId` is the owner user id for now.
5. Telemetry `quality` has no Core source. The proposed derivation is in API_CONTRACTS §2.2–2.3.
6. Core's side of `X-Internal-Token` (Core → Engine calls) is not implemented.

## 11. Exact local run commands (Windows PowerShell)
```powershell
# SpaceIoT Core (unchanged)
cd backend;  npm run dev        # http://localhost:5000
cd frontend; npm run dev        # http://localhost:4000

# SCADA Engine
cd space-automation-scada\engine
py -3.13 -m venv .venv
.venv\Scripts\python -m pip install -r requirements-dev.txt
$env:MONGODB_URI = "mongodb://127.0.0.1:27017/iot-space"
$env:SPACEIOT_API_BASE_URL = "http://127.0.0.1:5000"
$env:SPACEIOT_JWT_SECRET = "<the backend's JWT_SECRET>"
$env:SPACEIOT_INTERNAL_SERVICE_TOKEN = "<32+ random characters>"
.venv\Scripts\python -m scada_engine                 # http://127.0.0.1:8001/health

# Engine tests
.venv\Scripts\python -m pytest -rs
$env:SCADA_TEST_MONGODB_URI = "mongodb://127.0.0.1:27017"; .venv\Scripts\python -m pytest -rs
.venv\Scripts\python -m scada_engine.contract        # regenerate the JSON Schemas

# Existing-project checks
cd backend;  npx tsc --noEmit; npm run lint; npx -p node@22 -- node --test --require ts-node/register "src/**/*.test.ts"; npm audit --omit=dev --audit-level=high
cd frontend; npx tsc --noEmit; npm run lint; npm test; npm audit --omit=dev --audit-level=high
```

## 12. Phase 1 tasks
1. **Core change (approval needed):**
   - internal event publisher with an outbox or Redis Stream;
   - `scada-engine` broker or stream identity;
   - Core-side `X-Internal-Token`;
   - telemetry `quality` derivation.
2. **Engine consumer:**
   - live consumer with `eventId` dedupe;
   - `scada_history` writes for bound tags (time-series collection plus a retention decision);
   - `scada_alarms` and `scada_events` audit.
3. **Tag bindings and screens:**
   - update, delete and list-by-device for tag bindings;
   - handling of devices deleted or transferred in Core (`owner_device` index);
   - screen storage API (`scada_screens`) and project import/export.
4. **Web SCADA viewer** in the frontend (a Core change): read-only live values through Core's Socket.IO, then the Screen Designer.
5. **Controlled writes** (after a safety review): `read_write` bindings through `SpaceIoTClient.submit_command` with the user's token, Core's `requireControlRole('command')`, confirmation UI and audit.
6. **Operations:**
   - reverse proxy;
   - rate limiting;
   - production deployment (Railway service on a private network);
   - opt-in index creation in production;
   - AWS IoT and HiveMQ ACL verification.
7. **Desktop app** on the same project format.

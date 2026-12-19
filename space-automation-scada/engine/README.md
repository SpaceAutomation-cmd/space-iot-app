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

### Health statuses

Every status comes from a real check; results are cached for 5 s.

| Dependency | Check | Statuses |
|---|---|---|
| `mongodb` | `ping` on the shared database | `ok`, `unavailable`, `not_configured` |
| `mqtt` | the engine's own adapter | always `disabled` in Phase 0 (Core owns device MQTT); never reported healthy |
| `spaceiotApi` | `GET {SPACEIOT_API_BASE_URL}/api/health` (no redirects, timeout `SCADA_HEALTH_TIMEOUT_MS`) | `ok`, `degraded` (Core answered 503), `unreachable`, `not_configured`; Core's own database/broker view is shown as `reported` |

Overall: `ok` only when MongoDB and the Core API are both `ok`; `degraded` when MongoDB is fine but Core is not (or not configured); `unavailable` (HTTP 503) when MongoDB is down.

## Layout

`scada_engine/config.py` settings (weak-secret rules) · `health.py` dependency checks · `db.py` collection ownership guard · `auth.py` token + account checks · `permissions.py` port of Core's page + module rules · `scope.py` tenant / owner / project isolation · `models.py` shared project format · `contracts.py` the four integration contracts · `api.py` routes · `main.py` app factory · `logging_setup.py` log redaction · `contract.py` JSON Schema export · `integrations/spaceiot_client.py` calls to Core's existing API · `integrations/mqtt_consumer.py` internal-event adapter (disabled in Phase 0).

See also `../contracts/api/API_CONTRACTS.md`, `../docs/DATABASE_AND_INDEXES.md`, `../docs/SECURITY.md`.

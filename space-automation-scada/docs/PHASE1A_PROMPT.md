# Phase 1 — Track 1A: Standalone Space Automation SCADA Live PLC & Tag Runtime

## Strict Isolation Rule (ZERO Changes Outside `space-automation-scada/`)
- **DO NOT touch ANY file inside `backend/`, `frontend/`, `firmware/`, or root `docs/`.**
- The existing SpaceIoT SCADA must remain 100% untouched and completely separate from Space Automation SCADA.
- Do NOT mix legacy SpaceIoT 4G controller or groundwater logic into the new SCADA runtime.
- ALL new code, schemas, docs, and tests MUST live strictly inside `space-automation-scada/`.
- Follow the `CLAUDE.md` naming rule strictly: SpaceIoT / Space Automation SCADA branding only (`test_repo_hygiene.py` must stay green).
- Read-only supervision only in Phase 1A (`capabilities.control = false`).
- Do NOT commit or push yet.

## Context
Read `CLAUDE.md`, `space-automation-scada/docs/PHASE0_REPORT.md`, and `space-automation-scada/docs/SECURITY.md` first. Build cleanly on top of the Phase 0 FastAPI engine inside `space-automation-scada/engine/`.

---

## Deliverables (All Inside `space-automation-scada/`)

### 1. Standalone PLC Device & Tag Registry (`space-automation-scada/engine/`)
- Add `scada_plc_devices` and `scada_plc_tags` collections (owned exclusively by SCADA Engine; never touch Core collections).
- Support Modbus TCP PLC profiles (IP, port, unitId, DI/DO/AI counts, start offsets) and stable tag IDs (`modbus:<device_id>:<area>:<address>`) with raw-to-engineering linear scaling (`rawMin/rawMax -> euMin/euMax`), engineering unit, and 4-20 mA wire-break / out-of-range diagnostic rules (`GOOD` / `BAD` / `STALE`).
- Add authenticated CRUD endpoints (Core JWT + `scada` permission + project/owner isolation):
  - `GET/POST/PUT/DELETE /api/v1/scada/projects/{project_id}/plc-devices`
  - `GET/POST/PUT /api/v1/scada/projects/{project_id}/plc-tags`
  - `POST /api/v1/scada/projects/{project_id}/plc-devices/{device_id}/sync-tags` (auto-generate contiguous DI/DO/AI tag registry while preserving existing aliases/scaling).

### 2. Standalone Live Tag Ingestion & Runtime (`scada_engine/live_runtime.py`)
- Add `spaceiot-plc-tags-v1` schema under `space-automation-scada/contracts/telemetry/plc-tags-v1.schema.json`.
- Add `POST /api/v1/scada/ingest/plc-tags` (protected by `X-SpaceIoT-Service-Token` constant-time check) so any local SpaceIoT PLC gateway / desktop collector can push live `spaceiot-plc-tags-v1` snapshots directly to the SCADA Engine without going through legacy `backend/`.
- Maintain in-memory live tag cache per `(ownerId, projectId)` with:
  - Linear scaling & wire-break quality evaluation (`GOOD`, `BAD`, `STALE`)
  - Configurable staleness timeout (`SCADA_TAG_STALE_SECONDS`, default `90`)
  - Throttled history persistence to `scada_history` (deadband + heartbeat interval, MongoDB-backed when connected)
- Add a clean **Offline PLC Simulator** service (`scada_engine/simulator.py`, explicitly flagged `simulation: true`, toggleable per project via `POST /api/v1/scada/projects/{project_id}/simulator/start` and `/stop`) so pump-house screens and trends can be tested end-to-end without physical PLC hardware.

### 3. Live Snapshot, History & WebSocket Stream Endpoints
- `GET /api/v1/scada/projects/{project_id}/live` — authenticated owner-scoped snapshot of all live PLC tags and bound screen tags (404 for another user's project).
- `GET /api/v1/scada/projects/{project_id}/history?tagId=...&from=...&to=...` — time-series query from `scada_history` (capped response size, UTC ISO timestamps).
- `WS /api/v1/scada/projects/{project_id}/stream` — authenticated WebSocket stream sending initial snapshot + coalesced live updates (~250 ms) + heartbeat, with clean disconnect cleanup.
- Update `GET /api/v1/scada/capabilities` (`liveTelemetry: true`, `websocketStream: true`, `history: true`, `simulator: true`, `control: false`, `plcDirectPoll: false`).
- Update `space-automation-scada/contracts/api/API_CONTRACTS.md` and `space-automation-scada/engine/README.md`.

---

## Verification & Tests
- Run full `pytest` suite inside `space-automation-scada/engine/.venv` (Python 3.13) covering:
  - PLC device CRUD + `sync-tags` (preserving existing aliases/scaling)
  - `spaceiot-plc-tags-v1` ingestion auth, schema validation, linear scaling, wire-break `BAD` quality, and `GOOD -> STALE` timeout
  - Offline simulator start/stop and `simulation: true` tagging
  - `GET /live`, `GET /history`, and `WS /stream` (auth rejection, owner 404 isolation, live pushed updates, clean disconnect)
  - Existing Phase 0 Core parity tests and `test_repo_hygiene.py`
- Verify via `git status` that **ZERO files outside `space-automation-scada/`** were created or modified.
- Report exact files created/modified and pytest results. Do NOT commit or push yet.

# Phase 1 — Track 1C: Local Modbus TCP PLC Gateway (`space-automation-scada/desktop/`)

## Strict Isolation & Guardrails

1. **ZERO Changes Outside `space-automation-scada/`:** Do NOT create or modify ANY file inside `backend/`, `frontend/`, `firmware/`, or root `docs/`.
2. **Branding:** Follow `CLAUDE.md` strictly — brand everything as **SpaceIoT / Space Automation SCADA**. `space-automation-scada/engine/tests/test_repo_hygiene.py` MUST stay green.
3. **Read-Only PLC Access:** Strictly read-only Modbus TCP polling (FC01 Read Coils, FC02 Read Discrete Inputs, FC03 Read Holding Registers, FC04 Read Input Registers). Do NOT implement any Modbus write functions (no FC05/06/15/16).
4. **Security & Hygiene:**
   - Authenticate gateway-to-engine pushes using a valid SpaceIoT JWT (or dedicated gateway token) over `Authorization: Bearer ...`; never log tokens or secrets.
   - Update `space-automation-scada/.gitignore` to ignore `desktop/.venv/`, `desktop/__pycache__/`, and `desktop/.env*` (except `.env.example`).
   - Do NOT commit or push yet.

## Context

Read `CLAUDE.md`, `space-automation-scada/contracts/api/API_CONTRACTS.md`, `space-automation-scada/engine/README.md`, and `space-automation-scada/web/README.md` first.

## Deliverables (All Inside `space-automation-scada/`)

### 1. Engine Gateway Ingestion Endpoint (`space-automation-scada/engine/`, if not already present)

- Inspect `space-automation-scada/engine/` to see if an authenticated tag ingestion endpoint (`POST /api/v1/scada/projects/{id}/ingest`) already exists.
- If missing, add a clean authenticated `POST /api/v1/scada/projects/{id}/ingest` endpoint accepting a batch of raw PLC tag readings (`spaceiot-plc-tags-v1` / tagId + raw value + optional quality/timestamp), running them through the exact same scaling, 4–20 mA wire-break diagnostics, history writer, and WebSocket broadcast pipeline as the simulator, with `simulation: false`.
- Keep all existing Phase 1A engine endpoints, simulator behavior, and tests 100% backward-compatible.

### 2. Local Modbus TCP PLC Gateway (`space-automation-scada/desktop/`)

- Create a lightweight Python 3.13 package `scada_gateway` inside `space-automation-scada/desktop/` with its own `pyproject.toml`, `.env.example`, and `README.md`.
- **Modbus TCP Poller (`pymodbus`):**
  - Fetches the project's PLC profiles and tag list from the SCADA Engine (`GET /api/v1/scada/projects/{id}/plcs` and `/tags`) or loads from a local JSON config fallback.
  - Polls Modbus TCP registers/coils at a configurable interval (default `1000 ms`) with connection timeout, automatic reconnect with exponential backoff, and clean shutdown on `Ctrl+C`.
  - Maps `COIL`, `DISCRETE_INPUT`, `INPUT_REGISTER`, and `HOLDING_REGISTER` areas accurately.
  - Marks tags `BAD` when a PLC read fails or the PLC disconnects, and resumes `GOOD` automatically when the PLC comes back online.
- **Engine Publisher:**
  - Pushes polled readings to `POST /api/v1/scada/projects/{id}/ingest` with `simulation: false`.
  - Handles transient Engine/network errors gracefully without crashing the poller loop.

### 3. Built-In Virtual Modbus TCP PLC (`scada_gateway.mock_plc`)

- Add a runnable local Modbus TCP server (`python -m scada_gateway.mock_plc --host 127.0.0.1 --port 5020`) that simulates the 21 Pump House tags (10 DI, 5 DO, 6 AI 4–20 mA scaled registers) over real Modbus TCP.
- Update register values dynamically every second (sump level, pump states, flow, pressure, motor currents) so we can test the full real-protocol chain (`mock_plc :5020` -> `scada_gateway` -> `scada_engine :8001` -> `web HMI :5174`) locally without physical hardware.

## Verification & Tests

1. Inside `space-automation-scada/desktop/` (Python 3.13 `.venv`):
   - Add `pytest` unit and integration tests covering:
     - Modbus area mapping and read-only enforcement
     - Live polling against `mock_plc` on an ephemeral localhost port
     - PLC disconnect -> `BAD` quality -> reconnect -> `GOOD` recovery
     - End-to-end push from `scada_gateway` to `scada_engine` (verifying `simulation: false`, scaling, wire-break detection, and WebSocket broadcast)
   - Run `pytest` and ensure 100% pass.
2. Re-run `space-automation-scada/engine/` `pytest` (including `test_repo_hygiene.py` over all new `desktop/` files) and `space-automation-scada/web/` `npm test`.
3. Run `git status --short` and confirm **ZERO files outside `space-automation-scada/`** were created or modified.
4. Report exact files created/modified, test results, and exact local commands to run `mock_plc` + `scada_gateway` + `scada_engine` + `web HMI` together. Do NOT commit or push yet.

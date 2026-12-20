# Phase 1 — Track 1B: Standalone Web Pump House HMI (`space-automation-scada/web/`)

## Strict Isolation & Guardrails
1. **ZERO Changes Outside `space-automation-scada/`:** Do NOT create or modify ANY file inside `backend/`, `frontend/`, `firmware/`, or root `docs/`.
2. **Branding:** Follow `CLAUDE.md` strictly — brand everything as **SpaceIoT / Space Automation SCADA**. `space-automation-scada/engine/tests/test_repo_hygiene.py` MUST stay green.
3. **Read-Only Supervision:** Do NOT implement remote write/control commands. Keep control actions disabled with a clear "Read-Only Mode (Phase 1B)" indicator.
4. **Security:**
   - WebSocket authentication MUST use the first-message `{ "type": "auth", "token": "..." }` protocol (NEVER pass JWT in the WebSocket URL).
   - Keep auth tokens in memory / `sessionStorage` only (never log tokens).
   - Keep `npm audit --omit=dev --audit-level=high` at **0 critical / 0 high** in `space-automation-scada/web/`.
5. **Git Hygiene:** Update `space-automation-scada/.gitignore` to ignore `web/node_modules/`, `web/dist/`, and `web/.env*` (except `.env.example`). Do NOT commit or push yet.

## Context
Read `CLAUDE.md`, `space-automation-scada/contracts/api/API_CONTRACTS.md`, `space-automation-scada/contracts/examples/pump-station.project.json`, and `space-automation-scada/engine/README.md` first.

---

## Deliverables (All Inside `space-automation-scada/`)

### 1. Standalone Web App Setup (`space-automation-scada/web/`)
- Scaffold a lightweight, fast **React + TypeScript + Vite** app inside `space-automation-scada/web/` (default dev port `5174`, `127.0.0.1`).
- Provide `web/.env.example` (`VITE_SCADA_ENGINE_URL=http://127.0.0.1:8001`, optional `VITE_SPACEIOT_CORE_URL=http://127.0.0.1:5000`) and `web/README.md`.
- Ensure `space-automation-scada/engine/.env.example` documents `SCADA_CORS_ORIGINS=http://127.0.0.1:5174,http://localhost:5174` (do not break existing engine defaults/tests).
- Add a clean **Connection / Session Bar**:
  - Sign in via SpaceIoT Core login endpoint (if configured) OR paste a valid SpaceIoT JWT access token for local dev testing.
  - Show engine health (`/api/v1/scada/health`), WebSocket state (`CONNECTED` / `RECONNECTING` / `DISCONNECTED`), and a prominent `SIMULATION` banner whenever simulated values are active.

### 2. Project Selector, 1-Click Demo Pump House & Simulator Control
- List and open the user's SCADA projects (`GET /api/v1/scada/projects`).
- Add a **"Create Demo Pump House"** button that creates a ready-to-run SpaceIoT Pump House project (`PH-01 Main Pumping Station`) with a Modbus TCP PLC profile, synced DI/DO/AI tags (Sump Level, Discharge Pressure, Header Flow, Pump-1/2/3 Run & Fault, MBFV-1/2 Open/Close, Motor Current), linear scaling, and 4–20 mA wire-break diagnostics using the existing Phase 1A APIs.
- Add **Start Simulator / Stop Simulator** toggle calling `POST /api/v1/scada/projects/{id}/simulator/start` and `/stop`.

### 3. Interactive Pump House Process Mimic (Custom Industrial SVG)
- Build a clean, dark-industrial control-room **Pump House Process Mimic** using crisp custom SVG symbols (100% SpaceIoT branding, zero third-party logos):
  - **Sump / Wet Well Tank** with live animated water level fill, `m` & `%` readout, and Low/High alarm indicators.
  - **3 Pumps (P-01, P-02, P-03)** with color-coded state (`RUNNING` green + subtle impeller animation, `STOPPED` slate, `FAULT` red, `STALE` amber).
  - **Motorized Butterfly Valves (MBFV-01, MBFV-02)** with Open/Closed/Fault state.
  - **Discharge Header & Suction Pipes** with animated flow dashes when any pump is running.
  - **Live Instrument Value Plates** (Discharge Pressure `bar`, Header Flow `m³/h`, Sump Level `m`, Motor Current `A`) displaying scaled engineering value, unit, and `GOOD` / `BAD` / `STALE` quality badge.
- Drive all live values from `GET /api/v1/scada/projects/{id}/live` (initial load) + `WS /api/v1/scada/projects/{id}/stream` (real-time delta updates with automatic backoff reconnect).

### 4. Multi-Tab Equipment Detail Popup & Live Tag Table
- Clicking any Pump, Valve, Sump, or Instrument on the mimic opens a **Multi-Tab Equipment Popup**:
  1. **Status:** Live scaled value, raw value, unit, quality (`GOOD`/`BAD`/`STALE`), `simulation` flag, and last updated UTC/local time.
  2. **Trends:** Clean interactive SVG/chart time-series trend fetching `GET /api/v1/scada/projects/{id}/history` and appending live WebSocket points.
  3. **Diagnostics:** Linked `modbus:<device>:<area>:<address>` tag IDs, scaling range (`rawMin..rawMax -> euMin..euMax`), and wire-break diagnostic status.
  4. **Control:** Explicitly locked with a clear **Read-Only Mode (Phase 1B — Remote Control Disabled)** notice.
- Add a secondary **Live Tags** tab showing all project tags in a searchable, filterable table (Tag ID, Alias, Area, Raw, Scaled Value, Unit, Quality, Updated At).

---

## Verification & Tests
1. Inside `space-automation-scada/web/`:
   - Add Vitest unit tests covering:
     - WebSocket client (first-message `{type: "auth"}` handshake, never puts token in URL, snapshot + delta merge, reconnect cleanup)
     - Quality badge & wire-break (`BAD` / `STALE` / `GOOD`) rendering
     - Pump House mimic click -> Equipment Popup tabs + Read-Only control lock
   - Run `npx tsc --noEmit`, `npm test`, `npm run build`, and `npm audit --omit=dev --audit-level=high` (0 critical / 0 high).
2. Inside `space-automation-scada/engine/` (Python 3.13 `.venv`):
   - Re-run `pytest` (especially `test_repo_hygiene.py` to confirm zero forbidden brand names across all new `web/` files).
3. Run `git status --short` and verify **ZERO files outside `space-automation-scada/`** were created or modified.
4. Report exact files created/modified, test results, build status, and exact local commands to run Engine + Web HMI together. Do NOT commit or push yet.

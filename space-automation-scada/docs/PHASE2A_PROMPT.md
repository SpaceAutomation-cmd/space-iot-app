# Phase 2A — Alarms, Acknowledgement & Events (`space-automation-scada/`)

## Strict Isolation & Guardrails

1. **ZERO Changes Outside `space-automation-scada/`:** Do NOT create or modify ANY file inside `backend/`, `frontend/`, `firmware/`, or root `docs/`.
2. **Branding:** Follow `CLAUDE.md` strictly — brand everything as **SpaceIoT / Space Automation SCADA**. `space-automation-scada/engine/tests/test_repo_hygiene.py` MUST stay green.
3. **Backward Compatibility:** Keep all Phase 1A/1B/1C endpoints, WebSocket tag messages, simulator, and Modbus TCP gateway (`/ingest`) 100% backward-compatible.
4. **Security:** Never log tokens or secrets; enforce existing SpaceIoT JWT auth + `scada` access + project ownership scoping on all alarm routes.
5. **Do NOT commit or push yet.**

## Context

Read `CLAUDE.md`, `space-automation-scada/contracts/api/API_CONTRACTS.md`, `space-automation-scada/engine/README.md`, and `space-automation-scada/web/README.md` first.

## Deliverables (All Inside `space-automation-scada/`)

### 1. API & WebSocket Contracts (`space-automation-scada/contracts/api/API_CONTRACTS.md`)

Document the Phase 2A contracts:
- Alarm Rule CRUD endpoints
- Active Alarms, Alarm Events (history), and Acknowledge endpoints
- WebSocket `alarm_snapshot` and `alarm_update` message schemas

### 2. SCADA Engine — Alarm Engine & APIs (`space-automation-scada/engine/`)

- **Alarm Rules (`scada_alarm_rules`):**
  - Endpoints: `GET /POST /PATCH /DELETE /api/v1/scada/projects/{id}/alarm-rules` (rule management allowed for `engineer`, `admin`, `super_admin`; read allowed for all project viewers/operators).
  - Rule types:
    - Analog thresholds: `HIHI`, `HI`, `LO`, `LOLO` with `threshold`, optional `deadband` (hysteresis, default `0`), and optional `delaySeconds` (on-delay to prevent chatter, default `0`).
    - Digital state: `DIGITAL_TRUE`, `DIGITAL_FALSE` (e.g., Pump Fault DI).
    - Quality / System faults: `WIRE_BREAK` (4–20 mA out-of-range/open-loop) and `COMM_LOSS` (PLC unreachable / `comm_error`).
  - Severities: `CRITICAL`, `HIGH`, `MEDIUM`, `LOW`; `enabled: bool` toggle; human-readable `message`.
- **Real-Time Alarm Evaluator (ISA-18.2 State Machine):**
  - Runs automatically on every tag update from **both** the built-in Simulator (`simulation: true`) and the Modbus TCP Gateway `/ingest` pipeline (`simulation: false`).
  - States per `(projectId, ruleId)` active alarm instance:
    - Condition met → `ACTIVE_UNACK` (creates/updates active alarm + writes `RAISED` event).
    - Operator acknowledges while active → `ACTIVE_ACK` (writes `ACKNOWLEDGED` event with user id/email/name, timestamp, optional note).
    - Condition clears while unacked → `CLEARED_UNACK` (stays in active/unacked list until acknowledged; writes `CLEARED` event).
    - Condition clears while acked, OR operator acknowledges a `CLEARED_UNACK` alarm → `CLEARED` (archived out of active list).
  - Honors `deadband` (for analog clear hysteresis) and `delaySeconds` (must stay in fault state for `delaySeconds` before raising).
  - Persists to MongoDB (`scada_alarm_rules`, `scada_alarms`, `scada_alarm_events`) with clean in-memory repository support for unit tests (matching existing engine patterns).
- **Alarm Query & Acknowledge Endpoints:**
  - `GET /api/v1/scada/projects/{id}/alarms` — returns current non-`CLEARED` alarms (`ACTIVE_UNACK`, `ACTIVE_ACK`, `CLEARED_UNACK`) with optional `severity` / `state` filters.
  - `GET /api/v1/scada/projects/{id}/alarm-events` — returns paginated chronological alarm history (`RAISED`, `ACKNOWLEDGED`, `CLEARED`), newest first.
  - `POST /api/v1/scada/projects/{id}/alarms/{alarmId}/ack` — acknowledges a single alarm (optional `{ "note": "..." }`); allowed for `operator`, `engineer`, `admin`, `super_admin` (read-only roles get `403`).
  - `POST /api/v1/scada/projects/{id}/alarms/ack-all` — acknowledges all currently unacknowledged alarms for the project (optional `{ "note": "..." }`).
- **WebSocket Streaming:**
  - Extend `/api/v1/scada/projects/{id}/stream` to send `alarm_snapshot` right after initial tag snapshot, and broadcast `alarm_update` immediately whenever an alarm is raised, cleared, or acknowledged.
- **Demo Pump House Default Rules:**
  - Provide idempotent default Pump House alarm rules (when `Create Demo Pump House` runs from Web HMI, or via a helper/seed) covering: Sump Level `HIHI` (>= 4.6 m, CRITICAL), `HI` (>= 4.3 m, HIGH), `LO` (<= 1.6 m, HIGH), `LOLO` (<= 1.2 m, CRITICAL), Pump 1/2/3 Fault (`DIGITAL_TRUE`, CRITICAL), Header Pressure `HI` (HIGH), Analog 4–20 mA `WIRE_BREAK` (HIGH), and PLC `COMM_LOSS` (CRITICAL).

### 3. Web HMI — Live Alarm Banner & Alarms Tab (`space-automation-scada/web/`)

- **Live Alarm Banner (Top Bar):**
  - Visible across all views whenever active/unacked alarms exist.
  - Displays severity counts (`CRITICAL`, `HIGH`, `MEDIUM`, `LOW`), the highest-priority unacked alarm message + value + timestamp, a one-click **Ack** button, and a button to jump directly to the **Alarms & Events** tab.
  - Visual distinction: animated/highlighted for `ACTIVE_UNACK`, steady for `ACTIVE_ACK`, amber outline for `CLEARED_UNACK`.
- **Alarms & Events Tab:**
  - Add **Alarms & Events** alongside **Pump House Mimic** and **Live Tags**, with a live unacked badge count.
  - Three clean sub-views inside the tab:
    1. **Active Alarms:** Table with Severity, State, Tag/Equipment, Message, Value, Raised At, Acked By, and per-row **Acknowledge** (with optional note input) + **Acknowledge All** button.
    2. **Alarm History:** Chronological event log (`RAISED` / `ACKNOWLEDGED` / `CLEARED`) with user attribution and timestamps, plus a Refresh button.
    3. **Alarm Rules:** List of configured rules with condition/threshold/deadband/delay/severity and an enable/disable toggle (plus ability to add/edit a rule cleanly).
- **Pump House Mimic Alarm Indicators:**
  - Highlight equipment on `PumpHouseMimic.tsx` (e.g. Sump, Pumps P-01..P-03, Pressure/Flow plates) with a clear alarm indicator when any tag linked to that equipment has an active alarm.
- Wrap the new Alarms view in the existing `ErrorBoundary`.
- Update `Create Demo Pump House` flow so it also ensures the default Pump House alarm rules are created (idempotently).

## Verification & Tests

1. **Engine (`space-automation-scada/engine/`):**
   - Add `pytest` tests covering:
     - Alarm rule CRUD and validation
     - Analog `HIHI`/`HI`/`LO`/`LOLO` evaluation with deadband and `delaySeconds`
     - Digital fault, 4–20 mA `WIRE_BREAK`, and PLC `COMM_LOSS` alarm triggers (via both simulator and `/ingest`)
     - Full ISA-18.2 transitions (`ACTIVE_UNACK` -> `ACTIVE_ACK` -> `CLEARED`, and `ACTIVE_UNACK` -> `CLEARED_UNACK` -> `CLEARED`)
     - Acknowledge & Ack-All with user audit attribution and role enforcement (`403` for non-operator/engineer/admin roles)
     - WebSocket `alarm_snapshot` and live `alarm_update` broadcasts
     - `test_repo_hygiene.py` passing across all files
   - Run full `pytest` suite and ensure 100% pass.
2. **Web (`space-automation-scada/web/`):**
   - Add Vitest tests covering:
     - Live Alarm Banner rendering, severity counts, and quick Ack
     - Alarms & Events tab (Active Alarms, Ack / Ack-All, History, Rules toggle)
     - WebSocket `alarm_snapshot` / `alarm_update` state handling
     - Mimic active-alarm visual indicator
   - Run `npx tsc --noEmit`, `npm test`, `npm run build`, and `npm audit --omit=dev --audit-level=high`.
3. **Desktop (`space-automation-scada/desktop/`):**
   - Re-run `pytest` to confirm zero regressions.
4. Run `git status --short` and confirm **ZERO files outside `space-automation-scada/`** were created or modified.
5. Report exact files created/modified, test results, and quick steps to test alarms live with both the Simulator and `mock_plc` (including `--wire-break` and PLC disconnect `COMM_LOSS`). Do NOT commit or push yet.

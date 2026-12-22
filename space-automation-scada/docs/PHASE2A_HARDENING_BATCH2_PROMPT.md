# Phase 2A Hardening — Batch 2 (P1-1, P1-3, P1-5, P1-6, P1-7, P1-9 + P2-1, P2-2, P2-7)

## Strict Rules
1. **ZERO Changes Outside `space-automation-scada/`:** Do NOT create, modify, or delete any file in `backend/`, `frontend/`, `firmware/`, or root docs.
2. **Branding & Hygiene:** Keep `test_repo_hygiene.py` and `test_core_parity.py` 100% passing.
3. **Backward Compatibility:** All existing `uint16` tag maps, Phase 1A/1B/1C/2A endpoints, and Batch 1 hardening guarantees MUST keep working without breaking existing clients.
4. **Do NOT commit or push yet.**

## Fixes to Implement

### 1. P1-9 — Industrial Modbus Data Types & Independent Per-PLC Polling (`engine/` + `desktop/`)
- **Tag Contract (`engine/scada_engine/contracts.py` + schemas):**
  - Add optional `dataType` (default `"uint16"`, allowed: `"uint16"`, `"int16"`, `"uint32"`, `"int32"`, `"float32"`, `"bit"`), optional `wordOrder` (default `"ABCD"`, allowed: `"ABCD"`, `"CDAB"`, `"BADC"`, `"DCBA"` for 32-bit types), and optional `bitIndex` (`0..15`, required when `dataType == "bit"`).
  - Regenerate `contracts/telemetry/*.schema.json` if needed and update `API_CONTRACTS.md`.
- **Desktop Gateway (`desktop/scada_gateway/poller.py`, `gateway.py`, `mock_plc.py`):**
  - Decode `uint16`, `int16`, `uint32`, `int32`, `float32` (2 consecutive 16-bit registers with word/byte order handling; guard NaN/Inf on `float32` → `BAD` `invalid_raw`), and `bit` (extract bit `bitIndex` from register → `0`/`1`).
  - Ensure contiguous block grouping accounts for 2-register width on `uint32`/`int32`/`float32` and validates `len(values)` cleanly.
  - Run each PLC poller on its own independent async loop/task so one dead/timed-out PLC never delays polling or ingest of other healthy PLCs.
  - Extend `mock_plc.py` (optional demo registers or test helper) so `int16` (e.g. negative/signed temp) and `float32` (e.g. MFM kW/PF) can be tested end-to-end.

### 2. P1-1 — 4–20 mA Under-Range / Over-Range Clamping (`engine/` + `web/`)
- In `engine/scada_engine/plc.py` and `live_runtime.py`:
  - For 4–20 mA scaled analogs:
    - `< wireBreakLowMa` (default `3.6 mA`) → `BAD` (`wire_break`), value `None`.
    - `wireBreakLowMa <= mA < 4.0` → `UNCERTAIN` (`under_range`), clamp `value` to `euMin`, preserve `unclampedValue`.
    - `4.0 <= mA <= 20.0` → `GOOD`.
    - `20.0 < mA <= overRangeHighMa` (default `21.0 mA`) → `UNCERTAIN` (`over_range`), clamp `value` to `euMax`, preserve `unclampedValue`.
    - `> overRangeHighMa` → `BAD` (`out_of_range`), value `None`.
  - In `web/src/components/QualityBadge.tsx` and mimic/tag views: render `UNCERTAIN` distinctly (amber badge showing `UNCERTAIN · under_range` / `over_range`, never green `GOOD`).

### 3. P1-3, P1-6, P2-1, P2-2, P2-7 — Non-Blocking Mongo Alarm Outbox, Reliable Ack & Runtime Guards (`engine/`)
- **Non-blocking Alarm Persistence (`alarms.py`, `api_plc.py`, `api_alarms.py`):**
  - Never perform synchronous PyMongo calls while holding the alarm `RLock`.
  - Move routine alarm state/event persistence (`RAISED`, `CLEARED`) to a background outbox writer with bounded queue and retry backoff; expose `alarmWriteFailures` and `alarmOutboxPending` in `GET /health`.
  - For operator `ack` and `ack-all`: persist the acknowledgement to MongoDB outside the lock (e.g. `asyncio.to_thread`) and if the DB write fails, return `503 Service Unavailable` (`ALARM_PERSISTENCE_FAILED`) without falsely reporting `200 OK` (revert in-memory ack or apply only on write success).
  - Ensure WebSocket `changes_since()` / `seq()` never blocks the event loop on Mongo I/O.
- **P2-7:** On engine startup, seed the alarm journal `seq` counter from the highest stored sequence in MongoDB (if any) so `seq` does not reset to `0` after restart.
- **P2-1:** In `live_runtime.py`, ignore an incoming tag reading if its `sourceTime` is strictly older than the currently stored `sourceTime` for that tag (prevent out-of-order late batches from overwriting newer data).
- **P2-2:** In `alarms.py`, reset any pending `delaySeconds` on-delay timer whenever the tag's condition becomes unknown (`BAD` or `STALE`) so the fault must hold continuously.

### 4. P1-5 — MongoDB Retention (TTL) & Production Index Enforcement (`engine/`)
- In `engine/scada_engine/config.py` and `db.py`:
  - Add env vars:
    - `SCADA_HISTORY_RETENTION_DAYS` (default `90`, `0` = disabled)
    - `SCADA_ALARM_EVENTS_RETENTION_DAYS` (default `365`, `0` = disabled)
    - `SCADA_ARCHIVED_ALARMS_RETENTION_DAYS` (default `365`, `0` = disabled)
  - Create TTL indexes cleanly in `ensure_indexes()` (for `scada_alarms`, apply partial filter `{"state": "CLEARED"}` on `clearedAt` so open alarms are NEVER expired by TTL).
  - When `SCADA_ENV == "production"`, automatically run `ensure_indexes()` at startup (fail fast if index creation fails) regardless of `SCADA_ENSURE_INDEXES`.
  - Document in `engine/.env.example` and `docs/DATABASE_AND_INDEXES.md`.

### 5. P1-7 — Multi-User Project Membership & Shift Sharing (`engine/` + `web/`)
- **Engine (`scope.py`, `api.py`, `api_alarms.py`, `contracts.py`):**
  - Add `members: list[ProjectMember]` (`userId`, `role`: `"viewer" | "operator" | "engineer"`, `addedBy`, `addedAt`, optional cached `email`/`name`) to SCADA projects.
  - Update project access (`scope.py`):
    - Owner, `admin`, `super_admin` have full `engineer`+owner rights.
    - Listed project `members` can access the project via `GET /projects`, `GET /projects/{id}`, `/live`, `/stream`, `/alarms`, `/alarm-events`, `/alarm-rules`.
    - Role matrix inside a shared project:
      - `viewer`: read-only (`403` on ack, rule writes, gateway writes, simulator).
      - `operator`: read + `ack` / `ack-all` (even if their Core global role is `ows`, `ews`, `supervisor`, or `operator`).
      - `engineer`: operator rights + alarm rule CRUD, PLC/tag config, gateway management, simulator.
  - Add member management endpoints (owner / `admin` / `super_admin` only):
    - `GET /api/v1/scada/projects/{id}/members`
    - `POST /api/v1/scada/projects/{id}/members` (`{ "userId" or "email", "role": "viewer"|"operator"|"engineer" }`, resolving user from Core's read-only `users` collection)
    - `DELETE /api/v1/scada/projects/{id}/members/{userId}`
- **Web HMI (`web/`):**
  - Add a clean **Project Members** panel/modal (visible to project owner / `admin` / `super_admin`) to view, add (by email + role), and remove members.
  - Reflect the user's effective project role cleanly in the UI (e.g. hide/disable Ack for `viewer`, enable Ack for shared `operator`, hide Rule Edit for non-`engineer`).

## Verification & Tests
1. **Engine (`space-automation-scada/engine/`):**
   - Add `pytest` tests covering:
     - `int16`, `uint32`, `int32`, `float32`, `bit` tag contracts & scaling validation
     - 4–20 mA `UNCERTAIN` (`under_range` / `over_range`) clamping + `unclampedValue`
     - Non-blocking outbox retry + `/health` reporting + `503` on failed ack write
     - `P2-1` out-of-order `sourceTime` ignored, `P2-2` on-delay reset on `BAD`/`STALE`, `P2-7` journal seq seeded
     - `P1-5` TTL index definitions (partial filter on `CLEARED` alarms) + production index startup enforcement
     - `P1-7` project sharing (`viewer` read-only 403 on ack, shared `ows`/`operator` member can ack, `engineer` can manage rules, non-member still 404)
   - Run full `pytest` suite (including `test_repo_hygiene.py` and `test_core_parity.py`).
2. **Desktop (`space-automation-scada/desktop/`):**
   - Add `pytest` tests covering `int16` (negative values), `uint32`, `int32`, `float32` (all 4 word orders + NaN guard), `bit` extraction, and independent per-PLC scheduling (one slow/failing PLC does not stall a healthy PLC).
   - Run full `pytest`.
3. **Web (`space-automation-scada/web/`):**
   - Add Vitest tests for `UNCERTAIN` badge rendering and Project Members UI + role-based Ack/Rule controls.
   - Run `npx tsc --noEmit`, `npm test`, `npm run build`, and `npm audit --omit=dev --audit-level=high`.
4. Run `git status --short` and verify **ZERO files outside `space-automation-scada/`** changed.
5. Report exact files changed and test results. Do NOT commit or push yet.

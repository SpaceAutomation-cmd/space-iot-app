# Phase 2A Hardening — Batch 1 (All 5 P0s + P1-2 + P1-8 + P2-6)

## Strict Rules
1. **ZERO Changes Outside `space-automation-scada/`:** Do NOT create, modify, or delete any file in `backend/`, `frontend/`, `firmware/`, or root docs.
2. **Branding & Hygiene:** Keep `test_repo_hygiene.py` and `test_core_parity.py` 100% passing.
3. **Do NOT commit or push yet.**

## Fixes to Implement

### 1. P0-1 — Make Modbus TCP Gateway Crash-Proof (`desktop/scada_gateway/`)
- In `poller.py`: validate `len(values) >= block.count` before indexing; if short or malformed, mark all tags in that block as `BAD` with reason `read_error` (never raise `IndexError`).
- In `gateway.py` and `__main__.py`:
  - Call `asyncio.gather(..., return_exceptions=True)` so one failing PLC poller cannot crash the gateway process; treat any unexpected poller exception as `comm_error` and log it cleanly.
  - Catch unexpected per-cycle errors in the main loop so the gateway stays alive and retries with backoff.
- Add unit tests in `desktop/tests/` verifying a short Modbus reply marks tags `read_error` without crashing, and an unexpected poller exception is isolated to that PLC (`comm_error`).

### 2. P0-2 & P1-8 — Per-Gateway Project-Bound Credentials (`engine/` + `desktop/`)
- In `engine/`:
  - Add a `scada_gateways` collection/store (Mongo + in-memory for tests) storing per-gateway credentials: `gatewayId`, `projectId`, `name`, `tokenHash` (SHA-256 or HMAC hash, never plaintext), `revoked: bool`, `createdAt`, `lastSeenAt`, `createdBy`.
  - Add authenticated management endpoints (for project `engineer` / `admin` / `super_admin` owner):
    - `POST /api/v1/scada/projects/{id}/gateways` — creates a gateway and returns the plaintext token **once**.
    - `GET /api/v1/scada/projects/{id}/gateways` — lists gateways (metadata + `lastSeenAt` + `revoked`, never token/hash).
    - `POST /api/v1/scada/projects/{id}/gateways/{gatewayId}/revoke` — revokes immediately.
  - Authenticate `/ingest` and gateway profile fetch against `scada_gateways` using constant-time hash comparison, strictly bound to the gateway's single `projectId` (and rejecting revoked tokens with `401`).
  - Keep `SCADA_INGEST_SERVICE_TOKEN` only as an explicit dev-only fallback when `SCADA_ENV != "production"` (or refuse it in production) and document clearly in `API_CONTRACTS.md` and `.env.example`.
- In `desktop/`:
  - Refuse to start if `SCADA_GATEWAY_TOKEN` looks like a short-lived user JWT (3 dot-separated base64 segments) so operators cannot accidentally run a gateway on a 15-minute access token.
  - Update `desktop/README.md` and `.env.example` for the new project-bound gateway token workflow.

### 3. P0-3 & P2-6 — Never Show Frozen Values as `GOOD` in Web HMI (`web/`)
- In `web/src/lib/liveStream.ts` and `web/src/hooks/useLive.ts`:
  - Add a client-side heartbeat watchdog: if no WebSocket message (data or heartbeat) arrives within `2 × heartbeat` (e.g. 20–30 s), close and reconnect automatically.
  - Whenever the stream state is NOT `CONNECTED` (e.g. `RECONNECTING`, `DISCONNECTED`, `AUTH_EXPIRED`) OR the watchdog trips, mark displayed tag values in the UI as **STALE** (greyed/hatched visual state — never green `GOOD`).
  - On `4401` (token expired): attempt a clean token refresh if supported, OR display a clear, blocking **"Session Expired — Please Sign In Again"** overlay over the mimic/tags so operators can never mistake frozen values for live data.
- Also fix `P2-5` in `useLive.ts`: ignore a late REST `/live` response if a WebSocket snapshot has already arrived.

### 4. P0-4 — Prevent Simulator & Live Gateway Mixing (`engine/`)
- In `api_plc.py` / `simulator.py`:
  - Track `lastRealIngestAt` per project.
  - Refuse `POST .../simulator/start` with `409 Conflict` if real (non-simulator) ingest arrived within the last `SCADA_TAG_STALE_SECONDS` (e.g. 60 s).
  - Refuse real `/ingest` with `409 Conflict` while the simulator is actively running on that project.
  - Surface the clear `409` message in the Web HMI if an operator tries to start the simulator on a live project.

### 5. P0-5 — Periodic Stale / Gateway-Lost Alarm Evaluation (`engine/`)
- In `alarms.py` / `live_runtime.py` / `main.py`:
  - Add a background periodic sweep (e.g. every `5 s`, cleanly started/stopped with FastAPI lifespan) that checks every registered PLC/device with active `COMM_LOSS` rules.
  - If a device has gone silent past `SCADA_TAG_STALE_SECONDS` (no fresh ingest or heartbeat), automatically mark its tags stale AND trigger the `COMM_LOSS` alarm (`ACTIVE_UNACK`, broadcast `alarm_update` over WebSocket) even though no new batch arrived.
  - When fresh `GOOD` ingest resumes, automatically clear/transition the `COMM_LOSS` alarm per ISA-18.2.

### 6. P1-2 — Reject NaN / Inf / Oversized Raw Values (`engine/`)
- In `contracts.py`: set `allow_inf_nan=False` and bound numeric `raw` values (e.g. `[-4_294_967_296, 4_294_967_296]`) in `PlcReading` / `PlcPoint` so `NaN`, `Inf`, and `10**400` are rejected cleanly with `422` (never `500` or invalid JSON on WebSocket).
- In `plc.py` / `live_runtime.py`: wrap scaling/evaluation defensively so any unexpected numeric error yields `BAD` (`invalid_raw`) rather than crashing `/live` or WebSocket serialization.

## Verification
1. **Engine:** Add/update `pytest` tests for every single item above (gateway token create/auth/cross-project 403/revoke, simulator-vs-ingest 409 both ways, periodic stale `COMM_LOSS` alarm without incoming packets, `NaN`/`Inf`/`10**400` 422 rejection). Run full `pytest`.
2. **Desktop:** Add `pytest` tests for short PLC reply (`read_error`, no crash), poller exception isolation, and rejecting user JWTs on startup. Run full `pytest`.
3. **Web:** Add Vitest tests for disconnect/expiry marking tags `STALE` (not `GOOD`), `4401` blocking session-expired overlay, watchdog reconnect, and ignoring late REST `/live`. Run `npx tsc --noEmit`, `npm test`, `npm run build`, and `npm audit --omit=dev --audit-level=high`.
4. Run `git status --short` and verify **ZERO files outside `space-automation-scada/`** changed.
5. Report exact files changed and test results. Do NOT commit or push yet.

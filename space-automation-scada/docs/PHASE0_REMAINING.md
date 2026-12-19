# Phase 0 Remaining Requirements (Tasks 4–8, Acceptance Criteria & Final Report)

Keep all completed work in Tasks 1–3 and the first half of Task 4 intact.
Keep `SPACEIOT_JWT_SECRET` as-is (no rename needed).
Strict isolation remains in effect: ALL new/edited files MUST stay strictly inside `space-automation-scada/`. Do NOT modify any file outside `space-automation-scada/`, do NOT build the full Screen Designer, and do NOT commit or push yet.

---

## Task 4 (Remaining): Shared MongoDB Integration
- Respect real collection ownership from Task 1 audit: read-only allow-list on Core collections; write only to `scada_*` collections (`scada_projects`, `scada_screens`, `scada_tag_bindings`, `scada_alarms`, `scada_events`, `scada_history`).
- Inspect existing indexes and document proposed `scada_*` indexes (do not run destructive migrations).
- Enforce tenant/organization/owner and `projectId` isolation aligned with Core's real user/project model.

## Task 5: Shared Integration Contracts (`space-automation-scada/contracts/`)
Alongside your existing shared project format schema, create versioned JSON Schemas and API contract docs:
- `space-automation-scada/contracts/telemetry/telemetry-event.schema.json`
  - Required fields: `eventId`, `eventType`, `version`, `organizationId`, `deviceId`, `occurredAt`, `serverReceivedAt`, `values`, `quality`.
- `space-automation-scada/contracts/tags/tag-binding.schema.json`
  - Required fields: `projectId`, `deviceId`, `tag`, source field, data type, engineering unit, read/write access.
- `space-automation-scada/contracts/commands/command-request.schema.json`
  - Required fields: `commandId`, `deviceId`, `projectId`, `tag`, `action`, `value`, `requestedBy` (server-derived from authenticated identity), `expiry`, `idempotency`.
- `space-automation-scada/contracts/events/event-envelope.schema.json`
- `space-automation-scada/contracts/api/API_CONTRACTS.md`
- Map against real SpaceIoT Core fields from Task 1 audit; do NOT invent undocumented device/MQTT fields (mark any pending mappings explicitly).

## Task 6: Internal Service Integration Design
In `space-automation-scada/engine/app/integrations/` (`spaceiot_client.py`, `mqtt_consumer.py`) and `contracts/api/API_CONTRACTS.md`:
- Document and type the Node.js Core <-> FastAPI contract:
  - Node.js Core remains the single source of truth for device registry, auth, and MQTT device command delivery.
  - SCADA Engine consumes normalized internal telemetry events, calls Core APIs for device lookups and future command requests, and receives command status/feedback events.
- Evaluate proposed internal MQTT topics (`spaceiot/internal/v1/telemetry`, `spaceiot/internal/v1/device-status`, `spaceiot/internal/v1/command-events`) against the actual broker setup audited in Task 1; ordinary device credentials must never access internal topics.
- Keep `mqtt_consumer.py` as a clean Phase 0 adapter/interface (honestly reporting `disabled` in health) and document live consumer wiring as pending Phase 1.

## Task 7: Security Foundation
Verify and document all Phase 0 security controls inside `space-automation-scada/`:
- Internal service authentication (shared token header with constant-time comparison).
- Environment-based secrets and secure logging (never log tokens, passwords, or MongoDB URIs).
- Role/permission integration aligned with SpaceIoT Core's real RBAC.
- Organization/owner/project-level data isolation.
- Strict Pydantic input validation.
- No public MongoDB access (`127.0.0.1` bind by default) and no browser exposure of broker credentials.

## Task 8: Testing & Verification
1. In `space-automation-scada/engine/` (Python 3.13 `.venv`), ensure `pytest` covers:
   - FastAPI startup, `GET /health`, `GET /api/v1/scada/health`, `GET /api/v1/scada/capabilities`
   - Configuration validation & weak-secret rejection
   - MongoDB connectivity (when configured) and honest degraded/unavailable reporting
   - Schema validation for telemetry events, tag bindings, command requests, event envelopes, and rejection of invalid payloads
   - Tenant (`organizationId` / owner) and `projectId` isolation logic
   - Internal service auth rejection on missing/invalid token
   - Existing Core TypeScript parity tests
2. Verify existing SpaceIoT stays completely intact (read-only checks; do not modify files outside `space-automation-scada/`):
   - `backend/`: `npx tsc --noEmit`, `npm run lint`, Node 22 tests (`npx -p node@22 -- node --test --require ts-node/register "src/**/*.test.ts"`), and `npm audit --omit=dev --audit-level=high`.
   - `frontend/`: `npx tsc --noEmit`, `npm run lint`, `npm test`, and `npm audit --omit=dev --audit-level=high`.

---

## Phase 0 Acceptance Criteria
1. All new SCADA files live strictly inside `space-automation-scada/`; zero files modified outside it.
2. Existing SpaceIoT builds and tests remain intact.
3. Existing MQTT communication and MongoDB data are untouched.
4. SCADA Engine starts independently and `/health`, `/api/v1/scada/health`, `/api/v1/scada/capabilities` report real status.
5. SCADA service connects to the existing MongoDB configuration cleanly.
6. All JSON Schema contracts, `API_CONTRACTS.md`, auth integration, and internal service communication are documented.
7. All `pytest` unit tests pass.
8. No secrets are committed (`space-automation-scada/.gitignore` ignores `.venv/`, `__pycache__/`, `.env`).
9. Do NOT build the full Screen Designer in Phase 0, and do NOT commit or push yet.

## Final Report Required
Provide a structured report clearly distinguishing **Completed**, **Partially completed**, **Not implemented**, and **Blocked** across:
1. Existing project audit summary
2. Architecture decisions implemented
3. New files created (all inside `space-automation-scada/`)
4. Existing files modified (should be none)
5. Database collections inspected or created
6. API endpoints implemented
7. MQTT topics verified or proposed
8. Tests executed and actual results
9. Build status
10. Remaining blockers
11. Exact commands to run SpaceIoT and SCADA Engine locally
12. Phase 1 recommended tasks

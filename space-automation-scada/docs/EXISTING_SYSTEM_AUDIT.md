# Existing System Audit: SpaceIoT (for the Space Automation SCADA integration)

| | |
|---|---|
| Date | 2026-12-19 |
| Scope | `backend/`, `frontend/`, `firmware/`, `docs/`, env templates, models, MQTT, Socket.IO, auth, tests, build configs |
| Method | Read from the code on `main` plus uncommitted working-tree changes. Facts were checked with `grep`, the Mongoose pluralizer and test runs; nothing is from memory. Secrets are not reproduced; env files are listed by variable name only. |
| Read-only | Nothing outside `space-automation-scada/` was changed for Phase 0. |

The previous full audit is `docs/audit/SPACEIOT_PROJECT_AUDIT_REPORT.md` (2026-12-18). This document reuses its findings where they still hold, and adds what the SCADA integration needs: exact collection names, topics, payloads, auth and room rules.

## 1. Components and working features

| Component | Technology | Location | State |
|---|---|---|---|
| Core API | Express + TypeScript (strict), Node `^20.19 \|\| ^22.12` | `backend/src/server.ts` | Working. 24 route modules under `/api/*`, health at `/api/health` |
| Database | MongoDB via Mongoose 9 | `backend/src/models/` | 34 models (section 3) |
| MQTT | In-process Aedes broker (`MQTT_MODE=local`), AWS IoT Core (`aws`) or an external broker (`cloud`) | `server.ts`, `services/*Mqtt*`, `services/mqttAcl.ts` | Working. Separate TLS client for Ground Monitoring (`GROUND_MQTT_URL`) |
| Real time | Socket.IO 4 with optional Redis adapter (`REDIS_URL`) | `server.ts`, `backend/src/sockets/` | Working |
| Web app | Next.js 15 App Router, Redux Toolkit, Tailwind, React-Leaflet, three.js | `frontend/src/` | Working. Routes include `/scada/{controllers,ground-monitoring,hierarchy,provisioning}`, `/sld`, `/oms`, `/reports`, `/tickets`, `/console`, `/admin` |
| Ground Monitoring page | Static HTML in a sandboxed iframe | `frontend/public/ground-monitoring/index.html` (large: search it, never read it whole) | Working; iframe sandbox has no `allow-same-origin`; page CSP `connect-src 'none'` |
| 4G I/O controllers | ESP32 + 4G modem (EC200U-CN default; EC25, SIM7600, A7670, L610, NL668 drivers) | `firmware/libraries/SpaceIoT`, `firmware/spaceiot_4g_io_controller` | Library host-tested (28 tests, 554 checks); real sketches compile for ESP32 core 3.1.3 |
| Groundwater wells (GLT500T) | ESP32 + ADS1115, Wi-Fi or EC200U | `firmware/groundwater_glt500t/` | Both sketches compile for ESP32 core 3.1.3 (with real values in the git-ignored `glt500t_secrets.h`) |
| Legacy devices | ESP32 Wi-Fi devices, valve manifolds, GSM devices, LoRaWAN via The Things Network | models `Device`, `Manifold`, `Valve`, `NetworkDevice`, `TTN*` | Working |

Working feature groups (verified by the test suites in section 7): authentication with rotating refresh tokens and optional TOTP, page/module RBAC with custom roles, the Project → Plant → Site hierarchy, 4G controller registration, zero-touch provisioning and board profiles, live telemetry, commands with v2 acknowledgements, interlocks, alarms (DI/AI rules with deadband, acknowledge/close workflow), Ground Monitoring (calibration, stale detection, per-customer site access), reports and exports, tickets with a stage → role workflow, the activity log and retention jobs.

## 2. Broken or incomplete features

Status at the time of this audit. Nothing here blocks Phase 0, because Phase 0 does not touch the existing code.

| # | Finding | Severity | Status |
|---|---|---|---|
| B1 | Two backend tests failed on `HEAD` (8f5f799): one still pointed at the old Wi-Fi sketch path, one expected the `YOUR_SIM_APN` placeholder that had been replaced by `""` | Test-only | Fixed in the working tree, **not committed** |
| B2 | `glt500t_wifi.ino` did not compile after it moved into its own folder: `glt500t_calibration.h` stayed one level up, and Arduino builds only the sketch folder | Build | Fixed in the working tree (identical header copy + drift test), **not committed** |
| B3 | Large uncommitted working tree: dynamic 0-to-N controller I/O across backend, frontend and firmware (over 30 files) plus B1/B2 | Process | Verified (backend 821 tests incl. the B1 fixes as separate runs, frontend 504/504, C++ host tests), awaiting the owner's commit |
| B4 | Firmware has been compiled but never flashed or soak-tested on real hardware; the Fibocom L610 and Neoway NL668 AT syntax is unverified | Field risk | Open (P0/P1 in the 2026-12-18 report) |
| B5 | Device-card pages open one Socket.IO connection per card | Performance | Open |
| B6 | Ground telemetry (`groundtelemetries`) is kept forever unless `GROUND_TELEMETRY_RETENTION_DAYS` is set | Capacity | Open (decision needed) |
| B7 | Core still accepts "legacy" access tokens without `type` / `iss` / `aud` | Low | By design; the SCADA Engine refuses them |
| B8 | Nine moderate transitive npm advisories in `backend/` (exceljs → glob, uuid; semver); `frontend/` has none | Low | 0 critical / 0 high in both, the required bar |

## 3. MongoDB collections (exact names)

Collection names are Mongoose's defaults (no model sets `collection:`), checked with `mongoose.pluralize()`. The integration prompt's generic names map to these real collections. **There is no `organizations`, `controllers`, `telemetry`, `device_status` or `commands` collection**, and none should be created.

| Prompt name | Real collection(s) | Notes |
|---|---|---|
| `users` | `users` | Holds password hashes, refresh-token hashes, 2FA secrets: never read those fields |
| `organizations` | `teams` (+ `projects.organization`, a free-text label) | No organization model exists |
| `sites` | `projects` → `plants` → `sites` (hierarchy); `groundsites` (GLT500T wells) | `projects` is Core's hierarchy; the engine's projects are `scada_projects` |
| `controllers` | `networkdevices` with a `controller` sub-document | `controller.controllerId`, `io`, `channels`, `interlocks`, `state`, `presence`, `registration.{projectId,plantId,siteId}` |
| `telemetry` | `controllertelemetries` (TTL), `groundtelemetries`, `devicedatas` (TTL), `ttnuplinks` (TTL) | Per device family |
| `device_status` | Fields, not a collection: `networkdevices.status`, `.lastSeen`, `.controller.presence`, `.controller.state`; `devices.status`; `groundsites` live state | |
| `commands` | `controllercommands`, `valvecommands` | Controller commands carry `commandId`, `status`, `expiresAt`, ACK fields |

All collections: `activitylogs, alarms, boardprofiles, components, consoledashboards, controllercommands, controllertelemetries, devices, devicedatas, groundsensorcalibrations, groundsites, groundtelemetries, manifolds, networkdevices, otps, pendingcontrollers, plants, projects, provisioningtokens, roles, setuplocks, sites, systemconfigs, teams, tickets, ttnapplications, ttndevices, ttndownlinks, ttngateways, ttnuplinks, users, valves, valvecommands, wificonfigs`.

Shapes the SCADA Engine needs:

- `controllertelemetries`: `{device: ObjectId→networkdevices, controllerId, ts, di: bool[], do: bool[], aiV: number[], aoV: number[], uptimeS, reason: interval|change|reboot}`; index `{device:1, ts:-1}`; TTL on `ts` (`HISTORY_RETENTION_DAYS`).
- `controllercommands`: `{commandId (unique), device, controllerId, owner, issuedBy, channel (DO1..DO16, AO1..AO2), kind, requestedValue, expectedValue, payload, status, failureReason?, observedValue?, protocolVersion?, ackedAt?, rejectCode?, sentAt?, resolvedAt?, expiresAt}`.
- `groundtelemetries`: `{siteTopic, siteId, timestamp, waterLevelBglM, temperatureC, levelVoltageV, temperatureVoltageV, depthM, wireLengthM, correctionM, levelStatus, temperatureStatus, signalCsq, uptimeS, calCount, seq, fw}`.
- `groundsites`: `{siteTopic, siteId, owner, allowedUsers: [ObjectId], displayName, enabled, projectId?, plantId?, hierarchySiteId?}`.
- `alarms`: `{owner, sourceType, sourceId, device?, controllerId?, code, channel, fingerprint, severity, category, message, active, acknowledged, open, status, raisedAt, clearedAt, acknowledgedBy, ...}`.
- `systemconfigs`: one document, `{mode: single|team, adminAccessMode: super|rbac}`.

## 4. MQTT broker, topics and payloads

**Broker modes** (`MQTT_MODE`): `local` = in-process Aedes on `MQTT_PORT` (default 1883, private/LAN only) with an optional TLS listener (`MQTT_TLS_PORT/CERT_PATH/KEY_PATH`); `aws` = AWS IoT Core; `cloud` = external broker (`MQTT_BROKER_URL/USERNAME/PASSWORD`). Ground Monitoring uses its own TLS-only client (`GROUND_MQTT_URL`, `GROUND_MQTT_USERNAME`, `GROUND_MQTT_PASSWORD`, `GROUND_MQTT_TOPIC_PREFIX`). External broker accounts can be provisioned through EMQX (`BROKER_PROVISIONER`, `EMQX_*`).

**ACL** (`services/mqttAcl.ts`, local broker): anonymous clients are refused by default. A controller logs in with username = client id = its `controllerId` and its own password, and may only publish `controllers/{self}/state|ack` and subscribe to `controllers/{self}/cmd`. ESP32 devices are limited to their own topics. The browser never speaks MQTT.

| Family | Topic | Direction | Payload (verified source) |
|---|---|---|---|
| 4G controller | `controllers/{controllerId}/state` | device → Core | JSON `{di, do, ai_v, ao_v, uptime_s, proto?}` (`services/controllerProtocol.ts` `parseTelemetry`; array lengths = the controller's I/O counts) |
| 4G controller | `controllers/{controllerId}/cmd` | Core → device | v1: text `DO1=1` / `AO2=1.65`; v2 (`proto` ≥ 2): JSON `{id, ch, v}` (`buildCommandPayload`) |
| 4G controller | `controllers/{controllerId}/ack` | device → Core | JSON `{id, st: ok\|rejected, code?}`, ≤ 256 bytes (`parseCommandAck`). An ACK is not proof: CONFIRMED needs matching telemetry |
| ESP32 Wi-Fi | `devices/{deviceId}/data`, `/online`, (`/control` down) | both | `deviceData` fields `pressure, relays, inputs, setpoint, rssi, temperature, humidity, value` (`utils/realtimeEvents.ts`) |
| Valve manifold | `manifolds/{manifoldId}/status`, `/online`, `/ack`, (`/command` down) | both | `services/valveCommands.ts`, `server.ts` |
| GSM | `gsm/{deviceId}/data`, `/online`, `/location` | device → Core | strict whitelist (`services/gsmPayload.ts`) |
| GLT500T well | `{prefix}/{siteId}` (telemetry), `{prefix}/{siteId}/status` (LWT `online`/`offline`), `…/calibration/cmd` (down), `…/calibration/ack` | both | prefix default `capuf/glt500t`; wire fields e.g. `water_level_bgl_m, depth_m, dtw_m, temperature_c, level_status, field_status` (`services/groundMonitoringMqttService.ts`, firmware sketches) |
| LoRaWAN | TTN MQTT / webhook (`/api/ttn/webhook`) | | `services/ttnMqttService.ts` |

## 5. Authentication, RBAC and site access

- **Tokens** (`utils/tokens.ts`): access tokens are HS256 JWTs signed with `JWT_SECRET`, `iss: spaceiot-api`, `aud: spaceiot:access`, claims `{_id, type: 'access'}`, default TTL 15 min. Refresh tokens rotate per family and live only in the httpOnly cookie `spaceiot_rt` (`Path=/api/auth`). TOTP-challenge tokens are separate.
- **Middleware** (`middleware/auth.ts`): Bearer token → user loaded; `USER_NOT_FOUND` (401), `ACCOUNT_DISABLED` (403), `EMAIL_NOT_VERIFIED` (403).
- **Roles**: `super_admin, admin, ews, ows, wua, survey, executive_mechanic, executive_electrical, executive_civil, supervisor, quality_assurance` plus legacy `engineer, operator`; custom roles (`roles`) written onto users by `applyRoleMatrix`.
- **Pages and modules** (`models/modulePermissions.ts`, mirrored text-identically in `frontend/src/lib/modulePermissions.ts`): `requirePage` → `403 PAGE_FORBIDDEN`, `requireModule('scada.controllers')` → `403 MODULE_FORBIDDEN`. Admin bypass unless `systemconfigs.adminAccessMode = rbac`; single-user mode opens everything. SCADA modules: `scada.controllers, scada.hierarchy, scada.provisioning, scada.ground_monitoring`.
- **Ownership / site access**: controllers are owner-scoped (`middleware/controllerAccess.ts`, 404 on another owner's device); hierarchy scope in `services/hierarchyScope.ts`; Ground Monitoring sites per customer via `groundsites.owner` + `allowedUsers` (`services/groundSiteAccess.ts`), also enforced when joining socket rooms.
- **Device auth**: controllers have per-device MQTT passwords (hash in `controller.mqttPasswordHash`, `select: false`); ESP32 devices use hashed API keys.

## 6. Socket.IO

- Auth: only access tokens open a socket (`middleware/socketAuth.ts`); CORS uses the same origin check as Express (`utils/corsPolicy.ts`); the client is `createAuthenticatedSocket()` in `frontend/src/lib/socket.ts`.
- Rooms: `controller:{deviceId}` (joined only after an ownership check), `ground:{siteTopic}` and `ground-monitoring` (site-access check on join; rooms are left again when visibility is revoked), `manifold-{CODE}`, device rooms, `provisioning:pending-inbox`.
- Events (server → client): `controllerTelemetry, controllerStatus, controllerPresence, controllerCommandUpdate, controllerAlarm, controllerDeleted, groundTelemetry, groundStatus, groundAck, groundBroker, deviceData, deviceStatus, deviceTelemetry, networkDeviceData, networkDeviceStatus, networkDeviceLocation, manifoldStatus, manifoldOnline, controlAck, valveModeUpdated, pendingControllersChanged, ttn*`. Client → server: `join*/leave*` per family, `requestDeviceStatus`, `requestManifoldStatus`.
- Horizontal scaling: the Redis adapter is used when `REDIS_URL` is set; sweeps run on one leader (`services/redis.ts`).

## 7. Environment, tests, build and deployment

**Backend env** (names only): `NODE_ENV, PORT, FRONTEND_URL, BACKEND_URL, MONGODB_URI, JWT_SECRET, JWT_REFRESH_SECRET, ENCRYPTION_KEY / WIFI_ENCRYPTION_KEY, GOOGLE_CLIENT_ID, AUTH_GOOGLE_SECRET, MQTT_MODE, MQTT_PORT, MQTT_TLS_*, MQTT_BROKER_URL/USERNAME/PASSWORD, AWS_IOT_*, GROUND_MQTT_*, GROUND_*_MS / _SEC, CONTROLLER_MQTT_SUBSCRIBE, CONTROLLER_COMMANDS_ENABLED, REDIS_URL, REFRESH_COOKIE_SAMESITE, COOKIE_SECURE, REFRESH_REUSE_GRACE_MS, *_RETENTION_DAYS, BROKER_PROVISIONER, EMQX_*`. **Frontend**: `NEXT_PUBLIC_API_URL, NEXT_PUBLIC_GOOGLE_CLIENT_ID, NEXT_PUBLIC_SITE_URL, ALLOW_LOCALHOST_API_FALLBACK`. Real `.env` / `.env.local` files exist locally and are git-ignored; their values were not read for this report.

| Check | Result (2026-12-18/19) |
|---|---|
| Backend tests (`node:test` + ts-node, Node 22, in-memory models) | 821 tests; 819 passed on the last full run, the 2 failures (B1) now pass (68/68 in their files) |
| Frontend tests (`node:test`, `tests/*.test.mjs`, DOM-less component harness) | 504 / 504 |
| TypeScript / ESLint | clean in both |
| `npm audit --omit=dev --audit-level=high` | 0 critical / 0 high in both (backend: 9 moderate) |
| Frontend production build | passes (isolated copy, `ALLOW_LOCALHOST_API_FALLBACK=true`) |
| SpaceIoT C++ library host tests | 28 tests, 554 checks, 0 failed |

Deployment: frontend on Vercel (root `frontend`, API proxied through `frontend/vercel.json`), backend on Railway (`backend/railway.json`, `npm ci && npm run build`, `node dist/server.js`, health check `/api/health`). Domains `iot.spaceautotech.com` and `api.spaceautotech.com`. CSP in `next.config.js` and `vercel.json`.

## 8. Risks, reusable parts and recommended integration changes

**Technical risks for the integration**

1. *Duplicated authorization logic.* A Python service that re-implements RBAC can drift from Core. Mitigation in Phase 0: the engine ports only `canAccessPage` + the account checks, and a parity test runs Core's TypeScript on 3,000+ cases. From Phase 1, ask Core (an internal endpoint) for fine-grained decisions such as controller ownership and ground-site access.
2. *Shared database.* Two services writing the same collections would corrupt invariants. Mitigation: the engine can only write `scada_*`; Core collections are read-only through an allow-list (enforced in code and tested).
3. *Commands.* Command validation, interlocks, expiry and ACK/confirmation live in Core. A second command path would bypass them. The engine must never publish to `controllers/*/cmd`.
4. *Telemetry fan-out at 100k controllers.* Core currently handles ingestion in one process (plus a Redis adapter for sockets). That scale is unproven and needs load tests before any claim.
5. *Secrets.* The engine needs Core's `JWT_SECRET` to verify tokens; it must be held as a server secret, never in a browser or desktop client.

**Reusable as-is**: access tokens and refresh flow, page/module RBAC, the hierarchy, controller registry and live state, the controller command pipeline (`POST /api/controllers/:id/commands` with v2 ACK), alarms, Socket.IO rooms and events, and the per-customer Ground Monitoring access model.

**Recommended changes to Core (later phases; each needs approval; none made in Phase 0)**

1. An internal, service-token-protected authorization endpoint (for example `POST /api/internal/scada/authorize`) so the engine asks Core instead of copying rules.
2. A read API or change stream subscription for live tag values, so the engine and desktop client receive the same data the web app does.
3. Reverse-proxy routing of `/api/scada/*` to the engine on the central server, keeping one public origin and the existing CSP.
4. A CI job that runs the engine's pytest suite (including the Core parity tests).

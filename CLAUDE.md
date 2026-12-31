# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

### Backend (`cd backend`)
```bash
npm run dev        # Start with hot reload (nodemon + ts-node)
npm run build      # Compile TypeScript → dist/
npm run start      # Run compiled server (dist/server.js)
npm run lint       # ESLint check (--max-warnings ratchet: lower it when you fix warnings, never raise it)
```

### Frontend (`cd frontend`)
```bash
npm run dev        # Dev server on port 4000
npm run dev:turbo  # Dev server with Turbo mode
npm run build      # Production build (fails on TS errors or ESLint errors)
npm run start      # Production server on 0.0.0.0:4000
npm run lint       # ESLint CLI (eslint src, .eslintrc.json), --max-warnings 0
```

Tests: `npm test` in `backend` (node:test + ts-node, `src/__tests__/`, in-memory models via `helpers/memoryModel.ts`) and in `frontend` (`tests/*.test.mjs`). Frontend components can run without a DOM through `tests/helpers/componentHarness.mjs` + `hookRuntime.mjs` (real hooks and Redux store, stubbed fetch, `fakeSocket.mjs`). Firmware host tests (g++): `sh firmware/libraries/SpaceIoT/extras/host_tests/run_tests.sh`, `sh firmware/groundwater_glt500t/host_tests/run_tests.sh`, `sh esp32/host_tests/run_tests.sh`. Sketch compile check: `bash firmware/ci/compile_sketches.sh install`, then `compile [name]` (fixed core and library versions; list every new `.ino` in `SKETCHES` there). `docs/api-reference.md` carries a generated endpoint table: after changing a route run `node scripts/apiRoutes.cjs --write` in `backend` (`apiReference.test.ts` fails otherwise). CI (`.github/workflows/ci.yml`) also runs both builds, `node scripts/checkBuiltHtml.mjs` in `frontend`, the firmware host tests and the sketch compile check.

### Default ports
- Frontend: `http://localhost:4000`
- Backend API: `http://localhost:5000`
- Local MQTT broker: `mqtt://localhost:1883`

---

## Architecture Overview

### Monorepo layout
```
backend/    Express + TypeScript API
frontend/   Next.js 15 App Router (runs Next's bundled React 19; package.json pins react 18.3.1)
esp32/      Arduino firmware for ESP32 devices
docs/       Architecture and deployment docs
```

### Backend (`backend/src/`)
**Entry point:** `server.ts` — sets up Express, Socket.io, MQTT broker, MongoDB, and all routes.

**MQTT modes** (controlled by `MQTT_MODE` env var):
- `local` — in-process Aedes broker (default for dev)
- `aws` — AWS IoT Core via `services/awsIotService.ts`
- `cloud` — External broker (HiveMQ, EMQX) via `services/ttnMqttService.ts`

**MQTT topic patterns:**
- `devices/{deviceId}/online|data|ack` — ESP32/Wi-Fi devices; commands go down on `devices/{_id}/control`. Relay/setpoint control is a tracked `DeviceCommand` (`services/deviceCommands.ts`): QoS 0 with a `commandId`, expires after 30 s, and `controlAck` is emitted only on the device ACK or on expiry.
- `manifolds/{manifoldId}/status|online|ack` — valve manifolds; downlinks on `manifolds/{code}/command` (valve ON/OFF) and `manifolds/{code}/config` (MODE / ALARM_CONFIG / AUTO_OFF_TIMER)
- ESP32 sketches log in with client ID = username = the 24-hex Device `_id` and password = its apiKey (`services/mqttAcl.ts`). Put them in a git-ignored `device_secrets.h`.
- ESP32 transport comes from `esp32/spaceiot_secure_transport.h`: MQTT over TLS on 8883 and HTTPS, certificate verified. Plaintext needs `SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY`. Setup-AP passwords are per device; never commit one.
- Output safety in the ESP32 sketches comes from `esp32/spaceiot_device_safety.h` (outputs OFF at boot, offline fail-safe, watchdog, valve pin map checks). Never erase saved Wi-Fi details because of an outage.
- Manifold valve timing, the fresh-ON check and the status/ACK texts are in `esp32/spaceiot_valve_guard.h` (host-tested). In the sketch, touch `valveBank` / `VALVE_PINS` only under a `ValveLock` and never do Wi-Fi, MQTT, flash or Serial work while holding it. A new ON path must go through `OnGuard`; the board's clock is `serverTime` from `/api/manifolds/device-config`.
- `devices/{segment}/...` lookups go through `services/deviceTopicLookup.ts`: exact `mqttTopic`, then the indexed `mqttTopicKey`, then `_id`. Never add a regex or `Device.find({})` on the MQTT hot path.
- 4G controllers have one active instance (`services/controllerLeadership.ts`). In aws/cloud mode with Redis, a leader lock picks it; standbys refuse commands with 503 `CONTROLLER_STANDBY`. Local Aedes mode supports one backend instance only.
- `gsm/{deviceId}/online|data|location` — GSM devices

**Real-time flow:** MQTT message → handler in `server.ts` → Socket.io emit to room → frontend `useSocket*` hook.
- Payloads of `deviceData`, `deviceTelemetry`, `manifoldOnline` and `controlAck` come from `utils/realtimeEvents.ts`. Change the shape there and in every listener.
- Manifold rooms are `manifold-{CODE}` (`manifold.manifoldId`, not the document `_id`); clients join with the code.
- Socket.IO CORS uses the same origin check as Express (`socketCorsOptions` in `utils/corsPolicy.ts`).
- `frontend/tests/batch3.test.mjs` fails if a screen listens to an event the backend never emits.

**Key services:**
- `services/ttnService.ts` — The Things Network REST API
- `services/ttnMqttService.ts` — TTN MQTT uplink/downlink
- `services/awsIotService.ts` — AWS IoT Core connection

**Background timers in server.ts:**
- Device heartbeat check: every 5 seconds
- Valve command expiration: every 60 seconds
- TTN app sync: every 5 minutes

### Frontend (`frontend/src/`)
**State management:** Redux Toolkit (`store/`) — slices for auth, devices, network devices, TTN, config, manifolds, console.

**Layout system (`components/MainLayout.tsx`):** Checks route prefix — app routes (`/dashboard`, `/devices`, `/scada`, `/oms`, etc.) get the sidebar layout (`AppSidebar.tsx`); public routes get the navbar + footer.

**Auth flow:**
1. `AuthGuard.tsx` (inside `Providers.tsx`) reads `localStorage` token directly to avoid race conditions.
2. Protected routes redirect to `/login?redirect=<path>`.
3. New Google SSO users are redirected to `/onboarding`.
4. Authenticated requests use `apiFetch()` from `src/lib/apiFetch.ts`. It:
   - adds the Bearer token from localStorage;
   - shares one `/api/auth/refresh` across concurrent session 401s;
   - retries once;
   - logs out if the refresh is refused.

   The refresh token is only in an httpOnly cookie (`spaceiot_rt`, `Path=/api/auth`, `utils/refreshSession.ts`); never put it in localStorage or a response body. Sign-in, refresh and logout fetches use `credentials: 'include'`. Refresh tokens rotate atomically within a family; replaying a rotated one revokes the family.

   Never hand-build `Authorization: Bearer ${token}`; `tests/sessionAuth.test.mjs` fails if you do. Create sockets with `createAuthenticatedSocket()` from `lib/socket.ts`, which keeps `socket.auth` in step with refreshed tokens. `apiFetch` sends the token only to the API origin or this app's origin (`mayCarryAccessToken`).

   Sign-in failures (unknown email, wrong password, Google-only account, temporary lock) all return the same 401 `LOGIN_FAILED_BODY`; the real reason goes to the audit log only. "Account disabled" (403) is shown only after the correct password. Role 403s return the generic `FORBIDDEN` body (details in the server log). Keep these indistinguishable.

   `socketAuth` refuses sockets of deleted or disabled users, and every socket joins `user-sockets:{userId}`; call `disconnectUserSockets(io, userId)` (`middleware/socketAuth.ts`) whenever an account is disabled or deleted.

   The app CSP sets `script-src-attr 'none'`, so never use inline event-handler attributes or `javascript:` URLs in markup.

**Dashboard (`/dashboard`, Command Center):** `hooks/useCommandCenter.ts` loads each module only with its page/module permission; the pure model (module cards, health, attention list) is `lib/commandCenter.ts`. Use real data only: show unknown counts as — and empty modules as empty states (`tests/commandCenter.test.mjs`).

**Socket hooks:** `useSocketTTN.ts`, `useConsoleSocket.ts` — connect to backend Socket.io rooms.

**Key config file:** `src/lib/config.ts` — all API endpoint constants. Add new endpoints here.

**Three.js:** `@react-three/fiber` and `@react-three/drei` are transpiled via `next.config.js` (`transpilePackages`). 3D components live in `components/hero3d/`.

**Maps:** React-Leaflet with SSR disabled. Leaflet CSS is imported at the top of `globals.css`.

---

## Data Models (MongoDB via Mongoose)

Core models in `backend/src/models/`:
- `User.ts` — includes `role`, `userType` (individual|team), `purposeType`, `subpagePermissions[]`, `isActive`
- `Device.ts` — ESP32/Wi-Fi devices with MQTT credentials
- `NetworkDevice.ts` — Wi-Fi/GSM/LoRaWAN/Bluetooth network devices
- `TTNApplication.ts`, `TTNDevice.ts`, `TTNGateway.ts`, `TTNUplink.ts`, `TTNDownlink.ts` — LoRaWAN via TTN
- `ActivityLog.ts` — audit trail for all user actions

Page/module permission catalogue (`SUBPAGE_DEFINITIONS`, role defaults, labels, the access resolver) lives in `backend/src/models/modulePermissions.ts` AND `frontend/src/lib/modulePermissions.ts`. The "Shared with" section must stay text-identical (`frontend/tests/modulePermissions.test.mjs` fails otherwise). `User.ts` and `useRole.ts` re-export from these files.

---

## RBAC System

**Roles:** `admin` (fixed: spaceautomation29@gmail.com), `engineer` (admin-assigned), `operator` (default).

**Hook:** `useRole()` in `frontend/src/hooks/useRole.ts` — use for all permission checks in the frontend.

**Guards:**
- `<RoleGuard roles={['admin','engineer']}>` — hides UI for unauthorized roles
- `<RoleGuard permission="x" subpage="y">` — module-level guard (e.g. `permission="scada" subpage="controllers"` → `scada.controllers`)
- `canAccessModule('scada.controllers')` / `canAccessSubpage(page, subpage)` from `useRole()` — the page must be on AND the module granted. Users with `subpagePermissionsExplicit: true` get exactly their stored list. Legacy users (flag false) get, per page, their stored keys for that page, or every module of it if none is stored. Admin/super_admin bypass unless Admin Access Mode is `rbac`.
- Backend: `requireModule('scada.controllers')` (`middleware/modulePermission.ts`) runs before role checks → `403 MODULE_FORBIDDEN`.
- Backend page checks: `requirePage(API_PAGE_ACCESS.<api>)` (`middleware/pagePermission.ts`) runs after `auth` on the devices, manifolds, valves, components, ttn, network-devices, tickets and console routers → `403 PAGE_FORBIDDEN`. Each entry lists every page whose screens call that API; any one of them opens it. When a screen starts using an API, add its page there. Device-facing routes (`/api/devices/register`, `/api/controllers/bootstrap`, `/api/manifolds/device-config`, `/api/ttn/webhook`) are mounted in `server.ts` before CORS and outside these routers.
- Tickets: `models/ticketWorkflow.ts` (backend) and `lib/ticketWorkflow.ts` (frontend) share a text-identical section holding the stage → role matrix (`canActAtStage`), the stage visibility lists and `isSafeDocumentUrl`; `frontend/tests/ticketWorkflow.test.mjs` fails if they differ. Single-ticket routes load tickets through `loadVisibleTicket()`, which returns 404 outside the caller's visibility.
- Custom roles (`models/Role.ts`, `/api/roles`): a role matrix (page rows plus module rows such as `scada.controllers`) is written onto the user's page/module lists by `applyRoleMatrix`. This happens when the role is assigned (`User.customRole`, `PATCH /api/admin/users/:id/custom-role`) and whenever the role's matrix is saved. The base `role` still decides what the user may do. A per-user edit sets `permissionsOverride`, after which role changes skip that user. Module rows are stored as `scada:controllers` (MongoDB < 5.0 rejects `.` in keys).

---

## TypeScript Notes

- Backend: strict mode, path alias `@/*` → `src/*`, compiles to `dist/`. `module: nodenext` so ESM-only packages (aedes 1.x) load via `require(esm)`: Node ^20.19 or ^22.12.
- Mongoose 9: schema middleware is promise-based (no `next` callback; throw to abort).
- Frontend: ESLint `next/core-web-vitals` + `@typescript-eslint/no-unused-vars` as an error (prefix with `_` to keep an intentionally unused name) — unused variables fail lint and the build. Same rule in the backend.
- `catch (err)` where `err` is unused must be written as `catch {` (no variable)
- Both `next.config.js` options `ignoreDuringBuilds` are `false` — TS and ESLint errors fail the build

---

## Environment Variables

**Backend (`.env`):**
```
NODE_ENV, PORT, JWT_SECRET, MONGODB_URI
MQTT_MODE (local|aws|cloud), MQTT_PORT
FRONTEND_URL                           # CORS origin
AWS_IOT_ENDPOINT, AWS_REGION           # if MQTT_MODE=aws
AWS_IOT_CERT_PATH, AWS_IOT_KEY_PATH, AWS_IOT_CA_PATH
MQTT_BROKER_URL, MQTT_USERNAME, MQTT_PASSWORD  # if MQTT_MODE=cloud
GOOGLE_CLIENT_ID, AUTH_GOOGLE_SECRET
WIFI_ENCRYPTION_KEY                    # 64-hex; WiFiConfig passwords + TTN API keys (gcm:v1 AES-GCM, utils/encryption.ts; legacy CBC values are re-encrypted at start-up)
CANONICAL_HOSTS                        # optional host list for the FORCE_HTTPS redirect (otherwise the Host header is used only if well-formed)
CONTROLLER_MQTT_SUBSCRIBE, CONTROLLER_COMMANDS_ENABLED  # 4G controllers ('true' to enable); reported as booleans by GET /api/health and /api/controllers
GROUND_REQUIRE_REGISTERED_SITES        # drop unregistered Ground Monitoring sites (default true in production)
REFRESH_COOKIE_SAMESITE, COOKIE_SECURE, REFRESH_REUSE_GRACE_MS  # refresh cookie
REDIS_URL                              # optional; unset = in-memory (local dev needs no Redis)
GROUND_STATUS_SAVE_DEBOUNCE_MS          # min ms between status-triggered ground history writes (default 30000, 0 = off)
GROUND_CALIBRATION_AUTO_RESTORE, GROUND_CALIBRATION_RESTORE_COOLDOWN_MS, GROUND_CALIBRATION_RESTORE_GRACE_MS  # push saved calibration back to controllers (auto-restore enabled by default in production only (`NODE_ENV=production`), disabled elsewhere unless set to 'true'; 300000, 600000)
TOTP_ENCRYPTION_KEY                    # optional 64-hex key for 2FA secrets at rest (enc:v1 AES-GCM, utils/totpSecret.ts); unset = derived from WIFI_ENCRYPTION_KEY
ACTIVITY_LOG_RETENTION_DAYS, CONTROLLER_COMMAND_RETENTION_DAYS, VALVE_COMMAND_RETENTION_DAYS, DEVICE_COMMAND_RETENTION_DAYS, ALARM_RETENTION_DAYS, GROUND_TELEMETRY_RETENTION_DAYS  # specs in utils/retention.ts (declareTtlIndex); see docs/device-data-retention.md
BROKER_PROVISIONER, EMQX_API_URL, EMQX_API_KEY, EMQX_API_SECRET
```

Owner-scoped inventory lists (`GET /api/devices`, `/api/network-devices`, `/api/ttn/applications`) return a plain array capped at 1000 per page (`ownerListParams`, `?page=&limit=`) with totals in `X-Total-Count` / `X-Page` / `X-Limit` (`setListHeaders`, `utils/queryParams.ts`). Use the same helpers for any new owner list.

Ground Monitoring sites are owned per customer (`models/GroundSite.ts`, `services/groundSiteAccess.ts`): non-admins only see, join, command and report on their own sites.

Ground calibration: MongoDB `GroundSensorCalibration` is the source of truth. It is never overwritten from telemetry. A registered site's record is found by `siteTopic` (`services/groundCalibrationStore.ts`). Any code that changes `GroundSite.owner` must call `adoptSiteCalibration()`.

**Frontend (`.env.local`):**
```
NEXT_PUBLIC_API_URL       # Backend base URL (proxied via vercel.json in production)
NEXT_PUBLIC_GOOGLE_CLIENT_ID
NEXT_PUBLIC_SITE_URL
ALLOW_LOCALHOST_API_FALLBACK  # 'true' only for local/isolated test builds
```

**Important:** `AUTH_GOOGLE_SECRET` must never appear in frontend env files.

**Build check:** `next build` fails unless `NEXT_PUBLIC_API_URL` is an absolute http(s) URL (`assertProductionApiUrl` in `next.config.js`). Set it for Vercel Production and Preview. Local or isolated builds pass `ALLOW_LOCALHOST_API_FALLBACK=true` instead. Only `src/lib/config.ts` holds the `http://localhost:5000` fallback.

---

## Large files

- Never read `frontend/public/ground-monitoring/index.html` whole. Search it (Grep), or read only the line ranges you need (Read with `offset`/`limit`).

## Naming / branding

- Never use "Waarta" or "Waarta Widyut" anywhere: code, docs, schemas, MQTT topics, UI text or reports. Brand everything as **SpaceIoT** / **Space Automation SCADA**.
- Topic and identifier prefixes are `spaceiot/...`. Future PLC gateway examples use `spaceiot/plc/...` topics and the tag-map format id `spaceiot-plc-tags-v1`.

---

## Deployment

- **Frontend** → Vercel. Root directory in Vercel dashboard must be `frontend`. API calls proxied via `frontend/vercel.json` rewrites.
- **Backend** → Railway. Config in `backend/railway.json`.
- **Domains:** `iot.spaceautotech.com` (frontend), `api.spaceautotech.com` (backend)

WSL2 builds are slow (~5+ minutes) due to disk I/O. Google Fonts may fail in offline/WSL environments — builds still succeed.

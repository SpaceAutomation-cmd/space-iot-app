# SpaceIoT (`space-iot-app`): Full Project Audit

| | |
|---|---|
| **Audit date** | 2026-12-12 |
| **Commit audited** | `45f71c7` (branch `main`, clean working tree) |
| **Scope** | `backend/`, `frontend/`, `esp32/`, `firmware/`, `docs/`, deployment config |
| **Method** | Read-only review of the source, plus read-only checks I ran (see §8.4). No source, config, `.env` or firmware file was changed. |
| **Secrets** | None are reproduced here. Config values in `firmware/.../config.example.h` and `.env.example` are named, never quoted. |

---

## 1. Executive summary and overall health score

### Overall health score: **52 / 100**. Not ready for commercial go-live.

The platform has a better security foundation than most IoT projects at this stage. There are typed JWTs with rotation, a default-deny MQTT ACL with per-controller credentials, ownership-checked Socket.IO rooms, page/module RBAC enforced on the API, audit-log redaction, and a careful 4G controller command lifecycle (PENDING → SENT → ACKNOWLEDGED → CONFIRMED / TIMEOUT, interlocks, no replay). The frontend builds cleanly, and both TypeScript and ESLint pass with zero errors.

Physical-process safety and production operations are the weak points:

1. **Valve auto-off exists only as an in-memory `setTimeout`** on the API server. The manifold firmware ignores `duration`. Any restart or deploy while a timed valve is ON leaves it ON indefinitely (CRITICAL).
2. **The Ground Monitoring module runs on a public, unauthenticated MQTT broker** (`broker.emqx.io`). It sends calibration, restart and OTA traffic from a static page that anyone can open without logging in (CRITICAL).
3. **Valve state is shown as the commanded value before the field device confirms it.** Failed ACKs (`success:false`) are recorded as ACKNOWLEDGED (HIGH).
4. **Most legacy ESP32 firmware cannot connect to the backend's default-deny broker.** Even with the anonymous-telemetry switch on, it can never receive valve commands (HIGH).
5. **The platform runs as a single instance.** Heartbeats, pairing codes, rate limits, controller live state, Socket.IO rooms and the embedded MQTT broker are all in process memory (HIGH).
6. **Session tokens are long-lived (7-day access, 30-day refresh) and kept in `localStorage`, and the app origin has no Content-Security-Policy.** The same origin also runs third-party script from a CDN and a JSONP endpoint (HIGH).

### Issue counts (register in §5)

| Severity | Count |
|---|---|
| CRITICAL | 2 |
| HIGH | 12 |
| MEDIUM | 19 |
| LOW | 14 |
| INFO | 6 |
| **Total** | **53** |

### Score breakdown

| Area | Weight | Score | Rationale |
|---|---|---|---|
| Security (auth, RBAC, web) | 20 | 11 | Good foundations: token-type separation, refresh rotation, requirePage/requireModule, MQTT ACL, redaction. Lost points: localStorage tokens with no CSP, TTN cross-tenant race, plaintext TOTP secret, SMS OTP in logs, vulnerable dependencies. |
| SCADA control safety | 20 | 7 | The 4G controller path is solid. The manifold/valve path is not: in-memory auto-off, optimistic state, ACK success ignored, fail-safe off by default, interlocks enforced only on the server. |
| MQTT / firmware | 15 | 7 | Good: per-controller identity, TLS to EC200U, watchdog, backoff with jitter. Bad: public broker for Ground Monitoring, `setInsecure()` TLS, anonymous legacy firmware, no LWT on 4G. |
| Backend / API quality | 10 | 7 | Consistent validation helpers, regex escaping, pagination caps. Missing a global error handler; some `error.message` leaks. |
| Database / scale | 10 | 5 | TTL on telemetry, uplinks and OTPs. No retention on audit or command collections, unbounded embedded arrays, duplicate indexes, no tenant model. |
| Frontend | 10 | 7.5 | Real data with honest empty states, centralized apiFetch/socket. About 3,700 lines of dead components and some unit inconsistencies. |
| Reliability / DevOps | 10 | 4 | Single instance only, health check always returns 200, incomplete shutdown, no backups/DR, Node version not pinned (crashes on Node ≥ 25). |
| Tests / code health | 5 | 3.5 | 314/314 frontend tests pass. 22 backend test files crash at load on Node 26 (environment), so their tests did not run. Lint and tsc are clean. |
| **Total** | **100** | **52** | |

---

## 2. Verified system architecture

Verified against `backend/src/server.ts`, the route files, `services/*`, `frontend/src/lib/*`, the firmware sources and the deployment configs.

```mermaid
flowchart LR
  subgraph Browser["Browser (Next.js 14 app, Vercel)"]
    UI["Pages / Redux slices"]
    AF["lib/apiFetch.ts<br/>Bearer token from localStorage"]
    SK["lib/socket.ts<br/>createAuthenticatedSocket"]
    GM["public/ground-monitoring/index.html<br/>(static, same-origin iframe)"]
  end

  subgraph API["Backend (Express + Socket.IO, Railway, SINGLE INSTANCE)"]
    MW["auth → requirePage / requireModule → role guards"]
    CTL["controllers/*"]
    CS["services/controllerService<br/>(live maps, 2 s tick, alarms, interlocks)"]
    MH["server.ts handleMqttMessage<br/>(devices/, manifolds/, gsm/)"]
    TMR["In-memory timers:<br/>heartbeat 15 s · valve expiry 60 s · TTN sync 5 min<br/>valve auto-off setTimeout"]
    AED["Embedded Aedes broker (MQTT_MODE=local)<br/>ACL: mqttAcl.ts · TLS listener optional"]
  end

  DB[("MongoDB<br/>Users, Devices, NetworkDevice(controllers),<br/>Telemetry (TTL), Commands, Alarms, Logs")]
  EXT["External broker<br/>(MQTT_MODE=cloud / aws)"]
  HMQ["HiveMQ Cloud (GSM service)"]
  TTN["The Things Network<br/>(REST + MQTT + webhooks)"]
  PUB["broker.emqx.io<br/>(PUBLIC, no auth)"]
  GS["Google Apps Script (JSONP)"]

  subgraph Field["Field devices"]
    C4G["4G IO controller<br/>ESP32 + EC200U (TLS, per-device creds)"]
    ESP["Legacy ESP32 / manifold firmware<br/>(mostly anonymous MQTT)"]
    GWM["Groundwater monitor firmware<br/>(not in this repo)"]
  end

  UI --> AF -->|HTTPS /api via vercel.json rewrite| MW --> CTL --> DB
  SK <-->|Socket.IO rooms| API
  CTL --> CS --> AED
  AED --> MH --> DB
  MH -->|io.to(room).emit| SK
  C4G -->|HTTPS bootstrap| CTL
  C4G <-->|controllers/ID/state·ack·cmd| AED
  ESP <-->|devices/·manifolds/| AED
  API <--> EXT
  API <--> HMQ
  API <--> TTN
  GM <-->|wss, cmd + OTA + data| PUB
  GWM <--> PUB
  GM --> GS
```

### 2.1 Folder map (tracked files)

| Path | Contents |
|---|---|
| `backend/src/server.ts` | Entry point (1,021 lines): Express, Socket.IO, MQTT setup for three modes, MQTT message handler, timers, shutdown |
| `backend/src/routes/` (22) | Routers; device-facing ones are mounted before CORS |
| `backend/src/controllers/` (22) | Handlers. Largest: `ttnController` (1,721), `valveController` (1,300), `authController` (1,261), `controllerDeviceController` (1,139) |
| `backend/src/services/` (21 + reports/) | 4G controller stack (`controllerService`, `controllerProtocol`, `controllerPresence`, `controllerAlarmEngine`, `controllerInterlocks`), `mqttAcl`, `mqttTlsListener`, TTN, GSM, AWS IoT, email, provisioning |
| `backend/src/models/` (34) | Mongoose schemas plus shared permission/ticket workflow modules |
| `backend/src/middleware/` (9) | `auth`, `authorize`, `pagePermission`, `modulePermission`, `controllerAccess`, `deviceAuth`, `socketAuth`, `rateLimiter`, `securityHeaders` |
| `backend/src/__tests__/` (30) | node:test suites with in-memory models |
| `backend/dist/` (9, **tracked**) | Stale compiled output; includes `routes/dashboardRoutes.js`, which has no source |
| `frontend/src/app/` | 33 routes (App Router) |
| `frontend/src/components/` | UI, console widgets, controllers, fleet, hero3d, network-devices |
| `frontend/src/store/slices/` (10) | auth, devices, network devices, TTN, config, manifolds, console, controllers, dashboard, … |
| `frontend/public/ground-monitoring/index.html` | 1,521-line self-contained dashboard (public MQTT, Google Sheets, OTA) |
| `frontend/tests/` (20) | Static/contract tests plus a DOM-less component harness |
| `esp32/` | 5 legacy sketches (`device`, `dynamic_wifi_device`, `esp32_wifi_device`, `manifold_controller`, `scada_device`) |
| `firmware/spaceiot_4g_io_controller/` | Production 4G IO controller firmware plus `config.example.h` (not modified) |
| `docs/` | Architecture, API reference, deployment, 4G controllers, retention |
| `.superpowers/brainstorm/…` | Tool artifacts committed to the repo |

### 2.2 Verified tech stack

| Layer | Verified versions (package.json) |
|---|---|
| Backend | Node `>=18` (unpinned), Express 4.21, Mongoose 7.8, Socket.IO 4.8, Aedes 0.51, mqtt.js 4.3, aws-iot-device-sdk-v2, jsonwebtoken 9, speakeasy, helmet 8, express-rate-limit 8, zod 4, xlsx 0.18.5 |
| Frontend | Next 14.2.21, React 18.3.1, Redux Toolkit 2.6, socket.io-client 4.8, Recharts, React-Leaflet, three / R3F / drei, framer-motion, gsap |
| Firmware | Arduino ESP32 core (`esp_task_wdt`), Quectel EC200U AT-command MQTT/HTTPS, PubSubClient (legacy) |
| Hosting | Vercel (frontend, `iad1`), Railway (backend, `railway.json`), MongoDB (external) |

### 2.3 Circular dependencies and duplication

- No circular import was found in the paths reviewed. `server.ts` passes `io` and MQTT clients by dependency injection (`app.set('io')`, `controllerService.init`).
- Intentional duplication: `models/modulePermissions.ts` ↔ `frontend/src/lib/modulePermissions.ts` and `models/ticketWorkflow.ts` ↔ `lib/ticketWorkflow.ts` are kept text-identical by tests. This is acceptable, but a shared package would remove the drift risk.
- Accidental duplication: the MQTT topic subscription lists are repeated four times in `server.ts` (`:458-465`, `:497-506`, `:576-580`, plus the publish filter at `:641`). Device lookup by topic, then regex, then `_id` is repeated in three places (`:171-192`, `:219-261`, `:678-689`).

### 2.4 Feature matrix

| Feature | Status | Evidence |
|---|---|---|
| Email/password login, lockout, refresh rotation, logout revocation | Implemented | `authController.ts:241-360`, `:863-914`, `:1234-1250` |
| Google SSO + onboarding | Implemented | `authController.ts:379-465` |
| TOTP 2FA + backup codes | Implemented (secret stored in plaintext) | `authController.ts:927-1128`, `User.ts:305-307` |
| Email OTP verification | Implemented | `authController.ts:618-760` |
| **SMS / phone OTP** | **Mocked**: logs the code, sends nothing | `emailService.ts:180-186` |
| RBAC roles + custom roles + page/module permissions | Implemented | `middleware/pagePermission.ts`, `modulePermission.ts`, `roleController.ts` |
| 4G controller registration, zero-touch bootstrap, Plug & Approve | Implemented | `controllerRoutes.ts`, `bootstrapRoutes.ts`, `pendingInboxController.ts` |
| 4G controller commands + ACK + confirm + timeout + interlocks | Implemented | `controllerService.ts:844-950` |
| 4G controller alarms (AI thresholds) + e-mail | Implemented | `controllerAlarmEngine.ts`, `controllerAlarmRules.ts` |
| 4G channel scaling (inMin/inMax → outMin/outMax, units) | Implemented | `NetworkDevice.ts:177-190` |
| Controller reports (CSV/XLSX/PDF) | Implemented | `services/reports/*` |
| Hierarchy (project / plant / site) | Implemented | `hierarchyRoutes.ts` |
| Manifold / valve manual commands | Partial: no confirmed state, auto-off is not durable | `valveController.ts:561-681` |
| **Valve schedules / AUTO mode** | **Missing** (explicitly disabled) | `valveController.ts:8-14` (`VALVE_AUTOMATION_ENABLED = false`) |
| Legacy ESP32 telemetry + DeviceData historian | Partial: TTL exists, but firmware cannot authenticate (§3.4) | `server.ts:202-326`, `DeviceData.ts` |
| TTN / LoRaWAN apps, devices, uplinks, downlinks, webhooks (HMAC) | Implemented (cross-tenant race) | `ttnController.ts`, `ttnWebhookRoutes.ts` |
| GSM devices (HiveMQ) | Partial: no payload validation; calibration publish is dead code | `gsmMqttService.ts:234-250` |
| Ground Monitoring | Implemented outside the platform (public broker, no backend) | `public/ground-monitoring/index.html` |
| Tickets workflow | Implemented | `ticketController.ts`, `ticketWorkflow.ts` |
| Console dashboards (widgets) | Implemented | `consoleDashboardController.ts` |
| Documents library | Missing (honest placeholder) | `frontend/src/app/documents/page.tsx:3-10` |
| SLD / Command-area map | Missing (redirect stubs) | `app/sld/page.tsx`, `app/command-area-map/page.tsx` |
| Pumps / flow / tank / battery KPIs | Missing (no backend source) | `app/dashboard/page.tsx` header comment |
| Multi-organization tenancy | Missing (owner = user) | `Project.ts:26` (`organization` is free text) |
| Horizontal scaling | Missing (single instance by design) | `server.ts:841-881` |

---

## 3. Module-by-module findings

### 3.1 Frontend (`frontend/`)

**Strengths (verified)**
- All authenticated calls go through `apiFetch()`, which handles single-flight refresh, one retry and logout on a refused refresh (`lib/apiFetch.ts:147-233`). Sockets go through `createAuthenticatedSocket()`. Both rules are enforced by `tests/sessionAuth.test.mjs` (passing).
- Screens show real data only, and missing data appears as "—" or "Unavailable" (e.g. `app/dashboard/page.tsx` header, `ControllerRegistry.tsx:5`).
- Placeholders are honest rather than fake (`app/documents/page.tsx:3-10`).
- Ticket document links are restricted to http(s) by the shared `isSafeDocumentUrl`.
- `next build` refuses a missing or relative `NEXT_PUBLIC_API_URL` (`next.config.js:12-30`).
- `npx tsc --noEmit`: 0 errors. `next lint`: no warnings or errors.

**Findings**
- **Session storage and CSP (HIGH, SEC-01).** Access and refresh tokens and the user record live in `localStorage` (`lib/apiFetch.ts:48`, `:92-96`). The app sets no Content-Security-Policy; `next.config.js:61-110` and `vercel.json` set only nosniff, referrer, XFO and COOP headers. One XSS gives 30 days of account takeover.
- **Ground Monitoring iframe (HIGH, GM-02).** The iframe has the same origin as the app and no `sandbox` attribute (`app/scada/ground-monitoring/page.tsx:45-51`). The embedded page loads `paho-mqtt` from cdnjs without SRI (`public/ground-monitoring/index.html:3`) and runs JSONP script from a Google Apps Script deployment (`:663`, `:1110`). That third-party code runs with full access to the app's `localStorage` tokens.
- **Page is public (CRITICAL, part of GM-01).** `RoleGuard` protects only the React wrapper. `/ground-monitoring/index.html` is a static asset served to anyone.
- **Dead code (LOW, CODE-01).** Never-imported components total about 3,700 lines: `Manifold3DViewer.tsx` (615), `ModernDeviceCard.tsx` (1,065), `Dashboard.tsx` (504), `LoRaWANDevicePanel.tsx` (656), `ManifoldDiagram.tsx` (318), `AnimatedBackground.tsx` (136), `WidgetContent.tsx` (95), `ui/animated-element.tsx`, `ui/input.tsx`, `ui/progress.tsx`, `ui/tabs.tsx`. The `mqtt` dependency is never imported in `frontend/src`.
- **Unit inconsistency (MEDIUM, DATA-01).** Pressure is labelled "bar" on the device page (`app/devices/[id]/page.tsx:421`) but "PSI" in `Manifold3DViewer.tsx:577` (dead code, but it will mislead anyone who revives it).
- **Large page components.** `manifolds/[id]/page.tsx` (3,339 lines), `admin/page.tsx` (2,911), `ttn/page.tsx` (2,408) and `devices/page.tsx` (2,022) are hard to test and prone to broad re-renders. Split them into feature components and memoized selectors.
- **Mobile responsiveness.** Tailwind responsive classes are used throughout (e.g. `sm:`/`md:` in `ground-monitoring/page.tsx`). No device-level testing was possible in this read-only audit, so I record it as **not verified**.

### 3.2 Backend & API (`backend/`)

#### 3.2.1 Endpoint inventory

Guard legend: **A** = `auth` (JWT access token) · **P[x]** = `requirePage(API_PAGE_ACCESS.x)` · **M[x]** = `requireModule(x)` · **R[roles]** = `authorize` · **CR** = control role (`requireEquipmentControlRole` / `requireControlRole`) · **ER** = engineering role · **L** = rate-limited · **DEV** = device credential.

| Router (mount) | Method + path | Guards | Status / issues |
|---|---|---|---|
| `/api/health` | GET `/` | none (before CORS) | Always 200 even when DB/MQTT are down (OPS-04) |
| `/api/devices/register` | POST `/` | none + `registerLimiter` (5/10 min/IP) | Device-facing; pair codes held in memory (`deviceController.ts:13`) |
| `/api/ttn/webhook` | POST `/:applicationId/uplink·join·downlink/ack·sent·failed·queued` | HMAC webhook secret | OK |
| `/api/controllers/bootstrap` | POST `/` | IP + IMEI limiters, provisioning token | OK |
| `/api/auth` | POST `register·login·google·setup·send-otp·verify-otp·login-2fa` | `authLimiter` (15/15 min/IP) | Open registration and Google auto-provisioning (SEC-07); `verify-otp` `type` not whitelisted (SEC-13) |
| | POST `forgot-password·reset-password` | `strictAuthLimiter` (3/h) | OK |
| | POST `refresh` / `logout` | own limiters | OK (rotation, revocation) |
| | GET `me`; PUT `profile·password`; POST `send-phone-otp·verify-phone-otp·setup-2fa·verify-2fa·disable-2fa` | A (+L on phone OTP) | Phone OTP is mocked and logged (SEC-05); no limiter on 2FA setup/verify |
| `/api/admin` | GET `/config` | **none** | Public; creates a document on read (SEC-14) |
| | PATCH `/config` | A, R[super_admin] | OK |
| | GET/POST `/users`; PATCH `/users/:id/role·permissions·custom-role·profile·active`; DELETE `/users/:id`; GET `/stats` | A, R[admin] | OK |
| `/api/devices` | POST `pair/generate·claim`; GET `/`·`/:id`; POST `/`; PUT/DELETE `/:id`; GET `/:id/history`·`/:id/history/export` | A, P[devices] | Owner-scoped (`deviceController.ts:88`, `:422`, `:448`) |
| | POST `/:id/control` | A, P, CR | OK |
| `/api/device` | POST `/wifi`; GET `/wifi/list`; DELETE `/wifi/:deviceId`; POST `/wifi/:deviceId/rotate-key` | A only (no page guard) | Not covered by `requirePage` |
| | GET `/:deviceId/wifi` | DEV (`X-API-Key`) | OK |
| `/api/manifolds` | POST/GET `/`; GET `/device/:deviceId`·`/:id`·`/:id/status`·`/:id/config`; PUT/DELETE `/:id` | A, P[manifolds] | No role check on create/update/delete (operators can delete manifolds) |
| `/api/valves` | POST `/`; GET/PUT/DELETE `/:id`; GET `/:id/status·history·alarms`; GET `/manifold/:manifoldId` | A, P[valves] | No role check on create/update/delete |
| | POST `/:id/command` | A, P, CR, `valveCommandLimiter` (10/min/IP) | SCADA-01/02 |
| | PATCH `/:id/mode·alarm-config·timer`; POST/PUT/DELETE `/:id/schedules…` | A, P, CR | Schedules refused (automation disabled) |
| | POST `/:id/alarms/:alarmId/acknowledge·resolve` | A, P, alarm role | OK |
| `/api/components` | POST `/`; GET/PUT/DELETE `/:id`; POST/GET `/:id/maintenance`; GET `/manifold/:manifoldId` | A, P[components] | Ownership via manifold; 404 vs 403 allows existence probing (minor) |
| `/api/ttn` | ~30 endpoints: applications, sync, devices, uplinks, downlinks, logs, gateways, stats | A, P[ttn]; downlink + CR | Shared singleton client (SEC-03) |
| `/api/network-devices` | GET `/stats`·`/`·`/:id`; POST `/`; PUT/DELETE `/:id`; PATCH `/:id/status` | A, P[networkDevices] | Owner + visibility filter (`networkDeviceController.ts:210`) |
| `/api/tickets` | GET `/stats`·`/`·`/:id`; POST `/`; PATCH/DELETE `/:id`; POST `/:id/advance·reject·reopen·comments·documents·notes`; PATCH `/:id/assign` | A, P[tickets] | `loadVisibleTicket()` (IDOR fixed) |
| `/api/roles` | GET `/`·`/:slug` | A | Any user can read the role matrix (low) |
| | POST `/`; PATCH/DELETE `/:slug` | A, R[admin] | OK |
| `/api/teams` | GET `/`·`/:id` | **A only** | Exposes every member's name, e-mail, phone and department (SEC-06) |
| | POST/PATCH/DELETE, members add/remove | A, R[admin] | OK |
| `/api/activity-logs` | GET `/` | A, R[admin] | No retention (DB-01) |
| `/api/console/dashboards` | 11 endpoints (templates, CRUD, layout, duplicate, widgets) | `apiLimiter`, A, P[console] | The only router with a general API limiter |
| `/api/controllers` | GET `/`·`/catalog`·`/projects`·`/activity`·`/alarms`; GET `/:id`·`/:id/commands`·`/:id/telemetry` | A, M[scada.controllers], ownership | OK |
| | POST `/bulk-import`; GET `/pending`; POST `/pending/:id/approve·reject` | A, M[scada.provisioning], ER, L | OK |
| | POST `/`; PATCH `/:id`; PUT `/:id/channels`; POST `/:id/commands`; POST `/alarms/:alarmId/acknowledge·resolve`; POST `/:id/credentials/rotate` | A, M, CR, L | OK |
| | PUT `/:id/interlocks`; POST `/:id/arm-·reset-·revoke-provisioning`; DELETE `/:id` | A, M, ER/admin, L | OK |
| `/api/hierarchy` | GET `/tree`; CRUD `/projects`·`/plants`·`/sites` | A, read/write module guards, manager role, L | OK |
| `/api/reports` | GET `/controllers/:type` | A, M[reports.controllers], `reportLimiter` | OK |
| `/api/board-profiles` | GET `/`·`/:id`; POST/PATCH/DELETE, POST `/:id/clone` | A, module guards, ER, L | OK |
| `/api/provisioning-tokens` | GET `/`; POST `/`; POST `/:id/revoke` | A, M[scada.provisioning], ER, L | OK |
| `/api/debug/*` | GET `devices`, `db-status` | **none** when `NODE_ENV !== 'production'` | Lists every device and collection count (SEC-15) |

#### 3.2.2 Input validation and error handling
- Query parameters are sanitized centrally (`utils/queryParams.ts:12-51`: regex escaping, type checks, page caps). No `Object.assign(doc, req.body)` or `create(req.body)` mass assignment was found in `src/`.
- No global Express error middleware and no `unhandledRejection` / `uncaughtException` handler exist anywhere in `src/` (OPS-07). Malformed JSON falls through to Express's default handler.
- Some 500 responses echo internal error text, e.g. `valveController.ts:678` (`message: error.message`) (SEC-12).
- Valve `duration` is not validated: no type, range or maximum check (`valveController.ts:563`, `:624-626`, `:632-656`). Negative values, `NaN` or values over about 24.8 days (the `setTimeout` limit) give undefined behaviour; the overflow case fires immediately (SCADA-05).

#### 3.2.3 Race conditions and memory
- **TTN singleton (HIGH, SEC-03).** `ttnService` keeps one mutable `config` (`ttnService.ts:115-121`). It is re-initialized per request (`ttnController.ts:90`, `:195`, `:296` and four more) and by the 5-minute sync loop (`server.ts:920`), and every call then `await`s. Two tenants calling at the same time, or a request during a sync, can run against another tenant's application and API key.
- `deviceHeartbeats` (`server.ts:143`) accepts a key for every `devices/`, `gsm/` and `manifolds/` topic segment (`:164`). Entries are only removed for devices that time out, so the map is bounded by real topics but holds non-device keys too.
- The setup lock (`authController.ts:488+`) and controller per-ID queues (`controllerService.ts:186`) handle the races that matter there.

#### 3.2.4 Rate limiting
- Login, refresh, OTP, register, bootstrap, valve and controller actions are limited. General API routes are not, apart from console dashboards (`consoleDashboardRoutes.ts:21`) (SEC-10).
- All limiters use the default in-memory store (`rateLimiter.ts`, no `store:` option), so they reset on restart and are not shared across replicas.
- `valveCommandLimiter` is keyed per IP (`rateLimiter.ts:232-243`), not per user or per valve, so field crews behind one NAT share a single budget.

### 3.3 Database / MongoDB (`backend/src/models/`)

| Collection | Key indexes (verified) | Retention | Issues |
|---|---|---|---|
| `users` | unique email (`User.ts:188`), unique googleId (`:206`) | — | Embedded `refreshTokens` capped at 5 (`authController.ts:102-112`, good). `twoFactorSecret` in plaintext, not `select:false` (`User.ts:305-307`) |
| `devicedatas` | `{deviceId:1,timestamp:-1}`, TTL 90 d default (`DeviceData.ts:32`, `:61`) | Yes | Written on every MQTT data message. `pressure` silently falls back to `temperature` (`server.ts:267`) |
| `controllertelemetries` | `{device,ts:-1}`, TTL 30 d (`ControllerTelemetry.ts:36-37`) | Yes | Good: sampled by change or interval |
| `ttnuplinks` / `ttndownlinks` | TTL 30 d (`TTNUplink.ts:152`, `TTNDownlink.ts:102`) | Yes | OK |
| `otps` | TTL on `expiresAt` (`OTP.ts:34`) | Yes | OK |
| `pendingcontrollers` | TTL on `lastSeenAt` (`PendingController.ts:82`) | Yes | OK |
| `activitylogs` | timestamp, user, module (`ActivityLog.ts:37-39`) | **None** | Grows without bound; presence and denial events add volume |
| `valvecommands` | `{status,expiresAt}`, `{manifoldId,status}`, `{valveId,createdAt}` (`ValveCommand.ts:121-123`) | **None** | Unbounded |
| `controllercommands` | 4 indexes incl. unique `{device,clientRequestId}` (`ControllerCommand.ts:82-85`) | **None** | Unbounded |
| `alarms` | unique partial on open fingerprint (`Alarm.ts:110-113`) | **None** | Unbounded (closed episodes kept forever) |
| `valves` | unique `{manifoldId,valveNumber}` (`Valve.ts:334`) | — | Embedded `alarms[]` (`:203`) and `schedules[]` (`:288`) are unbounded |
| `components` | 3 indexes | — | Embedded `maintenance.history[]` is unbounded (`Component.ts:173`) |
| `networkdevices` | 13 indexes incl. partial-unique controllerId / assetId / IMEI / MAC (`NetworkDevice.ts:400-429`) | — | Well designed |

**Duplicate indexes (LOW, DB-03).** A field-level `unique:true` and an explicit `schema.index()` on the same key create redundant index declarations and Mongoose warnings:
`Device.mqttTopic` (`Device.ts:55` + `:96`), `Manifold.manifoldId` (`Manifold.ts:58` + `:187`), `Valve.valveId` (`Valve.ts:94` + `:335`), `WiFiConfig.deviceId` (`WiFiConfig.ts:24-26` + `:80`), `WiFiConfig.apiKey` (`:40-43` + `:81`).

**Hot-path scans (MEDIUM, PERF-01).**
- When a `devices/<id>/…` message does not match `mqttTopic` exactly, the handler runs a case-insensitive unanchored-prefix regex (`server.ts:179`, `:234`), which cannot use the index efficiently.
- When nothing matches, `Device.find({}, 'mqttTopic')` loads every device and logs every topic (`server.ts:199-200`). That is a full collection scan per unknown message, plus an information leak into logs.
- Each data message also does a `Manifold.findOne` and a `NetworkDevice.findOneAndUpdate` (`server.ts:295`, `:305`).

**Multi-organization isolation (MEDIUM, ARCH-01).** Every resource is scoped to one `owner` user (`Device.ts:48`, `Manifold.ts:77`, `NetworkDevice.ts:336`, `Alarm.ts:69`). There is no organization or tenant entity; `Project.organization` is free text (`Project.ts:26`). Teams (`Team.ts`) do not grant access to assets. An enterprise customer with several engineers cannot share a fleet without sharing one login. Controller visibility filters (`controllerVisibilityFilter`) partly address this for controllers only.

**Scalability projection**

| Fleet size | Telemetry write rate (assumptions) | Expected bottleneck |
|---|---|---|
| 100 devices | Legacy ESP32 at 1 msg/5 s ≈ 20 writes/s plus 2–3 extra queries each | Fine on a single instance and M10-class Mongo |
| 1,000 devices | ≈ 200 msgs/s → about 800 DB ops/s from the MQTT handler alone; Socket.IO fan-out; `auth` does a `User.findOne` per HTTP request (`auth.ts:57`) | Node event loop on one instance; ActivityLog and command collections growing; embedded Aedes CPU |
| 10,000+ devices | ≈ 2,000 msgs/s | Not achievable on the current architecture: needs an external clustered broker, a stateless API with a Redis adapter and shared limiter store, telemetry batching or a time-series collection, and sharded or time-series historian storage |

### 3.4 MQTT, 4G IoT and firmware

**Broker setup (verified)**
- `MQTT_MODE=local` runs an embedded Aedes broker with ACL (`server.ts:543-567`). Default policy is deny anonymous (`mqttAcl.ts:214-216`).
- The plaintext listener binds to `127.0.0.1` unless `MQTT_BIND_HOST` is set (`mqttBrokerPolicy.ts:19-20`). An optional TLS listener exists for controllers (`mqttTlsListener.ts`).
- The internal publisher uses per-process random credentials (`server.ts:72-74`).
- `cloud` and `aws` modes delegate authentication and ACL to the external broker. The repo cannot verify those broker ACLs.
- In the `EADDRINUSE` fallback, the backend connects to whatever broker holds port 1883 without credentials (`server.ts:582-586`).

**ACL topic model (verified, `mqttAcl.ts:90-140`)**
- A controller may publish only `controllers/<id>/state|ack` and subscribe only `controllers/<id>/cmd`.
- A device (ObjectId identity + apiKey) may publish its own `devices/<id>/data|online|status` and `manifolds/<m>/status|online|ack` for the manifolds it drives, and subscribe only its own command topics.
- Anonymous clients can never subscribe (`:128-129`).

**Firmware ↔ backend consistency**

| Firmware | Auth | TLS | LWT | Compatible with default backend? |
|---|---|---|---|---|
| `firmware/spaceiot_4g_io_controller` | CTRL_ID / per-device password (`.ino:648`) | Yes, CA-verified, `seclevel 1` (`.ino:623-631`); HTTPS bootstrap with CA (`:526-535`) | **No** (no `QMTCFG="will"`) | Yes |
| `esp32/scada_device.ino` | deviceId + apiKey fallback (`:452-454`) | **`setInsecure()`, no certificate validation** (`:289`, `:447`) | Yes, retained `false` (`:460-465`) | Yes, but MITM-able (FW-02) |
| `esp32/manifold_controller.ino` | **None**: `connect(clientId)` only (`:242`) | No (port 1883) | No | **No**: refused by default; even in telemetry-only mode it cannot subscribe to `manifolds/<id>/command` (FW-01) |
| `esp32/device.ino`, `dynamic_wifi_device.ino`, `esp32_wifi_device.ino` | Empty `MQTT_USER` / `MQTT_PASSWORD` (`device.ino:361-362`, `dynamic_wifi_device.ino:45-46`) | No | `device.ino` yes | **No** (anonymous) |
| Groundwater monitor (Ground Monitoring) | **None** (public broker) | wss to public broker | Status topics only, if the firmware sets them | Not integrated with the backend at all; firmware is not in this repo |

**QoS, retained messages, offline detection**
- 4G commands use QoS 0 with a clean session and no retain, so they are never replayed after reconnect (`server.ts:859-870`, `.ino:30`, `:638`). Commands that do not complete within `COMMAND_TIMEOUT_MS` become TIMEOUT. This is safe by design (INFO).
- Legacy valve commands are published with mqtt.js defaults (QoS 0), and the publish result is ignored (`valveController.ts:67-73`).
- Offline detection for legacy devices uses the in-memory `deviceHeartbeats` with a 90 s timeout checked every 15 s (`server.ts:671-701`). After a restart, devices that are "online" in the DB and then go silent are **never** marked offline, because the map starts empty (OPS-05).
- 4G presence uses broker session events (local mode) plus a telemetry timeout. In cloud/aws modes, the missing LWT means offline is detected only by the telemetry timeout (FW-04).

**Payload validation**
- 4G: strict protocol parsing (`controllerProtocol.ts`), channel and range checks in firmware.
- Legacy: `JSON.parse` with defaults and no schema (`server.ts:204-215`). GSM: arbitrary JSON is stored to `gsm.location` and re-emitted (`server.ts:341-350`).
- Manifold ACKs: `{commandId}` is parsed and marked ACKNOWLEDGED regardless of the firmware's `success` flag (`server.ts:414-423`; firmware sends `success`, `manifold_controller.ino:454`). The command is not checked against the publishing manifold (SCADA-03, MQTT-02).

**Units and scaling**
- `scada_device.ino:522` hard-codes `pressureBar = adc/4095 × 10`: linear 0–10 bar with no zero offset, no calibration and no 4–20 mA handling.
- The backend stores `pressure = data.pressure ?? temperature` (`server.ts:267`). A device that sends only temperature therefore writes temperature into the pressure historian (DATA-01).
- The UI labels pressure "bar" (`devices/[id]/page.tsx:421`) and, in dead code, "PSI" (`Manifold3DViewer.tsx:577`).
- 4G controllers report raw volts (`ai_v`). Engineering scaling is configured per channel on the server (`NetworkDevice.ts:177-190`, `controllerAlarmRules.ts:43`), which is good.
- Ground Monitoring uses probe volts 0.5–2.5 V (`index.html:668`). Its conversion lives in an unversioned static page and firmware that is not in this repo, so it cannot be audited end to end.

**Firmware robustness (4G)**
- Present: task watchdog (`.ino:718-723`), exponential backoff with jitter (`:692-695`), outputs OFF at boot (`:705`), duplicate command ID protection, secrets kept out of the UART.
- **The fail-safe is off by default.** `FAILSAFE_AFTER_S` is `0` in `config.example.h:77`, so outputs stay latched on link loss (FW-03).

### 3.5 SCADA functionality and command lifecycle

#### 3.5.1 4G controller (DO/AO) path: sound

`UI → POST /api/controllers/:id/commands` (A + M[scada.controllers] + ownership + CR + 20/min/user, `controllerRoutes.ts:64`)
→ `controllerService.issueCommand` with a per-controller serial queue and interlock check; any lookup error **blocks** the command (`controllerService.ts:866-890`, `:952-963`)
→ `ControllerCommand` PENDING → publish QoS 0 → SENT, or FAILED `broker_disconnected` / `publish_failed` (`:910-940`)
→ firmware validates the ID, channel and range, applies once, and publishes an ACK (`.ino:22-29`)
→ `ingestAck` sets ACKNOWLEDGED, or REJECTED with a code (`:430-455`)
→ the next state telemetry that matches the requested value sets CONFIRMED with `observedValue` (`:473-488`)
→ the 2 s tick sets TIMEOUT for expired commands (`:580-585`)
→ Socket.IO room events update the dashboard.

Failure points:
- (a) The backend restarts between PENDING and SENT. The command is stuck until it expires, then becomes TIMEOUT. Acceptable.
- (b) Interlocks are enforced only on the server. The firmware applies any well-formed, in-range command from its topic (SCADA-04).
- (c) Link loss with the fail-safe disabled leaves outputs latched (FW-03).
- (d) Single instance (OPS-01).

#### 3.5.2 Manifold / valve path: unsafe for unattended operation

`UI → POST /api/valves/:id/command` (`valveRoutes.ts:33`)
→ ownership via manifold (`valveController.ts:585-596`)
→ `publishValveCommand` saves ValveCommand PENDING, emits `valveCommand` to the room, calls `mqttClient.publish` **without a callback**, and **marks SENT unconditionally** (`:35-73`)
→ **`valve.operationalData.currentStatus = action` is set before any ACK** (`:622`)
→ if ON with a duration, **an in-process `setTimeout` sends OFF later** (`:632-656`)
→ firmware receives the command (only if it could authenticate, see FW-01), drives the relay and ACKs with `success` (`manifold_controller.ino:293-304`, `:449-456`)
→ backend sets ACKNOWLEDGED **ignoring `success`** (`server.ts:414-423`)
→ the 60 s sweep sets PENDING/SENT older than `expiresAt` to EXPIRED, but **does not revert the valve's displayed state and does not notify the UI** (`ValveCommand.ts:152-166`, `server.ts:704-710`).

Failure points:

| # | Failure | Result |
|---|---|---|
| 1 | Backend restart or deploy during a timed ON | Valve **never turned OFF**: the manifold firmware has no `duration` logic (`manifold_controller.ino`, only `valveNumber`/`action` are used) (**SCADA-01, CRITICAL**) |
| 2 | Broker down or publish error | Command still shows SENT; valve shown in the commanded state |
| 3 | Device refuses or faults (`success:false`) | Shown ACKNOWLEDGED and the commanded state |
| 4 | Device offline | Command EXPIRED silently; UI still shows the commanded state |
| 5 | AUTO mode | Not implemented (`VALVE_AUTOMATION_ENABLED = false`) |

#### 3.5.3 DI/DO/AI/AO, alarms, trends, reports
- **DI/DO/AI/AO**: 4 DI, 4 DO, 2 AI, 2 AO (protocol v2, `.ino:19-23`, `config.example.h:17-35`). AI scaling and alarm limits (LL/L/H/HH) are configured per channel (`NetworkDevice.ts:177-190`).
- **Alarms**: the 4G alarm engine uses one open episode per fingerprint (`Alarm.ts:110`), ack/resolve guarded by role. Legacy valve alarms are embedded arrays deduplicated by message text (`server.ts:382-394`).
- **Trends**: 4G telemetry is kept 30 days (`controllerProtocol.ts:57`); legacy DeviceData 90 days by default.
- **Reports**: CSV/XLSX/PDF for controllers with `reportLimiter`. Reports for legacy devices and valves are limited to the device history export.

### 3.6 Authentication, authorization and cybersecurity

**Verified strengths**
- JWT type separation with distinct keys, `iss`/`aud`/`type`, HS256 pinned (`utils/tokens.ts:26-179`).
- Refresh rotation with hashed storage and a cap of 5 per user (`authController.ts:102-112`, `:897-914`). Logout revokes refresh tokens (`:1234-1250`). A password change or reset clears all refresh tokens (`:844`, `:1199`).
- Account lockout (`:268-300`); OTPs hashed, attempt-limited and TTL'd (`:683-722`, `OTP.ts:34`).
- Disabled and unverified users are refused on every request (`auth.ts:67-84`).
- Page and module permissions on the API fail closed (`pagePermission.ts:59-64`, `modulePermission.ts:57-62`).
- MQTT default deny. TTN webhook HMAC compared in constant time.
- Helmet with HSTS, frameguard and an API CSP (`securityHeaders.ts:17-47`). Explicit CORS allowlist shared with Socket.IO (`corsPolicy.ts`).
- Audit sanitization redacts secret-looking keys (`auditSanitize.ts:10-37`).

**Findings**
- **SEC-01 (HIGH):** 7-day access tokens (`tokens.ts:37-39`) cannot be revoked; logout revokes only refresh tokens. Tokens live in `localStorage` (`apiFetch.ts:48`, `:92-96`) and the app has no CSP.
- **SEC-02 / GM-02 (HIGH):** third-party script (CDN without SRI, Google JSONP) runs in the app origin (`ground-monitoring/index.html:3`, `:1110`).
- **SEC-03 (HIGH):** TTN singleton cross-tenant race (`ttnService.ts:115-121`).
- **SEC-04 (MEDIUM):** `twoFactorSecret` is stored in plaintext and not `select:false` (`User.ts:305-307`); it is removed only in `toJSON` (`:398`).
- **SEC-05 (HIGH):** SMS OTP is not implemented and **logs the OTP in plaintext** (`emailService.ts:185`). Anyone with log access can verify any phone number.
- **SEC-06 (MEDIUM):** any authenticated user can list every team with members' e-mail, phone and department (`teamRoutes.ts:10-11`, `teamController.ts:17-18`, `:33`).
- **SEC-07 (MEDIUM):** self-registration and Google sign-in are open to anyone (`authRoutes.ts:16-18`, `authController.ts:168-220`, `:379-445`). `setupSystem` sets the system to `single` mode (`authController.ts:581-582`), in which `canAccessPage` returns true for every user (`modulePermissions.ts:126`). Every self-registered stranger then sees every page (data is still owner-scoped, and control actions still need a control role).
- **SEC-08 (MEDIUM):** the super-admin identity is a hard-coded e-mail address (`User.ts:182`, `:350`; `authController.ts:86-99`). Whoever controls that mailbox controls the platform, and changing it needs a code deploy.
- **SEC-09 (MEDIUM):** TOTP codes can be replayed within their window. There is no per-challenge attempt counter (`authController.ts:1102-1124`); only the IP limiter (15/15 min) applies.
- **SEC-10 (MEDIUM):** general API rate limiting is missing; limiter stores are in memory.
- **SEC-11 (MEDIUM):** Socket.IO authenticates only at handshake (`socketAuth.ts:13-24`). A user who is disabled, or whose ownership changes after joining, keeps receiving room events until disconnect.
- **SEC-12 (LOW):** `error.message` is returned in 500 responses (`valveController.ts:678` and similar).
- **SEC-13 (LOW):** `verifyOTP` passes the request `type` into the query without whitelisting (`authController.ts:685-698`).
- **SEC-14 (LOW):** `GET /api/admin/config` is public and creates a document on read (`adminRoutes.ts:21`, `adminController.ts:657-658`).
- **SEC-15 (LOW):** debug endpoints are unauthenticated whenever `NODE_ENV !== 'production'` (`server.ts:745-775`). A mis-set staging environment leaks the whole device list.
- **NoSQL injection:** request bodies reach filters only after type checks in the reviewed paths (`queryText`, string checks). Mongoose `sanitizeFilter` is not enabled; enabling it would be defence in depth.
- **CSRF:** not applicable to the Bearer-header API (no auth cookies). It becomes relevant if tokens move to cookies (recommended with `SameSite=Strict` and CSRF tokens).
- **Dependencies (HIGH, DEP-01):** `npm audit --omit=dev` reports **backend 34 vulnerabilities (4 critical, 17 high)**, including `mongodb <7.8.0`, `proxy-addr`, `cross-spawn`, `ws`, `socket.io-parser`, `aedes ≤1.1.0`, `jws`, `nodemailer`, `zod`, and `xlsx` (prototype pollution / ReDoS, **no fix available**). It reports **frontend 13 vulnerabilities (2 critical)**, including `next ≤16.3.0-preview.10` (installed 14.2.21), `ws`, `socket.io-parser` and `lodash`. `xlsx` is used only to **generate** reports (`reportTable.ts`, `ttnController.ts`), with no `XLSX.read` of uploads found, which lowers exploitability.

### 3.7 Performance and reliability

- **OPS-01 Single instance (HIGH).** Process-local state includes:
  - `deviceHeartbeats` (`server.ts:143`) and `pairCodes` (`deviceController.ts:13`)
  - the controller live, unknown and queue maps (`controllerService.ts:184-186`)
  - rate-limit stores
  - denial-audit dedup (`modulePermission.ts:20`)
  - valve auto-off timers (`valveController.ts:633`)
  - Socket.IO rooms without an adapter
  - the embedded Aedes broker itself

  The code says so explicitly (`server.ts:841`, `:881`). Every deploy disconnects every MQTT device and socket and drops pending timers.
- **OPS-02 Node version (HIGH).** `engines: ">=18"` (`backend/package.json:22-24`) allows Node ≥ 25. There, `jsonwebtoken → jws/jwa → buffer-equal-constant-time` crashes at import because `SlowBuffer` no longer exists. This was reproduced under Node v26.15.0 (§8.4). A platform that picks "latest" would fail to start.
- **OPS-04 Health check (MEDIUM).** `/api/health` returns HTTP 200 with `database: 'disconnected'` (`routes/health.ts:15-31`). Railway's `healthcheckPath` therefore never fails. There is no readiness signal.
- **OPS-05 Offline detection after restart (MEDIUM)**, see §3.4.
- **OPS-06 Graceful shutdown (MEDIUM).** `httpServer.close()` is not awaited before `process.exit(0)` (`server.ts:973-1009`). `setInterval` timers, the GSM client and Socket.IO are not closed. Valve timers are lost.
- **OPS-07 (LOW).** No global error, unhandled-rejection or uncaught-exception handlers.
- **DB disconnect recovery.** Mongoose auto-reconnects, but startup fails hard if Mongo is down (`server.ts:830-833`), which is correct. MQTT clients use `reconnectPeriod` (`server.ts:489`, `:583`, `:654`; `gsmMqttService.ts:58`). There are no alerts on prolonged disconnects.
- **Logging (LOW, OPS-08).** Every MQTT message logs 2–4 lines (`server.ts:160-161`, `:217`, `:264`, `:638`). At 1,000 devices that is millions of lines per day, which costs money and drowns real errors.

### 3.8 Tests and DevOps

- **Frontend:** 20 test files, **314 tests, 314 pass, 0 fail** (Node 26.15.0). They are contract and static tests (apiFetch, sockets, permissions sync, ticket workflow) plus a component harness. Coverage of interactive UI flows (forms, modals, error states) is thin.
- **Backend:** 30 test files. On Node 26.15.0 the run reported **201 tests: 179 pass, 22 fail**. All 22 failures are whole test files that crashed at import with `TypeError: Cannot read properties of undefined (reading 'prototype')` from `buffer-equal-constant-time` (`SlowBuffer`). **The tests inside those 22 files did not execute**, so their pass/fail status on a supported Node LTS is **unverified by this audit**. The affected files include `securityPhase0/1`, `sessionAuth`, `tokens`, `batch2Access`, `batch3Realtime` and `controller*`.
- **Coverage gaps:** no tests for `valveController` command or auto-off behaviour, `server.ts handleMqttMessage` (manifold ACK and status), `ttnController` concurrency, Ground Monitoring, or firmware (no HIL or simulated tests apart from `scripts/controller-simulator.mjs`).
- **CI:** no CI workflow is present (no `.github/workflows`), so the tests are not run automatically on push.
- **Deployment readiness:**
  - Railway `railway.json` sets only the build/start/health path: no restart policy, region or replica settings.
  - The embedded broker binds to `127.0.0.1` by default. Field devices can reach it only through the optional TLS listener and a Railway TCP proxy, which is not documented in `railway.json`.
  - Vercel rewrites `/api/*` to the API (`vercel.json`). Socket.IO cannot go through a Vercel rewrite, but the client already connects directly to `NEXT_PUBLIC_API_URL` (`lib/config.ts:211-212`, `lib/socket.ts:80`), and the build enforces that value. Verified; no action needed.
- **Backups and disaster recovery: none.** No backup scripts, `mongodump` jobs, PITR configuration, restore runbook or RPO/RTO definitions exist in `docs/` or `backend/scripts/` (OPS-03).
- **Repo hygiene:** `backend/dist/` is committed despite `.gitignore` and is stale (`dist/routes/dashboardRoutes.js` has no source). `.superpowers/brainstorm/*` and `tts-end-devices-csv-template.xlsx` are at the root.
- **Doc drift:** `CLAUDE.md` says "Device heartbeat check: every 5 seconds", but the code runs every 15 s with a 90 s timeout (`server.ts:670-701`). `CLAUDE.md` lists `ENCRYPTION_KEY`, but the code and `.env.example:67` use `WIFI_ENCRYPTION_KEY`.

---

## 4. Missing, incomplete and mocked features

| Feature | State | Evidence | Notes |
|---|---|---|---|
| SMS / phone OTP | **Mocked**: prints the code to the log | `emailService.ts:180-186` | Disable phone verification until a provider is integrated |
| Valve schedules / AUTO mode | Missing (refused with 409) | `valveController.ts:8-14` | No backend runner, no firmware logic |
| Durable valve auto-off | Missing (in-memory only) | `valveController.ts:632-656` | Must move to firmware |
| Valve state confirmation | Missing | `valveController.ts:622`, `server.ts:414-423` | No CONFIRMED state as there is for 4G |
| Ground Monitoring backend integration | Missing: separate public-broker app | `public/ground-monitoring/index.html:664` | No auth, no DB, history in Google Sheets |
| GSM calibration command | Dead code | `gsmMqttService.ts:234-250` (no callers) | |
| Documents library | Missing (placeholder) | `app/documents/page.tsx` | Ticket attachments only |
| SLD, command-area map | Missing (redirects) | `app/sld/page.tsx`, `app/command-area-map/page.tsx` | |
| Pump / flow / tank / battery KPIs | Missing | `app/dashboard/page.tsx` header | |
| Multi-organization tenancy | Missing | `Project.ts:26` | |
| Horizontal scaling / HA | Missing | `server.ts:841-881` | |
| Backups / DR | Missing | — | |
| CI pipeline | Missing | no `.github/workflows` | |
| 3D manifold viewer, legacy device card, legacy dashboard | Dead UI | §3.1 | About 3,700 lines |

---

## 5. Bug and issue register

Effort: **S** ≤ 1 day · **M** 2–5 days · **L** 1–3 weeks · **XL** > 3 weeks.

| ID | Module | Title | File:Line | Severity | Root cause | Impact | Recommended fix | Effort |
|---|---|---|---|---|---|---|---|---|
| SCADA-01 | SCADA | Valve auto-off held only in an API-process `setTimeout`; firmware ignores `duration` | `backend/src/controllers/valveController.ts:632-656`; `esp32/manifold_controller.ino:279-304` | CRITICAL | Timed OFF implemented on the server, not the device | A restart or deploy during a timed ON leaves the valve open indefinitely (flooding, pump damage) | Implement duration and max-on-time in the manifold firmware; persist the expected-OFF time in the DB and reconcile at startup; add a hardware max-on watchdog | M |
| GM-01 | MQTT / Frontend | Ground Monitoring uses a public, unauthenticated MQTT broker for telemetry, calibration, restart and OTA; the page itself is public | `frontend/public/ground-monitoring/index.html:664`, `:839`, `:951-954`, `:1416-1424`; `frontend/src/app/scada/ground-monitoring/page.tsx:45` | CRITICAL | Prototype dashboard shipped inside the product | Anyone who learns or guesses the topic root can read customer data and send calibration or restart commands; there is no audit trail | Move the groundwater devices onto the platform broker with per-device credentials and ACL; proxy commands through the authenticated API; remove the public page or serve it behind auth | L |
| SEC-01 | Security | 7-day irrevocable access tokens plus refresh token in `localStorage`, and no app CSP | `backend/src/utils/tokens.ts:37-39`; `frontend/src/lib/apiFetch.ts:48`, `:92-96`; `frontend/next.config.js:61-110` | HIGH | Token design chosen for simplicity | One XSS gives full takeover for up to 30 days; logout does not end access tokens | Access token TTL 10–15 min; refresh token in an `HttpOnly; Secure; SameSite=Strict` cookie; strict CSP with nonces; token version (`tokenVersion`) on the user to revoke | M |
| GM-02 | Security | Third-party JS (cdnjs without SRI, Google Apps Script JSONP) runs in the app origin; iframe not sandboxed | `frontend/public/ground-monitoring/index.html:3`, `:663`, `:1110`; `frontend/src/app/scada/ground-monitoring/page.tsx:45-51` | HIGH | Static page served same-origin | A compromised CDN or Apps Script can steal every user's tokens | Serve from a separate origin or a sandboxed iframe (`sandbox="allow-scripts"` without `allow-same-origin`); self-host Paho with SRI; replace JSONP with `fetch` and CORS | S |
| SEC-03 | Backend / Security | TTN client is a mutable singleton re-initialized per request and by the sync loop | `backend/src/services/ttnService.ts:115-121`; `backend/src/controllers/ttnController.ts:90`, `:195`, `:296`; `backend/src/server.ts:920` | HIGH | Shared state across async calls | Cross-tenant reads and writes on TTN (devices, downlinks) using another customer's key | Create a client per call (`new TTNService(config)`) or pass config to every method | S |
| SCADA-02 | SCADA | Valve state set to the commanded value before ACK; publish result ignored; expiry neither reverts nor notifies | `backend/src/controllers/valveController.ts:67-73`, `:622`; `backend/src/models/ValveCommand.ts:152-166` | HIGH | Optimistic UI state stored as truth | Operators see "OFF" while the valve is physically ON (or the reverse) | Keep `requestedStatus` and `reportedStatus` separately; update reported only from device status or ACK; await the publish callback; emit expiry events | M |
| SCADA-03 | SCADA / MQTT | Manifold ACK marked ACKNOWLEDGED even when firmware reports `success:false` | `backend/src/server.ts:414-423`; `esp32/manifold_controller.ino:454` | HIGH | Handler reads only `commandId` | Failed relay actions look successful | Map `success:false` to FAILED with the message; alarm on failure | S |
| FW-01 | Firmware / MQTT | Legacy ESP32 firmware connects anonymously, but the broker denies anonymous clients and never lets them subscribe | `esp32/manifold_controller.ino:242`; `esp32/device.ino:361-362`; `esp32/dynamic_wifi_device.ino:45-46`; `backend/src/services/mqttAcl.ts:128-129`, `:214-216` | HIGH | Firmware predates the ACL | Manifold valves cannot be commanded at all with the default configuration | Update firmware to authenticate as `deviceId` / apiKey over TLS; retire the unsupported sketches | M |
| FW-02 | Firmware | `scada_device.ino` TLS without certificate verification | `esp32/scada_device.ino:289`, `:447` | HIGH | `setInsecure()` | MITM can capture the device apiKey and inject commands | Pin the CA (`setCACert`) for both the HTTPS and MQTT clients | S |
| FW-03 | Firmware / SCADA | 4G controller fail-safe disabled by default | `firmware/spaceiot_4g_io_controller/config.example.h:77` (`FAILSAFE_AFTER_S`) | HIGH | Conservative default | Outputs stay latched indefinitely on 4G link loss | Default to a site-appropriate timeout; make it per-channel and configurable from the board profile | S |
| OPS-01 | Reliability | Single-instance design: in-memory state plus embedded broker | `backend/src/server.ts:143`, `:841-881`; `backend/src/controllers/deviceController.ts:13`; `backend/src/services/controllerService.ts:184-186` | HIGH | Architecture | No HA; every deploy disconnects the fleet; cannot scale past one node | External managed broker (EMQX / HiveMQ / AWS IoT); Redis for limiters, pair codes and presence; `@socket.io/redis-adapter`; durable job queue for timers | XL |
| OPS-02 | DevOps | Node version not pinned; JWT dependency chain crashes on Node ≥ 25 | `backend/package.json:22-24` | HIGH | `engines: ">=18"` | Start-up crash on a runtime upgrade; 22 backend test files fail to load (§8.4) | Pin `"node": "20.x \|\| 22.x"` plus `.nvmrc`; upgrade `jsonwebtoken` / `jws` to versions without `SlowBuffer` | S |
| DEP-01 | Security | Vulnerable dependencies (BE 34 incl. 4 critical; FE 13 incl. 2 critical); `xlsx` has no fix | `backend/package.json:25-45`; `frontend/package.json:13-56` | HIGH | Outdated packages | Known DoS, prototype-pollution and memory-disclosure advisories | `npm audit fix`; upgrade `next` to the latest patched 14.2.x / 15; replace `xlsx` with `exceljs`; add Dependabot | M |
| SEC-05 | Auth | SMS OTP is mocked and logged in plaintext | `backend/src/services/emailService.ts:180-186` | HIGH | Placeholder shipped | Phone verification can be bypassed by anyone with log access; OTPs sit in logs | Disable phone OTP routes until a provider is added; never log OTPs | S |
| OPS-03 | DevOps | No backups, PITR or restore runbook | `docs/`, `backend/scripts/` (none) | HIGH | Not implemented | Data loss is unrecoverable | Enable Atlas continuous backup / PITR; scheduled `mongodump` to object storage; quarterly restore drill; define RPO/RTO | M |
| SEC-04 | Auth | TOTP secret stored in plaintext and selected by default | `backend/src/models/User.ts:305-307` | MEDIUM | No field encryption | A DB leak lets an attacker defeat 2FA | Encrypt with AES-GCM (KMS key); `select:false` | S |
| SEC-06 | Security | Teams endpoints expose all members' PII to any user | `backend/src/routes/teamRoutes.ts:10-11`; `backend/src/controllers/teamController.ts:17-18`, `:33` | MEDIUM | Missing authorize | User directory harvesting | Restrict to admin, or to the caller's own teams with minimal fields | S |
| SEC-07 | Auth | Open self-registration and Google auto-provisioning; `single` mode opens all pages to every user | `backend/src/controllers/authController.ts:168-220`, `:379-445`, `:581-582`; `backend/src/models/modulePermissions.ts:126` | MEDIUM | B2C-style defaults | Strangers get accounts, and in single mode all pages | Invite-only or domain-allowlisted signup; block register when `mode==='single'` | S |
| SEC-08 | Auth | Hard-coded super-admin e-mail | `backend/src/models/User.ts:182`, `:350`; `backend/src/controllers/authController.ts:86-99` | MEDIUM | Identity in code | Mailbox compromise means platform compromise; no rotation | Move to env or DB with break-glass; require 2FA for super_admin | S |
| SEC-09 | Auth | TOTP replay and no per-challenge attempt limit | `backend/src/controllers/authController.ts:1102-1124` | MEDIUM | No last-used step or counter | 2FA brute force within the challenge window | Store the last used time step; cap attempts per challenge token | S |
| SEC-10 | Security | General API not rate limited; limiters in memory | `backend/src/middleware/rateLimiter.ts:199-207`; `backend/src/routes/consoleDashboardRoutes.ts:21` | MEDIUM | Partial rollout | Scraping and DoS; limits reset on restart | Global per-user limiter with a Redis store | S |
| SEC-11 | Security | Socket auth only at handshake; no re-check after disable or ownership change | `backend/src/middleware/socketAuth.ts:13-24`; `backend/src/sockets/resourceSocket.ts:20-26` | MEDIUM | Stateless socket session | Disabled users keep receiving live data | Disconnect sockets on disable, password change or logout (user room); re-check periodically | S |
| SCADA-04 | SCADA | Interlocks enforced only on the server | `backend/src/services/controllerService.ts:881-890`; `firmware/spaceiot_4g_io_controller/spaceiot_4g_io_controller.ino:24-29` | MEDIUM | Design | A compromised backend or broker credential bypasses interlocks | Push critical interlocks into the firmware (local DI-based permissives) | M |
| SCADA-05 | SCADA | Valve `duration` not validated | `backend/src/controllers/valveController.ts:563`, `:624-626`, `:656` | MEDIUM | Missing validation | NaN or negative values; overflow fires OFF immediately | zod schema: integer 1..max; reject otherwise | S |
| FW-04 | Firmware | 4G controller sets no MQTT Last Will | `firmware/spaceiot_4g_io_controller/spaceiot_4g_io_controller.ino:636-650` | MEDIUM | Not configured | On external brokers, offline is detected only after the telemetry timeout | `AT+QMTCFG="will"` retained offline on the state or status topic | S |
| OPS-04 | DevOps | Health check always 200 | `backend/src/routes/health.ts:15-31` | MEDIUM | Liveness and readiness merged | The platform keeps routing to a broken instance | Return 503 when the DB is disconnected; separate `/live` and `/ready` | S |
| OPS-05 | Reliability | Legacy offline detection lost after restart | `backend/src/server.ts:143`, `:671-701` | MEDIUM | In-memory heartbeat map | Devices shown online forever | Sweep the DB by `lastSeen < now-90s` instead of the map | S |
| OPS-06 | Reliability | Incomplete graceful shutdown | `backend/src/server.ts:969-1010` | MEDIUM | `process.exit` before drain | In-flight requests and commands cut; timers lost | Await server close, clear intervals, close io, GSM and Mongo, with a timeout | S |
| PERF-01 | DB / Perf | Unknown-device path scans and logs the whole Device collection; regex lookups per message | `backend/src/server.ts:179`, `:199-200`, `:234` | MEDIUM | Fallback lookups | CPU and DB amplification; device list in logs | Resolve the device from the ACL identity (ObjectId); drop the regex and dump | S |
| DATA-01 | Data integrity | Pressure falls back to temperature; fixed 0–10 bar scaling; bar/PSI label mismatch | `backend/src/server.ts:267`; `esp32/scada_device.ino:522`; `frontend/src/components/Manifold3DViewer.tsx:577`; `frontend/src/app/devices/[id]/page.tsx:421` | MEDIUM | No unit model for legacy devices | Wrong historian values and reports | Store null when absent; per-device calibration (offset/span, 4–20 mA); one unit source of truth | M |
| DB-01 | Database | No retention on ActivityLog, ValveCommand, ControllerCommand, Alarm | `backend/src/models/ActivityLog.ts:37-39`; `ValveCommand.ts:121-123`; `ControllerCommand.ts:82-85`; `Alarm.ts:110-113` | MEDIUM | Not designed | Unbounded growth; slower queries and backups | TTL (e.g. commands 180 d, logs 1–2 y per compliance) or archiving | S |
| DB-02 | Database | Unbounded embedded arrays | `backend/src/models/Valve.ts:203`, `:288`; `backend/src/models/Component.ts:173` | MEDIUM | Embedding event data | 16 MB document limit; heavy saves | Move alarms and history to their own collections | M |
| ARCH-01 | Database / Architecture | No organization or tenant model; all data owned by one user | `backend/src/models/Device.ts:48`; `Manifold.ts:77`; `NetworkDevice.ts:336`; `Project.ts:26` | MEDIUM | Single-owner model | Customers cannot share fleets; weak commercial isolation | Add `orgId` to every asset with org-scoped queries and memberships | XL |
| OPS-09 | DevOps | Railway: embedded broker bound to 127.0.0.1 by default; no restart policy | `backend/src/services/mqttBrokerPolicy.ts:19-20`; `backend/railway.json` | MEDIUM | Deployment not designed for field ingress | Devices may be unable to reach the broker in prod | Use an external broker, or document the TLS listener plus TCP proxy; add a restart policy | S |
| DB-03 | Database | Duplicate index declarations | `backend/src/models/Device.ts:55`, `:96`; `Manifold.ts:58`, `:187`; `Valve.ts:94`, `:335`; `WiFiConfig.ts:24-26`, `:40-43`, `:80-81` | LOW | `unique` plus `.index()` | Warnings, redundant definitions | Remove the explicit `.index()` duplicates | S |
| OPS-07 | Backend | No global error or rejection handlers | `backend/src/server.ts` (absent) | LOW | Missing | Uncaught errors crash or leak defaults | Final Express error middleware plus `process.on('unhandledRejection')` with logging | S |
| SEC-12 | Backend | Internal error messages returned to clients | `backend/src/controllers/valveController.ts:678` | LOW | `error.message` echoed | Information disclosure | Generic message plus a correlation ID | S |
| MQTT-02 | MQTT | Manifold ACK not bound to the publishing manifold | `backend/src/server.ts:414-419` | LOW | Filter by `commandId` only | A device driving manifold A could ACK B's commands | Filter `{commandId, manifoldId}` | S |
| MQTT-03 | MQTT | GSM and legacy payloads stored without schema | `backend/src/server.ts:204-215`, `:341-350` | LOW | No validation | Garbage or oversized data in DB and UI | zod schemas per topic; size cap | S |
| SEC-13 | Auth | `verifyOTP` `type` not whitelisted | `backend/src/controllers/authController.ts:685-698` | LOW | Missing enum check | Query shape manipulation | Validate against the `OTPType` enum and string types | S |
| SEC-14 | Backend | Public `GET /api/admin/config` creates a document on read | `backend/src/routes/adminRoutes.ts:21`; `backend/src/controllers/adminController.ts:657-658` | LOW | Lazy init in a GET | Side effects from anonymous requests | Seed at startup; read-only GET | S |
| SEC-15 | Backend | Unauthenticated debug endpoints outside production | `backend/src/server.ts:745-775` | LOW | Env-gated only | Device inventory leak on mis-set environments | Require admin auth, or remove | S |
| PERF-02 | Backend | `User.findOne` on every authenticated request | `backend/src/middleware/auth.ts:57` | LOW | No cache | DB load at scale | Short-TTL cache invalidated on user change | S |
| OPS-08 | Reliability | Verbose per-message MQTT logging | `backend/src/server.ts:160-161`, `:217`, `:264`, `:638` | LOW | Debug logs left on | Log cost and noise at scale | Structured logger with levels; sample telemetry logs | S |
| CODE-01 | Frontend | About 3,700 lines of unused components; unused deps (`mqtt` FE, `net` BE, `@types/mongoose` v5) | `frontend/src/components/Manifold3DViewer.tsx`, `ModernDeviceCard.tsx`, `Dashboard.tsx`, `network-devices/LoRaWANDevicePanel.tsx`, `ManifoldDiagram.tsx`; `backend/package.json:37`, `:52` | LOW | Refactors left leftovers | Maintenance burden; misleading code | Delete; prune deps | S |
| CODE-02 | Backend | Dead GSM calibration publisher | `backend/src/services/gsmMqttService.ts:234-250` | LOW | Unused | Confusion about the GM integration | Remove or wire through an authorized API | S |
| CODE-03 | DevOps | Stale `backend/dist/` committed; tool artifacts in the repo | `backend/dist/*` (9 files); `.superpowers/` | LOW | Gitignore added after commit | Stale code may be deployed or read by mistake | `git rm -r --cached backend/dist .superpowers` | S |
| SCADA-06 | SCADA | Legacy valve alarms deduplicated by message text in an embedded array | `backend/src/server.ts:376-395` | LOW | Simplistic model | Duplicate or missed alarms; no unified alarm list | Reuse the `Alarm` collection and engine for valves | M |
| DOC-01 | Docs | CLAUDE.md drift (heartbeat 5 s vs 15 s/90 s; `ENCRYPTION_KEY` vs `WIFI_ENCRYPTION_KEY`) | `backend/src/server.ts:670-701`; `backend/.env.example:67` | INFO | Docs not updated | Misconfiguration | Update CLAUDE.md | S |
| INFO-01 | SCADA | Valve automation disabled | `backend/src/controllers/valveController.ts:14` | INFO | Not implemented | Manual-only irrigation | Roadmap Phase 2 | L |
| INFO-02 | Frontend | Documents page placeholder | `frontend/src/app/documents/page.tsx:3-10` | INFO | Not implemented | — | Roadmap | M |
| INFO-03 | Frontend | SLD / command-area map are redirect stubs | `frontend/src/app/sld/page.tsx`, `frontend/src/app/command-area-map/page.tsx` | INFO | Not implemented | — | Remove from navigation until built | S |
| INFO-04 | Frontend | Dashboard has no pump/flow/tank/battery source | `frontend/src/app/dashboard/page.tsx:1-10` | INFO | No backend data | — | Define tags via 4G channel mapping | M |
| INFO-05 | SCADA | 4G commands QoS 0 with no replay (by design) | `backend/src/server.ts:859-870` | INFO | Safety choice | Commands to offline devices TIMEOUT | Keep; surface TIMEOUT clearly in the UI | — |

**Counts:** CRITICAL 2 · HIGH 12 · MEDIUM 19 · LOW 14 · INFO 6 = **53**

---

## 6. Prioritized action roadmap

### Phase 1: Critical safety and security (weeks 0–2, required before any paying customer)
1. **SCADA-01:** move valve duration and max-on-time into the manifold firmware; persist expected-OFF in the DB and reconcile on boot. Until then, **disable timed ON** in the API.
2. **GM-01 / GM-02:** take Ground Monitoring off `broker.emqx.io`, or at least remove the page from production. Serve it sandboxed and off-origin, self-host Paho with SRI, and drop JSONP.
3. **SEC-03:** per-call TTN client.
4. **SCADA-02 / SCADA-03:** separate requested and reported valve state; treat `success:false` as FAILED; await publish.
5. **FW-03:** enable the 4G fail-safe by default. **FW-02:** remove `setInsecure()`.
6. **SEC-05:** disable phone OTP and stop logging OTPs. **SEC-06:** lock down `/api/teams`.
7. **OPS-02:** pin Node LTS and fix the JWT dependency chain; re-run the backend suite on Node 20 or 22 and record the result.
8. **DEP-01:** `npm audit fix`, upgrade Next, replace `xlsx`.
9. **SEC-01 (start):** add a strict CSP and cut the access-token TTL to ≤ 15 min.

### Phase 2: Architecture, SCADA and MQTT (weeks 2–6)
1. **OPS-01:** external managed broker with per-device auth and ACL (port `mqttAcl.ts` rules into broker ACLs); Redis for presence, limiters and pair codes; Socket.IO Redis adapter; durable job queue for timers.
2. **FW-01:** re-issue legacy ESP32 firmware with deviceId/apiKey over TLS, or retire the unsupported sketches.
3. **SEC-01 (finish):** refresh token in an HttpOnly cookie with CSRF protection; token versioning for instant revocation; socket disconnect on disable or logout (**SEC-11**).
4. **SCADA-04:** firmware-side interlocks and permissives. **FW-04:** LWT on 4G.
5. **OPS-04 / 05 / 06 / 07:** readiness check, DB-based offline sweep, graceful shutdown, global error handling.
6. **SEC-07 / 08 / 09 / 04:** invite-only signup, configurable super-admin with enforced 2FA, TOTP replay protection, encrypted TOTP secrets.

### Phase 3: Database and scale (weeks 6–10)
1. **DB-01:** retention policies for logs, commands and alarms. **DB-02:** extract embedded arrays. **DB-03:** remove duplicate indexes.
2. **PERF-01 / 02:** identity-based device resolution, auth caching, batched telemetry writes (`insertMany`) or MongoDB time-series collections.
3. **ARCH-01:** organization/tenant model with org-scoped queries, then a migration.
4. **OPS-03:** backups, PITR and restore drills; load test at 1,000 simulated devices (`scripts/controller-simulator.mjs`).

### Phase 4: UI, tests and DevOps (weeks 10+)
1. CI (GitHub Actions): lint, tsc, backend and frontend tests on pinned Node; `npm audit` gate; Dependabot.
2. Tests: valve command lifecycle, MQTT handler (ACK and status), TTN concurrency, firmware protocol contract tests, Playwright E2E for login, command and alarm.
3. Remove dead code (**CODE-01/02/03**); split the 2,000–3,300-line pages.
4. Unit model and calibration UI (**DATA-01**); finish or hide SLD, documents and map.
5. Structured logging and metrics (Prometheus/OpenTelemetry), alerting on broker or DB disconnects and command TIMEOUT rates.

---

## 7. Pre-production go-live checklist

**Safety (SCADA)**
- [ ] Valve max-on and duration enforced in firmware; the API no longer depends on `setTimeout` for OFF
- [ ] Displayed valve state reflects device-reported state only; failed or expired commands are visible
- [ ] 4G `FAILSAFE_AFTER_S` set per site and verified on hardware (pull the SIM and confirm outputs go safe)
- [ ] Critical interlocks verified in firmware, not only in the API
- [ ] End-to-end command test on staging: UI → API → broker → device → ACK → CONFIRMED → dashboard, including broker-down, device-offline and backend-restart cases

**MQTT / firmware**
- [ ] No device or dashboard uses a public broker
- [ ] All firmware authenticates per device over TLS with CA verification (no `setInsecure()`)
- [ ] Broker ACLs in the production broker match `mqttAcl.ts`; anonymous clients refused
- [ ] LWT configured; offline detection verified after a backend restart

**Security**
- [ ] `npm audit` shows no critical or high in production deps (or each accepted with justification)
- [ ] CSP deployed on the frontend; Ground Monitoring off-origin or removed
- [ ] Short-lived access tokens; refresh token not readable by JS
- [ ] Signup restricted (invite or domain); super-admin uses enforced 2FA
- [ ] Phone OTP disabled or using a real provider; no OTP or secret in logs
- [ ] `/api/teams`, `/api/debug/*`, `/api/admin/config` reviewed
- [ ] `NODE_ENV=production`, `FORCE_HTTPS` on, CORS allowlist set to the production origins only
- [ ] JWT secrets ≥ 64 chars, distinct refresh secret, rotated from any value used in development

**Reliability / DevOps**
- [ ] Node pinned to an LTS; backend test suite green on that version in CI
- [ ] Health readiness returns 503 when the DB is down; restart policy configured
- [ ] Graceful shutdown drains HTTP and closes MQTT, Mongo and Socket.IO
- [ ] Socket.IO connects to the API domain in production (code already uses `NEXT_PUBLIC_API_URL`; confirm the Vercel env value)
- [ ] Managed MongoDB with continuous backup/PITR; restore drill passed; RPO/RTO documented
- [ ] Retention TTLs on logs, commands and alarms
- [ ] Monitoring and alerting: API 5xx, broker connection, DB connection, command TIMEOUT rate, device-offline count
- [ ] Load test at the target fleet size passed
- [ ] `backend/dist` removed from git; build artifacts produced only by CI or Railway

---

## 8. Appendix

### 8.1 Positive controls worth keeping
- Strict token-type separation and rotation (`utils/tokens.ts`).
- Default-deny MQTT ACL with exact-topic subscriptions (`services/mqttAcl.ts`), covered by end-to-end Aedes tests.
- 4G command lifecycle with interlocks that fail closed, serial per-controller queues, CONFIRMED-by-telemetry and TIMEOUT.
- Honest UI: no fabricated values; placeholders say what is missing.
- Test-enforced synchronization of permission and workflow logic across frontend and backend.

### 8.2 Items not verifiable from the repository
- External broker ACLs and TLS (HiveMQ / EMQX / AWS IoT policies).
- Groundwater monitor firmware (not in the repo); its OTA HMAC and nonce handling is visible only from the dashboard side (`index.html:1446`).
- Production environment variables, Vercel/Railway project settings, MongoDB backup configuration.
- Mobile rendering on real devices.

### 8.3 Method
Manual review of every router, the middleware, the auth controller, `server.ts`, the MQTT ACL and controller services, the models' indexes, all firmware sketches, the Ground Monitoring page and the deployment configs; targeted searches for sinks (`innerHTML`, `dangerouslySetInnerHTML`, raw `fetch`, `localStorage`, `findById` without owner, mass assignment, `setTimeout`/`setInterval`, `setInsecure`).

### 8.4 Read-only checks executed (2026-12-12, Node v26.15.0, Windows)

| Check | Result |
|---|---|
| `backend: npm test` | 201 tests: **179 pass, 22 fail**. All 22 are test files that crashed at import (`SlowBuffer` removed in Node ≥ 25, via `buffer-equal-constant-time` ← `jwa` ← `jsonwebtoken`); their tests did not run |
| `backend: npx tsc --noEmit` | exit 0, no errors |
| `backend: npm run lint` | exit 0, no errors |
| `backend: npm audit --omit=dev` | 34 vulnerabilities (13 moderate, 17 high, 4 critical) |
| `frontend: npm test` | **314 / 314 pass**, 0 fail |
| `frontend: npx tsc --noEmit` | exit 0, no errors |
| `frontend: npm run lint` | "No ESLint warnings or errors" |
| `frontend: npm audit --omit=dev` | 13 vulnerabilities (3 moderate, 8 high, 2 critical) |
| `next build` | **Not run.** It writes `.next/` and needs `NEXT_PUBLIC_API_URL`, so it is outside the read-only scope |
| `git status` after all checks | clean (no tracked files modified) |

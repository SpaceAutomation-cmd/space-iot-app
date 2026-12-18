<!-- cover
subtitle: Full project audit after the SCADA reliability fixes (stale online status, UI freezes, SLD parallel layout)
score: 76
verdict: Ready for a supervised pilot (staging plus a few field sites). Not ready for unattended production: the firmware has never been built for or run on real hardware, broker TLS verification is off by default on the 4G sketch, and the freeze fixes are verified by tests, not by browser profiling.
date: 2026-12-18
scope: backend/, frontend/, firmware/ and docs/ of space-iot-app (main branch plus uncommitted changes)
method: Code, configuration, test and npm audit outputs read and run on 2026-12-18. Nothing here is estimated from memory.
-->

# SpaceIoT Project Audit Report

## 1. Executive summary

SpaceIoT is an industrial IoT / SCADA platform. It has an Express + TypeScript API with MQTT ingestion, a Next.js 15 operator console (SCADA, Process Mimic / SLD, GIS map, reports) and ESP32 firmware for GLT500T groundwater wells and 4G I/O controllers. The codebase is large and unusually well tested for its stage: 805 backend tests and 480 frontend tests pass. Security controls are layered, and both production dependency audits report 0 critical / 0 high.

This audit also fixed three production SCADA bugs, all verified by new automated tests:

- **Bug 1, stale "Online":** devices stayed green after power loss. Root causes: a 15-minute "LIVE" window in the frontend, no backend staleness sweep for groundwater sites, retained MQTT replays counted as fresh, and 4G controllers stored as `online` never corrected after a backend restart.
- **Bug 2, freezes and leaks:** unbounded per-packet re-renders, inline Socket.IO handlers that were never removed, and large in-memory buffers.
- **Bug 3, SLD series stacking:** the layout engine drew every device of a site in one vertical column joined by a single spine line.

Overall readiness is **76 / 100**. The main gaps:

- No ESP32 or Arduino build has ever been run.
- The L610 and NL668 modem drivers have not been checked against real modules.
- TLS server verification is off by default in the EC200U sketch.
- The freeze fixes are verified in tests only, not profiled in a browser.
- Nine moderate transitive advisories remain in the backend.

| Category | Score | Basis |
|---|---|---|
| Security & compliance | 82 | CSP + sandboxed iframe (connect-src 'none'), rotating refresh tokens in httpOnly cookies, 24 rate limiters, per-customer site access, 0 high/critical advisories. Minus: EC200U TLS verify off by default, 9 moderate advisories. |
| Reliability | 74 | Single-source-of-truth online status with stale sweep, LWT and restart correction; graceful shutdown; retention policies. Minus: no hardware soak test, no browser profiling. |
| Performance | 72 | Coalesced live updates, memoised SLD cards, capped buffers. Minus: device-card pages still open one Socket.IO connection per card. |
| Test & build quality | 88 | 805 backend + 480 frontend tests, strict TypeScript, ESLint clean, production build passes. |
| Firmware | 58 | Host-simulated only (162 EC200U checks); never compiled for ESP32; L610/NL668 AT syntax unverified. |
| Documentation & operations | 84 | Detailed docs per subsystem, env templates, health endpoint, graceful shutdown. |

## 2. Architecture and feature inventory

### Backend (backend/)

| Area | Implementation |
|---|---|
| Runtime | Node ^20.19 or ^22.12, Express 4.21, TypeScript 5 (strict, module nodenext) |
| Data | MongoDB via Mongoose 9.13 (37 models, 88 explicit indexes), TTL retention per collection |
| Real-time | Socket.IO 4.8 with optional Redis adapter; room per site / controller / manifold |
| MQTT | Local Aedes 1.3 broker, AWS IoT Core, or external broker (HiveMQ / EMQX); a separate TLS-only HiveMQ client for Ground Monitoring |
| Services | 33 service modules: controllers (4G), ground monitoring, TTN LoRaWAN, alarms, interlocks, reports (dependency-free PDF writer, CSV, Excel) |
| API | 24 route modules behind auth, page and module permission middleware |

### Frontend (frontend/)

| Area | Implementation |
|---|---|
| Framework | Next.js 15.5 App Router (Next bundles React 19; package.json pins react 18.3.1), Redux Toolkit 2.6, Tailwind 3 |
| Screens | 33 pages: Dashboard, SCADA, 4G Controllers, Ground Monitoring, Process Mimic (SLD), Command Area Map (Leaflet), Reports, Tickets, Admin |
| Ground Monitoring | Static dashboard in a sandboxed iframe (no allow-same-origin, connect-src 'none'); data via a schema-checked postMessage bridge |
| 3D / maps | @react-three/fiber, React-Leaflet (SSR disabled) |

### Firmware (firmware/)

| Package | Status |
|---|---|
| groundwater_glt500t/glt500t_ec200u | ESP32 + Quectel EC200U-CN, TLS MQTT, LWT, 30 s Air Calibration, field status. Host simulation: 157 checks (TLS verify off) and 162 checks (TLS verify on), 0 failures. Never compiled for ESP32. |
| groundwater_glt500t/glt500t_wifi.ino | ESP32 Wi-Fi reference sketch with CA-verified TLS. Never compiled in CI. |
| libraries/SpaceIoT | Arduino library: 10 catalogued 4G modules with drivers, board pin maps, host tests (138 checks in test_main.cpp). The README states no driver has run on real hardware. |
| spaceiot_4g_io_controller | 4G I/O controller sketch with last will (FW-04) and fail-safe (FW-03). |

## 3. Security and compliance audit

| Control | Finding | Status |
|---|---|---|
| Access tokens | JWT, default lifetime 15 min (JWT_EXPIRE, capped at 7 days), issuer checked | PASS |
| Refresh tokens | httpOnly cookie spaceiot_rt (Path=/api/auth), 30 days, atomic rotation per family; reuse revokes the family | PASS |
| Client auth | apiFetch shares one refresh across concurrent 401s; a test forbids hand-built Bearer headers | PASS |
| RBAC | admin / engineer / operator plus custom roles; page (requirePage) and module (requireModule) middleware; frontend useRole / RoleGuard | PASS |
| Site access | Ground sites owned per customer; allowedUsers shares a site; enforced in REST, Socket.IO joins and reports (groundSiteAccess.ts) | PASS |
| Rate limiting | 24 limiters (auth, refresh, register, commands, calibration writes, reports, bootstrap per IP and IMEI, bulk import) | PASS |
| CSP | Strict app CSP (scripts self only, frame-ancestors 'none'); Ground Monitoring path served with CSP sandbox and connect-src 'none' (next.config.js and vercel.json) | PASS |
| Iframe sandbox | allow-scripts allow-forms allow-modals allow-downloads; no allow-same-origin (unchanged by this work) | PASS |
| MQTT transport | Ground client refuses non-TLS URLs and verifies certificates (rejectUnauthorized true); controllers use LWT | PASS |
| EC200U TLS | MQTT_TLS_VERIFY_SERVER defaults to 0 (encrypted, broker certificate not verified); seclevel 1 needs the root CA pasted in | WARN |
| Credential hygiene | glt500t_secrets.h is git-ignored (firmware/**/glt500t_secrets.h, confirmed with git check-ignore); sketches keep placeholders guarded by static_assert | PASS |
| npm audit backend | npm audit --omit=dev --audit-level=high: 0 critical, 0 high, 9 moderate (glob via exceljs/archiver and mqtt/help-me; semver; uuid via exceljs); exit code 0 | PASS |
| npm audit frontend | found 0 vulnerabilities; exit code 0 | PASS |

> Earlier in this engagement, real HiveMQ and APN credentials were found typed into the then-untracked EC200U sketch. They were moved to the git-ignored secrets file before any commit. If that sketch was ever shared outside the team, rotate the HiveMQ password.

## 4. Reliability, performance and the bug fixes

### Bug 1: a device shows "Online" while it is offline

Root causes found in the code:

- [FIXED] frontend/src/lib/assetOverview.ts kept a well LIVE for 15 minutes (GROUND_STALE_MS) and STALE up to 60 minutes after its last reading, so a powered-off well stayed green on the SLD and map for up to 15 minutes.
- [FIXED] The Ground Monitoring backend (groundMonitoringMqttService.ts) stored the last /status message as the status and had no staleness timer. A retained "online" on the broker kept a dead controller online indefinitely.
- [FIXED] Retained telemetry replayed at backend start-up was stamped with the arrival time, so it looked fresh to the API, the dashboard and the calibration controller's "live reading" check.
- [FIXED] The dashboard iframe showed the controller lamp "Online" from the status message alone, and stamped snapshot / retained telemetry with Date.now().
- [FIXED] 4G controllers: after a backend restart, a controller stored as online with old telemetry started with an in-memory link of "offline". The periodic tick saw no transition, so NetworkDevice.status stayed "online" in the database.

Fixes:

- One source of truth on the backend. Each site tracks its last fresh telemetry and its last liveness evidence. A 15-second sweep (unref'd, cleared in stop() during graceful shutdown) marks a site offline with reason stale_timeout after GROUND_STALE_TIMEOUT_MS (default 90 s, bounds 10 s to 24 h) and broadcasts groundStatus to the site room. Every view (Ground Monitoring, SLD, map, dashboard) joins that room.
- Last Will "offline" applies at once (reason lwt).
- A retained "online" with no fresh telemetry since boot becomes offline / no_data.
- Fresh telemetry recovers to online and announces it.
- Retained telemetry is shown but never sets telemetryAt.
- Frontend: LIVE needs both a non-offline status and a reading less than 90 s old. Retained replays never refresh freshness.
- 4G controllers: start() corrects stale "online" records and emits controllerStatus.

### Bug 2: the SCADA freezes or hangs while running

Root causes found in the code. Found by reading the code; not profiled in a browser:

- [FIXED] The Ground Monitoring dashboard re-rendered every panel on every telemetry packet, kept a 500-row event log rebuilt with innerHTML, and a trend of up to 900 points.
- [FIXED] The SLD and map re-rendered the whole SVG on every Ground packet, every controller packet and every 1 s clock tick.
- [FIXED] Inline (anonymous) Socket.IO handlers on the Ground Monitoring wrapper and the SCADA manifold page could not be removed by reference.
- [FIXED] Bridge requests from the iframe were unbounded, and a running Air Calibration timer survived a site switch.

Fixes:

- Telemetry renders are coalesced: the first packet renders at once, and a burst inside 250 ms becomes one trailing render. Status, ACK and command updates still render at once.
- The event log is capped at 150 rows, the trend at 300 points over a rolling 15 minutes, and pending bridge requests at 32.
- Controller telemetry is batched per controller every 300 ms (latest wins; reboot flags are kept). Ground overview events are batched every 300 ms through a bounded queue. Flush timers are cleared on unmount.
- SLD cards are memoised and re-render only when what they draw changes.
- Every socket.on on these screens is paired with socket.off using the same named handler. A new test (scadaReliability.test.mjs) enforces this.

### Bug 3: the SLD draws several devices in one vertical series line

- [FIXED] Root cause: frontend/src/lib/sldLayout.ts placed all cards of a site in one column (y += height + gap) and SldCanvas drew a single "spine" from the site node through every card. Two wells such as multai-bw-01 and a second well under "No site" therefore looked wired in series.
- New layout: a trunk drops from the site node to a horizontal distribution bus, and every card has its own vertical feeder into its top edge. A site with more than four cards wraps onto further bus rows, joined by a rail in the left margin, never through a card. Site blocks sit side by side along the plant bus, and the viewBox grows to fit. Long names are clipped with an ellipsis and carry the full text as an SVG title tooltip.
- Tests check distinct x positions on a row, one feeder per card ending at its own top edge, zero vertical connectors between cards, no overlaps, and wrapping at nine wells.

### Memory, indexing and retention

| Item | Finding | Status |
|---|---|---|
| Indexes | 88 explicit schema indexes across 37 models | OK |
| Retention | TTL retention for activity log (365 d), alarms (365 d), controller commands (180 d), device data (90 d), controller telemetry (HISTORY_RETENTION_DAYS); ground telemetry permanent by default (GROUND_TELEMETRY_RETENTION_DAYS=0) | OK |
| Ground history | Throttled historian (interval, status debounce, 0.05 m delta); retained messages never stored | OK |
| In-memory caches | Unregistered ground sites capped at 500; pending commands expire after 5 min; presence windows bounded | OK |
| Device-card sockets | ModernDeviceCard, GSMCard, WiFiCard and ScadaDeviceCard each open their own Socket.IO connection, one per card on device pages | WARN |

## 5. Test and build verification matrix

All commands were run on 2026-12-18 on the uncommitted working tree.

| Check | Command | Result | Status |
|---|---|---|---|
| Backend types | npx tsc --noEmit | no errors | PASS |
| Backend lint | npm run lint | 0 problems | PASS |
| Backend tests | npx -p node@22 -- node --test --require ts-node/register "src/**/*.test.ts" | 805 tests, 189 suites: 805 pass, 0 fail, 0 cancelled (855 s) | PASS |
| Backend audit | npm audit --omit=dev --audit-level=high | 0 critical, 0 high, 9 moderate | PASS |
| Frontend types | npx tsc --noEmit | no errors | PASS |
| Frontend lint | npm run lint | No ESLint warnings or errors | PASS |
| Frontend tests | npm test | 480 tests: 480 pass, 0 fail | PASS |
| Frontend audit | npm audit --omit=dev --audit-level=high | 0 vulnerabilities | PASS |
| Production build | next build in an isolated copy (ALLOW_LOCALHOST_API_FALLBACK=true), copy deleted | Compiled successfully; 32 static pages generated | PASS |
| Firmware simulation | MinGW g++ -Wall -Wextra host simulation of glt500t_ec200u | 157/157 (TLS verify off), 162/162 (on), no warnings | PASS |
| Firmware hardware build | Arduino IDE / arduino-cli for ESP32 | not run: no toolchain on this machine or in CI | OPEN |

New tests added in this work:

- Backend:
  - stale sweep and broadcast;
  - live "online" timeout and env bounds;
  - start-up guard for retained "online";
  - immediate LWT and recovery;
  - sweep timer cleared by stop();
  - 4G restart correction.
- Frontend:
  - SLD parallel layout (two wells, nine wells, plant bus, canvas wiring);
  - stale-offline and retained-replay freshness;
  - dashboard lamp and alarm reasons;
  - buffer caps and coalesced renders;
  - Socket.IO cleanup by reference.

## 6. Remaining risks and prioritised action plan

### P0: before unattended production

- [P0] Build glt500t_ec200u, glt500t_wifi and spaceiot_4g_io_controller once with the ESP32 Arduino core, then flash one bench unit each. Today only host simulations exist.
- [P0] Turn on broker certificate verification for field 4G units: set MQTT_TLS_VERIFY_SERVER 1 with the ISRG Root X1 PEM (seclevel 1). The default today is encrypted but unverified.
- [P0] Run a 24-hour browser soak test of /scada/ground-monitoring and /sld with several live devices (DevTools Performance and Memory). Confirm the freeze fixes in the field: they are verified by tests and code review only.

### P1: next release

- [P1] Bench-check the Fibocom L610 and Neoway NL668 drivers against real modules. The README states their AT syntax is unverified.
- [P1] Replace the per-card Socket.IO connections on device pages with one shared connection per page.
- [P1] Clear the 9 moderate backend advisories when exceljs and mqtt publish fixed versions. The available fixes need breaking downgrades or upgrades (exceljs 3.4, uuid 14).
- [P1] Pick the stale window per fleet: 90 s suits the EC200U (5 s publish) and the Wi-Fi sketch (60 s publish). Set GROUND_STALE_TIMEOUT_MS if a site publishes less often than every 90 s.
- [P1] Add an Arduino CI job (arduino-cli compile) for every firmware package.

### P2: roadmap

- [P2] Dynamic 0-to-N I/O channel model for controllers (today the catalogue is model-based).
- [P2] Decide a retention policy for ground telemetry (permanent by default) and archive to cold storage.
- [P2] Front-end telemetry for render timings (Web Vitals or a custom marker), so freezes show up in monitoring rather than in user reports.

> This report reflects the repository state on 2026-12-18, including uncommitted changes that were neither committed nor pushed. Scores are the auditor's judgement on the evidence listed. Every test count and audit figure was produced by running the commands shown.

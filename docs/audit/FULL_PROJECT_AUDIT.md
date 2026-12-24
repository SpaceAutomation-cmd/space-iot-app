# SpaceIoT (`space-iot-app`): Full Project Audit

| | |
|---|---|
| **Audit date** | 2026-12-24 |
| **Commit audited** | `53c5414` (branch `main`). The only working-tree change is an uncommitted one-line edit to `CLAUDE.md`. |
| **Scope** | Every tracked file outside the removed `space-automation-scada/`: `backend/`, `frontend/`, `esp32/`, `firmware/`, `docs/`, `.github/` and the root files. That is 600 files. |
| **Method** | A read-only review of the source, plus the checks listed in §6.3, all run during this audit. The only file written is this report. |
| **Secrets** | None are reproduced. Credential settings are named, never quoted. `firmware/spaceiot_4g_io_controller/config.example.h` was read, not changed. |
| **Supersedes** | The previous `docs/audit/FULL_PROJECT_AUDIT.md` (2026-12-12, commit `45f71c7`, score 52/100). |

---

## 1. Executive summary and health score

### Health score: **68 / 100**. Close to pilot-ready; not yet ready for an unattended commercial go-live.

Since the 12 December audit the platform has improved a lot. Highlights:
- **Auth:** typed JWTs (15-minute access, rotating httpOnly refresh cookie with reuse detection).
- **MQTT:** a default-deny ACL with per-controller and per-device credentials.
- **Access control:** page and module RBAC enforced on the API, and ownership-checked Socket.IO rooms.
- **Data:** TTL retention on the large collections.
- **4G controllers:** a careful command lifecycle (QoS 0, no replay, interlocks, fail-safe and watchdog in firmware).
- **Builds:** clean for both apps, with **zero** TypeScript and ESLint errors.

Every test suite passes:

| Suite | Result |
|---|---|
| Backend | 886 tests, 886 pass, 0 fail (exit 0) |
| Frontend | 597 tests, 597 pass, 0 fail (exit 0) |
| SpaceIoT modem library (host) | 28 tests, 554 checks |
| GLT500T calibration NVS (host) | 109 checks |

What holds the score back:

1. **The shipped legacy ESP32 firmware cannot talk to the secured broker** (H-01). `esp32/manifold_controller.ino` and three other sketches connect without credentials. The broker refuses that by default, and an anonymous client may never subscribe. As shipped, the valve-manifold command path does not work end to end.
2. **Legacy relay control has no command lifecycle** (H-02). There is no command id, ACK or expiry, it publishes at QoS 1 (so a command can replay after a reconnect), and the UI is told it succeeded at once.
3. **Two-factor authentication is not enforced for Google accounts and can be removed without a second factor** (H-03).
4. **Medium hardening gaps:**
   - the refresh-cookie `SameSite` setting is silently downgraded;
   - the access token sits in `localStorage` under a CSP that allows inline scripts;
   - the TOTP secret is stored in plaintext;
   - the GLT500T 4G firmware does not verify the broker certificate by default;
   - every unknown device message triggers a full collection scan;
   - 4G controllers are single-instance only.

There are **no CRITICAL findings**. No path was found that lets an unauthenticated or unauthorised user command field equipment.

### Issue counts

| Severity | Count | IDs |
|---|---:|---|
| CRITICAL | **0** | none |
| HIGH | **3** | H-01, H-02, H-03 |
| MEDIUM | **9** | M-01 to M-09 |
| LOW | **16** | L-01 to L-16 |
| **Total** | **28** | |

### How the score was set

The score starts at 100, deducts 5 per HIGH, 1.5 per MEDIUM and 0.5 per LOW, then rounds. On top of that, 4 points come off for operational readiness: single-instance controllers, firmware that is not compiled in CI, and stale API documentation.

---

## 2. Folder-by-folder and file-by-file inventory and audit matrix

### 2.1 Folder summary

| Folder | Tracked files | Purpose | Overall status | Key notes |
|---|---:|---|---|---|
| `backend/` | 218 | Express 4 + TypeScript API, Socket.IO, embedded Aedes MQTT broker, Mongoose 9 | **Working, needs attention** | tsc, lint and 886/886 tests pass; 152 of 156 source files are reached by tests. H-02, H-03, M-01, M-03 to M-07 |
| `frontend/` | 303 | Next.js 15 App Router, Redux Toolkit, PWA, sandboxed Ground Monitoring HMI | **Working** | tsc, lint, production build and 597/597 tests pass; 0 production advisories. M-02, H-03 (UI side) |
| `esp32/` | 7 | Legacy Arduino sketches for ESP32 Wi-Fi devices and the valve manifold | **Needs attention** | Four of the five sketches cannot authenticate to the broker (H-01); plaintext transports (M-09) |
| `firmware/` | 51 | SpaceIoT 4G modem library, 4G I/O controller, GLT500T groundwater firmware | **Working, partial** | Host tests pass; the sketches are not compiled in CI; GLT500T EC200U skips TLS verification by default (M-08) |
| `docs/` | 13 | Setup, architecture, API, deployment, 4G controller, GLT500T and audit docs | **Partial** | `api-reference.md` misses 11 route groups; the index misses 6 docs (L-14) |
| `.github/` | 1 | CI: tsc, lint, tests, production `npm audit` for both apps | **Working, partial** | No `next build` and no firmware host tests (L-10) |
| `.claude/` | 1 | Local tool permissions | **Needs attention** | Should not be tracked (L-16) |
| Root | 6 | `CLAUDE.md`, `README.md`, `.gitignore`, `.nvmrc`, empty `package-lock.json`, an `.xlsx` template | **Partial** | Stray lockfile and binary (L-16) |

### 2.2 Status legend and method

- **Working:** behaves as intended, and a test passed in this audit or a test reaches the file. For configs and docs: accurate.
- **Partial:** works, with a gap that is noted (missing pagination, defaults, coverage).
- **Needs Attention:** has a finding in §5 (its ID is in the notes).
- **Untested:** type-checked, linted and built (TS), or read (sketches), but no automated test reaches it.

"Reached by tests" was computed, not guessed. A script followed every `import` and `require` transitively, starting from `backend/src/__tests__` and from `frontend/tests`.
- Backend: 152 of 156 source files are reached. Not reached: `server.ts`, `middleware/securityHeaders.ts`, `services/awsIotService.ts` and a `.d.ts` shim.
- Frontend: 127 of 239 `src` files are reached. Most unreached files are pages, presentational components and the 3D landing visuals.

Across all 600 files: 449 Working, 7 Partial, 27 Needs Attention, 117 Untested (600 files in 31 groups).

### 2.3 File-by-file matrix

Line numbers in the notes are `:line` within that file.

#### `.claude/` (1 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `settings.local.json` | 12 | Local tool settings | Needs Attention | Machine-local tool settings tracked in git. L-16 |

#### `.github/workflows/` (1 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `ci.yml` | 65 | CI workflow | Partial | tsc, lint, tests and production audit for both apps; no `next build`, no firmware host tests. L-10 |

#### `(repository root)` (6 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `.gitignore` | 45 | Repository root file | Working |  |
| `.nvmrc` | 1 | Repository root file | Working |  |
| `CLAUDE.md` | 198 | Repository root file | Working | Working-tree edit not yet committed (one line about the removed SCADA folder) |
| `README.md` | 83 | Repository root file | Working |  |
| `package-lock.json` | 6 | Repository root file | Needs Attention | Empty root lockfile with no root package.json. L-16 |
| `tts-end-devices-csv-template.xlsx` | bin | Repository root file | Needs Attention | Stray binary at the repository root, not referenced by code. L-16 |

#### `backend/` (9 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `.env.example` | 251 | Backend config | Working |  |
| `.env.production.example` | 181 | Backend config | Working |  |
| `.eslintrc.cjs` | 27 | Backend config | Partial | `no-explicit-any` and `no-unused-vars` switched off (:19-24). L-12 |
| `.gitignore` | 14 | Backend config | Working |  |
| `.nvmrc` | 1 | Backend config | Working |  |
| `package-lock.json` | 6349 | Backend config | Working |  |
| `package.json` | 75 | Backend config | Needs Attention | `net` placeholder package (:40), unmaintained `speakeasy` (:46), `@types/node` ^18 against engines ^20.19/^22.12 (:57). L-11 |
| `railway.json` | 11 | Backend config | Working |  |
| `tsconfig.json` | 19 | Backend config | Working |  |

#### `backend/assets/` (1 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `space-automation-logo.png` | bin | Static asset (PDF logo) | Working |  |

#### `backend/scripts/` (2 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `controller-simulator.mjs` | 109 | Dev / ops script | Working |  |
| `generate-audit-report-pdf.ts` | 357 | Dev / ops script | Working |  |

#### `backend/src/` (1 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `server.ts` | 1072 | Entry point: Express, Socket.IO, MQTT, timers | Needs Attention | No test boots it. Full `Device.find({})` scan on every unknown `devices/+/online` message (:225); case-insensitive suffix-regex lookups per message (:211, :259); 4G controllers single-instance only (:908). M-05, M-06 |

#### `backend/src/__tests__/` (50 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `alarmDomain.test.ts` | 245 | Backend test (node:test) | Working | Suite passed in this audit |
| `auditFixBatch1.test.ts` | 472 | Backend test (node:test) | Working | Suite passed in this audit |
| `auditFixBatch2.test.ts` | 183 | Backend test (node:test) | Working | Suite passed in this audit |
| `auditFixBatch3.test.ts` | 610 | Backend test (node:test) | Working | Suite passed in this audit |
| `batch2Access.test.ts` | 587 | Backend test (node:test) | Working | Suite passed in this audit |
| `batch3Realtime.test.ts` | 342 | Backend test (node:test) | Working | Suite passed in this audit |
| `batchAFixes.test.ts` | 622 | Backend test (node:test) | Working | Suite passed in this audit |
| `batchBFixes.test.ts` | 240 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerAccess.test.ts` | 310 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerAck.test.ts` | 251 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerActivity.test.ts` | 114 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerAlarms.test.ts` | 496 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerChannels.test.ts` | 205 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerCommands.test.ts` | 253 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerDelete.test.ts` | 237 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerLastWill.test.ts` | 193 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerPresence.test.ts` | 234 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerPresenceBroker.test.ts` | 375 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerProtocol.test.ts` | 229 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerRegistration.test.ts` | 369 | Backend test (node:test) | Working | Suite passed in this audit |
| `controllerSubscription.test.ts` | 177 | Backend test (node:test) | Working | Suite passed in this audit |
| `customRoles.test.ts` | 402 | Backend test (node:test) | Working | Suite passed in this audit |
| `firmwareCatalog.test.ts` | 355 | Backend test (node:test) | Working | Suite passed in this audit |
| `fleetCommissioning.test.ts` | 534 | Backend test (node:test) | Working | Suite passed in this audit |
| `groundCalibration.test.ts` | 860 | Backend test (node:test) | Working | Suite passed in this audit |
| `groundCalibrationAutoRestore.test.ts` | 488 | Backend test (node:test) | Working | Suite passed in this audit |
| `groundCalibrationPermission.test.ts` | 258 | Backend test (node:test) | Working | Suite passed in this audit |
| `groundMonitoringMqtt.test.ts` | 647 | Backend test (node:test) | Working | Suite passed in this audit |
| `groundMonitoringReports.test.ts` | 700 | Backend test (node:test) | Working | Suite passed in this audit |
| `groundSiteVisibility.test.ts` | 328 | Backend test (node:test) | Working | Suite passed in this audit |
| `helpers/memoryModel.ts` | 302 | Test helper | Working | Suite passed in this audit |
| `helpers/registration.ts` | 29 | Test helper | Working | Suite passed in this audit |
| `hierarchy.test.ts` | 370 | Backend test (node:test) | Working | Suite passed in this audit |
| `ioCounts.test.ts` | 306 | Backend test (node:test) | Working | Suite passed in this audit |
| `modulePermissions.test.ts` | 500 | Backend test (node:test) | Working | Suite passed in this audit |
| `mongooseReturnDocument.test.ts` | 38 | Backend test (node:test) | Working | Suite passed in this audit |
| `mqttAcl.test.ts` | 375 | Backend test (node:test) | Working | Suite passed in this audit |
| `networkDeviceUpdate.test.ts` | 211 | Backend test (node:test) | Working | Suite passed in this audit |
| `phase2c.test.ts` | 503 | Backend test (node:test) | Working | Suite passed in this audit |
| `phase3GisSld.test.ts` | 224 | Backend test (node:test) | Working | Suite passed in this audit |
| `plugAndApprove.test.ts` | 496 | Backend test (node:test) | Working | Suite passed in this audit |
| `reportPdfLayout.test.ts` | 242 | Backend test (node:test) | Working | Suite passed in this audit |
| `resourceAccess.test.ts` | 244 | Backend test (node:test) | Working | Suite passed in this audit |
| `securityPhase0.test.ts` | 321 | Backend test (node:test) | Working | Suite passed in this audit |
| `securityPhase1.test.ts` | 490 | Backend test (node:test) | Working | Suite passed in this audit |
| `sessionAuth.test.ts` | 206 | Backend test (node:test) | Working | Suite passed in this audit |
| `superAdminAccess.test.ts` | 212 | Backend test (node:test) | Working | Suite passed in this audit |
| `superAdminOverview.test.ts` | 376 | Backend test (node:test) | Working | Suite passed in this audit |
| `tokens.test.ts` | 338 | Backend test (node:test) | Working | Suite passed in this audit |
| `userPrivilege.test.ts` | 382 | Backend test (node:test) | Working | Suite passed in this audit |

#### `backend/src/controllers/` (27 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `activityLogController.ts` | 55 | HTTP controller | Working | Reached by backend tests |
| `adminController.ts` | 743 | HTTP controller | Working | Reached by backend tests |
| `authController.ts` | 1295 | HTTP controller | Needs Attention | `googleAuth` never checks `twoFactorEnabled` (:400-540); `disable2FA` makes the TOTP code optional (:1064) and skips the password for non-local accounts (:1058); backup codes are chosen by the client (:1003, :1025); login answers differ by account state (:275 vs :280, :322). H-03, M-03, L-01 |
| `boardProfileController.ts` | 252 | HTTP controller | Working | Reached by backend tests |
| `componentController.ts` | 385 | HTTP controller | Working | Reached by backend tests |
| `consoleDashboardController.ts` | 385 | HTTP controller | Working | Reached by backend tests |
| `controllerAlarmController.ts` | 145 | HTTP controller | Working | Reached by backend tests |
| `controllerDeviceController.ts` | 1181 | HTTP controller | Working | Reached by backend tests |
| `deviceController.ts` | 515 | HTTP controller | Needs Attention | Relay/setpoint control: QoS 1, no command id, ACK or expiry, `controlAck` emitted at once, `lastSeen` set on send (:250-273); topic can differ from the ACL-allowed `devices/{id}/control` (:250-252); unpaginated list (:126). H-02, L-06 |
| `groundCalibrationController.ts` | 370 | HTTP controller | Working | Reached by backend tests |
| `groundMonitoringController.ts` | 79 | HTTP controller | Working | Reached by backend tests |
| `groundReportController.ts` | 146 | HTTP controller | Working | Reached by backend tests |
| `groundSiteAccessController.ts` | 209 | HTTP controller | Working | Reached by backend tests |
| `groundSiteController.ts` | 273 | HTTP controller | Working | Reached by backend tests |
| `hierarchyController.ts` | 490 | HTTP controller | Working | Reached by backend tests |
| `manifoldController.ts` | 452 | HTTP controller | Working | Reached by backend tests |
| `networkDeviceController.ts` | 318 | HTTP controller | Partial | Owner-scoped list not paginated (:30). L-06 |
| `pendingInboxController.ts` | 399 | HTTP controller | Working | Reached by backend tests |
| `provisioningController.ts` | 586 | HTTP controller | Working | Reached by backend tests |
| `provisioningTokenController.ts` | 139 | HTTP controller | Working | Reached by backend tests |
| `reportController.ts` | 128 | HTTP controller | Working | Reached by backend tests |
| `roleController.ts` | 244 | HTTP controller | Working | Reached by backend tests |
| `teamController.ts` | 191 | HTTP controller | Working | Reached by backend tests |
| `ticketController.ts` | 522 | HTTP controller | Working | Reached by backend tests |
| `ttnController.ts` | 1718 | HTTP controller | Partial | Owner-scoped application list not paginated (:40). L-06 |
| `valveController.ts` | 1217 | HTTP controller | Needs Attention | Mode and alarm config are published on `manifolds/{id}/config` (:259, :347), which the device ACL does not allow and the manifold firmware does not subscribe to. M-07 |
| `wifiController.ts` | 267 | HTTP controller | Working | Reached by backend tests |

#### `backend/src/middleware/` (9 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `auth.ts` | 98 | Express / Socket.IO middleware | Working | Reached by backend tests |
| `authorize.ts` | 118 | Express / Socket.IO middleware | Needs Attention | 403 body discloses the required roles and the caller role (:46-47). L-03 |
| `controllerAccess.ts` | 114 | Express / Socket.IO middleware | Working | Reached by backend tests |
| `deviceAuth.ts` | 59 | Express / Socket.IO middleware | Working | Reached by backend tests |
| `modulePermission.ts` | 81 | Express / Socket.IO middleware | Working | Reached by backend tests |
| `pagePermission.ts` | 84 | Express / Socket.IO middleware | Working | Reached by backend tests |
| `rateLimiter.ts` | 359 | Express / Socket.IO middleware | Working | Reached by backend tests |
| `securityHeaders.ts` | 82 | Express / Socket.IO middleware | Needs Attention | No test reaches it. `secureCookieFlags` appends `SameSite=Lax` to a `SameSite=None` refresh cookie (:10, :70); redirect built from the Host header (:54). M-01, L-08 |
| `socketAuth.ts` | 24 | Express / Socket.IO middleware | Needs Attention | Handshake verifies the JWT only, not that the user still exists and is active (:19). L-02 |

#### `backend/src/models/` (37 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `ActivityLog.ts` | 44 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `Alarm.ts` | 119 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `BoardProfile.ts` | 69 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `Component.ts` | 233 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `ConsoleDashboard.ts` | 102 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `ControllerCommand.ts` | 90 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `ControllerTelemetry.ts` | 39 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `Device.ts` | 100 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `DeviceData.ts` | 102 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `GroundSensorCalibration.ts` | 113 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `GroundSite.ts` | 90 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `GroundTelemetry.ts` | 66 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `Manifold.ts` | 214 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `NetworkDevice.ts` | 432 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `OTP.ts` | 53 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `PendingController.ts` | 88 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `Plant.ts` | 29 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `Project.ts` | 38 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `ProvisioningToken.ts` | 54 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `Role.ts` | 147 | Mongoose model / shared catalogue | Needs Attention | Duplicate `slug` index (:38 unique + :49). L-07 |
| `SetupLock.ts` | 31 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `Site.ts` | 44 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `SystemConfig.ts` | 90 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `TTNApplication.ts` | 94 | Mongoose model / shared catalogue | Needs Attention | Duplicate `applicationId` index (:26 unique + :92). L-07 |
| `TTNDevice.ts` | 147 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `TTNDownlink.ts` | 104 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `TTNGateway.ts` | 89 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `TTNUplink.ts` | 154 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `Team.ts` | 25 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `Ticket.ts` | 196 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `User.ts` | 454 | Mongoose model / shared catalogue | Needs Attention | `twoFactorSecret` stored in plaintext (:329-331). M-04 |
| `Valve.ts` | 375 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `ValveCommand.ts` | 213 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `WiFiConfig.ts` | 80 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `hierarchyStatus.ts` | 3 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `modulePermissions.ts` | 343 | Mongoose model / shared catalogue | Working | Reached by backend tests |
| `ticketWorkflow.ts` | 99 | Mongoose model / shared catalogue | Working | Reached by backend tests |

#### `backend/src/routes/` (24 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `activityLogRoutes.ts` | 10 | Express router | Working | Reached by backend tests |
| `adminRoutes.ts` | 56 | Express router | Working | Reached by backend tests |
| `authRoutes.ts` | 54 | Express router | Working | Reached by backend tests |
| `boardProfileRoutes.ts` | 25 | Express router | Working | Reached by backend tests |
| `bootstrapRoutes.ts` | 12 | Express router | Working | Reached by backend tests |
| `componentRoutes.ts` | 26 | Express router | Working | Reached by backend tests |
| `consoleDashboardRoutes.ts` | 37 | Express router | Working | Reached by backend tests |
| `controllerRoutes.ts` | 72 | Express router | Working | Reached by backend tests |
| `deviceRoutes.ts` | 48 | Express router | Working | Reached by backend tests |
| `groundCalibrationRoutes.ts` | 47 | Express router | Working | Reached by backend tests |
| `groundMonitoringRoutes.ts` | 61 | Express router | Working | Reached by backend tests |
| `health.ts` | 37 | Express router | Working | Reached by backend tests |
| `hierarchyRoutes.ts` | 60 | Express router | Working | Reached by backend tests |
| `manifoldRoutes.ts` | 28 | Express router | Working | Reached by backend tests |
| `networkDeviceRoutes.ts` | 30 | Express router | Working | Reached by backend tests |
| `provisioningTokenRoutes.ts` | 14 | Express router | Working | Reached by backend tests |
| `reportRoutes.ts` | 26 | Express router | Working | Reached by backend tests |
| `roleRoutes.ts` | 17 | Express router | Working | Reached by backend tests |
| `teamRoutes.ts` | 18 | Express router | Working | Reached by backend tests |
| `ticketRoutes.ts` | 40 | Express router | Working | Reached by backend tests |
| `ttnRoutes.ts` | 88 | Express router | Working | Reached by backend tests |
| `ttnWebhookRoutes.ts` | 397 | Express router | Working | Reached by backend tests |
| `valveRoutes.ts` | 53 | Express router | Working | Reached by backend tests |
| `wifiRoutes.ts` | 21 | Express router | Working | Reached by backend tests |

#### `backend/src/services/` (39 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `alarmDomain.ts` | 278 | Domain / integration service | Working | Reached by backend tests |
| `awsIotService.ts` | 226 | Domain / integration service | Untested | No test reaches it (MQTT_MODE=aws) |
| `boardProfiles.ts` | 140 | Domain / integration service | Working | Reached by backend tests |
| `brokerProvisioning.ts` | 143 | Domain / integration service | Working | Reached by backend tests |
| `controllerAlarmEngine.ts` | 403 | Domain / integration service | Working | Reached by backend tests |
| `controllerAlarmRules.ts` | 154 | Domain / integration service | Working | Reached by backend tests |
| `controllerCredentials.ts` | 63 | Domain / integration service | Working | Reached by backend tests |
| `controllerInterlocks.ts` | 148 | Domain / integration service | Working | Reached by backend tests |
| `controllerPresence.ts` | 435 | Domain / integration service | Working | Reached by backend tests |
| `controllerProtocol.ts` | 590 | Domain / integration service | Working | Reached by backend tests |
| `controllerService.ts` | 1046 | Domain / integration service | Working | Reached by backend tests |
| `controllerSubscription.ts` | 81 | Domain / integration service | Working | Reached by backend tests |
| `deviceOfflineSweep.ts` | 33 | Domain / integration service | Working | Reached by backend tests |
| `emailService.ts` | 244 | Domain / integration service | Working | Reached by backend tests |
| `glt500tCalibration.ts` | 448 | Domain / integration service | Working | Reached by backend tests |
| `groundCalibrationStore.ts` | 111 | Domain / integration service | Working | Reached by backend tests |
| `groundMonitoringMqttService.ts` | 961 | Domain / integration service | Working | Reached by backend tests |
| `groundSiteAccess.ts` | 129 | Domain / integration service | Working | Reached by backend tests |
| `gsmMqttService.ts` | 147 | Domain / integration service | Working | Reached by backend tests |
| `gsmPayload.ts` | 114 | Domain / integration service | Working | Reached by backend tests |
| `hardwareCatalog.ts` | 389 | Domain / integration service | Working | Reached by backend tests |
| `hierarchyScope.ts` | 152 | Domain / integration service | Working | Reached by backend tests |
| `mqttAcl.ts` | 287 | Domain / integration service | Working | Default-deny ACL: anonymous never subscribes (:129); devices may subscribe only to `devices/{id}/control` and `manifolds/{m}/command` (:99-101). Enforcing side of H-01 and M-07 |
| `mqttBrokerPolicy.ts` | 49 | Domain / integration service | Working | Reached by backend tests |
| `mqttListenError.ts` | 33 | Domain / integration service | Working | Reached by backend tests |
| `mqttTlsListener.ts` | 62 | Domain / integration service | Working | Reached by backend tests |
| `provisioning.ts` | 77 | Domain / integration service | Working | Reached by backend tests |
| `provisioningInbox.ts` | 21 | Domain / integration service | Working | Reached by backend tests |
| `redis.ts` | 222 | Domain / integration service | Working | Reached by backend tests |
| `reports/controllerReports.ts` | 252 | Report generation (CSV / XLSX / PDF) | Working | Reached by backend tests |
| `reports/groundReports.ts` | 415 | Report generation (CSV / XLSX / PDF) | Working | Reached by backend tests |
| `reports/pdfLogo.ts` | 129 | Report generation (CSV / XLSX / PDF) | Working | Reached by backend tests |
| `reports/pdfWriter.ts` | 518 | Report generation (CSV / XLSX / PDF) | Working | Reached by backend tests |
| `reports/reportTable.ts` | 157 | Report generation (CSV / XLSX / PDF) | Working | Reached by backend tests |
| `superAdminOverviewService.ts` | 352 | Domain / integration service | Working | Reached by backend tests |
| `ttnMqttService.ts` | 556 | Domain / integration service | Working | Reached by backend tests |
| `ttnService.ts` | 755 | Domain / integration service | Working | Reached by backend tests |
| `ttnSync.ts` | 53 | Domain / integration service | Working | Reached by backend tests |
| `valveCommands.ts` | 313 | Domain / integration service | Working | Reached by backend tests |

#### `backend/src/sockets/` (4 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `controllerSocket.ts` | 65 | Socket.IO room handlers | Working | Reached by backend tests |
| `groundMonitoringSocket.ts` | 182 | Socket.IO room handlers | Working | Reached by backend tests |
| `provisioningSocket.ts` | 37 | Socket.IO room handlers | Working | Reached by backend tests |
| `resourceSocket.ts` | 142 | Socket.IO room handlers | Working | Reached by backend tests |

#### `backend/src/types/` (1 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `aws-iot-device-sdk-v2.d.ts` | 36 | Type declarations | Untested | Type declarations only |

#### `backend/src/utils/` (14 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `apiKeys.ts` | 46 | Utility | Working | Reached by backend tests |
| `auditSanitize.ts` | 53 | Utility | Working | Reached by backend tests |
| `corsPolicy.ts` | 66 | Utility | Working | Reached by backend tests |
| `encryption.ts` | 40 | Utility | Needs Attention | AES-256-CBC without authentication (:3, :36). L-04 |
| `httpErrors.ts` | 29 | Utility | Working | Reached by backend tests |
| `logActivity.ts` | 40 | Utility | Working | Reached by backend tests |
| `queryParams.ts` | 51 | Utility | Working | Reached by backend tests |
| `realtimeEvents.ts` | 92 | Utility | Working | Reached by backend tests |
| `refreshSession.ts` | 160 | Utility | Working | Reached by backend tests |
| `requestMeta.ts` | 114 | Utility | Working | Reached by backend tests |
| `retention.ts` | 96 | Utility | Partial | GroundTelemetry retention defaults to keep-forever (:32); ValveCommand has no retention spec. L-09 |
| `tokens.ts` | 202 | Utility | Needs Attention | Legacy access tokens (no type/iss/aud) still accepted (:161-163); removal TODO (:26). L-05 |
| `validate.ts` | 123 | Utility | Working | Reached by backend tests |
| `validateEnv.ts` | 227 | Utility | Working | Reached by backend tests |

#### `docs/` (11 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `DEPLOYMENT-FREE.md` | 294 | Documentation | Working |  |
| `DEPLOYMENT.md` | 214 | Documentation | Working |  |
| `README.md` | 28 | Documentation | Needs Attention | Index omits 6 of the other docs. L-14 |
| `api-reference.md` | 635 | Documentation | Needs Attention | Last changed 2026-01-18; no mention of /api/controllers, /api/hierarchy, /api/reports, /api/ground-monitoring, /api/tickets, /api/teams, /api/roles and 4 more groups. L-14 |
| `architecture.md` | 261 | Documentation | Working |  |
| `audit-theme-d2.md` | 117 | Documentation | Working |  |
| `controllers-4g.md` | 797 | Documentation | Working |  |
| `device-data-retention.md` | 69 | Documentation | Working |  |
| `glt500t-calibration.md` | 179 | Documentation | Working |  |
| `ground-monitoring-broker-migration.md` | 144 | Documentation | Working |  |
| `setup.md` | 214 | Documentation | Working |  |

#### `docs/audit/` (2 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `FULL_PROJECT_AUDIT.md` | 647 | Documentation | Working | This report (replaces the 2026-12-12 audit of 45f71c7) |
| `SPACEIOT_PROJECT_AUDIT_REPORT.md` | 201 | Documentation | Working |  |

#### `esp32/` (7 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `README.md` | 43 | Legacy ESP32 sketch / doc | Needs Attention | Lists 3 of the 5 sketches. L-14 |
| `SCADA_TEST_SETUP.md` | 118 | Legacy ESP32 sketch / doc | Working |  |
| `device.ino` | 581 | Legacy ESP32 sketch / doc | Needs Attention | Empty MQTT user (:361, :540), plaintext MQTT 1883 (:360), about 350 lines of commented-out duplicate code. H-01, L-13 |
| `dynamic_wifi_device.ino` | 581 | Legacy ESP32 sketch / doc | Needs Attention | Empty MQTT user (:45, :522); API key sent over plain HTTP (:301-308); fixed, weak default AP password (:50, :378). H-01, M-09 |
| `esp32_wifi_device.ino` | 704 | Legacy ESP32 sketch / doc | Needs Attention | Empty MQTT user (:42, :418); plaintext MQTT (:41). H-01 |
| `manifold_controller.ino` | 641 | Legacy ESP32 sketch / doc | Needs Attention | Connects to MQTT with no username or password (:254). The broker refuses anonymous clients and never lets them subscribe, so valve commands cannot arrive. H-01 |
| `scada_device.ino` | 798 | Legacy ESP32 sketch / doc | Untested | Credentialed MQTT (:522) and CA-verified TLS (:357, :515): the only legacy sketch that works with the ACL. No host test |

#### `firmware/groundwater_glt500t/` (10 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `README.md` | 228 | GLT500T groundwater firmware | Working |  |
| `glt500t_calibration.h` | 677 | GLT500T groundwater firmware | Working | NVS host test passed; the three copies are byte-identical |
| `glt500t_ec200u/glt500t_calibration.h` | 677 | GLT500T groundwater firmware | Working | NVS host test passed; the three copies are byte-identical |
| `glt500t_ec200u/glt500t_ec200u.ino` | 950 | GLT500T groundwater firmware | Needs Attention | Broker certificate not verified by default: `MQTT_TLS_VERIFY_SERVER 0` (:75, :522-523). M-08 |
| `glt500t_wifi/glt500t_calibration.h` | 677 | GLT500T groundwater firmware | Working | NVS host test passed; the three copies are byte-identical |
| `glt500t_wifi/glt500t_wifi.ino` | 329 | GLT500T groundwater firmware | Untested | CA-verified TLS; real values come from a git-ignored header (:40-41); committed values are placeholders |
| `host_tests/glt500t_nvs_test.cpp` | 268 | Firmware host test | Working | Host tests passed in this audit |
| `host_tests/run_tests.sh` | 13 | Firmware host test | Working | Host tests passed in this audit |
| `host_tests/stubs/Arduino.h` | 9 | Firmware host test | Working | Host tests passed in this audit |
| `host_tests/stubs/Preferences.h` | 74 | Firmware host test | Working | Host tests passed in this audit |

#### `firmware/libraries/SpaceIoT/` (38 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `.gitignore` | 2 | Library metadata / docs | Working |  |
| `README.md` | 195 | Library metadata / docs | Working |  |
| `examples/ATmega328P_4G_SCADA/ATmega328P_4G_SCADA.ino` | 146 | Library example sketch | Untested | Arduino sketch; not compiled or host-tested in this audit |
| `examples/ATmega328P_4G_SCADA/config.example.h` | 69 | Library example sketch | Working |  |
| `examples/ESP32_4G_SCADA/ESP32_4G_SCADA.ino` | 114 | Library example sketch | Untested | Arduino sketch; not compiled or host-tested in this audit |
| `examples/ESP32_4G_SCADA/config.example.h` | 69 | Library example sketch | Working |  |
| `extras/host_tests/MockModem.h` | 102 | Firmware host test | Working | Host tests passed in this audit |
| `extras/host_tests/board_smoke.cpp` | 71 | Firmware host test | Working | Host tests passed in this audit |
| `extras/host_tests/run_tests.sh` | 24 | Firmware host test | Working | Host tests passed in this audit |
| `extras/host_tests/sketch_host/ESP8266WiFi.h` | 6 | Firmware host test | Working | Host tests passed in this audit |
| `extras/host_tests/sketch_host/SoftwareSerial.h` | 7 | Firmware host test | Working | Host tests passed in this audit |
| `extras/host_tests/sketch_host/esp_mac.h` | 2 | Firmware host test | Working | Host tests passed in this audit |
| `extras/host_tests/sketch_host/esp_system.h` | 2 | Firmware host test | Working | Host tests passed in this audit |
| `extras/host_tests/sketch_host/sketch_host.cpp` | 121 | Firmware host test | Working | Host tests passed in this audit |
| `extras/host_tests/test_fibocom_neoway.inc` | 464 | Firmware host test | Working | Host tests passed in this audit |
| `extras/host_tests/test_main.cpp` | 669 | Firmware host test | Working | Host tests passed in this audit |
| `extras/host_tests/test_simcom.inc` | 316 | Firmware host test | Working | Host tests passed in this audit |
| `library.properties` | 10 | Library metadata / docs | Working |  |
| `src/AtTransport.cpp` | 381 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/AtTransport.h` | 108 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/SpaceIoT.cpp` | 424 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/SpaceIoT.h` | 219 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/SpaceIoTBoard.h` | 192 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/SpaceIoTConfig.h` | 99 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/SpaceIoTDefs.h` | 9 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/SpaceIoTModem.h` | 83 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/SpaceIoTPlatform.h` | 113 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/StorageAdapter.h` | 166 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/drivers/FibocomDriver.cpp` | 199 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/drivers/FibocomDriver.h` | 60 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/drivers/ModemCommon.cpp` | 184 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/drivers/ModemCommon.h` | 59 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/drivers/NeowayDriver.cpp` | 317 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/drivers/NeowayDriver.h` | 69 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/drivers/QuectelDriver.cpp` | 383 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/drivers/QuectelDriver.h` | 60 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/drivers/SimComDriver.cpp` | 319 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |
| `src/drivers/SimComDriver.h` | 71 | SpaceIoT modem library source | Working | Covered by the host tests (28 tests, 554 checks) |

#### `firmware/spaceiot_4g_io_controller/` (3 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `.gitignore` | 3 | 4G I/O controller firmware | Working |  |
| `config.example.h` | 79 | 4G I/O controller firmware | Working | Template, not modified. TLS on (:63), fail-safe 300 s (:79) |
| `spaceiot_4g_io_controller.ino` | 812 | 4G I/O controller firmware | Untested | Watchdog (:40, :173), fail-safe (:65-70, :768), last will (:662-666), TLS (:643-651). Arduino-only; the sketch itself has no host test |

#### `frontend/` (11 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `.env.local.example` | 28 | Frontend config | Working |  |
| `.eslintrc.json` | 7 | Frontend config | Working |  |
| `.gitignore` | 43 | Frontend config | Working |  |
| `README.md` | 20 | Frontend config | Working |  |
| `next.config.js` | 210 | Frontend config | Needs Attention | CSP keeps `script-src 'unsafe-inline'` (:57) while the access token lives in localStorage. M-02 |
| `package-lock.json` | 9491 | Frontend config | Working |  |
| `package.json` | 78 | Frontend config | Working |  |
| `postcss.config.js` | 6 | Frontend config | Working |  |
| `tailwind.config.js` | 164 | Frontend config | Working |  |
| `tsconfig.json` | 27 | Frontend config | Working |  |
| `vercel.json` | 40 | Frontend config | Working |  |

#### `frontend/.vscode/` (1 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `settings.json` | 15 | Frontend config | Needs Attention | Tracked although `.vscode/` is git-ignored. L-16 |

#### `frontend/public/` (10 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `ground-monitoring/glt500t-calibration.js` | 334 | Sandboxed Ground Monitoring HMI (static) | Working |  |
| `ground-monitoring/index.html` | 1338 | Sandboxed Ground Monitoring HMI (static) | Working |  |
| `icon.png` | bin | PWA / static asset | Working |  |
| `icons/apple-touch-icon.png` | bin | PWA / static asset | Working |  |
| `icons/icon-192.png` | bin | PWA / static asset | Working |  |
| `icons/icon-512.png` | bin | PWA / static asset | Working |  |
| `icons/icon-maskable-512.png` | bin | PWA / static asset | Working |  |
| `manifest.webmanifest` | 20 | PWA / static asset | Working |  |
| `offline.html` | 60 | PWA / static asset | Working |  |
| `sw.js` | 73 | PWA / static asset | Working |  |

#### `frontend/src/app/` (39 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `admin/page.tsx` | 962 | Next.js page | Working | Reached by frontend tests |
| `command-area-map/page.tsx` | 229 | Next.js page | Working | Reached by frontend tests |
| `console/[id]/page.tsx` | 430 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `console/page.tsx` | 193 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `dashboard/page.tsx` | 198 | Next.js page | Working | Reached by frontend tests |
| `device/wifi/page.tsx` | 598 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `devices/[id]/page.tsx` | 684 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `devices/page.tsx` | 2022 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `documentation/page.tsx` | 898 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `documents/page.tsx` | 63 | Next.js page | Partial | Honest placeholder: no document storage exists (:7-8, :39) |
| `error.tsx` | 62 | App shell / global | Untested | Type-checked, linted and built; no test reaches it |
| `favicon.ico` | bin | App shell / global | Working |  |
| `forgot-password/page.tsx` | 196 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `globals.css` | 2744 | App shell / global | Working |  |
| `layout.tsx` | 90 | App shell / global | Untested | Type-checked, linted and built; no test reaches it |
| `login/page.tsx` | 544 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `manifolds/[id]/page.tsx` | 3345 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `manifolds/create/page.tsx` | 568 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `manifolds/page.tsx` | 5 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `not-found.tsx` | 103 | App shell / global | Untested | Type-checked, linted and built; no test reaches it |
| `oms/page.tsx` | 738 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `onboarding/page.tsx` | 338 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `page.tsx` | 1213 | Next.js page | Working | Reached by frontend tests |
| `register/page.tsx` | 636 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `reports/page.tsx` | 1051 | Next.js page | Working | Reached by frontend tests |
| `reset-password/page.tsx` | 242 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `scada/controllers/[id]/page.tsx` | 528 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `scada/controllers/page.tsx` | 521 | Next.js page | Working | Reached by frontend tests |
| `scada/ground-monitoring/page.tsx` | 180 | Next.js page | Working | Reached by frontend tests |
| `scada/hierarchy/page.tsx` | 21 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `scada/page.tsx` | 856 | Next.js page | Working | Reached by frontend tests |
| `scada/provisioning/page.tsx` | 69 | Next.js page | Working | Reached by frontend tests |
| `settings/page.tsx` | 688 | Next.js page | Needs Attention | 2FA section is also shown to Google accounts (:386, after the Google-only branch :320-376), where it is never enforced. H-03 |
| `sld/page.tsx` | 107 | Next.js page | Working | Reached by frontend tests |
| `tickets/[id]/page.tsx` | 887 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `tickets/page.tsx` | 655 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `tickets/shared.ts` | 57 | App shell / global | Working | Reached by frontend tests |
| `ttn/page.tsx` | 2408 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |
| `verify-otp/page.tsx` | 256 | Next.js page | Untested | Type-checked, linted and built; no test reaches it |

#### `frontend/src/components/` (138 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `AnimatedBackground.tsx` | 136 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `AppSidebar.tsx` | 479 | React component | Working | Reached by frontend tests |
| `AppTopBar.tsx` | 379 | React component | Working | Reached by frontend tests |
| `AuthGuard.tsx` | 89 | React component | Working | Reached by frontend tests |
| `Dashboard.tsx` | 504 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `Footer.tsx` | 238 | React component | Working | Reached by frontend tests |
| `GoogleAuthButton.tsx` | 163 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `MainLayout.tsx` | 71 | React component | Working | Reached by frontend tests |
| `Manifold3DViewer.tsx` | 615 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `ManifoldDiagram.tsx` | 318 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `ModernDeviceCard.tsx` | 1065 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `Navbar.tsx` | 516 | React component | Working | Reached by frontend tests |
| `OtpInput.tsx` | 112 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `ParticleBackground.tsx` | 284 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `PasswordStrength.tsx` | 63 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `Providers.tsx` | 53 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `PwaManager.tsx` | 128 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `RoleBadge.tsx` | 61 | React component | Working | Reached by frontend tests |
| `RoleGuard.tsx` | 63 | React component | Working | Reached by frontend tests |
| `ThemeToggle.tsx` | 22 | React component | Working | Reached by frontend tests |
| `WidgetContent.tsx` | 96 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `admin/AdminUserForms.tsx` | 935 | React component | Working | Reached by frontend tests |
| `admin/GroundSiteAccessPanel.tsx` | 205 | React component | Working | Reached by frontend tests |
| `admin/SuperAdminOverview.tsx` | 309 | React component | Working | Reached by frontend tests |
| `admin/UserGroundSitesSection.tsx` | 110 | React component | Working | Reached by frontend tests |
| `console/AddWidgetPanel.tsx` | 81 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/ConsoleAlertToast.tsx` | 87 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/CreateDashboardModal.tsx` | 213 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/WidgetConfigPanel.tsx` | 387 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/WidgetRenderer.tsx` | 125 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/BarChartWidget.tsx` | 75 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/ButtonWidget.tsx` | 80 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/ChartWidget.tsx` | 57 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/GaugeWidget.tsx` | 80 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/InputStatusWidget.tsx` | 53 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/LEDWidget.tsx` | 71 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/MapWidget.tsx` | 87 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/PressureGaugeWidget.tsx` | 94 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/ProgressWidget.tsx` | 83 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/RelayGridWidget.tsx` | 111 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/SliderWidget.tsx` | 85 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/StatWidget.tsx` | 88 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/SwitchWidget.tsx` | 80 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/TerminalWidget.tsx` | 58 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/ValueWidget.tsx` | 55 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `console/widgets/shared/sendControl.ts` | 63 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `controllers/ControllerAlarmsPanel.tsx` | 132 | React component | Working | Reached by frontend tests |
| `controllers/ControllerConfigBanner.tsx` | 33 | React component | Working | Reached by frontend tests |
| `controllers/ControllerLinkBadge.tsx` | 49 | React component | Working | Reached by frontend tests |
| `controllers/ControllerList.tsx` | 169 | React component | Working | Reached by frontend tests |
| `controllers/ControllerPresenceBadge.tsx` | 46 | React component | Working | Reached by frontend tests |
| `controllers/ControllerRegistry.tsx` | 277 | React component | Working | Reached by frontend tests |
| `controllers/ControllerSummaryCards.tsx` | 54 | React component | Working | Reached by frontend tests |
| `controllers/CredentialsDialog.tsx` | 247 | React component | Working | Reached by frontend tests |
| `controllers/RegisterControllerModal.tsx` | 611 | React component | Working | Reached by frontend tests |
| `controllers/detail/AiTrendCharts.tsx` | 242 | React component | Working | Reached by frontend tests |
| `controllers/detail/AnalogPanel.tsx` | 114 | React component | Working | Reached by frontend tests |
| `controllers/detail/ChannelConfigDialog.tsx` | 208 | React component | Working | Reached by frontend tests |
| `controllers/detail/CommandHistoryPanel.tsx` | 68 | React component | Working | Reached by frontend tests |
| `controllers/detail/ControllerDetailHeader.tsx` | 94 | React component | Working | Reached by frontend tests |
| `controllers/detail/ControllerExportPanel.tsx` | 62 | React component | Working | Reached by frontend tests |
| `controllers/detail/DetailCard.tsx` | 50 | React component | Working | Reached by frontend tests |
| `controllers/detail/DigitalIoPanel.tsx` | 166 | React component | Working | Reached by frontend tests |
| `controllers/detail/DioHistoryStrip.tsx` | 107 | React component | Working | Reached by frontend tests |
| `controllers/detail/InfoPanels.tsx` | 139 | React component | Working | Reached by frontend tests |
| `controllers/detail/InterlockConfigDialog.tsx` | 206 | React component | Working | Reached by frontend tests |
| `controllers/detail/OutputCommandDialog.tsx` | 141 | React component | Working | Reached by frontend tests |
| `dashboard/ActivityFeed.tsx` | 62 | React component | Working | Reached by frontend tests |
| `dashboard/AlertsPanel.tsx` | 207 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `dashboard/AnalyticsChart.tsx` | 244 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `dashboard/ControllerLiveBridge.tsx` | 45 | React component | Working | Reached by frontend tests |
| `dashboard/ControllerOverview.tsx` | 147 | React component | Working | Reached by frontend tests |
| `dashboard/DashboardLiveSection.tsx` | 194 | React component | Working | Reached by frontend tests |
| `dashboard/DashboardPanels.tsx` | 170 | React component | Working | Reached by frontend tests |
| `dashboard/DeviceStatusGrid.tsx` | 217 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `dashboard/KpiTile.tsx` | 77 | React component | Working | Reached by frontend tests |
| `dashboard/ManifoldOverview.tsx` | 206 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `dashboard/RecentActivity.tsx` | 146 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `dashboard/StatsCard.tsx` | 125 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `dashboard/SystemHealthMonitor.tsx` | 241 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `dashboard/index.ts` | 7 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `fleet/BoardProfileLibrary.tsx` | 363 | React component | Working | Reached by frontend tests |
| `fleet/BulkImportModal.tsx` | 154 | React component | Working | Reached by frontend tests |
| `fleet/ConfigHCard.tsx` | 138 | React component | Working | Reached by frontend tests |
| `fleet/FirmwareFilesPanel.tsx` | 124 | React component | Working | Reached by frontend tests |
| `fleet/PendingDevicesInbox.tsx` | 410 | React component | Working | Reached by frontend tests |
| `fleet/ProvisioningDialogs.tsx` | 133 | React component | Working | Reached by frontend tests |
| `fleet/ProvisioningTokensManager.tsx` | 189 | React component | Working | Reached by frontend tests |
| `gis/AssetMap.tsx` | 139 | React component | Working | Reached by frontend tests |
| `ground-monitoring/GroundSitesManagerDialog.tsx` | 434 | React component | Working | Reached by frontend tests |
| `ground-monitoring/ManageGroundSitesButton.tsx` | 47 | React component | Working | Reached by frontend tests |
| `hero3d/Hero3DScene.tsx` | 300 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/NetworkVisualization.tsx` | 147 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/connections/BezierConnection.tsx` | 104 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/connections/DataFlow.tsx` | 184 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/context/ScrollContext.tsx` | 88 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/effects/AmbientParticles.tsx` | 166 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/effects/BloomEffect.tsx` | 29 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/effects/CinematicParticles.tsx` | 219 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/effects/GlowOrb.tsx` | 143 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/hooks/useAdaptiveQuality.ts` | 156 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/hooks/useNodeHover.ts` | 79 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/hooks/useScrollCamera.ts` | 92 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/index.ts` | 32 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/nodes/NetworkNode.tsx` | 124 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/nodes/NodeCluster.tsx` | 167 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/ui/NodeTooltip.tsx` | 95 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hero3d/utils/networkGenerator.ts` | 222 | 3D landing-page visual | Untested | Type-checked, linted and built; no test reaches it |
| `hierarchy/HierarchyManager.tsx` | 304 | React component | Working | Reached by frontend tests |
| `hierarchy/HierarchyScopeFilter.tsx` | 82 | React component | Working | Reached by frontend tests |
| `network-devices/AddDeviceModal.tsx` | 531 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `network-devices/BluetoothCard.tsx` | 57 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `network-devices/DeviceSection.tsx` | 176 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `network-devices/DeviceShared.tsx` | 303 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `network-devices/GSMCard.tsx` | 128 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `network-devices/LoRaWANCard.tsx` | 116 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `network-devices/LoRaWANDevicePanel.tsx` | 657 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `network-devices/ScadaDeviceCard.tsx` | 327 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `network-devices/WiFiCard.tsx` | 385 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `oms/CommandAreaMap.tsx` | 144 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `reports/ControllerReportsPanel.tsx` | 181 | React component | Working | Reached by frontend tests |
| `reports/GroundPreviewPager.tsx` | 52 | React component | Working | Reached by frontend tests |
| `sld/SldCanvas.tsx` | 213 | React component | Working | Reached by frontend tests |
| `ui/animated-element.tsx` | 243 | UI primitive | Untested | Type-checked, linted and built; no test reaches it |
| `ui/badge.tsx` | 39 | UI primitive | Untested | Type-checked, linted and built; no test reaches it |
| `ui/button.tsx` | 92 | UI primitive | Working | Reached by frontend tests |
| `ui/card.tsx` | 113 | UI primitive | Untested | Type-checked, linted and built; no test reaches it |
| `ui/input.tsx` | 24 | UI primitive | Untested | Type-checked, linted and built; no test reaches it |
| `ui/progress.tsx` | 33 | UI primitive | Untested | Type-checked, linted and built; no test reaches it |
| `ui/slider.tsx` | 134 | UI primitive | Untested | Type-checked, linted and built; no test reaches it |
| `ui/switch.tsx` | 96 | UI primitive | Untested | Type-checked, linted and built; no test reaches it |
| `ui/tabs.tsx` | 55 | UI primitive | Untested | Type-checked, linted and built; no test reaches it |
| `widgets/Button.tsx` | 24 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `widgets/Chart.tsx` | 34 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `widgets/Gauge.tsx` | 49 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `widgets/Slider.tsx` | 48 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `widgets/Switch.tsx` | 26 | React component | Untested | Type-checked, linted and built; no test reaches it |
| `widgets/Value.tsx` | 26 | React component | Untested | Type-checked, linted and built; no test reaches it |

#### `frontend/src/hooks/` (11 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `useAssetOverview.ts` | 77 | React hook | Working | Reached by frontend tests |
| `useCanControlEquipment.ts` | 8 | React hook | Working | Reached by frontend tests |
| `useConsoleSocket.ts` | 265 | React hook | Untested | Type-checked, linted and built; no test reaches it |
| `useControllerListSocket.ts` | 190 | React hook | Working | Reached by frontend tests |
| `useGroundOverview.ts` | 133 | React hook | Working | Reached by frontend tests |
| `useHasStoredToken.ts` | 24 | React hook | Working | Reached by frontend tests |
| `useManifoldSimulation.ts` | 198 | React hook | Partial | The simulation hook is never called; only its types and colour helper are imported. L-15 |
| `useMonotonicNow.ts` | 17 | React hook | Working | Reached by frontend tests |
| `usePendingInbox.ts` | 110 | React hook | Working | Reached by frontend tests |
| `useRole.ts` | 230 | React hook | Working | Reached by frontend tests |
| `useSocketTTN.ts` | 203 | React hook | Untested | Type-checked, linted and built; no test reaches it |

#### `frontend/src/lib/` (41 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `adminPanel.ts` | 166 | Client library / API helper | Working | Reached by frontend tests |
| `animations.ts` | 155 | Client library / API helper | Working | Reached by frontend tests |
| `apiFetch.ts` | 265 | Client library / API helper | Working | Access token read from localStorage (:5, :65); refresh token is cookie-only (:21). Context for M-02 |
| `assetOverview.ts` | 562 | Client library / API helper | Working | Reached by frontend tests |
| `boardProfiles.ts` | 339 | Client library / API helper | Working | Reached by frontend tests |
| `config.ts` | 241 | Client library / API helper | Working | Reached by frontend tests |
| `controllerAlarms.ts` | 136 | Client library / API helper | Working | Reached by frontend tests |
| `controllerChannels.ts` | 337 | Client library / API helper | Working | Reached by frontend tests |
| `controllerCommands.ts` | 80 | Client library / API helper | Working | Reached by frontend tests |
| `controllerFeatureFlags.ts` | 40 | Client library / API helper | Working | Reached by frontend tests |
| `controllerInterlocks.ts` | 177 | Client library / API helper | Working | Reached by frontend tests |
| `controllerPresence.ts` | 115 | Client library / API helper | Working | Reached by frontend tests |
| `controllerRegistry.ts` | 214 | Client library / API helper | Working | Reached by frontend tests |
| `controllerRegistryApi.ts` | 94 | Client library / API helper | Working | Reached by frontend tests |
| `controllerStatus.ts` | 262 | Client library / API helper | Working | Reached by frontend tests |
| `controllerTrends.ts` | 118 | Client library / API helper | Working | Reached by frontend tests |
| `csvImport.ts` | 122 | Client library / API helper | Working | Reached by frontend tests |
| `dashboard.ts` | 242 | Client library / API helper | Working | Reached by frontend tests |
| `equipmentControl.ts` | 25 | Client library / API helper | Working | Reached by frontend tests |
| `failedLoads.ts` | 11 | Client library / API helper | Working | Reached by frontend tests |
| `firmwareTemplates.ts` | 510 | Client library / API helper | Working | Reached by frontend tests |
| `groundCalibrationBridge.ts` | 446 | Client library / API helper | Working | Reached by frontend tests |
| `groundReports.ts` | 341 | Client library / API helper | Working | Reached by frontend tests |
| `groundSiteAccess.ts` | 179 | Client library / API helper | Working | Reached by frontend tests |
| `groundSites.ts` | 331 | Client library / API helper | Working | Reached by frontend tests |
| `hardwareCatalog.ts` | 389 | Client library / API helper | Working | Reached by frontend tests |
| `hierarchy.ts` | 262 | Client library / API helper | Working | Reached by frontend tests |
| `hierarchyApi.ts` | 31 | Client library / API helper | Working | Reached by frontend tests |
| `modulePermissions.ts` | 466 | Client library / API helper | Working | Reached by frontend tests |
| `pendingInbox.ts` | 197 | Client library / API helper | Working | Reached by frontend tests |
| `provisioning.ts` | 58 | Client library / API helper | Working | Reached by frontend tests |
| `provisioningApi.ts` | 55 | Client library / API helper | Working | Reached by frontend tests |
| `pwa.ts` | 60 | Client library / API helper | Working | Reached by frontend tests |
| `reportDownload.ts` | 122 | Client library / API helper | Working | Reached by frontend tests |
| `reportExport.ts` | 86 | Client library / API helper | Working | Reached by frontend tests |
| `sldLayout.ts` | 155 | Client library / API helper | Working | Reached by frontend tests |
| `smoothScroll.tsx` | 92 | Client library / API helper | Untested | Type-checked, linted and built; no test reaches it |
| `socket.ts` | 85 | Client library / API helper | Working | Reached by frontend tests |
| `superAdminOverview.ts` | 129 | Client library / API helper | Working | Reached by frontend tests |
| `ticketWorkflow.ts` | 103 | Client library / API helper | Working | Reached by frontend tests |
| `utils.ts` | 6 | Client library / API helper | Working | Reached by frontend tests |

#### `frontend/src/store/` (12 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `StoreProvider.tsx` | 14 | Redux store / slice | Untested | Type-checked, linted and built; no test reaches it |
| `slices/authSlice.ts` | 738 | Redux store / slice | Working | Reached by frontend tests |
| `slices/configSlice.ts` | 60 | Redux store / slice | Working | Reached by frontend tests |
| `slices/consoleSlice.ts` | 414 | Redux store / slice | Working | Reached by frontend tests |
| `slices/controllerSlice.ts` | 781 | Redux store / slice | Working | Reached by frontend tests |
| `slices/dashboardSlice.ts` | 426 | Redux store / slice | Working | Reached by frontend tests |
| `slices/deviceSlice.ts` | 404 | Redux store / slice | Working | Reached by frontend tests |
| `slices/hierarchySlice.ts` | 73 | Redux store / slice | Working | Reached by frontend tests |
| `slices/manifoldSlice.ts` | 871 | Redux store / slice | Working | Reached by frontend tests |
| `slices/networkDeviceSlice.ts` | 266 | Redux store / slice | Working | Reached by frontend tests |
| `slices/ttnSlice.ts` | 1050 | Redux store / slice | Working | Reached by frontend tests |
| `store.ts` | 29 | Redux store / slice | Working | Reached by frontend tests |

#### `frontend/tests/` (40 files)

| File | Lines | Role | Status | Notes |
|---|---:|---|---|---|
| `adminForms.test.mjs` | 362 | Frontend test (node:test) | Working | Suite passed in this audit |
| `adminPanel.test.mjs` | 426 | Frontend test (node:test) | Working | Suite passed in this audit |
| `batch3.test.mjs` | 574 | Frontend test (node:test) | Working | Suite passed in this audit |
| `batchB.test.mjs` | 149 | Frontend test (node:test) | Working | Suite passed in this audit |
| `controllerAlarms.test.mjs` | 198 | Frontend test (node:test) | Working | Suite passed in this audit |
| `controllerChannels.test.mjs` | 115 | Frontend test (node:test) | Working | Suite passed in this audit |
| `controllerCommands.test.mjs` | 60 | Frontend test (node:test) | Working | Suite passed in this audit |
| `controllerPresence.test.mjs` | 83 | Frontend test (node:test) | Working | Suite passed in this audit |
| `controllerRegistry.test.mjs` | 143 | Frontend test (node:test) | Working | Suite passed in this audit |
| `controllerStatus.test.mjs` | 196 | Frontend test (node:test) | Working | Suite passed in this audit |
| `createUserCustomRole.test.mjs` | 138 | Frontend test (node:test) | Working | Suite passed in this audit |
| `customRoles.test.mjs` | 137 | Frontend test (node:test) | Working | Suite passed in this audit |
| `dashboard.test.mjs` | 115 | Frontend test (node:test) | Working | Suite passed in this audit |
| `firmwareCatalog.test.mjs` | 215 | Frontend test (node:test) | Working | Suite passed in this audit |
| `firmwareTemplates.test.mjs` | 255 | Frontend test (node:test) | Working | Suite passed in this audit |
| `fleet.test.mjs` | 188 | Frontend test (node:test) | Working | Suite passed in this audit |
| `groundCalibration.test.mjs` | 827 | Frontend test (node:test) | Working | Suite passed in this audit |
| `groundMonitoring.test.mjs` | 500 | Frontend test (node:test) | Working | Suite passed in this audit |
| `groundReports.test.mjs` | 401 | Frontend test (node:test) | Working | Suite passed in this audit |
| `groundSiteAccess.test.mjs` | 292 | Frontend test (node:test) | Working | Suite passed in this audit |
| `groundSites.test.mjs` | 443 | Frontend test (node:test) | Working | Suite passed in this audit |
| `helpers/adminPageFakes.mjs` | 7 | Test helper | Working | Suite passed in this audit |
| `helpers/adminPageHarness.mjs` | 111 | Test helper | Working | Suite passed in this audit |
| `helpers/componentHarness.mjs` | 101 | Test helper | Working | Suite passed in this audit |
| `helpers/fakeSocket.mjs` | 37 | Test helper | Working | Suite passed in this audit |
| `helpers/groundMonitoringPage.mjs` | 306 | Test helper | Working | Suite passed in this audit |
| `helpers/hookRuntime.mjs` | 144 | Test helper | Working | Suite passed in this audit |
| `helpers/tsResolve.mjs` | 26 | Test helper | Working | Suite passed in this audit |
| `hierarchy.test.mjs` | 211 | Frontend test (node:test) | Working | Suite passed in this audit |
| `ioProfiles.test.mjs` | 271 | Frontend test (node:test) | Working | Suite passed in this audit |
| `modulePermissions.test.mjs` | 336 | Frontend test (node:test) | Working | Suite passed in this audit |
| `phase1.test.mjs` | 68 | Frontend test (node:test) | Working | Suite passed in this audit |
| `phase2c.test.mjs` | 171 | Frontend test (node:test) | Working | Suite passed in this audit |
| `phase3GisSld.test.mjs` | 527 | Frontend test (node:test) | Working | Suite passed in this audit |
| `plugAndApprove.test.mjs` | 277 | Frontend test (node:test) | Working | Suite passed in this audit |
| `pwa.test.mjs` | 332 | Frontend test (node:test) | Working | Suite passed in this audit |
| `scadaReliability.test.mjs` | 66 | Frontend test (node:test) | Working | Suite passed in this audit |
| `sessionAuth.test.mjs` | 567 | Frontend test (node:test) | Working | Suite passed in this audit |
| `superAdminOverview.test.mjs` | 231 | Frontend test (node:test) | Working | Suite passed in this audit |
| `ticketWorkflow.test.mjs` | 114 | Frontend test (node:test) | Working | Suite passed in this audit |

---

## 3. Deep-dive findings by domain

### 3.1 Frontend (`frontend/`)

**What works**
- **Build and checks:** `next build` succeeds (all routes compiled). `tsc --noEmit` and `next lint` report zero errors. `npm audit --omit=dev` finds 0 vulnerabilities.
- **Session handling:**
  - The refresh token is cookie-only. `lib/apiFetch.ts:21` says so, and boot code moves any legacy value out of `localStorage` (`lib/apiFetch.ts:81-96`).
  - Concurrent 401s share one refresh. `tests/sessionAuth.test.mjs` passes and also forbids hand-built `Authorization` headers.
- **No XSS sinks:** no `dangerouslySetInnerHTML`, `eval` or `new Function` anywhere in `frontend/src` (searched).
- **Ground Monitoring HMI:** it is sandboxed without `allow-same-origin`, has `connect-src 'none'`, and receives data only over `postMessage` (`next.config.js:81-93`, `vercel.json:28-32`). It cannot read the app's tokens.
- **Honest pages:** pages that have no backend say so instead of showing fake data (`app/documents/page.tsx:7-8, :39`).

**Findings**
- **M-02: access token in `localStorage` under a CSP that allows inline scripts.**
  - `next.config.js:57` keeps `script-src 'unsafe-inline'`, for Next's bootstrap scripts.
  - `lib/apiFetch.ts:5, :65` reads the access token from `localStorage`.
  - So any HTML-injection bug becomes a 15-minute token theft. Third-party script origins are still blocked, which limits the damage.
- **H-03 (UI side):** the 2FA card is rendered for Google accounts too. It sits at `app/settings/page.tsx:386`, after the Google-only branch at `:320-376`. But Google sign-in never asks for the code (see §3.5).
- **L-15:** `hooks/useManifoldSimulation.ts:62` exports a simulation hook that nothing calls. Only its types and colour helper are imported (`components/Manifold3DViewer.tsx:7-8`).
- **Coverage:** 112 `src` files, mainly large pages, are only type-checked and built. Examples: `manifolds/[id]/page.tsx` (3,345 lines), `ttn/page.tsx` (2,408), `devices/page.tsx` (2,022). This is a regression risk, not a defect.
- **Tooling:** `next lint` prints a deprecation notice (it is removed in Next 16). See L-12.

### 3.2 Backend / API (`backend/src/`)

**What works**
- **Routers:** every router that serves user data runs `auth` first, then page or module checks (`requirePage`, `requireModule`). Equipment actions also need a control role (`requireEquipmentControlRole`, `middleware/authorize.ts:85-99`), and engineering actions an engineering role (`:108-118`).
- **Ownership:** handlers load the record, then check it (for example `controllers/componentController.ts:76-92`, `controllers/valveController.ts:110-125`).
- **Device-facing routes:** they are mounted before CORS with their own limits and secrets: registration, the TTN webhook with a constant-time secret, and bootstrap (`server.ts:138-146`).
- **Errors:** a final handler returns JSON without internal details (`server.ts:773-789`).
- **Shutdown:** graceful, with a hard timeout (`server.ts:995-1052`).
- **Rate limiting:** global and per route. Login and refresh limiters are keyed by IP; per-user limiters protect 2FA and password changes (`middleware/rateLimiter.ts:179-250, :289-292`).

**Findings**
- **H-02: legacy relay and setpoint control has no command lifecycle** (`controllers/deviceController.ts:250-273`).
  - It publishes at **QoS 1** (`:257`), so the broker may redeliver after a reconnect. Valve commands are deliberately QoS 0 (`services/valveCommands.ts:75-85`), and so are 4G commands (`server.ts:888-896`).
  - It has no command id, ACK or expiry, yet emits `controlAck` straight away (`:273`).
  - It sets `device.lastSeen` when the **backend** sends (`:263`), which hides an offline device from the offline sweep.
  - The topic can be `${device.mqttTopic}/control` (`:250-252`). The ACL only lets a device subscribe to `devices/{deviceId}/control` (`services/mqttAcl.ts:99-101`).
- **M-05: per-message database work on the MQTT hot path.**
  - For an unknown device, every `devices/+/online` message runs `Device.find({}, 'mqttTopic')` over the whole collection (`server.ts:225`). The query runs even when debug logging is off; only the log line is gated.
  - Every unmatched message also runs a case-insensitive suffix regex, which cannot use an index (`server.ts:211, :259`).
- **M-06: 4G controllers run on one instance only.** State, queues and timers live in process memory (`services/controllerService.ts:5, :188-190`, logged at `server.ts:908`). A restart drops live state, and the service cannot scale out or fail over. Redis is used only for rate limits, the sweep leader and Socket.IO rooms (`server.ts:799-815, :955-965`).
- **M-07: valve mode and alarm configuration never reach the device.**
  - `controllers/valveController.ts:259` and `:347` publish to `manifolds/{id}/config`.
  - The device ACL allows only `manifolds/{m}/command` (`services/mqttAcl.ts:99-101`).
  - The manifold firmware subscribes only to `/command` (`esp32/manifold_controller.ino:258-259`).
  - The UI still shows the change as applied.
- **L-03:** the 403 body echoes `requiredRoles` and `currentRole` (`middleware/authorize.ts:46-47`).
- **L-06:** owner-scoped lists have no pagination: `controllers/deviceController.ts:126`, `controllers/networkDeviceController.ts:30`, `controllers/ttnController.ts:40`.
- **L-08:** `forceHttps` builds the redirect from the `Host` header (`middleware/securityHeaders.ts:54`). That is safe behind Railway, but not on any other proxy.
- **Untested:** `server.ts` (1,072 lines: MQTT dispatch, start-up, shutdown) is not reached by any test (L-10).

### 3.3 MongoDB models (`backend/src/models/`)

**What works**
- **Indexes:** they match the query patterns: owner, compound status and time, unique partial indexes on controller identity (`models/NetworkDevice.ts:400-429`), and a unique open-alarm fingerprint (`models/Alarm.ts:111`).
- **Retention:** TTL retention is synced at start-up for DeviceData, ActivityLog, ControllerCommand, Alarm and GroundTelemetry (`server.ts:828-848`, `utils/retention.ts:29-32`). TTN uplinks and downlinks expire after 30 days (`models/TTNUplink.ts:152`, `models/TTNDownlink.ts:102`).
- **Secrets at rest:**
  - stored hashed: passwords (bcrypt, `models/User.ts:416-427`), refresh tokens (SHA-256, `utils/refreshSession.ts:35`), reset tokens (`controllers/authController.ts:813-814`), OTPs (`models/OTP.ts:49-51`) and device API keys (`services/mqttBrokerPolicy.ts:39-43`);
  - stored encrypted: TTN API keys (`models/TTNApplication.ts:81`);
  - never serialised to the client: password, TOTP secret, backup codes and refresh tokens are removed by `toJSON` (`models/User.ts:437-444`).

**Findings**
- **M-04:** the TOTP seed is stored in plaintext (`models/User.ts:329-331`, written at `controllers/authController.ts:972`). Anyone with a database read can generate valid codes.
- **L-07: duplicate indexes.** `models/Role.ts:38` is `unique` and `:49` adds `{ slug: 1 }` again. `models/TTNApplication.ts:26` is `unique` and `:92` does the same. Mongoose warns at start-up and the server keeps a redundant index.
- **L-09: retention gaps.** GroundTelemetry is kept forever by default (`utils/retention.ts:32`). ValveCommand has no retention spec at all (it is absent from `RETENTION`, `utils/retention.ts:29-32`).
- **L-04:** WiFi passwords and TTN keys use AES-256-CBC with no MAC (`utils/encryption.ts:3, :36`). The key is validated as 64 hex characters (`utils/validateEnv.ts:39-43`). AES-GCM would also detect tampering.

### 3.4 MQTT, 4G and firmware (`backend/src/services/`, `esp32/`, `firmware/`)

**What works**
- **ACL** (`services/mqttAcl.ts`): default-deny. Reserved internal identity with a per-process random password (`server.ts:93-95`, `mqttAcl.ts:168-175`). Controllers need a matching client id and username (`:177-197`). Devices need deviceId plus apiKey (`:202-211`). Anonymous clients are refused unless explicitly allowed, and may then publish telemetry only (`:106-117, :214-217`).
- **Broker exposure:** the plaintext listener binds to 127.0.0.1 unless configured (`server.ts:601-608`). A port clash fails closed (`server.ts:586-599`). TLS is available for controllers (`server.ts:610-614`).
- **4G I/O controller firmware** (`firmware/spaceiot_4g_io_controller/spaceiot_4g_io_controller.ino`):
  - task watchdog (`:40, :173`);
  - fail-safe that drives outputs to the safe state after the link has been lost for 300 s (`:65-70, :768`; `config.example.h:79`);
  - non-retained last will (`:662-666`);
  - TLS with CA verification (`:643-651`; `config.example.h:63`).
- **SpaceIoT modem library:** 28 host tests and 554 checks pass, in default and AVR buffer sizes, plus the ATmega328P board smoke test.
- **GLT500T:** the NVS calibration host test passes (109 checks), and the three header copies are byte-identical. The Wi-Fi variant always verifies the broker CA. Real credentials live in a git-ignored `glt500t_secrets.h` (`.gitignore:45`, `glt500t_wifi.ino:40-41`); committed values are `REPLACE_…` placeholders.

**Findings**
- **H-01: legacy ESP32 sketches cannot authenticate to the broker.**
  - `esp32/manifold_controller.ino:254` calls `connect(clientId)` with no username or password.
  - `esp32/device.ino:361, :540`, `esp32/dynamic_wifi_device.ino:45, :522` and `esp32/esp32_wifi_device.ino:42, :418` pass an empty `MQTT_USER`.
  - With the default policy the broker refuses them (`services/mqttAcl.ts:214-215`; `MQTT_ALLOW_ANONYMOUS_TELEMETRY` is commented out in `backend/.env.example:120`). Even when anonymous telemetry is allowed, an anonymous client may never subscribe (`mqttAcl.ts:129`).
  - So valve manifolds and relay devices flashed from these sketches receive **no commands**. Only `esp32/scada_device.ino` signs in with credentials (`:522`).
- **M-08:** the GLT500T EC200U firmware sets `MQTT_TLS_VERIFY_SERVER 0` (`firmware/groundwater_glt500t/glt500t_ec200u/glt500t_ec200u.ino:75`), so it uses `seclevel` 0 (`:522-523`). The link is encrypted but the broker is not authenticated, so a man in the middle could capture the broker credentials. Production needs the secrets header to set it to 1.
- **M-09: legacy sketches use plaintext transports and a fixed AP password.**
  - `esp32/dynamic_wifi_device.ino:301-308` sends the device API key over plain HTTP.
  - `esp32/device.ino:360` and `esp32/esp32_wifi_device.ino:41` use MQTT on 1883 without TLS.
  - `esp32/dynamic_wifi_device.ino:50, :378` hard-codes one weak, publicly committed password for the setup access point.
- **L-13:** `esp32/device.ino` begins with about 350 lines of commented-out duplicate code (`:1-350`).
- **Not compiled here:** no Arduino or PlatformIO toolchain was available, so the `.ino` sketches were read, not compiled. CI does not compile them either (L-10).

### 3.5 Auth, RBAC and security

**What works**
- **Typed tokens:** separate keys, audiences and lifetimes for access, refresh and TOTP-challenge tokens. Access tokens last 15 minutes (`utils/tokens.ts:36-64, :95-117`).
- **Refresh:** a rotating family with reuse detection, delivered as an httpOnly cookie scoped to `/api/auth` (`utils/refreshSession.ts:4-9, :106-130`).
- **Accounts:** lockout after failed logins (`controllers/authController.ts:288-323`). OTPs are hashed, attempt-limited and expiring (`:738-753`). The TOTP challenge is required for password logins (`:352`). Password reset revokes sessions (`:862-865`).
- **Environment validation:** fails fast on weak secrets: `JWT_SECRET` needs 64+ characters, the WiFi key must be exactly 64 hex characters, and the refresh secret must differ from `JWT_SECRET` (`utils/validateEnv.ts:29-43, :174-177`).
- **CORS:** exact-origin allowlist; an Origin header is required in production; Socket.IO uses the same check (`utils/corsPolicy.ts:31-66`).
- **Headers:** Helmet with a strict API CSP and HSTS in production (`middleware/securityHeaders.ts:17-46`).

**Findings**
- **H-03: two-factor authentication is not enforced for Google accounts, and can be removed without a second factor.**
  - `googleAuth` issues a full session without ever checking `twoFactorEnabled` (`controllers/authController.ts:400-540`; the only 2FA gate is in `login`, `:352`).
  - `setup2FA` (`:956-990`) does not restrict the provider, and the UI offers 2FA to Google users (`app/settings/page.tsx:386`).
  - `disable2FA` makes the TOTP code **optional** (`:1064`) and checks the password only for `local` accounts (`:1058`). For a Google account, a valid access token plus any non-empty string removes 2FA.
- **M-01: the refresh-cookie `SameSite` setting is silently downgraded.**
  - `secureCookieFlags` wraps `res.setHeader` (`middleware/securityHeaders.ts:70`) and appends `SameSite=Lax` to any cookie that lacks that exact text (`:4-10`).
  - A refresh cookie built with `REFRESH_COOKIE_SAMESITE=none` (`utils/refreshSession.ts:58`) leaves with both `SameSite=None` and `SameSite=Lax`, and browsers apply the last one.
  - `COOKIE_SECURE=false` is overridden in the same way.
  - The unit test checks only the header builder (`__tests__/auditFixBatch3.test.ts:314`), and no test reaches `securityHeaders.ts`.
- **M-03: 2FA backup codes are chosen by the client.** `setup2FA` returns server-generated codes (`:979-988`), but `verify2FA` stores whatever list the client sends back (`:1003, :1025`): any values, any number. Nothing binds the stored codes to the ones the server issued.
- **L-01: account enumeration and lockout DoS.**
  - An unknown email gets a generic 401 (`:274-275`). A Google-only account gets a different message (`:278-280`). A known email reports the attempts remaining (`:320-323`).
  - `send-otp` answers "Already verified" for verified accounts (`:687-689`).
  - Five bad passwords lock any known account (`:304-314`).
- **L-02:** the socket handshake verifies the JWT only (`middleware/socketAuth.ts:19`). A disabled user keeps an open socket until the token expires (at most 15 minutes).
- **L-05:** legacy access tokens with no `type`, `iss` or `aud` are still accepted (`utils/tokens.ts:161-163`). Removal was due 30 days after 2026-11-28 (`:26`).

### 3.6 Performance, reliability, tests and DevOps

**What works**
- CI runs on every push and pull request, for both apps: tsc, lint, tests, and a blocking `npm audit --omit=dev --audit-level=high` (`.github/workflows/ci.yml`).
- Railway restarts the service on failure, with a health check at `/api/health` (`backend/railway.json`).
- Background sweeps never overlap and are leader-elected through Redis when it is present (`server.ts:953-981`).

**Findings**
- **L-10: CI and test gaps.**
  - No `next build` step: a build-only failure reaches Vercel.
  - The firmware host tests are not in CI.
  - `server.ts` and `securityHeaders.ts` are untested, which is how M-01 went unnoticed.
  - This audit ran on Node 26.15.0; CI and `.nvmrc` use 22, and `backend/package.json` declares `^20.19.0 || ^22.12.0`.
- **L-11: dependencies.**
  - Backend production dependencies carry 3 moderate advisories (`uuid` < 11.1.1 via `exceljs`).
  - Dev-only advisories: backend 4 high (`picomatch`, `semver`) and 2 moderate; frontend 1 high (`brace-expansion`) and 1 moderate (`semver`).
  - `backend/package.json:40` depends on the npm `net` placeholder package (Node's built-in is what gets loaded).
  - `speakeasy` (`:46`) is unmaintained.
  - `@types/node` ^18 (`:57`) does not match the Node 20/22 runtime.
- **L-12: lint is weak.** The backend switches off `no-explicit-any` and `no-unused-vars` (`backend/.eslintrc.cjs:19-24`). `next lint` is deprecated.
- **M-05 and M-06** (above) are the main scalability limits.

---

## 4. Missing, incomplete or mocked features

| Feature | State | Evidence |
|---|---|---|
| Valve-manifold command delivery with the shipped manifold firmware | **Broken by design mismatch:** the firmware is anonymous, the broker is default-deny | `esp32/manifold_controller.ino:254`; `backend/src/services/mqttAcl.ts:129, :214-215` (H-01) |
| Valve mode and alarm configuration pushed to the device | **Not delivered:** the topic is not allowed and the firmware does not subscribe | `controllers/valveController.ts:259, :347`; `esp32/manifold_controller.ino:258-259` (M-07) |
| Legacy relay command acknowledgement | **Simulated:** `controlAck` is emitted on send | `controllers/deviceController.ts:273` (H-02) |
| Phone (SMS) OTP | **Disabled** (HTTP 501) until an SMS provider exists | `backend/src/routes/authRoutes.ts:45-47`; `controllers/authController.ts:651-660` |
| Document storage / uploads | **Not implemented:** the page says so | `frontend/src/app/documents/page.tsx:7-8, :39` |
| Manifold simulation | **Dead code:** the hook is never called | `frontend/src/hooks/useManifoldSimulation.ts:62` (L-15) |
| 4G controller physical commands | **Off by default:** only `CONTROLLER_COMMANDS_ENABLED=true` turns them on (intentional) | `backend/src/utils/validateEnv.ts` (`CONTROLLER_COMMANDS_ENABLED`); `server.ts:904` |
| 4G controller state on external brokers | **Off by default:** only `CONTROLLER_MQTT_SUBSCRIBE=true` turns it on | `server.ts:481-482, :529-530, :905-907` |
| Multi-instance backend for 4G controllers | **Not supported** | `server.ts:908`; `services/controllerService.ts:5` (M-06) |
| AWS IoT Core mode | **Implemented, untested:** no test reaches it | `backend/src/services/awsIotService.ts` |
| Landing-page dashboard | **Static marketing mock-up** (not live data, by design) | `frontend/src/app/page.tsx:171-260` |
| API reference for routes added in 2026 | **Missing** | `docs/api-reference.md` (L-14) |

---

## 5. Issue register

| ID | Severity | File:Line | Issue | Root cause | Impact | Fix |
|---|---|---|---|---|---|---|
| H-01 | HIGH | `esp32/manifold_controller.ino:254`; `esp32/device.ino:361, :540`; `esp32/dynamic_wifi_device.ino:45, :522`; `esp32/esp32_wifi_device.ino:42, :418`; `backend/src/services/mqttAcl.ts:129, :214-215` | Legacy sketches connect to MQTT anonymously; the broker refuses them and never lets them subscribe | The firmware predates the default-deny ACL (device login = deviceId + apiKey) | Manifolds and relay devices on this firmware get no commands; enabling anonymous telemetry does not fix it | Make the sketches log in like `scada_device.ino:522` (username = client id = deviceId, password = apiKey from provisioning), or retire them and document `scada_device.ino` as the supported image |
| H-02 | HIGH | `backend/src/controllers/deviceController.ts:250-273` | Relay and setpoint control: QoS 1, no command id, ACK or expiry, instant `controlAck`, `lastSeen` bumped on send, topic may be outside the ACL | Older code path never moved to the command lifecycle used for valves and 4G | A command can replay after a reconnect; operators see success for commands that never ran; offline devices look alive | Reuse the valve-command model: persist a command with an id, publish QoS 0 without retain, wait for the device ACK, expire it, emit `controlAck` only on the ACK, never touch `lastSeen` on send, always use `devices/{_id}/control` |
| H-03 | HIGH | `backend/src/controllers/authController.ts:400-540, :956, :1058, :1064`; `frontend/src/app/settings/page.tsx:386` | 2FA is not enforced on Google sign-in and can be disabled without a code (Google accounts: without a password either) | The 2FA gate exists only in the password `login` path; `disable2FA` treats the code as optional | Users who turn on 2FA are not protected; a stolen access token can remove 2FA | Require the TOTP or backup code in `disable2FA`; in `googleAuth`, issue a TOTP challenge when `twoFactorEnabled` (as `login` does at `:352`), or refuse 2FA setup for Google accounts and hide the card |
| M-01 | MEDIUM | `backend/src/middleware/securityHeaders.ts:4-10, :70`; `backend/src/utils/refreshSession.ts:58` | Global cookie hardening appends `SameSite=Lax` (and `Secure`) even when the refresh cookie already sets `SameSite=None` or `COOKIE_SECURE=false` | A substring check for the exact text `SameSite=Lax` | `REFRESH_COOKIE_SAMESITE=none` silently does nothing; cross-site deployments (previews on another domain) lose refresh | Skip cookies that already carry any `SameSite=`, or exempt the refresh cookie; add a test through the middleware |
| M-02 | MEDIUM | `frontend/next.config.js:57`; `frontend/src/lib/apiFetch.ts:5, :65` | Access token in `localStorage` while the CSP allows inline scripts | A design choice for Next's inline bootstrap | Any HTML-injection bug becomes token theft (15-minute window) | Move to nonce-based CSP (`strict-dynamic`), or keep the access token in memory only and rely on the refresh cookie at load |
| M-03 | MEDIUM | `backend/src/controllers/authController.ts:979-988, :1003, :1025` | 2FA backup codes are whatever the client sends to `verify-2fa` | Generated codes are returned but not stored server-side | Weak or unlimited backup codes; codes not bound to the ones issued | Store the hashes of the generated codes at `setup-2fa` (pending), ignore `req.body.backupCodes`, and activate them in `verify-2fa` |
| M-04 | MEDIUM | `backend/src/models/User.ts:329-331`; `backend/src/controllers/authController.ts:972` | TOTP secret stored in plaintext | No encryption at rest for this field | A database read defeats 2FA for every user | Encrypt with an AEAD key (see L-04), decrypt only in the verify paths |
| M-05 | MEDIUM | `backend/src/server.ts:211, :225, :259` | Full `Device.find({})` scan per unknown `online` message (not gated by `DEBUG_MQTT_LOGS`); unindexed suffix-regex lookups | Debug diagnostics left on the hot path; legacy topic matching | CPU and database load scale with message rate times fleet size; easy to amplify from a misconfigured device | Move the scan inside the debug guard (or drop it); store a normalised topic key and look it up by equality |
| M-06 | MEDIUM | `backend/src/services/controllerService.ts:5, :188-190`; `backend/src/server.ts:908` | 4G controller state, queues and timers live in process memory | Single-instance design | No horizontal scaling or failover; live state is lost on every restart or deploy | Persist live state (Redis or MongoDB), add leader election for the controller service, or document single-instance operation with fast restart |
| M-07 | MEDIUM | `backend/src/controllers/valveController.ts:259, :347`; `backend/src/services/mqttAcl.ts:99-101`; `esp32/manifold_controller.ino:258-259` | Valve mode and alarm config published to `manifolds/{id}/config`, which devices may not and do not subscribe to | The topic was added on the backend only | Mode and alarm changes look applied in the UI but never reach the device | Allow `manifolds/{m}/config` in `deviceCommandTopic` and subscribe in the firmware, or fold config into the `/command` channel with an ACK |
| M-08 | MEDIUM | `firmware/groundwater_glt500t/glt500t_ec200u/glt500t_ec200u.ino:75, :522-523` | 4G GLT500T does not verify the broker certificate by default | A development default | A man in the middle can capture the HiveMQ credentials and inject commands | Default to 1; make the build fail (`#error`) unless the secrets header sets it or a dev flag is set explicitly |
| M-09 | MEDIUM | `esp32/dynamic_wifi_device.ino:50, :301-308, :378`; `esp32/device.ino:360`; `esp32/esp32_wifi_device.ino:41` | Legacy sketches: API key over HTTP, MQTT without TLS, fixed weak setup-AP password | Prototype code | Credentials sniffable on the LAN; anyone in range can join the setup AP and re-provision | Use HTTPS with CA pinning and MQTT over TLS as `scada_device.ino:357, :515` do; derive a per-device AP password (printed label), or retire these sketches |
| L-01 | LOW | `backend/src/controllers/authController.ts:274-280, :304-323, :687-689` | Login and OTP responses reveal whether an account exists and its type; 5 bad passwords lock any known account | Helpful-message design | Account enumeration; targeted lockout | One generic message; progressive delay or CAPTCHA instead of a hard lock |
| L-02 | LOW | `backend/src/middleware/socketAuth.ts:19` | Socket handshake does not check the user exists and is active | JWT-only check | A disabled user keeps live data for up to 15 minutes | Look up `isActive` at handshake; disconnect a user's sockets on disable |
| L-03 | LOW | `backend/src/middleware/authorize.ts:46-47` | The 403 body lists the required roles and the caller's role | Verbose error | Reveals the RBAC layout | Return the code only; log the details server-side |
| L-04 | LOW | `backend/src/utils/encryption.ts:3, :36` | AES-256-CBC without a MAC | Older crypto choice | Ciphertext can be altered undetected | AES-256-GCM with a versioned format; re-encrypt on read |
| L-05 | LOW | `backend/src/utils/tokens.ts:26, :161-163` | Legacy access-token branch still active | Migration window not closed | A larger token-acceptance surface than needed | Remove the legacy branches (due about 2026-12-28) |
| L-06 | LOW | `backend/src/controllers/deviceController.ts:126`; `networkDeviceController.ts:30`; `ttnController.ts:40` | Unpaginated owner-scoped lists | Small-fleet assumption | Slow responses and memory growth at scale | Cursor or page parameters with a cap, like `getUsers` and `getLogs` |
| L-07 | LOW | `backend/src/models/Role.ts:38, :49`; `backend/src/models/TTNApplication.ts:26, :92` | Duplicate indexes | `unique` on the field plus `.index()` | Mongoose warnings; extra write cost | Remove the `.index()` lines |
| L-08 | LOW | `backend/src/middleware/securityHeaders.ts:54` | HTTPS redirect built from the `Host` header | Trusts the proxy | Open redirect on a proxy that passes arbitrary hosts | Redirect to a configured canonical host |
| L-09 | LOW | `backend/src/utils/retention.ts:29-32` | GroundTelemetry kept forever by default; ValveCommand never expires | Not added to the retention table | Unbounded collection growth | Add a ValveCommand spec; choose a GroundTelemetry default |
| L-10 | LOW | `.github/workflows/ci.yml`; `backend/src/server.ts`; `backend/src/middleware/securityHeaders.ts` | No `next build` or firmware host tests in CI; bootstrap and header middleware untested; local Node 26 vs 20/22 | CI scope | Regressions reach deploys (M-01 is an example) | Add `next build`, both `run_tests.sh` scripts and an Arduino compile job; add a supertest test for cookie headers |
| L-11 | LOW | `backend/package.json:40, :46, :57` | `net` placeholder package, unmaintained `speakeasy`, mismatched `@types/node`; 3 moderate production advisories (`uuid` via `exceljs`); dev highs | Dependency drift | Supply-chain and maintenance risk | Remove `net`; switch to `otplib`; bump `@types/node`; track the `exceljs` fix; `npm audit fix` for dev dependencies |
| L-12 | LOW | `backend/.eslintrc.cjs:19-24`; `frontend` `next lint` | Key lint rules off; deprecated lint runner | Legacy configuration | Type holes go unnoticed | Turn the rules on as warnings and ratchet; migrate to the ESLint CLI flat config |
| L-13 | LOW | `esp32/device.ino:1-350` | About 350 lines of commented-out duplicate sketch | Not cleaned up | Confusing; easy to edit the wrong copy | Delete the dead block |
| L-14 | LOW | `docs/api-reference.md`; `docs/README.md`; `esp32/README.md` | API reference last changed 2026-01-18, missing 11 route groups; doc index missing 6 docs; ESP32 README lists 3 of 5 sketches | Docs not updated with features | Integrators and new engineers work from wrong information | Regenerate the API reference from the routers; update both indexes |
| L-15 | LOW | `frontend/src/hooks/useManifoldSimulation.ts:62` | Unused simulation hook | Leftover | Dead code | Delete it, keeping the exported types and helper |
| L-16 | LOW | `.claude/settings.local.json`; root `package-lock.json`; `tts-end-devices-csv-template.xlsx`; `frontend/.vscode/settings.json`; `CLAUDE.md` (uncommitted) | Local or stray files tracked; an uncommitted doc edit | Repository hygiene | Noise; a local tool configuration is shared by accident | Untrack the local settings, remove the empty lockfile, move the template under `docs/` or `backend/assets/`, commit the `CLAUDE.md` edit |

---

## 6. Prioritised roadmap and pre-production go-live checklist

### 6.1 Roadmap

**Phase 1: before any field pilot (about 1 week)**
1. H-03: enforce or forbid 2FA on Google sign-in; require a code to disable it. With M-03 (server-issued backup codes) and M-04 (encrypt the TOTP seed), this is one auth change.
2. H-02: move legacy relay control onto the ACKed QoS 0 command model, and stop bumping `lastSeen` on send.
3. H-01 and M-07: decide which ESP32 image is supported. Either add deviceId + apiKey login and the config subscription to `manifold_controller.ino`, or retire the anonymous sketches.
4. M-01: fix the cookie wrapper and add a middleware-level test.
5. M-08: default the GLT500T EC200U to certificate verification.

**Phase 2: before a commercial go-live (2 to 3 weeks)**
1. M-05: take the full scan off the MQTT hot path; add a normalised topic key.
2. M-02: nonce-based CSP, or an in-memory access token.
3. M-06: persist 4G controller live state, or formally run single-instance with a documented restart and recovery procedure.
4. M-09: TLS everywhere in the ESP32 images; per-device setup-AP passwords.
5. L-10: add `next build`, firmware host tests and an Arduino compile job to CI.

**Phase 3: hardening and operations (ongoing)**
- L-01 to L-09 and L-11 to L-16, in register order.
- Raise frontend coverage of the largest pages: manifold detail, TTN, devices.
- Regenerate `docs/api-reference.md` from the routers.

### 6.2 Pre-production go-live checklist

**Security and configuration**
- [ ] Production secrets are set in Railway and Vercel, never in git:
  - `JWT_SECRET` has 64+ characters;
  - `JWT_REFRESH_SECRET` differs from `JWT_SECRET`;
  - `WIFI_ENCRYPTION_KEY` is 64 hex characters;
  - `AUTH_GOOGLE_SECRET` is backend-only.
- [ ] `NODE_ENV=production`, `FRONTEND_URL` and `CORS_ORIGIN` list exact origins. `NEXT_PUBLIC_API_URL` is set for Production and Preview.
- [ ] H-03, M-01, M-03 and M-04 fixed. 2FA tested end to end for both a password account and a Google account.
- [ ] `MQTT_ALLOW_ANONYMOUS_TELEMETRY` stays unset. The plaintext MQTT listener stays on 127.0.0.1 or a firewalled LAN. Internet-facing controllers use the TLS listener.
- [ ] Every device image in the field authenticates (H-01) and verifies TLS (M-08, M-09).
- [ ] Admin account confirmed. Engineer and operator roles reviewed. Custom role matrices reviewed.

**Field safety**
- [ ] `CONTROLLER_COMMANDS_ENABLED=true` only after site acceptance. Interlocks configured per site.
- [ ] Fail-safe (`FAILSAFE_AFTER_S`) and watchdog verified on hardware: pull the antenna; outputs go safe within the configured time.
- [ ] Relay and valve commands verified to need a device ACK and to expire (H-02). No QoS 1 command path remains.
- [ ] Valve mode and alarm configuration verified to arrive on the device (M-07).

**Data and operations**
- [ ] Retention values chosen and confirmed in the start-up logs: DeviceData, ActivityLog, ControllerCommand, Alarm, GroundTelemetry and ValveCommand (L-09).
- [ ] MongoDB Atlas backups on and a restore tested. Atlas IP allow-list in place.
- [ ] Railway health check at `/api/health` and restart on failure confirmed. One backend instance while M-06 is open.
- [ ] Redis set if more than one instance or shared rate limits are needed.
- [ ] Alarm e-mail (SMTP) configured and tested.
- [ ] CI is green, including the additions in L-10. `npm audit --omit=dev --audit-level=high` is clean for both apps.
- [ ] Monitoring and alerts on 5xx rate, MQTT connection state and MongoDB connectivity.

### 6.3 Checks run during this audit

All checks ran on commit `53c5414`, Windows 11, Node v26.15.0 (CI uses Node 22), g++ 6.3.0 (MinGW).

| Check | Command | Result |
|---|---|---|
| Backend type check | `cd backend && npx tsc --noEmit` | exit 0, no errors |
| Backend lint | `npm run lint` | exit 0, no errors |
| Backend build | `npm run build` | exit 0 (`tsc`) |
| Backend tests | `npm test` | 886 tests, 886 pass, 0 fail (exit 0) |
| Backend production audit | `npm audit --omit=dev --audit-level=high` | exit 0; 3 moderate (`uuid` via `exceljs`), 0 high |
| Backend full audit | `npm audit` | 6 (4 high, 2 moderate), dev dependencies: `picomatch`, `semver`, `uuid` |
| Frontend type check | `cd frontend && npx tsc --noEmit` | exit 0, no errors |
| Frontend lint | `npm run lint` | exit 0, "No ESLint warnings or errors" (plus a `next lint` deprecation notice) |
| Frontend tests | `npm test` | 597 tests, 597 pass, 0 fail (exit 0) |
| Frontend production build | `NEXT_PUBLIC_API_URL=<placeholder https origin> npm run build` | exit 0, compiled successfully |
| Frontend production audit | `npm audit --omit=dev --audit-level=high` | exit 0, 0 vulnerabilities |
| Frontend full audit | `npm audit` | 2 (1 high `brace-expansion`, 1 moderate `semver`), dev dependencies |
| SpaceIoT library host tests | `sh firmware/libraries/SpaceIoT/extras/host_tests/run_tests.sh` | 28 tests, 554 checks, 0 failed (default and AVR buffers); board smoke ok |
| GLT500T NVS host test | `sh firmware/groundwater_glt500t/host_tests/run_tests.sh` | 109 checks, 0 failures; three header copies identical |
| Test reachability | transitive import graph from both test folders | backend 152/156, frontend 127/239 source files reached |

**Not run:** Arduino or PlatformIO compiles of the `.ino` sketches (no toolchain on the audit machine), MongoDB integration against a live database, and any hardware-in-the-loop test.

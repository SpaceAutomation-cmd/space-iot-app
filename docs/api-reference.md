# SpaceIoT API Reference

Base URL (production): `https://api.spaceautotech.com/api`
Local development: `http://localhost:5000/api`

All request and response bodies are JSON unless stated otherwise. The endpoint
table at the end of this page is generated from the backend route files; the
sections before it describe the behaviour shared by every endpoint.

---

## Authentication

### Access token

Send the access token on every authenticated request:

```text
Authorization: Bearer <access token>
```

The frontend never builds this header by hand: `apiFetch()` (`frontend/src/lib/apiFetch.ts`)
adds it, and sends it only to the API origin or the app's own origin.

Access tokens are short-lived JWTs with a fixed type, audience and issuer.
Tokens issued before the typed format (no `type`/`aud`/`iss`) are refused with
`401 INVALID_TOKEN`.

### Refresh cookie

Sign-in sets the refresh token in an httpOnly cookie, `spaceiot_rt`, scoped to
`Path=/api/auth`. It never appears in a response body. Sign-in, refresh and
logout requests must be sent with credentials (`credentials: 'include'`).

- `POST /api/auth/refresh` returns a new access token and rotates the cookie.
- Refresh tokens rotate within a family. Replaying a rotated token revokes the
  whole family.
- `POST /api/auth/logout` revokes the family and clears the cookie.

### Sign-in

`POST /api/auth/login` with `{ "email": "...", "password": "..." }`:

| Outcome | Response |
| --- | --- |
| Success | `200 { success: true, token, user }` and the refresh cookie |
| 2FA enabled | `200 { success: true, require2FA: true, tempToken }`; finish with `POST /api/auth/login-2fa` `{ tempToken, code }` |
| Wrong email, wrong password, Google-only account, or account locked | `401 { error: "Invalid credentials", message: "..." }` (the same body in every case) |
| Correct password, account disabled | `403 { error: "Account disabled" }` |

After repeated failures an account is paused for 15 minutes. The response does
not say whether the email exists, how many attempts remain, or that the account
is locked. `POST /api/auth/send-otp` likewise answers the same way whether or not
an email is already registered.

Google sign-in (`POST /api/auth/google`) answers the same way, plus `isNewUser`.

### Device credentials

Device-facing endpoints do not use the user token:

- `POST /api/devices/register` — ESP32 provisioning, rate-limited per IP.
- `POST /api/controllers/bootstrap` — 4G controllers, authenticated by IMEI and
  bootstrap secret; rate-limited per IP and per IMEI.
- `GET /api/manifolds/device-config` — manifold controllers read their own manifold
  code and valve pins, authenticated by `X-Device-Id` (Device `_id`) and
  `X-API-Key`; rate-limited per IP.
- `POST /api/ttn/webhook/:applicationId/...` — The Things Network, verified by
  the webhook signature.

Over MQTT, ESP32 devices log in with client ID = username = the 24-hex Device
`_id` and password = the device API key.

### Socket.IO

Connect with `auth: { token: <access token> }` (the frontend uses
`createAuthenticatedSocket()` from `lib/socket.ts`). The handshake is refused
when the token is invalid, the user no longer exists, or the account is disabled.
Disabling or deleting a user disconnects that user's open sockets.

---

## Authorization errors

| Status | `code` | Meaning |
| --- | --- | --- |
| 401 | `NO_TOKEN`, `INVALID_TOKEN`, `INVALID_TOKEN_TYPE`, `TOKEN_EXPIRED` | Missing, malformed or expired access token. `apiFetch` refreshes once and retries. |
| 401 / 403 | `USER_NOT_FOUND`, `ACCOUNT_DISABLED`, `EMAIL_NOT_VERIFIED` | The token is valid but the account is gone, disabled or unverified. |
| 403 | `FORBIDDEN` | The caller's role may not perform this action. The body is generic; the server log records the role and the roles required. |
| 403 | `PAGE_FORBIDDEN` | The page that owns this API is turned off for the caller. |
| 403 | `MODULE_FORBIDDEN` | The module (for example `scada.controllers`) is not granted. |
| 404 | — | The resource does not exist **or** is outside the caller's visibility (owner-scoped resources, tickets, ground sites). |

Admins and super admins bypass page and module checks unless Admin Access Mode
is `rbac`.

---

## Lists and pagination

Owner-scoped lists (`GET /api/devices`, `GET /api/network-devices`,
`GET /api/ttn/applications`) still return a plain JSON array, capped at 1000 items
per request. Use `?page=` and `?limit=` to page through more, and read the
response headers:

| Header | Meaning |
| --- | --- |
| `X-Total-Count` | Total matching items |
| `X-Page` | Page returned (1-based) |
| `X-Limit` | Page size used |

Other paginated endpoints (activity logs, alarms, ground history, admin lists)
return `{ items | data, total, page, limit }` in the body, as documented in their
controllers.

---

## Device and valve commands

Commands go to the device over MQTT and are tracked until the device answers.

- `POST /api/devices/:id/control` returns
  `202 { message, commandId, status: "SENT", expiresAt }`. The result arrives on
  the `controlAck` socket event, either when the device ACKs or when the command
  expires (30 s). If the broker does not accept the publish, the response is
  `503 { error: "Command not sent", commandId, status }`.
- Manifold valve commands (`/api/manifolds/:id/...`, `/api/valves/...`) are
  recorded as `ValveCommand` documents and expire after 30 s without an ACK
  (announced with the `commandStatus` socket event).
- Every valve ON has a time limit. `duration` is 1 to 14400 seconds (4 hours); an ON
  without it gets 4 hours, and a larger value is refused with `400 INVALID_DURATION`.
  Repeating ON does not extend the 4 hours. The response carries `durationSec` and
  `autoOffAt`. When the 4 hours are over and the valve is not OFF yet, ON answers
  `409 MAX_ON_REACHED`.
- A valve OFF works in every mode, ignores `duration` and is not rate limited. Until
  the board confirms it, `operationalData.offPendingSince` is set and the server sends
  it again for 30 minutes, then adds the alarm "OFF not confirmed". A new ON cancels
  these repeats.
- `DELETE /api/manifolds/:id` and `DELETE /api/valves/:id` send OFF first. If a valve
  that is ON does not confirm OFF within 10 seconds, nothing is deleted:
  `409 { code: "VALVE_OFF_NOT_CONFIRMED", message, unconfirmedValves }`.
- `POST /api/valves/:id/confirm-closed` with `{ "confirm": true }` records "Checked on
  site, valve is closed" (user and time in the activity log) and clears a waiting
  unconfirmed OFF. It never sends a command. Without one: `409 NOTHING_TO_CONFIRM`.
- In the `manifoldStatus` event a valve with `unconfirmed: true` must not be shown as OFF.
- 4G controller commands answer `503 CONTROLLER_STANDBY` on a standby backend
  instance, and `503 COMMANDS_DISABLED` when `CONTROLLER_COMMANDS_ENABLED` is off.

Command history is kept for `DEVICE_COMMAND_RETENTION_DAYS` (default 30) and
`VALVE_COMMAND_RETENTION_DAYS` (default 180). See
[device-data-retention.md](device-data-retention.md).

---

## Rate limits

Limits are per client IP unless stated. When a limit is hit the API answers
`429` with standard `RateLimit-*` headers.

| Scope | Window | Default limit |
| --- | --- | --- |
| Sign-in and other `/api/auth` endpoints | 15 min | 15 in production, 100 elsewhere (`AUTH_RATE_LIMIT_MAX`) |
| Refresh and logout | 15 min | 60 in production, 300 elsewhere (`REFRESH_RATE_LIMIT_MAX`) |
| Device registration | 15 min | 5 (`REGISTER_RATE_LIMIT_MAX`) |
| Forgot / reset password | 1 h | 3 |
| Controller bootstrap | 15 min | 300 per IP, 20 per IMEI |
| Ground commands | 10 min | 20 |
| Ground calibration writes | 1 h | 60 |
| Reports | 1 h | 120 |

---

## Health

`GET /api/health` (no auth) returns the service status, the database and MQTT
connection state, and the 4G controller switches as booleans under
`controllers` (`controllerMqttSubscribe`, `controllerCommandsEnabled`).

---

## MQTT topics

| Topic | Direction | Purpose |
| --- | --- | --- |
| `devices/{deviceId}/online` | device → cloud | Presence / last will |
| `devices/{deviceId}/data` | device → cloud | Telemetry (emitted as `deviceData` / `deviceTelemetry`) |
| `devices/{deviceId}/ack` | device → cloud | Command acknowledgment (`commandId`) |
| `devices/{_id}/control` | cloud → device | Relay / setpoint commands |
| `manifolds/{code}/status` | manifold → cloud | Valve and pressure status |
| `manifolds/{code}/online` | manifold → cloud | Presence (emitted as `manifoldOnline`) |
| `manifolds/{code}/ack` | manifold → cloud | Valve command acknowledgment |
| `manifolds/{code}/command` | cloud → manifold | Valve ON/OFF |
| `manifolds/{code}/config` | cloud → manifold | MODE, ALARM_CONFIG, AUTO_OFF_TIMER |
| `controllers/{id}/state` | controller → cloud | 4G I/O controller state |
| `controllers/{id}/ack` | controller → cloud | Command acknowledgment |
| `controllers/{id}/cmd` | cloud → controller | Commands (see [controllers-4g.md](controllers-4g.md)) |
| `gsm/{deviceId}/online`, `/data`, `/location` | device → cloud | GSM devices |

Socket.IO payload shapes for these events are defined in
`backend/src/utils/realtimeEvents.ts`.

---

## Endpoints

Generated from the routers mounted in `backend/src/server.ts`. Regenerate after
changing a route:

```bash
cd backend && node scripts/apiRoutes.cjs --write
```

`backend/src/__tests__/apiReference.test.ts` fails when this table is out of date.
Guards: `auth` = access token; `roles: a|b` = base role; `page: x` =
`requirePage`; `module: x` = `requireModule`. Routers mounted with a page guard
apply it to every route in the file, in addition to the guards listed.

<!-- api-routes:begin (generated by backend/scripts/apiRoutes.cjs --write; do not edit by hand) -->
| Method | Path | Guards | Router |
| --- | --- | --- | --- |
| POST | `/api/devices/register` | `registerLimiter` | `routes/deviceRoutes.ts` |
| POST | `/api/ttn/webhook/:applicationId/uplink` | `verifyWebhookSignature` | `routes/ttnWebhookRoutes.ts` |
| POST | `/api/ttn/webhook/:applicationId/join` | `verifyWebhookSignature` | `routes/ttnWebhookRoutes.ts` |
| POST | `/api/ttn/webhook/:applicationId/downlink/ack` | `verifyWebhookSignature` | `routes/ttnWebhookRoutes.ts` |
| POST | `/api/ttn/webhook/:applicationId/downlink/sent` | `verifyWebhookSignature` | `routes/ttnWebhookRoutes.ts` |
| POST | `/api/ttn/webhook/:applicationId/downlink/failed` | `verifyWebhookSignature` | `routes/ttnWebhookRoutes.ts` |
| POST | `/api/ttn/webhook/:applicationId/downlink/queued` | `verifyWebhookSignature` | `routes/ttnWebhookRoutes.ts` |
| POST | `/api/controllers/bootstrap` | `bootstrapIpLimiter` `bootstrapImeiLimiter` | `routes/bootstrapRoutes.ts` |
| GET | `/api/manifolds/device-config` | `manifoldDeviceConfigLimiter` | `routes/manifoldDeviceRoutes.ts` |
| POST | `/api/auth/register` | `authLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/login` | `authLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/google` | `authLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/setup` | `authLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/send-otp` | `authLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/verify-otp` | `authLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/forgot-password` | `strictAuthLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/reset-password` | `strictAuthLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/refresh` | `refreshLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/logout` | `logoutLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/login-2fa` | `authLimiter` | `routes/authRoutes.ts` |
| GET | `/api/auth/me` | `auth` | `routes/authRoutes.ts` |
| PUT | `/api/auth/profile` | `auth` | `routes/authRoutes.ts` |
| PUT | `/api/auth/password` | `auth` `strictUserAuthLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/send-phone-otp` | `auth` `authLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/verify-phone-otp` | `auth` `authLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/setup-2fa` | `auth` | `routes/authRoutes.ts` |
| POST | `/api/auth/verify-2fa` | `auth` `strictUserAuthLimiter` | `routes/authRoutes.ts` |
| POST | `/api/auth/disable-2fa` | `auth` `strictUserAuthLimiter` | `routes/authRoutes.ts` |
| GET | `/api/admin/config` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| PATCH | `/api/admin/config` | `auth` `roles: admin|super_admin` `roles: super_admin` | `routes/adminRoutes.ts` |
| GET | `/api/admin/users` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| POST | `/api/admin/users` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| PATCH | `/api/admin/users/:id/role` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| PATCH | `/api/admin/users/:id/permissions` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| PATCH | `/api/admin/users/:id/custom-role` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| PATCH | `/api/admin/users/:id/profile` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| PATCH | `/api/admin/users/:id/active` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| DELETE | `/api/admin/users/:id` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| GET | `/api/admin/stats` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| GET | `/api/admin/super-overview` | `auth` `roles: admin|super_admin` `roles: super_admin` | `routes/adminRoutes.ts` |
| GET | `/api/admin/ground-sites` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| POST | `/api/admin/ground-sites` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| PUT | `/api/admin/ground-sites/:id/access` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| GET | `/api/admin/users/:id/ground-sites` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| PUT | `/api/admin/users/:id/ground-sites` | `auth` `roles: admin|super_admin` | `routes/adminRoutes.ts` |
| POST | `/api/devices/pair/generate` | `auth` `page: devices` | `routes/deviceRoutes.ts` |
| POST | `/api/devices/claim` | `auth` `page: devices` | `routes/deviceRoutes.ts` |
| GET | `/api/devices` | `auth` `page: devices` | `routes/deviceRoutes.ts` |
| GET | `/api/devices/:id` | `auth` `page: devices` | `routes/deviceRoutes.ts` |
| POST | `/api/devices` | `auth` `page: devices` | `routes/deviceRoutes.ts` |
| PUT | `/api/devices/:id` | `auth` `page: devices` | `routes/deviceRoutes.ts` |
| DELETE | `/api/devices/:id` | `auth` `page: devices` | `routes/deviceRoutes.ts` |
| POST | `/api/devices/:id/control` | `auth` `page: devices` | `routes/deviceRoutes.ts` |
| GET | `/api/devices/:id/history/export` | `auth` `page: devices` | `routes/deviceRoutes.ts` |
| GET | `/api/devices/:id/history` | `auth` `page: devices` | `routes/deviceRoutes.ts` |
| POST | `/api/device/wifi` | `auth` | `routes/wifiRoutes.ts` |
| GET | `/api/device/wifi/list` | `auth` | `routes/wifiRoutes.ts` |
| DELETE | `/api/device/wifi/:deviceId` | `auth` | `routes/wifiRoutes.ts` |
| POST | `/api/device/wifi/:deviceId/rotate-key` | `auth` | `routes/wifiRoutes.ts` |
| GET | `/api/device/:deviceId/wifi` | `deviceAuth` | `routes/wifiRoutes.ts` |
| POST | `/api/manifolds` | `auth` `page: manifolds` | `routes/manifoldRoutes.ts` |
| GET | `/api/manifolds` | `auth` `page: manifolds` | `routes/manifoldRoutes.ts` |
| GET | `/api/manifolds/device/:deviceId` | `auth` `page: manifolds` | `routes/manifoldRoutes.ts` |
| GET | `/api/manifolds/:id` | `auth` `page: manifolds` | `routes/manifoldRoutes.ts` |
| PUT | `/api/manifolds/:id` | `auth` `page: manifolds` | `routes/manifoldRoutes.ts` |
| DELETE | `/api/manifolds/:id` | `auth` `page: manifolds` | `routes/manifoldRoutes.ts` |
| GET | `/api/manifolds/:id/status` | `auth` `page: manifolds` | `routes/manifoldRoutes.ts` |
| GET | `/api/manifolds/:id/config` | `auth` `page: manifolds` | `routes/manifoldRoutes.ts` |
| POST | `/api/valves` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| GET | `/api/valves/:id` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| PUT | `/api/valves/:id` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| DELETE | `/api/valves/:id` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| POST | `/api/valves/:id/command` | `auth` `page: valves` `valveCommandLimiter` | `routes/valveRoutes.ts` |
| POST | `/api/valves/:id/confirm-closed` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| PATCH | `/api/valves/:id/mode` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| PATCH | `/api/valves/:id/alarm-config` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| PATCH | `/api/valves/:id/timer` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| GET | `/api/valves/:id/status` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| GET | `/api/valves/:id/history` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| GET | `/api/valves/:id/alarms` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| POST | `/api/valves/:id/alarms/:alarmId/acknowledge` | `auth` `page: valves` `requireAlarmControlRole` | `routes/valveRoutes.ts` |
| POST | `/api/valves/:id/alarms/:alarmId/resolve` | `auth` `page: valves` `requireAlarmControlRole` | `routes/valveRoutes.ts` |
| POST | `/api/valves/:id/schedules` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| PUT | `/api/valves/:id/schedules/:scheduleId` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| DELETE | `/api/valves/:id/schedules/:scheduleId` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| GET | `/api/valves/manifold/:manifoldId` | `auth` `page: valves` | `routes/valveRoutes.ts` |
| POST | `/api/components` | `auth` `page: components` | `routes/componentRoutes.ts` |
| GET | `/api/components/:id` | `auth` `page: components` | `routes/componentRoutes.ts` |
| PUT | `/api/components/:id` | `auth` `page: components` | `routes/componentRoutes.ts` |
| DELETE | `/api/components/:id` | `auth` `page: components` | `routes/componentRoutes.ts` |
| POST | `/api/components/:id/maintenance` | `auth` `page: components` | `routes/componentRoutes.ts` |
| GET | `/api/components/:id/maintenance` | `auth` `page: components` | `routes/componentRoutes.ts` |
| GET | `/api/components/manifold/:manifoldId` | `auth` `page: components` | `routes/componentRoutes.ts` |
| GET | `/api/ttn/applications` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:id` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| POST | `/api/ttn/applications` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| PUT | `/api/ttn/applications/:id` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| PUT | `/api/ttn/applications/:id/api-key` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| DELETE | `/api/ttn/applications/:id` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| POST | `/api/ttn/applications/:applicationId/sync` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/devices/export` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/devices` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| POST | `/api/ttn/applications/:applicationId/devices` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/devices/:deviceId` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| PUT | `/api/ttn/applications/:applicationId/devices/:deviceId` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| DELETE | `/api/ttn/applications/:applicationId/devices/:deviceId` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/uplinks` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/devices/:deviceId/uplinks` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| POST | `/api/ttn/applications/:applicationId/devices/:deviceId/downlink` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/downlinks` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/devices/:deviceId/downlinks` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/logs` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/logs/export` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/gateways` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/gateways/:gatewayId` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| PUT | `/api/ttn/applications/:applicationId/gateways/:gatewayId` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| DELETE | `/api/ttn/applications/:applicationId/gateways/:gatewayId` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/gateway-stats` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/ttn/applications/:applicationId/stats` | `auth` `page: ttn` | `routes/ttnRoutes.ts` |
| GET | `/api/network-devices/stats` | `auth` `page: networkDevices` | `routes/networkDeviceRoutes.ts` |
| GET | `/api/network-devices` | `auth` `page: networkDevices` | `routes/networkDeviceRoutes.ts` |
| POST | `/api/network-devices` | `auth` `page: networkDevices` | `routes/networkDeviceRoutes.ts` |
| GET | `/api/network-devices/:id` | `auth` `page: networkDevices` | `routes/networkDeviceRoutes.ts` |
| PUT | `/api/network-devices/:id` | `auth` `page: networkDevices` | `routes/networkDeviceRoutes.ts` |
| DELETE | `/api/network-devices/:id` | `auth` `page: networkDevices` | `routes/networkDeviceRoutes.ts` |
| PATCH | `/api/network-devices/:id/status` | `auth` `page: networkDevices` | `routes/networkDeviceRoutes.ts` |
| GET | `/api/tickets/stats` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| GET | `/api/tickets` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| GET | `/api/tickets/:id` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| POST | `/api/tickets` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| PATCH | `/api/tickets/:id` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| DELETE | `/api/tickets/:id` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| POST | `/api/tickets/:id/advance` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| POST | `/api/tickets/:id/reject` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| POST | `/api/tickets/:id/reopen` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| POST | `/api/tickets/:id/comments` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| POST | `/api/tickets/:id/documents` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| POST | `/api/tickets/:id/notes` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| PATCH | `/api/tickets/:id/assign` | `auth` `page: tickets` | `routes/ticketRoutes.ts` |
| GET | `/api/roles` | `auth` | `routes/roleRoutes.ts` |
| GET | `/api/roles/:slug` | `auth` | `routes/roleRoutes.ts` |
| POST | `/api/roles` | `auth` `roles: admin|super_admin` | `routes/roleRoutes.ts` |
| PATCH | `/api/roles/:slug` | `auth` `roles: admin|super_admin` | `routes/roleRoutes.ts` |
| DELETE | `/api/roles/:slug` | `auth` `roles: admin|super_admin` | `routes/roleRoutes.ts` |
| GET | `/api/teams` | `auth` | `routes/teamRoutes.ts` |
| GET | `/api/teams/:id` | `auth` | `routes/teamRoutes.ts` |
| POST | `/api/teams` | `auth` `roles: admin|super_admin` | `routes/teamRoutes.ts` |
| PATCH | `/api/teams/:id` | `auth` `roles: admin|super_admin` | `routes/teamRoutes.ts` |
| POST | `/api/teams/:id/members` | `auth` `roles: admin|super_admin` | `routes/teamRoutes.ts` |
| DELETE | `/api/teams/:id/members/:userId` | `auth` `roles: admin|super_admin` | `routes/teamRoutes.ts` |
| DELETE | `/api/teams/:id` | `auth` `roles: admin|super_admin` | `routes/teamRoutes.ts` |
| GET | `/api/activity-logs` | `auth` `roles: admin|super_admin` | `routes/activityLogRoutes.ts` |
| GET | `/api/console/dashboards/templates` | `auth` `page: console` | `routes/consoleDashboardRoutes.ts` |
| GET | `/api/console/dashboards` | `auth` `page: console` | `routes/consoleDashboardRoutes.ts` |
| POST | `/api/console/dashboards` | `auth` `page: console` | `routes/consoleDashboardRoutes.ts` |
| GET | `/api/console/dashboards/:id` | `auth` `page: console` | `routes/consoleDashboardRoutes.ts` |
| PATCH | `/api/console/dashboards/:id` | `auth` `page: console` | `routes/consoleDashboardRoutes.ts` |
| PUT | `/api/console/dashboards/:id/layout` | `auth` `page: console` | `routes/consoleDashboardRoutes.ts` |
| DELETE | `/api/console/dashboards/:id` | `auth` `page: console` | `routes/consoleDashboardRoutes.ts` |
| POST | `/api/console/dashboards/:id/duplicate` | `auth` `page: console` | `routes/consoleDashboardRoutes.ts` |
| POST | `/api/console/dashboards/:id/widgets` | `auth` `page: console` | `routes/consoleDashboardRoutes.ts` |
| PATCH | `/api/console/dashboards/:id/widgets/:widgetId` | `auth` `page: console` | `routes/consoleDashboardRoutes.ts` |
| DELETE | `/api/console/dashboards/:id/widgets/:widgetId` | `auth` `page: console` | `routes/consoleDashboardRoutes.ts` |
| GET | `/api/controllers` | `auth` `controllerLookup` | `routes/controllerRoutes.ts` |
| GET | `/api/controllers/catalog` | `auth` `controllersModule` | `routes/controllerRoutes.ts` |
| GET | `/api/controllers/projects` | `auth` `controllersModule` | `routes/controllerRoutes.ts` |
| GET | `/api/controllers/activity` | `auth` `controllersModule` | `routes/controllerRoutes.ts` |
| GET | `/api/controllers/alarms` | `auth` `controllersModule` | `routes/controllerRoutes.ts` |
| POST | `/api/controllers/bulk-import` | `auth` `provisioningModule` `bulkImportLimiter` | `routes/controllerRoutes.ts` |
| GET | `/api/controllers/pending` | `auth` `provisioningModule` | `routes/controllerRoutes.ts` |
| POST | `/api/controllers/pending/:id/approve` | `auth` `provisioningModule` `pendingDecisionLimiter` | `routes/controllerRoutes.ts` |
| POST | `/api/controllers/pending/:id/reject` | `auth` `provisioningModule` `pendingDecisionLimiter` | `routes/controllerRoutes.ts` |
| POST | `/api/controllers/alarms/:alarmId/acknowledge` | `auth` `controllersModule` `controllerUpdateLimiter` | `routes/controllerRoutes.ts` |
| POST | `/api/controllers/alarms/:alarmId/resolve` | `auth` `controllersModule` `controllerUpdateLimiter` | `routes/controllerRoutes.ts` |
| POST | `/api/controllers` | `auth` `controllersModule` `controllerProvisionLimiter` | `routes/controllerRoutes.ts` |
| GET | `/api/controllers/:id` | `auth` `controllersModule` `loadOwnedController` | `routes/controllerRoutes.ts` |
| DELETE | `/api/controllers/:id` | `auth` `controllersModule` `controllerUpdateLimiter` `loadControllerForAdmin` | `routes/controllerRoutes.ts` |
| PATCH | `/api/controllers/:id` | `auth` `controllersModule` `loadOwnedController` `controllerUpdateLimiter` | `routes/controllerRoutes.ts` |
| PUT | `/api/controllers/:id/channels` | `auth` `controllersModule` `loadOwnedController` `controllerUpdateLimiter` | `routes/controllerRoutes.ts` |
| PUT | `/api/controllers/:id/interlocks` | `auth` `controllersModule` `loadOwnedController` `controllerUpdateLimiter` | `routes/controllerRoutes.ts` |
| GET | `/api/controllers/:id/commands` | `auth` `controllersModule` `loadOwnedController` | `routes/controllerRoutes.ts` |
| GET | `/api/controllers/:id/telemetry` | `auth` `controllersModule` `loadOwnedController` | `routes/controllerRoutes.ts` |
| POST | `/api/controllers/:id/commands` | `auth` `controllersModule` `loadOwnedController` `controllerCommandLimiter` | `routes/controllerRoutes.ts` |
| POST | `/api/controllers/:id/arm-provisioning` | `auth` `controllersModule` `loadOwnedController` `controllerUpdateLimiter` | `routes/controllerRoutes.ts` |
| POST | `/api/controllers/:id/reset-provisioning` | `auth` `controllersModule` `loadOwnedController` `controllerCredentialLimiter` | `routes/controllerRoutes.ts` |
| POST | `/api/controllers/:id/revoke-provisioning` | `auth` `controllersModule` `loadOwnedController` `controllerCredentialLimiter` | `routes/controllerRoutes.ts` |
| POST | `/api/controllers/:id/credentials/rotate` | `auth` `controllersModule` `loadOwnedController` `controllerCredentialLimiter` | `routes/controllerRoutes.ts` |
| GET | `/api/ground-monitoring/calibration/:siteKey` | `auth` `page: groundMonitoring` `module: scada.ground_monitoring` | `routes/groundCalibrationRoutes.ts` |
| PUT | `/api/ground-monitoring/calibration/:siteKey` | `auth` `page: groundMonitoring` `module: scada.ground_monitoring` `groundCalibrationWriteLimiter` | `routes/groundCalibrationRoutes.ts` |
| POST | `/api/ground-monitoring/calibration/:siteKey/air-calibration` | `auth` `page: groundMonitoring` `module: scada.ground_monitoring` `groundCalibrationWriteLimiter` | `routes/groundCalibrationRoutes.ts` |
| POST | `/api/ground-monitoring/calibration/:siteKey/restore-factory` | `auth` `page: groundMonitoring` `module: scada.ground_monitoring` `groundCalibrationWriteLimiter` | `routes/groundCalibrationRoutes.ts` |
| GET | `/api/ground-monitoring/status` | none (public or device-authenticated) | `routes/groundMonitoringRoutes.ts` |
| GET | `/api/ground-monitoring/sites` | none (public or device-authenticated) | `routes/groundMonitoringRoutes.ts` |
| POST | `/api/ground-monitoring/sites` | none (public or device-authenticated) | `routes/groundMonitoringRoutes.ts` |
| PATCH | `/api/ground-monitoring/sites/:id` | none (public or device-authenticated) | `routes/groundMonitoringRoutes.ts` |
| DELETE | `/api/ground-monitoring/sites/:id` | none (public or device-authenticated) | `routes/groundMonitoringRoutes.ts` |
| POST | `/api/ground-monitoring/command` | `requireCommandRole` `groundCommandLimiter` | `routes/groundMonitoringRoutes.ts` |
| GET | `/api/hierarchy/tree` | `auth` `read` | `routes/hierarchyRoutes.ts` |
| GET | `/api/hierarchy/projects` | `auth` `read` | `routes/hierarchyRoutes.ts` |
| GET | `/api/hierarchy/projects/:id` | `auth` `read` | `routes/hierarchyRoutes.ts` |
| POST | `/api/hierarchy/projects` | `auth` `write` `hierarchyWriteLimiter` | `routes/hierarchyRoutes.ts` |
| PATCH | `/api/hierarchy/projects/:id` | `auth` `write` `hierarchyWriteLimiter` | `routes/hierarchyRoutes.ts` |
| DELETE | `/api/hierarchy/projects/:id` | `auth` `write` `hierarchyWriteLimiter` | `routes/hierarchyRoutes.ts` |
| GET | `/api/hierarchy/plants` | `auth` `read` | `routes/hierarchyRoutes.ts` |
| GET | `/api/hierarchy/plants/:id` | `auth` `read` | `routes/hierarchyRoutes.ts` |
| POST | `/api/hierarchy/plants` | `auth` `write` `hierarchyWriteLimiter` | `routes/hierarchyRoutes.ts` |
| PATCH | `/api/hierarchy/plants/:id` | `auth` `write` `hierarchyWriteLimiter` | `routes/hierarchyRoutes.ts` |
| DELETE | `/api/hierarchy/plants/:id` | `auth` `write` `hierarchyWriteLimiter` | `routes/hierarchyRoutes.ts` |
| GET | `/api/hierarchy/sites` | `auth` `read` | `routes/hierarchyRoutes.ts` |
| GET | `/api/hierarchy/sites/:id` | `auth` `read` | `routes/hierarchyRoutes.ts` |
| POST | `/api/hierarchy/sites` | `auth` `write` `hierarchyWriteLimiter` | `routes/hierarchyRoutes.ts` |
| PATCH | `/api/hierarchy/sites/:id` | `auth` `write` `hierarchyWriteLimiter` | `routes/hierarchyRoutes.ts` |
| DELETE | `/api/hierarchy/sites/:id` | `auth` `write` `hierarchyWriteLimiter` | `routes/hierarchyRoutes.ts` |
| GET | `/api/reports/controllers/:type` | `auth` `module: reports.controllers` `reportLimiter` | `routes/reportRoutes.ts` |
| GET | `/api/reports/ground-monitoring/sites` | `auth` `module: reports.ground_monitoring` `reportLimiter` | `routes/reportRoutes.ts` |
| GET | `/api/reports/ground-monitoring/telemetry` | `auth` `module: reports.ground_monitoring` `groundTelemetryLimiter` | `routes/reportRoutes.ts` |
| GET | `/api/board-profiles` | `auth` `read` | `routes/boardProfileRoutes.ts` |
| GET | `/api/board-profiles/:id` | `auth` `read` | `routes/boardProfileRoutes.ts` |
| POST | `/api/board-profiles` | `auth` `write` `hierarchyWriteLimiter` | `routes/boardProfileRoutes.ts` |
| PATCH | `/api/board-profiles/:id` | `auth` `write` `hierarchyWriteLimiter` | `routes/boardProfileRoutes.ts` |
| POST | `/api/board-profiles/:id/clone` | `auth` `write` `hierarchyWriteLimiter` | `routes/boardProfileRoutes.ts` |
| DELETE | `/api/board-profiles/:id` | `auth` `write` `hierarchyWriteLimiter` | `routes/boardProfileRoutes.ts` |
| GET | `/api/provisioning-tokens` | `auth` `module: scada.provisioning` | `routes/provisioningTokenRoutes.ts` |
| POST | `/api/provisioning-tokens` | `auth` `module: scada.provisioning` `hierarchyWriteLimiter` | `routes/provisioningTokenRoutes.ts` |
| POST | `/api/provisioning-tokens/:id/revoke` | `auth` `module: scada.provisioning` `hierarchyWriteLimiter` | `routes/provisioningTokenRoutes.ts` |
<!-- api-routes:end -->

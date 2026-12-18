# Ground Monitoring: private HiveMQ Cloud broker through the SpaceIoT backend

Audit finding GM-01 (CRITICAL) was that the Groundwater Monitor dashboard and its controllers used `broker.emqx.io`, a public, unauthenticated broker. The browser connected straight to it, anyone could read the readings or publish calibration, `REBOOT` and OTA commands, and nothing was audited.

That path is gone. The GLT500T controllers (firmware v2.0.1) publish to a **private HiveMQ Cloud** broker. Only the SpaceIoT backend talks to it. The dashboard has no MQTT client and no network access at all.

## How it works

```
GLT500T controller ──TLS 8883──► HiveMQ Cloud (private) ◄──TLS── SpaceIoT backend
                                                                  │  services/groundMonitoringMqttService.ts
                                                                  │  REST: /api/ground-monitoring/status|command|calibration
                                                                  ▼  Socket.IO rooms ground:{siteTopic}
                                           app/scada/ground-monitoring/page.tsx (signed in: apiFetch + socket)
                                                                  │  postMessage, schema-checked (lib/groundCalibrationBridge.ts)
                                                                  ▼
                                public/ground-monitoring/index.html (sandboxed, no token, connect-src 'none')
```

### Topics (prefix `GROUND_MQTT_TOPIC_PREFIX`, default `capuf/glt500t`)

| Topic | Direction | Payload |
|---|---|---|
| `{prefix}/{siteId}` | controller → backend | telemetry JSON: `water_level_bgl_m`, `temperature_c`, `level_voltage_v`, `temperature_voltage_v`, `depth_m`, `head_m`, `dtw_m`, `noise_mv`, `wire_length_m`, `casing_height_m`, `air_zero_v`, `correction_m`, `water_density_kg_m3`, `uptime_s`, `level_status`, `temperature_status`, `field_status`, `cal_count`, `seq`, `signal_csq`, `fw` |
| `{prefix}/{siteId}/status` | controller (LWT) → backend | `online` / `offline` |
| `{prefix}/{siteId}/calibration/ack` | controller → backend | `{ key, value, result, reason?, cal_count? }` |
| `{prefix}/{siteId}/calibration/cmd` | backend → controller | `WIRE=<m>` or `CORRECTION=<m>`, QoS 1, never retained |

The backend subscribes to `{prefix}/+`, `{prefix}/+/status` and `{prefix}/+/calibration/ack` at QoS 1. It keeps only whitelisted fields: numbers must be finite, texts are short printable ASCII, and payloads are at most 4 KB. It caches the latest state per site (up to 500 sites).

### Backend configuration (`backend/.env`, never in a frontend env file)

| Key | |
|---|---|
| `GROUND_MQTT_URL` | `mqtts://<cluster>.hivemq.cloud:8883` (or `wss://…`). Plain `mqtt://` is refused. |
| `GROUND_MQTT_USERNAME`, `GROUND_MQTT_PASSWORD` | Backend's own HiveMQ credentials. |
| `GROUND_MQTT_TOPIC_PREFIX` | Default `capuf/glt500t`. Wildcards are not accepted. |
| `GROUND_MQTT_CLIENT_ID` | Optional. The default is `spaceiot-backend-ground-<random>`. |
| `GROUND_HISTORY_SAVE_INTERVAL_SEC` | Historian interval per site, 1 to 86400 seconds. Default `60`. |
| `GROUND_STATUS_SAVE_DEBOUNCE_MS` | Least time between two status-triggered writes per site. Default `30000`; `0` disables. |
| `GROUND_STALE_TIMEOUT_MS` | Freshness window. A site with no fresh (non-retained) telemetry for this long goes `offline` with reason `stale_timeout` (checked every 15 s and broadcast at once). `offline` on `/status` (Last Will) applies at once; a retained `online` with no fresh telemetry since start-up shows as `offline` / `no_data` until a reading arrives. 10000–86400000 ms, default `90000`. |

The service stays off until the URL, username and password are all set. The dashboard then shows the broker lamp as *Not configured*. Credentials are never logged and never sent to a client.

### API and sockets

- `GET /api/ground-monitoring/status[?topic={prefix}/{siteId}]` returns the broker state, the sites heard from since the backend started, and the cached telemetry, status and last ACK of one site.
- `POST /api/ground-monitoring/command` takes `{ topic, command: 'WIRE' | 'CORRECTION', value }`:
  - **Who:** `engineer`, `admin` or `super_admin` only.
  - **Limits:** `WIRE` 0.1–1000 m, `CORRECTION` 0–60 m. The value must be a JSON number, is rounded to the millimetre, and is published as `WIRE=52.000`.
  - **Rate limit:** 20 commands per 10 minutes per user.
  - **Audit:** each command is recorded in `ActivityLog`: `GROUND_COMMAND_SENT`, `_FAILED`, `_DENIED` or `_RATE_LIMITED`. The controller's reply to a command (matched for 5 minutes) is logged as `GROUND_COMMAND_ACKED` or `_REJECTED`.
  - **Broker down:** the request fails with 503 `BROKER_UNAVAILABLE`.
- Every route checks `auth`, then the SCADA page, then the `scada.ground_monitoring` module, then the role.
- Socket.IO:
  - `joinGroundSite(topic, ack)` checks the same page and module.
  - Events go to `ground:{siteTopic}`: `groundTelemetry`, `groundStatus` and `groundAck`.
  - `groundBroker` goes to every viewer.
- **Per-customer isolation (site registry).** Every site has one owner in `GroundSite` (`backend/src/models/GroundSite.ts`):
  - `admin` / `super_admin` see every site;
  - every other user sees, joins, commands and reports on only the sites they own;
  - a site outside the caller's scope answers like an unknown one: 404 `SITE_NOT_FOUND` over HTTP, `not_found` from `joinGroundSite`.
  This applies to `/status`, `/command`, `joinGroundSite` (telemetry, status and ACK rooms) and Reports › Groundwater Monitoring (`/sites`, `/telemetry` in every format).

### Site registry (`/api/ground-monitoring/sites`)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/sites` | anyone with the module | the caller's sites (admins: all; `?owner=<userId>` filters) |
| POST | `/sites` | engineer / admin / super_admin | `{ siteTopic, displayName?, enabled?, owner?, projectId?, plantId?, hierarchySiteId? }`; only admins may set another `owner` |
| PATCH | `/sites/:id` | engineer (own sites) / admin | `displayName`, `enabled`, `owner` (admins), hierarchy link; `siteTopic` is immutable |
| DELETE | `/sites/:id` | engineer (own sites) / admin | |

Every write is audited (`GROUND_SITE_CREATED`, `_UPDATED`, `_DELETED`, `_DENIED`) and refreshes the live allowlist at once; the backend also reloads it every minute.

**Allowlist.** `GROUND_REQUIRE_REGISTERED_SITES` (default `true` when `NODE_ENV=production`, `false` otherwise): when true, messages from a site topic that is not registered, or is `enabled: false`, are dropped before they reach the cache, Socket.IO or the historian (logged at most once an hour per topic). Register every production site before turning it on, or its data stops.

**Cache bound.** Registered sites are never evicted from the in-memory cache, so their live state and historian throttle cannot be reset by other traffic; at most 500 unregistered sites are cached (oldest evicted first).

### Dashboard

- **Live Data:**
  - broker, controller and data lamps, and an active-alarms banner (offline, stale data, level / temperature sensor fault, negative BGL, broker or app link down);
  - two primary cards, Water Level (m BGL) and Water Temperature (°C), with "Sensor Disconnected" fault states;
  - a well schematic (ground level, casing, wire, water level) and a 15-minute trend;
  - a collapsible Sensor Diagnostics strip (ADS1115 level voltage, GPIO25 temperature voltage, CSQ, air zero).
- **Calibration:** Site Calibration (see [glt500t-calibration.md](glt500t-calibration.md)): Step 1 Air Calibration and Step 2 Site Dimensions & Correction. Each is saved through the app, then sent to the controller as `AIR_CAL=START` (30 s routine) or `AIR_CAL=<V>` / `WIRE`, `CASING`, `CORRECTION`, `DENSITY`; progress shows as Sent → ACK → Telemetry verified.
- **Event Log:** this session's events, with CSV export.

The dashboard is sandboxed: no `allow-same-origin`, CSP `connect-src 'none'`, and only its own `glt500t-calibration.js` is loaded. It accepts messages only from its parent window, with the origin pinned. The wrapper accepts messages only from the iframe's window with origin `null`. The wrapper never forwards tokens, headers or broker credentials to the dashboard.

## Historian and reports

Every valid telemetry reading that is not retained is also written to MongoDB (`models/GroundTelemetry.ts`). The collection has **no TTL index**, so history is kept permanently.

- **When a reading is stored, per site:** the first reading after start-up, then once per `GROUND_HISTORY_SAVE_INTERVAL_SEC`. A reading is stored at once when `cal_count` changes, when `level_status` or `temperature_status` changes (at most once per `GROUND_STATUS_SAVE_DEBOUNCE_MS`, default 30 s, so a floating input cannot flood the historian), or when `water_level_bgl_m` moves 0.05 m or more from the last stored point. That is about 1,440 documents per site per day.
- **Retained messages are not stored.** A retained message replays an old reading after a reconnect.
- **Writes are fire-and-forget.** A database error is logged at most once a minute and never delays or stops the live Socket.IO stream.
- **Timestamps** are when the backend received the reading. The firmware sends no clock.

**Reports › Groundwater Monitoring** is available to users with the `reports.ground_monitoring` module (*Groundwater Monitoring Reports*):
- **Who has it:** new super_admin, admin and engineer users get it by default. Legacy users who have the Reports page and no stored report modules keep it. Anyone else needs it granted in Admin Panel › Users or through a role matrix.
- **`GET /api/reports/ground-monitoring/sites`:** sites with stored history, merged with the live sites. Each entry has `siteTopic`, `siteId`, `lastSeenAt`, `live`, `status` and `hasHistory`.
- **`GET /api/reports/ground-monitoring/telemetry`:** takes `topic` (or `siteTopic`), `from`, `to`, `format` and `tz`.
  - `format` is `json`, `csv`, `xlsx` or `pdf`.
  - `tz` is an IANA zone. The default is `Asia/Kolkata`.
  - The period is at most 31 days. The default is the last 24 hours.
  - JSON returns the summary for the whole period plus the first 100 rows.
  - Files are capped at 20,000 rows (CSV and Excel) or 2,000 rows (PDF). A period with more readings is downsampled evenly, and the summary still uses every reading.
  - A period with more than 250,000 readings is refused.
- **Exports** reuse the 4G controller report writers: CSV with formula neutralisation, ExcelJS, and the built-in PDF writer. The Excel data sheet and the PDF header show the site, the period and the summary.
- **Controls:** the route is rate limited by `reportLimiter`. File exports are audited as `REPORT_EXPORTED`, with `report: 'ground_monitoring'`.

## Removed

- The `broker.emqx.io` connection, Paho and Chart.js (`public/ground-monitoring/vendor/`), the public-broker warning banner, the `NEXT_PUBLIC_GROUND_MONITORING_CONTROLS` / `?controls=demo` switch, and the broker, Apps Script and Open-Meteo entries in the dashboard CSP.
- Features of the old dashboard that firmware v2.0.1 does not support: the Google Sheets history and reports, the schedule and interval settings, air calibration, `ATM_PA`, `REBOOT`, OTA, and the "Send calibration to device" command (`GLT500T_CAL=`).

## Still open

1. **Single backend instance for the broker link.** The site cache and pending-command matching live in memory, as for the 4G controllers. With `REDIS_URL` set, Socket.IO rooms span instances, but only one instance should hold the HiveMQ subscription.
2. **Historian growth.** About 0.5 M documents per site per year at the default interval. It is kept permanently by default; `GROUND_TELEMETRY_RETENTION_DAYS` adds a TTL (see `docs/device-data-retention.md`).

## Per-device HiveMQ credentials and ACLs

The backend never shares its own broker user with devices. Give **each GLT500T its own credential** on HiveMQ Cloud and restrict it to its own site topic, so a leaked device password cannot read or spoof any other site.

1. HiveMQ Cloud console → *Access Management* → *Credentials*: create one credential per device, e.g. username `glt500t-bw3`, with a long random password. Flash it into that device only.
2. *Roles / Permissions*: create a role for that device that allows only:

   | Topic | Permission |
   |---|---|
   | `{prefix}/{siteId}` | publish (telemetry) |
   | `{prefix}/{siteId}/status` | publish (birth / LWT, retained) |
   | `{prefix}/{siteId}/calibration/ack` | publish |
   | `{prefix}/{siteId}/calibration/cmd` | subscribe |

   No wildcards, no other site, nothing else. Assign the role to the device's credential only.
3. The backend credential (`GROUND_MQTT_USERNAME`) needs subscribe on `{prefix}/+`, `{prefix}/+/status` and `{prefix}/+/calibration/ack`, and publish on `{prefix}/+/calibration/cmd`. It must not be flashed into any device.
4. Register the site in `/api/ground-monitoring/sites` and assign its owner **before** the device goes live (the production allowlist drops unregistered sites).
5. Retiring a device: delete its HiveMQ credential first, then disable or delete its `GroundSite`.
6. Rotation: create the new credential, flash the device, then delete the old credential. HiveMQ keeps an existing session connected until it reconnects, so disconnect the old client from the console if needed.

For a self-hosted EMQX or Mosquitto broker, the same ACL applies; see the provisioning section in `docs/controllers-4g.md`.

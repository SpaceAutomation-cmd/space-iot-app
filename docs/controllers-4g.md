# 4G I/O Controllers (ESP32 + Quectel EC200U)

Backend integration for the 4DI / 4DO / 2AI / 2AO cellular I/O controller.
- **Production firmware:** [`firmware/spaceiot_4g_io_controller`](../firmware/spaceiot_4g_io_controller), protocol v2.
- **Prototype firmware:** `All_IOs_inputs_working.ino`, protocol v1, kept outside the repo.
- **Not covered:** the groundwater monitor (`All_data_visible.ino`, `SpaceIoT_EC200U_GLT500T_*.ino`) is a different controller type that uses `gsm/...` topics.

> **Safety status:** physical output commands are **disabled by default**
> (`CONTROLLER_COMMANDS_ENABLED` must be exactly `true`). Do not enable them on any
> production or shared environment until every item in [Rollout gates](#rollout-gates) is done.
> The **prototype** firmware uses a public, unauthenticated, plaintext broker
> (`broker.emqx.io:1883`) and **must not** be connected to production or field equipment.
> Use the repository firmware instead.
> The detail page offers **DO ON/OFF buttons to control roles only**, each behind a
> confirmation dialog. They call the same `POST /api/controllers/:id/commands`, so they do
> nothing while `CONTROLLER_COMMANDS_ENABLED` is off (the buttons are shown disabled with the
> reason). There are no AO setpoint controls. Operators and viewers see monitoring only.

---

## 1. Architecture

```
ESP32 + Quectel EC200U (UART2 115200) + SIM ── LTE (APN) ── internet
  │  MQTT 3.1.1 over TLS 8883, client ID = username = controllerId, per-controller password
  │  publishes  controllers/{controllerId}/state   JSON telemetry (2 s + on change)
  │  publishes  controllers/{controllerId}/ack     JSON command ACK (protocol v2)
  │  subscribes controllers/{controllerId}/cmd     JSON {id,ch,v} (v2) | text "DO1=1" (v1)
  ▼
Broker with per-controller ACLs:
  local  — in-process Aedes (services/mqttAcl.ts); optional controllers-only TLS listener
  cloud  — HiveMQ Cloud (credentials + ACL created manually per controller)
  aws    — AWS IoT Core (X.509 per controller)
  ▼
backend/src/server.ts handleMqttMessage ──► services/controllerService.ts
  ├─ validates telemetry / ACKs (services/controllerProtocol.ts), inbound flood guard
  ├─ updates NetworkDevice.controller snapshot + status (+ presence, local mode)
  ├─ ACKNOWLEDGED / REJECTED / CONFIRMED / TIMEOUT / FAILED on ControllerCommand records
  ├─ samples ControllerTelemetry history
  └─ emits ONLY to Socket.io room controller:{deviceId}
  ▲
REST /api/controllers  (auth → owner → control role → rate limit → validation → audit)
  ▲
Next.js UI (Registry, D2 detail: telemetry, diagnostics, presence, command history; channel config + confirmed DO buttons for control roles)
```

No browser ever connects to MQTT or receives broker credentials.

### Feature flags (both default OFF, independent of each other)

| Variable | Effect when exactly `true` | Any other value / unset |
|---|---|---|
| `CONTROLLER_MQTT_SUBSCRIBE` | In `cloud` and `aws` modes (and the local-mode fallback client on a foreign broker) the backend subscribes to `controllers/+/state`. | **No** controller subscription on external brokers. Legacy device subscriptions are unchanged either way. |
| `CONTROLLER_COMMANDS_ENABLED` | Authorized users may send output commands. | Every command is refused with 503 and nothing is published. |

- The comparison is exact and case-sensitive: `TRUE`, `1`, `yes`, ` true` all mean **off**.
- `CONTROLLER_MQTT_SUBSCRIBE` with an unrecognised value logs a warning and stays off; it
  never stops the backend from starting. (`CONTROLLER_COMMANDS_ENABLED` with an
  unrecognised value currently aborts startup during env validation — fail-closed.)
- The local in-process Aedes broker needs no subscription (the backend observes publishes
  directly), so local development works with `CONTROLLER_MQTT_SUBSCRIBE` unset.
- A refused subscription (SUBACK `0x80`), a broker permission error or an exception is
  logged as a warning; legacy device topics keep working and startup continues.
- Enabling the subscription never enables commands.

### Single backend instance only

Live controller state, per-controller processing queues and the status/timeout tracker are
held **in one backend process**. Running more than one backend instance is **not supported
for 4G controllers**: telemetry and confirmations would split across instances and timeouts
could fire twice.

With `REDIS_URL` set (`backend/src/services/redis.ts`) the shared parts are already in Redis:
rate limits, Socket.io rooms (`@socket.io/redis-adapter`), device pairing codes (with a TTL)
and a leader lock (`SET NX PX`) so that only one instance runs the background sweeps. Still
missing for horizontal scaling of controllers: shared live state and command locks, and a
single designated MQTT subscriber or broker shared subscriptions (`$share/…`). Without
`REDIS_URL` everything stays in memory (local development needs no Redis).

### Data model

| Store | Purpose |
|---|---|
| `NetworkDevice` (`protocol: 'gsm'`) + `controller` sub-document | The single device registry. `controller.controllerId` is server-generated, immutable and uniquely indexed (partial index — existing devices unaffected). Holds the password **hash** (`select:false`), model, latest state snapshot, firmware version (only if reported), reboot/reject metadata. `status` only ever uses the existing values `provisioning` / `online` / `offline`; the *stale* link state is computed, never stored. |
| `ControllerCommand` | Append-only command audit (no TTL). |
| `ControllerTelemetry` | Sampled history, 30-day TTL. |

## 2. Topics and wire format

`controllerId` = `c4g-` + 16 hex chars. It is also the MQTT **client ID** and **username**.
There is one topic standard, the `controllers/` namespace. Nothing else exists for this
controller type, so there are no status or firmware-update topics. The MQTT last will (FW-04)
reuses the state topic: the plain-text payload `offline`, QoS 0, not retained.

| Topic | Direction | Publisher → subscriber | QoS / retain | Authorization (local ACL; replicate on HiveMQ/AWS) |
|---|---|---|---|---|
| `controllers/{id}/state` | device → SCADA | controller → backend | 0 / no | publish: only controller `{id}`; receive: backend only |
| `controllers/{id}/ack` | device → SCADA | controller → backend | 0 / no | publish: only controller `{id}`; receive: backend only (v2) |
| `controllers/{id}/cmd` | SCADA → device | backend → controller | 0 / **never retained** | publish: backend only; subscribe/receive: only controller `{id}` |

**Telemetry**, `state`. Example (v2):

```json
{"di":[1,0,0,0],"do":[0,1,0,0],"ai_v":[1.234,2.301],"ao_v":[0.00,1.65],"uptime_s":5321,
 "fw":"spaceiot-4gio-2.0.0","proto":2,"csq":20,"rssi_dbm":-73}
```

| Field | Type | Unit / range | Required |
|---|---|---|---|
| `di`, `do` | 4 × 0/1 | DI levels (active HIGH) / reported DO state | yes |
| `ai_v` | 2 × number | volts at the terminal (pin V × `AI_TERMINAL_SCALE`), sanity −1…1000 | yes |
| `ao_v` | 2 × number | volts, 0…3.35 (8-bit DAC quantized) | yes |
| `uptime_s` | integer ≥ 0 | seconds since boot (64-bit timer, no 49-day wrap); a decrease = reboot | yes |
| `fw` | string `[\w.+-]{1,32}` | firmware version | optional |
| `proto` | integer 1…9 | wire protocol; absent = 1 | optional |
| `csq`, `rssi_dbm` | integer | `AT+CSQ` 0…31 (99 = unknown); dBm = −113 + 2·csq | optional |
| `op` | string, 1–32 of letters, digits, space `. & + ( ) ' - _` | network operator, `AT+COPS?` (firmware 2.1.0+) | optional |
| `vbat_mv` | integer 2500…30000 | modem supply voltage in mV, `AT+CBC` (firmware 2.1.0+) | optional |

The latest `csq`/`rssi_dbm`/`op`/`vbat_mv` are kept **in backend memory only** and returned as
`live.cellular` in REST snapshots (null until the first report after a backend restart).

Validation is strict, the payload must be ≤ 1 KB, and optional fields are used only when well-formed. Values are never invented.
- **Invalid payloads:** dropped and counted (`rejectedTelemetryCount`). They don't update last-seen or status.
- **Flood guard:** each controller gets 10 messages as a burst, then 5 per second; the excess is dropped and counted. The firmware sends one every 2 s.
- **Timestamps:** the backend's receive time is used. The device has no trusted clock, so device timestamps are not accepted.

**Command**, `cmd`. The backend builds the payload server-side, by the firmware's last reported `proto`:
- v1 (prototype): text `DO1=1`, `AO2=1.65`.
- v2: JSON `{"id":"<commandId uuid>","ch":"DO1"|…|"AO2","v":<0|1 | volts 0…3.3>}`.

A reflashed v1 device automatically gets text commands again.

**ACK**, `ack`, v2 only:
- Format: `{"id":"<commandId>","st":"ok"}` or `{"id":"…","st":"rejected","code":"bad_channel"|"bad_value"|"value_out_of_range"}`.
- Limits: ≤ 256 bytes, strict schema.
- Matching: by command ID **and** the controller's own device, so a controller cannot acknowledge another controller's command.

## 3. Commands, acknowledgement and its limitation

Lifecycle: `PENDING → SENT → [ACKNOWLEDGED →] CONFIRMED | TIMEOUT | FAILED`, or
`REJECTED` (v2 firmware refused it), `SUPERSEDED` / `CANCELLED`.

| State | Meaning (never overstated) |
|---|---|
| PENDING | record created, not yet handed to the broker |
| SENT | handed to the backend's MQTT client — **not** delivered, **not** executed |
| ACKNOWLEDGED | v2 firmware validated the command ID and wrote the output pin — field equipment not yet observed |
| CONFIRMED | later telemetry reports the requested state — the only success state |
| REJECTED | v2 firmware refused it (`rejectCode`); terminal; later telemetry cannot confirm it |
| TIMEOUT | no confirmation within 15 s (with or without an ACK) |
| FAILED | broker down, publish error, or controller reboot |

Duplicate, late (after TIMEOUT/CONFIRMED), unknown-ID and foreign ACKs never change a command.

- **SENT means only that the backend handed the publish to its MQTT client.** It is never
  shown as success.
- **CONFIRMED** is set only when telemetry received after the command reports the requested
  state: DO exactly; AO within **±0.02 V** of the DAC-quantized value
  (`round(v/3.3·255)/255·3.3`).
- **TIMEOUT** after **15 s** without confirmation. A later matching telemetry does not turn a
  TIMEOUT into CONFIRMED (the UI simply shows the reported state).
- **FAILED** on publish error, broker disconnected, or controller reboot (uptime decreased —
  outputs were reset to LOW / 0 V by the firmware).
- A newer command on the same channel **supersedes** the open one. A repeated
  `clientRequestId` returns the existing command and never publishes again.
- Commands are refused unless the controller is **live** (telemetry ≤ 6 s old).

**Acknowledgement by firmware protocol.**
- **v2 firmware:** acknowledges every command ID, rejects invalid ones with a reason code, and never applies the same ID twice. It keeps the last 8 IDs.
- **v1 prototype:** has no ACK, so confirmation is state correlation only. If a command requests the state the output already has, the next telemetry confirms it (flagged `noChangeExpected`).
- **Both:** an ACK is never treated as proof of the physical output.

**No replay, by design.** Commands are published **once at QoS 0** after checking that the
backend's broker link is up. QoS 1 was rejected because MQTT client libraries keep
unacknowledged QoS 1 messages and re-send them after a reconnect, which could cause a
delayed physical action after the UI already reported TIMEOUT. A lost command therefore
surfaces as TIMEOUT. The backend never re-publishes, and joining/reconnecting sockets never
sends commands. In `aws` mode, controller commands are published directly at QoS 0. The
generic `awsIotService` wrapper, which still upgrades QoS 0 to 1 for legacy devices, is
bypassed for commands. The firmware uses a **clean session** and a QoS 0 subscription, so a
broker never queues commands for a disconnected controller.

## 4. Registration and provisioning — per MQTT mode

**Registration (D3.1).** `POST /api/controllers` (owner + control role, 10/hour/user) creates
the controller **record only**. It generates no MQTT credentials and returns none. Until
credentials are issued, the broker refuses the controller, because there is no stored hash to
verify against.
- **Identity:**
  - the system-generated `controllerId` (`c4g-…`) remains the MQTT client ID, username, topic segment and socket-room key;
  - the user-entered **Controller ID** (`controller.assetId`, e.g. `PH-ALPHA-01`, stored upper-case) is a management label only and is never used for MQTT.
- **Uniqueness:** Asset IDs are unique across all registered controllers, and so are IMEIs (15 digits, Luhn check).
- **IO configuration:** copied from the model catalogue (`CONTROLLER_MODEL_CATALOG` in `services/controllerProtocol.ts`). It is never user input, and the model is immutable after registration.
- **Projects:** there is no Project entity. Assignable projects are derived from users' `project` values: super_admin and admin may pick any of them, and other control roles only their own.

**Credential issuance** is a separate step: `POST /api/controllers/:id/credentials/rotate`
returns a one-time password once (`Cache-Control: no-store`); only a scrypt hash is stored and
the password is never logged. The platform's shared broker credentials are never returned.
The first call **issues** credentials (sets `credentialsIssuedAt`; `firstIssue: true`), and later
calls **rotate** them (sets `credentialsRotatedAt`). UI (D3.2): 4G Controllers → Registry → *Issue / Rotate
credentials*, for control roles only:
- **First issue** needs an acknowledgement checkbox. **Rotation** needs the Controller ID typed in.
- The password is masked and kept out of the page until revealed, and it is held in component state only (never Redux, storage or URLs).
- The dialog cannot be dismissed until the user confirms the password is stored; it is dropped on close.

### local (Aedes) — automatic

The backend broker authenticates controllers and enforces the ACL itself
(`services/mqttAcl.ts`):

| Client | Publish | Subscribe / receive |
|---|---|---|
| controller (`username = clientId = controllerId` + password) | only `controllers/{self}/state` and `controllers/{self}/ack` | only `controllers/{self}/cmd` |
| backend publisher (in-memory secret generated per process) | `controllers/+/cmd` + legacy topics | — |
| any other client (existing devices) | everything **except** `controllers/#` | everything, but never receives `controllers/*` |

Controller-format client IDs and the backend client ID are reserved, so they cannot be
used to kick a real session. Existing local devices are unaffected.
If port 1883 is already in use and the backend falls back to an existing foreign broker,
controller telemetry/commands do not work in that mode.

### cloud (HiveMQ Cloud or another external broker) — manual

The external broker cannot read SpaceIoT's database, so an administrator must create the
credential on the broker. **Do not reuse the platform/shared broker credentials.**

1. HiveMQ Cloud console → *Access Management* → create a credential:
   username = `controllerId`, password = the one-time password from credential issuance (rotate).
2. Attach a permission/role that allows **only**:
   - `controllers/{controllerId}/state` — **publish**
   - `controllers/{controllerId}/ack` — **publish** (protocol v2 firmware)
   - `controllers/{controllerId}/cmd` — **subscribe**
   and nothing else (no wildcards, no other topics, no retained publish).
3. Ensure the backend's own broker user may subscribe `controllers/+/state` and
   `controllers/+/ack` and publish `controllers/+/cmd`, **then** set
   `CONTROLLER_MQTT_SUBSCRIBE=true` on the backend. If `+/ack` is not permitted, the backend
   logs a warning and commands still confirm or time out from telemetry.
4. Ensure the shared device credential (used by existing ESP32 devices) has **no**
   permission on `controllers/#`.

Rotation (`POST /api/controllers/:id/credentials/rotate`, 5/hour/user) issues a new
password; update it on the broker yourself — the old one remains valid there until changed.

#### Provisioning interface (`backend/src/services/brokerProvisioning.ts`)

External-broker credentials go through one interface, `BrokerCredentialProvisioner`
(`provision({ username, password, rules })` / `revoke(username)`), selected by
`BROKER_PROVISIONER`:

| Value | Broker | What it does |
|---|---|---|
| `manual` (default) | HiveMQ Cloud, Mosquitto, anything | No network call. Returns the exact username, topics and permissions to create (steps 1–2 above). |
| `emqx` | self-hosted EMQX 5 | Creates or rotates the user in the built-in database authenticator and writes its ACL rules through the management REST API (`EMQX_API_URL` (https), `EMQX_API_KEY`, `EMQX_API_SECRET`). `revoke` deletes both. |

`controllerAclRules(controllerId)` builds the per-controller ACL from the protocol topics:
publish `state` and `ack`, subscribe `cmd`, deny everything else. The interface is not yet
called automatically by credential issuance and rotation; until it is, run it from an admin
script, or apply the `manual` steps.

Choosing a broker:

- **HiveMQ Cloud** (managed): TLS on 8883 out of the box. Credentials and roles are managed in
  the console (*Access Management*); larger plans also offer a management REST API, so check your
  plan's documentation before automating it. Use `manual`.
- **EMQX** (self-hosted): enable the built-in database authenticator and authorizer, expose the
  dashboard API on HTTPS only (behind a firewall), create an API key with the smallest scope, and
  serve MQTT over TLS (8883) with a CA-signed certificate. Use `emqx`.
- **Mosquitto** (self-hosted): `listener 8883` with `cafile` / `certfile` / `keyfile` and
  `require_certificate false`, `allow_anonymous false`, and either a `password_file` plus
  `acl_file` (`user <controllerId>` / `topic write controllers/<id>/state` …), or the dynamic
  security plugin. Use `manual` and apply the steps with `mosquitto_passwd` / the ACL file.

Whatever the broker: TLS only, one credential per device, no wildcard permissions for devices,
and the backend's own user is never flashed into a device.

### aws (AWS IoT Core) — certificates, not passwords

No password is generated in this mode. Create:

1. A Thing named `controllerId`.
2. An X.509 certificate for the Thing (the EC200U supports TLS client certificates).
3. A policy that allows only this controller (Connect as `client/{controllerId}`, Publish
   `topic/controllers/{id}/state` and `topic/controllers/{id}/ack`, Subscribe
   `topicfilter/controllers/{id}/cmd`, Receive `topic/controllers/{id}/cmd`), attached to the
   certificate. (The repository firmware uses password auth; AWS needs a client-certificate
   variant via `AT+QSSLCFG="clientcert"/"clientkey"` — not implemented.)
4. Allow the **backend's** IoT policy to subscribe `topicfilter/controllers/+/state` and
   `topicfilter/controllers/+/ack`, receive `topic/controllers/*/state|ack` and publish
   `topic/controllers/*/cmd`, **then** set `CONTROLLER_MQTT_SUBSCRIBE=true`. Do not enable the
   flag before the policy allows it.

Credential rotation returns 400 in this mode — rotate the certificate in AWS IoT.

## 5. REST API (`/api/controllers`, all require `auth`)

| Method & path | Access | Notes |
|---|---|---|
| `GET /` | owner | own controllers + live snapshot |
| `GET /catalog` | any authenticated user | supported models and their fixed IO counts |
| `GET /projects` | any authenticated user | projects the caller may assign (`scope: all` or `own`) |
| `POST /` | owner + control role, 10/hour/user | register; **no credentials** issued or returned |
| `GET /:id` | owner | detail, link state, backend broker status, open commands, `commandsEnabled` |
| `DELETE /:id` | **admin / super_admin**, any owner, 60/hour/user | delete (below); role checked before lookup (non-admins get 403 for any id) |
| `PATCH /:id` | owner + control role, 60/hour/user | edit registration metadata; the model, IO and MQTT identity are immutable |
| `PUT /:id/channels` | owner + control role, 60/hour/user | channel display configuration (below) |
| `POST /:id/commands` | owner + control role, 20/min/user | `{channel, value, clientRequestId}`; 202 = accepted, **not** confirmed |
| `GET /:id/commands?limit≤200` | owner | audit |
| `GET /:id/telemetry?from&to&limit≤2000` | owner | history |
| `POST /:id/credentials/rotate` | owner + control role, 5/hour/user | not in AWS mode |

**Channel configuration** (`PUT /:id/channels`, stored in `controller.channels`) is display
metadata only. It never changes telemetry validation, stored values or command confirmation.
Body: `{ di: [4 × {tag?, onText?, offText?}], do: [4 × {tag?, feedbackDi?}], ai: [2 × {tag?, unit?,
inMin?, inMax?, outMin?, outMax?, decimals?}] }`. Array lengths must equal the model's IO counts;
blank text / `null` numbers clear a value; AI scaling needs all four numbers (input in terminal
volts, `inMax > inMin`, `outMax ≠ outMin`) or none; `feedbackDi` is 1…number of DIs. The UI shows
a DO's equipment as running **only** when its feedback DI is HIGH.

Edits: `PUT /api/network-devices/:id` (allowlist — controllers may change only name,
description, tags and `gsm.iccid/apn/networkType`; an unchanged `gsm.imei` is accepted, but
changing it returns 400 `IMEI_CHANGE_NOT_ALLOWED`. IMEI changes go through `PATCH /api/controllers/:id`). **Delete** (`DELETE /api/controllers/:id`; the legacy `DELETE /api/network-devices/:id`
applies the same admin-only rule and cleanup to controllers):
- the device document and its MQTT password hash are deleted, so the controller can no longer log in;
- local broker: the live MQTT session is closed. `cloud` / `aws`: the response's `brokerNote`
  names the credential / Thing to remove on the external broker by hand;
- open commands become `CANCELLED / device_deleted`; command records are kept (audit) and
  telemetry history expires by its 30-day TTL;
- `controllerDeleted { deviceId }` is emitted to the controller's room, then the room is emptied;
- `CONTROLLER_DELETED` is logged (user, time, `controllerId`, `assetId`, `ownerId`, `sessionClosed`). `PATCH /api/network-devices/:id/status` is
refused for controllers.

Not owned / not a controller → **404** (existence is not revealed). Admins have no access
to other users' controllers, except `DELETE /api/controllers/:id`. Control roles: `super_admin, admin, engineer, supervisor,
ews, ows`. `operator` is view-only.

## 5a. Project → Plant → Site hierarchy (Phase 2B, `/api/hierarchy`)

Real entities replace the free-text project / site labels: `Project` (code, name, organization,
description, status, owner) → `Plant` (projectId) → `Site` (projectId, plantId, address,
`coordinates { latitude, longitude }`). Codes are unique (projects globally, plants and sites per
project); project names are unique case-insensitively. A plant's project and a site's plant are
immutable. Status `inactive` keeps a node visible but refuses new controllers.

| Method | Path | Who |
|---|---|---|
| GET | `/tree` — nested projects/plants/sites with counts of the caller's controllers (online / stale / offline / awaiting) and open alarms | any authenticated user, scoped |
| GET | `/projects`, `/projects/:id`, `/plants?projectId`, `/plants/:id`, `/sites?projectId&plantId`, `/sites/:id` | any authenticated user, scoped |
| POST / PATCH / DELETE | `/projects`, `/plants`, `/sites` (`/:id`) | super_admin, admin, engineer — within scope |

- **Scope:** admins see every project; other roles see projects they created and the project
  assigned to their account (`User.project`, matched by name or code). Anything outside scope is 404.
- **Delete protection:** a project with plants, sites or controllers, a plant with sites or
  controllers, or a site with controllers returns `409 HAS_DEPENDENTS` with the counts.
- **Audit:** `HIERARCHY_{PROJECT|PLANT|SITE}_{CREATED|UPDATED|DELETED}` with sanitized before/after;
  refused writes log `HIERARCHY_ACCESS_DENIED`. Writes are limited to 200 per user per hour.
- **Controllers:** `registration.projectId / plantId / siteId` link a controller; `project`,
  `plantName` and `siteName` stay as display labels and are synced on rename. Registration and
  `PATCH /api/controllers/:id` accept the ids (a site implies its plant and project; null unlinks
  that level and the ones below). A typed `siteName` is still accepted when no site exists yet.
  Controllers registered earlier keep their text labels and work unchanged; the legacy free-text
  `project` field is still accepted (not together with ids).
- **Filters:** `GET /api/controllers` and `GET /api/controllers/alarms` accept `projectId` (or
  `none` for unlinked controllers), `plantId` and `siteId`.

## 5b. DO interlocks & permissives (Phase 2C)

`PUT /api/controllers/:id/interlocks` (owner + super_admin / admin / engineer; audited as
`CONTROLLER_INTERLOCKS_CHANGED` with the rules before and after) replaces the rule list stored in
`controller.interlocks` (max 32). Each rule:

| Field | Values |
|---|---|
| `target` / `action` | `DO1`…`DO4` / `ON`, `OFF`, `BOTH` |
| `type` | `INTERLOCK` (block while the condition is true, default) or `PERMISSIVE` (allow only while it is true) |
| `condition` | `{ source: "DI", channel: "DI1", state: "HIGH" \| "LOW" }`, `{ source: "AI", channel: "AI1", operator: "<" \| "<=" \| ">" \| ">=", value }` (scaled engineering value; volts when unscaled) or `{ source: "CRITICAL_ALARM" }` (an active CRITICAL alarm on this controller) |
| `reason` / `enabled` | text shown to operators (≤ 160) / on-off switch |

Every DO command is evaluated **inside the controller's command queue, immediately before
publishing**, against the in-memory telemetry state — only while it is fresh (≤ 6 s). A rule whose
input is unknown (no fresh telemetry, channel not reported, alarm state unreadable) **blocks**
(fail-safe). Blocked → `409 INTERLOCK_BLOCKED` with `interlocks: [{ id, reason, condition, observed,
failSafe, … }]`, nothing is published or stored as a command, and `CONTROLLER_COMMAND_BLOCKED` is
logged with the reasons. The command body is strict: there is no bypass parameter.

## 5c. Reports (Phase 2C, `GET /api/reports/controllers/:type`)

`:type` = `telemetry` (historian in engineering units with tag names), `alarms` (alarm history) or
`health` (status, last seen, uptime, alarms, command counts). Query: `format=csv|xlsx|pdf|json`
(json = 100-row preview), `projectId` (or `none`), `plantId`, `siteId`, `controllerId` (device id
or `c4g-…`), `from`, `to`, `utcOffset` (minutes east of UTC for displayed times). Owner-scoped like
every controller API, 120 requests per user per hour, every export audited as `REPORT_EXPORTED`.
Limits: telemetry ≤ 31 days per report, alarms / health ≤ 366 days; 20,000 rows (PDF 2,000) — a
capped report says so in its notes. CSV is UTF-8 with BOM and neutralises formula-like text;
Excel has the data sheet plus an Info sheet (filters, legend, notes); PDF is A4 landscape.

## 5d. Fleet commissioning (board profiles, zero-touch bootstrap, recovery, bulk import)

**Board pinout library** (`/api/board-profiles`; read: everyone, write: super_admin / admin /
engineer; audited `BOARD_PROFILE_*` with before/after). One profile = one immutable hardware
revision (`code` + `hardwareRevision`, unique) with a pin map for exactly 4 DI / 4 DO / 2 AI / 2 AO
+ modem UART. The server rejects flash pins (GPIO 6–11), input-only pins (34–39) on DO / AO / modem
TX / PWRKEY, duplicate GPIOs, non-DAC AO, non-ADC AI and internal pulls on 34–39, and computes
`pinoutHash` = SHA-256 of the canonical pin map. Once a controller references a revision its pins
are frozen (`409 PROFILE_IN_USE_CLONE_REQUIRED`): clone it (`POST /:id/clone`) to a new revision.
Deleting a referenced profile is refused (409). `SPACEIOT_4G_IO v1.0` (this firmware's pin map,
hash `5d4564064bd0…`) is seeded at startup.

**config.h.** Register / Issue credentials / the library show a generated *Sketch Configuration
(config.h)* card (Copy / Download) with `BOARD_PROFILE_CODE`, `BOARD_HW_REV`, `BOARD_PINOUT_HASH`
and every pin, for:

- **zero-touch batch mode:** one file per batch, holding a provisioning token, the bootstrap host, the MQTT host and the APN;
- **single-device manual mode:** `CTRL_ID` + the one-time `CTRL_MQTT_PASSWORD`.

Download always saves the file as exactly `config.h` (the sketch does `#include "config.h"`): save it
directly into `firmware/spaceiot_4g_io_controller/config.h` and open `spaceiot_4g_io_controller.ino`
in Arduino IDE.

**Provisioning batch tokens** (`/api/provisioning-tokens`; super_admin / admin / engineer; audited).
There is no global fleet secret. A token (`spt_…`, shown once, only `sha256:` stored) has a
mandatory expiry (5 min – 7 days), a use limit (1–1000), an optional scope (project / plant / site,
board revision; engineers must scope to a project) and is revocable instantly.

**Arming.** `POST /api/controllers/:id/arm-provisioning { minutes ≤ 1440 }` (default 30) sets
`ARMED`. Registration can arm in the same call: `POST /api/controllers { …, armMinutes? }` (0–1440,
`> 0` for super_admin / admin / engineer only, else 403 `ARMING_NOT_PERMITTED`; without a board
profile the default active profile is used, else 409 `BOARD_PROFILE_REQUIRED`; audited
`CONTROLLER_PROVISIONING_ARMED` with `via: 'registration'`). The Register dialog sends 1440
("Auto-arm for 24 hours", checked by default for those roles). Status lifecycle: `UNPROVISIONED → ARMED → PROVISIONED`; Reset → `REPROVISION_ARMED →
PROVISIONED`; Revoke → `REVOKED`. Issuing credentials manually also marks the controller PROVISIONED.

**Bootstrap** `POST /api/controllers/bootstrap` (device-facing; mounted before CORS and auth;
rate limited per IP `BOOTSTRAP_RATE_LIMIT_PER_IP` (300) and per IMEI `BOOTSTRAP_RATE_LIMIT_PER_IMEI`
(20 — a device retrying every 60–70 s makes ≤ 15 calls, so one waiting for approval is never
throttled) per 15 min; local Aedes broker only). Header `X-Provisioning-Token`, body
`{ imei, macAddress, iccid?, boardProfileCode, hardwareRevision, pinoutHash, firmwareVersion? }`.
Checks, in order — every refusal is audited and consumes no token use:

| Check | Refusal |
|---|---|
| token valid, unexpired, unrevoked, uses left | 401 `INVALID_PROVISIONING_TOKEN` |
| controller registered with this IMEI | 404 `CONTROLLER_PENDING_APPROVAL` (listed in the Plug & Approve inbox, see below); 404 `CONTROLLER_NOT_REGISTERED` when the entry was rejected or the inbox is full |
| stored MAC / ICCID match (empty = captured and locked now, audited `CONTROLLER_HARDWARE_IDENTITY_CAPTURED`) | 409 `HARDWARE_IDENTITY_MISMATCH` (also when the reported MAC belongs to another controller) |
| token scope covers the controller | 403 `TOKEN_SCOPE_MISMATCH` |
| board code / revision / pinoutHash match the controller's profile | 409 `HARDWARE_PROFILE_MISMATCH` |
| controller not already PROVISIONED | 409 `ALREADY_PROVISIONED` (sets `recoveryRequestedAt`, audited `BOOTSTRAP_RECOVERY_REQUESTED`; **no credentials**) |
| ARMED / REPROVISION_ARMED and window open | 409 `PROVISIONING_NOT_ARMED` |

On success the token use and the controller claim are both atomic (a failed claim refunds the use);
a new per-device password is generated (scrypt hash stored) and the response is
`{ ctrlId, mqttPassword, mqttHost, mqttPort, apn, topics }` (`Cache-Control: no-store`; host / port
from `CONTROLLER_MQTT_PUBLIC_HOST` / `_PORT`).

**Reset Provisioning** (`POST /:id/reset-provisioning { reason, macAddress?, imei?, simIccid?,
armMinutes? }`, super_admin / admin / engineer): removes the MQTT password hash, closes the live MQTT
session, records swapped hardware identifiers, clears `recoveryRequestedAt` and arms
`REPROVISION_ARMED`; audited with the reason and before/after. `POST /:id/revoke-provisioning
{ reason }` revokes without re-arming.

**Bulk import** `POST /api/controllers/bulk-import { rows ≤ 1000, dryRun? }` (super_admin / admin /
engineer; 60 batches / hour). Columns: `controllerId, name, imei, macAddress, simIccid, projectCode,
plantCode, siteCode, boardProfileCode, hardwareRevision, apn, armMinutes`. Each row is validated
(formats, duplicates in the file and in the fleet, hierarchy codes in the caller's scope, active
board revision; blank board = default profile); `dryRun` only reports; otherwise valid rows are
created (owned by the caller; `armMinutes` blank = ARMED for 24 h, `0` = not armed, 1–1440 =
that window) and invalid rows skipped. Audited
(`CONTROLLER_BULK_IMPORT[_VALIDATED]`). The UI parses the CSV and sends ≤ 1000-row batches.

**Plug & Approve** (`/api/controllers/pending`, super_admin / admin / engineer). A device flashed
with a zero-touch `config.h` whose IMEI is not registered passes every token / rate-limit /
board-scope check, is upserted into the `PendingController` inbox (one entry per IMEI: reported MAC,
ICCID, board code / revision / pinoutHash, firmware, token + token scope, first / last seen,
attempts, IP) and gets 404 `CONTROLLER_PENDING_APPROVAL` — **no token use is consumed and no
credentials are issued**; the firmware keeps retrying every ~60 s. Entries expire 7 days after the
last attempt (TTL). Flood caps: per token `min(100, uses left)`, per token owner 500 (then 404
`CONTROLLER_NOT_REGISTERED`, audited `pending_inbox_full`). A token scoped to another board revision
refuses with 403 and creates no entry. Socket room `provisioning:pending-inbox` receives
`pendingControllersChanged { kind, at }` (no device data) on new / approved / rejected entries.

- `GET /pending` — open entries in the caller's scope (admins: all; engineers: token project in their
  projects, or tokens they own), newest first, with `board.valid` / `issue`
  (`PROFILE_UNKNOWN` / `PROFILE_ARCHIVED` / `PINOUT_MISMATCH`) and `macAlreadyRegistered`.
- `POST /pending/:id/approve { name, controllerId?, projectId?, plantId?, siteId?, apn?, armMinutes? }`
  (300 decisions / hour / user) — the batch token must still be active (409
  `PROVISIONING_TOKEN_UNUSABLE`), the pinout must match an active profile exactly (409
  `HARDWARE_PROFILE_MISMATCH`), the location defaults to and must stay inside the token scope (409
  `TOKEN_SCOPE_MISMATCH`), and IMEI / MAC / Controller ID must be free (409 `DUPLICATE_*`). Creates a
  controller owned by the approver with the reported identifiers, `expectedPinoutHash`, Controller ID
  `4G-<imei>` unless given, `ARMED` for `armMinutes` (default 1440). The next retry bootstraps
  normally. Audited `CONTROLLER_PENDING_APPROVED` (before / after).
- `POST /pending/:id/reject { reason? }` — marks it REJECTED (the device then gets 404
  `CONTROLLER_NOT_REGISTERED`; the entry expires after 7 days). Audited `CONTROLLER_PENDING_REJECTED`.

UI: *4G Controllers › Pending devices* and *SCADA › Provisioning › Pending devices* (count badge,
live room + 30 s polling). *Approve & Connect* locks IMEI / MAC / ICCID / board profile; the user
enters only the name and Project → Plant → Site.

**Firmware (zero-touch).**

1. **Boot:** credentials are read from NVS (`Preferences "spaceiot"`).
2. **Bootstrap:** when none are stored, the firmware brings up the PDP context and reads the ESP32 station MAC, the IMEI (`AT+GSN`) and the ICCID (`AT+QCCID`). It then POSTs over HTTPS with `AT+QHTTP*` (SSL context 1, `UFS:cacert.pem`, SNI).
3. **Store:** on 200 it saves the credentials to NVS and connects to MQTT over TLS.
4. **Refusals:** each refusal has its own serial diagnostic code. The firmware retries after about 60 s.

   | Code | Meaning |
   |---|---|
   | 80 | Failed |
   | 81 | Not registered (includes waiting in the Plug & Approve inbox) |
   | 82 | Already provisioned |
   | 83 | Profile mismatch |
   | 84 | Identity mismatch |
   | 85 | Not armed |
   | 86 | Bad token |
   | 87 | Scope |
   | 88 | Rate limited |
   | 89 | Identifiers unreadable |
5. **Recovery:** after 3 consecutive MQTT credential refusals (an operator reset the credentials), the firmware erases NVS and bootstraps again. If the unit is still PROVISIONED, this only raises *Recovery requested* in the registry.

Secrets are never printed; the HTTP exchange is not echoed to the serial log. The `AT+QHTTP*`
sequence is compile-verified; confirm it on the target modem firmware before a field rollout.

## 6. Socket.io

- `joinController(deviceId, ack)` — joins `controller:{deviceId}` only if the user is
  active, email-verified where required, and owns the controller. Ack carries a snapshot.
- `leaveController(deviceId)`.
- Server → room only: `controllerTelemetry` (incl. `protocolVersion`, optional `rssiDbm`/`csq`/`operator`/`supplyMv`), `controllerStatus`,
  `controllerCommandUpdate` (incl. ACKNOWLEDGED / REJECTED, `ackedAt`, `rejectCode`),
  `controllerPresence` (D3.3, `{ deviceId, presence }`), `controllerDeleted` (`{ deviceId }`). Never broadcast globally.
- `joinProvisioningInbox(ack)` / `leaveProvisioningInbox()` — Plug & Approve inbox room, only for
  active, verified super_admin / admin / engineer users; carries `pendingControllersChanged { kind, at }`.

## 7. Link state thresholds

| State | Rule (age of last **received** valid telemetry) |
|---|---|
| live | ≤ 6 s |
| stale | 6–30 s |
| offline | > 30 s |
| provisioning | never reported |

**Last will (FW-04).** Before connecting, the firmware registers an MQTT last will:
`AT+QMTCFG="will",…,"controllers/{id}/state","offline"`, QoS 0, not retained. When the session
dies without a DISCONNECT (4G drop, power loss), the broker publishes `offline` on the state topic,
on any broker (local, HiveMQ, AWS). The backend then shows the controller `offline` at once and
blocks commands. Before, it waited for 30 s of silence. The will is not counted as rejected
telemetry. The next valid telemetry makes the controller `live` again. The marker is kept in
memory: after a backend restart, telemetry age decides as before. If a modem refuses the will,
offline is detected only by silence, as before.

### 7a. MQTT connection presence (D3.3, local Aedes broker only)

Connection presence says whether the controller's **MQTT session is open**. It is shown as a
separate "MQTT connection" badge in the Registry and in D2 Communication Diagnostics, and it
never changes the telemetry link state above (a controller can be connected but silent).

| Presence | Meaning |
|---|---|
| `connected` | An authenticated session is open on this process's broker. Never restored from the database. |
| `disconnected` | Last session closed. Reason: `client_disconnect`, `keepalive_timeout`, `connection_error`, `connection_lost`, `session_takeover`, `backend_restart`. |
| `never_connected` | No session ever seen. UI: "Awaiting first connection". |
| `unavailable` | `cloud` / `aws` mode, or the local-broker port-in-use fallback. The backend cannot see sessions on an external broker. UI: "Not available in this broker mode". |

- **Source:** Aedes `clientReady`, `keepaliveTimeout`, `clientError` and `clientDisconnect`, for
  sessions authenticated as a controller only. Anonymous, legacy and internal clients are ignored.
- **Keepalive:** Aedes closes a session after 1.5 × the client's keepalive with no packets
  (reason `keepalive_timeout`). No firmware change.
- **Duplicate client ID:** newest session wins (Aedes default, MQTT 3.1.1). Sessions are tracked
  per connection, so a late disconnect from the replaced session is ignored, the "disconnected"
  flash is suppressed, and the takeover is counted (`takeoverCount`). Repeated takeovers can
  mean cloned credentials.
- **Flapping:** 5 or more connections within 10 minutes. It clears when the 10-minute window
  holds fewer than 5.
- **Login failures:** the ACL classifies refusals as `identity_mismatch`, `missing_credentials`,
  `unknown_controller`, `credentials_not_issued`, `bad_credentials` or `internal_error`.
  - The MQTT client always receives the same refusal (CONNACK 4).
  - Categories for known controllers are shown to the owner.
  - Unknown IDs are counted **in memory only**, never written to the database.
  - IDs not already in memory are looked up at most 30 times per minute.
- **Bounded writes:**
  - `controller.presence` is written at most once per controller per 10 s; changes coalesce.
  - Activity-log entries are written at most once per controller per minute. Events inside the
    window are written as one summary, labelled with the most significant category and carrying
    per-category counts.
- **Restart:** the local broker restarts with the backend. A stored `connected` therefore
  becomes `disconnected / backend_restart` at startup.
- **Never stored or emitted:** IP addresses, passwords, hashes or tokens.
- **Not in this phase (needs separate approval):**
  - presence for cloud brokers (firmware MQTT last-will plus a retained
    `controllers/{id}/status` topic);
  - presence for AWS IoT (`$aws/events/presence/...` lifecycle events plus a policy change).

## 8. History storage

Sample written on DI/DO/AO change (**at most once per 5 s**), on reboot, otherwise every
60 s. AI noise alone does not trigger a sample. Retention 30 days (TTL index).

| Scenario | Docs / controller / day | ≈ 30-day size / controller |
|---|---|---|
| steady state | ~1,440 | ~11–15 MB |
| worst case (inputs flapping constantly) | ≤ ~18,700 | ≤ ~150–190 MB |

Latest-state snapshot updates on `NetworkDevice` are bounded the same way (state changes at
most every 5 s, otherwise every 30 s).

## 8a. Process alarms (Phase 2A)

Alarm rules live in the channel configuration (`PUT /api/controllers/:id/channels`) and are
evaluated by the backend (`services/controllerAlarmEngine.ts`) on **every accepted telemetry
packet**, in engineering units (the same linear scaling the UI shows; volts when unscaled).

| Rule | Fields | Alarm code | Default severity |
|---|---|---|---|
| AI High-High / High | `highHigh`, `high` | `CONTROLLER_AI_HIGH_HIGH` / `CONTROLLER_AI_HIGH` | CRITICAL / MEDIUM |
| AI Low / Low-Low | `low`, `lowLow` | `CONTROLLER_AI_LOW` / `CONTROLLER_AI_LOW_LOW` | MEDIUM / CRITICAL |
| DI state | `alarmOnState` HIGH / LOW / NONE, `alarmSeverity`, `alarmMessage` | `CONTROLLER_DI_ALARM` | as configured (default HIGH) |

- **AI limits** are only evaluated while `alarmsEnabled` is true. Set limits must be ordered
  LL < L < H < HH. Each limit is its own alarm (HH and H can both be active).
- **Deadband (hysteresis):** a limit alarm raises when the value reaches the limit (≥ H, ≤ L) and
  clears only once the value is back past the limit by more than `deadband`.
- **Lifecycle** (shared reducer `services/alarmDomain.ts`): `ACTIVE_UNACK` → `ACTIVE_ACK` → `CLOSED`
  when it clears, or `ACTIVE_UNACK` → `CLEARED_UNACK` → `CLOSED` when acknowledged. A cleared alarm
  stays listed until acknowledged. One open episode per condition (fingerprint), stored in the
  `alarms` collection. Writes happen only on transitions, never per packet.
- **Roles:** changing alarm rules needs engineer / admin / super_admin (`ALARM_CONFIG_FORBIDDEN`
  otherwise; other control roles may still edit names and units). Acknowledge / resolve need a
  control role, like valve alarms. Listing is owner-scoped for every role.
- **API:** `GET /api/controllers/alarms?deviceId&severity&status&from&to&limit` (status: `open`
  default, `active`, `unacknowledged`, `history`, `all` or lifecycle values);
  `POST /api/controllers/alarms/:alarmId/acknowledge` and `/resolve` (`{ note? }`; resolve returns
  409 `ALARM_STILL_ACTIVE` while the condition is present).
- **Live:** `controllerAlarm` `{ deviceId, effect, alarm }` to `controller:{deviceId}` only.
- **E-mail:** CRITICAL and HIGH raises are e-mailed to the controller owner **only when real SMTP
  is configured** (`SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`; the Ethereal fallback is never used for
  alarms). At most one e-mail per condition per `ALARM_EMAIL_COOLDOWN_MINUTES` (default 30, checked
  against the database so it survives restarts) and at most 20 per owner per hour.
- **Audit:** `CONTROLLER_ALARM_CONFIG_CHANGED` (before/after rules), `CONTROLLER_ALARM_ACKNOWLEDGED`,
  `CONTROLLER_ALARM_RESOLVED` (before/after status). Deleting a controller closes its open alarms.
- Like the rest of the controller runtime, the engine is **single backend instance only**.

## 9. Security events (ActivityLog, module `controllers`)

`CONTROLLER_PROVISIONED`, `CONTROLLER_CREDENTIALS_ROTATED`, `CONTROLLER_COMMAND_ISSUED`,
`CONTROLLER_COMMAND_BLOCKED`, `CONTROLLER_ACCESS_DENIED`, `CONTROLLER_RATE_LIMITED`,
`CONTROLLER_DELETED`. Details contain IDs, channel, value and reason codes only — never
passwords, hashes, tokens or raw payloads. Broker authentication failures are logged to the
console (rate-limited, reason category only, without usernames or passwords).

Connection presence (D3.3, local broker) adds `CONTROLLER_MQTT_CONNECTED`,
`CONTROLLER_MQTT_DISCONNECTED`, `CONTROLLER_MQTT_SESSION_TAKEOVER`, `CONTROLLER_MQTT_FLAPPING`,
`CONTROLLER_MQTT_FLAPPING_CLEARED` and `CONTROLLER_MQTT_AUTH_FAILED`.
- These entries are attributed to the controller's owner, with `userRole: 'system'`.
- At most one entry is written per controller per minute; later events in the window become a
  summary entry with `counts` per category.
- Details contain the controller ID, counts and reason categories only.

## 10. Hardware and firmware

### Hardware (from the prototype sketch; confirm against your PCB)

| Item | Value |
|---|---|
| MCU | ESP32 DevKit (classic ESP32: DAC on GPIO25/26) |
| Modem | Quectel EC200U-CN (LTE Cat 1), modem-native MQTT/TLS AT commands (`AT+QMT*`, `AT+QSSLCFG`) |
| UART | ESP32 UART2: RX = GPIO16 ← modem TX, TX = GPIO17 → modem RX, 115200 8N1, common ground |
| DI1–DI4 | GPIO32, 33, 36, 39. Active HIGH, conditioned to 3.3 V. GPIO36/39 need **external** pull-downs |
| DO1–DO4 | GPIO18, 19, 21, 22. 3.3 V logic → driver/relay stage |
| AI1–AI2 | GPIO34, 35 (ADC1, 11 dB). 0–3.3 V at the pin; `AI_TERMINAL_SCALE` for dividers |
| AO1–AO2 | GPIO25, 26. 8-bit DAC, ~0–3.3 V |
| SIM / APN | Prototype APN `www` (Vi India). **Confirm for your operator** |

- **Signal levels:** the ESP32 pins are **not 24 V tolerant**. Industrial signals need optocouplers, driver stages and scaling.
- **Power:** modem power and peak current (LTE bursts up to ~2 A) are **not documented in the repository**. Size the supply per the EC200U hardware design guide.

### Firmware `firmware/spaceiot_4g_io_controller` (protocol v2)

- **Build:** Arduino ESP32 core 3.x, board `esp32:esp32:esp32`, verified to compile with core 3.3.12.
- **Configuration:** copy `config.example.h` to `config.h`, which is git-ignored, and set `CTRL_ID`, `CTRL_MQTT_PASSWORD`, `MQTT_HOST`, `MQTT_PORT`, `MQTT_USE_TLS` and `CELL_APN`.
  - The build fails while any `REPLACE` placeholder remains.
  - The build also fails if `CTRL_ID` is not exactly the `c4g-` + 16 hex identity.
- **TLS:** upload the broker's CA certificate to the modem file system as `UFS:cacert.pem`, using QCOM / QFLASH or `AT+QFUPL`.

**Startup:**
1. All DOs LOW and AOs 0 V, **before** anything else.
2. Task watchdog (150 s).
3. `AT`, then `ATE0` (no echo, so the password never appears on the serial port).
4. `AT+CPIN?` (SIM).
5. `AT+CEREG?` until registered, up to 3 min.
6. `AT+CSQ`.
7. `AT+QIACT?`, then `AT+QICSGP` (APN) and `AT+QIACT=1` (data, 75 s).
8. `AT+QSSLCFG` (TLS 1.2, server verification, SNI) and `AT+QMTCFG` (MQTT 3.1.1, clean session, keepalive 60 s).
9. `AT+QMTOPEN` (75 s), then `AT+QMTCONN` (logged as `<redacted>`), then `AT+QMTSUB` for its own `cmd` topic at QoS 0.
10. Publish the current state immediately, then every 2 s and on any change.

**Recovery:**
- **Backoff:** any failure schedules a retry with exponential backoff (5 s doubling to 5 min) plus jitter.
- **Modem reset:** after 6 consecutive failures, `AT+CFUN=1,1` resets the modem.
- **Rebuilding the connection:** each attempt re-checks SIM and registration first, so it never loops MQTT reconnects without a network.
- **Link loss:** `+QMTSTAT` or a failed publish triggers a reconnect.
- **Bounded waits:** every AT wait is bounded and keeps handling URCs and feeding the watchdog.

**Diagnostic codes on the serial log:**

| Code | Failed step |
|---|---|
| 10 | modem |
| 20 | SIM |
| 30 | registration |
| 40 | APN/PDP |
| 50 | MQTT open (DNS/TLS/port) |
| 60 | CONNECT refused (credentials/ACL) |
| 70 | SUBSCRIBE refused (ACL) |

**Fail-safe:** `FAILSAFE_AFTER_S` sets the seconds without a session before all outputs go to the safe state.
- When config.h does not define it, the sketch uses **300 s** (FW-03).
- The generated `config.h` and every `config.example.h` contain **300**. Files generated before audit fix F-01 contain `0`: check each unit built from one, change the value and flash it again.
- An explicit `0` means hold the last state. Choose it on the config.h card only when holding is safe for the site. The compiler prints a warning for `0`.
- Choose the value per installation.

## 10a. Network and deployment (4G reachability)

A controller on a mobile SIM reaches the broker **over the public internet**. It can never reach `localhost`, `127.0.0.1`, a LAN IP or a development PC.
- **Current dev setup:** Aedes on the developer PC at `:1883`, plaintext, anonymous legacy clients allowed. It is **not reachable** from 4G and **must not be exposed**.
- **Production template:** uses `MQTT_MODE=cloud` with HiveMQ Cloud. Railway, which hosts the backend, does not expose raw MQTT ports by default.

| Path | How | Presence | Effort |
|---|---|---|---|
| **A. HiveMQ Cloud** (recommended first) | Backend `MQTT_MODE=cloud`, `CONTROLLER_MQTT_SUBSCRIBE=true`. Per-controller credential and ACL created in the HiveMQ console (§4). Firmware `MQTT_HOST` = cluster host, port 8883, TLS with the HiveMQ CA | **Not available** (backend can't see broker sessions; telemetry age still shows Online/Stale/Offline) | Console work only. Same broker the existing EC200U groundwater monitors use |
| **B. Self-hosted local broker** | Backend `MQTT_MODE=local` on a host with a public IP/DNS name. Set `MQTT_TLS_PORT=8883`, `MQTT_TLS_CERT_PATH`, `MQTT_TLS_KEY_PATH` (CA-signed certificate for the DNS name). Open **only** 8883 in the firewall and keep `MQTT_PORT` private | **Full** (D3.3) | Needs a VM or host with a TCP port; Railway's TCP proxy is possible but untested |
| C. AWS IoT Core | Per-controller X.509 | Not available | Firmware client-certificate variant not implemented |

**TLS listener (path B):**
- **Access:** authenticated controllers and the backend's internal client only. Anonymous and legacy clients are refused.
- **ACLs:** identical per-topic rules to the plain listener.
- **TLS:** 1.2 or newer.
- **Bad config:** the listener stays off, with a logged error, if the settings are incomplete or the certificate can't be read.

## 10b. Testing

| Layer | What | How |
|---|---|---|
| Unit / integration | protocol, ACL (incl. `ack`), presence, command + ACK lifecycle, flood guard, TLS config, subscription | `cd backend && npm test`; `cd frontend && npm test` |
| Simulator | protocol v2 (or `--proto 1`) controller, synthetic I/O, ACKs | `SIM_CONTROLLER_PASSWORD=<pw> node backend/scripts/controller-simulator.mjs --id c4g-… [--tls --port 8883 --ca ca.pem]` (refuses non-local hosts without `--allow-remote`) |
| Firmware build | compile check | `arduino-cli compile --fqbn esp32:esp32:esp32 firmware/spaceiot_4g_io_controller` (needs `config.h`) |

**Safe first hardware test (bench only):**
1. Use a bench controller with **LEDs on the DO/AO pins**. No relays and no field wiring.
2. Register it, issue credentials, and put them in `config.h`.
3. Upload the CA certificate, then flash.
4. Watch the serial log, which should end with `MQTT connected and subscribed`.
5. In SpaceIoT, confirm telemetry is live, the firmware version and signal are shown, and Command History shows "Supported".
6. Only then enable `CONTROLLER_COMMANDS_ENABLED=true` **on a non-production backend**. Send `DO1=1` to an LED, and confirm ACKNOWLEDGED, then CONFIRMED, and that the LED lights.
7. Test power-cycle (outputs come back LOW), SIM removal, antenna removal and wrong password (diag 60, Registry shows the login failure).

**Troubleshooting:**

| Diag / symptom | Likely cause |
|---|---|
| 20 | SIM not inserted, or PIN locked |
| 30 | no coverage, antenna, or band |
| 40 | wrong APN |
| 50 | DNS or host, port blocked, wrong CA, or TLS time issue |
| 60 | wrong password, identity mismatch, or broker ACL (the Registry shows the category in local mode) |
| 70 | broker ACL is missing the `cmd` subscribe permission |
| Command TIMEOUT with ACK | the output was written but telemetry didn't report it. Check wiring and the DAC range |

## 10c. Deployment checklist

- [ ] Broker chosen (path A or B), TLS on 8883, plaintext 1883 not exposed publicly
- [ ] Per-controller credentials issued in SpaceIoT; on HiveMQ, a matching credential plus an ACL with only state/ack publish and cmd subscribe
- [ ] Backend broker user allowed `controllers/+/state`, `controllers/+/ack` and `controllers/+/cmd`; `CONTROLLER_MQTT_SUBSCRIBE=true` (cloud/aws)
- [ ] Firmware `config.h` filled, CA uploaded, APN confirmed for the SIM operator
- [ ] `FAILSAFE_AFTER_S` decided per installation
- [ ] Bench test passed with LEDs; `CONTROLLER_COMMANDS_ENABLED` stays off in production until the rollout gates (§11) pass
- [ ] Monitoring: Registry login-failure hints, the D2 diagnostics panel, and `CONTROLLER_MQTT_*` activity-log events

## 11. Rollout gates

| Step | State |
|---|---|
| R0 merge | `CONTROLLER_MQTT_SUBSCRIBE` and `CONTROLLER_COMMANDS_ENABLED` unset/false. The backend does not subscribe to controller topics on external brokers and never publishes to `controllers/`. Deploying changes nothing on production brokers. |
| R1 bench | local Aedes with ACL (no subscription flag needed), secured firmware, LEDs only, commands flag on **locally** only. |
| R2 staging | manual HiveMQ credential + ACL reviewed, backend credential allowed `controllers/+/state`, then `CONTROLLER_MQTT_SUBSCRIBE=true` (monitoring only); TLS firmware; commands flag on in staging only after that. |
| R3 production | only after: security review, fix of the shared-credential exposure in `/api/devices/register` (Phase 1 Item 3), broker ACLs in place, fail-safe policy defined. |

## 12. Rollback

- Immediate: set `CONTROLLER_COMMANDS_ENABLED=false` (or unset) and restart — commands stop,
  monitoring continues.
- Stop all external-broker controller traffic: also set `CONTROLLER_MQTT_SUBSCRIBE=false`
  (or unset) and restart — the backend no longer subscribes to `controllers/+/state`.
- Full: revert the change. Leftover `controller` sub-documents are ignored by older code;
  the `ControllerCommand` / `ControllerTelemetry` collections can be kept or dropped; the
  partial unique index only covers controller documents. Existing topics, handlers and
  devices are untouched (only the generic `PUT /api/network-devices/:id` allowlist and the
  local-mode ACL for `controllers/#` are new behaviour).

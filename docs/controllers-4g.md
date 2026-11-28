# 4G I/O Controllers (ESP32 + Quectel EC200U)

Backend integration for the 4DI / 4DO / 2AI / 2AO cellular I/O controller
(prototype firmware `All_IOs_inputs_working.ino`). The groundwater monitor
(`All_data_visible.ino`) is a different controller type and is **not** covered here.

> **Safety status:** physical output commands are **disabled by default**
> (`CONTROLLER_COMMANDS_ENABLED` must be exactly `true`). Do not enable them on any
> production or shared environment until every item in [Rollout gates](#rollout-gates) is done.
> The current prototype firmware uses a public, unauthenticated, plaintext broker and
> **must not** be connected to production or real field equipment in its current form.

---

## 1. Architecture

```
ESP32 + EC200U (4G SIM)
  │  MQTT (TLS 8883 in cloud modes), per-controller identity
  │  publishes  controllers/{controllerId}/state   JSON {di, do, ai_v, ao_v, uptime_s}
  │  subscribes controllers/{controllerId}/cmd     text "DO1=1" | "AO2=1.65"
  ▼
Private broker (local Aedes | HiveMQ/cloud | AWS IoT) with per-controller ACLs
  ▼
backend/src/server.ts handleMqttMessage ──► services/controllerService.ts
  ├─ validates telemetry (services/controllerProtocol.ts)
  ├─ updates NetworkDevice.controller snapshot + status
  ├─ confirms / fails / times out ControllerCommand records
  ├─ samples ControllerTelemetry history
  └─ emits ONLY to Socket.io room controller:{deviceId}
  ▲
REST /api/controllers  (auth → owner → control role → rate limit → validation → audit)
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

Live controller state, per-controller processing queues, the status/timeout tracker and
Socket.io rooms are held **in one backend process**. Running more than one backend
instance is **not supported**: telemetry, confirmations and room emits would split
across instances and timeouts could fire twice. Horizontal scaling would require:

- shared live state and command locks (e.g. Redis),
- a Socket.io adapter (e.g. `@socket.io/redis-adapter`),
- a single designated MQTT subscriber, or broker shared subscriptions (`$share/…`),
- moving the in-memory `express-rate-limit` stores to a shared store.

### Data model

| Store | Purpose |
|---|---|
| `NetworkDevice` (`protocol: 'gsm'`) + `controller` sub-document | The single device registry. `controller.controllerId` is server-generated, immutable and uniquely indexed (partial index — existing devices unaffected). Holds the password **hash** (`select:false`), model, latest state snapshot, firmware version (only if reported), reboot/reject metadata. `status` only ever uses the existing values `provisioning` / `online` / `offline`; the *stale* link state is computed, never stored. |
| `ControllerCommand` | Append-only command audit (no TTL). |
| `ControllerTelemetry` | Sampled history, 30-day TTL. |

## 2. Topics and wire format

| Direction | Topic | Payload |
|---|---|---|
| controller → backend | `controllers/{controllerId}/state` | unchanged prototype JSON |
| backend → controller | `controllers/{controllerId}/cmd` | unchanged prototype text command |

`controllerId` = `c4g-` + 16 hex chars. It is also the MQTT **client ID** and **username**.
Only the firmware's `MQTT_ROOT`, client ID, broker and credentials change — its parser and
command handling do not.

Telemetry validation (strict): `di`/`do` exactly 4 × 0/1, `ai_v` exactly 2 finite numbers
(sanity range −1…1000 V because `AI_TERMINAL_SCALE` may scale), `ao_v` exactly 2 in 0…3.35,
`uptime_s` non-negative integer, payload ≤ 1 KB. Optional future fields `fw`, `rssi_dbm`,
`csq` are used only when present and well-formed — values are never invented.
Invalid payloads are dropped, counted (`rejectedTelemetryCount`) and do not update
last-seen or status.

## 3. Commands, acknowledgement and its limitation

Lifecycle: `PENDING → SENT → CONFIRMED | TIMEOUT | FAILED`, or `SUPERSEDED` / `CANCELLED`.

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

**Known limitation — no command-ID acknowledgement in firmware.** Confirmation is state
correlation, not a true ACK. If a command requests the state the output already has, the
next telemetry confirms it (flagged `noChangeExpected`). A command-ID echo from the
firmware is a **required future enhancement** for reliable correlation.

**No replay, by design.** Commands are published **once at QoS 0** after checking that the
backend's broker link is up. QoS 1 was rejected because MQTT client libraries keep
unacknowledged QoS 1 messages and re-send them after a reconnect, which could cause a
delayed physical action after the UI already reported TIMEOUT. A lost command therefore
surfaces as TIMEOUT. The backend never re-publishes, and joining/reconnecting sockets never
sends commands. (Note: in `aws` mode the existing `awsIotService` wrapper upgrades QoS 0 to
QoS 1 — review this before enabling commands in AWS mode.)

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
| controller (`username = clientId = controllerId` + password) | only `controllers/{self}/state` | only `controllers/{self}/cmd` |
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
   - `controllers/{controllerId}/cmd` — **subscribe**
   and nothing else (no wildcards, no other topics).
3. Ensure the backend's own broker user may subscribe `controllers/+/state` and publish
   `controllers/+/cmd`, **then** set `CONTROLLER_MQTT_SUBSCRIBE=true` on the backend.
4. Ensure the shared device credential (used by existing ESP32 devices) has **no**
   permission on `controllers/#`.

Rotation (`POST /api/controllers/:id/credentials/rotate`, 5/hour/user) issues a new
password; update it on the broker yourself — the old one remains valid there until changed.

### aws (AWS IoT Core) — certificates, not passwords

No password is generated in this mode. Create:

1. A Thing named `controllerId`.
2. An X.509 certificate for the Thing (the EC200U supports TLS client certificates).
3. A policy that allows only this controller (Connect as `client/{controllerId}`, Publish
   `topic/controllers/{id}/state`, Subscribe `topicfilter/controllers/{id}/cmd`,
   Receive `topic/controllers/{id}/cmd`), attached to the certificate.
4. Allow the **backend's** IoT policy to subscribe `topicfilter/controllers/+/state`,
   receive `topic/controllers/*/state` and publish `topic/controllers/*/cmd`, **then** set
   `CONTROLLER_MQTT_SUBSCRIBE=true`. Do not enable the flag before the policy allows it.

Credential rotation returns 400 in this mode — rotate the certificate in AWS IoT.

## 5. REST API (`/api/controllers`, all require `auth`)

| Method & path | Access | Notes |
|---|---|---|
| `GET /` | owner | own controllers + live snapshot |
| `GET /catalog` | any authenticated user | supported models and their fixed IO counts |
| `GET /projects` | any authenticated user | projects the caller may assign (`scope: all` or `own`) |
| `POST /` | owner + control role, 10/hour/user | register; **no credentials** issued or returned |
| `GET /:id` | owner | detail, link state, backend broker status, open commands, `commandsEnabled` |
| `PATCH /:id` | owner + control role, 60/hour/user | edit registration metadata; the model, IO and MQTT identity are immutable |
| `POST /:id/commands` | owner + control role, 20/min/user | `{channel, value, clientRequestId}`; 202 = accepted, **not** confirmed |
| `GET /:id/commands?limit≤200` | owner | audit |
| `GET /:id/telemetry?from&to&limit≤2000` | owner | history |
| `POST /:id/credentials/rotate` | owner + control role, 5/hour/user | not in AWS mode |

Edits: `PUT /api/network-devices/:id` (allowlist — controllers may change only name,
description, tags and `gsm.iccid/apn/networkType`; an unchanged `gsm.imei` is accepted, but
changing it returns 400 `IMEI_CHANGE_NOT_ALLOWED`. IMEI changes go through `PATCH /api/controllers/:id`). Delete:
`DELETE /api/network-devices/:id` (controllers require a control role; open commands are
cancelled, sockets removed from the room). `PATCH /api/network-devices/:id/status` is
refused for controllers.

Not owned / not a controller → **404** (existence is not revealed). Admins have no access
to other users' controllers. Control roles: `super_admin, admin, engineer, supervisor,
ews, ows`. `operator` is view-only.

## 6. Socket.io

- `joinController(deviceId, ack)` — joins `controller:{deviceId}` only if the user is
  active, email-verified where required, and owns the controller. Ack carries a snapshot.
- `leaveController(deviceId)`.
- Server → room only: `controllerTelemetry`, `controllerStatus`, `controllerCommandUpdate`.
  Never broadcast globally.

## 7. Link state thresholds

| State | Rule (age of last **received** valid telemetry) |
|---|---|
| live | ≤ 6 s |
| stale | 6–30 s |
| offline | > 30 s |
| provisioning | never reported |

The firmware has no MQTT last-will, so offline is detected only by silence.

## 8. History storage

Sample written on DI/DO/AO change (**at most once per 5 s**), on reboot, otherwise every
60 s. AI noise alone does not trigger a sample. Retention 30 days (TTL index).

| Scenario | Docs / controller / day | ≈ 30-day size / controller |
|---|---|---|
| steady state | ~1,440 | ~11–15 MB |
| worst case (inputs flapping constantly) | ≤ ~18,700 | ≤ ~150–190 MB |

Latest-state snapshot updates on `NetworkDevice` are bounded the same way (state changes at
most every 5 s, otherwise every 30 s).

## 9. Security events (ActivityLog, module `controllers`)

`CONTROLLER_PROVISIONED`, `CONTROLLER_CREDENTIALS_ROTATED`, `CONTROLLER_COMMAND_ISSUED`,
`CONTROLLER_COMMAND_BLOCKED`, `CONTROLLER_ACCESS_DENIED`, `CONTROLLER_RATE_LIMITED`,
`CONTROLLER_DELETED`. Details contain IDs, channel, value and reason codes only — never
passwords, hashes, tokens or raw payloads. Broker authentication failures are logged to the
console (rate-limited, without usernames or passwords).

## 10. Firmware changes still required

Required before any real use:

1. Private broker host and port 8883 with TLS: `AT+QSSLCFG` (CA certificate, SNI,
   verification) and `AT+QMTCFG="ssl",1,1,<ctx>`.
2. Authenticated connect: `AT+QMTCONN=1,"<controllerId>","<controllerId>","<password>"`
   (AWS mode: client certificate instead of a password).
3. `MQTT_CLIENT_ID = controllerId`, `MQTT_ROOT = controllers/<controllerId>`.
4. Do not echo the `QMTCONN` command (password) to the serial log.
5. Never commit credentials to source control.

Strongly recommended:

- MQTT last-will (`AT+QMTCFG="will"`) for broker-observed offline status.
- Subscribe to `/cmd` at QoS 1.
- Report `fw`, `rssi_dbm` or `csq` (`AT+CSQ`) and IMEI/ICCID.
- **Fail-safe output policy** on communication loss (outputs currently hold their last
  state until a reboot forces LOW / 0 V).
- **Command-ID echo** for real acknowledgements.
- Do not loop MQTT reconnects when SIM / network registration failed.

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

# API contracts: SCADA Engine ↔ SpaceIoT Core (contract version 1)

Status: Phase 0. Contracts are defined, generated and tested. **No live event flow exists yet.** Items marked **PENDING** need a change in SpaceIoT Core, which is out of scope for Phase 0.

Ground rules:
- **SpaceIoT Core is the single source of truth** for the device registry, users, authentication, RBAC and MQTT command delivery.
- The engine reads Core collections read-only. It writes only `scada_*` collections.
- The engine never talks to devices. It has no device MQTT connection and no second device registry.
- No device or MQTT field is invented. Every field below maps to a field in Core's code, with the source file named.

## 1. Schemas

| Contract | Schema (generated) | Examples | Model |
|---|---|---|---|
| Telemetry event | `contracts/telemetry/telemetry-event.schema.json` | `telemetry/examples/*.json` | `contracts.TelemetryEvent` |
| Tag binding | `contracts/tags/tag-binding.schema.json` | `tags/examples/*.json` | `contracts.TagBinding` |
| Command request | `contracts/commands/command-request.schema.json` | `commands/examples/*.json` | `contracts.CommandRequest` |
| Event envelope | `contracts/events/event-envelope.schema.json` | `events/examples/*.json` | `contracts.EventEnvelope` |
| PLC tag snapshot (`spaceiot-plc-tags-v1`, Phase 1A) | `contracts/telemetry/plc-tags-v1.schema.json` | `telemetry/examples/plc-tags-v1.json` | `contracts.PlcTagsSnapshot` |
| Project file (v1) | `contracts/scada-project.schema.json` | `examples/pump-station.project.json` | `models.ProjectFile` |

To regenerate the schemas, run `cd engine; .venv\Scripts\python -m scada_engine.contract`. `tests/test_contracts.py` fails if a committed schema differs from the models.

Common rules:
- Draft 2020-12, with `additionalProperties: false` everywhere.
- `$id` is `https://spaceautotech.com/schemas/space-automation-scada/v1/<path>`, and `x-contract-version` is `1`.
- A breaking change means a new major version: a new `$id` path and a new `version` const. Adding an optional field is not breaking.
- Some rules are cross-field (for example, DI values must be booleans, or `read_write` is allowed only on DO/AO). The Pydantic validators enforce these. JSON Schema alone can't express them, so other consumers must apply the same rules (listed per contract below).

## 2. Field mapping to SpaceIoT Core

### 2.1 Identity and tenancy

| Contract field | Core source | Notes |
|---|---|---|
| `organizationId` | `users._id` of the owner (`NetworkDevice.owner`, `GroundSite.owner`) | **PENDING (naming only).** Core has no organization model, and teams are not a data boundary. The tenant is the owning user. When Core adds organizations, this field changes meaning in contract v2. |
| `deviceId` (controller) | `networkdevices._id` | The `:id` of Core's `GET /api/controllers/:id`. |
| `deviceId` (ground) | `groundsites._id` | |
| `controllerId` | `networkdevices.controller.controllerId` | The MQTT topic segment. The generated format is `c4g-[0-9a-f]{16}`; an approved pending controller may also carry an asset ID of 2–40 characters. |
| `siteTopic` | `groundsites.siteTopic` | `{prefix}/{siteId}`, where the prefix is `capuf` or `glt500t`. |
| `projectId` | `scada_projects._id` | Engine-owned. This is **not** Core's `projects` collection (which holds registration hierarchy codes). |
| `requestedBy.userId` | Verified access token `_id` → `users._id` | Always derived on the server; clients cannot send it. |

### 2.2 Telemetry event, `telemetry.controller.state`

| Contract | Core (`models/ControllerTelemetry.ts`, `services/controllerProtocol.ts`) | Wire (`controllers/{id}/state`) |
|---|---|---|
| `values.DI1..DIn` (bool) | `di[]` | `di` |
| `values.DO1..DOn` (bool) | `do[]` | `do` |
| `values.AI1..AIn` (volts) | `aiV[]` | `ai_v` |
| `values.AO1..AOn` (volts) | `aoV[]` | `ao_v` |
| `uptimeS` | `uptimeS` | `uptime_s` |
| `reason` | `reason` (`interval`, `change` or `reboot`; derived by Core) | not on the wire |
| `protocolVersion` | `protocolVersion` | `proto` (absent means 1) |
| `occurredAt` / `serverReceivedAt` | `ts` (Core's receive time) | The firmware has no clock, so `timeSource` is `server`. |
| `quality` | **PENDING.** Core has no per-reading quality field. Proposed rule: `good` by default; `uncertain` with `qualityReason: "reboot"` when `reason=reboot`; `bad` is not emitted for controllers. | |

Channel counts follow Core's `effectiveIo` (DI ≤ 16, DO ≤ 16, AI ≤ 8, AO ≤ 2). Payloads that Core rejects (`parseTelemetry` → `ok:false`) never become events.

### 2.3 Telemetry event, `telemetry.ground.reading`

`values` keys are Core's **stored** names (`models/GroundTelemetry.ts`), not wire names: `waterLevelBglM` (wire `water_level_bgl_m`), `depthM`, `temperatureC`, `levelVoltageV`, `temperatureVoltageV`, `levelStatus`, `temperatureStatus` and `signalCsq`. `seq` maps to `seq`. `quality` is **PENDING**; the proposal derives it from `levelStatus` (`ok` → good, anything else → uncertain or bad, using the field status codes).

### 2.4 Tag binding (`scada_tag_bindings`)

| Field | Rule |
|---|---|
| `sourceField` | A controller channel (`DI1..DI16`, `DO1..DO16`, `AI1..AI8`, `AO1..AO2`) that exists on that controller's `effectiveIo`, or one of the ground fields above. |
| `dataType` | Derived by the server: DI/DO → `bool`; AI/AO → `number`; ground → `number`, except `levelStatus` and `temperatureStatus`, which are `string`. |
| `engineeringUnit` | The key is required; `null` means no unit. |
| `access` | `read`, or `read_write` (only DO/AO). **The Phase 0 API refuses `read_write`** with `403 CONTROL_DISABLED`. Ground fields are always `read`. |
| `deviceId`, `projectId` | Resolved by the server from `controllerId` / `siteTopic` and the URL. Sending them is a 422 error. |

The stored document adds `owner` (the tenant), `contractVersion`, `createdAt` and `updatedAt`.

### 2.5 Command request (contract only in Phase 0)

| Contract | Core `POST /api/controllers/:id/commands` (strict zod body) |
|---|---|
| `deviceId` | `:id` |
| `channel` (from the tag binding) | `channel` |
| `value` | `value` (`number` or `boolean`; DO 0/1/true/false; AO volts 0–3.3 V, enforced by Core) |
| `idempotency.key` | `clientRequestId` (max 64, unique per device; a duplicate returns 200 with the original command) |
| `requestedBy` | The **user's own bearer token** is forwarded, so Core applies `requireModule('scada.controllers')`, owner-only `loadOwnedController` and `requireControlRole('command')`. |
| `expiry` | The engine-side validity limit (≤ 5 min). Core then applies its own `COMMAND_TIMEOUT_MS` = 15 s confirmation timeout. |
| `commandId` | Engine correlation id. Core assigns its own `commandId`, returned in the 202 response. |

Clients send only `CommandRequestInput` `{tag, action, value, idempotencyKey}`. `build_command_request()` adds every server-side field. `SpaceIoTClient.submit_command()` raises `CommandsDisabledError` before any network call in Phase 0.

### 2.6 Event envelope

| `eventType` | `source` | `data` | Core source |
|---|---|---|---|
| `device.presence` | `spaceiot-core` | `{state, online}`, where state is `never_connected`, `connected` or `disconnected` | `STORED_PRESENCE_STATES` (`services/controllerPresence.ts`) |
| `command.status` | `spaceiot-core` | `{commandId, status, channel?, failureReason?, rejectCode?, observedValue?}` | `COMMAND_STATUSES`, `failureReason` (`models/ControllerCommand.ts`); `rejectCode` comes from the firmware ACK `code` |
| `scada.event` | `scada-engine` | free-form, ≤ 50 keys, needs `projectId` | Engine audit events (Phase 1) |

## 3. Engine HTTP API (`/api/v1/scada`, bound to 127.0.0.1:8001)

| Method | Path | Auth | Answers |
|---|---|---|---|
| GET | `/health` | public | Compact status, 503 when MongoDB is down |
| GET | `/ready` | public | MongoDB ping, 503 `DB_UNAVAILABLE` |
| GET | `/api/v1/scada/health` | public | Full report: mongodb `ok`, `unavailable` or `not_configured`; mqtt `disabled`; spaceiotApi `ok`, `degraded`, `unreachable` or `not_configured` |
| GET | `/api/v1/scada/capabilities` | public | API version, project format versions, feature flags |
| GET | `/api/v1/scada/me` | token | `{id, name, role, canAccessScada}` |
| GET | `/api/v1/scada/info` | token + `scada` page | Service info, `controlEnabled: false` |
| GET, POST | `/api/v1/scada/projects` | token + page | Owner-scoped; 409 `PROJECT_NAME_TAKEN` |
| GET | `/api/v1/scada/projects/{id}` | token + page | 404 `PROJECT_NOT_FOUND` (also when the project belongs to another owner) |
| POST | `/api/v1/scada/projects/validate` | token + page | `ValidationReport`; nothing is stored |
| GET, POST | `/api/v1/scada/projects/{id}/tag-bindings` | token + page (+ module, see below) | 201; errors 403 `CONTROL_DISABLED` or `MODULE_FORBIDDEN`; 404 `PROJECT_NOT_FOUND` or `DEVICE_NOT_FOUND`; 409 `TAG_TAKEN`; 422 `INVALID_BINDING` or `CHANNEL_NOT_ON_DEVICE` |
| GET | `/api/v1/scada/internal/ping` | `X-Internal-Token` | Service-to-service check |

Tag-binding module rules mirror Core: a controller binding needs `scada.controllers`, a ground binding needs `scada.ground_monitoring` (Core's `requireModule`).

Authentication accepts only a Core **access** token: HS256 signed with `JWT_SECRET` (engine `SPACEIOT_JWT_SECRET`), `iss=spaceiot-api`, `aud=spaceiot:access`, `type=access`, with `exp` required. Refresh, TOTP, legacy (no aud/iss) and `alg:none` tokens are refused. The user is then loaded from `users` with a safe field projection, and Core's account checks and `systemconfigs` permission context are applied.

Error body: `{"detail": {"code": "<CODE>", "message": "..."}}`. Auth codes are the same as Core's: `NO_TOKEN`, `TOKEN_EXPIRED`, `INVALID_TOKEN`, `INVALID_TOKEN_TYPE`, `USER_NOT_FOUND` (401); `ACCOUNT_DISABLED`, `EMAIL_NOT_VERIFIED`, `PAGE_FORBIDDEN`, `MODULE_FORBIDDEN` (403). Engine-only codes: `AUTH_NOT_CONFIGURED` (503), `INTERNAL_AUTH_NOT_CONFIGURED` (503) and `INVALID_INTERNAL_TOKEN` (401).

## 3A. Phase 1A: standalone PLC tag runtime

Space Automation SCADA's own Modbus TCP PLC registry and live runtime. It is **independent of SpaceIoT Core**: it uses no Core device registry, no 4G controller logic, no Ground Monitoring logic and no Core MQTT. Values come from a local SpaceIoT PLC gateway or desktop collector, or from the offline simulator. The engine never connects to a PLC (`plcDirectPoll: false`) and never writes to one (`control: false`).

### Registry (`scada_plc_devices`, `scada_plc_tags`)

**Device (Modbus TCP profile):**

| Field | Values |
|---|---|
| `name` | Unique per project |
| `tagPrefix` | `^[A-Za-z][A-Za-z0-9_]{0,23}$`, unique per project; used for generated aliases |
| `protocol` | `modbus_tcp` |
| `host` | IP address or hostname, as seen by the gateway |
| `port` | 1–65535, default 502 |
| `unitId` | 0–255, default 1 |
| `di`, `do`, `ai` | `{start, count}` with 0-based protocol addresses. Counts: DI ≤ 1024, DO ≤ 1024, AI ≤ 512, at least one point in total. |
| `pollIntervalMs` | For the gateway |
| `aiRegister` | `input` (FC 4, default) or `holding` (FC 3). Phase 1C; see §3C |
| `enabled` | — |
| `description` | — |

Areas map to Modbus functions: `di` is discrete inputs (FC 2), `do` is coils (FC 1, read-only supervision), `ai` is input registers (FC 4), or holding registers (FC 3) with `aiRegister: holding`.

**Tag:**

| Field | Rule |
|---|---|
| `tagId` | `modbus:<device_id>:<area>:<address>`. Stable; never changes. |
| `alias` | Project tag name; unique per project; this is what screens bind to |
| `dataType` | `bool` for DI/DO, `number` for AI |
| `access` | Always `read` |
| `engineeringUnit`, `description` | Optional |
| `scaling` (AI only) | `{rawMin, rawMax, euMin, euMax}`, linear; the two raw values must differ, and so must the two EU values. Default is the identity 0–65535. |
| `diagnostics` (AI only) | `{kind: none \| 4-20mA, wireBreakBelowMa: 3.6, overRangeAboveMa: 21.0}`. With `4-20mA`, `rawMin` is 4 mA and `rawMax` is 20 mA. |
| `historyDeadband` (AI only) | Absolute EU deadband |

**Quality rules:**

| Quality | When |
|---|---|
| `GOOD` | A valid fresh value |
| `BAD` | Reason `wire_break` (< `wireBreakBelowMa`), `out_of_range` (> `overRangeAboveMa`), a point `error` (`read_error`, `timeout`, `illegal_address`, `device_busy`), `comm_error` (device), or `invalid_raw` |
| `STALE` | Reason `stale`: no fresh value for `SCADA_TAG_STALE_SECONDS` (default 90), counted from min(server receive time, `capturedAt`), so late data is stale on arrival. Reason `no_data`: never received. The last value is kept. |

**`sync-tags`** creates one tag per configured address. Existing tags keep their alias, scaling, unit, diagnostics and description. Tags outside the configured ranges are returned as `orphaned`, and are deleted only with `?prune=true`. Generated aliases are `<tagPrefix>_<AREA><address>`; on a collision the suffix `_2`, `_3`, … is added.

### Ingestion contract: `spaceiot-plc-tags-v1`

`POST /api/v1/scada/ingest/plc-tags` with the header `X-SpaceIoT-Service-Token: <project-bound gateway token>` (see §3E; the token's project must equal `projectId`, else 403 `GATEWAY_PROJECT_MISMATCH`). Outside production only, the shared development credential `SCADA_INGEST_SERVICE_TOKEN` is also accepted. Both are compared in constant time. The body is at most 1 MiB and 4096 points.

```json
{"format": "spaceiot-plc-tags-v1", "projectId": "<scada_projects._id>", "deviceId": "<scada_plc_devices._id>",
 "capturedAt": "2026-12-19T08:30:00Z", "gatewayId": "gw-pumphouse-1", "sequence": 42, "commStatus": "ok",
 "simulation": false,
 "points": [{"area": "di", "address": 0, "raw": true}, {"area": "ai", "address": 30, "raw": 12000},
            {"area": "ai", "address": 31, "error": "timeout"}]}
```

- **Tenant:** taken from the registered device (`owner`), never from the payload. The device must belong to `projectId`, or the answer is 404 `DEVICE_NOT_FOUND`.
- **Errors:** a disabled device gives 409 `DEVICE_DISABLED`. A `capturedAt` more than 5 min ahead gives 422.
- **Unmapped points** (no tag at that address) are ignored and listed in `unmapped`.
- **Response** (202): `{accepted, unmapped, historyPoints, sequence}`.
- **Codes:** missing or wrong credential → 401 `INVALID_SERVICE_TOKEN`; malformed or unknown gateway token → 401 `INVALID_GATEWAY_TOKEN`; revoked → 401 `GATEWAY_REVOKED`; another project → 403 `GATEWAY_PROJECT_MISMATCH`; the project's simulator is running → 409 `SIMULATOR_RUNNING`. (`503 INGEST_NOT_CONFIGURED` no longer exists: project-bound gateway tokens always work.)
- **`raw` limits:** a finite number within ±4 294 967 296 (or a bool for di/do). `NaN`, `Infinity` and larger numbers are rejected with 422 for the whole batch.
- **Scope of the credential:** gateway credentials are separate from `SPACEIOT_INTERNAL_SERVICE_TOKEN` and grant ingestion and profile reads only. Since Phase 2A hardening each gateway has its own token bound to one project (§3E).

MQTT naming for future gateways (not implemented; the engine has no MQTT connection): `spaceiot/plc/<gatewayId>/<deviceId>/tags` carrying the same `spaceiot-plc-tags-v1` body.

### Live runtime and history

- **Cache:** in memory, per `(ownerId, projectId)`, inside one engine process. Run a single worker.
- **History** (`scada_history`, documents `{owner, projectId, tagId, ts, value, quality, qualityReason, simulation}`) is written only when:
  - the value moves by more than the deadband (the tag's `historyDeadband`, else `SCADA_HISTORY_DEADBAND_PERCENT` = 0.5 % of the EU span; any change for booleans);
  - the quality or reason changes; or
  - `SCADA_HISTORY_HEARTBEAT_SECONDS` (300) have passed since the last write.
- **MongoDB down:** points are dropped and counted, and the live cache keeps working.

### Endpoints

All of these need a Core token, the `scada` page and the caller's own project; another owner's project answers 404 `PROJECT_NOT_FOUND`.

| Method | Path | Notes |
|---|---|---|
| GET, POST | `/projects/{pid}/plc-devices` | 409 `DEVICE_NAME_TAKEN`, `TAG_PREFIX_TAKEN`, `DEVICE_LIMIT` (64) |
| GET, PUT, DELETE | `/projects/{pid}/plc-devices/{deviceId}` | PUT replaces the profile. DELETE also deletes the device's tags; history is kept. |
| POST | `/projects/{pid}/plc-devices/{deviceId}/sync-tags[?prune=true]` | `{created, kept, orphaned, pruned, tagCount}` |
| GET, POST | `/projects/{pid}/plc-tags[?deviceId=&area=]` | POST: `{deviceId, area, address, alias?, ...}`. Errors: 409 `TAG_EXISTS`, `ALIAS_TAKEN`, `TAG_LIMIT` (10,000); 422 `ADDRESS_NOT_ON_DEVICE`, `INVALID_TAG` |
| PUT | `/projects/{pid}/plc-tags/{tagId}` | Partial edit of alias, description, engineeringUnit, scaling, diagnostics or historyDeadband |
| POST | `/projects/{pid}/simulator/start`, `/stop` | Idempotent; `{running, started or stopped, simulation: true}`; 409 `SIMULATOR_LIMIT` |
| GET | `/projects/{pid}/live` | `{serverTime, staleAfterSeconds, simulator: {running}, tags: [...], byAlias: {alias: tagId}}` |
| GET | `/projects/{pid}/history?tagId=&from=&to=&limit=` | ISO times with a timezone; the default window is the last hour; range ≤ 31 days; limit ≤ 5000 (default 1000); `truncated` flag; UTC `...Z` timestamps |
| WS | `/projects/{pid}/stream` | See below |

A live tag item looks like `{tagId, alias, deviceId, area, address, dataType, value, raw, engineeringUnit, quality, qualityReason, sourceTime, receivedAt, simulation}`. Screens bind tags by `alias`; `byAlias` resolves them. The Phase 0 Core-device tag bindings (`/tag-bindings`) are not part of this runtime.

### WebSocket stream

- **Authentication:** either an `Authorization: Bearer <access token>` header, or (for browsers) a first message `{"type": "auth", "token": "..."}` sent within `SCADA_WS_AUTH_TIMEOUT_SECONDS`. Tokens are never put in the URL.
- **Origin:** a browser `Origin` must be listed in `SCADA_CORS_ORIGINS`.
- **Server messages:**
  - `snapshot` with all tags, plus `heartbeatSeconds` (the idle heartbeat period; clients treat 2× that without any message as a dead link and reconnect);
  - `update` with only the changed tags (and `removed` tag ids), coalesced every `SCADA_STREAM_INTERVAL_MS` (250 ms); quality transitions such as GOOD → STALE are included;
  - `heartbeat` after `SCADA_STREAM_HEARTBEAT_SECONDS` (15 s) idle;
  - `error`, followed by a close.
- **Phase 2A:** `alarm_snapshot` follows `snapshot`, and `alarm_update` is pushed per alarm change (see §3D).
- **Client messages** are ignored; the stream is read-only.
- **Close codes:**

  | Code | Meaning |
  |---|---|
  | 4401 | No token, invalid token, or `TOKEN_EXPIRED`. The stream closes when the access token expires; reconnect with a refreshed token. The web HMI blocks the screen with "Session Expired — Please Sign In Again". |
  | 4403 | `PAGE_FORBIDDEN` or `ORIGIN_FORBIDDEN` |
  | 4404 | `PROJECT_NOT_FOUND` |
  | 4503 | Auth or the database is unavailable |

- **Clean-up:** the subscription is removed on disconnect.

## 3C. Phase 1C: project ingest for the local Modbus TCP gateway

The local gateway (`desktop/scada_gateway`) polls PLCs **read-only** (FC 01/02/03/04 only; FC 05/06/15/16 are never sent) and pushes raw values here. The engine applies the same pipeline as the simulator and `spaceiot-plc-tags-v1`: scaling, 4–20 mA wire-break / over-range, STALE, history deadband and the WebSocket stream. The only difference is `simulation: false`.

**Authentication:** `Authorization: Bearer <credential>`, one of:
- a **project-bound gateway token** (`sgw_…`, §3E). It opens only its own project: any other project id gives 403 `GATEWAY_PROJECT_MISMATCH`. Revoked → 401 `GATEWAY_REVOKED`. This is the production credential.
- a SpaceIoT access token (Core JWT, `type=access`) of the project owner with the `scada` page. Another owner's project gives 404 `PROJECT_NOT_FOUND`; no page gives 403 `PAGE_FORBIDDEN`; refresh tokens are refused (401). The desktop gateway refuses to start with one (it expires in ~15 min); it remains for tools and tests.
- **development only:** the shared `SCADA_INGEST_SERVICE_TOKEN` (constant-time compare; the tenant is the project's owner). Accepted only when `SCADA_ENV` is not `production` and the variable is set (32+ characters). A production engine refuses to start with it set.

The same credential opens the two profile routes the gateway reads at start-up:

| Method | Path | Answer |
|---|---|---|
| GET | `/projects/{pid}/plcs` | Array of Modbus TCP device profiles (as `plc-devices`), including `aiRegister` |
| GET | `/projects/{pid}/tags` | Array of `{tagId, alias, deviceId, area, address, dataType}` |
| POST | `/projects/{pid}/ingest` | 202, body `spaceiot-plc-readings-v1` (schema `contracts/telemetry/plc-readings-v1.schema.json`) |

**Device field `aiRegister`** (new, optional): `input` (default, FC 04 input registers) or `holding` (FC 03 holding registers). Devices stored before Phase 1C read as `input`.

**Area → Modbus table:**

| Area | Table | FC |
|---|---|---|
| `di` | DISCRETE_INPUT | 02 |
| `do` | COIL (read-only supervision) | 01 |
| `ai` | INPUT_REGISTER, or HOLDING_REGISTER when `aiRegister=holding` | 04 / 03 |

**Body:**

```json
{"format": "spaceiot-plc-readings-v1", "capturedAt": "2026-12-20T08:00:00.000Z", "gatewayId": "gw-pumphouse-1",
 "sequence": 42, "simulation": false,
 "devices": [{"deviceId": "<24 hex>", "commStatus": "ok"}],
 "readings": [{"tagId": "modbus:<24 hex>:ai:0", "raw": 12000, "ts": "2026-12-20T08:00:00.000Z"},
              {"tagId": "modbus:<24 hex>:di:3", "raw": true},
              {"tagId": "modbus:<24 hex>:ai:5", "error": "timeout"}]}
```

- **`readings`:** at most 4096 per batch, no duplicate `tagId`. `raw` is bool or 0/1 for di/do, and a number for ai. `error` is `read_error`, `timeout`, `illegal_address` or `device_busy`. `quality: "BAD"` without an error counts as `read_error`. `ts` is optional per reading (defaults to `capturedAt`).
- **`devices`:** `commStatus: comm_error` marks every tag of that PLC BAD (`comm_error`). The next GOOD reading recovers it. A batch with no readings is valid only if a device reports `comm_error`.
- **Limits:** `capturedAt` / `ts` more than 5 min ahead → 422 `CAPTURED_AT_IN_FUTURE`. `raw` must be finite and within ±4 294 967 296 (`NaN`, `Infinity`, `1e308`, `10**400` → 422; the 422 body is always valid JSON). While the project's simulator runs → 409 `SIMULATOR_RUNNING`. `simulation` defaults to `false`, and the gateway always sends `false`. The value is stored as sent, so test rigs can flag their data.
- **Response:** `{format, projectId, sequence, simulation: false, accepted, historyPoints, unmapped, commErrorDevices, unknownDevices, disabledDevices}`. Readings for tags that do not exist, for PLCs of another project, or for disabled PLCs are not stored; they are listed instead.
- **4–20 mA registers:** the SpaceIoT convention is µA counts, 4000..20000 = 4..20 mA. Set the tag scaling to `rawMin 4000, rawMax 20000` with `diagnostics.kind = 4-20mA`.
- **Capabilities:** `GET /capabilities` reports `projectIngest: {format, path, header, gatewayCredentialConfigured}`.

## 3D. Phase 2A: alarms, acknowledgement and events

Alarms are evaluated by the engine on **every tag update** of the live runtime: the simulator (`simulation: true`), `POST /ingest/plc-tags` and the Phase 1C gateway `POST /projects/{pid}/ingest` (`simulation: false`). Nothing here writes to a PLC.

**Collections** (engine-owned; every document carries `owner` + `projectId`):

| Collection | Holds |
|---|---|
| `scada_alarm_rules` | One rule per document |
| `scada_alarms` | Alarm instances. `CLEARED` documents are the archive; the active list is every other state. |
| `scada_alarm_events` | Append-only journal: `RAISED`, `ACKNOWLEDGED`, `CLEARED` |

**Access:** every route needs a Core access token, the `scada` page and the caller's own project (another owner's project gives 404 `PROJECT_NOT_FOUND`). Role rules on top (Core role names; single-user mode opens everything, as in Core):

| Action | Roles | Otherwise |
|---|---|---|
| Read rules, alarms, events | anyone who can open the project | — |
| Acknowledge, acknowledge all | `operator`, `engineer`, `admin`, `super_admin` | 403 `ROLE_FORBIDDEN` |
| Create / edit / delete rules, apply a template | `engineer`, `admin`, `super_admin` | 403 `ROLE_FORBIDDEN` |

### Rule types

| `type` | Target | Raises when | Clears when |
|---|---|---|---|
| `HIHI`, `HI` | AI `tagId` + `threshold` | value ≥ threshold | value < threshold − `deadband` |
| `LO`, `LOLO` | AI `tagId` + `threshold` | value ≤ threshold | value > threshold + `deadband` |
| `DIGITAL_TRUE` / `DIGITAL_FALSE` | DI / DO `tagId` | value is true / false | value is false / true |
| `WIRE_BREAK` | AI `tagId` (4–20 mA diagnostics) | `qualityReason` `wire_break` or `out_of_range` | the tag is GOOD again |
| `COMM_LOSS` | `deviceId` (or a `tagId` of that PLC) | a tag of that PLC reports `comm_error`, **or** the PLC delivered nothing for `SCADA_TAG_STALE_SECONDS` (periodic sweep, §3E) | that PLC's next non-`comm_error` update |

- A value with BAD or STALE quality never raises or clears a value rule; the alarm holds its state.
- `deadband` (≥ 0, default 0) applies to the analog types only; any other type must send 0.
- `delaySeconds` (0–3600, default 0) is an on-delay: the raise condition must hold continuously for that long.
- `severity` is `CRITICAL`, `HIGH`, `MEDIUM` or `LOW`.
- `enabled` defaults to `true`. Disabling, deleting, or retargeting a rule (a new type, tag or PLC) clears and archives its open alarm. The `CLEARED` event then carries `reason`: `rule_disabled`, `rule_deleted` or `rule_changed`.
- `message` is 1–200 characters. `ruleKey` is optional, unique per project (pattern `[A-Za-z0-9_.:-]{1,64}`), and used by templates.

### State machine (ISA-18.2), per (project, rule)

| From | Trigger | To | Event |
|---|---|---|---|
| normal | condition (after `delaySeconds`) | `ACTIVE_UNACK` | `RAISED` |
| `ACTIVE_UNACK` | acknowledge | `ACTIVE_ACK` | `ACKNOWLEDGED` |
| `ACTIVE_UNACK` | condition clears | `CLEARED_UNACK` (stays listed) | `CLEARED` |
| `ACTIVE_ACK` | condition clears | `CLEARED` (archived) | `CLEARED` |
| `CLEARED_UNACK` | acknowledge | `CLEARED` (archived) | `ACKNOWLEDGED` |
| `CLEARED_UNACK` | condition returns | `ACTIVE_UNACK` (same alarm, `raiseCount` + 1) | `RAISED` |

Open alarms are kept in memory and written through to MongoDB. A new engine process reloads them on first use. If MongoDB is down, state changes stay in memory and the failed writes are counted.

### Endpoints

| Method | Path | Notes |
|---|---|---|
| GET | `/projects/{pid}/alarm-rules` | Array of rules |
| POST | `/projects/{pid}/alarm-rules` | 201. Errors: 404 `TAG_NOT_FOUND` / `DEVICE_NOT_FOUND`; 409 `RULE_KEY_TAKEN`, `RULE_LIMIT` (2000); 422 validation (e.g. `HI` on a DI tag, a threshold on a digital rule) |
| PATCH | `/projects/{pid}/alarm-rules/{ruleId}` | Any subset of the fields; the merged rule is validated as a whole (422 `INVALID_RULE`). Fields that do not apply to a new `type` are dropped. |
| DELETE | `/projects/{pid}/alarm-rules/{ruleId}` | `{deleted: true, id}`; 404 `RULE_NOT_FOUND` |
| POST | `/projects/{pid}/alarm-rules/defaults` | Body `{template: "pump-house"}`. Idempotent: creates only missing `ruleKey`s; existing (possibly edited) rules are untouched. Returns `{template, created, existing, skipped}`; `skipped` lists rules whose tag alias is missing. |
| GET | `/projects/{pid}/alarms[?severity=&state=]` | `{projectId, serverTime, alarms, counts}`. Open alarms only (`ACTIVE_UNACK`, `ACTIVE_ACK`, `CLEARED_UNACK`), sorted: unacknowledged first, then severity, then newest. Filters take comma lists; `counts` always covers every open alarm. |
| GET | `/projects/{pid}/alarm-events[?limit=&offset=&event=&alarmId=]` | `{events, total, limit, offset, nextOffset}`, newest first. `limit` 1–500 (default 100); `event` is a comma list of `RAISED`, `ACKNOWLEDGED`, `CLEARED`. |
| POST | `/projects/{pid}/alarms/{alarmId}/ack` | Body `{note?}` (≤ 500 characters). Returns the alarm. 404 `ALARM_NOT_FOUND` (unknown or already archived); 409 `ALARM_ALREADY_ACKED`. |
| POST | `/projects/{pid}/alarms/ack-all` | Body `{note?}`. Acknowledges every `ACTIVE_UNACK` / `CLEARED_UNACK` alarm: `{acknowledged, alarms}` |
| POST | `/projects/{pid}/simulator/faults` | Test aid, simulation only: `{wireBreak: [AI tagId], commLoss: [deviceId]}`. Wire-break tags are held at rawMin − 15 % of the span (1.6 mA); comm-loss PLCs report `comm_error`. An empty body clears it, and so does stopping the simulator. `GET /live` reports it as `simulator.faults`. |

**Alarm item:**

```json
{"id": "<24 hex>", "projectId": "...", "ruleId": "...", "ruleKey": "ph01.sump.hihi", "type": "HIHI",
 "severity": "CRITICAL", "state": "ACTIVE_UNACK", "message": "Sump level HIHI: overflow risk (>= 4.6 m)",
 "tagId": "modbus:<24 hex>:ai:0", "alias": "PH01.Sump.Level", "deviceId": "<24 hex>", "value": 4.71,
 "engineeringUnit": "m", "qualityReason": null, "threshold": 4.6, "simulation": false,
 "raisedAt": "2026-12-20T08:00:00.000Z", "clearedAt": null, "ackedAt": null,
 "ackedBy": null, "ackNote": null, "raiseCount": 1, "updatedAt": "..."}
```

- `ackedBy` is `{id, name, email, role}`. The email is read only to attribute the acknowledgement; it is never part of the session user.
- `value` is the value at the (latest) raise. It is `null` for `COMM_LOSS`.

**Event item:** `{id, projectId, alarmId, ruleId, event, state (after the event), ts, type, severity, message, tagId, alias, deviceId, value, user, note, reason, simulation}`. `user` is set for `ACKNOWLEDGED` and is `null` for system events.

**`counts`:** `{total, unacked, bySeverity: {CRITICAL, HIGH, MEDIUM, LOW}, unackedBySeverity: {...}}`, over open alarms.

### WebSocket messages (on the existing `/projects/{pid}/stream`)

- `alarm_snapshot` is sent right after the tag `snapshot`: `{"type": "alarm_snapshot", "projectId", "serverTime", "alarms": [...open alarms...], "counts": {...}}`.
- `alarm_update` is sent once per raise, clear or acknowledge, checked every `SCADA_STREAM_INTERVAL_MS`: `{"type": "alarm_update", "serverTime", "event": "RAISED" | "ACKNOWLEDGED" | "CLEARED", "alarm": {...}, "counts": {...}}`. A `CLEARED` alarm state means it left the open list.
- Tag messages (`snapshot`, `update`, `heartbeat`, `error`) are unchanged. Clients that ignore unknown message types keep working.

### Pump House template (`pump-house`)

Tags are matched by the demo aliases (`PH01.*`):

| ruleKey | Alias | Rule | Severity |
|---|---|---|---|
| `ph01.sump.hihi` | `PH01.Sump.Level` | HIHI ≥ 4.6 m, deadband 0.05 | CRITICAL |
| `ph01.sump.hi` | `PH01.Sump.Level` | HI ≥ 4.3 m, deadband 0.05 | HIGH |
| `ph01.sump.lo` | `PH01.Sump.Level` | LO ≤ 1.6 m, deadband 0.05 | HIGH |
| `ph01.sump.lolo` | `PH01.Sump.Level` | LOLO ≤ 1.2 m, deadband 0.05 | CRITICAL |
| `ph01.p01.fault` … `ph01.p03.fault` | `PH01.P0n.Fault` | DIGITAL_TRUE | CRITICAL |
| `ph01.pressure.hi` | `PH01.Discharge.Pressure` | HI ≥ 6.0 bar, deadband 0.2 | HIGH |
| `ph01.loop.<signal>.wirebreak` (6) | every 4–20 mA AI | WIRE_BREAK | HIGH |
| `ph01.plc.commloss` | the PLC of `PH01.Sump.Level` | COMM_LOSS | CRITICAL |

**Capabilities:** `features.scadaAlarms: true`, `phase: "2A"`, and `alarms: {ruleTypes, severities, states, ruleManagerRoles, ackRoles, templates}`.

## 3E. Phase 2A hardening: gateway credentials, simulator vs live, COMM_LOSS sweep, value limits

### Project-bound gateway credentials (`scada_gateways`)

Each local gateway has its own token, created for ONE project. Document: `{_id = gatewayId, owner, projectId, name, tokenHash (SHA-256 hex), revoked, revokedAt, revokedBy, createdAt, createdBy, lastSeenAt}`. The plaintext token is never stored.

| Method | Path | Roles | Answer |
|---|---|---|---|
| POST | `/projects/{pid}/gateways` | `engineer`, `admin`, `super_admin` (else 403 `ROLE_FORBIDDEN`) | 201 `{gateway, token, notice}`. **The token appears in this response only.** Body `{name}` (1–80 chars). At most 50 per project (409 `GATEWAY_LIMIT`). |
| GET | `/projects/{pid}/gateways` | anyone who can open the project | Array of `{gatewayId, projectId, name, revoked, revokedAt, revokedBy, createdAt, createdBy, lastSeenAt}`. Never a token or hash. |
| POST | `/projects/{pid}/gateways/{gatewayId}/revoke` | `engineer`, `admin`, `super_admin` | 200 with the record (`revoked: true`); idempotent. Takes effect on the next request. 404 `GATEWAY_NOT_FOUND`. |

All three need a Core access token, the `scada` page and the caller's own project (404 otherwise); single-user mode opens them, as in Core.

- **Token format:** `sgw_<gatewayId: 24 hex>_<43 url-safe chars>` (256 random bits). It contains no dots, so it can never be mistaken for a JWT. The engine finds the record by the id inside the token and compares the SHA-256 hash in constant time.
- **Where it works:** `Authorization: Bearer` on `/projects/{pid}/plcs`, `/projects/{pid}/tags` and `/projects/{pid}/ingest`; `X-SpaceIoT-Service-Token` on `/ingest/plc-tags`. Only for its own project (403 `GATEWAY_PROJECT_MISMATCH` otherwise). Never on user routes (401).
- **`lastSeenAt`** is updated at most every 30 s per gateway.
- **Shared development credential:** `SCADA_INGEST_SERVICE_TOKEN` is accepted only when `SCADA_ENV` is not `production`. It opens every project of the engine, so a production engine refuses to start with it set. Capabilities report it as `gateways.sharedDevelopmentCredential` (and the older `ingest.configured` / `projectIngest.gatewayCredentialConfigured`).

### Simulator and live gateway never mix

- `POST /projects/{pid}/simulator/start` → 409 `LIVE_INGEST_ACTIVE` when gateway data (either ingest route, including a comm_error-only batch) reached the project within `SCADA_TAG_STALE_SECONDS`.
- Both ingest routes → 409 `SIMULATOR_RUNNING` while the project's simulator runs.
- The web HMI shows the 409 as "Simulator not started: this is a LIVE project".

### Periodic COMM_LOSS sweep

Every `SCADA_ALARM_SWEEP_SECONDS` (default 5 s; 0 = off), started and stopped with the app lifespan. For every project with an enabled `COMM_LOSS` rule:

- **Raise:** each watched, enabled PLC that delivered nothing (values, point errors or comm_error) for more than `SCADA_TAG_STALE_SECONDS` gets its COMM_LOSS alarm raised (`ACTIVE_UNACK`, `alarm_update` on the stream, `delaySeconds` honoured). The `RAISED` journal event carries `reason`:
  - `gateway_silent`: data stopped;
  - `no_data`: nothing since the engine started watching the PLC.
- **Stale tags:** the PLC's tags are already reported `STALE` by `/live` and the stream.
- **Clear:** fresh data clears the alarm the ISA-18.2 way (`ACTIVE_UNACK` → `CLEARED_UNACK`, `ACTIVE_ACK` → `CLEARED`).
- **Never alarmed:** disabled or deleted PLCs, and disabled rules.

### Value limits

- **Contract:** `raw` is a finite number within ±4 294 967 296 in both PLC contracts (`allow_inf_nan=false`, `minimum` / `maximum` in the JSON Schemas).
- **Runtime (defence in depth):** a value that is not JSON-safe is never stored or streamed. Any numeric failure while scaling yields `BAD` `invalid_raw` with `value: null`, so `/live` and the stream always carry strict JSON.
- **422 bodies** echo rejected non-finite values as strings, so they are valid JSON too.

## 3F. Phase 2A hardening, Batch 2: data types, UNCERTAIN, alarm persistence, retention, project members

### Modbus data types (AI tags)

`POST/PATCH /projects/{pid}/plc-tags` accept three optional, flat fields on `ai` tags (422 `INVALID_TAG` on `di`/`do`):

| Field | Values | Default | Notes |
|---|---|---|---|
| `dataType` | `uint16`, `int16`, `uint32`, `int32`, `float32`, `bit` | `uint16` | 32-bit types use two registers (`address`, `address + 1`; both must be on the device, else 422 `ADDRESS_NOT_ON_DEVICE`). |
| `wordOrder` | `ABCD`, `CDAB`, `BADC`, `DCBA` | `ABCD` | 32-bit types only. `ABCD` = high word first, big-endian bytes. |
| `bitIndex` | 0–15 | — | Required for `bit` (and only allowed for it); a `bit` tag cannot have 4–20 mA diagnostics. |

Changing `dataType` resets `wordOrder` / `bitIndex` unless they are sent with it. Responses keep `dataType` as the **value kind** (`number` / `bool`, `bool` for a `bit` tag) for existing clients, and add `encoding: {dataType, wordOrder, bitIndex}` and `registers` (1 or 2) for `ai` tags. The gateway's `GET /projects/{pid}/tags` lists `encoding` per tag (`null` for `di`/`do`); the tag-map schema is `contracts/tags/plc-tag-map-v1.schema.json`. Existing `uint16` tag maps need no change.

The gateway decodes values itself and sends the decoded number as `raw`. `int16` is two's complement; a `float32` that is NaN or ±Inf is sent as a point error `invalid_raw` (`BAD`). In both PLC contracts a float `raw` is limited to ±3.4028234663852886e38 (float32) and an integer `raw` to ±4 294 967 296.

### 4–20 mA bands and `UNCERTAIN`

Quality is now `GOOD | UNCERTAIN | BAD | STALE`. For a tag with `diagnostics.kind = "4-20mA"` (`wireBreakLowMa` = 3.6 and `overRangeHighMa` = 21 are accepted as aliases of `wireBreakBelowMa` / `overRangeAboveMa`):

| Loop current | Quality | `qualityReason` | `value` |
|---|---|---|---|
| < 3.6 mA | `BAD` | `wire_break` | `null` |
| 3.6–4 mA | `UNCERTAIN` | `under_range` | clamped to `euMin` |
| 4–20 mA | `GOOD` | — | scaled |
| 20–21 mA | `UNCERTAIN` | `over_range` | clamped to `euMax` |
| > 21 mA | `BAD` | `out_of_range` | `null` |

`unclampedValue` (live entries, stream diffs) always carries the scaled value before clamping. Value alarm rules treat `UNCERTAIN` like `GOOD`; `WIRE_BREAK` rules fire only on `BAD` `wire_break`.

### Out-of-order readings

A reading whose `sourceTime` is older than the stored one for the same tag is ignored. Both ingest routes report it as `outOfOrder` in their response, next to `accepted`.

### Alarm persistence

- **Outbox:** state changes are made in memory and queued. A background writer stores them in MongoDB with exponential backoff (0.5 s → 30 s), up to 50 000 pending writes (the oldest are dropped and counted). A newer alarm snapshot never overwrites a newer stored one (`rev`). The WebSocket stream (`changes_since`, `seq`) never waits for MongoDB.
- **Acknowledge:** stored before it is applied. If the write fails, `POST .../ack` and `.../ack-all` answer **503 `ALARM_PERSISTENCE_FAILED`** and the alarm stays unacknowledged. For ack-all, the message says how many were acknowledged and stored. A second ack of the same alarm while one is being stored gets 409 `ACK_IN_PROGRESS`.
- **Journal sequence:** seeded from the highest stored `seq` at start-up (retried every 5 s if MongoDB is down).
- **On-delay timers** restart when the tag goes `BAD` or `STALE`.
- **`GET /health`** adds `alarmWriteFailures` (failed alarm writes plus failed acks) and `alarmOutboxPending`.

### Retention (TTL indexes)

| Setting | Default | Index |
|---|---|---|
| `SCADA_HISTORY_RETENTION_DAYS` | 90 | `scada_history.ts` (`ttl_ts`) |
| `SCADA_ALARM_EVENTS_RETENTION_DAYS` | 365 | `scada_alarm_events.ts` (`ttl_ts`) |
| `SCADA_ARCHIVED_ALARMS_RETENTION_DAYS` | 365 | `scada_alarms.clearedAt`, partial `{state: "CLEARED"}` (`ttl_cleared_archived`) |

0 disables (the TTL index is dropped). In production, index creation always runs at start-up and a failure stops the engine.

### Project members

`scada_projects.members[]`: `{userId, role, email, name, addedBy, addedAt}`, `role` ∈ `viewer | operator | engineer`, at most 100.

| Project role | May |
|---|---|
| `owner` (the owner, and an `admin` / `super_admin` member, or single-user mode) | everything, including members |
| `engineer` | operator + alarm rules, PLC devices / tags, gateways, simulator, ingest with a user token |
| `operator` | viewer + acknowledge / acknowledge all |
| `viewer` | read only: project, live, history, alarms, events, gateways list, stream |

Too low a role answers 403 `ROLE_FORBIDDEN`; a project the caller cannot open answers 404. The Core role no longer decides inside a project. Members still need Core's `scada` page. Tag bindings to Core devices stay owner-only. A gateway token created by a member is bound to the project owner's data. The stream re-checks access every 30 s and closes when it is removed.

| Method | Path | Answer |
|---|---|---|
| GET | `/projects/{pid}/members` | `{projectId, ownerId, members}` |
| POST | `/projects/{pid}/members` | Body `{email | userId, role}`. 201 `{projectId, member}` (with `canAccessScada`) for a new member, 200 for a role change. 404 `USER_NOT_FOUND` (unknown or inactive Core user), 409 `MEMBER_IS_OWNER`, 409 `MEMBER_LIMIT`. |
| DELETE | `/projects/{pid}/members/{userId}` | `{removed: true}`; 404 `MEMBER_NOT_FOUND` |

All three need the `owner` project role. `GET /projects` lists owned and shared projects with `role`, `shared` and `memberCount`. Capabilities add `projectMembers`, `modbusDataTypes`, `uncertainQuality`, `alarmOutbox`, `projectRoles`, `quality`, `wordOrders`.

## 3G. Phase 2B: trends, pump run-hours, shift / daily reports

Read-only. Any project member (`viewer`, `operator`, `engineer`, `owner`) may read trends and run-hours and export reports; a caller who cannot open the project gets 404 `PROJECT_NOT_FOUND`, and without Core's `scada` page 403 `PAGE_FORBIDDEN`. Times are ISO-8601 with a zone (`Z` or an offset); a naive time answers 422 `INVALID_TIME`. MongoDB down answers 503 `DB_UNAVAILABLE`. Capabilities add `trends`, `runHours`, `shiftReports`.

### Trends: `GET /projects/{pid}/trends`

| Parameter | Rule |
|---|---|
| `tagIds` | 1 to 10 tag ids, comma-separated, no duplicates (422 `INVALID_TAG_IDS`); an unknown id answers 404 `TAG_NOT_FOUND` |
| `from`, `to` | default: the last hour up to now. `from` must be before `to` (422 `INVALID_TIME`); more than 31 days answers 422 `RANGE_TOO_LARGE` |
| `bucketSeconds` | optional, 5..86400. Omitted: the smallest of 5 s, 10 s, 15 s, 30 s, 1, 2, 5, 10, 15, 30 min, 1, 2, 3, 6, 12, 24 h that gives each tag at most ~300 buckets (`autoBucket: true`). An explicit value that gives more than 2000 buckets answers 422 `TOO_MANY_BUCKETS` |

Buckets come from stored `scada_history` samples. They are aligned to the Unix epoch, and empty buckets are left out (gaps stay gaps). A boolean counts as 0 / 1, so `avg` is the ON share. BAD samples count in `count` / `badCount` but not in `min` / `max` / `avg` / `last`. At most 200 000 samples are read per tag; more sets `truncated: true`.

```json
{"projectId": "...", "from": "2026-12-20T07:00:00.000Z", "to": "2026-12-20T08:00:00.000Z",
 "bucketSeconds": 15, "autoBucket": true, "targetBuckets": 300,
 "series": [{"tagId": "modbus:<device>:ai:1", "name": "PH01.Discharge.Pressure", "description": "...", "unit": "bar",
             "dataType": "number", "euMin": 0, "euMax": 10, "truncated": false,
             "buckets": [{"ts": "2026-12-20T07:00:00.000Z", "min": 4.1, "max": 4.3, "avg": 4.2, "last": 4.25,
                          "count": 3, "goodCount": 3, "uncertainCount": 0, "badCount": 0}],
             "summary": {"min": 3.9, "max": 5.2, "avg": 4.4, "last": 4.2, "samples": 240,
                         "goodSamples": 238, "uncertainSamples": 0, "badSamples": 2}}]}
```

### Pump run-hours: `GET /projects/{pid}/run-hours`

Tracked tags are boolean (DI / bool) tags whose alias ends in `Run`, `Running` or `RunFeedback` (`.`, `_` or `-` before it; for example `PH01.P01.Run`), or any boolean tag with `trackRunHours: true`. `trackRunHours: false` turns a matching alias off. The PLC tag create / update bodies accept `trackRunHours` (422 `INVALID_TAG` on a non-boolean tag); tag responses add `trackRunHours` and `runHoursTracked`.

The live tracker reads every GOOD sample: a rising edge (OFF to ON) counts a start, and the time between two GOOD samples while ON is added to the running time. A gap longer than `SCADA_TAG_STALE_SECONDS`, or a non-GOOD sample in between, is not counted. Totals are kept in `scada_run_hours` (§ DATABASE_AND_INDEXES) and survive restarts.

| Parameter | Rule |
|---|---|
| `from`, `to` | optional. With either, the answer adds `periodRunHours`, `periodRunSeconds` and `periodStarts`, computed from `scada_history` transitions in the window (the other bound defaults to 24 h / now; at most 31 days). Here a gap counts as an outage only beyond `SCADA_HISTORY_HEARTBEAT_SECONDS + SCADA_TAG_STALE_SECONDS` (`gapLimitSeconds`), because a steady value is written only at the history heartbeat. |

```json
{"projectId": "...", "generatedAt": "...", "from": null, "to": null, "gapLimitSeconds": 390, "staleLimitSeconds": 90,
 "pumps": [{"tagId": "modbus:<device>:di:0", "name": "PH01.P01.Run", "description": "...", "deviceId": "...",
            "liveState": "RUNNING", "liveQuality": "GOOD", "totalRunHours": 1234.25, "totalRunSeconds": 4443300,
            "totalStarts": 310, "isRunning": true, "lastStartAt": "...", "lastStopAt": "..."}]}
```

`liveState` is RUNNING / STOPPED from the live value when it is GOOD, otherwise UNKNOWN.

### Shift / daily report: `GET /projects/{pid}/reports/shift`

| Parameter | Rule |
|---|---|
| `mode` | default `daily`. `shift_a` (06:00–14:00), `shift_b` (14:00–22:00), `shift_c` (22:00–06:00 next day), `daily` (00:00–24:00) or `custom` |
| `date` | `YYYY-MM-DD` in the report zone, for every mode but `custom`; default today in that zone (422 `INVALID_DATE`) |
| `from`, `to` | `custom` only, both required, at most 31 days (422 `INVALID_TIME` / `RANGE_TOO_LARGE`) |
| `tz` | IANA zone, default `SCADA_REPORT_TIMEZONE` (`Asia/Kolkata`); 422 `UNKNOWN_TIMEZONE`. Without the zone database (Windows without `tzdata`) a built-in table of fixed offsets is used. |
| `format` | `json` (default) or `csv` |

JSON: `project {id, name, description}`, `mode`, `date`, `timezone`, `windowStart`, `windowEnd`, `generatedAt`, `analogSummary[]` (every number tag, at most 200, `analogTruncated`: `{tagId, name, description, unit, min, max, avg, last, samples, goodSamples, uncertainSamples, badSamples}`), `pumpRunHours[]` (`{tagId, name, periodRunHours, periodStarts, totalRunHours, totalStarts, isRunning, liveState}`) and `alarmSummary` (`totalEvents`, `raisedCount`, `ackCount`, `clearedCount`, `activeUnackCount` (open now), `bySeverity {CRITICAL, HIGH, MEDIUM, LOW}` (RAISED events), `recentEvents` (the 20 newest journal events in the window, §3D shape)).

CSV: `Content-Type: text/csv; charset=utf-8` (UTF-8 BOM), `Content-Disposition: attachment; filename="scada-report-<mode>-<YYYY-MM-DD>.csv"`. Sections, separated by a blank line: **Report Header**, **Analog Summary**, **Pump Run-Hours**, **Alarm Summary** (counts, then the recent events). Times are `DD/MM/YYYY HH:mm:ss` in the report zone. A text cell starting with `=`, `+`, `-`, `@`, tab or carriage return gets a leading `'` so spreadsheets do not run it as a formula.

## 3H. Phase 3A: VIDC Lift Irrigation Pump House template (`vidc-pump-house-v1`)

A ready-made project for a lift irrigation pump house: 4 vertical HT pumps (P-01..P-04, 2 or 3 duty), 6.6 kV switchgear with two incomers and a bus coupler, APFC, a PT100 temperature scanner, a 110 V DCDB, 415 V LT auxiliaries and forced water lubrication. It is built from the existing registry (§3B), alarm (§3D) and run-hours (§3G) features. Supervision stays read-only: Modbus FC 01–04 only, no PLC writes.

The template is defined once in `engine/scada_engine/vidc_plant.py` (tags, addresses, plant model). `desktop/scada_gateway/vidc_plant.py` is a byte-identical copy; a parity test on each side enforces this.

### `POST /projects/vidc-demo`

Auth: token + page (any SCADA user). No body.

- Creates, for the caller, the project **`VIDC Lift Irrigation Pump House`** with `metadata: {template: "vidc-pump-house-v1", templateVersion: 1}`. If the caller already owns a project with that template, it is reused (idempotent): missing devices and tags are added; existing ones, and aliases already taken, are left as they are.
- 409 `PROJECT_NAME_TAKEN` when a project of that name exists without the template.
- Then applies the `vidc-pump-house-v1` alarm template (rules matched by `ruleKey`; edited rules are never reset).
- `201` (created) or `200` (reused): `{project, created, template, devices[] (§3B PLC device + tagCount, templateDevice), tags {created, existing, skipped, templateTags}, alarmRules {template, created[], existing[], skipped[]}}`.

`ProjectOut` gains `template: string | null` (from `metadata.template`). Capabilities: `vidcTemplate: true`, `projectTemplates: ["vidc-pump-house-v1"]` (`alarms.templates` stays `["pump-house"]` for Phase 2A clients). `POST /projects/{pid}/alarm-rules/defaults` accepts `{template: "vidc-pump-house-v1"}`.

### Devices (Modbus TCP, one gateway port, unit ids 1–4)

All four default to host `192.168.10.20`, port `502`. Device docs carry `templateDevice` (`plc1`, `htlt`, `temp`, `dcdb`).

| Device | Unit | Prefix | Contents |
|---|---|---|---|
| `VIDC-PLC-1` | 1 | `VIDC_PLC1` | pumps, MBFVs, lube system, sump / header process (DI 0–30, DO 0–4, AI 0–7) |
| `VIDC-HT-LT` | 2 | `VIDC_HTLT` | VCBs, interlock, multifunction meter (float32), APFC, LT ACB (DI 0–15, AI 0–14) |
| `VIDC-TEMP` | 3 | `VIDC_TEMP` | PT100 scanner, int16 ×0.1 °C (AI 0–23), thrust oil low (DI 0–3) |
| `VIDC-DCDB` | 4 | `VIDC_DCDB` | 110 V DC bus, chargers, earth leakage (AI 0–2, DI 0–4) |

### Tags (105, aliases `VIDC.*`)

| Device | Area | Address | Alias | Encoding / scaling |
|---|---|---|---|---|
| PLC-1 | DI | `(n−1)×6` + 0..5 | `VIDC.P0n.Run`, `.Fault`, `.Remote`, `.MBFV.Open`, `.MBFV.Closed`, `.MBFV.TorqueTrip` (n = 1..4) | bit; `Run` has `trackRunHours: true` |
| PLC-1 | DI | 24–30 | `VIDC.Lube.DutyBooster.Run`, `.DutyBooster.Trip`, `.StandbyBooster.Run`, `.StandbyBooster.Trip`, `VIDC.Lube.FlowOK`, `VIDC.Lube.FilterHighDP`, `VIDC.Lube.OHT.LevelLow` | bit (booster `Run` is not run-hour tracked) |
| PLC-1 | DO | 0–3, 4 | `VIDC.P0n.StartCmd`, `VIDC.Lube.DutyBooster.Cmd` | supervised only |
| PLC-1 | AI | 0, 1, 2 | `VIDC.Sump.Level` 0–10 m, `VIDC.Header.Pressure` 0–10 bar, `VIDC.Header.Flow` 0–2500 m³/h | 4–20 mA (4000–20000) |
| PLC-1 | AI | 3–6, 7 | `VIDC.P0n.MotorCurrent` 0–100 A, `VIDC.Lube.OHT.Level` 0–5 m | 4–20 mA |
| HT-LT | DI | `i×4` + 0..3 | `VIDC.HT.{INC01,BC01,INC02}.Closed`, `.AutoTrip`, `.SpringCharged`, `.TCHealthy` | bit |
| HT-LT | DI | 12–15 | `VIDC.HT.Interlock.OK`, `VIDC.APFC.CapEarthFault`, `VIDC.LT.ACB.On`, `VIDC.LT.ACB.Trip` | bit |
| HT-LT | AI | 0, 2, 4, 6, 8, 10 | `VIDC.HT.Voltage` kV, `.Current` A, `.ActivePower` MW, `.Energy` MWh, `.PowerFactor`, `.Frequency` Hz | float32 ABCD (2 registers) |
| HT-LT | AI | 12, 13, 14 | `VIDC.APFC.StagesOn`, `VIDC.LT.Voltage` 0–500 V, `VIDC.LT.Current` 0–1000 A | uint16; 4–20 mA; 4–20 mA |
| TEMP | AI | `(n−1)×6` + 0..5 | `VIDC.Temp.P0n.WindingR`, `.WindingY`, `.WindingB`, `.BearingDE`, `.BearingNDE`, `.ThrustBearing` | int16, raw = °C × 10 (0–200 °C) |
| TEMP | DI | 0–3 | `VIDC.Temp.P0n.ThrustOilLow` | bit |
| DCDB | AI | 0, 1, 2 | `VIDC.DCDB.BusVoltage` 0–150 V, `.LoadCurrent` 0–100 A, `.EarthLeakage` 0–10 mA | 4–20 mA |
| DCDB | DI | 0–4 | `VIDC.DCDB.Charger1.ACFail`, `.Charger2.ACFail`, `.ChargerFail`, `.EarthFault`, `.DCFail` | bit |

### Alarm template `vidc-pump-house-v1` (104 rules, `ruleKey` prefix `vidc.`)

| Group | Rules |
|---|---|
| Process | sump HI 8.5 m / LO 2.5 m; header pressure HI 8.0 bar / LO 1.5 bar (30 s delay); 4–20 mA WIRE_BREAK on all 13 loops |
| Pumps | `P0n` fault (CRITICAL), MBFV torque trip |
| PT100 | winding R/Y/B HIGH ≥ 110 °C and TRIP (HIHI) ≥ 130 °C; bearing DE / NDE / thrust HIGH ≥ 75 °C and TRIP ≥ 90 °C; thrust oil low |
| Lube | no flow (DIGITAL_FALSE, 5 s delay), filter high DP, duty / standby booster trip, OHT low |
| HT / LT | VCB auto-trip and trip-circuit unhealthy per breaker, 2-of-3 interlock (DIGITAL_FALSE), power cap HI 2.15 MW (HIGH), PF LO 0.95 (10 s delay), APFC capacitor earth fault (CRITICAL), LT ACB trip |
| DCDB | under-voltage LO 100 V (CRITICAL), over-voltage HI 125 V, earth fault, charger 1 / 2 AC fail, charger fail, DC fail (CRITICAL) |
| Comms | COMM_LOSS per PLC (CRITICAL) |

Note: `vidc.lube.noflow` has no "pumps running" condition (rules cannot be conditional); on a real plant it also raises when the lube system is stopped with all pumps off, after its 5 s delay.

### Simulator

For a project with `template = vidc-pump-house-v1` the simulator drives the template devices from a plant model instead of the generic random walk; values are converted through each tag's stored scaling and encoding, so the live tags, history, trends and reports look like the real PLCs.

- Duty rotation every 10 min of plant time over 2- and 3-pump sets; a pump in fault or Local is replaced by a spare.
- Start sequence: lube booster → flow proven → pump runs → MBFV opens over 15 s. Stop: MBFV closes → pump stops → post-lube 10 s.
- Total active power ~1.6–2.05 MW (brushes the 2.15 MW cap), PF 0.97–0.99 with APFC stages, 6.6 kV / 50 Hz, energy integrates.
- PT100s heat while running and cool when stopped; DC bus 110–112 V.
- Protection: winding ≥ 130 °C, bearing ≥ 90 °C or 20 s without lube flow trips the pump (fault resets after 60 s).

`POST /projects/{pid}/simulator/faults` accepts `scenarios: [name]` (at most 32), next to `wireBreak` and `commLoss`. Names: `power_cap`, `low_pf`, `capacitor_earth_fault`, `vcb_trip`, `trip_circuit_unhealthy`, `interlock_violation`, `winding_overtemp`, `bearing_overtemp`, `thrust_oil_low`, `lube_no_flow`, `booster_trip`, `filter_high_dp`, `oht_low`, `dc_undervoltage`, `dc_overvoltage`, `dc_earth_fault`, `charger_fail`, `mbfv_torque_trip`. An unknown name, or scenarios on a project without the VIDC template, is 422 `INVALID_FAULT`. `simulator.faults` lists `scenarios` only when some are set; stopping the simulator clears them.

### Desktop virtual PLC

`python -m scada_gateway.mock_plc --vidc` serves the four devices on one port as unit ids 1–4 (unknown unit: exception 0x0B; a table the device lacks: exception 02; writes: exception 01). Point the gateway at it with `SCADA_PLC_ADDRESS_MAP=192.168.10.20:502=127.0.0.1:<port>` (or `--plc-map`). See `desktop/README.md`.

## 4. Engine → Core calls (`scada_engine/integrations/spaceiot_client.py`)

Only existing Core routes are used:
- `GET /api/health`: public; used by the health check.
- `GET /api/controllers/:id`: forwards the **user's** bearer token, so Core's authorization decides. The engine never uses a privileged identity to read devices on a user's behalf.
- `POST /api/controllers/:id/commands`: future use; disabled in Phase 0.

Redirects are not followed, so the `Authorization` header cannot be carried to another host. Tokens are never logged.

## 5. Core → Engine internal events: topic evaluation

Proposed topics: `spaceiot/internal/v1/telemetry`, `spaceiot/internal/v1/device-status` and `spaceiot/internal/v1/command-events`. Core would publish them **after** its own validation; the engine would subscribe only.

Findings from Core's code:

| Question | Finding (source) |
|---|---|
| Can ordinary device credentials reach `spaceiot/internal/*`? | **No**, on the local Aedes broker. In `services/mqttAcl.ts`, a controller may publish only its own `state`/`ack` and subscribe only to its own `cmd`; a device only its own topics; anonymous clients are denied by default (telemetry-only mode allows legacy telemetry publishes and never subscribes). The EMQX controller ACL provisioned by Core ends in a deny-all `#`. AWS IoT and HiveMQ ACLs live on the broker and are not in this repo, so they must be configured the same way: **PENDING verification on those brokers**. |
| Can the engine subscribe today? | **No.** Core's privileged `internal` identity is an in-process secret generated at start-up, and anonymous clients are refused. The engine has no broker identity, which is correct for Phase 0. |
| Does Core publish these topics? | **No (PENDING).** Core forwards MQTT to Socket.IO rooms only. |
| Durability | Aedes persistence is in-memory, so events published while the engine is down would be lost. |

Phase 1 recommendation (requires a Core change and approval):
1. Give Core a service identity for the engine, `scada-engine`, with an ACL of **subscribe-only** on `spaceiot/internal/v1/#`, no publish, and no access to `controllers/#`, `devices/#`, `manifolds/#`, `gsm/#` or ground topics. Credentials come from env and never reach a browser.
2. Core publishes QoS 1, non-retained, payloads conforming to these schemas, at most 64 KiB.
3. For durability, prefer a Redis Stream (Core already supports `REDIS_URL`) or an HTTP push with an outbox in Core over raw MQTT. The engine deduplicates by `eventId`.
4. `mqtt_consumer.parse_internal_message()` already validates by topic and drops anything malformed or off-topic.

Until then, `DisabledMqttConsumer.status()` reports `disabled`, and health shows `mqtt: disabled`.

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

`POST /api/v1/scada/ingest/plc-tags` with the header `X-SpaceIoT-Service-Token: <SCADA_INGEST_SERVICE_TOKEN>`, compared in constant time. The body is at most 1 MiB and 4096 points.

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
- **Codes:** missing or short token → 503 `INGEST_NOT_CONFIGURED`; wrong token → 401 `INVALID_SERVICE_TOKEN`.
- **Scope of the credential:** the gateway token is separate from `SPACEIOT_INTERNAL_SERVICE_TOKEN` and grants ingestion only. In Phase 1A there is one gateway credential per engine; per-gateway credentials are Phase 1B.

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
  - `snapshot` with all tags;
  - `update` with only the changed tags (and `removed` tag ids), coalesced every `SCADA_STREAM_INTERVAL_MS` (250 ms); quality transitions such as GOOD → STALE are included;
  - `heartbeat` after `SCADA_STREAM_HEARTBEAT_SECONDS` (15 s) idle;
  - `error`, followed by a close.
- **Client messages** are ignored; the stream is read-only.
- **Close codes:**

  | Code | Meaning |
  |---|---|
  | 4401 | No token, invalid token, or `TOKEN_EXPIRED`. The stream closes when the access token expires; reconnect with a refreshed token. |
  | 4403 | `PAGE_FORBIDDEN` or `ORIGIN_FORBIDDEN` |
  | 4404 | `PROJECT_NOT_FOUND` |
  | 4503 | Auth or the database is unavailable |

- **Clean-up:** the subscription is removed on disconnect.

## 3C. Phase 1C: project ingest for the local Modbus TCP gateway

The local gateway (`desktop/scada_gateway`) polls PLCs **read-only** (FC 01/02/03/04 only; FC 05/06/15/16 are never sent) and pushes raw values here. The engine applies the same pipeline as the simulator and `spaceiot-plc-tags-v1`: scaling, 4–20 mA wire-break / over-range, STALE, history deadband and the WebSocket stream. The only difference is `simulation: false`.

**Authentication:** `Authorization: Bearer <credential>`, either:
- the engine's gateway credential (`SCADA_INGEST_SERVICE_TOKEN`, constant-time compare). The tenant is the project's owner. It is accepted only when the variable is set (32+ characters).
- a SpaceIoT access token (Core JWT, `type=access`) of the project owner with the `scada` page. Another owner's project gives 404 `PROJECT_NOT_FOUND`; no page gives 403 `PAGE_FORBIDDEN`; refresh tokens are refused (401).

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
- **Limits:** `capturedAt` / `ts` more than 5 min ahead → 422 `CAPTURED_AT_IN_FUTURE`. `simulation` defaults to `false`, and the gateway always sends `false`. The value is stored as sent, so test rigs can flag their data.
- **Response:** `{format, projectId, sequence, simulation: false, accepted, historyPoints, unmapped, commErrorDevices, unknownDevices, disabledDevices}`. Readings for tags that do not exist, for PLCs of another project, or for disabled PLCs are not stored; they are listed instead.
- **4–20 mA registers:** the SpaceIoT convention is µA counts, 4000..20000 = 4..20 mA. Set the tag scaling to `rawMin 4000, rawMax 20000` with `diagnostics.kind = 4-20mA`.
- **Capabilities:** `GET /capabilities` reports `projectIngest: {format, path, header, gatewayCredentialConfigured}`.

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

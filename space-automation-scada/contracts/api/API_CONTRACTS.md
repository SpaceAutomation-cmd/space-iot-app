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

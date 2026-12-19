# SpaceIoT + Space Automation SCADA: Integration Architecture

| | |
|---|---|
| Status | Phase 0 (foundation). Approved decisions: hybrid Node.js Core + Python SCADA Engine, shared MongoDB with strict ownership, existing MQTT, Next.js web, PySide6 desktop. |
| Facts | Collection names, topics, token format and RBAC rules are verified in `EXISTING_SYSTEM_AUDIT.md`. |
| Scale | Designed to grow toward 100,000+ controllers. **Not load-tested; no scale is claimed.** |

## 1. Overall architecture

One platform, two back-end services with separate responsibilities, one identity system and one device registry.

```mermaid
flowchart LR
  subgraph Field
    C4G["4G I/O controllers<br/>(ESP32 + EC200U etc.)"]
    GLT["GLT500T wells<br/>(Wi-Fi / EC200U)"]
    LEG["ESP32 Wi-Fi, manifolds,<br/>GSM, LoRaWAN"]
    PLC["PLCs / Modbus<br/>(future, via gateway)"]
  end
  subgraph Central["Central server"]
    MQTT["MQTT broker<br/>(Aedes / EMQX / AWS IoT)"]
    CORE["SpaceIoT Core<br/>Node.js + TypeScript<br/>auth, registry, ingest, commands"]
    ENG["SCADA Engine<br/>Python + FastAPI<br/>projects, screens, tags, SCADA alarms/history"]
    DB[("MongoDB<br/>Core collections + scada_*")]
    RDS[("Redis<br/>Socket.IO adapter, leader lock")]
    PROXY["Reverse proxy / TLS"]
  end
  WEB["Next.js web app"]
  DESK["PySide6 desktop"]

  C4G -- "MQTT TLS" --> MQTT
  GLT -- "MQTT TLS" --> MQTT
  LEG --> MQTT
  PLC -. "Phase 2+: gateway publishes to MQTT" .-> MQTT
  MQTT <--> CORE
  CORE <--> DB
  ENG -- "read Core, write scada_*" --> DB
  CORE <-- "internal REST (service token)" --> ENG
  CORE <--> RDS
  WEB -- "HTTPS + Socket.IO" --> PROXY
  DESK -- "HTTPS + WebSocket" --> PROXY
  PROXY -- "/api/*, /socket.io" --> CORE
  PROXY -- "/api/v1/scada/*" --> ENG
```

Rules that hold in every phase:

- Devices talk only to the MQTT broker, and only Core talks to devices. The engine never subscribes to device command topics and never publishes to them.
- There is one login (Core). The engine verifies Core's access tokens and has no users of its own.
- There is one device registry (`networkdevices` and the other Core collections). SCADA tag bindings reference it by `controllerId` / `siteTopic`; they do not copy devices.
- MongoDB and the raw MQTT ports are never exposed to the internet. Browsers and desktops never receive MQTT credentials.

## 2. SpaceIoT Core (Node.js) responsibilities

Unchanged ownership of everything that exists today:

- Identity and sessions: sign-in, Google SSO, rotating refresh tokens, TOTP, JWT issuing.
- RBAC: roles, custom roles, pages, modules, the hierarchy scope, per-customer Ground Monitoring access.
- Device registry and provisioning: controllers, board profiles, zero-touch bootstrap, MQTT credentials and ACLs.
- MQTT ingestion and validation (`parseTelemetry`, `gsmPayload`, Ground Monitoring), presence and stale detection.
- Commands: validation, interlocks, expiry, v2 ACK, confirmation by telemetry, audit (`controllercommands`).
- Device alarms (`alarms`), reports, tickets, the activity log, retention.
- Socket.IO rooms and events for the web app.
- From Phase 1: an internal API the engine calls for authorization decisions and live values (section 8).

## 3. SCADA Engine (Python / FastAPI) responsibilities

- SCADA projects (`scada_projects`) and their screens (`scada_screens`) in the shared project format (section 11).
- Tag bindings (`scada_tag_bindings`): stable tag names mapped to Core data sources (a controller channel `DI1..AO2`, a Ground Monitoring field).
- SCADA-level alarms and events (`scada_alarms`, `scada_events`) defined on tags, distinct from Core's device alarms, plus SCADA historian views (`scada_history`, downsampled tag history).
- Validation of project files for both clients (`POST /api/v1/scada/projects/validate`).
- No device I/O, no MQTT publishing, no PLC communication and no control in Phase 0 (`/info` reports `controlEnabled: false`).

Phase 0 implementation (in `engine/`): health with real dependency checks, capabilities, readiness, Core token verification, the `scada` page gate (a tested port of Core's `canAccessPage`), owner-scoped project create/list/get, project-file validation, read-only tag bindings with tenant/owner/project isolation (`scope.py`, Core's `requireModule`, owner-only controllers and `canAccessGroundSite`), the four versioned contracts (`contracts/`), a Core API client and a disabled internal-event adapter (`scada_engine/integrations/`), log redaction, an internal ping protected by the service token, and opt-in index bootstrap for `scada_*` only. Details: `contracts/api/API_CONTRACTS.md`, `docs/DATABASE_AND_INDEXES.md`, `docs/SECURITY.md`.

## 4. Next.js web app responsibilities

- Stays the main operator UI. SCADA screens are added under the existing `/scada` area in a later phase, guarded by the existing `RoleGuard` / `useRole()` and a new module key (for example `scada.designer`), added to both permission catalogues together.
- Calls the engine through the same public origin (`/api/v1/scada/*` proxied), using the existing `apiFetch()` (the same Bearer token and refresh flow). No new login, no new token storage.
- Live values keep arriving over the existing Socket.IO connection from Core. The CSP and the Ground Monitoring iframe sandbox stay as they are.

## 5. PySide6 desktop responsibilities (future client)

- An engineering and operator client: designs screens offline in the shared project format, validates them with the engine and opens them online.
- Signs in through Core's normal endpoints (`/api/auth/*`) and stores the refresh token in the OS credential store (Windows Credential Manager), never in a plain file.
- Reads live values from Core (REST plus the Socket.IO protocol via `python-socketio`). Commands, when enabled in a later phase, go through Core's command API like the web app.
- Connects only to the central server over HTTPS; never to MongoDB or MQTT directly.

## 6. MongoDB collection ownership

| Owner | Collections | Engine access |
|---|---|---|
| SpaceIoT Core | `users, teams, projects, plants, sites, networkdevices, controllertelemetries, controllercommands, alarms, groundsites, groundtelemetries, devices, devicedatas, systemconfigs` | Read-only, allow-listed (`engine/scada_engine/db.py`); `users` only through a safe projection (no password, refresh tokens, 2FA or reset secrets, email) |
| SpaceIoT Core | all other Core collections (`otps, provisioningtokens, wificonfigs, activitylogs, ...`) | None |
| SCADA Engine | `scada_projects, scada_screens, scada_tag_bindings, scada_alarms, scada_events, scada_history` | Read/write |

Enforcement: `OwnedDatabase.scada()` returns writable handles only for `scada_*`; `OwnedDatabase.core()` returns a read-only wrapper (no insert/update/delete/drop/index; aggregation with `$out` / `$merge` refused). Tests cover each refusal. In production the engine should also use its own MongoDB user whose role allows `readWrite` on `scada_*` and `find` on the allow-listed Core collections only. Core continues to use its existing user.

The prompt's generic names map to real collections (audit section 3). No `organizations`, `controllers`, `telemetry`, `device_status` or `commands` collection is created.

## 7. MQTT communication

- Unchanged topics and payloads (audit section 4): `controllers/{id}/state|cmd|ack`, `devices/*`, `manifolds/*`, `gsm/*`, `{prefix}/{siteId}[/status|/calibration/*]`.
- Only Core holds broker credentials with subscribe rights. The engine has no broker account in Phase 0.
- If a later phase needs a direct stream, the engine gets a **read-only** broker account (subscribe `controllers/+/state`, `{prefix}/#`; publish nothing), provisioned through the existing EMQX provisioner, so Core's command path stays the only writer.

### Telemetry data flow

```mermaid
sequenceDiagram
  participant D as Controller
  participant B as MQTT broker
  participant C as SpaceIoT Core
  participant M as MongoDB
  participant W as Web / Desktop
  participant E as SCADA Engine
  D->>B: controllers/{id}/state {di,do,ai_v,ao_v,uptime_s}
  B->>C: deliver (ACL: controller may publish only its own topics)
  C->>C: parseTelemetry (I/O counts, ranges) and alarm rules
  C->>M: update networkdevices.controller.state, insert controllertelemetries
  C-->>W: Socket.IO controllerTelemetry (room controller:{deviceId}, ownership checked)
  E->>M: read controllertelemetries / groundtelemetries (read-only)
  E->>M: write scada_history / scada_alarms for bound tags (Phase 1+)
  W->>E: GET /api/v1/scada/... (screens, tags, SCADA alarms)
```

### Command flow (Phase 0: display only; flow shown for later phases)

```mermaid
sequenceDiagram
  participant U as Operator (Web / Desktop)
  participant C as SpaceIoT Core
  participant B as MQTT broker
  participant D as Controller
  participant E as SCADA Engine
  U->>C: POST /api/controllers/:id/commands {channel, value, clientRequestId}
  C->>C: auth, module + role checks, ownership, I/O count, interlocks
  C->>B: controllers/{id}/cmd (v1 text or v2 JSON {id,ch,v})
  B->>D: deliver
  D->>B: controllers/{id}/ack {id, st}
  B->>C: ACK (accepted, not yet confirmed)
  D->>B: controllers/{id}/state (requested state reported)
  B->>C: telemetry confirms -> CONFIRMED
  C-->>U: Socket.IO controllerCommandUpdate
  C-->>E: internal event (Phase 1+) -> scada_events audit entry
  Note over E: The engine never publishes commands
```

## 8. Internal service authentication

- Core → Engine and Engine → Core calls carry `X-Internal-Token: <SPACEIOT_INTERNAL_SERVICE_TOKEN>` (at least 32 random characters, set only in the server environment, compared in constant time). Implemented on the engine side in Phase 0 (`GET /api/v1/scada/internal/ping`); Core's side is a Phase 1 change requiring approval.
- User context is passed by forwarding the user's own access token, never by trusting a user id in a header.
- Both services stay on a private network or loopback; only the reverse proxy is public. Later hardening: mTLS between services, or short-lived signed service JWTs with rotation.

```mermaid
flowchart LR
  WEB["Web / Desktop"] -- "Bearer access token" --> PROXY["Reverse proxy"]
  PROXY -- "/api/*" --> CORE["SpaceIoT Core"]
  PROXY -- "/api/v1/scada/*<br/>same Bearer token" --> ENG["SCADA Engine"]
  ENG -- "verify JWT (JWT_SECRET, iss, aud, type)<br/>read users (safe fields)" --> DB[("MongoDB")]
  ENG -- "X-Internal-Token + user token<br/>(Phase 1: authorize, live values)" --> CORE
  CORE -- "X-Internal-Token<br/>(Phase 1: events)" --> ENG
  CORE --> DB
```

## 9. REST API communication

- Engine base path: `/api/v1/scada` (versioned). Phase 0 endpoints: `GET /health` and `GET /api/v1/scada/health` (public; real checks of MongoDB, the Core API and the engine's MQTT adapter, which is `disabled`), `GET /api/v1/scada/capabilities` (public), `GET /ready` (MongoDB ping), and under the base path `GET /me`, `GET /info`, `GET|POST /projects`, `GET /projects/{id}`, `POST /projects/validate`, `GET|POST /projects/{id}/tag-bindings`, `GET /internal/ping`.
- Configuration (Task 4 names): `MONGODB_URI`, `MONGODB_DATABASE`, `SCADA_SERVICE_PORT` (8001), `SPACEIOT_API_BASE_URL`, `SPACEIOT_INTERNAL_SERVICE_TOKEN`, plus `SPACEIOT_JWT_SECRET` for token verification.
- Errors use Core's shape and codes: `{detail: {code, message}}` with `NO_TOKEN, TOKEN_EXPIRED, INVALID_TOKEN, INVALID_TOKEN_TYPE, USER_NOT_FOUND, ACCOUNT_DISABLED, EMAIL_NOT_VERIFIED, PAGE_FORBIDDEN`, plus `PROJECT_NOT_FOUND` (another owner's project also answers 404) and `PROJECT_NAME_TAKEN`.
- Responses under `/api/` are `Cache-Control: no-store`; OpenAPI docs are off in production; CORS is off unless origins are listed (never `*` in production).

## 10. WebSocket communication

- Phase 0–1: live device values stay on Core's Socket.IO (existing rooms, ownership and site-access checks on join). The web app keeps one connection; the desktop uses the same protocol.
- Phase 2: SCADA-specific streams (tag values for a screen, SCADA alarms) are published by the engine to the same Socket.IO cluster through the Redis adapter, into rooms such as `scada:project:{id}`, joined only after the engine authorizes the user. That keeps one socket per client and one auth path.

## 11. Desktop/Web shared project format

JSON, one file per project, validated identically by both clients and the engine:

- Format id `space-automation-scada.project`, `schemaVersion: 1`.
- `project {name, description}`, `tagBindings[] {tag, description?, source, unit?, decimals?}`, `screens[] {key, title, order, width, height, widgets[]}`.
- Tag sources: `{kind: "controller", controllerId, channel}` with `channel` in Core's limits (`DI1..DI16, DO1..DO16, AI1..AI8, AO1..AO2`), or `{kind: "ground", siteTopic, field}` with fields as Core stores them (`waterLevelBglM, depthM, temperatureC, ...`).
- Widgets: `label, value, indicator, gauge, trend, pipe, tank, image`. Data widgets must reference a declared tag. No control widgets in schema v1.
- Strict: unknown keys are rejected; tags, screen keys and widget ids must be unique.
- Machine-readable schema: `contracts/scada-project.schema.json` (generated from the Pydantic models; a test fails if it is stale). Example: `contracts/examples/pump-station.project.json`.
- Versioning: a breaking change bumps `schemaVersion`; the engine will migrate older files on import.

## 12. Security and scalability

Security:

- One identity (Core). The engine verifies HS256 signature, issuer, audience, `type: access` and expiry; refuses refresh, TOTP-challenge, `alg: none` and legacy tokens; re-checks the account (missing, disabled, unverified) on every request; gates the API on the `scada` page with Core's exact rule (parity-tested).
- Least privilege in MongoDB (section 6). Secrets only from the environment; startup refuses weak secrets in production; settings never print secrets.
- The engine binds to `127.0.0.1` by default; production puts it behind the reverse proxy on a private network.
- The CSP, the Ground Monitoring iframe sandbox and all RBAC / `allowedUsers` checks are untouched. Any new web route reuses `apiFetch()` and the existing guards.

Scalability path (to be proven by load tests, not assumed):

- Engine: stateless workers behind the proxy (uvicorn/gunicorn processes), scaled horizontally.
- Ingestion stays in Core; scale it by partitioning MQTT subscriptions (shared subscriptions on EMQX) across several Core instances, with the existing Redis adapter and leader-elected sweeps.
- History: time-bucketed `scada_history` documents (or MongoDB time-series collections) with TTL and downsampling; heavy reports from a read replica.
- Indexes created for every engine query (`ensure_indexes`). Load-test targets before any capacity claim: telemetry msgs/s per Core instance, p95 API latency, Socket.IO fan-out per node, MongoDB write IOPS.

## 13. Future PLC integration

- Field side: an edge gateway (Linux box or an ESP32/PLC gateway) polls PLCs over Modbus TCP/RTU (later OPC UA / S7), maps registers to named points and publishes to MQTT under a new, documented family, for example `gateways/{gatewayId}/state` and `gateways/{gatewayId}/ack`, with commands on `gateways/{gatewayId}/cmd`. The gateway authenticates like a controller (per-device credentials, ACL limited to its own topics).
- Core gains a gateway adapter alongside `controllerProtocol.ts` (strict parsing, presence, command validation, interlocks), so commands keep a single validated path. This is a Core change and needs approval in its phase.
- The engine binds tags to gateway points with a new source kind (`{kind: "gateway", gatewayId, point}`) in a later `schemaVersion`.
- No real PLC communication or remote pump/motor control is implemented in Phase 0.

## Central server deployment

```mermaid
flowchart TB
  INET(("Internet"))
  subgraph Server["Central server (private network)"]
    RP["Reverse proxy<br/>TLS 443 only"]
    CORE["SpaceIoT Core<br/>Node.js :5000"]
    ENG["SCADA Engine<br/>uvicorn :8001 (127.0.0.1)"]
    MQ["MQTT broker<br/>TLS 8883 public, 1883 private"]
    DB[("MongoDB :27017<br/>private, auth on")]
    RD[("Redis :6379<br/>private")]
  end
  WEB["Next.js on Vercel<br/>(or on the server)"]
  DESK["PySide6 desktops"]
  DEV["Field devices"]

  INET --> RP
  WEB --> RP
  DESK --> RP
  DEV -- "MQTT over TLS" --> MQ
  RP --> CORE
  RP -- "/api/v1/scada/*" --> ENG
  CORE --> MQ
  CORE --> DB
  CORE --> RD
  ENG --> DB
  ENG -. "internal REST" .- CORE
```

Development runs the same parts locally on Windows: `npm run dev` for Core and web, a local MongoDB, and `python -m scada_engine` for the engine (see `engine/README.md`).

## Phase plan (proposed)

| Phase | Scope | Touches existing code? |
|---|---|---|
| 0 (this) | Audit, architecture, engine foundation, shared format, tests | No |
| 1 | Core internal API (authorize, live values, events); reverse-proxy routing; CI job for the engine | Yes, small and additive, with approval |
| 2 | Screens, tag bindings, SCADA alarms/history in the engine; web designer/viewer under `/scada`; SCADA socket rooms | Frontend additions, with approval |
| 3 | PySide6 desktop client | No |
| 4 | Gateway/PLC integration and control widgets through Core's command path | Yes, with approval |

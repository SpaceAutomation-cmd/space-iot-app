# Database access and indexes (Phase 0, Task 4)

The engine shares SpaceIoT Core's MongoDB (`MONGODB_URI`, default database `iot-space`, the same as `backend/.env.example`). Ownership is enforced in code by `engine/scada_engine/db.py` and tested in `tests/test_ownership_and_projects.py`.

## 1. Access rules

| Class | Collections | Engine may |
|---|---|---|
| **Engine-owned** | `scada_projects`, `scada_screens`, `scada_tag_bindings`, `scada_alarms`, `scada_events`, `scada_history`, `scada_plc_devices`, `scada_plc_tags` (Phase 1A) | Read and write. |
| **Core, read-only allow-list** | `users` (safe projection only), `systemconfigs`, `projects`, `plants`, `sites`, `teams`, `networkdevices`, `controllertelemetries`, `controllercommands`, `alarms`, `groundsites`, `groundtelemetries`, `devices`, `devicedatas` | Read only: `find`, `find_one`, `count_documents`, `aggregate` (`$out`/`$merge` refused). Any other attribute raises `CollectionOwnershipError`. |
| **Everything else** | e.g. `otps`, `provisioningtokens`, `wificonfigs`, `activitylogs`, `roles`, `setuplocks`, `pendingcontrollers` | Unreachable (`CollectionOwnershipError`). |

`users` is read only with `USER_SAFE_FIELDS` (name, role, isActive, permissions, subpagePermissions, subpagePermissionsExplicit, authProvider, isEmailVerified, roleAssignedBy, createdAt). Passwords, refresh tokens, 2FA secrets and email are never requested; a test seeds them and checks they are not read.

Today the engine reads `users`, `systemconfigs`, `networkdevices` and `groundsites`. The rest of the allow-list is there for Phase 1 (history and alarm views) and is still read-only.

## 2. Tenant and project isolation

Core has no organization model: data belongs to a user (`owner`). The engine therefore uses the Core user id as its tenant key (`owner` in every `scada_*` document; `organizationId` in contracts). Enforced by `scada_engine/scope.py`:

| Data | Rule | Same as Core |
|---|---|---|
| `scada_projects` | `{owner: me}`; another owner's id answers 404 | Owner scoping |
| `scada_tag_bindings` | `{owner: me, projectId}`, after the project is loaded with `{owner: me}` | Owner scoping |
| Controllers (`networkdevices`) | `{controller.controllerId, owner: me}`, no admin bypass, plus module `scada.controllers` | `loadOwnedController` + `requireModule` |
| Ground sites (`groundsites`) | admin/super_admin: all; others need `owner` or `allowedUsers`; plus module `scada.ground_monitoring` | `canAccessGroundSite` + `requireModule` |
| Channels | Must exist in `effectiveIo(controller)` | `normalizeIoCounts` / `effectiveIo` |

The module and page rules are a port of `backend/src/models/modulePermissions.ts`. `tests/test_core_parity.py` runs Core's TypeScript and compares more than 3,000 page cases and more than 10,000 module cases.

## 3. Existing Core indexes (inspected read-only, local `iot-space`)

Only `listIndexes` was run; nothing was created, changed or dropped.

| Collection | Indexes |
|---|---|
| users | `email` unique; `googleId` unique sparse |
| networkdevices | `owner`; `owner+protocol`; `controller.controllerId` unique (partial); `assetId` unique; `macAddress` unique; `registration.projectId/plantId/siteId` sparse; others |
| controllertelemetries | `device+ts`; `ts` TTL |
| controllercommands | `commandId` unique; `device+createdAt`; `device+channel+status`; `status+expiresAt`; `device+clientRequestId` unique; `createdAt` TTL |
| groundsites | `owner`; `siteTopic` unique; `allowedUsers` |
| groundtelemetries | `siteId`; `timestamp`; `siteTopic+timestamp` |
| alarms | `fingerprint` unique; `owner+open+raisedAt`; `owner+sourceId+raisedAt`; `sourceId+open`; `closedAt` TTL |
| projects | `code` unique; `nameKey` unique; `owner` |
| plants / sites | `projectId+code` unique (sites also `plantId`) |
| teams | `name` |
| devices | `mqttTopic` unique; `macAddress` unique sparse; `owner`; `status+lastSeen` |
| devicedatas | `deviceId+timestamp`; `timestamp` TTL |
| systemconfigs | `_id` only |

No `scada_*` collection exists yet in `iot-space`. Both `iot-space` and `spaceiot` databases exist locally; the engine uses the database named in `MONGODB_URI` (or `MONGODB_DATABASE`).

**Every engine query on Core collections is covered by an existing index**: `users._id`, `systemconfigs._id`, `networkdevices.controller.controllerId`, `groundsites.siteTopic`. **No new Core index is needed or proposed.**

## 4. Proposed `scada_*` indexes

Created by `OwnedDatabase.ensure_indexes()` only when `SCADA_ENSURE_INDEXES=true`. The default is `false`, so nothing is created on the shared database until someone opts in. All of them are additive and idempotent, on engine-owned collections only, with no migration and no data change.

| Collection | Name | Keys | Why |
|---|---|---|---|
| scada_projects | `owner_updated` | owner, updatedAt desc | Project list |
| scada_projects | `owner_name_unique` | owner, nameKey (unique) | Unique name per owner (race-safe 409) |
| scada_screens | `project_order` | projectId, order | Phase 1 screen storage |
| scada_tag_bindings | `project_tag_unique` | projectId, tag (unique) | Unique tag per project (race-safe 409) |
| scada_tag_bindings | `owner_device` | owner, deviceId | "Which bindings use this device" (device deleted or transferred in Core) |
| scada_alarms | `project_active_raised` | projectId, active, raisedAt desc | Phase 1 |
| scada_events | `project_ts` | projectId, ts desc | Phase 1 |
| scada_history | `owner_project_tag_ts` | owner, projectId, tagId, ts desc | Phase 1A history queries (replaces the Phase 0 proposal `project_tag_ts`, which was never created). Consider a time-series collection and a TTL once retention is decided (needs approval). |
| scada_plc_devices | `owner_project_name_unique` | owner, projectId, nameKey (unique) | Unique PLC name per project |
| scada_plc_devices | `project_prefix_unique` | projectId, tagPrefix (unique) | Unique alias prefix per project |
| scada_plc_tags | `project_tagid_unique` | projectId, tagId (unique) | One tag per point |
| scada_plc_tags | `project_alias_unique` | projectId, alias (unique) | Unique alias per project |
| scada_plc_tags | `owner_device_address` | owner, deviceId, area, address | Registry and runtime lookups |

Verified against a real MongoDB in `tests/test_mongo_integration.py`, using a throwaway `scada_engine_test_*` database that is dropped afterwards. That test also checks that the unique indexes reject duplicates that bypass the API pre-check.

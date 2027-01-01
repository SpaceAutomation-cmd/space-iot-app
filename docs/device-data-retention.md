# Legacy DeviceData retention (Phase 2C)

`DeviceData` (collection `devicedatas`) stores one document per MQTT data message from legacy
ESP32 devices and previously grew forever. A MongoDB **TTL index** now deletes samples whose
`timestamp` is older than `DEVICE_DATA_RETENTION_DAYS` (default **90**).

| Setting | Effect |
|---|---|
| unset / blank | 90 days |
| `1`–`3650` | that many days |
| `0` | retention disabled: no TTL index is declared (an existing one is **not** dropped automatically) |
| anything else | ignored with a warning; 90 days |

## How it is applied

- The schema declares the index `deviceData_timestamp_ttl` on `{ timestamp: 1 }` with
  `expireAfterSeconds = days × 86400`. Mongoose `autoIndex` creates it when it is missing.
- Mongoose cannot change `expireAfterSeconds` of an existing index (it reports
  `IndexOptionsConflict`). On every start the backend therefore compares the existing index with
  the configured value and, if they differ, runs
  `collMod: "devicedatas", index: { name: "deviceData_timestamp_ttl", expireAfterSeconds: … }`.
  That is a metadata-only change; the index is not rebuilt.
- With `DEVICE_DATA_RETENTION_DAYS=0` the backend only logs a warning while the old index still
  exists. Drop it by hand: `db.devicedatas.dropIndex("deviceData_timestamp_ttl")`.
- The startup log prints the active retention, e.g. `[DeviceData] Retention: 90 days (unchanged)`.

## Production rollout — read before the first deploy

1. **The first start deletes old data.** Once the index exists, MongoDB's TTL monitor (every
   ~60 s) removes every sample older than the retention, in batches. Export anything you need first
   (`mongoexport --collection=devicedatas --query '{"timestamp":{"$lt":{"$date":"…"}}}'`).
2. **Index build on a large collection.** Building the index reads the whole collection. On
   MongoDB 4.2+ builds hold an exclusive lock only briefly at the start and end, but they still add
   I/O load. Options:
   - deploy in a quiet period, or
   - create the index yourself beforehand (same name and options) and deploy afterwards:
     `db.devicedatas.createIndex({ timestamp: 1 }, { name: "deviceData_timestamp_ttl", expireAfterSeconds: 7776000 })`
3. **Large first deletion.** To spread the deletes, start with a long retention (e.g. `3650`),
   then lower it step by step (e.g. 365 → 180 → 90) on later restarts; each change is applied with
   `collMod` only.
4. Atlas / managed clusters: `collMod` needs the `collMod` privilege (included in `dbAdmin` /
   `readWrite` + `dbAdmin` roles). Without it the backend logs an error and keeps running; apply
   the value manually.
5. TTL deletion is approximate (minutes), and only documents with a real `Date` in `timestamp`
   expire; every DeviceData write sets it.

## Other collections (audit M9)

The same mechanism (`backend/src/utils/retention.ts`) bounds the other high-volume collections.
Integer days 0–3650; `0` = keep forever (no TTL index is declared); anything else falls back to the
default with a warning. At start-up the backend logs each collection's retention and applies a
changed value to an existing index with `collMod` (no rebuild).

| Collection | Variable | Default | TTL index | Expires |
|---|---|---|---|---|
| `activitylogs` | `ACTIVITY_LOG_RETENTION_DAYS` | 365 | `activityLog_timestamp_ttl` | `timestamp` + N days |
| `controllercommands` | `CONTROLLER_COMMAND_RETENTION_DAYS` | 180 | `controllerCommand_createdAt_ttl` | `createdAt` + N days |
| `devicecommands` | `DEVICE_COMMAND_RETENTION_DAYS` | 30 | `createdAt_1` | `createdAt` + N days |
| `alarms` | `ALARM_RETENTION_DAYS` | 365 | `alarm_closedAt_ttl` | `closedAt` + N days; **open alarms never expire** (`closedAt` is null) |
| `groundtelemetries` | `GROUND_TELEMETRY_RETENTION_DAYS` | **0 (permanent)** | `groundTelemetry_timestamp_ttl` | `timestamp` + N days |

Rollout notes (as above):

- `devicecommands` keeps the index name `createdAt_1` it was created with, so existing deployments
  only see its `expireAfterSeconds` kept in step.
- `valvecommands` belongs to the removed manifold feature. The backend no longer manages it, but an
  existing database keeps the index `valveCommand_createdAt_ttl`, so MongoDB goes on deleting old
  entries. To keep them for ever, run `db.valvecommands.dropIndex("valveCommand_createdAt_ttl")`.
- The first deploy with a non-zero value deletes everything older than the retention. Export audit
  logs you must keep for compliance first, or start with a long value (e.g. `3650`) and lower it later.
- `groundtelemetries` already has a plain `timestamp_1` index. To turn its retention on, drop that
  index once (`db.groundtelemetries.dropIndex("timestamp_1")`), set the variable, and restart: the
  TTL index replaces it. Until then the backend logs a `conflict` warning and keeps everything.
- Turning a retention off (`0`) does not drop an existing TTL index; the backend logs the
  `dropIndex` command to run.

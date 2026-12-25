/**
 * Configurable retention (TTL indexes) for high-volume collections (audit M9), following the
 * DeviceData pattern (models/DeviceData.ts, docs/device-data-retention.md):
 *
 *   collection          env var                              default   TTL field
 *   ActivityLog         ACTIVITY_LOG_RETENTION_DAYS          365       timestamp
 *   ControllerCommand   CONTROLLER_COMMAND_RETENTION_DAYS    180       createdAt
 *   Alarm               ALARM_RETENTION_DAYS                 365       closedAt (open alarms never expire)
 *   GroundTelemetry     GROUND_TELEMETRY_RETENTION_DAYS      0         timestamp (0 = permanent, the default)
 *   ValveCommand        VALVE_COMMAND_RETENTION_DAYS         180       createdAt (audit L-09)
 *   DeviceCommand       DEVICE_COMMAND_RETENTION_DAYS        30        createdAt (audit L-09; index name createdAt_1)
 *
 * GroundTelemetry stays permanent by default on purpose: it is the historian behind Reports ›
 * Groundwater Monitoring, and turning on a TTL deletes history at once. Set a value to cap it.
 *
 * Integer days 0–3650; 0 disables (no TTL index is declared); anything else falls back to the
 * default with a warning. Mongoose creates a missing TTL index; syncTtlIndex (run at start-up)
 * applies a CHANGED value to an existing index with collMod (metadata only, no rebuild), and only
 * logs how to drop the index when retention was turned off. Nothing here ever drops data itself.
 */
import type mongoose from 'mongoose';

export interface RetentionSpec {
  label: string;
  envVar: string;
  defaultDays: number;
  indexName: string;
  field: string;
}

export const MAX_RETENTION_DAYS = 3650;

export type RetentionKey = 'activityLog' | 'controllerCommand' | 'alarm' | 'groundTelemetry' | 'valveCommand' | 'deviceCommand';

export const RETENTION: Record<RetentionKey, RetentionSpec> = {
  activityLog: { label: 'ActivityLog', envVar: 'ACTIVITY_LOG_RETENTION_DAYS', defaultDays: 365, indexName: 'activityLog_timestamp_ttl', field: 'timestamp' },
  controllerCommand: { label: 'ControllerCommand', envVar: 'CONTROLLER_COMMAND_RETENTION_DAYS', defaultDays: 180, indexName: 'controllerCommand_createdAt_ttl', field: 'createdAt' },
  alarm: { label: 'Alarm', envVar: 'ALARM_RETENTION_DAYS', defaultDays: 365, indexName: 'alarm_closedAt_ttl', field: 'closedAt' },
  groundTelemetry: { label: 'GroundTelemetry', envVar: 'GROUND_TELEMETRY_RETENTION_DAYS', defaultDays: 0, indexName: 'groundTelemetry_timestamp_ttl', field: 'timestamp' },
  valveCommand: { label: 'ValveCommand', envVar: 'VALVE_COMMAND_RETENTION_DAYS', defaultDays: 180, indexName: 'valveCommand_createdAt_ttl', field: 'createdAt' },
  // Keeps the name Mongoose gave the index in Phase 1 (createdAt_1), so existing databases match.
  deviceCommand: { label: 'DeviceCommand', envVar: 'DEVICE_COMMAND_RETENTION_DAYS', defaultDays: 30, indexName: 'createdAt_1', field: 'createdAt' },
};

export function retentionDays(spec: RetentionSpec, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[spec.envVar];
  if (raw === undefined || raw.trim() === '') return spec.defaultDays;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 0 && n <= MAX_RETENTION_DAYS) return n;
  console.warn(`[${spec.label}] Ignoring invalid ${spec.envVar} (expected 0-${MAX_RETENTION_DAYS}); using ${spec.defaultDays || 'no'} ${spec.defaultDays ? 'days' : 'expiry'}.`);
  return spec.defaultDays;
}

/** TTL lifetime in seconds, or null when retention is disabled. */
export function ttlSeconds(spec: RetentionSpec, env: NodeJS.ProcessEnv = process.env): number | null {
  const days = retentionDays(spec, env);
  return days > 0 ? days * 86_400 : null;
}

/** Declare the TTL index on the schema when retention is enabled. Returns the TTL (seconds) or null. */
export function declareTtlIndex(schema: mongoose.Schema<any>, spec: RetentionSpec, env: NodeJS.ProcessEnv = process.env): number | null {
  const seconds = ttlSeconds(spec, env);
  if (seconds !== null) schema.index({ [spec.field]: 1 }, { name: spec.indexName, expireAfterSeconds: seconds });
  return seconds;
}

interface IndexCollection {
  collectionName: string;
  indexes(): Promise<Array<{ name?: string; key?: Record<string, unknown>; expireAfterSeconds?: number }>>;
}
interface AdminDb {
  command(cmd: Record<string, unknown>): Promise<unknown>;
}

export type TtlSyncResult = 'updated' | 'unchanged' | 'missing' | 'disabled' | 'disabled_index_present' | 'conflict';

/** Keep an EXISTING TTL index in line with the configured days (see the file comment). */
export async function syncTtlIndex(collection: IndexCollection, db: AdminDb, spec: RetentionSpec, env: NodeJS.ProcessEnv = process.env): Promise<TtlSyncResult> {
  const wanted = ttlSeconds(spec, env);
  let indexes: Awaited<ReturnType<IndexCollection['indexes']>>;
  try {
    indexes = await collection.indexes();
  } catch (e: any) {
    if (e?.codeName === 'NamespaceNotFound' || e?.code === 26) return wanted === null ? 'disabled' : 'missing';
    throw e;
  }
  const existing = indexes.find((i) => i.name === spec.indexName);
  if (wanted === null) {
    if (!existing) return 'disabled';
    console.warn(`[${spec.label}] Retention is disabled but the TTL index "${spec.indexName}" still exists and keeps deleting old documents. Drop it manually: db.getCollection("${collection.collectionName}").dropIndex("${spec.indexName}")`);
    return 'disabled_index_present';
  }
  if (!existing) {
    // A plain index on the same single field blocks the TTL index (same key, different options).
    const clash = indexes.find((i) => i.key && Object.keys(i.key).length === 1 && i.key[spec.field] === 1 && i.name !== spec.indexName);
    if (clash) {
      console.warn(`[${spec.label}] ${spec.envVar} is set but index "${clash.name}" on { ${spec.field}: 1 } blocks the TTL index. Drop it once (db.getCollection("${collection.collectionName}").dropIndex("${clash.name}")) and restart; see docs/device-data-retention.md.`);
      return 'conflict';
    }
    return 'missing';   // Mongoose autoIndex creates it
  }
  if (existing.expireAfterSeconds === wanted) return 'unchanged';
  await db.command({ collMod: collection.collectionName, index: { name: spec.indexName, expireAfterSeconds: wanted } });
  console.log(`[${spec.label}] TTL updated: ${Math.round((existing.expireAfterSeconds ?? 0) / 86_400)} -> ${wanted / 86_400} days.`);
  return 'updated';
}

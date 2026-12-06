import mongoose from 'mongoose';

export interface IDeviceData extends mongoose.Document {
  deviceId: mongoose.Types.ObjectId;
  timestamp: Date;
  pressure: number;
  relays: boolean[];
  inputs: boolean[];
  setpoint: number;
  rssi: number;
}

const deviceDataSchema = new mongoose.Schema({
  deviceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Device',
    required: true,
  },
  timestamp: {
    type: Date,
    default: Date.now,
    required: true,
  },
  pressure: { type: Number, default: 0 },
  relays:   { type: [Boolean], default: [] },
  inputs:   { type: [Boolean], default: [] },
  setpoint: { type: Number,  default: 0 },
  rssi:     { type: Number,  default: 0 },
});

// Compound index for fast range queries per device
deviceDataSchema.index({ deviceId: 1, timestamp: -1 });

// ─── Retention (Phase 2C) ─────────────────────────────────────────────────────
// Legacy ESP32 samples are written on every MQTT data message and were never deleted. A TTL index
// on `timestamp` now removes samples older than DEVICE_DATA_RETENTION_DAYS (default 90; 0 = keep
// forever, no TTL index declared). See docs/device-data-retention.md for the production rollout.

export const DEVICE_DATA_TTL_INDEX = 'deviceData_timestamp_ttl';
export const DEFAULT_DEVICE_DATA_RETENTION_DAYS = 90;
const MAX_RETENTION_DAYS = 3650;

/** Retention in days from the environment: integer 1–3650, 0 = disabled; anything else → default (with a warning). */
export function deviceDataRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DEVICE_DATA_RETENTION_DAYS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_DEVICE_DATA_RETENTION_DAYS;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 0 && n <= MAX_RETENTION_DAYS) return n;
  console.warn(`[DeviceData] Ignoring invalid DEVICE_DATA_RETENTION_DAYS (expected 0-${MAX_RETENTION_DAYS}); using ${DEFAULT_DEVICE_DATA_RETENTION_DAYS} days.`);
  return DEFAULT_DEVICE_DATA_RETENTION_DAYS;
}

/** TTL lifetime in seconds, or null when retention is disabled. */
export const deviceDataTtlSeconds = (env: NodeJS.ProcessEnv = process.env): number | null => {
  const days = deviceDataRetentionDays(env);
  return days > 0 ? days * 86_400 : null;
};

const ttlSeconds = deviceDataTtlSeconds();
if (ttlSeconds !== null) {
  deviceDataSchema.index({ timestamp: 1 }, { name: DEVICE_DATA_TTL_INDEX, expireAfterSeconds: ttlSeconds });
}

export const DeviceData = mongoose.model<IDeviceData>('DeviceData', deviceDataSchema);

interface IndexCollection {
  collectionName: string;
  indexes(): Promise<Array<{ name?: string; expireAfterSeconds?: number }>>;
}
interface AdminDb {
  command(cmd: Record<string, unknown>): Promise<unknown>;
}

/**
 * Keeps an EXISTING TTL index in line with DEVICE_DATA_RETENTION_DAYS. Mongoose only creates
 * missing indexes; it cannot change `expireAfterSeconds` (createIndex fails with
 * IndexOptionsConflict), so a changed value is applied with `collMod` — a metadata-only change,
 * no index rebuild. Never creates or drops an index itself; when retention is disabled but the
 * index exists, it only logs how to remove it. Returns what it did (for logs and tests).
 */
export async function syncDeviceDataRetention(
  collection: IndexCollection, db: AdminDb, env: NodeJS.ProcessEnv = process.env,
): Promise<'updated' | 'unchanged' | 'missing' | 'disabled' | 'disabled_index_present'> {
  const wanted = deviceDataTtlSeconds(env);
  let existing: { expireAfterSeconds?: number } | undefined;
  try {
    existing = (await collection.indexes()).find((i) => i.name === DEVICE_DATA_TTL_INDEX);
  } catch (e: any) {
    if (e?.codeName === 'NamespaceNotFound' || e?.code === 26) return wanted === null ? 'disabled' : 'missing';
    throw e;
  }
  if (wanted === null) {
    if (!existing) return 'disabled';
    console.warn(`[DeviceData] Retention is disabled but the TTL index "${DEVICE_DATA_TTL_INDEX}" still exists and keeps deleting old samples. Drop it manually: db.getCollection("${collection.collectionName}").dropIndex("${DEVICE_DATA_TTL_INDEX}")`);
    return 'disabled_index_present';
  }
  if (!existing) return 'missing';   // Mongoose autoIndex creates it
  if (existing.expireAfterSeconds === wanted) return 'unchanged';
  await db.command({ collMod: collection.collectionName, index: { name: DEVICE_DATA_TTL_INDEX, expireAfterSeconds: wanted } });
  console.log(`[DeviceData] TTL updated: ${Math.round((existing.expireAfterSeconds ?? 0) / 86_400)} -> ${wanted / 86_400} days.`);
  return 'updated';
}

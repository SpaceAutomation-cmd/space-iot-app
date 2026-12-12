import mongoose from 'mongoose';

export type SystemMode = 'single' | 'team';
export type AdminAccessMode = 'super' | 'rbac';

export interface ISystemConfig extends mongoose.Document {
  mode: SystemMode;
  adminAccessMode: AdminAccessMode;
  companyName?: string;
  updatedBy?: mongoose.Types.ObjectId;
  updatedAt: Date;
}

const systemConfigSchema = new mongoose.Schema<ISystemConfig>({
  mode: {
    type: String,
    enum: ['single', 'team'],
    default: 'team',
  },
  adminAccessMode: {
    type: String,
    enum: ['super', 'rbac'],
    default: 'super',
  },
  companyName: {
    type: String,
    trim: true,
  },
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  },
}, {
  timestamps: true,
});

export const SystemConfig = mongoose.model<ISystemConfig>('SystemConfig', systemConfigSchema);

/** Defaults the API reports while no configuration document exists (same as the schema defaults). */
export const DEFAULT_SYSTEM_CONFIG = { mode: 'team' as SystemMode, adminAccessMode: 'super' as AdminAccessMode };

/**
 * Create the configuration document once, at startup (audit SEC-14). GET /api/admin/config is
 * public and must never write; it used to create the document on an anonymous read.
 * Returns 'created' or 'exists'.
 */
export async function ensureSystemConfig(): Promise<'created' | 'exists'> {
  const r: any = await SystemConfig.updateOne(
    {},
    { $setOnInsert: { ...DEFAULT_SYSTEM_CONFIG } },
    { upsert: true },
  );
  return r?.upsertedCount ? 'created' : 'exists';
}

// Cache so we don't hit DB on every request
let cachedMode: SystemMode = 'team';
let cachedAdminAccessMode: AdminAccessMode = 'super';
let cacheTs = 0;
const CACHE_TTL = 30_000; // 30s

/** Refresh both cached values. Never waits on a disconnected database (Mongoose would buffer the query). */
async function refreshConfigCache(): Promise<void> {
  const now = Date.now();
  if (now - cacheTs < CACHE_TTL) return;
  if (mongoose.connection.readyState !== 1) return; // keep the cached / default values
  try {
    const cfg = await SystemConfig.findOne();
    cachedMode = cfg?.mode ?? 'team';
    cachedAdminAccessMode = cfg?.adminAccessMode ?? 'super';
    cacheTs = now;
  } catch {
    // return cached
  }
}

export async function getSystemMode(): Promise<SystemMode> {
  await refreshConfigCache();
  return cachedMode;
}

/** System mode + admin access mode for permission checks (models/modulePermissions.ts). Cached 30 s. */
export async function getPermissionContext(): Promise<{ systemMode: SystemMode; adminAccessMode: AdminAccessMode }> {
  await refreshConfigCache();
  return { systemMode: cachedMode, adminAccessMode: cachedAdminAccessMode };
}

export function invalidateSystemModeCache() {
  cacheTs = 0;
}

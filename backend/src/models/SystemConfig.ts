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

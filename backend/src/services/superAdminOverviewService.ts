/**
 * GET /api/admin/super-overview (super_admin only): one read-only snapshot of the whole platform —
 * accounts, recent sign-ins, MongoDB storage, controller / device / groundwater-site connectivity
 * and active alarms (4G controllers, the SCADA engine's scada_alarms, groundwater sites).
 *
 * Every section is built independently: a failing query (permissions, a missing collection, a test
 * stub) yields an empty section plus an entry in `warnings`, never a failed response.
 */
import mongoose from 'mongoose';
import { User, ALL_ROLES } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { NetworkDevice } from '../models/NetworkDevice';
import { Device } from '../models/Device';
import { GroundSite } from '../models/GroundSite';
import { Alarm } from '../models/Alarm';
import { groundMonitoringService } from './groundMonitoringMqttService';
import { summarizeUserAgent } from '../utils/requestMeta';

// ─── Types ───────────────────────────────────────────────────────────────────

export type OverviewSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
export type AlertSource = '4G Controller' | 'SCADA Engine' | 'Groundwater';

export interface OverviewAlert {
  source: AlertSource;
  severity: OverviewSeverity;
  name: string;
  message: string;
  status: string;
  createdAt: string | null;
}

export interface DbStatsLike {
  db?: string; collections?: number; objects?: number;
  dataSize?: number; storageSize?: number; indexSize?: number;
}

export interface CollectionSize { name: string; count: number; sizeBytes: number; storageBytes: number; indexBytes: number }

/** The parts of a MongoDB driver Db the overview uses (injectable for tests). */
export interface OverviewDb {
  command(cmd: Record<string, unknown>): Promise<any>;
  listCollections(filter?: Record<string, unknown>, options?: Record<string, unknown>): { toArray(): Promise<Array<{ name: string; type?: string }>> };
  collection(name: string): {
    aggregate(pipeline: Record<string, unknown>[]): { toArray(): Promise<any[]> };
    find(filter: Record<string, unknown>, options?: Record<string, unknown>): { sort(s: Record<string, 1 | -1>): any; limit(n: number): any; toArray(): Promise<any[]> };
  };
}

export interface GroundLiveSource {
  snapshot(siteTopic: string): { status: 'online' | 'offline' | null; telemetry: Record<string, unknown> | null; lastSeenAt: string | null; telemetryAt: string | null };
}

export interface OverviewDeps {
  db?: OverviewDb | null;
  ground?: GroundLiveSource;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

// ─── Pure helpers (unit-tested) ──────────────────────────────────────────────

export const DEFAULT_STORAGE_LIMIT_MB = 512;
const MB = 1024 * 1024;
const LIST = 25;
const TOP_COLLECTIONS = 8;
const MAX_COLLECTIONS_SCANNED = 200;

export function storageLimitMb(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MONGODB_STORAGE_LIMIT_MB);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STORAGE_LIMIT_MB;
}

const bytes = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * dbStats → storage summary. `totalUsedBytes` is data + index (what shared Atlas tiers count against
 * the quota); `totalOnDiskBytes` is storage + index (compressed files on disk). `percentUsed` is
 * totalUsedBytes against the limit, rounded to 0.1 and capped at 999.9; null when stats are missing.
 */
export function storageSummary(stats: DbStatsLike | null | undefined, limitMb: number) {
  const available = !!stats && typeof stats === 'object';
  const dataSizeBytes = bytes(stats?.dataSize);
  const storageSizeBytes = bytes(stats?.storageSize);
  const indexSizeBytes = bytes(stats?.indexSize);
  const totalUsedBytes = dataSizeBytes + indexSizeBytes;
  const totalOnDiskBytes = storageSizeBytes + indexSizeBytes;
  const limitBytes = limitMb * MB;
  const percentUsed = available && limitBytes > 0 ? Math.min(999.9, Math.round((totalUsedBytes / limitBytes) * 1000) / 10) : null;
  return {
    available,
    dbName: typeof stats?.db === 'string' ? stats.db : null,
    collections: Number.isFinite(stats?.collections) ? Number(stats!.collections) : 0,
    objects: Number.isFinite(stats?.objects) ? Number(stats!.objects) : 0,
    dataSizeBytes, storageSizeBytes, indexSizeBytes, totalUsedBytes, totalOnDiskBytes,
    limitMb, percentUsed,
  };
}

/** Any severity vocabulary (controller alarms, SCADA engine, ground) → CRITICAL / HIGH / MEDIUM / LOW. */
export function normalizeSeverity(raw: unknown): OverviewSeverity {
  const s = String(raw ?? '').toUpperCase();
  if (s === 'CRITICAL' || s === 'URGENT' || s === 'EMERGENCY') return 'CRITICAL';
  if (s === 'HIGH' || s === 'MAJOR') return 'HIGH';
  if (s === 'MEDIUM' || s === 'WARNING' || s === 'MINOR') return 'MEDIUM';
  return 'LOW';
}

export function severityCounts(alerts: Pick<OverviewAlert, 'severity'>[]) {
  const out = { totalActive: alerts.length, critical: 0, high: 0, medium: 0, low: 0 };
  for (const a of alerts) out[a.severity.toLowerCase() as 'critical' | 'high' | 'medium' | 'low'] += 1;
  return out;
}

const RANK: Record<OverviewSeverity, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
/** Most severe first, then newest first. */
export const sortAlerts = (alerts: OverviewAlert[]): OverviewAlert[] =>
  [...alerts].sort((a, b) => RANK[b.severity] - RANK[a.severity] || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));

const iso = (v: unknown): string | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** A ground status text that is not "ok" (case-insensitive); empty / missing counts as ok. */
const groundFault = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s && s.toLowerCase() !== 'ok' ? s : null;
};

// ─── Sections ────────────────────────────────────────────────────────────────

async function accountsSection() {
  const [total, active, byRoleRows, recent] = await Promise.all([
    User.countDocuments({}),
    User.countDocuments({ isActive: { $ne: false } }),
    User.aggregate([{ $group: { _id: '$role', count: { $sum: 1 } } }]),
    User.find({}).sort({ createdAt: -1 }).limit(10).select({ name: 1, email: 1, role: 1, isActive: 1, createdAt: 1, lastLoginAt: 1 }).lean(),
  ]);
  const byRole: Record<string, number> = Object.fromEntries(ALL_ROLES.map((r) => [r, 0]));
  for (const row of byRoleRows as Array<{ _id: string | null; count: number }>) byRole[row._id ?? 'none'] = (byRole[row._id ?? 'none'] ?? 0) + row.count;
  return {
    total, active, inactive: Math.max(0, total - active), byRole,
    recentSignups: (recent as any[]).map((u) => ({
      id: String(u._id), name: u.name ?? '', email: u.email ?? '', role: u.role ?? 'none',
      isActive: u.isActive !== false, createdAt: iso(u.createdAt), lastLoginAt: iso(u.lastLoginAt),
    })),
  };
}

async function recentLoginsSection() {
  const events = await ActivityLog.find({ action: { $in: ['LOGIN_SUCCESS', 'LOGIN'] } })
    .sort({ timestamp: -1 }).limit(LIST).lean();
  if ((events as any[]).length) {
    return (events as any[]).map((e) => {
      const d = e.details ?? {};
      return {
        userId: e.user ? String(e.user) : null, name: e.userName ?? '', email: e.userEmail ?? '', role: e.userRole ?? 'none',
        timestamp: iso(e.timestamp), ip: typeof d.ip === 'string' && d.ip ? d.ip : null,
        location: typeof d.location === 'string' && d.location ? d.location : null,
        userAgent: typeof d.userAgent === 'string' && d.userAgent ? d.userAgent : summarizeUserAgent(d.userAgentRaw),
        method: typeof d.method === 'string' ? d.method : null,
        source: 'activity_log' as const,
      };
    });
  }
  // No audit entries yet (fresh install, or the activity log expired): last sign-in on each user.
  const users = await User.find({ lastLoginAt: { $exists: true } }).sort({ lastLoginAt: -1 }).limit(LIST)
    .select({ name: 1, email: 1, role: 1, lastLoginAt: 1, lastLoginIp: 1, lastLoginLocation: 1, lastLoginUserAgent: 1 }).lean();
  return (users as any[]).filter((u) => u.lastLoginAt).map((u) => ({
    userId: String(u._id), name: u.name ?? '', email: u.email ?? '', role: u.role ?? 'none',
    timestamp: iso(u.lastLoginAt), ip: u.lastLoginIp ?? null, location: u.lastLoginLocation ?? null,
    userAgent: summarizeUserAgent(u.lastLoginUserAgent), method: null, source: 'user' as const,
  }));
}

async function collectionSize(db: OverviewDb, name: string): Promise<CollectionSize | null> {
  try {
    const [row] = await db.collection(name).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
    const s = row?.storageStats ?? {};
    return { name, count: bytes(s.count), sizeBytes: bytes(s.size), storageBytes: bytes(s.storageSize), indexBytes: bytes(s.totalIndexSize) };
  } catch {
    try { // older servers / restricted users: the collStats command
      const s = await db.command({ collStats: name });
      return { name, count: bytes(s?.count), sizeBytes: bytes(s?.size), storageBytes: bytes(s?.storageSize), indexBytes: bytes(s?.totalIndexSize) };
    } catch {
      return null;
    }
  }
}

async function mongoStorageSection(db: OverviewDb | null, env: NodeJS.ProcessEnv, warnings: string[]) {
  const limitMb = storageLimitMb(env);
  if (!db) {
    warnings.push('mongoStorage: database handle unavailable');
    return { ...storageSummary(null, limitMb), topCollections: [] as CollectionSize[] };
  }
  let stats: DbStatsLike | null = null;
  try { stats = await db.command({ dbStats: 1 }); } catch (err) {
    warnings.push(`mongoStorage: dbStats failed (${(err as Error)?.message ?? 'error'})`);
  }
  let topCollections: CollectionSize[] = [];
  try {
    const cols = (await db.listCollections({}, { nameOnly: true }).toArray())
      .filter((c) => c.type !== 'view' && !c.name.startsWith('system.'))
      .slice(0, MAX_COLLECTIONS_SCANNED);
    const sizes = await Promise.all(cols.map((c) => collectionSize(db, c.name)));
    topCollections = sizes.filter((s): s is CollectionSize => !!s)
      .sort((a, b) => (b.sizeBytes + b.indexBytes) - (a.sizeBytes + a.indexBytes))
      .slice(0, TOP_COLLECTIONS);
  } catch (err) {
    warnings.push(`mongoStorage: listCollections failed (${(err as Error)?.message ?? 'error'})`);
  }
  return { ...storageSummary(stats, limitMb), topCollections };
}

const CONTROLLER_FILTER = { 'controller.controllerId': { $exists: true } };

async function controllersSection(ground: GroundLiveSource) {
  const [ctlTotal, ctlOnline, offlineList, devTotal, devOnline, sites] = await Promise.all([
    NetworkDevice.countDocuments(CONTROLLER_FILTER),
    NetworkDevice.countDocuments({ ...CONTROLLER_FILTER, status: 'online' }),
    NetworkDevice.find({ ...CONTROLLER_FILTER, status: { $ne: 'online' } }).sort({ lastSeen: -1 }).limit(LIST)
      .select({ name: 1, status: 1, lastSeen: 1, controller: 1, mqttDeviceId: 1 }).lean(),
    Device.countDocuments({}),
    Device.countDocuments({ status: 'online' }),
    GroundSite.find({ enabled: { $ne: false } }).select({ siteTopic: 1, siteId: 1, displayName: 1 }).lean(),
  ]);
  const siteRows = (sites as any[]).map((s) => {
    const live = ground.snapshot(s.siteTopic);
    return { site: s, live };
  });
  const groundOnline = siteRows.filter((r) => r.live.status === 'online').length;
  const fourG = {
    total: ctlTotal, online: ctlOnline, offline: Math.max(0, ctlTotal - ctlOnline),
    disconnected: (offlineList as any[]).map((d) => ({
      id: String(d._id), name: d.name ?? '', deviceId: d.controller?.assetId || d.controller?.controllerId || d.mqttDeviceId || '',
      status: d.status ?? 'offline', lastSeen: iso(d.lastSeen ?? d.controller?.lastTelemetryAt),
    })),
  };
  const iot = { total: devTotal, online: devOnline, offline: Math.max(0, devTotal - devOnline) };
  const groundwater = {
    total: siteRows.length, online: groundOnline, offline: siteRows.length - groundOnline,
    offlineSites: siteRows.filter((r) => r.live.status !== 'online').slice(0, LIST).map((r) => ({
      siteId: r.site.siteId, name: r.site.displayName || r.site.siteId, status: r.live.status ?? 'unknown', lastSeen: r.live.lastSeenAt,
    })),
  };
  const totals = {
    totalRegistered: fourG.total + iot.total + groundwater.total,
    totalOnline: fourG.online + iot.online + groundwater.online,
    totalDisconnected: fourG.offline + iot.offline + groundwater.offline,
  };
  return { fourG, iot, groundwater, ...totals, siteRows };
}

async function controllerAlarms(): Promise<OverviewAlert[]> {
  const rows = await Alarm.find({ status: { $in: ['ACTIVE_UNACK', 'ACTIVE_ACK', 'CLEARED_UNACK'] } })
    .sort({ raisedAt: -1 }).limit(LIST)
    .select({ severity: 1, message: 1, sourceName: 1, controllerId: 1, status: 1, raisedAt: 1, lastOccurredAt: 1 }).lean();
  return (rows as any[]).map((a) => ({
    source: '4G Controller' as const, severity: normalizeSeverity(a.severity),
    name: a.sourceName || a.controllerId || 'Controller', message: a.message ?? '',
    status: a.status ?? 'ACTIVE_UNACK', createdAt: iso(a.lastOccurredAt ?? a.raisedAt),
  }));
}

/** The SCADA engine's scada_alarms in the same database, read-only; [] when the collection does not exist. */
async function scadaEngineAlarms(db: OverviewDb | null): Promise<OverviewAlert[]> {
  if (!db) return [];
  const exists = await db.listCollections({ name: 'scada_alarms' }, { nameOnly: true }).toArray();
  if (!exists.length) return [];
  const rows = await db.collection('scada_alarms')
    .find({ state: { $in: ['ACTIVE_UNACK', 'ACTIVE_ACK'] } }, { projection: { severity: 1, message: 1, alias: 1, tagId: 1, state: 1, raisedAt: 1 } })
    .sort({ raisedAt: -1 }).limit(LIST).toArray();
  return rows.map((a: any) => ({
    source: 'SCADA Engine' as const, severity: normalizeSeverity(a.severity),
    name: String(a.alias || a.tagId || 'SCADA tag').slice(0, 120), message: String(a.message ?? '').slice(0, 300),
    status: String(a.state ?? 'ACTIVE_UNACK'), createdAt: iso(a.raisedAt),
  }));
}

function groundAlerts(siteRows: Array<{ site: any; live: ReturnType<GroundLiveSource['snapshot']> }>): OverviewAlert[] {
  const out: OverviewAlert[] = [];
  for (const { site, live } of siteRows) {
    const name = site.displayName || site.siteId;
    if (live.status !== 'online') {
      out.push({ source: 'Groundwater', severity: 'HIGH', name, message: live.status === 'offline' ? 'Site offline' : 'No data received since the backend started',
        status: 'OFFLINE', createdAt: live.lastSeenAt });
      continue;
    }
    const t = live.telemetry ?? {};
    const level = groundFault(t.level_status);
    const temp = groundFault(t.temperature_status);
    if (level) out.push({ source: 'Groundwater', severity: 'MEDIUM', name, message: `Level sensor: ${level}`, status: 'FAULT', createdAt: live.telemetryAt ?? live.lastSeenAt });
    if (temp) out.push({ source: 'Groundwater', severity: 'LOW', name, message: `Temperature sensor: ${temp}`, status: 'FAULT', createdAt: live.telemetryAt ?? live.lastSeenAt });
  }
  return out;
}

async function settle<T>(name: string, warnings: string[], fallback: T, run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (err) {
    warnings.push(`${name}: ${(err as Error)?.message ?? 'failed'}`);
    return fallback;
  }
}

// ─── Entry point ─────────────────────────────────────────────────────────────

export async function buildSuperAdminOverview(deps: OverviewDeps = {}) {
  const warnings: string[] = [];
  const env = deps.env ?? process.env;
  const db = deps.db !== undefined ? deps.db : ((mongoose.connection?.db as unknown as OverviewDb | undefined) ?? null);
  const ground = deps.ground ?? groundMonitoringService;

  const emptyControllers = {
    fourG: { total: 0, online: 0, offline: 0, disconnected: [] as any[] },
    iot: { total: 0, online: 0, offline: 0 },
    groundwater: { total: 0, online: 0, offline: 0, offlineSites: [] as any[] },
    totalRegistered: 0, totalOnline: 0, totalDisconnected: 0,
    siteRows: [] as Array<{ site: any; live: ReturnType<GroundLiveSource['snapshot']> }>,
  };

  const [accounts, recentLogins, mongoStorage, controllers, ctlAlarms, engineAlarms] = await Promise.all([
    settle('accounts', warnings, { total: 0, active: 0, inactive: 0, byRole: {} as Record<string, number>, recentSignups: [] as any[] }, accountsSection),
    settle('recentLogins', warnings, [] as any[], recentLoginsSection),
    mongoStorageSection(db, env, warnings),
    settle('controllers', warnings, emptyControllers, () => controllersSection(ground)),
    settle('scadaAlerts.controllers', warnings, [] as OverviewAlert[], controllerAlarms),
    settle('scadaAlerts.scadaEngine', warnings, [] as OverviewAlert[], () => scadaEngineAlarms(db)),
  ]);

  const { siteRows, ...controllerSummary } = controllers;
  const groundList = groundAlerts(siteRows);
  const all = sortAlerts([...ctlAlarms, ...engineAlarms, ...groundList]);

  return {
    generatedAt: (deps.now ?? (() => new Date()))().toISOString(),
    accounts,
    recentLogins,
    mongoStorage,
    controllers: controllerSummary,
    scadaAlerts: {
      controllerAlarms: ctlAlarms,
      scadaEngineAlarms: engineAlarms,
      groundwaterAlerts: groundList,
      all,
      summary: severityCounts(all),
    },
    warnings,
  };
}

// Super Admin Overview (Admin Panel tab): types, the super_admin-only fetch and pure formatting
// helpers. The backend route GET /api/admin/super-overview refuses every other role (403); the UI
// never shows the tab or sends the request unless the signed-in role is exactly 'super_admin'.
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';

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

export interface RecentLogin {
  userId: string | null; name: string; email: string; role: string; timestamp: string | null;
  ip: string | null; location: string | null; userAgent: string | null; method: string | null;
}

export interface CollectionSize { name: string; count: number; sizeBytes: number; storageBytes: number; indexBytes: number }

export interface SuperOverview {
  generatedAt: string;
  accounts: {
    total: number; active: number; inactive: number; byRole: Record<string, number>;
    recentSignups: Array<{ id: string; name: string; email: string; role: string; isActive: boolean; createdAt: string | null; lastLoginAt: string | null }>;
  };
  recentLogins: RecentLogin[];
  mongoStorage: {
    available: boolean; dbName: string | null; collections: number; objects: number;
    dataSizeBytes: number; storageSizeBytes: number; indexSizeBytes: number; totalUsedBytes: number; totalOnDiskBytes: number;
    limitMb: number; percentUsed: number | null; topCollections: CollectionSize[];
  };
  controllers: {
    fourG: { total: number; online: number; offline: number; disconnected: Array<{ id: string; name: string; deviceId: string; status: string; lastSeen: string | null }> };
    iot: { total: number; online: number; offline: number };
    groundwater: { total: number; online: number; offline: number; offlineSites: Array<{ siteId: string; name: string; status: string; lastSeen: string | null }> };
    totalRegistered: number; totalOnline: number; totalDisconnected: number;
  };
  scadaAlerts: {
    controllerAlarms: OverviewAlert[]; scadaEngineAlarms: OverviewAlert[]; groundwaterAlerts: OverviewAlert[]; all: OverviewAlert[];
    summary: { totalActive: number; critical: number; high: number; medium: number; low: number };
  };
  warnings: string[];
}

/** The only role that may see the tab or request the overview. Exact match: admin is NOT enough. */
export const canViewSuperOverview = (role: string | null | undefined): boolean => role === 'super_admin';

export class SuperOverviewError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** GET /api/admin/super-overview. Refuses to send the request for any role but super_admin. */
export async function fetchSuperOverview(role: string | null | undefined, fetcher: typeof apiFetch = apiFetch): Promise<SuperOverview> {
  if (!canViewSuperOverview(role)) throw new SuperOverviewError('Super Admin only', 403);
  const res = await fetcher(API_ENDPOINTS.SUPER_OVERVIEW, { cache: 'no-store' });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) throw new SuperOverviewError(body?.message || body?.error || `Overview failed (${res.status})`, res.status);
  return body as SuperOverview;
}

// ─── Formatting ──────────────────────────────────────────────────────────────

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const pad = (n: number) => String(n).padStart(2, '0');

/** ISO time → "DD/MM/YYYY HH:mm:ss" in IST (UTC+05:30, no DST); "—" when missing or invalid. */
export function formatIst(value: string | number | Date | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(t)) return '—';
  const d = new Date(t + IST_OFFSET_MS);
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** Bytes → "512 B", "1.5 KB", "84.0 MB", "1.25 GB". */
export function formatBytes(bytes: number | null | undefined): string {
  const b = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  return `${(b / 1024 ** 3).toFixed(2)} GB`;
}

/** MB → "512 MB" / "2 GB" for the storage limit. */
export const formatLimitMb = (mb: number): string => (mb >= 1024 ? `${+(mb / 1024).toFixed(2)} GB` : `${mb} MB`);

export type StorageLevel = 'ok' | 'warn' | 'critical' | 'unknown';
/** Progress-bar colour: amber above 75 %, red above 90 %. */
export function storageLevel(percent: number | null | undefined): StorageLevel {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return 'unknown';
  return percent > 90 ? 'critical' : percent > 75 ? 'warn' : 'ok';
}

export const STORAGE_BAR_CLASS: Record<StorageLevel, string> = {
  ok: 'bg-emerald-500', warn: 'bg-amber-500', critical: 'bg-red-500', unknown: 'bg-muted-foreground/40',
};

/** Bar width as a CSS percentage, clamped to 0–100 %. */
export const storageBarWidth = (percent: number | null | undefined): string =>
  `${typeof percent === 'number' && Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0}%`;

export const SEVERITY_ORDER: readonly OverviewSeverity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

export const SEVERITY_BADGE: Record<OverviewSeverity, string> = {
  CRITICAL: 'bg-red-500/15 text-red-400 border-red-500/30',
  HIGH: 'bg-orange-500/15 text-orange-400 border-orange-500/30',
  MEDIUM: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
  LOW: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
};

/** Alerts grouped by severity (every group present, most severe first), each group newest first. */
export function groupAlertsBySeverity(alerts: OverviewAlert[]): Record<OverviewSeverity, OverviewAlert[]> {
  const out = { CRITICAL: [], HIGH: [], MEDIUM: [], LOW: [] } as Record<OverviewSeverity, OverviewAlert[]>;
  for (const a of alerts) (out[SEVERITY_ORDER.includes(a.severity) ? a.severity : 'LOW']).push(a);
  for (const k of SEVERITY_ORDER) out[k].sort((x, y) => String(y.createdAt ?? '').localeCompare(String(x.createdAt ?? '')));
  return out;
}

/** Most severe first, newest first within a severity. */
export const orderedAlerts = (alerts: OverviewAlert[]): OverviewAlert[] => {
  const g = groupAlertsBySeverity(alerts);
  return SEVERITY_ORDER.flatMap((k) => g[k]);
};

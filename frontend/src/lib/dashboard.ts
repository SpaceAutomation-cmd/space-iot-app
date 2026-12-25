/**
 * Dashboard 2.0 — PURE helpers (no imports, unit-testable with Node's test runner).
 *
 * Rules: real data only. A count is either a number from the backend or `null` (= unavailable);
 * null is never rendered as 0. Health is explainable (a list of reasons), never an invented score.
 */

export type LinkState = 'provisioning' | 'live' | 'stale' | 'offline';

export interface DashboardControllerRow {
  id: string;
  name: string;
  assetId: string | null;
  project: string | null;
  site: string | null;
  /** Phase 2B hierarchy links (null on legacy controllers with text labels only). */
  projectId?: string | null;
  plantId?: string | null;
  siteId?: string | null;
  link: LinkState;
  ageMs: number | null;
  presenceState: 'connected' | 'disconnected' | 'never_connected' | 'unavailable';
  firmware: string | null;
  signal: string | null;
}

export interface ControllerSummary {
  total: number;
  online: number;
  stale: number;
  offline: number;
  awaiting: number;
  sites: number;
  activeSites: number;
}

/** A linked site is identified by its id; legacy controllers by project + site text. */
const siteKey = (r: Pick<DashboardControllerRow, 'project' | 'site' | 'siteId'>): string | null =>
  r.siteId ? `id:${r.siteId}` : r.site ? `${r.project ?? ''}␟${r.site}` : null;

export function summarizeControllers(rows: DashboardControllerRow[]): ControllerSummary {
  const sites = new Set<string>();
  const active = new Set<string>();
  const s: ControllerSummary = { total: rows.length, online: 0, stale: 0, offline: 0, awaiting: 0, sites: 0, activeSites: 0 };
  for (const r of rows) {
    if (r.link === 'live') s.online += 1;
    else if (r.link === 'stale') s.stale += 1;
    else if (r.link === 'offline') s.offline += 1;
    else s.awaiting += 1;
    const k = siteKey(r);
    if (k) { sites.add(k); if (r.link === 'live') active.add(k); }
  }
  s.sites = sites.size;
  s.activeSites = active.size;
  return s;
}

export const percent = (part: number, total: number): number | null =>
  total > 0 ? Math.round((part / total) * 100) : null;

/** Distinct project names (sorted) from registered controllers. */
export function projectsOf(rows: Array<{ project: string | null }>): string[] {
  return [...new Set(rows.map((r) => r.project).filter((p): p is string => !!p))].sort((a, b) => a.localeCompare(b));
}

const LINK_ORDER: Record<LinkState, number> = { offline: 0, stale: 1, provisioning: 2, live: 3 };

/** Needs-attention first (offline → stale → awaiting → online), then by name. */
export function sortForAttention(rows: DashboardControllerRow[]): DashboardControllerRow[] {
  return [...rows].sort((a, b) => LINK_ORDER[a.link] - LINK_ORDER[b.link] || a.name.localeCompare(b.name));
}

// ─── Health ──────────────────────────────────────────────────────────────────

export type HealthLevel = 'healthy' | 'degraded' | 'critical' | 'unknown';

export interface HealthInput {
  controllers: ControllerSummary | null;        // null = not loaded / not permitted
  brokerConnected: boolean | null;              // backend ↔ MQTT broker
  valveAlarms: number | null;                   // unacknowledged valve alarms, null = unavailable
  devicesOnline: number | null;
  devicesTotal: number | null;
}

export interface HealthAssessment { level: HealthLevel; label: string; reasons: string[] }

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Explainable health: the worst condition wins; every condition is listed. */
export function assessHealth(h: HealthInput): HealthAssessment {
  const reasons: string[] = [];
  let level: HealthLevel = 'healthy';
  const raise = (l: HealthLevel) => { if (l === 'critical' || (l === 'degraded' && level === 'healthy')) level = l; };
  const c = h.controllers;
  const monitored = (c?.total ?? 0) + (h.devicesTotal ?? 0);

  if (h.brokerConnected === false) { raise('critical'); reasons.push('Backend is not connected to the MQTT broker'); }
  if (c && c.total > 0) {
    if (c.offline > 0) { raise(c.offline === c.total ? 'critical' : 'degraded'); reasons.push(`${plural(c.offline, 'controller')} offline`); }
    if (c.stale > 0) { raise('degraded'); reasons.push(`${plural(c.stale, 'controller')} with delayed telemetry`); }
    if (c.awaiting > 0) reasons.push(`${plural(c.awaiting, 'controller')} awaiting first telemetry`);
  }
  if (h.valveAlarms !== null && h.valveAlarms > 0) { raise('degraded'); reasons.push(`${plural(h.valveAlarms, 'unacknowledged valve alarm')}`); }
  if (h.devicesTotal !== null && h.devicesOnline !== null && h.devicesTotal > 0 && h.devicesOnline < h.devicesTotal) {
    raise('degraded'); reasons.push(`${h.devicesTotal - h.devicesOnline} of ${h.devicesTotal} network devices not online`);
  }
  if (monitored === 0 && h.brokerConnected !== false) {
    return { level: 'unknown', label: 'No monitored assets', reasons: ['No controllers or devices are registered yet'] };
  }
  if (level === 'healthy' && reasons.length === 0) reasons.push('All monitored assets are reporting');
  const label = level === 'healthy' ? 'Healthy' : level === 'degraded' ? 'Degraded' : 'Critical';
  return { level, label, reasons };
}

// ─── Activity feed ───────────────────────────────────────────────────────────

export type Severity = 'info' | 'success' | 'warning' | 'critical';

export interface ActivityItem {
  key: string;
  kind: string;
  severity: Severity;
  deviceId: string;
  at: string;          // ISO
  title: string;
  detail: string | null;
  source: 'log' | 'live';
  /** Non-controller items (e.g. Groundwater sites): display name and link (controllers use deviceId). */
  subject?: string;
  href?: string;
}

const humanize = (code: string) => code.replace(/_/g, ' ').toLowerCase();
const isIso = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
const outputText = (ch: unknown, v: unknown): string | null =>
  typeof ch === 'string' && /^(DO[1-4]|AO[12])$/.test(ch) && typeof v === 'number'
    ? `${ch} → ${ch.startsWith('DO') ? (v === 1 ? 'ON' : 'OFF') : `${v.toFixed(2)} V`}` : null;

const LOG_ACTIONS: Record<string, { title: string; severity: Severity }> = {
  CONTROLLER_REGISTERED: { title: 'Controller registered', severity: 'info' },
  CONTROLLER_REGISTRATION_UPDATED: { title: 'Registration updated', severity: 'info' },
  CONTROLLER_CREDENTIALS_ISSUED: { title: 'MQTT credentials issued', severity: 'info' },
  CONTROLLER_CREDENTIALS_ROTATED: { title: 'MQTT credentials rotated', severity: 'info' },
  CONTROLLER_COMMAND_ISSUED: { title: 'Command sent', severity: 'info' },
  CONTROLLER_COMMAND_BLOCKED: { title: 'Command blocked', severity: 'warning' },
  CONTROLLER_ACCESS_DENIED: { title: 'Action denied', severity: 'warning' },
  CONTROLLER_MQTT_CONNECTED: { title: 'Controller connected', severity: 'success' },
  CONTROLLER_MQTT_DISCONNECTED: { title: 'Controller disconnected', severity: 'warning' },
  CONTROLLER_MQTT_SESSION_TAKEOVER: { title: 'Session replaced by a duplicate login', severity: 'warning' },
  CONTROLLER_MQTT_FLAPPING: { title: 'Unstable connection (reconnecting repeatedly)', severity: 'critical' },
  CONTROLLER_MQTT_FLAPPING_CLEARED: { title: 'Connection stable again', severity: 'success' },
  CONTROLLER_MQTT_AUTH_FAILED: { title: 'MQTT login refused', severity: 'warning' },
  CONTROLLER_ALARM_ACKNOWLEDGED: { title: 'Alarm acknowledged', severity: 'info' },
  CONTROLLER_ALARM_RESOLVED: { title: 'Alarm resolved', severity: 'success' },
  CONTROLLER_ALARM_CONFIG_CHANGED: { title: 'Alarm limits changed', severity: 'info' },
};

/** Safe mapping of one backend activity record. Returns null for anything malformed. */
export function activityFromLog(raw: unknown): ActivityItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.action !== 'string' || typeof r.deviceId !== 'string' || !isIso(r.timestamp)) return null;
  const meta = LOG_ACTIONS[r.action] ?? { title: humanize(r.action.replace(/^CONTROLLER_/, '')), severity: 'info' as Severity };
  const d = (r.details && typeof r.details === 'object' ? r.details : {}) as Record<string, unknown>;
  const parts: string[] = [];
  const out = outputText(d.channel, d.requestedValue);
  if (out) parts.push(out);
  for (const k of ['disconnectReason', 'authFailureReason', 'code', 'reason']) if (typeof d[k] === 'string') parts.push(humanize(d[k] as string));
  if (d.summary === true && d.counts && typeof d.counts === 'object') {
    const n = Object.values(d.counts as Record<string, number>).reduce((a, b) => a + (typeof b === 'number' ? b : 0), 0);
    if (n > 1) parts.push(`${n} events within 1 min`);
  }
  return {
    key: `log:${r.id}`, kind: r.action, severity: meta.severity, deviceId: r.deviceId,
    at: new Date(r.timestamp as string).toISOString(), title: meta.title, detail: parts.length ? parts.join(' · ') : null, source: 'log',
  };
}

type PresenceLike = { state: string; flapping?: boolean; lastDisconnectReason?: string | null } | null | undefined;

/** Live presence transition → activity (null when nothing meaningful changed). */
export function activityFromPresence(deviceId: string, prev: PresenceLike, next: PresenceLike, at: string): ActivityItem | null {
  if (!next || next.state === 'unavailable') return null;
  const base = { deviceId, at, source: 'live' as const };
  if (next.flapping && !prev?.flapping) return { ...base, key: `live:${deviceId}:flap:${at}`, kind: 'flapping', severity: 'critical', title: 'Unstable connection (reconnecting repeatedly)', detail: null };
  if (prev?.state === next.state) return null;
  if (next.state === 'connected') {
    const reconnect = prev?.state === 'disconnected';
    return { ...base, key: `live:${deviceId}:conn:${at}`, kind: 'connected', severity: 'success', title: reconnect ? 'Controller reconnected' : 'Controller connected', detail: null };
  }
  if (next.state === 'disconnected' && prev?.state === 'connected') {
    return { ...base, key: `live:${deviceId}:disc:${at}`, kind: 'disconnected', severity: 'warning', title: 'Controller disconnected', detail: next.lastDisconnectReason ? humanize(next.lastDisconnectReason) : null };
  }
  return null;
}

/** Live telemetry link transition → activity (offline / restored only). */
export function activityFromLink(deviceId: string, prev: LinkState | undefined, next: LinkState, at: string): ActivityItem | null {
  if (!prev || prev === next) return null;
  if (next === 'offline') return { key: `live:${deviceId}:tlost:${at}`, kind: 'telemetry_lost', severity: 'warning', deviceId, at, title: 'Telemetry lost (offline)', detail: null, source: 'live' };
  if (next === 'live' && (prev === 'offline' || prev === 'stale')) return { key: `live:${deviceId}:tback:${at}`, kind: 'telemetry_restored', severity: 'success', deviceId, at, title: 'Communication restored', detail: null, source: 'live' };
  return null;
}

const COMMAND_EVENTS: Record<string, { title: string; severity: Severity }> = {
  ACKNOWLEDGED: { title: 'Command acknowledged by controller', severity: 'info' },
  CONFIRMED: { title: 'Command confirmed by telemetry', severity: 'success' },
  REJECTED: { title: 'Command rejected by controller', severity: 'warning' },
  TIMEOUT: { title: 'Command timed out', severity: 'warning' },
  FAILED: { title: 'Command failed', severity: 'critical' },
};

/** Live command lifecycle update → activity for meaningful states only. */
export function activityFromCommand(deviceId: string, raw: unknown, at: string): ActivityItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  const meta = typeof c.status === 'string' ? COMMAND_EVENTS[c.status] : undefined;
  if (!meta || typeof c.commandId !== 'string') return null;
  return {
    key: `live:cmd:${c.commandId}:${c.status}`, kind: `command_${String(c.status).toLowerCase()}`, severity: meta.severity,
    deviceId, at, title: meta.title, detail: outputText(c.channel, c.requestedValue), source: 'live',
  };
}

/**
 * Insert newest-first, bounded. Drops exact duplicates (same key) and near-duplicates (same device
 * and kind within 5 s — e.g. a live event and its activity-log record).
 */
export function mergeActivity(list: ActivityItem[], item: ActivityItem, max = 30): ActivityItem[] {
  const t = Date.parse(item.at);
  const kindOf = (k: string) => k.replace(/^CONTROLLER_MQTT_/, '').toLowerCase();
  if (list.some((x) => x.key === item.key ||
    (x.deviceId === item.deviceId && kindOf(x.kind) === kindOf(item.kind) && Math.abs(Date.parse(x.at) - t) < 5000))) return list;
  return [item, ...list].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, max);
}

export function relativeTime(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

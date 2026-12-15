/**
 * Reports › Groundwater Monitoring — PURE helpers (no React, store or fetch). Mirrors the limits of
 * backend services/reports/groundReports.ts; the backend enforces them (and the module permission,
 * rate limit and audit). These helpers build requests and sanitise responses.
 */

export const GROUND_REPORT_MAX_DAYS = 31;
export const GROUND_DEFAULT_TZ = 'Asia/Kolkata';
export const GROUND_FORMATS = ['csv', 'xlsx', 'pdf'] as const;
export type GroundFormat = (typeof GROUND_FORMATS)[number];
export const GROUND_FORMAT_LABELS: Record<GroundFormat, string> = { csv: 'Download CSV', xlsx: 'Download Excel (.xlsx)', pdf: 'Download PDF' };

export type GroundPeriod = 'today' | '7d' | '30d' | 'custom';
export const GROUND_PERIODS: Array<{ key: GroundPeriod; label: string }> = [
  { key: 'today', label: 'Today' },
  { key: '7d', label: 'Last 7 Days' },
  { key: '30d', label: 'Last 30 Days' },
  { key: 'custom', label: 'Custom' },
];

/** Preset → { from, to } in the browser's local time ('today' starts at local midnight). */
export function groundPeriodRange(key: Exclude<GroundPeriod, 'custom'>, now: Date = new Date()): { from: Date; to: Date } {
  if (key === 'today') return { from: new Date(now.getFullYear(), now.getMonth(), now.getDate()), to: now };
  const days = key === '7d' ? 7 : 30;
  return { from: new Date(now.getTime() - days * 86_400_000), to: now };
}

/** Error text, or null when the period is valid. */
export function validateGroundRange(from: Date | null, to: Date | null): string | null {
  if (!from || !to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return 'Choose a start and end date.';
  if (from >= to) return 'The start must be before the end.';
  if (to.getTime() - from.getTime() > GROUND_REPORT_MAX_DAYS * 86_400_000) return `This report covers at most ${GROUND_REPORT_MAX_DAYS} days. Choose a shorter period.`;
  return null;
}

/** The browser's IANA time zone, or Asia/Kolkata. */
export function browserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === 'string' && /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(tz) ? tz : GROUND_DEFAULT_TZ;
  } catch {
    return GROUND_DEFAULT_TZ;
  }
}

export interface GroundReportRequest {
  topic: string;
  from: Date;
  to: Date;
  format: GroundFormat | 'json';
  tz: string;
}

/** Query string for GET /api/reports/ground-monitoring/telemetry. */
export function groundReportQuery(r: GroundReportRequest): string {
  const q = new URLSearchParams();
  q.set('topic', r.topic);
  q.set('format', r.format);
  q.set('from', r.from.toISOString());
  q.set('to', r.to.toISOString());
  q.set('tz', r.tz);
  return q.toString();
}

export interface GroundSite {
  siteTopic: string;
  siteId: string;
  /** Registered name (GroundSite.displayName); '' when unnamed. */
  displayName: string;
  lastSeenAt: string | null;
  live: boolean;
  hasHistory: boolean;
}

const TOPIC = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){1,5}$/;

/** GET /sites body → sites (malformed entries dropped). */
export function parseGroundSites(body: unknown): GroundSite[] {
  const list = body && typeof body === 'object' ? (body as { sites?: unknown }).sites : null;
  if (!Array.isArray(list)) return [];
  const out: GroundSite[] = [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const x = s as Record<string, unknown>;
    if (typeof x.siteTopic !== 'string' || !TOPIC.test(x.siteTopic) || typeof x.siteId !== 'string') continue;
    out.push({
      siteTopic: x.siteTopic,
      siteId: x.siteId.slice(0, 64),
      displayName: typeof x.displayName === 'string' ? x.displayName.trim().slice(0, 120) : '',
      lastSeenAt: typeof x.lastSeenAt === 'string' && !Number.isNaN(Date.parse(x.lastSeenAt)) ? x.lastSeenAt : null,
      live: x.live === true,
      hasHistory: x.hasHistory !== false,
    });
  }
  return out;
}

/**
 * Dropdown text: "bw3 · live" / "old-well · last seen 2026-12-12 09:10"; a registered name leads:
 * "Village Well 3 (bw3) · live".
 */
export function groundSiteLabel(s: GroundSite, format: (iso: string) => string = (iso) => new Date(iso).toLocaleString()): string {
  const name = s.displayName && s.displayName !== s.siteId ? `${s.displayName} (${s.siteId})` : s.siteId;
  if (s.live) return `${name} · live`;
  return s.lastSeenAt ? `${name} · last seen ${format(s.lastSeenAt)}` : name;
}

export interface GroundSummary {
  count: number;
  minBglM: number | null;
  maxBglM: number | null;
  avgBglM: number | null;
  minTempC: number | null;
  maxTempC: number | null;
  avgTempC: number | null;
  avgCsq: number | null;
  faultCount: number;
  firstTimestamp: string | null;
  lastTimestamp: string | null;
}

export interface GroundPreview {
  title: string;
  tz: string;
  summary: GroundSummary;
  meta: Array<[string, string]>;
  columns: Array<{ label: string; kind?: string }>;
  rows: Array<Array<string | number | null>>;
  notes: string[];
  previewLimit: number;
}

const numOrNull = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);

/** JSON preview body → GroundPreview, or null when it does not have the expected shape. */
export function parseGroundPreview(body: unknown): GroundPreview | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const s = b.summary as Record<string, unknown> | undefined;
  if (!s || typeof s !== 'object' || !Array.isArray(b.columns) || !Array.isArray(b.rows)) return null;
  return {
    title: typeof b.title === 'string' ? b.title : 'Groundwater Monitoring Report',
    tz: typeof b.tz === 'string' ? b.tz : GROUND_DEFAULT_TZ,
    summary: {
      count: numOrNull(s.count) ?? 0,
      minBglM: numOrNull(s.minBglM), maxBglM: numOrNull(s.maxBglM), avgBglM: numOrNull(s.avgBglM),
      minTempC: numOrNull(s.minTempC), maxTempC: numOrNull(s.maxTempC), avgTempC: numOrNull(s.avgTempC),
      avgCsq: numOrNull(s.avgCsq), faultCount: numOrNull(s.faultCount) ?? 0,
      firstTimestamp: strOrNull(s.firstTimestamp), lastTimestamp: strOrNull(s.lastTimestamp),
    },
    meta: Array.isArray(b.meta) ? (b.meta as unknown[]).filter((m): m is [string, string] => Array.isArray(m) && typeof m[0] === 'string' && typeof m[1] === 'string') : [],
    columns: (b.columns as unknown[]).map((c) => ({ label: String((c as { label?: unknown })?.label ?? ''), kind: strOrNull((c as { kind?: unknown })?.kind) ?? undefined })),
    rows: (b.rows as unknown[]).filter(Array.isArray).map((r) => (r as unknown[]).map((v) => (typeof v === 'number' || typeof v === 'string' ? v : null))),
    notes: Array.isArray(b.notes) ? (b.notes as unknown[]).filter((n): n is string => typeof n === 'string') : [],
    previewLimit: numOrNull(b.previewLimit) ?? 100,
  };
}

/** KPI cards shown above the preview table. */
export function groundKpis(s: GroundSummary): Array<{ key: string; label: string; value: string; tone: 'neutral' | 'warn' }> {
  const m = (v: number | null, d: number, unit: string) => (v === null ? '—' : `${v.toFixed(d)} ${unit}`);
  return [
    { key: 'min', label: 'Min BGL', value: m(s.minBglM, 3, 'm'), tone: 'neutral' },
    { key: 'max', label: 'Max BGL', value: m(s.maxBglM, 3, 'm'), tone: 'neutral' },
    { key: 'avg', label: 'Avg BGL', value: m(s.avgBglM, 3, 'm'), tone: 'neutral' },
    { key: 'temp', label: 'Avg Temp', value: m(s.avgTempC, 2, '°C'), tone: 'neutral' },
    { key: 'count', label: 'Total Readings', value: s.count.toLocaleString('en-US'), tone: 'neutral' },
    { key: 'faults', label: 'Faults', value: s.faultCount.toLocaleString('en-US'), tone: s.faultCount > 0 ? 'warn' : 'neutral' },
  ];
}

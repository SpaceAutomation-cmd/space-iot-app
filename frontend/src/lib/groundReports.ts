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

// ─── Report time zone ─────────────────────────────────────────────────────────

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();
function zoneFormatter(tz: string): Intl.DateTimeFormat {
  let f = zoneFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    if (zoneFormatters.size >= 16) zoneFormatters.clear();
    zoneFormatters.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of `d` in `tz` (an unknown zone falls back to Asia/Kolkata). */
function zoneParts(d: Date, tz: string): { y: number; m: number; d: number; h: number; mi: number; s: number } {
  let parts: Intl.DateTimeFormatPart[];
  try { parts = zoneFormatter(tz).formatToParts(d); } catch { parts = zoneFormatter(GROUND_DEFAULT_TZ).formatToParts(d); }
  const p: Record<string, number> = {};
  for (const x of parts) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year, m: p.month, d: p.day, h: p.hour === 24 ? 0 : p.hour, mi: p.minute, s: p.second };
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * Report time, the same as the backend's exports: "22/12/2026 08.56.00" (DD/MM/YYYY HH.MM.SS,
 * 24-hour) in `tz`; '' for a missing / invalid date.
 */
export function formatGroundTime(value: string | number | Date | null | undefined, tz: string = GROUND_DEFAULT_TZ): string {
  if (value === null || value === undefined || value === '') return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const p = zoneParts(d, tz);
  return `${pad2(p.d)}/${pad2(p.m)}/${p.y} ${pad2(p.h)}.${pad2(p.mi)}.${pad2(p.s)}`;
}

/** The instant a calendar day (y, m 1-12, d; out-of-range days roll over) starts at 00.00.00 in `tz`. */
export function zonedDayStart(y: number, m: number, d: number, tz: string = GROUND_DEFAULT_TZ): Date {
  const wall = Date.UTC(y, m - 1, d);
  // Offset of the zone near that wall time, refined once for zones whose offset changes that day.
  let t = wall;
  for (let i = 0; i < 2; i++) {
    const p = zoneParts(new Date(t), tz);
    const offset = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(t / 1000) * 1000;
    t = wall - offset;
  }
  return new Date(t);
}

/** "2026-12-22": the calendar day of `d` in `tz` (the value of an <input type="date">). */
export function zonedDayInput(d: Date, tz: string = GROUND_DEFAULT_TZ): string {
  const p = zoneParts(d, tz);
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
}

/**
 * Preset → { from, to } in the REPORT time zone (the zone the report prints its times in), so the
 * period's first row is exactly 00.00.00 of a day there:
 *   Today        today 00.00.00 → now
 *   Last 7 Days  00.00.00 six days ago → now (7 calendar days, today included)
 *   Last 30 Days 00.00.00 29 days ago → now (30 calendar days, today included)
 */
export function groundPeriodRange(key: Exclude<GroundPeriod, 'custom'>, now: Date = new Date(), tz: string = GROUND_DEFAULT_TZ): { from: Date; to: Date } {
  const days = key === 'today' ? 1 : key === '7d' ? 7 : 30;
  const p = zoneParts(now, tz);
  return { from: zonedDayStart(p.y, p.m, p.d - (days - 1), tz), to: now };
}

/**
 * Custom range from two <input type="date"> values ("YYYY-MM-DD"), both days included in full:
 * from 00.00.00.000 of the first day to 23.59.59.999 of the last day, in the report time zone.
 * null for a missing / malformed day.
 */
export function groundCustomRange(fromDay: string, toDay: string, tz: string = GROUND_DEFAULT_TZ): { from: Date | null; to: Date | null } {
  const day = (v: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (!m) return null;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const check = new Date(Date.UTC(y, mo - 1, d));
    return check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d ? { y, mo, d } : null;
  };
  const a = day(fromDay);
  const b = day(toDay);
  return {
    from: a ? zonedDayStart(a.y, a.mo, a.d, tz) : null,
    to: b ? new Date(zonedDayStart(b.y, b.mo, b.d + 1, tz).getTime() - 1) : null,
  };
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
  /** JSON preview only: 1-based page and rows per page (GROUND_PAGE_SIZES). */
  page?: number;
  pageSize?: number;
}

/** Preview page sizes offered (the backend accepts 1..500). */
export const GROUND_PAGE_SIZES = [100, 250, 500] as const;
export const GROUND_DEFAULT_PAGE_SIZE = 100;

/** Query string for GET /api/reports/ground-monitoring/telemetry. */
export function groundReportQuery(r: GroundReportRequest): string {
  const q = new URLSearchParams();
  q.set('topic', r.topic);
  q.set('format', r.format);
  q.set('from', r.from.toISOString());
  q.set('to', r.to.toISOString());
  q.set('tz', r.tz);
  if (r.format === 'json') {
    if (r.page !== undefined && Number.isSafeInteger(r.page) && r.page >= 1) q.set('page', String(r.page));
    if (r.pageSize !== undefined && Number.isSafeInteger(r.pageSize) && r.pageSize >= 1) q.set('pageSize', String(Math.min(500, r.pageSize)));
  }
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
export function groundSiteLabel(s: GroundSite, format: (iso: string) => string = (iso) => formatGroundTime(iso)): string {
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
  /** The exact period the server reported on (ISO); downloads reuse it so they match the preview. */
  from: string | null;
  to: string | null;
  pagination: GroundPagination;
  /** Rows each download lists before it is downsampled; null when the server did not say. */
  exportLimits: Record<GroundFormat, number> | null;
}

export interface GroundPagination {
  page: number;
  pageSize: number;
  totalRows: number;
  totalPages: number;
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
    previewLimit: numOrNull(b.previewLimit) ?? GROUND_DEFAULT_PAGE_SIZE,
    from: strOrNull(b.from),
    to: strOrNull(b.to),
    pagination: parsePagination(b.pagination, numOrNull(s.count) ?? 0, (b.rows as unknown[]).length),
    exportLimits: parseExportLimits(b.exportLimits),
  };
}

const posInt = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

/** Pagination block; an older server without one is a single page of the rows it sent. */
function parsePagination(raw: unknown, count: number, rows: number): GroundPagination {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const totalRows = posInt(p.totalRows) ?? count;
  const pageSize = Math.max(1, posInt(p.pageSize) ?? Math.max(rows, GROUND_DEFAULT_PAGE_SIZE));
  const totalPages = Math.max(1, posInt(p.totalPages) ?? Math.ceil(totalRows / pageSize));
  const page = Math.min(totalPages, Math.max(1, posInt(p.page) ?? 1));
  return { page, pageSize, totalRows, totalPages };
}

function parseExportLimits(raw: unknown): Record<GroundFormat, number> | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const out = {} as Record<GroundFormat, number>;
  for (const f of GROUND_FORMATS) {
    const v = posInt(r[f]);
    if (v === null || v === 0) return null;
    out[f] = v;
  }
  return out;
}

/**
 * Pager text and button state: "Showing 101–200 of 1,441 readings", "Page 2 of 15". An empty
 * period is "No readings" on page 1 of 1.
 */
export function groundPagerState(p: GroundPagination, rowsOnPage: number) {
  const first = p.totalRows === 0 || rowsOnPage === 0 ? 0 : (p.page - 1) * p.pageSize + 1;
  const last = first === 0 ? 0 : first + rowsOnPage - 1;
  const n = (v: number) => v.toLocaleString('en-US');
  return {
    showing: p.totalRows === 0 ? 'No readings' : `Showing ${n(first)}–${n(last)} of ${n(p.totalRows)} reading${p.totalRows === 1 ? '' : 's'}`,
    pageLabel: `Page ${n(p.page)} of ${n(p.totalPages)}`,
    first, last,
    canPrev: p.page > 1,
    canNext: p.page < p.totalPages,
  };
}

/**
 * What each download will contain for this preview's period: "all N readings", or the downsampled
 * share when the period has more readings than that file lists.
 */
export function groundExportCoverage(totalRows: number, limits: Record<GroundFormat, number> | null): Array<{ format: GroundFormat; complete: boolean; text: string }> {
  const n = (v: number) => v.toLocaleString('en-US');
  const name: Record<GroundFormat, string> = { csv: 'CSV', xlsx: 'Excel', pdf: 'PDF' };
  return GROUND_FORMATS.map((format) => {
    const limit = limits?.[format] ?? null;
    if (limit === null || totalRows <= limit) {
      return { format, complete: true, text: `${name[format]}: all ${n(totalRows)} reading${totalRows === 1 ? '' : 's'}` };
    }
    const stride = Math.ceil(totalRows / limit);
    return { format, complete: false, text: `${name[format]}: 1 of every ${n(stride)} readings (up to ${n(limit)} rows)` };
  });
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

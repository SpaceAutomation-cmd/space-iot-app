/**
 * Groundwater Monitoring reports (Reports › Groundwater Monitoring): GLT500T history from the
 * permanent historian (models/GroundTelemetry.ts), one site per report.
 *
 * - Period: at most GROUND_REPORT_MAX_DAYS (31) days; default the last 24 hours.
 * - Times are shown as DD/MM/YYYY HH.MM.SS (24-hour) in an IANA time zone (default Asia/Kolkata):
 *   table rows, Period, Generated and First / last reading, in the JSON preview and every file.
 * - Summary statistics always cover EVERY stored reading in the period.
 * - JSON preview: server-side pages (page, pageSize <= 500, default 100) over EVERY reading in the
 *   period, oldest first, with totalRows / totalPages.
 * - CSV / Excel list every reading of the period (up to GROUND_EXPORT_MAX_ROWS, which a 31-day
 *   period at the normal once-a-minute history rate stays well under). PDF lists up to
 *   GROUND_PDF_MAX_ROWS (rendering is ~0.15 ms and ~8 KB of heap per row). A period with more
 *   readings than a file's cap is DOWNSAMPLED evenly (every k-th reading, the last one always
 *   kept), and the file says so in its notes.
 * - A period holding more than GROUND_MAX_SCAN readings is refused (choose a shorter period).
 * - Memory stays bounded (audit M8): the summary is ONE MongoDB $match + $group aggregation plus an
 *   index-backed fault count, and rows are read with a field projection + lean(), either a capped
 *   find (fits the cap) or a streamed cursor keeping every k-th reading. Full documents are never
 *   loaded into an array.
 */
import { GroundTelemetry, IGroundTelemetry } from '../../models/GroundTelemetry';
import { Cell, ReportColumn, ReportTable, utcOffsetLabel } from './reportTable';

export const GROUND_REPORT_MAX_DAYS = 31;
export const GROUND_REPORT_DEFAULT_MS = 24 * 3_600_000;
export const GROUND_MAX_SCAN = 250_000;
/** Default preview page size; a page holds at most GROUND_PREVIEW_MAX_PAGE_SIZE readings. */
export const GROUND_PREVIEW_ROWS = 100;
export const GROUND_PREVIEW_MAX_PAGE_SIZE = 500;
/** CSV / Excel: every reading of a 31-day period (31 × 1,440 = 44,640 at one a minute, plus event saves). */
export const GROUND_EXPORT_MAX_ROWS = 100_000;
/** PDF: about 350 A4 pages; covers Today and Last 7 Days at the normal history rate. */
export const GROUND_PDF_MAX_ROWS = 12_000;
export const DEFAULT_REPORT_TZ = 'Asia/Kolkata';
export const GROUND_ROW_LIMITS = { csv: GROUND_EXPORT_MAX_ROWS, xlsx: GROUND_EXPORT_MAX_ROWS, pdf: GROUND_PDF_MAX_ROWS, json: GROUND_PREVIEW_ROWS } as const;
export type GroundReportFormat = keyof typeof GROUND_ROW_LIMITS;
export const GROUND_REPORT_FORMATS = Object.keys(GROUND_ROW_LIMITS) as GroundReportFormat[];

export const GROUND_COLUMNS: ReportColumn[] = [
  { label: 'Timestamp' },
  { label: 'Site ID' },
  { label: 'Water Level (m BGL)', kind: 'number', short: 'Water Level (m BGL)' },
  { label: 'Water Column Depth (m)', kind: 'number', short: 'Water Depth (m)' },
  { label: 'Temperature (°C)', kind: 'number', short: 'Temp (°C)' },
  { label: 'Level Voltage (V)', kind: 'number', short: 'Level Volt (V)' },
  { label: 'Temp Voltage (V)', kind: 'number', short: 'Temp Volt (V)' },
  { label: 'Wire Length (m)', kind: 'number', short: 'Wire (m)' },
  { label: 'Correction (m)', kind: 'number', short: 'Corr. (m)' },
  { label: 'Signal (CSQ)', kind: 'number', short: 'Signal (CSQ)' },
  { label: 'Level Status' },
  { label: 'Temp Status' },
  { label: 'Firmware' },
];

// ─── Site topics ──────────────────────────────────────────────────────────────

/** A stored site topic: 2–6 segments of letters, digits, '.', '_', '-' (no '.' / '..' segments, no wildcards). */
const SITE_TOPIC_REGEX = /^(?!(?:.*\/)?\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){1,5}$/;
export function parseReportTopic(raw: unknown): { siteTopic: string; siteId: string } | null {
  if (typeof raw !== 'string') return null;
  const siteTopic = raw.trim();
  if (siteTopic.length > 200 || !SITE_TOPIC_REGEX.test(siteTopic)) return null;
  const siteId = siteTopic.slice(siteTopic.lastIndexOf('/') + 1);
  return siteId.length <= 64 ? { siteTopic, siteId } : null;
}

// ─── Time zone ────────────────────────────────────────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    if (formatters.size >= 64) formatters.clear();
    formatters.set(tz, f);
  }
  return f;
}

/**
 * The zone as given when it is a known IANA zone, else null. Not canonicalised: ICU would turn
 * Asia/Kolkata into the legacy Asia/Calcutta.
 */
export function validTimeZone(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 64 || !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(raw)) return null;
  try {
    formatter(raw);
    return raw;
  } catch {
    return null;
  }
}

function zonedParts(d: Date, tz: string) {
  const p: Record<string, string> = {};
  for (const part of formatter(tz).formatToParts(d)) p[part.type] = part.value;
  return p;
}

/** ICU can print midnight as "24" in some builds; a 24-hour report clock reads 00. */
const hour24 = (h: string) => (h === '24' ? '00' : h);

/**
 * Report time: "22/12/2026 08.56.00" (DD/MM/YYYY HH.MM.SS, 24-hour) in the zone; '' for a missing
 * / invalid date.
 */
export function zonedTime(value: unknown, tz: string): string {
  if (value === null || value === undefined || value === '') return '';
  const d = new Date(value as string);
  if (!Number.isFinite(d.getTime())) return '';
  const p = zonedParts(d, tz);
  return `${p.day}/${p.month}/${p.year} ${hour24(p.hour)}.${p.minute}.${p.second}`;
}

/** File name stamp "20261222_0856" (sortable; independent of the display format). */
export function zonedFileStamp(value: Date, tz: string): string {
  const p = zonedParts(value, tz);
  return `${p.year}${p.month}${p.day}_${hour24(p.hour)}${p.minute}`;
}

/** "UTC+05:30": the zone's offset at that instant. */
export function zoneOffsetLabel(d: Date, tz: string): string {
  const p = zonedParts(d, tz);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(hour24(p.hour)), Number(p.minute), Number(p.second));
  return utcOffsetLabel(Math.round((asUtc - Math.floor(d.getTime() / 1000) * 1000) / 60_000));
}

// ─── Summary ──────────────────────────────────────────────────────────────────

/** Same rule as the live dashboard: a reported status other than ok / valid / normal / good is a fault. */
export const isFaultStatus = (s: unknown): boolean => typeof s === 'string' && s.trim() !== '' && !/^(ok|valid|normal|good)$/i.test(s.trim());

export interface GroundSummary {
  count: number;
  minBglM: number | null;
  maxBglM: number | null;
  avgBglM: number | null;
  minTempC: number | null;
  maxTempC: number | null;
  avgTempC: number | null;
  avgCsq: number | null;
  /** Readings whose level or temperature status was a fault. */
  faultCount: number;
  firstTimestamp: string | null;
  lastTimestamp: string | null;
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function summarizeGround(docs: readonly IGroundTelemetry[]): GroundSummary {
  const stat = (key: keyof IGroundTelemetry, digits: number) => {
    let n = 0; let sum = 0; let min = Infinity; let max = -Infinity;
    for (const d of docs) {
      const v = d[key];
      if (!num(v)) continue;
      n++; sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return n ? { min: round(min, digits), max: round(max, digits), avg: round(sum / n, digits) } : { min: null, max: null, avg: null };
  };
  const bgl = stat('waterLevelBglM', 3);
  const temp = stat('temperatureC', 2);
  const csq = stat('signalCsq', 1);
  let first: number | null = null;
  let last: number | null = null;
  for (const d of docs) {
    const t = new Date(d.timestamp).getTime();
    if (!Number.isFinite(t)) continue;
    if (first === null || t < first) first = t;
    if (last === null || t > last) last = t;
  }
  return {
    count: docs.length,
    minBglM: bgl.min, maxBglM: bgl.max, avgBglM: bgl.avg,
    minTempC: temp.min, maxTempC: temp.max, avgTempC: temp.avg,
    avgCsq: csq.avg,
    faultCount: docs.filter((d) => isFaultStatus(d.levelStatus) || isFaultStatus(d.temperatureStatus)).length,
    firstTimestamp: first === null ? null : new Date(first).toISOString(),
    lastTimestamp: last === null ? null : new Date(last).toISOString(),
  };
}

/** Evenly spaced subset of at most `limit` items (every k-th, the last item always kept). */
export function downsample<T>(items: readonly T[], limit: number): { items: T[]; stride: number } {
  if (items.length <= limit) return { items: [...items], stride: 1 };
  const stride = Math.ceil(items.length / limit);
  const out: T[] = [];
  for (let i = 0; i < items.length; i += stride) out.push(items[i]);
  if (out[out.length - 1] !== items[items.length - 1]) {
    if (out.length >= limit) out[out.length - 1] = items[items.length - 1];
    else out.push(items[items.length - 1]);
  }
  return { items: out, stride };
}

// ─── Report ───────────────────────────────────────────────────────────────────

export class GroundReportError extends Error {
  constructor(public code: 'TOO_MANY_READINGS', message: string) { super(message); }
}

export interface GroundReportRequest {
  siteTopic: string;
  siteId: string;
  from: Date;
  to: Date;
  tz: string;
  format: GroundReportFormat;
  /** JSON preview only: 1-based page (clamped to the last page) and rows per page (1..500, default 100). */
  page?: number;
  pageSize?: number;
  now?: Date;
}

export interface GroundPagination {
  page: number;
  pageSize: number;
  /** Every reading in the period (the same set the summary covers). */
  totalRows: number;
  /** At least 1 (an empty period is one empty page). */
  totalPages: number;
}

export interface GroundReport {
  table: ReportTable;
  summary: GroundSummary;
  /** Readings in the period. */
  total: number;
  /** Every k-th reading is listed (1 = all, up to the row limit). */
  stride: number;
  /** JSON preview only. */
  pagination?: GroundPagination;
}

/** Page numbers for `total` readings: page clamped to 1..totalPages, pageSize to 1..500. */
export function groundPagination(total: number, page: unknown, pageSize: unknown): GroundPagination {
  const int = (v: unknown, dflt: number) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 ? v : dflt);
  const size = Math.min(GROUND_PREVIEW_MAX_PAGE_SIZE, int(pageSize, GROUND_PREVIEW_ROWS));
  const totalPages = Math.max(1, Math.ceil(total / size));
  return { page: Math.min(int(page, 1), totalPages), pageSize: size, totalRows: total, totalPages };
}

const fixed = (v: number | null, digits: number, unit = '') => (v === null ? '—' : `${v.toFixed(digits)}${unit}`);

function row(d: IGroundTelemetry, tz: string): Cell[] {
  const n = (v: unknown): number | null => (num(v) ? v : null);
  const s = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  return [
    zonedTime(d.timestamp, tz), d.siteId, n(d.waterLevelBglM), n(d.depthM), n(d.temperatureC), n(d.levelVoltageV), n(d.temperatureVoltageV),
    n(d.wireLengthM), n(d.correctionM), n(d.signalCsq), s(d.levelStatus), s(d.temperatureStatus), s(d.fw),
  ];
}

/** Only the fields a report row needs (audit M8). */
export const GROUND_ROW_PROJECTION = {
  _id: 0, timestamp: 1, siteId: 1, waterLevelBglM: 1, depthM: 1, temperatureC: 1, levelVoltageV: 1,
  temperatureVoltageV: 1, wireLengthM: 1, correctionM: 1, signalCsq: 1, levelStatus: 1, temperatureStatus: 1, fw: 1,
} as const;

/**
 * isFaultStatus as a MongoDB query: a string with a non-space character that is not (trimmed,
 * case-insensitive) ok / valid / normal / good. $regex never matches non-strings or missing fields.
 */
const FAULT_STATUS_QUERY = { $regex: '^(?!\\s*(?:ok|valid|normal|good)\\s*$)\\s*\\S', $options: 'i' };

type GroundFilter = { siteTopic: string; timestamp: { $gte: Date; $lte: Date } };

/** Summary of every reading in the period, computed in MongoDB (one $group + one indexed count). */
export async function aggregateGroundSummary(filter: GroundFilter): Promise<GroundSummary> {
  const [g] = await GroundTelemetry.aggregate([
    { $match: filter },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        minBglM: { $min: '$waterLevelBglM' }, maxBglM: { $max: '$waterLevelBglM' }, avgBglM: { $avg: '$waterLevelBglM' },
        minTempC: { $min: '$temperatureC' }, maxTempC: { $max: '$temperatureC' }, avgTempC: { $avg: '$temperatureC' },
        avgCsq: { $avg: '$signalCsq' },
        first: { $min: '$timestamp' }, last: { $max: '$timestamp' },
      },
    },
  ]);
  if (!g || !g.count) {
    return {
      count: 0, minBglM: null, maxBglM: null, avgBglM: null, minTempC: null, maxTempC: null, avgTempC: null,
      avgCsq: null, faultCount: 0, firstTimestamp: null, lastTimestamp: null,
    };
  }
  const faultCount = await GroundTelemetry.countDocuments({
    ...filter,
    $or: [{ levelStatus: FAULT_STATUS_QUERY }, { temperatureStatus: FAULT_STATUS_QUERY }],
  });
  const r = (v: unknown, d: number): number | null => (num(v) ? round(v, d) : null);
  const iso = (v: unknown): string | null => {
    const t = v instanceof Date || typeof v === 'string' ? new Date(v).getTime() : NaN;
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  };
  return {
    count: Number(g.count),
    minBglM: r(g.minBglM, 3), maxBglM: r(g.maxBglM, 3), avgBglM: r(g.avgBglM, 3),
    minTempC: r(g.minTempC, 2), maxTempC: r(g.maxTempC, 2), avgTempC: r(g.avgTempC, 2),
    avgCsq: r(g.avgCsq, 1),
    faultCount,
    firstTimestamp: iso(g.first),
    lastTimestamp: iso(g.last),
  };
}

/**
 * Stream rows and keep the same subset downsample() would (every k-th, the last always kept) for
 * a period of `count` readings, holding at most `limit` rows in memory.
 */
export async function streamDownsample<T>(source: AsyncIterable<T>, count: number, limit: number): Promise<{ items: T[]; stride: number }> {
  const stride = count <= limit ? 1 : Math.ceil(count / limit);
  const out: T[] = [];
  let i = 0;
  let last: T | undefined;
  let lastKept = false;
  for await (const item of source) {
    last = item;
    lastKept = i % stride === 0 && out.length < limit;
    if (lastKept) out.push(item);
    i++;
  }
  if (last !== undefined && !lastKept) {
    if (out.length >= limit) out[out.length - 1] = last;
    else out.push(last);
  }
  return { items: out, stride };
}

export async function buildGroundReport(r: GroundReportRequest): Promise<GroundReport> {
  const filter: GroundFilter = { siteTopic: r.siteTopic, timestamp: { $gte: r.from, $lte: r.to } };
  const total = await GroundTelemetry.countDocuments(filter);
  if (total > GROUND_MAX_SCAN) {
    throw new GroundReportError('TOO_MANY_READINGS',
      `This period holds ${total.toLocaleString('en-US')} readings (more than ${GROUND_MAX_SCAN.toLocaleString('en-US')}). Choose a shorter period.`);
  }
  const summary = await aggregateGroundSummary(filter);
  const limit = GROUND_ROW_LIMITS[r.format];
  // Oldest first. The index { siteTopic, timestamp } orders equal timestamps the same way on every
  // query, so consecutive preview pages neither repeat nor skip a reading.
  const rowsQuery = () => GroundTelemetry.find(filter).sort({ timestamp: 1 }).select(GROUND_ROW_PROJECTION).lean();
  // The JSON preview pages through EVERY reading; files are downsampled only above their cap.
  let listed: { items: IGroundTelemetry[]; stride: number };
  let pagination: GroundPagination | undefined;
  if (r.format === 'json') {
    pagination = groundPagination(total, r.page, r.pageSize);
    const skip = (pagination.page - 1) * pagination.pageSize;
    listed = { items: await rowsQuery().skip(skip).limit(pagination.pageSize) as unknown as IGroundTelemetry[], stride: 1 };
  } else if (total <= limit) {
    listed = { items: await rowsQuery().limit(limit) as unknown as IGroundTelemetry[], stride: 1 };
  } else {
    const cursor = rowsQuery().cursor({ batchSize: 1000 }) as unknown as AsyncIterable<IGroundTelemetry>;
    listed = await streamDownsample(cursor, total, limit);
  }

  const now = r.now ?? new Date();
  const zone = `${r.tz} (${zoneOffsetLabel(r.to, r.tz)})`;
  const meta: Array<[string, string]> = [
    ['Site', r.siteId],
    ['Site topic', r.siteTopic],
    ['Period', `${zonedTime(r.from, r.tz)} to ${zonedTime(r.to, r.tz)}`],
    ['Time zone', zone],
    ['Generated', zonedTime(now, r.tz)],
    ['Readings', summary.count.toLocaleString('en-US')],
    ['Water level min / max / avg', summary.minBglM !== null
      ? `${fixed(summary.minBglM, 3)} / ${fixed(summary.maxBglM, 3)} / ${fixed(summary.avgBglM, 3)} m BGL` : '—'],
    ['Temperature min / max / avg', summary.minTempC !== null
      ? `${fixed(summary.minTempC, 2)} / ${fixed(summary.maxTempC, 2)} / ${fixed(summary.avgTempC, 2)} °C` : '—'],
    ['Average signal (CSQ)', fixed(summary.avgCsq, 1)],
    ['Fault readings', String(summary.faultCount)],
    ['First / last reading', summary.firstTimestamp ? `${zonedTime(summary.firstTimestamp, r.tz)} / ${zonedTime(summary.lastTimestamp, r.tz)}` : '—'],
  ];
  const notes: string[] = [];
  if (!total) notes.push('No readings were stored for this site in the selected period.');
  if (listed.stride > 1) {
    notes.push(`Downsampled: 1 of every ${listed.stride} readings is listed `
      + `(${listed.items.length.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}; limit ${limit.toLocaleString('en-US')} rows). `
      + 'The summary uses every reading. Choose a shorter period to list them all.');
  }
  notes.push('History is stored about once per minute per site, and at once on a sensor status change, a calibration change (cal_count) or a water-level move of 0.05 m or more.');
  notes.push('A fault reading has a level or temperature status other than OK / VALID / NORMAL / GOOD. Times are when the server received the reading.');

  const stamp = zonedFileStamp(now, r.tz);
  return {
    table: {
      title: 'Groundwater Monitoring Report',
      filename: `groundwater-${r.siteId}_${stamp}`,
      meta,
      columns: GROUND_COLUMNS,
      rows: listed.items.map((d) => row(d, r.tz)),
      notes,
    },
    summary,
    total,
    stride: listed.stride,
    ...(pagination ? { pagination } : {}),
  };
}

/** Sites with stored history: newest reading per site (index-backed $sort + $group/$first). */
export async function historianSites(): Promise<Array<{ siteTopic: string; siteId: string; lastSeenAt: Date }>> {
  const rows = await GroundTelemetry.aggregate([
    { $sort: { siteTopic: 1, timestamp: -1 } },
    { $group: { _id: '$siteTopic', siteId: { $first: '$siteId' }, lastSeenAt: { $first: '$timestamp' } } },
    { $limit: 2000 },
  ]);
  return rows.map((x: any) => ({ siteTopic: String(x._id), siteId: String(x.siteId), lastSeenAt: new Date(x.lastSeenAt) }));
}

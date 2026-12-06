/**
 * Report table model and the CSV / Excel renderers (Phase 2C). PDF lives in pdfWriter.ts.
 *
 * A report is one table (columns + rows) plus metadata (filters, time zone, generated at) and
 * notes (channel legend, truncation). Renderers never evaluate content:
 *   - CSV: UTF-8 with BOM, CRLF; text that a spreadsheet could run as a formula (=, +, -, @, tab,
 *     CR at the start) is prefixed with an apostrophe (CSV/formula injection guard);
 *   - Excel: cells are written as typed values (numbers stay numbers, text is never a formula);
 *     a second sheet "Info" carries the metadata and notes.
 */
import XLSX from 'xlsx';

export type Cell = string | number | null;
export interface ReportColumn { label: string; kind?: 'text' | 'number' }
export interface ReportTable {
  title: string;
  /** File name without extension, e.g. "controller-telemetry_2026-12-05_0800". */
  filename: string;
  meta: Array<[string, string]>;
  columns: ReportColumn[];
  rows: Cell[][];
  notes: string[];
}

// ─── Time ─────────────────────────────────────────────────────────────────────

/** "UTC+05:30" for an offset in minutes EAST of UTC. */
export function utcOffsetLabel(offsetMin: number): string {
  const sign = offsetMin < 0 ? '-' : '+';
  const a = Math.abs(offsetMin);
  return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

/** "2026-12-05 13:30:00" in the given offset; '' for a missing / invalid date. */
export function formatTime(value: unknown, offsetMin: number): string {
  if (value === null || value === undefined || value === '') return '';
  const t = new Date(value as string).getTime();
  if (!Number.isFinite(t)) return '';
  const d = new Date(t + offsetMin * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

export function fileStamp(at: Date, offsetMin: number): string {
  return formatTime(at, offsetMin).replace(/[-:]/g, '').replace(' ', '_').slice(0, 13);   // 20261205_1330
}

// ─── CSV ──────────────────────────────────────────────────────────────────────

const FORMULA_START = /^[=+\-@\t\r]/;

/** One CSV field. Numbers as-is; text quoted when needed and neutralised if it looks like a formula. */
export function csvField(v: Cell): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let s = String(v);
  if (FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(t: ReportTable): Buffer {
  const lines = [t.columns.map((c) => csvField(c.label)).join(','), ...t.rows.map((r) => r.map(csvField).join(','))];
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8')]);
}

// ─── Excel (.xlsx) ────────────────────────────────────────────────────────────

const sheetSafe = (s: string) => s.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Report';

export function toXlsx(t: ReportTable): Buffer {
  const header = t.columns.map((c) => c.label);
  const data = t.rows.map((r) => r.map((v) => (v === null ? null : typeof v === 'number' && !Number.isFinite(v) ? null : v)));
  const ws = XLSX.utils.aoa_to_sheet([header, ...data]);
  // Every text cell is a plain string cell (never a formula), whatever it starts with.
  for (const key of Object.keys(ws)) {
    const cell = (ws as Record<string, any>)[key];
    if (key.startsWith('!') || !cell || typeof cell !== 'object') continue;
    if (cell.t === 's') delete cell.f;
  }
  ws['!cols'] = t.columns.map((c, i) => {
    const longest = Math.max(c.label.length, ...t.rows.slice(0, 500).map((r) => String(r[i] ?? '').length));
    return { wch: Math.min(48, Math.max(8, longest + 2)) };
  });
  if (t.rows.length) ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: t.rows.length, c: Math.max(0, t.columns.length - 1) } }) };

  const info = XLSX.utils.aoa_to_sheet([
    ['Report', t.title], ...t.meta.map(([k, v]) => [k, v]), [], ...(t.notes.length ? [['Notes'], ...t.notes.map((n) => [n])] : []),
  ]);
  info['!cols'] = [{ wch: 22 }, { wch: 90 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetSafe(t.title));
  XLSX.utils.book_append_sheet(wb, info, 'Info');
  wb.Props = { Title: t.title, Author: 'SpaceIoT', CreatedDate: new Date() };
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;
}

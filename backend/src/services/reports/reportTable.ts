/**
 * Report table model and the CSV / Excel renderers (Phase 2C). PDF lives in pdfWriter.ts.
 *
 * A report is one table (columns + rows) plus metadata (filters, time zone, generated at) and
 * notes (channel legend, truncation). Renderers never evaluate content:
 *   - CSV: UTF-8 with BOM, CRLF; text that a spreadsheet could run as a formula (=, +, -, @, tab,
 *     CR at the start) is prefixed with an apostrophe (CSV/formula injection guard);
 *   - Excel (ExcelJS, audit DEP-01: replaced the unmaintained `xlsx` package): cells are written as
 *     typed values (numbers stay numbers, text is never a formula); a second sheet "Info" carries
 *     the metadata and notes.
 */
import ExcelJS from 'exceljs';

export type Cell = string | number | null;
export interface ReportColumn {
  label: string;
  kind?: 'text' | 'number';
  /** PDF only: a shorter header, wrapped to two lines ("Water Level (m BGL)"). CSV / Excel keep `label`. */
  short?: string;
}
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

/** A worksheet name Excel accepts: no \\ / ? * [ ] :, no leading/trailing apostrophe, 1–31 chars. */
export const sheetSafe = (s: string): string => {
  const name = s.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31).replace(/^'+|'+$/g, '');
  return name.trim() && !['history', 'info'].includes(name.trim().toLowerCase()) ? name : 'Report';
};

/** A cell value ExcelJS stores as data: strings stay strings (a leading "=" is text, never a formula). */
const xlsxValue = (v: Cell): string | number | null =>
  v === null || v === undefined ? null : typeof v === 'number' ? (Number.isFinite(v) ? v : null) : String(v);

async function toBuffer(wb: ExcelJS.Workbook): Promise<Buffer> {
  const out = await wb.xlsx.writeBuffer({ zip: { compression: 'DEFLATE' } } as any);
  return Buffer.from(out as ArrayBuffer);
}

export interface XlsxOptions {
  /**
   * Also print the title and the metadata (site, period, summary) above the table on the data sheet,
   * freezing the column header row. The Info sheet is written either way. Default false (the
   * 4G controller exports keep a plain table starting at row 1).
   */
  headerBlock?: boolean;
}

export async function toXlsx(t: ReportTable, opts: XlsxOptions = {}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.title = t.title;
  wb.creator = 'SpaceIoT';
  wb.created = new Date();

  const ws = wb.addWorksheet(sheetSafe(t.title));
  let headerRow = 1;
  if (opts.headerBlock) {
    ws.addRow([t.title]).font = { bold: true, size: 13 };
    for (const [k, v] of t.meta) ws.addRow([k, v]).getCell(1).font = { bold: true };
    ws.addRow([]);
    headerRow = t.meta.length + 3;
  }
  const labels = ws.addRow(t.columns.map((c) => c.label));
  if (opts.headerBlock) {
    labels.font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: headerRow }];
  }
  for (const r of t.rows) ws.addRow(r.map(xlsxValue));
  ws.columns.forEach((col, i) => {
    const c = t.columns[i];
    if (!c) return;
    const longest = Math.max(c.label.length, ...t.rows.slice(0, 500).map((r) => String(r[i] ?? '').length));
    col.width = Math.min(48, Math.max(8, longest + 2));
  });
  if (t.rows.length) ws.autoFilter = { from: { row: headerRow, column: 1 }, to: { row: headerRow + t.rows.length, column: Math.max(1, t.columns.length) } };

  const info = wb.addWorksheet('Info');
  info.addRow(['Report', t.title]);
  for (const [k, v] of t.meta) info.addRow([k, v]);
  info.addRow([]);
  if (t.notes.length) {
    info.addRow(['Notes']);
    for (const n of t.notes) info.addRow([n]);
  }
  info.getColumn(1).width = 22;
  info.getColumn(2).width = 90;

  return toBuffer(wb);
}

/**
 * One-sheet workbook: a header row, then each object's values in header order (missing → '').
 * Used by the TTN device export (sheet "ttn-devices").
 */
export async function objectsToXlsx(sheetName: string, header: string[], rows: Array<Record<string, unknown>>): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'SpaceIoT';
  wb.created = new Date();
  const ws = wb.addWorksheet(sheetSafe(sheetName));
  ws.addRow(header);
  for (const row of rows) {
    ws.addRow(header.map((h) => {
      const v = row[h];
      return v === null || v === undefined ? '' : typeof v === 'number' ? (Number.isFinite(v) ? v : '') : String(v);
    }));
  }
  return toBuffer(wb);
}

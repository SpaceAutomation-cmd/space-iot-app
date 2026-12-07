/**
 * Bulk controller import (Fleet commissioning) — PURE CSV helpers.
 * RFC 4180 parsing (quotes, escaped quotes, CRLF / LF, BOM), header mapping (case-insensitive,
 * common aliases), chunking into server batches (≤ 1000 rows) and merging the batch results.
 * The server (POST /api/controllers/bulk-import) validates every row; this only prepares them.
 */

export const BULK_COLUMNS = ['controllerId', 'name', 'imei', 'macAddress', 'simIccid', 'projectCode', 'plantCode', 'siteCode', 'boardProfileCode', 'hardwareRevision', 'apn', 'armMinutes'] as const;
export type BulkColumn = (typeof BULK_COLUMNS)[number];
export type BulkRow = Partial<Record<BulkColumn, string>>;
export const REQUIRED_COLUMNS: BulkColumn[] = ['controllerId', 'name', 'imei'];
export const BATCH_SIZE = 1000;
export const MAX_FILE_ROWS = 20_000;

const ALIASES: Record<string, BulkColumn> = {
  controllerid: 'controllerId', assetid: 'controllerId', controller: 'controllerId',
  name: 'name', controllername: 'name',
  imei: 'imei',
  macaddress: 'macAddress', mac: 'macAddress',
  simiccid: 'simIccid', iccid: 'simIccid',
  projectcode: 'projectCode', project: 'projectCode',
  plantcode: 'plantCode', plant: 'plantCode',
  sitecode: 'siteCode', site: 'siteCode',
  boardprofilecode: 'boardProfileCode', boardprofile: 'boardProfileCode', board: 'boardProfileCode',
  hardwarerevision: 'hardwareRevision', hwrev: 'hardwareRevision', revision: 'hardwareRevision',
  apn: 'apn',
  armminutes: 'armMinutes', arm: 'armMinutes',
};
export const headerKey = (h: string): BulkColumn | null => ALIASES[h.trim().toLowerCase().replace(/[\s_-]/g, '')] ?? null;

/** RFC 4180 CSV → rows of cells. Never throws; an unterminated quote ends at end of input. */
export function parseCsv(text: string): string[][] {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += c;
      continue;
    }
    if (c === '"' && cell === '') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

export interface MappedCsv {
  rows: BulkRow[];
  /** Source line (1-based, header = 1) of each row, for messages. */
  lines: number[];
  unknownColumns: string[];
  missingColumns: BulkColumn[];
  duplicateColumns: BulkColumn[];
  tooManyRows: boolean;
}

export function mapCsv(table: string[][]): MappedCsv {
  const [header = [], ...body] = table;
  const keys = header.map(headerKey);
  const unknownColumns = header.filter((_, i) => keys[i] === null).map((h) => h.trim()).filter(Boolean);
  const seen = new Set<BulkColumn>();
  const duplicateColumns: BulkColumn[] = [];
  keys.forEach((k) => { if (k) { if (seen.has(k)) duplicateColumns.push(k); seen.add(k); } });
  const missingColumns = REQUIRED_COLUMNS.filter((c) => !seen.has(c));
  const rows: BulkRow[] = [];
  const lines: number[] = [];
  body.slice(0, MAX_FILE_ROWS).forEach((cells, i) => {
    const r: BulkRow = {};
    keys.forEach((k, j) => { if (k && cells[j] !== undefined && cells[j].trim() !== '') r[k] = cells[j].trim(); });
    rows.push(r);
    lines.push(i + 2);
  });
  return { rows, lines, unknownColumns, missingColumns, duplicateColumns, tooManyRows: body.length > MAX_FILE_ROWS };
}

export function chunk<T>(items: T[], size = BATCH_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface BatchRowResult { row: number; controllerId: string; status: 'valid' | 'error' | 'created'; errors: string[]; deviceId?: string }
export interface ImportSummary { total: number; valid: number; invalid: number; created: number; rows: Array<BatchRowResult & { line: number }> }

/** Merge per-batch server results; batch-relative row numbers → file line numbers. */
export function mergeResults(batches: Array<{ offset: number; rows: BatchRowResult[] }>, lines: number[]): ImportSummary {
  const rows = batches.flatMap((b) => b.rows.map((r) => ({ ...r, line: lines[b.offset + r.row - 1] ?? b.offset + r.row + 1 })));
  return {
    total: rows.length,
    valid: rows.filter((r) => r.status !== 'error').length,
    invalid: rows.filter((r) => r.status === 'error').length,
    created: rows.filter((r) => r.status === 'created').length,
    rows,
  };
}

/** armMinutes in a bulk row: blank = auto-armed for 24 h (backend default), 0 = not armed, 1–1440 = minutes. */
export const BULK_ARM_DEFAULT_MINUTES = 1440;
export const BULK_ARM_HELP = 'armMinutes: blank = auto-armed for 24 h (default), 0 = not armed, 1–1440 = minutes. macAddress / simIccid are optional (locked on first boot).';

/** Downloadable template (header + one example row). */
export function templateCsv(): string {
  const example = ['PH-ALPHA-001', 'Pump House 1', '490154203237518', 'A4:CF:12:34:56:78', '89911012345678901234', 'ALPHA', 'NORTH', 'VA', 'SPACEIOT_4G_IO', 'v1.0', 'www', String(BULK_ARM_DEFAULT_MINUTES)];
  return `${BULK_COLUMNS.join(',')}\r\n${example.join(',')}\r\n`;
}

/** CSV of the rows that failed, with their errors (to fix and re-import). */
export function errorsCsv(summary: ImportSummary): string {
  const q = (v: string) => (/[",\r\n]/.test(v) || /^[=+\-@]/.test(v) ? `"${(/^[=+\-@]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"` : v);
  const lines = ['line,controllerId,errors', ...summary.rows.filter((r) => r.status === 'error').map((r) => [String(r.line), q(r.controllerId), q(r.errors.join('; '))].join(','))];
  return `${lines.join('\r\n')}\r\n`;
}

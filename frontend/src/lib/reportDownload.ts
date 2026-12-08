/**
 * Report downloads / previews (Phase 2C). Sends the auth header (no tokens in URLs), saves the
 * file through a temporary object URL, and returns server error messages as-is (scope, range,
 * rate limit). Exports are audited by the backend.
 */
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import { describeApiError } from '@/lib/controllerStatus';
import { FORMAT_LABELS, ReportRequest, filenameFromDisposition, reportQuery } from '@/lib/reportExport';

export interface ReportPreview {
  title: string;
  meta: Array<[string, string]>;
  columns: Array<{ label: string; kind?: string }>;
  rows: Array<Array<string | number | null>>;
  notes: string[];
  previewLimit: number;
}

type Result<T> = { ok: true; data: T } | { ok: false; message: string };

/**
 * Row count from the X-Report-Rows response header; null when the header is missing, empty or not a
 * non-negative integer (audit P3: `Number(null)` is 0, so a missing header used to read "0 rows").
 */
export function reportRowCount(header: string | null): number | null {
  const v = header?.trim();
  if (!v || !/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

async function get(r: ReportRequest): Promise<Response | { error: string }> {
  try {
    // GET without a body: no Content-Type. apiFetch adds the Authorization header.
    return await apiFetch(`${API_ENDPOINTS.REPORT_CONTROLLERS(r.type)}?${reportQuery(r)}`, { cache: 'no-store' });
  } catch {
    return { error: describeApiError(null) };
  }
}

async function failure(res: Response): Promise<string> {
  try {
    const body = await res.json();
    if (typeof body?.message === 'string') return body.message;
    if (typeof body?.error === 'string') return body.error;
  } catch { /* not JSON */ }
  return describeApiError(res.status);
}

export async function previewReport(r: Omit<ReportRequest, 'format'>): Promise<Result<ReportPreview>> {
  const res = await get({ ...r, format: 'json' });
  if ('error' in res) return { ok: false, message: res.error };
  if (!res.ok) return { ok: false, message: await failure(res) };
  try {
    const body = await res.json();
    if (!Array.isArray(body?.columns) || !Array.isArray(body?.rows)) throw new Error('bad shape');
    return { ok: true, data: body as ReportPreview };
  } catch {
    return { ok: false, message: 'The server returned an unexpected response.' };
  }
}

export async function downloadReport(r: ReportRequest): Promise<Result<{ filename: string; rows: number | null }>> {
  const res = await get(r);
  if ('error' in res) return { ok: false, message: res.error };
  if (!res.ok) return { ok: false, message: await failure(res) };
  const blob = await res.blob();
  const fallback = `controller-${r.type}.${r.format}`;
  const filename = filenameFromDisposition(res.headers.get('Content-Disposition'), fallback);
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  return { ok: true, data: { filename, rows: reportRowCount(res.headers.get('X-Report-Rows')) } };
}

export const formatLabel = (f: keyof typeof FORMAT_LABELS) => FORMAT_LABELS[f];

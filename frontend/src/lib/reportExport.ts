/**
 * 4G controller report exports (Phase 2C) — PURE helpers (no React, store or fetch).
 * Mirrors backend services/reports/controllerReports.ts limits. The backend enforces scope,
 * limits and rate limits; these helpers only build requests and catch mistakes early.
 */
import type { HierarchyScope } from './hierarchy';

export const REPORT_TYPES = ['telemetry', 'alarms', 'health'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];
export const REPORT_FORMATS = ['csv', 'xlsx', 'pdf'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number] | 'json';

export const REPORT_INFO: Record<ReportType, { label: string; description: string; maxDays: number; defaultPreset: PresetKey }> = {
  telemetry: { label: 'Telemetry & historian', description: 'Sampled I/O history with configured tag names and engineering units.', maxDays: 31, defaultPreset: '24h' },
  alarms: { label: 'Alarm history', description: 'Severity, tag, value vs. limit, raised / acknowledged / cleared times and who acknowledged.', maxDays: 366, defaultPreset: '30d' },
  health: { label: 'Operations / health summary', description: 'Status, last seen, uptime, alarms and command counts per controller.', maxDays: 366, defaultPreset: '30d' },
};
export const FORMAT_LABELS: Record<(typeof REPORT_FORMATS)[number], string> = { csv: 'CSV', xlsx: 'Excel', pdf: 'PDF' };

export type PresetKey = '24h' | '7d' | '30d' | '90d' | 'custom';
export const PRESETS: Array<{ key: Exclude<PresetKey, 'custom'>; label: string; ms: number }> = [
  { key: '24h', label: 'Last 24 hours', ms: 86_400_000 },
  { key: '7d', label: 'Last 7 days', ms: 7 * 86_400_000 },
  { key: '30d', label: 'Last 30 days', ms: 30 * 86_400_000 },
  { key: '90d', label: 'Last 90 days', ms: 90 * 86_400_000 },
];

export function presetRange(key: Exclude<PresetKey, 'custom'>, now: Date = new Date()): { from: Date; to: Date } {
  const p = PRESETS.find((x) => x.key === key) ?? PRESETS[0];
  return { from: new Date(now.getTime() - p.ms), to: now };
}

/** Error text, or null when the period is valid for the report. */
export function validateReportRange(type: ReportType, from: Date | null, to: Date | null): string | null {
  if (!from || !to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return 'Choose a start and end date.';
  if (from >= to) return 'The start must be before the end.';
  const max = REPORT_INFO[type].maxDays;
  if (to.getTime() - from.getTime() > max * 86_400_000) return `This report covers at most ${max} days. Choose a shorter period.`;
  return null;
}

export interface ReportRequest {
  type: ReportType;
  format: ReportFormat;
  scope: HierarchyScope;
  controllerId?: string;
  from: Date;
  to: Date;
  /** Minutes EAST of UTC (= −Date#getTimezoneOffset). */
  utcOffset: number;
}

/** Query string for GET /api/reports/controllers/:type. The most specific hierarchy level wins. */
export function reportQuery(r: ReportRequest): string {
  const q = new URLSearchParams();
  q.set('format', r.format);
  if (r.scope.siteId) q.set('siteId', r.scope.siteId);
  else if (r.scope.plantId) q.set('plantId', r.scope.plantId);
  else if (r.scope.projectId) q.set('projectId', r.scope.projectId);
  if (r.controllerId) q.set('controllerId', r.controllerId);
  q.set('from', r.from.toISOString());
  q.set('to', r.to.toISOString());
  q.set('utcOffset', String(Math.round(r.utcOffset)));
  return q.toString();
}

export const localUtcOffset = (d: Date = new Date()) => -d.getTimezoneOffset();

/** File name from Content-Disposition, reduced to safe characters; fallback otherwise. */
export function filenameFromDisposition(header: string | null | undefined, fallback: string): string {
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(header ?? '');
  const name = m ? decodeURIComponent(m[1]).trim() : '';
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return safe && /\.(csv|xlsx|pdf)$/i.test(safe) ? safe : fallback;
}

/** <input type="datetime-local"> value for a Date (local time, minutes). */
export function toLocalInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
export function fromLocalInput(v: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

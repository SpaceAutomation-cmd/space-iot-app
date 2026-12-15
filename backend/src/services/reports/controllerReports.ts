/**
 * 4G controller reports (Phase 2C): telemetry & historian, alarm history, operations / health.
 *
 * Scope: ONLY the caller's controllers (owner), narrowed by project / plant / site / controller,
 * exactly like GET /api/controllers. Analog values use each channel's configured tag and linear
 * scaling (the same formula as the dashboard and the alarm engine); unscaled channels are
 * reported in volts and labelled so. Row counts are capped; a capped report says so in its notes.
 */
import mongoose, { Types } from 'mongoose';
import { NetworkDevice } from '../../models/NetworkDevice';
import { ControllerTelemetry } from '../../models/ControllerTelemetry';
import { ControllerCommand } from '../../models/ControllerCommand';
import { Alarm } from '../../models/Alarm';
import { ActivityLog } from '../../models/ActivityLog';
import { controllerService } from '../controllerService';
import { engineeringUnit, hasScaling, scaleAi } from '../controllerAlarmRules';
import { HISTORY_RETENTION_DAYS } from '../controllerProtocol';
import { Cell, ReportColumn, ReportTable, fileStamp, formatTime, utcOffsetLabel } from './reportTable';

export const REPORT_TYPES = ['telemetry', 'alarms', 'health'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];
export const REPORT_FORMATS = ['csv', 'xlsx', 'pdf', 'json'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

export const MAX_ROWS = 20_000;
export const MAX_PDF_ROWS = 2_000;
/** Default and maximum date ranges per report (telemetry history itself is kept 30 days). */
export const RANGE_RULES: Record<ReportType, { defaultMs: number; maxMs: number }> = {
  telemetry: { defaultMs: 24 * 3_600_000, maxMs: (HISTORY_RETENTION_DAYS + 1) * 86_400_000 },
  alarms: { defaultMs: 30 * 86_400_000, maxMs: 366 * 86_400_000 },
  health: { defaultMs: 30 * 86_400_000, maxMs: 366 * 86_400_000 },
};

export interface ReportRequest {
  type: ReportType;
  ownerId: Types.ObjectId | string;
  /** Mongo filter on NetworkDevice from the hierarchy / controller filters. */
  deviceFilter: Record<string, unknown>;
  from: Date;
  to: Date;
  utcOffset: number;            // minutes east of UTC, for displayed times
  filterLabels: Array<[string, string]>;
  rowLimit: number;
  now?: Date;
}

const TITLES: Record<ReportType, string> = {
  telemetry: 'Controller Telemetry & Historian Report',
  alarms: 'Alarm History Report',
  health: 'Operations / Controller Health Summary',
};
const FILE_BASE: Record<ReportType, string> = { telemetry: 'controller-telemetry', alarms: 'controller-alarms', health: 'controller-health' };

/** controllerId query value → NetworkDevice filter (device _id or the "c4g-…" MQTT identity). */
export function controllerIdFilter(raw: unknown): { ok: true; filter: Record<string, unknown> } | { ok: false; error: string } {
  if (raw === undefined || raw === '') return { ok: true, filter: {} };
  if (typeof raw !== 'string') return { ok: false, error: 'controllerId must be a single value' };
  if (mongoose.isValidObjectId(raw) && /^[0-9a-fA-F]{24}$/.test(raw)) return { ok: true, filter: { _id: raw } };
  if (/^c4g-[0-9a-f]{16}$/.test(raw)) return { ok: true, filter: { 'controller.controllerId': raw } };
  return { ok: false, error: 'controllerId must be a controller id' };
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
const plain = (v: unknown) => (v ? JSON.parse(JSON.stringify(v)) : v);
const linkLabel: Record<string, string> = { live: 'Online', stale: 'Late', offline: 'Offline', provisioning: 'Awaiting first data' };

function formatUptime(s: unknown): string {
  if (typeof s !== 'number' || !Number.isFinite(s) || s < 0) return '';
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : `${m}m`;
}

async function scopedDevices(r: ReportRequest): Promise<any[]> {
  return await NetworkDevice.find({ owner: r.ownerId, 'controller.controllerId': { $exists: true }, ...r.deviceFilter }).sort({ name: 1 }) as any[];
}

function baseTable(r: ReportRequest, devices: any[], at: Date): Pick<ReportTable, 'title' | 'filename' | 'meta' | 'notes'> {
  const tz = utcOffsetLabel(r.utcOffset);
  return {
    title: TITLES[r.type],
    filename: `${FILE_BASE[r.type]}_${fileStamp(at, r.utcOffset)}`,
    meta: [
      ...r.filterLabels,
      ['Period', `${formatTime(r.from, r.utcOffset)} to ${formatTime(r.to, r.utcOffset)} (${tz})`],
      ['Controllers', String(devices.length)],
      ['Generated', `${formatTime(at, r.utcOffset)} (${tz})`],
    ],
    notes: devices.length ? [] : ['No controllers match the selected filters.'],
  };
}

const capNote = (shown: number, limit: number) =>
  `Showing the first ${shown.toLocaleString('en-US')} rows (limit ${limit.toLocaleString('en-US')}). Narrow the filters or date range for the rest.`;

// ─── Telemetry & historian ──────────────────────────────────────────────────

async function telemetryReport(r: ReportRequest, devices: any[], at: Date): Promise<ReportTable> {
  const base = baseTable(r, devices, at);
  const counts = devices.reduce((acc, d) => {
    const io = d.controller?.io ?? { di: 4, do: 4, ai: 2, ao: 2 };
    return { di: Math.max(acc.di, io.di ?? 0), do: Math.max(acc.do, io.do ?? 0), ai: Math.max(acc.ai, io.ai ?? 0), ao: Math.max(acc.ao, io.ao ?? 0) };
  }, { di: 0, do: 0, ai: 0, ao: 0 });
  const byId = new Map(devices.map((d) => [String(d._id), { d, channels: plain(d.controller?.channels) ?? {} }]));

  // A shared tag (same on every controller in the report) labels the column; otherwise the code.
  const sharedTag = (kind: 'ai' | 'di', i: number): string | null => {
    const tags = new Set(devices.map((d) => d.controller?.channels?.[kind]?.[i]?.tag?.trim() || ''));
    return tags.size === 1 ? [...tags][0] || null : null;
  };
  const columns: ReportColumn[] = [{ label: `Time (${utcOffsetLabel(r.utcOffset)})` }, { label: 'Controller' }, { label: 'Controller ID' }];
  for (let i = 0; i < counts.ai; i++) {
    const tag = sharedTag('ai', i);
    columns.push({ label: tag ? `${tag} (AI${i + 1})` : `AI${i + 1}`, kind: 'number' }, { label: `AI${i + 1} unit` });
  }
  for (let i = 0; i < counts.di; i++) { const tag = sharedTag('di', i); columns.push({ label: tag ? `${tag} (DI${i + 1})` : `DI${i + 1}` }); }
  for (let i = 0; i < counts.do; i++) columns.push({ label: `DO${i + 1}` });
  for (let i = 0; i < counts.ao; i++) columns.push({ label: `AO${i + 1} (V)`, kind: 'number' });
  columns.push({ label: 'Sample' });

  const ids = devices.map((d) => d._id);
  const samples = ids.length
    ? await ControllerTelemetry.find({ device: { $in: ids }, ts: { $gte: r.from, $lte: r.to } }).sort({ ts: 1 }).limit(r.rowLimit + 1) as any[]
    : [];
  const capped = samples.length > r.rowLimit;
  const rows: Cell[][] = samples.slice(0, r.rowLimit).map((s) => {
    const entry = byId.get(String(s.device));
    const ch = entry?.channels ?? {};
    const row: Cell[] = [formatTime(s.ts, r.utcOffset), entry?.d.name ?? '', entry?.d.controller?.assetId ?? entry?.d.controller?.controllerId ?? ''];
    for (let i = 0; i < counts.ai; i++) {
      const c = ch.ai?.[i];
      const v = scaleAi(s.aiV?.[i], c);
      row.push(v === null ? null : round(v, hasScaling(c) ? (typeof c?.decimals === 'number' ? c.decimals : 2) : 3), v === null ? '' : engineeringUnit(c));
    }
    for (let i = 0; i < counts.di; i++) row.push(typeof s.di?.[i] === 'boolean' ? (s.di[i] ? 'HIGH' : 'LOW') : '');
    for (let i = 0; i < counts.do; i++) row.push(typeof s.do?.[i] === 'boolean' ? (s.do[i] ? 'ON' : 'OFF') : '');
    for (let i = 0; i < counts.ao; i++) row.push(typeof s.aoV?.[i] === 'number' ? round(s.aoV[i], 2) : null);
    row.push(s.reason ?? '');
    return row;
  });

  const notes = [...base.notes];
  if (capped) notes.push(capNote(rows.length, r.rowLimit));
  notes.push(`History is sampled (about once per minute plus input/output changes) and kept for ${HISTORY_RETENTION_DAYS} days.`);
  for (const { d, channels } of byId.values()) {
    const parts: string[] = [];
    for (let i = 0; i < counts.ai; i++) {
      const c = channels.ai?.[i];
      parts.push(hasScaling(c)
        ? `AI${i + 1}${c.tag ? ` ${c.tag}` : ''} [${c.inMin}–${c.inMax} V → ${c.outMin}–${c.outMax}${c.unit ? ` ${c.unit}` : ''}]`
        : `AI${i + 1}${c?.tag ? ` ${c.tag}` : ''} [volts, no scaling]`);
    }
    for (let i = 0; i < counts.di; i++) { const tag = channels.di?.[i]?.tag; if (tag) parts.push(`DI${i + 1} ${tag}`); }
    for (let i = 0; i < counts.do; i++) { const tag = channels.do?.[i]?.tag; if (tag) parts.push(`DO${i + 1} ${tag}`); }
    notes.push(`${d.name}${d.controller?.assetId ? ` (${d.controller.assetId})` : ''}: ${parts.join('; ')}`);
  }
  return { ...base, columns, rows, notes };
}

// ─── Alarm history ──────────────────────────────────────────────────────────

async function alarmReport(r: ReportRequest, devices: any[], at: Date): Promise<ReportTable> {
  const base = baseTable(r, devices, at);
  const names = new Map(devices.map((d) => [String(d._id), d.name as string]));
  const t = (v: unknown) => formatTime(v, r.utcOffset);
  const columns: ReportColumn[] = [
    { label: 'Raised' }, { label: 'Controller' }, { label: 'Channel' }, { label: 'Tag' }, { label: 'Severity' }, { label: 'Status' },
    { label: 'Value', kind: 'number' }, { label: 'Limit', kind: 'number' }, { label: 'Unit' }, { label: 'Condition' },
    { label: 'Message' }, { label: 'Acknowledged' }, { label: 'Acknowledged by' }, { label: 'Cleared' }, { label: 'Closed' }, { label: 'Occurrences', kind: 'number' },
  ];
  const ids = [...names.keys()];
  const alarms = ids.length
    ? await Alarm.find({ owner: r.ownerId, sourceType: 'controller', sourceId: { $in: ids }, raisedAt: { $gte: r.from, $lte: r.to } })
      .sort({ raisedAt: -1 }).limit(r.rowLimit + 1) as any[]
    : [];
  const capped = alarms.length > r.rowLimit;
  const STATUS: Record<string, string> = { ACTIVE_UNACK: 'Active', ACTIVE_ACK: 'Acknowledged', CLEARED_UNACK: 'Cleared, unacknowledged', CLOSED: 'Closed' };
  const LIMIT: Record<string, string> = { HH: 'High-High', H: 'High', L: 'Low', LL: 'Low-Low' };
  const rows: Cell[][] = alarms.slice(0, r.rowLimit).map((a) => [
    t(a.raisedAt), names.get(String(a.sourceId)) ?? a.sourceName ?? '', a.channel ?? '', a.tag ?? '', a.severity, STATUS[a.status] ?? a.status,
    typeof a.value === 'number' ? round(a.value, 3) : null, typeof a.threshold === 'number' ? a.threshold : null, a.unit ?? '',
    a.limit ? `${LIMIT[a.limit] ?? a.limit} limit${typeof a.deadband === 'number' && a.deadband > 0 ? `, deadband ${a.deadband}` : ''}` : a.alarmOnState ? `Input ${a.alarmOnState}` : '',
    a.message ?? '', t(a.acknowledgedAt), a.acknowledgedBy?.name ?? '', t(a.clearedAt), t(a.closedAt), a.occurrenceCount ?? 1,
  ]);
  const notes = [...base.notes, 'Value is the engineering value measured when the alarm was raised or last re-raised.'];
  if (capped) notes.push(capNote(rows.length, r.rowLimit));
  return { ...base, columns, rows, notes };
}

// ─── Operations / health summary ────────────────────────────────────────────

async function healthReport(r: ReportRequest, devices: any[], at: Date): Promise<ReportTable> {
  const base = baseTable(r, devices, at);
  const ids = devices.map((d) => String(d._id));
  const [alarms, commands, blocked] = ids.length ? await Promise.all([
    Alarm.find({ owner: r.ownerId, sourceType: 'controller', open: true, sourceId: { $in: ids } }).select('sourceId active severity'),
    ControllerCommand.find({ device: { $in: ids }, createdAt: { $gte: r.from, $lte: r.to } }).select('device status'),
    ActivityLog.find({ module: 'controllers', action: 'CONTROLLER_COMMAND_BLOCKED', targetId: { $in: ids }, timestamp: { $gte: r.from, $lte: r.to } }).select('targetId details'),
  ]) as [any[], any[], any[]] : [[], [], []];
  const per = new Map(ids.map((id) => [id, { open: 0, active: 0, critical: 0, cmds: 0, confirmed: 0, failed: 0, blocked: 0, interlocked: 0 }]));
  for (const a of alarms) {
    const p = per.get(String(a.sourceId));
    if (!p) continue;
    p.open += 1;
    if (a.active) { p.active += 1; if (a.severity === 'CRITICAL') p.critical += 1; }
  }
  for (const c of commands) {
    const p = per.get(String(c.device));
    if (!p) continue;
    p.cmds += 1;
    if (c.status === 'CONFIRMED') p.confirmed += 1;
    else if (['FAILED', 'TIMEOUT', 'REJECTED'].includes(c.status)) p.failed += 1;
  }
  for (const b of blocked) {
    const p = per.get(String(b.targetId));
    if (!p) continue;
    p.blocked += 1;
    if (b.details?.code === 'INTERLOCK_BLOCKED') p.interlocked += 1;
  }
  const columns: ReportColumn[] = [
    { label: 'Controller' }, { label: 'Controller ID' }, { label: 'Project' }, { label: 'Plant' }, { label: 'Site' }, { label: 'Model' },
    { label: 'Status' }, { label: 'Last telemetry' }, { label: 'Uptime' }, { label: 'Firmware' },
    { label: 'Open alarms', kind: 'number' }, { label: 'Active alarms', kind: 'number' }, { label: 'Critical active', kind: 'number' },
    { label: 'Commands', kind: 'number' }, { label: 'Confirmed', kind: 'number' }, { label: 'Failed / timeout', kind: 'number' },
    { label: 'Blocked', kind: 'number' }, { label: 'Blocked by interlock', kind: 'number' },
  ];
  const rows: Cell[][] = devices.map((d) => {
    const live = controllerService.snapshot(d);
    const reg = d.controller?.registration ?? {};
    const p = per.get(String(d._id)) ?? { open: 0, active: 0, critical: 0, cmds: 0, confirmed: 0, failed: 0, blocked: 0, interlocked: 0 };
    return [
      d.name, d.controller?.assetId ?? d.controller?.controllerId ?? '', reg.project ?? '', reg.plantName ?? '', reg.siteName ?? '', d.controller?.model ?? '',
      linkLabel[live.linkState] ?? live.linkState, formatTime(live.lastTelemetryAt, r.utcOffset),
      formatUptime(live.state?.uptimeS), live.firmwareVersion ?? '',
      p.open, p.active, p.critical, p.cmds, p.confirmed, p.failed, p.blocked, p.interlocked,
    ];
  });
  const notes = [...base.notes,
    'Status, last telemetry, uptime, firmware and alarms are current values; command counts cover the selected period.',
    'Blocked = command requests refused before sending (role, server switch, link or interlock).'];
  return { ...base, columns, rows: rows.slice(0, r.rowLimit), notes: rows.length > r.rowLimit ? [...notes, capNote(r.rowLimit, r.rowLimit)] : notes };
}

/** Build the report table for a request (queries only the caller's controllers). */
export async function buildControllerReport(r: ReportRequest): Promise<ReportTable> {
  const at = r.now ?? new Date();
  const devices = await scopedDevices(r);
  if (r.type === 'telemetry') return telemetryReport(r, devices, at);
  if (r.type === 'alarms') return alarmReport(r, devices, at);
  return healthReport(r, devices, at);
}

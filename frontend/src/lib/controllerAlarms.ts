/**
 * 4G controller process alarms (Phase 2A) — PURE helpers (no React, no store, no fetch).
 *
 * Alarms come from GET /api/controllers/alarms and the `controllerAlarm` socket event (room
 * controller:{deviceId}, ownership-checked on join). Role rules mirror the backend:
 *   - acknowledge / resolve: CONTROL_ROLES (same as valve alarms) — lib/equipmentControl.ts
 *   - change alarm limits / DI alarm rules: ALARM_CONFIG_ROLES (backend controllerDeviceController)
 * The UI only hides or disables actions; the backend enforces every rule.
 */
import { canControlEquipment } from './equipmentControl';

export const ALARM_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'WARNING', 'INFO'] as const;
export type AlarmSeverity = (typeof ALARM_SEVERITIES)[number];
export const ALARM_STATUSES = ['ACTIVE_UNACK', 'ACTIVE_ACK', 'CLEARED_UNACK', 'CLOSED'] as const;
export type AlarmStatus = (typeof ALARM_STATUSES)[number];

/** Mirrors backend ALARM_CONFIG_ROLES (who may change alarm limits and DI alarm rules). */
export const ALARM_CONFIG_ROLES = ['super_admin', 'admin', 'engineer'] as const;
export const canConfigureAlarms = (role: string | null | undefined): boolean =>
  !!role && (ALARM_CONFIG_ROLES as readonly string[]).includes(role);
/** Acknowledge / resolve: same roles as valve alarms and equipment control. */
export const canAcknowledgeAlarms = (role: string | null | undefined): boolean => canControlEquipment(role);

export interface ControllerAlarm {
  id: string;
  deviceId: string;
  controllerName: string | null;
  code: string;
  channel: string | null;
  tag: string | null;
  severity: AlarmSeverity;
  message: string;
  limit: 'HH' | 'H' | 'L' | 'LL' | null;
  threshold: number | null;
  deadband: number | null;
  unit: string | null;
  value: number | null;
  clearValue: number | null;
  alarmOnState: 'HIGH' | 'LOW' | null;
  status: AlarmStatus;
  active: boolean;
  acknowledged: boolean;
  occurrenceCount: number;
  raisedAt: string | null;
  lastOccurredAt: string | null;
  clearedAt: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  closedAt: string | null;
}

const s = (v: unknown, max = 300): string | null => (typeof v === 'string' && v.trim() ? v.slice(0, max) : null);
const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const d = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);

/** Safe copy of an API / socket alarm; null when the shape is not an alarm. */
export function pickAlarm(raw: unknown): ControllerAlarm | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.deviceId !== 'string') return null;
  if (!(ALARM_SEVERITIES as readonly string[]).includes(r.severity as string)) return null;
  if (!(ALARM_STATUSES as readonly string[]).includes(r.status as string)) return null;
  const limit = ['HH', 'H', 'L', 'LL'].includes(r.limit as string) ? (r.limit as ControllerAlarm['limit']) : null;
  const diState = r.alarmOnState === 'HIGH' || r.alarmOnState === 'LOW' ? r.alarmOnState : null;
  return {
    id: r.id, deviceId: r.deviceId,
    controllerName: s(r.controllerName, 120), code: String(r.code ?? ''), channel: s(r.channel, 32), tag: s(r.tag, 40),
    severity: r.severity as AlarmSeverity, message: s(r.message) ?? '',
    limit, threshold: n(r.threshold), deadband: n(r.deadband), unit: s(r.unit, 12), value: n(r.value), clearValue: n(r.clearValue),
    alarmOnState: diState,
    status: r.status as AlarmStatus, active: r.active === true, acknowledged: r.acknowledged === true,
    occurrenceCount: n(r.occurrenceCount) ?? 1,
    raisedAt: d(r.raisedAt), lastOccurredAt: d(r.lastOccurredAt), clearedAt: d(r.clearedAt),
    acknowledgedAt: d(r.acknowledgedAt), acknowledgedBy: s(r.acknowledgedBy, 120), closedAt: d(r.closedAt),
  };
}

const RANK: Record<AlarmSeverity, number> = { CRITICAL: 6, HIGH: 5, MEDIUM: 4, LOW: 3, WARNING: 2, INFO: 1 };

/**
 * Display order: unacknowledged first, then active, then severity, then newest. Unacknowledged
 * CRITICAL alarms therefore always lead, even after their condition cleared.
 */
export function compareAlarms(a: ControllerAlarm, b: ControllerAlarm): number {
  if (a.acknowledged !== b.acknowledged) return a.acknowledged ? 1 : -1;
  if (a.active !== b.active) return a.active ? -1 : 1;
  if (RANK[a.severity] !== RANK[b.severity]) return RANK[b.severity] - RANK[a.severity];
  return Date.parse(b.raisedAt ?? '') - Date.parse(a.raisedAt ?? '') || 0;
}

/** Insert or replace by id; CLOSED alarms leave the open list. Returns a new sorted array. */
export function upsertOpenAlarm(list: ControllerAlarm[], alarm: ControllerAlarm, max = 200): ControllerAlarm[] {
  const rest = list.filter((a) => a.id !== alarm.id);
  const next = alarm.status === 'CLOSED' ? rest : [...rest, alarm];
  return next.sort(compareAlarms).slice(0, max);
}

export const STATUS_LABELS: Record<AlarmStatus, { label: string; hint: string }> = {
  ACTIVE_UNACK: { label: 'Active', hint: 'Condition present, not acknowledged' },
  ACTIVE_ACK: { label: 'Acknowledged', hint: 'Condition still present; closes when it clears' },
  CLEARED_UNACK: { label: 'Cleared — unacknowledged', hint: 'Back to normal; acknowledge to close' },
  CLOSED: { label: 'Closed', hint: 'Cleared and acknowledged' },
};

export const SEVERITY_STYLES: Record<AlarmSeverity, { badge: string; border: string }> = {
  CRITICAL: { badge: 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30', border: 'border-red-500/40' },
  HIGH: { badge: 'bg-orange-500/15 text-orange-700 dark:text-orange-300 border-orange-500/30', border: 'border-orange-500/40' },
  MEDIUM: { badge: 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30', border: 'border-amber-500/30' },
  LOW: { badge: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30', border: 'border-sky-500/30' },
  WARNING: { badge: 'bg-yellow-500/15 text-yellow-800 dark:text-yellow-300 border-yellow-500/30', border: 'border-yellow-500/30' },
  INFO: { badge: 'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30', border: 'border-border/50' },
};

const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(1) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(3)).replace(/\.?0+$/, '') || '0';

/**
 * "27 bar ≥ HH 25 bar" for AI limit alarms, "DI2 LOW" for digital alarms. Values are the
 * measured engineering value when the alarm was (re-)raised; never invented.
 */
export function describeAlarmValue(a: Pick<ControllerAlarm, 'limit' | 'threshold' | 'value' | 'unit' | 'alarmOnState' | 'channel'>): string {
  const unit = a.unit ? ` ${a.unit}` : '';
  if (a.limit && a.threshold !== null) {
    const op = a.limit === 'H' || a.limit === 'HH' ? '≥' : '≤';
    const v = a.value !== null ? `${fmt(a.value)}${unit}` : 'value unknown';
    return `${v} ${op} ${a.limit} ${fmt(a.threshold)}${unit}`;
  }
  if (a.alarmOnState) return `${a.channel ?? 'Input'} ${a.alarmOnState}`;
  return '';
}

/** Label of the action offered for an open alarm, or null when none applies. */
export function ackActionLabel(a: Pick<ControllerAlarm, 'status'>): string | null {
  if (a.status === 'ACTIVE_UNACK') return 'Acknowledge';
  if (a.status === 'CLEARED_UNACK') return 'Acknowledge & close';
  return null;
}

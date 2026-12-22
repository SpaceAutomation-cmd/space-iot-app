// Pure alarm state for the HMI: REST list + WS alarm_snapshot / alarm_update merge, ordering,
// severity counts, equipment mapping for the mimic, and the role rules the engine enforces.
import { EQUIPMENT } from './pumpHouse';
import type { Alarm, AlarmCounts, AlarmRuleType, Project, ProjectRole, Severity, StreamMessage } from './types';

export const SEVERITIES: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const RANK: Record<Severity, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

export interface AlarmsState {
  byId: Record<string, Alarm>;
  counts: AlarmCounts;
  loaded: boolean;
}

const zero = (): Record<Severity, number> => ({ CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 });

export const emptyCounts = (): AlarmCounts => ({ total: 0, unacked: 0, bySeverity: zero(), unackedBySeverity: zero() });
export const emptyAlarms: AlarmsState = { byId: {}, counts: emptyCounts(), loaded: false };

export const isUnacked = (a: Alarm) => a.state === 'ACTIVE_UNACK' || a.state === 'CLEARED_UNACK';
export const isActive = (a: Alarm) => a.state === 'ACTIVE_UNACK' || a.state === 'ACTIVE_ACK';

export function countAlarms(alarms: Alarm[]): AlarmCounts {
  const c = emptyCounts();
  for (const a of alarms) {
    if (a.state === 'CLEARED') continue;
    c.total += 1;
    c.bySeverity[a.severity] += 1;
    if (isUnacked(a)) {
      c.unacked += 1;
      c.unackedBySeverity[a.severity] += 1;
    }
  }
  return c;
}

export function fromAlarmList(alarms: Alarm[]): AlarmsState {
  const byId: Record<string, Alarm> = {};
  for (const a of alarms) if (a.state !== 'CLEARED') byId[a.id] = a;
  return { byId, counts: countAlarms(Object.values(byId)), loaded: true };
}

/** Upserts one alarm; a CLEARED alarm leaves the open list. Counts are always recomputed locally. */
export function applyAlarm(prev: AlarmsState, alarm: Alarm): AlarmsState {
  const byId = { ...prev.byId };
  if (alarm.state === 'CLEARED') delete byId[alarm.id];
  else byId[alarm.id] = alarm;
  return { byId, counts: countAlarms(Object.values(byId)), loaded: true };
}

export function reduceAlarmStream(prev: AlarmsState, msg: StreamMessage): AlarmsState {
  if (msg.type === 'alarm_snapshot') return fromAlarmList(msg.alarms ?? []);
  if (msg.type === 'alarm_update' && msg.alarm) return applyAlarm(prev, msg.alarm);
  return prev;
}

/** Unacknowledged first, then severity (CRITICAL first), then the newest raise. */
export function sortedAlarms(state: AlarmsState): Alarm[] {
  return Object.values(state.byId).sort((a, b) =>
    (isUnacked(a) ? 0 : 1) - (isUnacked(b) ? 0 : 1)
    || RANK[a.severity] - RANK[b.severity]
    || (b.raisedAt ?? '').localeCompare(a.raisedAt ?? ''));
}

/** The alarm the banner shows: the highest-priority unacknowledged one, else the highest active one. */
export function bannerAlarm(state: AlarmsState): Alarm | undefined {
  return sortedAlarms(state)[0];
}

export interface EquipmentAlarm {
  severity: Severity;
  unacked: boolean;
  active: boolean;
  count: number;
}

/**
 * Equipment id -> its worst open alarm. An alarm belongs to every equipment that lists its tag alias
 * (a sump level alarm marks SUMP-01 and LT-101); a COMM_LOSS alarm marks every equipment (no live data).
 */
export function equipmentAlarms(state: AlarmsState): Record<string, EquipmentAlarm> {
  const out: Record<string, EquipmentAlarm> = {};
  for (const a of Object.values(state.byId)) {
    const targets = a.type === 'COMM_LOSS'
      ? EQUIPMENT
      : EQUIPMENT.filter((e) => a.alias && e.tags.some((t) => t.alias === a.alias));
    for (const e of targets) {
      const cur = out[e.id];
      if (!cur) {
        out[e.id] = { severity: a.severity, unacked: isUnacked(a), active: isActive(a), count: 1 };
      } else {
        cur.count += 1;
        cur.unacked ||= isUnacked(a);
        cur.active ||= isActive(a);
        if (RANK[a.severity] < RANK[cur.severity]) cur.severity = a.severity;
      }
    }
  }
  return out;
}

// Roles (SpaceIoT Core names), same lists as the engine (API_CONTRACTS §3D).
export const RULE_MANAGER_ROLES = ['engineer', 'admin', 'super_admin'];
export const ACK_ROLES = ['operator', 'engineer', 'admin', 'super_admin'];
export const canManageRules = (role: string | null | undefined) => RULE_MANAGER_ROLES.includes(role ?? '');
export const canAcknowledge = (role: string | null | undefined) => ACK_ROLES.includes(role ?? '');

/** What the signed-in user may do in one project (Batch 2, P1-7). The engine enforces it; the screen only
 * hides / disables what the role cannot do. The PROJECT role decides (an `ews` member with role operator
 * may acknowledge). Engines older than Batch 2 send no project role: the Core role decides, as before. */
export interface ProjectPermissions {
  role: ProjectRole | null;
  ack: boolean;
  manageRules: boolean;
  configure: boolean;      // PLC devices / tags, simulator, demo project, gateway credentials
  manageMembers: boolean;
}

const ROLE_RANK: Record<ProjectRole, number> = { viewer: 1, operator: 2, engineer: 3, owner: 4 };

export function projectPermissions(project: Project | null | undefined, coreRole: string | null | undefined): ProjectPermissions {
  const role = project?.role ?? null;
  if (!role) {
    return { role: null, ack: canAcknowledge(coreRole), manageRules: canManageRules(coreRole), configure: true, manageMembers: false };
  }
  const at = (need: ProjectRole) => ROLE_RANK[role] >= ROLE_RANK[need];
  return { role, ack: at('operator'), manageRules: at('engineer'), configure: at('engineer'), manageMembers: role === 'owner' };
}

export const ANALOG_RULES: AlarmRuleType[] = ['HIHI', 'HI', 'LO', 'LOLO'];
export const RULE_TYPES: AlarmRuleType[] = ['HIHI', 'HI', 'LO', 'LOLO', 'DIGITAL_TRUE', 'DIGITAL_FALSE', 'WIRE_BREAK', 'COMM_LOSS'];

/** "≥ 4.6 m", "= TRUE", "4–20 mA wire break", "PLC comm loss". */
export function conditionText(type: AlarmRuleType, threshold: number | null, unit?: string | null): string {
  const u = unit ? ` ${unit}` : '';
  switch (type) {
    case 'HIHI':
    case 'HI':
      return `≥ ${threshold}${u}`;
    case 'LO':
    case 'LOLO':
      return `≤ ${threshold}${u}`;
    case 'DIGITAL_TRUE':
      return '= TRUE';
    case 'DIGITAL_FALSE':
      return '= FALSE';
    case 'WIRE_BREAK':
      return '4–20 mA wire break / out of range';
    case 'COMM_LOSS':
      return 'PLC communication lost';
  }
}

export const STATE_LABEL: Record<Alarm['state'], string> = {
  ACTIVE_UNACK: 'ACTIVE · UNACK',
  ACTIVE_ACK: 'ACTIVE · ACK',
  CLEARED_UNACK: 'CLEARED · UNACK',
  CLEARED: 'CLEARED',
};

export function alarmValueText(a: Pick<Alarm, 'type' | 'value' | 'engineeringUnit' | 'qualityReason'>): string {
  if (a.type === 'COMM_LOSS') return 'comm_error';
  if (a.type === 'WIRE_BREAK') return a.qualityReason ?? 'BAD';
  if (typeof a.value === 'boolean') return a.value ? 'TRUE' : 'FALSE';
  if (typeof a.value === 'number') return `${Number(a.value.toFixed(3))}${a.engineeringUnit ? ` ${a.engineeringUnit}` : ''}`;
  return '—';
}

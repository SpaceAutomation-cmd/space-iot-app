/**
 * Alarm domain (Phase 1A) — PURE: no database, network, MQTT, Socket.IO, timers or filesystem.
 * Shared vocabulary for the future central Alarm Engine (Phase 1B+):
 *   - severities and ranking
 *   - the alarm-code registry (only sources whose data exists today — see docs/alarm audit)
 *   - deterministic, collision-free fingerprints for deduplication
 *   - the alarm lifecycle reducer (ISA-18.2-style: condition state × acknowledgement state)
 *
 * Existing valve alarms (Valve.alarms, severities INFO/WARNING/CRITICAL) are NOT changed by this
 * module; `fromLegacyValveSeverity` only maps them for display/reading.
 */
import mongoose from 'mongoose';

// ─── Severities ───────────────────────────────────────────────────────────────

/**
 * WARNING (Phase 2A) sits below LOW: an advisory condition that is still an alarm (it can be
 * acknowledged), unlike INFO. Legacy valve WARNING keeps mapping to MEDIUM (fromLegacyValveSeverity).
 */
export const ALARM_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'WARNING', 'INFO'] as const;
export type AlarmSeverity = (typeof ALARM_SEVERITIES)[number];

const SEVERITY_RANK: Readonly<Record<AlarmSeverity, number>> = Object.freeze({ CRITICAL: 6, HIGH: 5, MEDIUM: 4, LOW: 3, WARNING: 2, INFO: 1 });

export const isAlarmSeverity = (v: unknown): v is AlarmSeverity =>
  typeof v === 'string' && (ALARM_SEVERITIES as readonly string[]).includes(v);

/** Higher = more severe (CRITICAL 6 … INFO 1). */
export const severityRank = (s: AlarmSeverity): number => SEVERITY_RANK[s];

/** Sort comparator: most severe first. */
export const compareSeverityDesc = (a: AlarmSeverity, b: AlarmSeverity): number => SEVERITY_RANK[b] - SEVERITY_RANK[a];

export const maxSeverity = (a: AlarmSeverity, b: AlarmSeverity): AlarmSeverity => (SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b);

/** Read-only mapping of existing valve alarm severities (never written back in Phase 1A). */
export type LegacyValveSeverity = 'INFO' | 'WARNING' | 'CRITICAL';
export function fromLegacyValveSeverity(s: LegacyValveSeverity): AlarmSeverity {
  if (s === 'CRITICAL') return 'CRITICAL';
  if (s === 'WARNING') return 'MEDIUM';
  return 'INFO';
}

// ─── Sources and codes ───────────────────────────────────────────────────────

export const ALARM_SOURCE_TYPES = ['controller', 'valve', 'manifold', 'device'] as const;
export type AlarmSourceType = (typeof ALARM_SOURCE_TYPES)[number];

export type AlarmCategory = 'communication' | 'telemetry' | 'security' | 'command' | 'equipment' | 'process';

/**
 * condition = has an active/normal state (raised while abnormal, cleared when normal);
 * event     = one-shot occurrence (the engine raises and immediately clears it, so it waits
 *             in CLEARED_UNACK until acknowledged).
 */
export type AlarmKind = 'condition' | 'event';

export interface AlarmCodeDefinition {
  sourceType: AlarmSourceType;
  category: AlarmCategory;
  kind: AlarmKind;
  defaultSeverity: AlarmSeverity;
  description: string;
}

/**
 * Approved Phase 1 alarm codes. Naming: <SOURCE>_<SUBJECT>[_<QUALIFIER>], upper snake case.
 * Every code is backed by data the platform already has. Pump, flow, pressure, tank-level and
 * battery codes are deliberately absent (no data source exists yet).
 */
export const ALARM_CODES = Object.freeze({
  // Controller communication / telemetry (controllerService link state, presence)
  CONTROLLER_OFFLINE: { sourceType: 'controller', category: 'communication', kind: 'condition', defaultSeverity: 'MEDIUM', description: 'No valid telemetry within the offline threshold' },
  CONTROLLER_TELEMETRY_STALE: { sourceType: 'controller', category: 'telemetry', kind: 'condition', defaultSeverity: 'LOW', description: 'Telemetry delayed beyond the live threshold' },
  CONTROLLER_NEVER_REPORTED: { sourceType: 'controller', category: 'telemetry', kind: 'condition', defaultSeverity: 'LOW', description: 'Credentials issued but no telemetry received within the grace period' },
  CONTROLLER_CONNECTION_UNSTABLE: { sourceType: 'controller', category: 'communication', kind: 'condition', defaultSeverity: 'MEDIUM', description: 'Reconnecting repeatedly (local broker presence)' },
  CONTROLLER_TELEMETRY_INVALID: { sourceType: 'controller', category: 'telemetry', kind: 'condition', defaultSeverity: 'LOW', description: 'Repeated invalid telemetry payloads rejected' },
  // Controller security
  CONTROLLER_AUTH_FAILURES: { sourceType: 'controller', category: 'security', kind: 'condition', defaultSeverity: 'HIGH', description: 'Repeated refused MQTT logins for this controller identity' },
  // Controller command outcomes (ControllerCommand terminal states)
  CONTROLLER_COMMAND_TIMEOUT: { sourceType: 'controller', category: 'command', kind: 'event', defaultSeverity: 'MEDIUM', description: 'Command not confirmed by telemetry before the timeout' },
  CONTROLLER_COMMAND_FAILED: { sourceType: 'controller', category: 'command', kind: 'event', defaultSeverity: 'MEDIUM', description: 'Command could not be delivered' },
  CONTROLLER_COMMAND_REJECTED: { sourceType: 'controller', category: 'command', kind: 'event', defaultSeverity: 'MEDIUM', description: 'Command refused by the controller firmware' },
  CONTROLLER_COMMAND_UNCONFIRMED: { sourceType: 'controller', category: 'command', kind: 'event', defaultSeverity: 'MEDIUM', description: 'Command acknowledged but the requested state was never reported' },
  // Controller process alarms (Phase 2A): per-channel rules configured in controller.channels and
  // evaluated on every telemetry packet in engineering units (services/controllerAlarmRules.ts).
  CONTROLLER_AI_HIGH_HIGH: { sourceType: 'controller', category: 'process', kind: 'condition', defaultSeverity: 'CRITICAL', description: 'Analog input at or above its High-High limit' },
  CONTROLLER_AI_HIGH: { sourceType: 'controller', category: 'process', kind: 'condition', defaultSeverity: 'MEDIUM', description: 'Analog input at or above its High limit' },
  CONTROLLER_AI_LOW: { sourceType: 'controller', category: 'process', kind: 'condition', defaultSeverity: 'MEDIUM', description: 'Analog input at or below its Low limit' },
  CONTROLLER_AI_LOW_LOW: { sourceType: 'controller', category: 'process', kind: 'condition', defaultSeverity: 'CRITICAL', description: 'Analog input at or below its Low-Low limit' },
  CONTROLLER_DI_ALARM: { sourceType: 'controller', category: 'process', kind: 'condition', defaultSeverity: 'HIGH', description: 'Digital input in its configured alarm state' },
  // Valves (existing STATUS rule; ValveCommand terminal states)
  VALVE_FAULT: { sourceType: 'valve', category: 'equipment', kind: 'condition', defaultSeverity: 'HIGH', description: 'Valve reports FAULT status' },
  VALVE_UNEXPECTED_OFF: { sourceType: 'valve', category: 'equipment', kind: 'condition', defaultSeverity: 'MEDIUM', description: 'Valve reports OFF while its alarm rule expects otherwise' },
  VALVE_COMMAND_FAILED: { sourceType: 'valve', category: 'command', kind: 'event', defaultSeverity: 'MEDIUM', description: 'Valve command failed or expired without acknowledgement' },
  // Manifold / legacy device communication
  MANIFOLD_OFFLINE: { sourceType: 'manifold', category: 'communication', kind: 'condition', defaultSeverity: 'MEDIUM', description: 'Manifold reported offline' },
  DEVICE_OFFLINE: { sourceType: 'device', category: 'communication', kind: 'condition', defaultSeverity: 'LOW', description: 'Legacy device silent beyond the heartbeat timeout' },
} as const satisfies Record<string, AlarmCodeDefinition>);

export type AlarmCode = keyof typeof ALARM_CODES;

export const isAlarmCode = (v: unknown): v is AlarmCode =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(ALARM_CODES, v);

export const alarmCodeDefinition = (code: AlarmCode): AlarmCodeDefinition => ALARM_CODES[code];

// ─── Fingerprint ─────────────────────────────────────────────────────────────

export class AlarmFingerprintError extends Error {
  constructor(message: string) { super(message); this.name = 'AlarmFingerprintError'; }
}

export interface AlarmFingerprintInput {
  owner: string | { toString(): string };
  sourceType: string;
  sourceId: string | { toString(): string };
  code: string;
  /** Optional channel/attribute, e.g. "DI1". Normalized to upper case. */
  channel?: string | null;
}

const SOURCE_ID_MAX = 128;
const CHANNEL_REGEX = /^[A-Za-z0-9_.-]{1,32}$/;

/**
 * Deterministic dedup key: `owner:sourceType:sourceId:code[:channel]`. Every segment is
 * percent-encoded, so a ":" (or "%") inside a source id can never shift segment boundaries.
 * Normalization: trimmed; owner is a lower-case 24-hex ObjectId; channel upper-cased;
 * source ids keep their case (device codes may be case-sensitive). Throws on invalid input.
 */
export function alarmFingerprint(input: AlarmFingerprintInput): string {
  if (!input || typeof input !== 'object') throw new AlarmFingerprintError('input required');
  const owner = String(input.owner ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{24}$/.test(owner) || !mongoose.isValidObjectId(owner)) throw new AlarmFingerprintError('owner must be an ObjectId');
  const sourceType = String(input.sourceType ?? '').trim().toLowerCase();
  if (!(ALARM_SOURCE_TYPES as readonly string[]).includes(sourceType)) throw new AlarmFingerprintError('unknown sourceType');
  const sourceId = String(input.sourceId ?? '').trim();
  if (!sourceId || sourceId.length > SOURCE_ID_MAX) throw new AlarmFingerprintError(`sourceId must be 1–${SOURCE_ID_MAX} characters`);
  const code = String(input.code ?? '').trim().toUpperCase();
  if (!isAlarmCode(code)) throw new AlarmFingerprintError('unknown alarm code');
  if (ALARM_CODES[code].sourceType !== sourceType) throw new AlarmFingerprintError('alarm code does not belong to this sourceType');
  const parts = [owner, sourceType, sourceId, code];
  if (input.channel !== undefined && input.channel !== null && String(input.channel).trim() !== '') {
    const channel = String(input.channel).trim().toUpperCase();
    if (!CHANNEL_REGEX.test(channel)) throw new AlarmFingerprintError('channel must be 1–32 of [A-Za-z0-9_.-]');
    parts.push(channel);
  }
  return parts.map(encodeURIComponent).join(':');
}

// ─── Lifecycle reducer ───────────────────────────────────────────────────────

export type AlarmStatus = 'ACTIVE_UNACK' | 'ACTIVE_ACK' | 'CLEARED_UNACK' | 'CLOSED';

/** One alarm episode. `active` (condition) and `acknowledged` are independent flags. */
export interface AlarmLifecycleState {
  active: boolean;
  acknowledged: boolean;
  occurrenceCount: number;
  raisedAt: number;          // epoch ms
  lastOccurredAt: number;
  clearedAt: number | null;
  acknowledgedAt: number | null;
  closedAt: number | null;
}

export type AlarmAction =
  | { type: 'CONDITION_ACTIVE'; at: number }   // condition reported abnormal (raise or repeat)
  | { type: 'CONDITION_CLEARED'; at: number }  // condition reported normal
  | { type: 'ACKNOWLEDGE'; at: number };       // operator acknowledgement

export type AlarmEffect =
  | 'RAISED'        // new episode created
  | 'REPEATED'      // same active condition reported again (count +1, no new episode)
  | 'RE_RAISED'     // cleared-but-unacknowledged episode became active again (count +1)
  | 'ACKNOWLEDGED'  // active alarm acknowledged (condition unchanged)
  | 'CLEARED'       // condition returned to normal, still awaiting acknowledgement
  | 'CLOSED'        // episode finished (normal + acknowledged)
  | 'NO_CHANGE'     // valid but idempotent (e.g. acknowledging twice, clearing twice)
  | 'IGNORED';      // not applicable (see `reason`) — state returned unchanged

export interface AlarmReduction {
  /** Resulting episode; null only when there was no episode and none was created. */
  state: AlarmLifecycleState | null;
  effect: AlarmEffect;
  /** True when `state` is a NEW episode (the caller must persist it as a new record). */
  newEpisode: boolean;
  reason?: 'no_open_alarm' | 'invalid_timestamp' | 'unknown_action';
}

/** Status derived purely from the two flags. */
export function alarmStatus(s: Pick<AlarmLifecycleState, 'active' | 'acknowledged'>): AlarmStatus {
  if (s.active) return s.acknowledged ? 'ACTIVE_ACK' : 'ACTIVE_UNACK';
  return s.acknowledged ? 'CLOSED' : 'CLEARED_UNACK';
}

export const isAlarmOpen = (s: AlarmLifecycleState | null | undefined): boolean =>
  !!s && alarmStatus(s) !== 'CLOSED';

const newEpisode = (at: number): AlarmLifecycleState => ({
  active: true, acknowledged: false, occurrenceCount: 1, raisedAt: at, lastOccurredAt: at,
  clearedAt: null, acknowledgedAt: null, closedAt: null,
});

/**
 * Pure lifecycle transition. Never mutates `current`.
 *
 *   (none | CLOSED) + ACTIVE   → new episode ACTIVE_UNACK        (RAISED, newEpisode)
 *   (none | CLOSED) + CLEARED  → unchanged                       (IGNORED: no_open_alarm)
 *   (none | CLOSED) + ACK      → unchanged                       (IGNORED: no_open_alarm)
 *   ACTIVE_UNACK  + ACTIVE     → ACTIVE_UNACK, count+1           (REPEATED)
 *   ACTIVE_UNACK  + CLEARED    → CLEARED_UNACK                   (CLEARED)
 *   ACTIVE_UNACK  + ACK        → ACTIVE_ACK                      (ACKNOWLEDGED — condition stays active)
 *   ACTIVE_ACK    + ACTIVE     → ACTIVE_ACK, count+1             (REPEATED — stays acknowledged)
 *   ACTIVE_ACK    + CLEARED    → CLOSED                          (CLOSED)
 *   ACTIVE_ACK    + ACK        → unchanged                       (NO_CHANGE)
 *   CLEARED_UNACK + ACTIVE     → ACTIVE_UNACK, same episode, +1  (RE_RAISED)
 *   CLEARED_UNACK + CLEARED    → unchanged                       (NO_CHANGE)
 *   CLEARED_UNACK + ACK        → CLOSED                          (CLOSED — clearing alone never acknowledges)
 *   non-finite / negative `at` → unchanged                       (IGNORED: invalid_timestamp)
 *   unknown action type        → unchanged                       (IGNORED: unknown_action)
 *
 * Timestamps out of order never move lastOccurredAt backwards.
 */
export function reduceAlarm(current: AlarmLifecycleState | null, action: AlarmAction): AlarmReduction {
  const unchanged = (effect: AlarmEffect, reason?: AlarmReduction['reason']): AlarmReduction =>
    ({ state: current, effect, newEpisode: false, ...(reason ? { reason } : {}) });

  if (!action || typeof action !== 'object' || !['CONDITION_ACTIVE', 'CONDITION_CLEARED', 'ACKNOWLEDGE'].includes((action as { type?: string }).type ?? '')) {
    return unchanged('IGNORED', 'unknown_action');
  }
  const at = action.at;
  if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) return unchanged('IGNORED', 'invalid_timestamp');

  const open = current !== null && isAlarmOpen(current);
  if (!open) {
    if (action.type === 'CONDITION_ACTIVE') return { state: newEpisode(at), effect: 'RAISED', newEpisode: true };
    return unchanged('IGNORED', 'no_open_alarm');
  }

  const s = current as AlarmLifecycleState;
  const status = alarmStatus(s);
  const next: AlarmLifecycleState = { ...s };

  switch (action.type) {
    case 'CONDITION_ACTIVE':
      next.occurrenceCount = s.occurrenceCount + 1;
      next.lastOccurredAt = Math.max(s.lastOccurredAt, at);
      if (status === 'CLEARED_UNACK') {
        next.active = true;
        next.clearedAt = null;
        return { state: next, effect: 'RE_RAISED', newEpisode: false };
      }
      return { state: next, effect: 'REPEATED', newEpisode: false };

    case 'CONDITION_CLEARED':
      if (status === 'CLEARED_UNACK') return unchanged('NO_CHANGE');
      next.active = false;
      next.clearedAt = at;
      if (status === 'ACTIVE_ACK') {
        next.closedAt = at;
        return { state: next, effect: 'CLOSED', newEpisode: false };
      }
      return { state: next, effect: 'CLEARED', newEpisode: false };

    case 'ACKNOWLEDGE':
      if (status === 'ACTIVE_ACK') return unchanged('NO_CHANGE');
      next.acknowledged = true;
      next.acknowledgedAt = at;
      if (status === 'CLEARED_UNACK') {
        next.closedAt = at;
        return { state: next, effect: 'CLOSED', newEpisode: false };
      }
      return { state: next, effect: 'ACKNOWLEDGED', newEpisode: false };
  }
  return unchanged('IGNORED', 'unknown_action');
}

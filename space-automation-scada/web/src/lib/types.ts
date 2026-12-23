// Shapes returned by the Space Automation SCADA Engine (contracts/api/API_CONTRACTS.md §3, §3A).

/** UNCERTAIN (Batch 2): a 4-20 mA loop slightly under / over range, value clamped to euMin / euMax. */
export type Quality = 'GOOD' | 'UNCERTAIN' | 'BAD' | 'STALE';
export type Area = 'di' | 'do' | 'ai';

/** One item of GET /projects/{id}/live `tags` and of WS snapshot/update `tags`. */
export interface LiveTag {
  tagId: string;
  alias: string;
  deviceId: string;
  area: Area;
  address: number;
  dataType: 'bool' | 'number';
  value: boolean | number | null;
  raw: boolean | number | null;
  engineeringUnit: string | null;
  quality: Quality;
  qualityReason: string | null;
  /** 4-20 mA: the scaled value before clamping (UNCERTAIN under_range / over_range, BAD wire_break / out_of_range). */
  unclampedValue?: number | null;
  sourceTime: string | null;
  receivedAt: string | null;
  simulation: boolean;
}

export interface LiveSnapshot {
  projectId: string;
  serverTime: string;
  staleAfterSeconds: number;
  heartbeatSeconds?: number;
  simulator: { running: boolean };
  tags: LiveTag[];
  byAlias: Record<string, string>;
}

export interface Scaling {
  rawMin: number;
  rawMax: number;
  euMin: number;
  euMax: number;
}

export interface Diagnostics {
  kind: 'none' | '4-20mA';
  wireBreakBelowMa: number;
  overRangeAboveMa: number;
}

/** GET /projects/{id}/plc-tags item (registry configuration). */
export interface PlcTag {
  tagId: string;
  alias: string;
  deviceId: string;
  area: Area;
  address: number;
  dataType: 'bool' | 'number';
  access: 'read';
  description: string | null;
  engineeringUnit: string | null;
  scaling?: Scaling | null;
  diagnostics?: Diagnostics | null;
  historyDeadband?: number | null;
  /** Modbus register encoding of an AI tag (Batch 2). */
  encoding?: { dataType: 'uint16' | 'int16' | 'uint32' | 'int32' | 'float32' | 'bit'; wordOrder: 'ABCD' | 'CDAB' | 'BADC' | 'DCBA'; bitIndex: number | null };
  registers?: number;
}

export interface PlcDevice {
  id: string;
  projectId: string;
  name: string;
  tagPrefix: string;
  protocol: 'modbus_tcp';
  host: string;
  port: number;
  unitId: number;
  di: { start: number; count: number };
  do: { start: number; count: number };
  ai: { start: number; count: number };
  pollIntervalMs: number;
  enabled: boolean;
  description: string | null;
  tagCount?: number;
}

/** The caller's role in a project (Batch 2, P1-7): owner covers the project owner and admin / super_admin. */
export type ProjectRole = 'owner' | 'engineer' | 'operator' | 'viewer';
export type MemberRole = Exclude<ProjectRole, 'owner'>;

export interface Project {
  id: string;
  name: string;
  description: string | null;
  schemaVersion: number;
  createdAt: string;
  updatedAt: string;
  /** Absent from engines older than Batch 2. */
  role?: ProjectRole;
  shared?: boolean;
  memberCount?: number;
  /** Phase 3A: the template the project was built from (metadata.template), e.g. 'vidc-pump-house-v1'. */
  template?: string | null;
}

export interface ProjectMember {
  userId: string;
  role: MemberRole;
  email: string | null;
  name: string | null;
  addedBy: string | null;
  addedAt: string | null;
  updatedAt?: string | null;
  canAccessScada?: boolean;
}

export interface MembersResponse {
  projectId: string;
  ownerId: string;
  members: ProjectMember[];
}

export interface HistoryPoint {
  ts: string;
  value: boolean | number | null;
  quality: Quality | null;
  qualityReason: string | null;
  simulation: boolean;
}

export interface HistoryResponse {
  projectId: string;
  tagId: string;
  from: string;
  to: string;
  count: number;
  truncated: boolean;
  points: HistoryPoint[];
}

export interface EngineHealth {
  status: 'ok' | 'degraded' | 'unavailable' | string;
  service?: string;
  version?: string;
  alarmWriteFailures?: number;
  alarmOutboxPending?: number;
  dependencies?: Record<string, { status: string; [k: string]: unknown }>;
}

export interface Me {
  id: string;
  name: string;
  role: string;
  canAccessScada: boolean;
}

// ─── Phase 2A alarms (API_CONTRACTS §3D) ─────────────────────────────────────

export type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
export type AlarmState = 'ACTIVE_UNACK' | 'ACTIVE_ACK' | 'CLEARED_UNACK' | 'CLEARED';
export type AlarmRuleType = 'HIHI' | 'HI' | 'LO' | 'LOLO' | 'DIGITAL_TRUE' | 'DIGITAL_FALSE' | 'WIRE_BREAK' | 'COMM_LOSS';
export type AlarmEventType = 'RAISED' | 'ACKNOWLEDGED' | 'CLEARED';

export interface AlarmUser {
  id: string;
  name: string | null;
  email: string | null;
  role: string | null;
}

export interface Alarm {
  id: string;
  projectId: string;
  ruleId: string;
  ruleKey: string | null;
  type: AlarmRuleType;
  severity: Severity;
  state: AlarmState;
  message: string;
  tagId: string | null;
  alias: string | null;
  deviceId: string | null;
  value: boolean | number | null;
  engineeringUnit: string | null;
  qualityReason: string | null;
  threshold: number | null;
  simulation: boolean;
  raisedAt: string | null;
  clearedAt: string | null;
  ackedAt: string | null;
  ackedBy: AlarmUser | null;
  ackNote: string | null;
  raiseCount: number;
  updatedAt: string | null;
}

export interface AlarmCounts {
  total: number;
  unacked: number;
  bySeverity: Record<Severity, number>;
  unackedBySeverity: Record<Severity, number>;
}

export interface AlarmsResponse {
  projectId: string;
  serverTime: string;
  alarms: Alarm[];
  counts: AlarmCounts;
}

export interface AlarmEvent {
  id: string;
  projectId: string;
  alarmId: string;
  ruleId: string;
  event: AlarmEventType;
  state: AlarmState;
  ts: string;
  type: AlarmRuleType;
  severity: Severity;
  message: string;
  tagId: string | null;
  alias: string | null;
  deviceId: string | null;
  value: boolean | number | null;
  user: AlarmUser | null;
  note: string | null;
  reason: string | null;
  simulation: boolean;
}

export interface AlarmEventsResponse {
  projectId: string;
  events: AlarmEvent[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}

export interface AlarmRuleInput {
  type: AlarmRuleType;
  tagId?: string | null;
  deviceId?: string | null;
  threshold?: number | null;
  deadband?: number;
  delaySeconds?: number;
  severity: Severity;
  enabled?: boolean;
  message: string;
  ruleKey?: string | null;
}

export interface AlarmRule {
  id: string;
  projectId: string;
  ruleKey: string | null;
  type: AlarmRuleType;
  tagId: string | null;
  alias: string | null;
  deviceId: string | null;
  threshold: number | null;
  deadband: number;
  delaySeconds: number;
  severity: Severity;
  enabled: boolean;
  message: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SimulatorFaults {
  wireBreak: string[];
  commLoss: string[];
  /** Phase 3A: VIDC process fault scenarios (VIDC projects only; present while any is set). */
  scenarios?: string[];
}

/** POST /projects/vidc-demo (Phase 3A). */
export interface VidcDemoResult {
  project: Project;
  created: boolean;
  template: string;
  devices: (PlcDevice & { tagCount: number; templateDevice: string })[];
  tags: { created: number; existing: number; skipped: number; templateTags: number };
  alarmRules: { template: string; created: string[]; existing: string[]; skipped: string[] };
}

/** WebSocket server messages (§3A "WebSocket stream", §3D alarm messages). */
export type StreamMessage =
  | { type: 'snapshot'; projectId: string; serverTime: string; staleAfterSeconds: number; heartbeatSeconds?: number; simulator: { running: boolean }; tags: LiveTag[] }
  | { type: 'update'; serverTime: string; tags: LiveTag[]; removed?: string[] }
  | { type: 'heartbeat'; serverTime: string }
  | { type: 'alarm_snapshot'; projectId: string; serverTime: string; alarms: Alarm[]; counts: AlarmCounts }
  | { type: 'alarm_update'; serverTime: string; event: AlarmEventType; alarm: Alarm; counts: AlarmCounts }
  | { type: 'error'; code: string; message: string };

// ─── Phase 2B: trends, run-hours, shift / daily reports (API_CONTRACTS §3G) ───

/** One time bucket of GET /projects/{id}/trends (stored history samples; booleans count as 0 / 1). */
export interface TrendBucket {
  ts: string;
  min: number | null;
  max: number | null;
  avg: number | null;
  last: number | boolean | null;
  count: number;
  goodCount: number;
  uncertainCount: number;
  badCount: number;
}

export interface TrendSummary {
  min: number | null;
  max: number | null;
  avg: number | null;
  last: number | boolean | null;
  samples: number;
  goodSamples: number;
  uncertainSamples: number;
  badSamples: number;
}

export interface TrendSeries {
  tagId: string;
  name: string;
  description: string | null;
  unit: string | null;
  dataType: 'bool' | 'number';
  euMin: number | null;
  euMax: number | null;
  buckets: TrendBucket[];
  summary: TrendSummary;
  truncated: boolean;
}

export interface TrendsResponse {
  projectId: string;
  from: string;
  to: string;
  bucketSeconds: number;
  autoBucket: boolean;
  targetBuckets: number;
  series: TrendSeries[];
}

export interface PumpRunHours {
  tagId: string;
  name: string;
  description: string | null;
  deviceId: string;
  liveState: 'RUNNING' | 'STOPPED' | 'UNKNOWN';
  liveQuality: Quality | null;
  totalRunHours: number;
  totalRunSeconds: number;
  totalStarts: number;
  isRunning: boolean;
  lastStartAt: string | null;
  lastStopAt: string | null;
  /** Only when from / to were sent. */
  periodRunHours?: number;
  periodRunSeconds?: number;
  periodStarts?: number;
}

export interface RunHoursResponse {
  projectId: string;
  generatedAt: string;
  from: string | null;
  to: string | null;
  gapLimitSeconds: number;
  staleLimitSeconds: number;
  pumps: PumpRunHours[];
}

export type ReportMode = 'shift_a' | 'shift_b' | 'shift_c' | 'daily' | 'custom';

export interface ReportQuery {
  mode: ReportMode;
  date?: string;   // YYYY-MM-DD (shift_* / daily)
  from?: string;   // ISO-8601 (custom)
  to?: string;
  tz?: string;
}

export interface AnalogSummaryRow {
  tagId: string;
  name: string;
  description: string | null;
  unit: string | null;
  min: number | null;
  max: number | null;
  avg: number | null;
  last: number | null;
  samples: number;
  goodSamples: number;
  uncertainSamples: number;
  badSamples: number;
}

export interface ReportPumpRow {
  tagId: string;
  name: string;
  periodRunHours: number;
  periodStarts: number;
  totalRunHours: number;
  totalStarts: number;
  isRunning: boolean;
  liveState: PumpRunHours['liveState'];
}

export interface AlarmSummary {
  totalEvents: number;
  raisedCount: number;
  ackCount: number;
  clearedCount: number;
  activeUnackCount: number;
  bySeverity: Record<Severity, number>;
  recentEvents: AlarmEvent[];
}

export interface ShiftReport {
  project: { id: string; name: string; description: string | null };
  mode: ReportMode;
  date: string;
  timezone: string;
  windowStart: string;
  windowEnd: string;
  generatedAt: string;
  analogSummary: AnalogSummaryRow[];
  analogTruncated: boolean;
  pumpRunHours: ReportPumpRow[];
  alarmSummary: AlarmSummary;
}

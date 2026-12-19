/**
 * 4G I/O controller protocol adapter — PURE functions only (no I/O, no database, no MQTT).
 *
 * Maps the prototype firmware's wire format (All_IOs_inputs_working.ino) onto SpaceIoT:
 *   controller → broker:  controllers/{controllerId}/state   JSON {di, do, ai_v, ao_v, uptime_s}
 *   backend → controller: controllers/{controllerId}/cmd     plain text "DO1=1" | "AO2=1.65"
 *
 * IMPORTANT: the current firmware has NO command-ID acknowledgement. A command is only
 * considered CONFIRMED when later telemetry reports the requested state (see
 * telemetryConfirmsCommand). MQTT publish success never means physical success.
 *
 * Threshold constants are duplicated in frontend/src/lib/controllerStatus.ts — keep in sync.
 */

// ─── Identity & topics ────────────────────────────────────────────────────────

export const CONTROLLER_TOPIC_PREFIX = 'controllers';
export const CONTROLLER_ID_REGEX = /^c4g-[0-9a-f]{16}$/;
export const CONTROLLER_MODELS = ['io-4di4do-2ai2ao'] as const;
export type ControllerModel = (typeof CONTROLLER_MODELS)[number];

export const stateTopic = (controllerId: string) => `${CONTROLLER_TOPIC_PREFIX}/${controllerId}/state`;
export const commandTopic = (controllerId: string) => `${CONTROLLER_TOPIC_PREFIX}/${controllerId}/cmd`;
/** Command acknowledgement from firmware protocol v2 (controller → backend). */
export const ackTopic = (controllerId: string) => `${CONTROLLER_TOPIC_PREFIX}/${controllerId}/ack`;
export const controllerRoom = (deviceId: string) => `controller:${deviceId}`;

export const isControllerId = (value: unknown): value is string =>
  typeof value === 'string' && CONTROLLER_ID_REGEX.test(value);

/** True for any topic or topic filter inside the controller namespace. */
export const isControllerNamespace = (topic: string): boolean =>
  topic === CONTROLLER_TOPIC_PREFIX || topic.startsWith(`${CONTROLLER_TOPIC_PREFIX}/`);

export interface ParsedControllerTopic {
  controllerId: string;
  kind: 'state' | 'cmd' | 'ack';
}

/** Strictly parse controllers/{id}/state|cmd|ack. Anything else returns null. */
export function parseControllerTopic(topic: string): ParsedControllerTopic | null {
  const parts = topic.split('/');
  if (parts.length !== 3 || parts[0] !== CONTROLLER_TOPIC_PREFIX) return null;
  const [, controllerId, kind] = parts;
  if (!isControllerId(controllerId)) return null;
  if (kind !== 'state' && kind !== 'cmd' && kind !== 'ack') return null;
  return { controllerId, kind };
}

// ─── Thresholds (approved in Stage B) ─────────────────────────────────────────

export const LIVE_MAX_AGE_MS = 6_000;            // live:   telemetry age <= 6 s
export const OFFLINE_AFTER_MS = 30_000;          // stale:  6–30 s, offline: > 30 s
export const COMMAND_TIMEOUT_MS = 15_000;
export const HISTORY_INTERVAL_MS = 60_000;       // periodic history sample
export const HISTORY_MIN_CHANGE_GAP_MS = 5_000;  // upper bound for change-triggered samples
export const HISTORY_RETENTION_DAYS = 30;
export const SNAPSHOT_PERSIST_INTERVAL_MS = 30_000;
export const MAX_TELEMETRY_BYTES = 1024;

// ─── MQTT connection presence (D3.3, local Aedes broker only) ────────────────
// Connection presence is independent of the telemetry link state above.

export const PRESENCE_FLAP_THRESHOLD = 5;                  // ≥ 5 connections …
export const PRESENCE_FLAP_WINDOW_MS = 10 * 60_000;        // … within 10 minutes = flapping
export const PRESENCE_HISTORY_WINDOW_MS = 60 * 60_000;     // rolling "last hour" counters
export const PRESENCE_PERSIST_MIN_GAP_MS = 10_000;         // ≤ 1 presence write / controller / 10 s
export const PRESENCE_LOG_MIN_GAP_MS = 60_000;             // ≤ 1 activity-log entry / controller / minute
export const PRESENCE_EMIT_MIN_GAP_MS = 5_000;             // auth-failure-only updates (state changes emit at once)
export const PRESENCE_TAKEOVER_SETTLE_MS = 5_000;          // window linking a duplicate login to the old session's close
export const PRESENCE_LOOKUPS_PER_MINUTE = 30;             // DB reads for auth failures not already in memory

/**
 * Per-controller inbound flood guard (token bucket over state + ack messages). The firmware sends
 * telemetry every 2 s and on change; bursts up to TELEMETRY_BURST pass, the sustained rate is
 * capped at TELEMETRY_RATE_PER_S, and excess messages are dropped and counted (never processed).
 */
export const TELEMETRY_BURST = 10;
export const TELEMETRY_RATE_PER_S = 5;

export const DI_COUNT = 4;
export const DO_COUNT = 4;
export const AI_COUNT = 2;
export const AO_COUNT = 2;
export const AO_MIN_V = 0;
export const AO_MAX_V = 3.3;                      // prototype ESP32 DAC range — do not extend silently
export const AO_DAC_STEPS = 255;                  // 8-bit DAC
export const AO_CONFIRM_TOLERANCE_V = 0.02;

// ─── Model catalogue (registration) ───────────────────────────────────────────
// IO capability is defined per model here — never entered per controller. Counts reuse the
// constants the telemetry parser validates against, so a registered controller's IO
// configuration always matches what ingestion and the D2 dashboard accept. To support a new
// model, add it to CONTROLLER_MODELS and here (and extend the parser for its IO shape).

export interface ControllerIoConfig { di: number; do: number; ai: number; ao: number }
export interface ControllerModelSpec { label: string; io: ControllerIoConfig }

export const CONTROLLER_MODEL_CATALOG: Readonly<Record<ControllerModel, ControllerModelSpec>> = Object.freeze({
  'io-4di4do-2ai2ao': {
    label: 'ESP32 + EC200U I/O controller',
    io: { di: DI_COUNT, do: DO_COUNT, ai: AI_COUNT, ao: AO_COUNT },
  },
});

export const ioConfigForModel = (model: ControllerModel): ControllerIoConfig => ({ ...CONTROLLER_MODEL_CATALOG[model].io });

// ─── Per-controller I/O counts (0-to-N) ───────────────────────────────────────
// A controller built from a board profile with fewer (or more) channels than the model's
// 4 DI / 4 DO / 2 AI / 2 AO stores its own counts in controller.io. Each type may be 0 (an
// "Only AI" board has di = do = ao = 0) up to IO_LIMITS, with at least one channel in total.
// Controllers registered before this (no controller.io) keep the model's counts.

/** Upper bounds per type (same as the board profile pin lists and the SpaceIoT library). */
export const IO_LIMITS: Readonly<ControllerIoConfig> = Object.freeze({ di: 16, do: 16, ai: 8, ao: 2 });
export const IO_KINDS = ['di', 'do', 'ai', 'ao'] as const;
export type IoKind = (typeof IO_KINDS)[number];

/** Valid I/O counts (integers within IO_LIMITS, at least one channel), or null. */
export function normalizeIoCounts(raw: unknown): ControllerIoConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const out = {} as ControllerIoConfig;
  for (const k of IO_KINDS) {
    const v = r[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > IO_LIMITS[k]) return null;
    out[k] = v;
  }
  return out.di + out.do + out.ai + out.ao >= 1 ? out : null;
}

/** I/O counts described by a board profile's pin map (one channel per pin entry). */
export function ioCountsOfPins(pins: { di?: unknown[]; do?: unknown[]; ai?: unknown[]; ao?: unknown[] } | null | undefined): ControllerIoConfig {
  const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  return { di: n(pins?.di), do: n(pins?.do), ai: n(pins?.ai), ao: n(pins?.ao) };
}

/** The counts a controller works with: its stored counts when valid, otherwise its model's. */
export function effectiveIo(controller: { model?: unknown; io?: unknown } | null | undefined): ControllerIoConfig {
  const stored = normalizeIoCounts(controller?.io);
  if (stored) return stored;
  const model = (CONTROLLER_MODELS as readonly string[]).includes(controller?.model as string) ? (controller!.model as ControllerModel) : CONTROLLER_MODELS[0];
  return ioConfigForModel(model);
}

/** The counts of a controller built from this board profile (the model's when the profile has none). */
export function ioForProfile(profile: { pins?: unknown } | null | undefined, model: ControllerModel = CONTROLLER_MODELS[0]): ControllerIoConfig {
  return normalizeIoCounts(ioCountsOfPins(profile?.pins as Parameters<typeof ioCountsOfPins>[0])) ?? ioConfigForModel(model);
}

export const sameIo = (a: ControllerIoConfig, b: ControllerIoConfig): boolean => IO_KINDS.every((k) => a[k] === b[k]);
/** "0 DI · 0 DO · 4 AI · 0 AO". */
export const ioSummary = (io: ControllerIoConfig): string => IO_KINDS.map((k) => `${io[k]} ${k.toUpperCase()}`).join(' · ');

// ─── Registration identifiers ─────────────────────────────────────────────────

/**
 * Human asset ID ("Controller ID" in the UI), e.g. PH-ALPHA-01. Stored upper-case.
 * It is ONLY a management label: it is never an MQTT client ID, username, topic segment or
 * socket room — those always use the system-generated `c4g-…` controllerId.
 */
export const ASSET_ID_REGEX = /^[A-Z0-9][A-Z0-9_-]{1,39}$/;
export const normalizeAssetId = (value: string): string => value.trim().toUpperCase();

/** IMEI: exactly 15 digits with a valid Luhn check digit. */
export function isValidImei(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{15}$/.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    let d = value.charCodeAt(i) - 48;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

// ─── Link state ───────────────────────────────────────────────────────────────

export type ControllerLinkState = 'provisioning' | 'live' | 'stale' | 'offline';

/** Backend-observed link state from the time the backend last RECEIVED valid telemetry. */
export function computeLinkState(lastTelemetryAt: Date | number | undefined | null, now: number): ControllerLinkState {
  if (lastTelemetryAt === undefined || lastTelemetryAt === null) return 'provisioning';
  const at = typeof lastTelemetryAt === 'number' ? lastTelemetryAt : lastTelemetryAt.getTime();
  if (!Number.isFinite(at)) return 'provisioning';
  const age = now - at;
  if (age <= LIVE_MAX_AGE_MS) return 'live';
  if (age <= OFFLINE_AFTER_MS) return 'stale';
  return 'offline';
}

/**
 * MQTT last will of the 4G firmware (audit FW-04): `offline` (plain text, not retained) on
 * controllers/{id}/state, registered with AT+QMTCFG="will" before connecting. The broker publishes it
 * when the session dies without a DISCONNECT (4G drop, power loss), so the controller shows offline at
 * once instead of after OFFLINE_AFTER_MS. Plain text because AT string parameters cannot carry quotes.
 */
export const OFFLINE_WILL_PAYLOAD = 'offline';

/** True only for the exact last-will payload (never for telemetry, which is a JSON object). */
export function isOfflineWill(raw: Buffer | string): boolean {
  const size = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.length;
  if (size === 0 || size > 16) return false;
  return (typeof raw === 'string' ? raw : raw.toString('utf8')).trim() === OFFLINE_WILL_PAYLOAD;
}

/** Generic NetworkDevice.status value for a link state (only existing enum values). */
export function genericStatusFor(link: ControllerLinkState): 'provisioning' | 'online' | 'offline' {
  if (link === 'provisioning') return 'provisioning';
  return link === 'offline' ? 'offline' : 'online';
}

/** The firmware's uptime counter restarts at boot; a decrease means the controller rebooted. */
export function detectReboot(previousUptimeS: number | undefined, currentUptimeS: number): boolean {
  return typeof previousUptimeS === 'number' && currentUptimeS < previousUptimeS;
}

// ─── Telemetry ────────────────────────────────────────────────────────────────

export interface ControllerState {
  di: boolean[];
  do: boolean[];
  aiV: number[];
  aoV: number[];
  uptimeS: number;
}

export interface ControllerTelemetry extends ControllerState {
  /** Optional fields a future firmware may report. Absent today — never invented. */
  firmwareVersion?: string;
  rssiDbm?: number;
  csq?: number;
  /** Network operator name from `AT+COPS?` (`op`). */
  operator?: string;
  /** Modem supply voltage in millivolts from `AT+CBC` (`vbat_mv`). */
  supplyMv?: number;
  /** Firmware wire-protocol version (`proto`). Absent = 1 (prototype: text commands, no ACK). */
  protocolVersion?: number;
}

/** Latest cellular diagnostics seen in telemetry (kept in memory only; never invented). */
export interface ControllerCellular {
  rssiDbm?: number;
  csq?: number;
  operator?: string;
  supplyMv?: number;
}

/** The cellular fields present in one telemetry message, or null when it reported none. */
export function cellularFrom(t: ControllerTelemetry): ControllerCellular | null {
  const out: ControllerCellular = {};
  if (t.rssiDbm !== undefined) out.rssiDbm = t.rssiDbm;
  if (t.csq !== undefined) out.csq = t.csq;
  if (t.operator !== undefined) out.operator = t.operator;
  if (t.supplyMv !== undefined) out.supplyMv = t.supplyMv;
  return Object.keys(out).length ? out : null;
}

export const OPERATOR_REGEX =/^[A-Za-z0-9][\w .&+()'-]{0,31}$/;
export const SUPPLY_MV_MIN = 2500;
export const SUPPLY_MV_MAX = 30000;

export type TelemetryParseResult =
  | { ok: true; telemetry: ControllerTelemetry }
  | { ok: false; reason: string };

const MAX_UPTIME_S = 10 * 365 * 24 * 3600;

// A type the controller does not have (count 0) may be sent as [] or left out.
const absentWhenEmpty = (value: unknown, count: number) => count === 0 && value === undefined;

function parseBits(value: unknown, count: number, name: string): boolean[] | string {
  if (absentWhenEmpty(value, count)) return [];
  if (!Array.isArray(value) || value.length !== count) return `${name} must be an array of ${count}`;
  const out: boolean[] = [];
  for (const v of value) {
    if (v === 0 || v === false) out.push(false);
    else if (v === 1 || v === true) out.push(true);
    else return `${name} values must be 0/1`;
  }
  return out;
}

function parseNumbers(value: unknown, count: number, name: string, min: number, max: number): number[] | string {
  if (absentWhenEmpty(value, count)) return [];
  if (!Array.isArray(value) || value.length !== count) return `${name} must be an array of ${count}`;
  const out: number[] = [];
  for (const v of value) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return `${name} values must be finite numbers`;
    if (v < min || v > max) return `${name} value out of range`;
    out.push(v);
  }
  return out;
}

/** The model's 4 DI / 4 DO / 2 AI / 2 AO, used when no per-controller counts are given. */
export const DEFAULT_IO: Readonly<ControllerIoConfig> = Object.freeze({ di: DI_COUNT, do: DO_COUNT, ai: AI_COUNT, ao: AO_COUNT });

/**
 * Strictly validate a raw state payload from the firmware. Never throws. Each array must have
 * exactly the controller's count (`io`, default 4/4/2/2); a type with count 0 may be [] or absent.
 */
export function parseTelemetry(raw: Buffer | string, io: ControllerIoConfig = DEFAULT_IO): TelemetryParseResult {
  const size = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.length;
  if (size === 0) return { ok: false, reason: 'empty payload' };
  if (size > MAX_TELEMETRY_BYTES) return { ok: false, reason: 'payload too large' };

  let data: unknown;
  try {
    data = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid JSON' };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { ok: false, reason: 'payload must be a JSON object' };
  }
  const d = data as Record<string, unknown>;

  const di = parseBits(d.di, io.di, 'di');
  if (typeof di === 'string') return { ok: false, reason: di };
  const dout = parseBits(d.do, io.do, 'do');
  if (typeof dout === 'string') return { ok: false, reason: dout };
  // AI range is a sanity bound only: firmware AI_TERMINAL_SCALE may scale beyond 0–3.3 V.
  const aiV = parseNumbers(d.ai_v, io.ai, 'ai_v', -1, 1000);
  if (typeof aiV === 'string') return { ok: false, reason: aiV };
  const aoV = parseNumbers(d.ao_v, io.ao, 'ao_v', AO_MIN_V, AO_MAX_V + 0.05);
  if (typeof aoV === 'string') return { ok: false, reason: aoV };

  const up = d.uptime_s;
  if (typeof up !== 'number' || !Number.isInteger(up) || up < 0 || up > MAX_UPTIME_S) {
    return { ok: false, reason: 'uptime_s must be a non-negative integer' };
  }

  const telemetry: ControllerTelemetry = { di, do: dout, aiV, aoV, uptimeS: up };

  // Optional future fields: accepted only when well-formed, silently ignored otherwise.
  if (typeof d.fw === 'string' && /^[\w.\-+]{1,32}$/.test(d.fw)) telemetry.firmwareVersion = d.fw;
  if (typeof d.rssi_dbm === 'number' && Number.isInteger(d.rssi_dbm) && d.rssi_dbm >= -140 && d.rssi_dbm <= 0) {
    telemetry.rssiDbm = d.rssi_dbm;
  }
  if (typeof d.csq === 'number' && Number.isInteger(d.csq) && ((d.csq >= 0 && d.csq <= 31) || d.csq === 99)) {
    telemetry.csq = d.csq;
  }
  if (typeof d.proto === 'number' && Number.isInteger(d.proto) && d.proto >= 1 && d.proto <= MAX_PROTOCOL_VERSION) {
    telemetry.protocolVersion = d.proto;
  }
  if (typeof d.op === 'string' && OPERATOR_REGEX.test(d.op.trim())) telemetry.operator = d.op.trim();
  if (typeof d.vbat_mv === 'number' && Number.isInteger(d.vbat_mv) && d.vbat_mv >= SUPPLY_MV_MIN && d.vbat_mv <= SUPPLY_MV_MAX) {
    telemetry.supplyMv = d.vbat_mv;
  }
  return { ok: true, telemetry };
}

// ─── Channel configuration (tags, units, scaling, DO feedback) ───────────────
// Display metadata plus (Phase 2A) alarm rules. It never changes what the firmware reports, how
// telemetry is validated or how commands are confirmed; the raw volts stay the stored and
// confirmed values. Engineering values are computed from the reported terminal volts, in the UI
// for display and in services/controllerAlarmRules.ts for alarm evaluation (same formula).

export const CHANNEL_TAG_MAX = 40;
export const CHANNEL_STATE_TEXT_MAX = 20;
export const CHANNEL_UNIT_MAX = 12;

export const CHANNEL_ALARM_MESSAGE_MAX = 120;
/** DI alarm state: alarm while the input is HIGH, while it is LOW, or never. */
export const DI_ALARM_STATES = ['HIGH', 'LOW', 'NONE'] as const;
export type DiAlarmState = (typeof DI_ALARM_STATES)[number];
/** Severities an engineer may pick for a DI alarm (subset of alarmDomain ALARM_SEVERITIES). */
export const DI_ALARM_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'WARNING'] as const;
export type DiAlarmSeverity = (typeof DI_ALARM_SEVERITIES)[number];

export interface DigitalInputChannel {
  tag?: string; onText?: string; offText?: string;
  /** Phase 2A alarm rule. Absent / NONE = no alarm. */
  alarmOnState?: DiAlarmState;
  alarmSeverity?: DiAlarmSeverity;
  alarmMessage?: string;
}
export interface DigitalOutputChannel { tag?: string; /** 1-based DI that confirms this output's equipment is running. */ feedbackDi?: number }
export interface AnalogInputChannel {
  tag?: string;
  unit?: string;
  /** Linear scaling: terminal volts inMin…inMax map to outMin…outMax. All four or none. */
  inMin?: number; inMax?: number; outMin?: number; outMax?: number;
  decimals?: number;
  /**
   * Phase 2A alarm limits, in ENGINEERING units (the scaled value; volts when unscaled).
   * Each limit is optional; set ones must be ordered lowLow < low < high < highHigh.
   * deadband (>= 0): an active limit alarm clears only once the value is back past the limit
   * by more than the deadband. Nothing is evaluated unless alarmsEnabled is true.
   */
  alarmsEnabled?: boolean;
  lowLow?: number; low?: number; high?: number; highHigh?: number;
  deadband?: number;
}
export interface ControllerChannels {
  di: DigitalInputChannel[];
  do: DigitalOutputChannel[];
  ai: AnalogInputChannel[];
}

// ─── Firmware protocol v2: command IDs and acknowledgements ──────────────────
//
// v1 (prototype, no `proto` in telemetry): commands are text "DO1=1" / "AO2=1.65"; no ACK.
// v2 (`"proto":2` in telemetry): commands are JSON {"id","ch","v"} and the firmware publishes
// {"id","st":"ok"|"rejected","code"?} on controllers/{id}/ack after validating and applying it.
// An ACK means the firmware ACCEPTED and wrote the output; CONFIRMED still requires telemetry
// that reports the requested state (an ACK is never treated as proof of the physical output).

export const PROTOCOL_V2 = 2;
export const MAX_PROTOCOL_VERSION = 9;
export const MAX_ACK_BYTES = 256;
export const COMMAND_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACK_CODE_REGEX = /^[a-z0-9_]{1,32}$/;

/** Exact payload to publish for a validated command, by firmware protocol version. */
export function buildCommandPayload(cmd: ValidatedCommand, commandId: string, protocolVersion: number | undefined): string {
  if ((protocolVersion ?? 1) < PROTOCOL_V2) return cmd.payload; // prototype text format, unchanged
  return JSON.stringify({ id: commandId, ch: cmd.channel, v: cmd.requestedValue });
}

export interface CommandAck {
  commandId: string;
  accepted: boolean;
  /** Firmware reason code for a rejection (lowercase identifier only). */
  code?: string;
}

export type AckParseResult = { ok: true; ack: CommandAck } | { ok: false; reason: string };

/** Strictly validate an ACK payload. Never throws. */
export function parseCommandAck(raw: Buffer | string): AckParseResult {
  const size = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.length;
  if (size === 0 || size > MAX_ACK_BYTES) return { ok: false, reason: 'ack size invalid' };
  let data: unknown;
  try { data = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')); } catch { return { ok: false, reason: 'ack invalid JSON' }; }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { ok: false, reason: 'ack must be a JSON object' };
  const d = data as Record<string, unknown>;
  if (typeof d.id !== 'string' || !COMMAND_ID_REGEX.test(d.id)) return { ok: false, reason: 'ack id invalid' };
  if (d.st !== 'ok' && d.st !== 'rejected') return { ok: false, reason: 'ack st must be ok or rejected' };
  const ack: CommandAck = { commandId: d.id, accepted: d.st === 'ok' };
  if (d.code !== undefined) {
    if (typeof d.code !== 'string' || !ACK_CODE_REGEX.test(d.code)) return { ok: false, reason: 'ack code invalid' };
    ack.code = d.code;
  }
  return { ok: true, ack };
}

// ─── Commands ─────────────────────────────────────────────────────────────────

/** Every channel a command may name (DO1–DO16, AO1–AO2); a controller accepts only its own. */
export type CommandChannel = `DO${number}` | `AO${number}`;
export const COMMAND_CHANNELS: readonly CommandChannel[] = Object.freeze([
  ...Array.from({ length: IO_LIMITS.do }, (_, i) => `DO${i + 1}` as CommandChannel),
  ...Array.from({ length: IO_LIMITS.ao }, (_, i) => `AO${i + 1}` as CommandChannel),
]);

export interface ValidatedCommand {
  channel: CommandChannel;
  kind: 'digital' | 'analog';
  index: number;            // 0-based array index into do[] / ao_v[]
  requestedValue: number;   // DO: 0|1, AO: volts rounded to 0.01
  expectedValue: number;    // value the controller is expected to report (AO quantized to DAC steps)
  payload: string;          // exact firmware command string, built server-side only
}

export type CommandValidationResult =
  | { ok: true; command: ValidatedCommand }
  /** code: the controller has no outputs of the requested type (other errors: INVALID_COMMAND). */
  | { ok: false; error: string; code?: 'NO_DIGITAL_OUTPUTS' | 'NO_ANALOG_OUTPUTS' };

/** Value the ESP32 8-bit DAC will actually produce and report for a requested AO voltage. */
export function quantizeAo(volts: number): number {
  const code = Math.round((volts / AO_MAX_V) * AO_DAC_STEPS);
  return (code / AO_DAC_STEPS) * AO_MAX_V;
}

const range = (prefix: string, n: number) => (n === 1 ? `${prefix}1` : `${prefix}1–${prefix}${n}`);
/** "DO1–DO4, AO1, AO2" for the outputs this controller has. */
function outputChannelsText(io: ControllerIoConfig): string {
  const parts: string[] = [];
  if (io.do > 0) parts.push(range('DO', io.do));
  for (let i = 1; i <= io.ao; i++) parts.push(`AO${i}`);
  return parts.join(', ');
}

/**
 * Validate a command request against the controller's outputs (`io`, default 4/4/2/2). Strings,
 * NaN, Infinity, out-of-range values and channels the controller does not have are rejected
 * (never clamped).
 */
export function validateCommand(input: { channel?: unknown; value?: unknown }, io: ControllerIoConfig = DEFAULT_IO): CommandValidationResult {
  const { channel, value } = input;
  const m = typeof channel === 'string' ? /^(DO|AO)([1-9]\d?)$/.exec(channel) : null;
  if (m && m[1] === 'DO' && io.do === 0) {
    return { ok: false, code: 'NO_DIGITAL_OUTPUTS', error: 'this controller has no digital outputs' };
  }
  if (m && m[1] === 'AO' && io.ao === 0) {
    return { ok: false, code: 'NO_ANALOG_OUTPUTS', error: 'this controller has no analog outputs' };
  }
  if (!m || Number(m[2]) > (m[1] === 'DO' ? io.do : io.ao)) {
    const allowed = outputChannelsText(io);
    return { ok: false, error: allowed ? `channel must be one of ${allowed}` : 'this controller has no outputs' };
  }
  const ch = channel as CommandChannel;
  const index = Number(m[2]) - 1;

  if (ch.startsWith('DO')) {
    let bit: number;
    if (value === true || value === 1) bit = 1;
    else if (value === false || value === 0) bit = 0;
    else return { ok: false, error: 'digital output value must be 0 or 1' };
    return {
      ok: true,
      command: { channel: ch, kind: 'digital', index, requestedValue: bit, expectedValue: bit, payload: `${ch}=${bit}` },
    };
  }

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, error: 'analog output value must be a number' };
  }
  if (value < AO_MIN_V || value > AO_MAX_V) {
    return { ok: false, error: `analog output must be between ${AO_MIN_V} and ${AO_MAX_V} V` };
  }
  const volts = Math.round(value * 100) / 100;
  return {
    ok: true,
    command: {
      channel: ch, kind: 'analog', index,
      requestedValue: volts,
      expectedValue: quantizeAo(volts),
      payload: `${ch}=${volts.toFixed(2)}`,
    },
  };
}

/** Reported value for a command's channel in a telemetry snapshot. */
export function observedValue(channel: CommandChannel, state: ControllerState): number {
  const index = Number(channel.slice(2)) - 1;
  return channel.startsWith('DO') ? (state.do[index] ? 1 : 0) : state.aoV[index];
}

/**
 * Does this telemetry report the commanded state?
 * DO must match exactly; AO must be within ±AO_CONFIRM_TOLERANCE_V of the quantized expected value.
 * Without a firmware command-ID echo this is state correlation, not a true acknowledgement.
 */
export function telemetryConfirmsCommand(
  command: { channel: CommandChannel; expectedValue: number },
  state: ControllerState
): boolean {
  const observed = observedValue(command.channel, state);
  if (command.channel.startsWith('DO')) return observed === command.expectedValue;
  return Math.abs(observed - command.expectedValue) <= AO_CONFIRM_TOLERANCE_V + 1e-9;
}

// ─── History sampling ─────────────────────────────────────────────────────────

export type SampleReason = 'interval' | 'change' | 'reboot';

/** Has a DI/DO/AO output-relevant value changed? (AI noise alone is not a change.) */
export function stateChanged(prev: ControllerState | undefined, next: ControllerState): boolean {
  if (!prev) return true;
  if (prev.di.length !== next.di.length || prev.do.length !== next.do.length || prev.aoV.length !== next.aoV.length) return true;
  for (let i = 0; i < next.di.length; i++) if (prev.di[i] !== next.di[i]) return true;
  for (let i = 0; i < next.do.length; i++) if (prev.do[i] !== next.do[i]) return true;
  for (let i = 0; i < next.aoV.length; i++) if (Math.abs(prev.aoV[i] - next.aoV[i]) > AO_CONFIRM_TOLERANCE_V) return true;
  return false;
}

/**
 * Decide whether to write a history sample. Bounded: change-triggered samples are written
 * at most once per HISTORY_MIN_CHANGE_GAP_MS; otherwise one sample per HISTORY_INTERVAL_MS.
 */
export function historySampleReason(opts: {
  now: number;
  lastSampleAt?: number;
  lastSampledState?: ControllerState;
  state: ControllerState;
  rebooted: boolean;
}): SampleReason | null {
  const { now, lastSampleAt, lastSampledState, state, rebooted } = opts;
  if (lastSampleAt === undefined) return rebooted ? 'reboot' : 'interval';
  const since = now - lastSampleAt;
  if (since >= HISTORY_INTERVAL_MS) return rebooted ? 'reboot' : 'interval';
  if (since < HISTORY_MIN_CHANGE_GAP_MS) return null;
  if (rebooted) return 'reboot';
  if (stateChanged(lastSampledState, state)) return 'change';
  return null;
}

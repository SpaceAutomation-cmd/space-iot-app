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
  /** Firmware wire-protocol version (`proto`). Absent = 1 (prototype: text commands, no ACK). */
  protocolVersion?: number;
}

export type TelemetryParseResult =
  | { ok: true; telemetry: ControllerTelemetry }
  | { ok: false; reason: string };

const MAX_UPTIME_S = 10 * 365 * 24 * 3600;

function parseBits(value: unknown, count: number, name: string): boolean[] | string {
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
  if (!Array.isArray(value) || value.length !== count) return `${name} must be an array of ${count}`;
  const out: number[] = [];
  for (const v of value) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return `${name} values must be finite numbers`;
    if (v < min || v > max) return `${name} value out of range`;
    out.push(v);
  }
  return out;
}

/** Strictly validate a raw state payload from the firmware. Never throws. */
export function parseTelemetry(raw: Buffer | string): TelemetryParseResult {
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

  const di = parseBits(d.di, DI_COUNT, 'di');
  if (typeof di === 'string') return { ok: false, reason: di };
  const dout = parseBits(d.do, DO_COUNT, 'do');
  if (typeof dout === 'string') return { ok: false, reason: dout };
  // AI range is a sanity bound only: firmware AI_TERMINAL_SCALE may scale beyond 0–3.3 V.
  const aiV = parseNumbers(d.ai_v, AI_COUNT, 'ai_v', -1, 1000);
  if (typeof aiV === 'string') return { ok: false, reason: aiV };
  const aoV = parseNumbers(d.ao_v, AO_COUNT, 'ao_v', AO_MIN_V, AO_MAX_V + 0.05);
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
  return { ok: true, telemetry };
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

export const COMMAND_CHANNELS = ['DO1', 'DO2', 'DO3', 'DO4', 'AO1', 'AO2'] as const;
export type CommandChannel = (typeof COMMAND_CHANNELS)[number];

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
  | { ok: false; error: string };

/** Value the ESP32 8-bit DAC will actually produce and report for a requested AO voltage. */
export function quantizeAo(volts: number): number {
  const code = Math.round((volts / AO_MAX_V) * AO_DAC_STEPS);
  return (code / AO_DAC_STEPS) * AO_MAX_V;
}

/** Validate a command request. Strings, NaN, Infinity and out-of-range values are rejected (never clamped). */
export function validateCommand(input: { channel?: unknown; value?: unknown }): CommandValidationResult {
  const { channel, value } = input;
  if (typeof channel !== 'string' || !(COMMAND_CHANNELS as readonly string[]).includes(channel)) {
    return { ok: false, error: 'channel must be one of DO1–DO4, AO1, AO2' };
  }
  const ch = channel as CommandChannel;
  const index = Number(ch.slice(2)) - 1;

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
  for (let i = 0; i < DI_COUNT; i++) if (prev.di[i] !== next.di[i]) return true;
  for (let i = 0; i < DO_COUNT; i++) if (prev.do[i] !== next.do[i]) return true;
  for (let i = 0; i < AO_COUNT; i++) if (Math.abs(prev.aoV[i] - next.aoV[i]) > AO_CONFIRM_TOLERANCE_V) return true;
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

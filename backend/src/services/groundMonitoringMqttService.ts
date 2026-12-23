import mqtt, { IClientOptions, MqttClient } from 'mqtt';
import crypto from 'crypto';
import { GroundTelemetry as GroundTelemetryModel, IGroundTelemetry } from '../models/GroundTelemetry';
import { requireRegisteredGroundSites } from './groundSiteAccess';
import { DEVICE_COMMANDS } from './glt500tCalibration';
import type { DeviceCalibration, RestoreKey } from './groundCalibrationStore';

/**
 * Ground Monitoring (GLT500T groundwater controllers, firmware v2.0.1) on the private HiveMQ Cloud
 * broker. The browser never talks MQTT: this service subscribes with the backend's credentials,
 * caches the latest state per site and forwards it over authenticated Socket.IO rooms; commands
 * go out only through POST /api/ground-monitoring/command (RBAC, rate limit, ActivityLog).
 *
 * Topics (prefix = GROUND_MQTT_TOPIC_PREFIX, default capuf/glt500t; site topic = {prefix}/{siteId}):
 *   {prefix}/{siteId}                   telemetry JSON (TELEMETRY_NUMBER_FIELDS / TELEMETRY_TEXT_FIELDS)
 *   {prefix}/{siteId}/status            LWT 'online' / 'offline'
 *   {prefix}/{siteId}/calibration/ack   { key, value, result, reason?, cal_count? }
 *   {prefix}/{siteId}/calibration/cmd   AIR_CAL=<V> / WIRE=<m> / CASING=<m> / CORRECTION=<±m> / DENSITY=<kg/m³>, published here
 *                                       (QoS 1, not retained; limits in services/glt500tCalibration.ts DEVICE_COMMANDS)
 *
 * Socket.IO (rooms from groundSiteRoom / GROUND_BROKER_ROOM, joined in sockets/groundMonitoringSocket.ts):
 *   groundTelemetry  ground:{siteTopic}   { siteTopic, siteId, receivedAt, retained, telemetry }
 *   groundStatus     ground:{siteTopic}   { siteTopic, siteId, receivedAt, retained, status }
 *   groundAck        ground:{siteTopic}   { siteTopic, siteId, receivedAt, ack, commandId }
 *   groundBroker     ground-monitoring    { configured, connected, state, prefix, at }
 *
 * Historian: valid, non-retained telemetry is also stored permanently in MongoDB (models/
 * GroundTelemetry.ts, no TTL) for Reports › Groundwater Monitoring, throttled per site (see
 * historySaveReason). Writes are fire-and-forget: a database error is logged and never delays or
 * stops the live MQTT → Socket.IO stream.
 *
 * Credentials come only from the environment and are never logged or sent to a client.
 * Single backend instance (like the 4G controllers): the cache and pending commands live in memory.
 *
 * Calibration auto-restore (MongoDB GroundSensorCalibration is the source of truth): when a
 * registered site's controller comes online (live "online"), reboots (uptime_s went down) or reports
 * calibration fields (air_zero_v, wire_length_m, casing_height_m, correction_m, water_density_kg_m3)
 * that differ from the saved record by more than CALIBRATION_MATCH_TOLERANCE, the saved values are
 * pushed back as AIR_CAL=<V> / WIRE / CASING / CORRECTION / DENSITY commands and audited as
 * GROUND_CALIBRATION_AUTO_RESTORED. Controller values never flow back into MongoDB. Throttled per
 * site (GROUND_CALIBRATION_RESTORE_COOLDOWN_MS, at most RESTORE_MAX_ATTEMPTS an hour); skipped while
 * a user command is pending and for GROUND_CALIBRATION_RESTORE_GRACE_MS after any user calibration
 * command or ack (so a fresh Air Calibration is not undone before the dashboard saves it); a key the
 * controller rejects as unknown is not sent again. GROUND_CALIBRATION_AUTO_RESTORE=true|false sets it
 * explicitly; unset, it is on only when NODE_ENV=production (off in development and test).
 *
 * Site registry (models/GroundSite.ts, loaded by services/groundSiteAccess.ts syncGroundSiteRegistry):
 * with GROUND_REQUIRE_REGISTERED_SITES=true (production default) messages from a site topic that is
 * not registered and enabled are dropped before they reach the cache, Socket.IO or the historian.
 * Registered sites are never evicted from the cache; at most MAX_UNREGISTERED_SITES unregistered
 * sites are cached (oldest evicted first), so unknown topics cannot reset a registered site's
 * historian throttle.
 */

// ─── Protocol (pure, exported for tests) ─────────────────────────────────────

export const DEFAULT_GROUND_TOPIC_PREFIX = 'capuf/glt500t';
const PREFIX_REGEX = /^(?!(?:.*\/)?\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,4}$/;
/** One topic segment: letters, digits, '.', '_', '-' (not '.' or '..'), at most 64 characters. */
export const SITE_ID_REGEX = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/;

export const GROUND_BROKER_ROOM = 'ground-monitoring';
export const groundSiteRoom = (siteTopic: string): string => `ground:${siteTopic}`;

/** The configured topic prefix, or the default when unset or malformed (wildcards are never accepted). */
export function groundTopicPrefix(env: NodeJS.ProcessEnv = process.env): string {
  const raw = String(env.GROUND_MQTT_TOPIC_PREFIX ?? '').trim().replace(/^\/+|\/+$/g, '');
  return raw && raw.length <= 96 && PREFIX_REGEX.test(raw) ? raw : DEFAULT_GROUND_TOPIC_PREFIX;
}

export type GroundTopicKind = 'telemetry' | 'status' | 'ack';
export interface ParsedGroundTopic { kind: GroundTopicKind; siteId: string; siteTopic: string }

/** Classify an incoming topic; anything outside the three subscribed shapes is null. */
export function parseGroundTopic(topic: unknown, prefix: string): ParsedGroundTopic | null {
  if (typeof topic !== 'string' || !topic.startsWith(`${prefix}/`)) return null;
  const parts = topic.slice(prefix.length + 1).split('/');
  const siteId = parts[0];
  if (!SITE_ID_REGEX.test(siteId)) return null;
  const siteTopic = `${prefix}/${siteId}`;
  if (parts.length === 1) return { kind: 'telemetry', siteId, siteTopic };
  if (parts.length === 2 && parts[1] === 'status') return { kind: 'status', siteId, siteTopic };
  if (parts.length === 3 && parts[1] === 'calibration' && parts[2] === 'ack') return { kind: 'ack', siteId, siteTopic };
  return null;
}

/** A site topic as clients send it ({prefix}/{siteId}); null if it is not one. */
export function normalizeSiteTopic(raw: unknown, prefix: string): { siteTopic: string; siteId: string } | null {
  if (typeof raw !== 'string') return null;
  const parsed = parseGroundTopic(raw.trim(), prefix);
  return parsed && parsed.kind === 'telemetry' ? { siteTopic: parsed.siteTopic, siteId: parsed.siteId } : null;
}

export const TELEMETRY_NUMBER_FIELDS = [
  'water_level_bgl_m', 'temperature_c', 'level_voltage_v', 'temperature_voltage_v', 'depth_m',
  'wire_length_m', 'casing_height_m', 'correction_m', 'air_zero_v', 'uptime_s', 'cal_count', 'seq', 'signal_csq',
  'head_m', 'dtw_m', 'noise_mv', 'water_density_kg_m3',
] as const;
export const TELEMETRY_TEXT_FIELDS = ['level_status', 'temperature_status', 'field_status', 'fw'] as const;
export type GroundTelemetry = Partial<Record<(typeof TELEMETRY_NUMBER_FIELDS)[number], number>
  & Record<(typeof TELEMETRY_TEXT_FIELDS)[number], string>>;

const MAX_PAYLOAD_BYTES = 4096;
const TEXT_REGEX = /^[\x20-\x7E]{0,48}$/;

function parseJsonObject(payload: Buffer | string): Record<string, unknown> | null {
  const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload);
  if (Buffer.byteLength(text) > MAX_PAYLOAD_BYTES) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const finite = (v: unknown): number | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '' && /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(v.trim())) {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
};

/** Telemetry JSON → the known fields only (numbers finite, texts short printable ASCII); null if none. */
export function parseTelemetry(payload: Buffer | string): GroundTelemetry | null {
  const obj = parseJsonObject(payload);
  if (!obj) return null;
  const out: Record<string, number | string> = {};
  for (const k of TELEMETRY_NUMBER_FIELDS) {
    const n = finite(obj[k]);
    if (n !== undefined) out[k] = n;
  }
  for (const k of TELEMETRY_TEXT_FIELDS) {
    const v = obj[k];
    if (typeof v === 'string' && TEXT_REGEX.test(v)) out[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = String(v);
  }
  return Object.keys(out).length ? out as GroundTelemetry : null;
}

/** LWT / birth message: 'online' | 'offline' (plain text, a JSON string, or { status }); else null. */
export function parseStatus(payload: Buffer | string): 'online' | 'offline' | null {
  const text = (Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload)).trim();
  if (text.length > 256) return null;
  let word: unknown = text;
  if (text.startsWith('{') || text.startsWith('"')) {
    try {
      const v = JSON.parse(text);
      word = typeof v === 'string' ? v : v && typeof v === 'object' ? (v.status ?? v.state) : null;
    } catch {
      return null;
    }
  }
  const w = String(word ?? '').trim().toLowerCase();
  return w === 'online' || w === 'offline' ? w : null;
}

export interface GroundAck {
  key: string;
  value: number | string | null;
  result: string;
  /** result is ok / accepted / applied / saved / success. */
  accepted: boolean;
  reason?: string;
  cal_count?: number;
}
const ACCEPTED_RESULTS = new Set(['ok', 'accepted', 'applied', 'saved', 'success']);

/** Calibration ACK JSON → a typed ack; null when key or result is missing or malformed. */
export function parseAck(payload: Buffer | string): GroundAck | null {
  const obj = parseJsonObject(payload);
  if (!obj) return null;
  const key = typeof obj.key === 'string' ? obj.key.trim().toUpperCase() : '';
  const result = typeof obj.result === 'string' ? obj.result.trim() : '';
  if (!/^[A-Z_]{1,24}$/.test(key) || !/^[A-Za-z_ -]{1,24}$/.test(result)) return null;
  const num = finite(obj.value);
  const value = num !== undefined ? num : typeof obj.value === 'string' && TEXT_REGEX.test(obj.value) ? obj.value : null;
  const ack: GroundAck = { key, value, result, accepted: ACCEPTED_RESULTS.has(result.toLowerCase()) };
  if (typeof obj.reason === 'string' && obj.reason.trim()) ack.reason = obj.reason.replace(/[^\x20-\x7E]/g, '').slice(0, 200);
  const cal = finite(obj.cal_count);
  if (cal !== undefined) ack.cal_count = cal;
  return ack;
}

/**
 * The controller's calibration commands and their limits: AIR_CAL (open-air zero, V, or the word
 * START for the controller's 30-second routine), WIRE, CASING (m), CORRECTION (signed m) and
 * DENSITY (kg/m³). One definition, shared with the dashboard and firmware
 * (services/glt500tCalibration.ts DEVICE_COMMANDS).
 */
export const GROUND_COMMANDS = DEVICE_COMMANDS;
export type GroundCommandKey = keyof typeof GROUND_COMMANDS;
export const GROUND_COMMAND_KEYS = Object.keys(GROUND_COMMANDS) as GroundCommandKey[];

export type CommandValidation =
  | { ok: true; key: GroundCommandKey; value: number | string; payload: string }
  | { ok: false; code: 'COMMAND_INVALID' | 'VALUE_INVALID' | 'VALUE_OUT_OF_RANGE'; message: string };

/**
 * KEY=<value> for one of GROUND_COMMAND_KEYS. The value must be a JSON number, rounded to the key's
 * decimals (AIR_CAL 4 = 0.1 mV, DENSITY 1, lengths 3 = mm); the range is checked on the rounded value,
 * which is what the device receives. AIR_CAL also takes the string 'START' (AIR_CAL=START).
 */
export function validateGroundCommand(command: unknown, value: unknown): CommandValidation {
  const key = typeof command === 'string' ? command.trim().toUpperCase() : '';
  if (!(GROUND_COMMAND_KEYS as string[]).includes(key)) {
    return { ok: false, code: 'COMMAND_INVALID', message: `command must be one of ${GROUND_COMMAND_KEYS.join(', ')}.` };
  }
  const spec = GROUND_COMMANDS[key as GroundCommandKey];
  if (spec.word && typeof value === 'string' && value.trim().toUpperCase() === spec.word) {
    return { ok: true, key: key as GroundCommandKey, value: spec.word, payload: `${key}=${spec.word}` };
  }
  const unit = spec.unit === 'V' ? 'volts' : spec.unit === 'm' ? 'metres' : spec.unit;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    const word = spec.word ? ` or "${spec.word}"` : '';
    return { ok: false, code: 'VALUE_INVALID', message: `${spec.label} must be a number (${unit})${word}.` };
  }
  const f = 10 ** spec.decimals;
  const rounded = Math.round(value * f) / f || 0;
  if (rounded < spec.min || rounded > spec.max) {
    return { ok: false, code: 'VALUE_OUT_OF_RANGE', message: `${spec.label} must be between ${spec.min} and ${spec.max} ${spec.unit}.` };
  }
  return { ok: true, key: key as GroundCommandKey, value: rounded, payload: `${key}=${rounded.toFixed(spec.decimals)}` };
}

// ─── Historian throttling (pure, exported for tests) ─────────────────────────

export const DEFAULT_HISTORY_INTERVAL_SEC = 60;
/** A water-level move of at least this much (metres) since the last stored point is stored at once. */
export const HISTORY_BGL_DELTA_M = 0.05;

/** GROUND_HISTORY_SAVE_INTERVAL_SEC (whole seconds, 1..86400) in ms; default 60 s when unset or invalid. */
export function historySaveIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.GROUND_HISTORY_SAVE_INTERVAL_SEC ?? '').trim();
  const n = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
  return (n >= 1 && n <= 86_400 ? n : DEFAULT_HISTORY_INTERVAL_SEC) * 1000;
}

export const DEFAULT_STATUS_SAVE_DEBOUNCE_MS = 30_000;

/**
 * GROUND_STATUS_SAVE_DEBOUNCE_MS: the least time between two status-triggered (level_status /
 * temperature_status) immediate writes per site. Default 30 s; 0 disables the debounce; whole
 * milliseconds up to 86400000, anything else falls back to the default.
 */
export function statusSaveDebounceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.GROUND_STATUS_SAVE_DEBOUNCE_MS ?? '').trim();
  const n = /^\d{1,8}$/.test(raw) ? Number(raw) : NaN;
  return n >= 0 && n <= 86_400_000 ? n : DEFAULT_STATUS_SAVE_DEBOUNCE_MS;
}

/** What was stored last for a site (the throttle's memory). */
export interface HistoryMark {
  at: number;
  /** When the last status-triggered write happened (for the status debounce). */
  statusSavedAt?: number;
  bgl?: number;
  levelStatus?: string;
  temperatureStatus?: string;
  calCount?: number;
}

export type HistorySaveReason = 'first' | 'interval' | 'status' | 'calibration' | 'level';

/**
 * Should this reading be stored? 'first' for a site with nothing stored since start-up; then a
 * status change (level_status / temperature_status), a cal_count change, a water-level move of
 * >= 0.05 m from the last STORED point, or the save interval elapsed. null = skip.
 *
 * A status change counts only when statusDebounceMs has passed since the last status-triggered
 * write (a floating ADC input can flip its status many times a minute); the reading is still
 * stored for any other reason (cal_count, level move, interval). 0 = no debounce.
 */
export function historySaveReason(
  last: HistoryMark | undefined, t: GroundTelemetry, now: number, intervalMs: number, statusDebounceMs = 0,
): HistorySaveReason | null {
  if (!last) return 'first';
  const statusChanged = (t.level_status !== undefined && t.level_status !== last.levelStatus)
    || (t.temperature_status !== undefined && t.temperature_status !== last.temperatureStatus);
  const statusDue = statusDebounceMs <= 0 || last.statusSavedAt === undefined || now - last.statusSavedAt >= statusDebounceMs;
  if (statusChanged && statusDue) return 'status';
  if (t.cal_count !== undefined && t.cal_count !== last.calCount) return 'calibration';
  const bgl = t.water_level_bgl_m;
  if (bgl !== undefined && (last.bgl === undefined || Math.abs(bgl - last.bgl) >= HISTORY_BGL_DELTA_M - 1e-9)) return 'level';
  if (now - last.at >= intervalMs) return 'interval';
  return null;
}

/** Parsed telemetry → a GroundTelemetry document (only the fields the reading carried). */
export function toHistoryDoc(siteTopic: string, siteId: string, timestamp: Date, t: GroundTelemetry): IGroundTelemetry {
  const doc: IGroundTelemetry = { siteTopic, siteId, timestamp };
  const map: Array<[keyof GroundTelemetry, keyof IGroundTelemetry]> = [
    ['water_level_bgl_m', 'waterLevelBglM'], ['temperature_c', 'temperatureC'], ['level_voltage_v', 'levelVoltageV'],
    ['temperature_voltage_v', 'temperatureVoltageV'], ['depth_m', 'depthM'], ['wire_length_m', 'wireLengthM'],
    ['correction_m', 'correctionM'], ['level_status', 'levelStatus'], ['temperature_status', 'temperatureStatus'],
    ['signal_csq', 'signalCsq'], ['uptime_s', 'uptimeS'], ['cal_count', 'calCount'], ['seq', 'seq'], ['fw', 'fw'],
  ];
  for (const [from, to] of map) if (t[from] !== undefined) (doc as unknown as Record<string, unknown>)[to] = t[from];
  return doc;
}

/** The production writer (server.ts passes it as `persist`). */
export const persistGroundTelemetry = (doc: IGroundTelemetry): Promise<unknown> => GroundTelemetryModel.create(doc);

// ─── Service ─────────────────────────────────────────────────────────────────

export type BrokerState = 'not_configured' | 'connecting' | 'connected' | 'reconnecting' | 'offline' | 'error';

/**
 * Why a site has its status:
 *   telemetry       fresh (non-retained) telemetry arrived
 *   status          the controller published "online" live
 *   lwt             "offline" on {site}/status (Last Will or a clean shutdown): offline at once
 *   stale_timeout   no fresh telemetry within the freshness window (GROUND_STALE_TIMEOUT_MS)
 *   no_data         a retained "online" replayed by the broker with no fresh telemetry behind it
 */
export type GroundStatusReason = 'telemetry' | 'status' | 'lwt' | 'stale_timeout' | 'no_data';

export interface SiteSnapshot {
  siteTopic: string;
  siteId: string;
  /** Latest telemetry, fresh or retained (a retained replay is shown, never counted as live). */
  telemetry: GroundTelemetry | null;
  /** When the backend last received FRESH (non-retained) telemetry; null if only retained data. */
  telemetryAt: string | null;
  /** The backend's verdict (single source of truth), not just the last MQTT status message. */
  status: 'online' | 'offline' | null;
  statusAt: string | null;
  statusReason: GroundStatusReason | null;
  /** Last message of any kind from the site. */
  lastSeenAt: string | null;
  lastAck: (GroundAck & { receivedAt: string; commandId: string | null }) | null;
}

/** Default freshness window: no fresh telemetry for this long = offline (stale_timeout). */
export const DEFAULT_GROUND_STALE_TIMEOUT_MS = 90_000;
/** How often the staleness sweep runs. */
export const GROUND_STALE_SWEEP_MS = 15_000;

/** GROUND_STALE_TIMEOUT_MS (10 s … 24 h); default 90 s when unset or invalid. */
export function groundStaleTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.GROUND_STALE_TIMEOUT_MS ?? '').trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_GROUND_STALE_TIMEOUT_MS;
  const n = Number(raw);
  return n >= 10_000 && n <= 86_400_000 ? n : DEFAULT_GROUND_STALE_TIMEOUT_MS;
}

interface SiteRecord extends SiteSnapshot {
  seenAt: number;
  /** Last evidence that the controller is alive now: fresh telemetry or a live "online". */
  aliveAt?: number;
}

export interface CommandActor { _id?: any; name?: string; email?: string; role?: string }

interface PendingCommand { commandId: string; key: GroundCommandKey; value: number | string; sentAt: number; actor: CommandActor; auto?: boolean }

/** Saved and reported values within this (after rounding to the device's decimals) match. */
export const CALIBRATION_MATCH_TOLERANCE = 0.001;
export const DEFAULT_RESTORE_COOLDOWN_MS = 5 * 60_000;
export const DEFAULT_RESTORE_GRACE_MS = 10 * 60_000;
/** Auto-restore attempts per site per RESTORE_WINDOW_MS before it gives up until the window rolls on. */
export const RESTORE_MAX_ATTEMPTS = 3;
export const RESTORE_WINDOW_MS = 60 * 60_000;
/** How long a loaded saved calibration is reused (calibrationChanged() drops it at once). */
export const RESTORE_CACHE_MS = 60_000;
/** The actor recorded for automatic restores. */
export const AUTO_RESTORE_ACTOR: CommandActor = Object.freeze({ name: 'SpaceIoT (auto-restore)', email: 'system', role: 'system' });

export type RestoreTrigger = 'online' | 'reboot' | 'mismatch';

/** Telemetry field and decimals per restorable command (from DEVICE_COMMANDS), in send order. */
const RESTORE_ORDER: readonly RestoreKey[] = ['WIRE', 'CASING', 'CORRECTION', 'DENSITY', 'AIR_CAL'];

export interface AutoRestoreSetting {
  enabled: boolean;
  /** 'env': GROUND_CALIBRATION_AUTO_RESTORE was "true" / "false"; 'default': decided by NODE_ENV. */
  source: 'env' | 'default';
  /** A value that was set but is neither "true" nor "false" (ignored; the default applies). */
  invalid?: string;
}

/**
 * GROUND_CALIBRATION_AUTO_RESTORE: "true" / "false" (any case) decide; unset or anything else falls
 * back to the default, which is on only when NODE_ENV === 'production'.
 */
export function calibrationAutoRestoreSetting(env: NodeJS.ProcessEnv = process.env): AutoRestoreSetting {
  const raw = String(env.GROUND_CALIBRATION_AUTO_RESTORE ?? '').trim();
  const v = raw.toLowerCase();
  if (v === 'true') return { enabled: true, source: 'env' };
  if (v === 'false') return { enabled: false, source: 'env' };
  const enabled = String(env.NODE_ENV ?? '').trim() === 'production';
  return raw ? { enabled, source: 'default', invalid: raw } : { enabled, source: 'default' };
}

/** The start-up log line for the auto-restore setting. */
export function describeAutoRestore(setting: AutoRestoreSetting, env: NodeJS.ProcessEnv = process.env): string {
  const state = setting.enabled ? 'ENABLED' : 'DISABLED';
  const why = setting.source === 'env'
    ? `GROUND_CALIBRATION_AUTO_RESTORE=${setting.enabled}`
    : `default for NODE_ENV=${String(env.NODE_ENV ?? '').trim() || '(unset)'}; set GROUND_CALIBRATION_AUTO_RESTORE=true|false to override`;
  const bad = setting.invalid !== undefined ? ` (ignored invalid GROUND_CALIBRATION_AUTO_RESTORE="${setting.invalid}")` : '';
  return `[Ground MQTT] Calibration auto-restore ${state} (${why})${bad}`;
}

function envMs(raw: unknown, fallback: number): number {
  const n = Number(String(raw ?? '').trim());
  return String(raw ?? '').trim() !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Saved keys whose reported value differs from the saved one, in a safe send order (CASING before
 * WIRE when the new wire would not exceed the controller's current casing). Fields the telemetry
 * does not report are not compared.
 */
export function calibrationMismatches(saved: DeviceCalibration, t: GroundTelemetry, skip: ReadonlySet<string> = new Set()): RestoreKey[] {
  const out: RestoreKey[] = [];
  for (const key of RESTORE_ORDER) {
    const want = saved[key];
    const spec = DEVICE_COMMANDS[key];
    const have = t[spec.field as keyof GroundTelemetry];
    if (skip.has(key) || typeof want !== 'number' || typeof have !== 'number' || !Number.isFinite(have)) continue;
    const f = 10 ** spec.decimals;
    if (Math.abs(Math.round(have * f) / f - want) > CALIBRATION_MATCH_TOLERANCE + 1e-9) out.push(key);
  }
  const w = out.indexOf('WIRE'), c = out.indexOf('CASING');
  if (w >= 0 && c > w && typeof t.casing_height_m === 'number' && (saved.WIRE as number) <= t.casing_height_m) {
    out.splice(c, 1);
    out.splice(w, 0, 'CASING');
  }
  return out;
}

interface RestoreState {
  lastUptime?: number;
  /** Compare the next fresh telemetry even inside the cooldown (live "online" or a reboot seen). */
  verify: RestoreTrigger | null;
  lastAttemptAt?: number;
  attempts: number[];
  gaveUpAt?: number;
  userActivityAt?: number;
  unsupported: Set<RestoreKey>;
  cache?: { at: number; value: DeviceCalibration | null };
  busy: boolean;
}

export interface GroundServiceDeps {
  /** io.to(room).emit(event, data) */
  emit: (room: string, event: string, data: unknown) => void;
  /** ActivityLog writer for ACK outcomes (utils/logActivity signature). */
  audit?: (actor: CommandActor, action: string, module: string, target?: string, targetId?: string, details?: Record<string, unknown>) => unknown;
  /** Historian writer (persistGroundTelemetry in production). Absent = no history is stored. */
  persist?: (doc: IGroundTelemetry) => Promise<unknown> | unknown;
  /** The site's saved calibration (loadSavedDeviceCalibration in production). Absent = no auto-restore. */
  loadCalibration?: (siteTopic: string) => Promise<DeviceCalibration | null>;
  now?: () => number;
}

export class GroundCommandError extends Error {
  constructor(public code: 'BROKER_UNAVAILABLE' | 'PUBLISH_FAILED', message: string) { super(message); }
}

/** Cache bound for sites that are NOT in the registry (registered sites are bounded by the registry itself). */
export const MAX_UNREGISTERED_SITES = 500;
const PENDING_TTL_MS = 5 * 60_000;

type ClientFactory = (url: string, options: IClientOptions) => MqttClient;

export class GroundMonitoringService {
  readonly prefix: string;
  private client: MqttClient | null = null;
  private state: BrokerState = 'not_configured';
  private configured = false;
  private readonly sites = new Map<string, SiteRecord>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Freshness window (GROUND_STALE_TIMEOUT_MS). */
  readonly staleTimeoutMs: number;
  private readonly pending = new Map<string, PendingCommand>();
  private readonly history = new Map<string, HistoryMark>();
  private historyErrorLoggedAt = 0;
  private deps: GroundServiceDeps = { emit: () => undefined };
  /** Historian save interval (GROUND_HISTORY_SAVE_INTERVAL_SEC). */
  readonly historyIntervalMs: number;
  /** Least time between status-triggered writes per site (GROUND_STATUS_SAVE_DEBOUNCE_MS). */
  readonly statusDebounceMs: number;
  /** GROUND_REQUIRE_REGISTERED_SITES: drop messages from site topics outside the registry. */
  readonly requireRegistered: boolean;
  /** Enabled registered site topics; null until the registry has been loaded once. */
  private registry: Set<string> | null = null;
  private readonly droppedLoggedAt = new Map<string, number>();
  /** Unregistered sites whose messages were dropped, oldest first (bounded; for the "Register" shortcut). */
  private readonly droppedSeen = new Map<string, { siteId: string; at: number }>();
  /** Messages dropped because their site is not registered (since start-up). */
  droppedUnregistered = 0;
  /** GROUND_CALIBRATION_AUTO_RESTORE (default: on only in production). */
  readonly autoRestore: boolean;
  readonly autoRestoreSetting: AutoRestoreSetting;
  private autoRestoreLogged = false;
  readonly restoreCooldownMs: number;
  readonly restoreGraceMs: number;
  private readonly restore = new Map<string, RestoreState>();
  private readonly restoreJobs = new Set<Promise<void>>();

  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private readonly factory: ClientFactory = mqtt.connect) {
    this.prefix = groundTopicPrefix(env);
    this.historyIntervalMs = historySaveIntervalMs(env);
    this.statusDebounceMs = statusSaveDebounceMs(env);
    this.requireRegistered = requireRegisteredGroundSites(env);
    this.staleTimeoutMs = groundStaleTimeoutMs(env);
    this.autoRestoreSetting = calibrationAutoRestoreSetting(env);
    this.autoRestore = this.autoRestoreSetting.enabled;
    this.restoreCooldownMs = envMs(env.GROUND_CALIBRATION_RESTORE_COOLDOWN_MS, DEFAULT_RESTORE_COOLDOWN_MS);
    this.restoreGraceMs = envMs(env.GROUND_CALIBRATION_RESTORE_GRACE_MS, DEFAULT_RESTORE_GRACE_MS);
  }

  /** Replace the registry (enabled GroundSite topics). */
  setRegisteredSites(topics: Iterable<string>): void {
    this.registry = new Set(topics);
    for (const k of [...this.droppedSeen.keys()]) if (this.registry.has(k)) this.droppedSeen.delete(k);
    if (this.requireRegistered) {
      // A site removed from the registry stops streaming at once; its cached state goes too.
      for (const k of [...this.sites.keys()]) if (!this.registry.has(k)) { this.sites.delete(k); this.history.delete(k); }
    }
    for (const k of [...this.restore.keys()]) if (!this.registry.has(k)) this.restore.delete(k);
  }

  isRegistered(siteTopic: string): boolean {
    return !!this.registry?.has(siteTopic);
  }

  /** Is a message from this site accepted? Always when the allowlist is off. */
  accepts(siteTopic: string): boolean {
    return !this.requireRegistered || this.isRegistered(siteTopic);
  }

  private now(): number { return this.deps.now ? this.deps.now() : Date.now(); }

  get topics(): string[] {
    return [`${this.prefix}/+`, `${this.prefix}/+/status`, `${this.prefix}/+/calibration/ack`];
  }

  brokerInfo() {
    return { configured: this.configured, connected: this.state === 'connected', state: this.state, prefix: this.prefix };
  }

  private setState(state: BrokerState) {
    if (state === this.state) return;
    this.state = state;
    this.deps.emit(GROUND_BROKER_ROOM, 'groundBroker', { ...this.brokerInfo(), at: new Date(this.now()).toISOString() });
  }

  /** Connect when GROUND_MQTT_URL / USERNAME / PASSWORD are set; TLS (mqtts:// or wss://) only. */
  start(deps: GroundServiceDeps): void {
    this.deps = deps;
    if (this.client) return;
    if (!this.autoRestoreLogged) {
      this.autoRestoreLogged = true;
      const line = describeAutoRestore(this.autoRestoreSetting, this.env);
      if (this.autoRestoreSetting.invalid !== undefined) console.warn(line); else console.log(line);
    }
    const url = String(this.env.GROUND_MQTT_URL ?? '').trim();
    const username = String(this.env.GROUND_MQTT_USERNAME ?? '');
    const password = String(this.env.GROUND_MQTT_PASSWORD ?? '');
    if (!url || !username || !password) {
      console.log('[Ground MQTT] Not configured (GROUND_MQTT_URL / USERNAME / PASSWORD); Ground Monitoring live data is off');
      return;
    }
    if (!/^(mqtts|wss):\/\//i.test(url)) {
      this.configured = true;
      this.setState('error');
      console.error('[Ground MQTT] GROUND_MQTT_URL must use TLS (mqtts:// or wss://); not connecting');
      return;
    }
    this.configured = true;
    this.startStaleSweep();
    const clientId = String(this.env.GROUND_MQTT_CLIENT_ID ?? '').trim() || `spaceiot-backend-ground-${crypto.randomBytes(4).toString('hex')}`;
    this.setState('connecting');
    console.log(`[Ground MQTT] Connecting (prefix ${this.prefix})`);
    const client = this.factory(url, {
      clientId, username, password, clean: true, keepalive: 60, connectTimeout: 30_000,
      reconnectPeriod: 5_000, rejectUnauthorized: true,
    });
    this.client = client;
    client.on('connect', () => {
      this.setState('connected');
      client.subscribe(this.topics, { qos: 1 }, (err) => {
        if (err) console.error('[Ground MQTT] Subscribe failed:', err.message);
        else console.log('[Ground MQTT] Subscribed:', this.topics.join(', '));
      });
    });
    client.on('reconnect', () => this.setState('reconnecting'));
    client.on('offline', () => this.setState('offline'));
    client.on('close', () => { if (this.state === 'connected') this.setState('offline'); });
    client.on('error', (err) => { console.error('[Ground MQTT] Error:', err.message); });
    client.on('message', (topic, payload, packet) => {
      try {
        this.handleMessage(topic, payload, !!packet?.retain);
      } catch (err) {
        console.error('[Ground MQTT] Message handling failed:', (err as Error).message);
      }
    });
  }

  /** Run sweepStale() every GROUND_STALE_SWEEP_MS until stop(). Idempotent; never keeps the process alive. */
  startStaleSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      try { this.sweepStale(); } catch (err) { console.error('[Ground MQTT] Stale sweep failed:', (err as Error).message); }
    }, GROUND_STALE_SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  /**
   * Mark offline (reason stale_timeout) every "online" site with no sign of life (fresh telemetry,
   * or a live "online") within the freshness window, and broadcast it. Returns the sites changed.
   */
  sweepStale(): string[] {
    const now = this.now();
    const changed: string[] = [];
    for (const s of this.sites.values()) {
      if (s.status !== 'online') continue;
      if (s.aliveAt !== undefined && now - s.aliveAt <= this.staleTimeoutMs) continue;
      this.setStatus(s, 'offline', 'stale_timeout', false);
      changed.push(s.siteTopic);
    }
    return changed;
  }

  private setStatus(s: SiteRecord, status: 'online' | 'offline', reason: GroundStatusReason, retained: boolean, emit = true) {
    const receivedAt = new Date(this.now()).toISOString();
    s.status = status;
    s.statusAt = receivedAt;
    s.statusReason = reason;
    if (emit) this.deps.emit(groundSiteRoom(s.siteTopic), 'groundStatus', { siteTopic: s.siteTopic, siteId: s.siteId, receivedAt, retained, status, reason });
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.client) {
      this.client.end(true);
      this.client = null;
    }
    if (this.configured) this.setState('offline');
  }

  private site(siteTopic: string, siteId: string) {
    let s = this.sites.get(siteTopic);
    if (!s) {
      if (!this.isRegistered(siteTopic)) {
        // Bound the unregistered entries only: a registered site is never evicted, so its live
        // state and historian throttle cannot be reset by a flood of unknown topics.
        let count = 0;
        let oldest: string | null = null;
        let at = Infinity;
        for (const [k, v] of this.sites) {
          if (this.isRegistered(k)) continue;
          count++;
          if (v.seenAt < at) { at = v.seenAt; oldest = k; }
        }
        if (count >= MAX_UNREGISTERED_SITES && oldest) { this.sites.delete(oldest); this.history.delete(oldest); }
      }
      s = { siteTopic, siteId, telemetry: null, telemetryAt: null, status: null, statusAt: null, statusReason: null, lastSeenAt: null, lastAck: null, seenAt: 0 };
      this.sites.set(siteTopic, s);
    }
    s.seenAt = this.now();
    s.lastSeenAt = new Date(s.seenAt).toISOString();
    return s;
  }

  /** One MQTT message → cache + Socket.IO. Malformed messages are dropped. Returns what it did (tests). */
  handleMessage(topic: string, payload: Buffer | string, retained = false): GroundTopicKind | null {
    const parsed = parseGroundTopic(topic, this.prefix);
    if (!parsed) return null;
    const { siteTopic, siteId } = parsed;
    if (!this.accepts(siteTopic)) {
      this.droppedUnregistered++;
      const now = this.now();
      this.droppedSeen.delete(siteTopic);
      if (this.droppedSeen.size >= MAX_UNREGISTERED_SITES) this.droppedSeen.delete(this.droppedSeen.keys().next().value as string);
      this.droppedSeen.set(siteTopic, { siteId, at: now });
      if (now - (this.droppedLoggedAt.get(siteTopic) ?? -Infinity) >= 3_600_000) {
        if (this.droppedLoggedAt.size >= MAX_UNREGISTERED_SITES) this.droppedLoggedAt.clear();
        this.droppedLoggedAt.set(siteTopic, now);
        console.warn(`[Ground MQTT] Dropping messages from unregistered site ${siteTopic} (GROUND_REQUIRE_REGISTERED_SITES=true; register it under /api/ground-monitoring/sites)`);
      }
      return null;
    }
    const receivedAt = new Date(this.now()).toISOString();
    const room = groundSiteRoom(siteTopic);

    if (parsed.kind === 'telemetry') {
      const telemetry = parseTelemetry(payload);
      if (!telemetry) return null;
      const s = this.site(siteTopic, siteId);
      s.telemetry = telemetry;
      // A retained message replays an old reading (e.g. after a reconnect): shown, but not fresh,
      // not proof the controller is alive, and not history.
      if (!retained) {
        s.telemetryAt = receivedAt;
        s.aliveAt = this.now();
      }
      this.deps.emit(room, 'groundTelemetry', { siteTopic, siteId, receivedAt, retained, telemetry });
      if (!retained) {
        // Fresh telemetry is the controller talking now: back online (announced when it was offline).
        if (s.status !== 'online') this.setStatus(s, 'online', 'telemetry', false, s.status === 'offline');
        this.recordHistory(siteTopic, siteId, telemetry);
        this.checkCalibration(siteTopic, telemetry);
      }
      return 'telemetry';
    }
    if (parsed.kind === 'status') {
      const status = parseStatus(payload);
      if (!status) return null;
      const s = this.site(siteTopic, siteId);
      if (status === 'offline') {
        this.setStatus(s, 'offline', 'lwt', retained);                     // Last Will: offline at once
      } else if (!retained) {
        s.aliveAt = this.now();
        this.setStatus(s, 'online', 'status', false);
        // The controller (re)connected: compare its calibration with the saved one on its next reading.
        if (this.isRegistered(siteTopic)) this.restoreState(siteTopic).verify = 'online';
      } else if (s.aliveAt !== undefined && this.now() - s.aliveAt <= this.staleTimeoutMs) {
        this.setStatus(s, 'online', 'status', true);
      } else {
        // A retained "online" (e.g. replayed at backend start-up) with no fresh telemetry behind it
        // says nothing about now: not live until a fresh reading arrives.
        this.setStatus(s, 'offline', 'no_data', true);
      }
      return 'status';
    }
    const ack = parseAck(payload);
    if (!ack) return null;
    // A retained ack is history, not the answer to a command sent now.
    const pending = retained ? undefined : this.takePending(siteTopic, ack.key);
    const commandId = pending?.commandId ?? null;
    const s = this.site(siteTopic, siteId);
    s.lastAck = { ...ack, receivedAt, commandId };
    this.deps.emit(room, 'groundAck', { siteTopic, siteId, receivedAt, ack, commandId });
    if (!retained) {
      if (pending?.auto) {
        // Older firmware that does not know a key says so; never send that key to this controller again.
        if (!ack.accepted && /unknown|unsupported/i.test(`${ack.reason ?? ''} ${ack.result}`)) {
          this.restoreState(siteTopic).unsupported.add(pending.key as RestoreKey);
        }
      } else {
        // A user's calibration (or one made at the controller): leave it alone for the grace window.
        this.restoreState(siteTopic).userActivityAt = this.now();
      }
    }
    if (pending && this.deps.audit) {
      void this.deps.audit(pending.actor, pending.auto
        ? (ack.accepted ? 'GROUND_CALIBRATION_AUTO_RESTORE_ACKED' : 'GROUND_CALIBRATION_AUTO_RESTORE_REJECTED')
        : (ack.accepted ? 'GROUND_COMMAND_ACKED' : 'GROUND_COMMAND_REJECTED'), 'ground_monitoring', siteTopic, undefined, {
        commandId, key: ack.key, sentValue: pending.value, ackValue: ack.value, result: ack.result,
        ...(ack.reason ? { reason: ack.reason } : {}), ...(ack.cal_count !== undefined ? { cal_count: ack.cal_count } : {}),
        latencyMs: this.now() - pending.sentAt,
      });
    }
    return 'ack';
  }

  /** Throttled, non-blocking historian write. Never throws. */
  private recordHistory(siteTopic: string, siteId: string, t: GroundTelemetry): void {
    const persist = this.deps.persist;
    if (!persist) return;
    const now = this.now();
    const last = this.history.get(siteTopic);
    const reason = historySaveReason(last, t, now, this.historyIntervalMs, this.statusDebounceMs);
    if (!reason) return;
    this.history.set(siteTopic, {
      at: now,
      statusSavedAt: reason === 'status' ? now : last?.statusSavedAt,
      bgl: t.water_level_bgl_m ?? last?.bgl,
      levelStatus: t.level_status ?? last?.levelStatus,
      temperatureStatus: t.temperature_status ?? last?.temperatureStatus,
      calCount: t.cal_count ?? last?.calCount,
    });
    const fail = (err: unknown) => {
      // At most one log line a minute while the database is unavailable.
      if (now - this.historyErrorLoggedAt < 60_000) return;
      this.historyErrorLoggedAt = now;
      console.error('[Ground MQTT] History write failed:', (err as Error)?.message ?? err);
    };
    try {
      Promise.resolve(persist(toHistoryDoc(siteTopic, siteId, new Date(now), t))).catch(fail);
    } catch (err) {
      fail(err);
    }
  }

  // ─── Calibration auto-restore ──────────────────────────────────────────────

  private restoreState(siteTopic: string): RestoreState {
    let r = this.restore.get(siteTopic);
    if (!r) { r = { verify: null, attempts: [], unsupported: new Set(), busy: false }; this.restore.set(siteTopic, r); }
    return r;
  }

  /** The saved calibration of a site changed (calibration controller): reload it before the next comparison. */
  calibrationChanged(siteTopic: string): void {
    const r = this.restore.get(siteTopic);
    if (r) r.cache = undefined;
  }

  /** Resolves once every auto-restore check started so far has finished (tests, shutdown). */
  async restoreSettled(): Promise<void> {
    while (this.restoreJobs.size) await Promise.allSettled([...this.restoreJobs]);
  }

  private brokerReady(): boolean {
    return !!this.client && this.state === 'connected' && !!this.client.connected;
  }

  /** Fresh telemetry from a site: note reboots and start a non-blocking comparison. Never throws. */
  private checkCalibration(siteTopic: string, t: GroundTelemetry): void {
    if (!this.autoRestore || !this.deps.loadCalibration || !this.isRegistered(siteTopic)) return;
    const r = this.restoreState(siteTopic);
    if (typeof t.uptime_s === 'number') {
      if (r.lastUptime !== undefined && t.uptime_s < r.lastUptime) r.verify = 'reboot';
      r.lastUptime = t.uptime_s;
    }
    if (r.busy) return;
    const job = this.runRestore(siteTopic, t, r)
      .catch((err) => { console.error('[Ground MQTT] Calibration auto-restore failed:', (err as Error)?.message ?? err); })
      .finally(() => { r.busy = false; this.restoreJobs.delete(job); });
    r.busy = true;
    this.restoreJobs.add(job);
  }

  private userCommandPending(siteTopic: string, now: number): boolean {
    for (const [id, p] of this.pending) {
      if (!p.auto && id.startsWith(`${siteTopic}|`) && now - p.sentAt <= PENDING_TTL_MS) return true;
    }
    return false;
  }

  private async runRestore(siteTopic: string, t: GroundTelemetry, r: RestoreState): Promise<void> {
    const now = this.now();
    if (!this.brokerReady()) return;
    if (r.userActivityAt !== undefined && now - r.userActivityAt < this.restoreGraceMs) return;
    if (this.userCommandPending(siteTopic, now)) return;
    const forced = r.verify;
    if (!forced && r.lastAttemptAt !== undefined && now - r.lastAttemptAt < this.restoreCooldownMs) return;

    if (forced || !r.cache || now - r.cache.at > RESTORE_CACHE_MS) {
      r.cache = { at: now, value: await this.deps.loadCalibration!(siteTopic) };
    }
    const saved = r.cache.value;
    r.verify = null;
    if (!saved) return;                       // nothing saved: the controller's values stand
    const keys = calibrationMismatches(saved, t, r.unsupported);
    if (!keys.length) return;

    r.attempts = r.attempts.filter((at) => now - at < RESTORE_WINDOW_MS);
    if (r.attempts.length >= RESTORE_MAX_ATTEMPTS) {
      if (r.gaveUpAt === undefined || now - r.gaveUpAt >= RESTORE_WINDOW_MS) {
        r.gaveUpAt = now;
        console.warn(`[Ground MQTT] ${siteTopic}: calibration still differs after ${RESTORE_MAX_ATTEMPTS} auto-restores this hour (${keys.join(', ')}); pausing`);
        void this.deps.audit?.(AUTO_RESTORE_ACTOR, 'GROUND_CALIBRATION_AUTO_RESTORE_PAUSED', 'ground_monitoring', siteTopic, undefined, { siteTopic, keys, attempts: r.attempts.length });
      }
      return;
    }
    // The controller may have answered a user in the meantime.
    if (!this.brokerReady() || (r.userActivityAt !== undefined && this.now() - r.userActivityAt < this.restoreGraceMs) || this.userCommandPending(siteTopic, this.now())) return;

    r.attempts.push(now);
    r.lastAttemptAt = now;
    const sent: Array<{ key: RestoreKey; value: number; payload: string; commandId: string }> = [];
    for (const key of keys) {
      const v = validateGroundCommand(key, saved[key]);
      if (!v.ok) continue;
      try {
        const res = await this.publishCommand(siteTopic, { key: v.key, value: v.value, payload: v.payload }, AUTO_RESTORE_ACTOR, true);
        sent.push({ key, value: v.value as number, payload: v.payload, commandId: res.commandId });
      } catch (err) {
        console.error(`[Ground MQTT] ${siteTopic}: auto-restore publish of ${key} failed:`, (err as Error)?.message ?? err);
        break;
      }
    }
    if (!sent.length) return;
    const controllerValues: Record<string, number | undefined> = {};
    for (const { key } of sent) controllerValues[key] = t[DEVICE_COMMANDS[key].field as keyof GroundTelemetry] as number | undefined;
    console.log(`[Ground MQTT] ${siteTopic}: restored saved calibration (${forced ?? 'mismatch'}): ${sent.map((c) => c.payload).join(' ')}`);
    void this.deps.audit?.(AUTO_RESTORE_ACTOR, 'GROUND_CALIBRATION_AUTO_RESTORED', 'ground_monitoring', siteTopic, undefined, {
      siteTopic, trigger: forced ?? 'mismatch', keys: sent.map((c) => c.key),
      values: Object.fromEntries(sent.map((c) => [c.key, c.value])), controllerValues,
      commands: sent.map((c) => c.payload), commandIds: sent.map((c) => c.commandId),
      ...(typeof t.uptime_s === 'number' ? { uptimeS: t.uptime_s } : {}), ...(t.fw ? { fw: t.fw } : {}),
    });
  }

  private takePending(siteTopic: string, key: string): PendingCommand | undefined {
    const id = `${siteTopic}|${key}`;
    const p = this.pending.get(id);
    if (!p) return undefined;
    this.pending.delete(id);
    return this.now() - p.sentAt <= PENDING_TTL_MS ? p : undefined;
  }

  snapshot(siteTopic: string): SiteSnapshot {
    const s = this.sites.get(siteTopic);
    const siteId = siteTopic.slice(this.prefix.length + 1);
    if (!s) return { siteTopic, siteId, telemetry: null, telemetryAt: null, status: null, statusAt: null, statusReason: null, lastSeenAt: null, lastAck: null };
    const { seenAt: _seen, aliveAt: _alive, ...view } = s;
    return { ...view };
  }

  /** Sites heard from since the backend started, most recent first. */
  knownSites(): Array<{ siteTopic: string; siteId: string; status: 'online' | 'offline' | null; statusReason: GroundStatusReason | null; telemetryAt: string | null }> {
    return [...this.sites.values()]
      .sort((a, b) => b.seenAt - a.seenAt)
      .map((s) => ({ siteTopic: s.siteTopic, siteId: s.siteId, status: s.status, statusReason: s.statusReason, telemetryAt: s.telemetryAt }));
  }

  /**
   * Sites heard from (streamed, or dropped by the allowlist) that are not in the enabled registry,
   * most recent first. For the admin "Register" shortcut; never exposes telemetry.
   */
  unregisteredSites(limit = 100): Array<{ siteTopic: string; siteId: string; lastSeenAt: string; dropped: boolean }> {
    const out = new Map<string, { siteTopic: string; siteId: string; at: number; dropped: boolean }>();
    for (const s of this.sites.values()) if (!this.isRegistered(s.siteTopic)) out.set(s.siteTopic, { siteTopic: s.siteTopic, siteId: s.siteId, at: s.seenAt, dropped: false });
    for (const [siteTopic, d] of this.droppedSeen) {
      if (this.isRegistered(siteTopic)) continue;
      const prev = out.get(siteTopic);
      if (!prev || prev.at < d.at) out.set(siteTopic, { siteTopic, siteId: d.siteId, at: d.at, dropped: true });
    }
    return [...out.values()].sort((a, b) => b.at - a.at).slice(0, limit)
      .map((s) => ({ siteTopic: s.siteTopic, siteId: s.siteId, lastSeenAt: new Date(s.at).toISOString(), dropped: s.dropped }));
  }

  /** Publish a validated command (QoS 1, not retained) to {siteTopic}/calibration/cmd. */
  async sendCommand(siteTopic: string, cmd: { key: GroundCommandKey; value: number | string; payload: string }, actor: CommandActor) {
    const res = await this.publishCommand(siteTopic, cmd, actor, false);
    // A user is calibrating: no auto-restore for this site during the grace window.
    this.restoreState(siteTopic).userActivityAt = this.now();
    return res;
  }

  private async publishCommand(siteTopic: string, cmd: { key: GroundCommandKey; value: number | string; payload: string }, actor: CommandActor, auto: boolean) {
    const client = this.client;
    if (!client || this.state !== 'connected' || !client.connected) {
      throw new GroundCommandError('BROKER_UNAVAILABLE', 'The Ground Monitoring broker is not connected.');
    }
    const topic = `${siteTopic}/calibration/cmd`;
    await new Promise<void>((resolve, reject) => {
      client.publish(topic, cmd.payload, { qos: 1, retain: false }, (err) => (err ? reject(new GroundCommandError('PUBLISH_FAILED', err.message)) : resolve()));
    });
    const commandId = crypto.randomUUID();
    const sentAt = this.now();
    this.pending.set(`${siteTopic}|${cmd.key}`, { commandId, key: cmd.key, value: cmd.value, sentAt, actor, ...(auto ? { auto: true } : {}) });
    return { commandId, topic, payload: cmd.payload, sentAt: new Date(sentAt).toISOString() };
  }
}

/** The backend's single instance (started in server.ts). */
export const groundMonitoringService = new GroundMonitoringService();

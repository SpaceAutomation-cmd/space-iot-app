import mqtt, { IClientOptions, MqttClient } from 'mqtt';
import crypto from 'crypto';
import { GroundTelemetry as GroundTelemetryModel, IGroundTelemetry } from '../models/GroundTelemetry';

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
 *   {prefix}/{siteId}/calibration/cmd   WIRE=<m> / CORRECTION=<m>, published here (QoS 1, not retained)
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
  'wire_length_m', 'correction_m', 'uptime_s', 'cal_count', 'seq', 'signal_csq',
] as const;
export const TELEMETRY_TEXT_FIELDS = ['level_status', 'temperature_status', 'fw'] as const;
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

/** The firmware's two calibration commands and their limits (metres). */
export const GROUND_COMMANDS = {
  WIRE: { min: 0.1, max: 1000, label: 'Wire length' },
  CORRECTION: { min: 0, max: 60, label: 'Correction' },
} as const;
export type GroundCommandKey = keyof typeof GROUND_COMMANDS;
export const GROUND_COMMAND_KEYS = Object.keys(GROUND_COMMANDS) as GroundCommandKey[];

export type CommandValidation =
  | { ok: true; key: GroundCommandKey; value: number; payload: string }
  | { ok: false; code: 'COMMAND_INVALID' | 'VALUE_INVALID' | 'VALUE_OUT_OF_RANGE'; message: string };

/**
 * WIRE=<0.1..1000> or CORRECTION=<0..60>. The value must be a JSON number; it is rounded to the
 * millimetre and the range is checked on the rounded value, which is what the device receives.
 */
export function validateGroundCommand(command: unknown, value: unknown): CommandValidation {
  const key = typeof command === 'string' ? command.trim().toUpperCase() : '';
  if (!(GROUND_COMMAND_KEYS as string[]).includes(key)) {
    return { ok: false, code: 'COMMAND_INVALID', message: `command must be one of ${GROUND_COMMAND_KEYS.join(', ')}.` };
  }
  const spec = GROUND_COMMANDS[key as GroundCommandKey];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, code: 'VALUE_INVALID', message: `${spec.label} must be a number (metres).` };
  }
  const rounded = Math.round(value * 1000) / 1000;
  if (rounded < spec.min || rounded > spec.max) {
    return { ok: false, code: 'VALUE_OUT_OF_RANGE', message: `${spec.label} must be between ${spec.min} and ${spec.max} m.` };
  }
  return { ok: true, key: key as GroundCommandKey, value: rounded, payload: `${key}=${rounded.toFixed(3)}` };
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

/** What was stored last for a site (the throttle's memory). */
export interface HistoryMark {
  at: number;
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
 */
export function historySaveReason(last: HistoryMark | undefined, t: GroundTelemetry, now: number, intervalMs: number): HistorySaveReason | null {
  if (!last) return 'first';
  if ((t.level_status !== undefined && t.level_status !== last.levelStatus)
    || (t.temperature_status !== undefined && t.temperature_status !== last.temperatureStatus)) return 'status';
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

export interface SiteSnapshot {
  siteTopic: string;
  siteId: string;
  telemetry: GroundTelemetry | null;
  telemetryAt: string | null;
  status: 'online' | 'offline' | null;
  statusAt: string | null;
  lastAck: (GroundAck & { receivedAt: string; commandId: string | null }) | null;
}

export interface CommandActor { _id?: any; name?: string; email?: string; role?: string }

interface PendingCommand { commandId: string; key: GroundCommandKey; value: number; sentAt: number; actor: CommandActor }

export interface GroundServiceDeps {
  /** io.to(room).emit(event, data) */
  emit: (room: string, event: string, data: unknown) => void;
  /** ActivityLog writer for ACK outcomes (utils/logActivity signature). */
  audit?: (actor: CommandActor, action: string, module: string, target?: string, targetId?: string, details?: Record<string, unknown>) => unknown;
  /** Historian writer (persistGroundTelemetry in production). Absent = no history is stored. */
  persist?: (doc: IGroundTelemetry) => Promise<unknown> | unknown;
  now?: () => number;
}

export class GroundCommandError extends Error {
  constructor(public code: 'BROKER_UNAVAILABLE' | 'PUBLISH_FAILED', message: string) { super(message); }
}

const MAX_SITES = 500;
const PENDING_TTL_MS = 5 * 60_000;

type ClientFactory = (url: string, options: IClientOptions) => MqttClient;

export class GroundMonitoringService {
  readonly prefix: string;
  private client: MqttClient | null = null;
  private state: BrokerState = 'not_configured';
  private configured = false;
  private readonly sites = new Map<string, SiteSnapshot & { seenAt: number }>();
  private readonly pending = new Map<string, PendingCommand>();
  private readonly history = new Map<string, HistoryMark>();
  private historyErrorLoggedAt = 0;
  private deps: GroundServiceDeps = { emit: () => undefined };
  /** Historian save interval (GROUND_HISTORY_SAVE_INTERVAL_SEC). */
  readonly historyIntervalMs: number;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private readonly factory: ClientFactory = mqtt.connect) {
    this.prefix = groundTopicPrefix(env);
    this.historyIntervalMs = historySaveIntervalMs(env);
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

  stop(): void {
    if (this.client) {
      this.client.end(true);
      this.client = null;
    }
    if (this.configured) this.setState('offline');
  }

  private site(siteTopic: string, siteId: string) {
    let s = this.sites.get(siteTopic);
    if (!s) {
      if (this.sites.size >= MAX_SITES) {
        let oldest: string | null = null;
        let at = Infinity;
        for (const [k, v] of this.sites) if (v.seenAt < at) { at = v.seenAt; oldest = k; }
        if (oldest) { this.sites.delete(oldest); this.history.delete(oldest); }
      }
      s = { siteTopic, siteId, telemetry: null, telemetryAt: null, status: null, statusAt: null, lastAck: null, seenAt: 0 };
      this.sites.set(siteTopic, s);
    }
    s.seenAt = this.now();
    return s;
  }

  /** One MQTT message → cache + Socket.IO. Malformed messages are dropped. Returns what it did (tests). */
  handleMessage(topic: string, payload: Buffer | string, retained = false): GroundTopicKind | null {
    const parsed = parseGroundTopic(topic, this.prefix);
    if (!parsed) return null;
    const { siteTopic, siteId } = parsed;
    const receivedAt = new Date(this.now()).toISOString();
    const room = groundSiteRoom(siteTopic);

    if (parsed.kind === 'telemetry') {
      const telemetry = parseTelemetry(payload);
      if (!telemetry) return null;
      const s = this.site(siteTopic, siteId);
      s.telemetry = telemetry;
      s.telemetryAt = receivedAt;
      this.deps.emit(room, 'groundTelemetry', { siteTopic, siteId, receivedAt, retained, telemetry });
      // A retained message replays an old reading (e.g. after a reconnect): live only, not history.
      if (!retained) this.recordHistory(siteTopic, siteId, telemetry);
      return 'telemetry';
    }
    if (parsed.kind === 'status') {
      const status = parseStatus(payload);
      if (!status) return null;
      const s = this.site(siteTopic, siteId);
      s.status = status;
      s.statusAt = receivedAt;
      this.deps.emit(room, 'groundStatus', { siteTopic, siteId, receivedAt, retained, status });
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
    if (pending && this.deps.audit) {
      void this.deps.audit(pending.actor, ack.accepted ? 'GROUND_COMMAND_ACKED' : 'GROUND_COMMAND_REJECTED', 'ground_monitoring', siteTopic, undefined, {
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
    if (!historySaveReason(last, t, now, this.historyIntervalMs)) return;
    this.history.set(siteTopic, {
      at: now,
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
    if (!s) return { siteTopic, siteId, telemetry: null, telemetryAt: null, status: null, statusAt: null, lastAck: null };
    const { seenAt: _seen, ...view } = s;
    return { ...view };
  }

  /** Sites heard from since the backend started, most recent first. */
  knownSites(): Array<{ siteTopic: string; siteId: string; status: 'online' | 'offline' | null; telemetryAt: string | null }> {
    return [...this.sites.values()]
      .sort((a, b) => b.seenAt - a.seenAt)
      .map((s) => ({ siteTopic: s.siteTopic, siteId: s.siteId, status: s.status, telemetryAt: s.telemetryAt }));
  }

  /** Publish a validated command (QoS 1, not retained) to {siteTopic}/calibration/cmd. */
  async sendCommand(siteTopic: string, cmd: { key: GroundCommandKey; value: number; payload: string }, actor: CommandActor) {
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
    this.pending.set(`${siteTopic}|${cmd.key}`, { commandId, key: cmd.key, value: cmd.value, sentAt, actor });
    return { commandId, topic, payload: cmd.payload, sentAt: new Date(sentAt).toISOString() };
  }
}

/** The backend's single instance (started in server.ts). */
export const groundMonitoringService = new GroundMonitoringService();

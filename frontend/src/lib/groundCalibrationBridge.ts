/**
 * Ground Monitoring bridge: the authenticated SCADA wrapper (app/scada/ground-monitoring) is the sandboxed
 * dashboard's only way out (public/ground-monitoring/index.html runs without allow-same-origin, has no
 * token and no network access of its own).
 *
 * Requests from the dashboard (one action each):
 *   load / save / restore   GLT500T site calibration         → /api/ground-monitoring/calibration (apiFetch)
 *   airCal                  Step 1 Air Calibration            → POST …/calibration/:site/air-calibration
 *   status                  broker state, known sites, cache → GET /api/ground-monitoring/status
 *   watch                   live data for one site           → Socket.IO joinGroundSite (this page's socket)
 *   command                 AIR_CAL / WIRE / CASING / CORRECTION / DENSITY → POST /api/ground-monitoring/command
 * Pushed to the dashboard ('live' messages): telemetry / status / ack of the watched site, broker state,
 * the socket link state, and a fresh snapshot after the socket reconnects.
 *
 * Restore after a reload: the bridge keeps the last known view (selected site, site list, broker state,
 * last reading / status, calibration) in this app's own storage (lib/groundRestoreStore.ts, tied to the
 * signed-in user) and hands it to the
 * dashboard in `hello` as `restore`, so the page paints the last state at once instead of "No site
 * selected" / "Checking" / "Waiting for telemetry" while the API and socket round trips run. Live data
 * then replaces it. The dashboard itself still has no storage of the app's origin and no network.
 *
 * Channel rules:
 *  - accept only messages whose source is the dashboard iframe's window and whose origin is the opaque
 *    sandbox origin ('null'); every message must match the schema below exactly;
 *  - replies and live events carry whitelisted data fields only; no token, header or user record ever
 *    crosses the channel.
 * The dashboard's side of the protocol is in index.html (gmBridge*).
 */

export const BRIDGE_CHANNEL = 'spaceiot.gm.calibration';
export const BRIDGE_VERSION = 1;
export const BRIDGE_ACTIONS = ['load', 'save', 'airCal', 'restore', 'status', 'watch', 'command'] as const;
export type BridgeAction = (typeof BRIDGE_ACTIONS)[number];

/** The Admin Panel permission (module) behind Site Calibration. */
export const GROUND_CALIBRATION_MODULE = 'scada.ground_calibration';

/** What canCalibrateGroundSite needs from useRole(). */
export interface CalibrationAccess {
  /** admin / super_admin (built-in role). */
  isAdminRole: boolean;
  /** useRole().canAccessModule: parent page on + module granted, same rules as the API. */
  canAccessModule: (key: string) => boolean;
}

/**
 * May the user run Site Calibration (Air Calibration, wire / casing / correction, Save & Send, Reset to
 * Factory, calibration commands) on the sites they can access (their own, or shared with them through
 * Admin Panel › Site Access)? admin / super_admin always; anyone else (any built-in role) with the
 * Ground Monitoring and Ground Monitoring Calibration permissions. Same rule as the backend
 * (services/groundSiteAccess.ts canCalibrateWithContext), which decides; this is a UI hint. It never
 * widens which sites are visible and never grants site settings (edit / delete / access).
 */
export function canCalibrateGroundSite(access: CalibrationAccess): boolean {
  if (access.isAdminRole) return true;
  return access.canAccessModule('scada.ground_monitoring') && access.canAccessModule(GROUND_CALIBRATION_MODULE);
}

/** Same rule as the backend (controllers/groundCalibrationController.ts SITE_KEY_REGEX). */
export const SITE_KEY_REGEX = /^(?!(?:.*\/)?\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,9}$/;
const REQUEST_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_MESSAGE_CHARS = 8192;
const MAX_IN_FLIGHT = 4;
const WATCH_TIMEOUT_MS = 10_000;

/**
 * Same limits as the backend (services/glt500tCalibration.ts DEVICE_COMMANDS); the API re-checks.
 * `word`: the one non-numeric value a key takes (AIR_CAL=START, the controller's 30-second routine).
 */
export const GROUND_COMMAND_LIMITS = {
  AIR_CAL: { min: 0.35, max: 1.5, word: 'START' },
  WIRE: { min: 0.1, max: 1000, word: null },
  CASING: { min: 0, max: 20, word: null },
  CORRECTION: { min: -60, max: 60, word: null },
  DENSITY: { min: 900, max: 1300, word: null },
} as const;
export type GroundCommandKey = keyof typeof GROUND_COMMAND_LIMITS;
const COMMAND_KEYS = Object.keys(GROUND_COMMAND_LIMITS) as GroundCommandKey[];

/** Fields each calibration write may carry (anything else makes the message invalid). */
const SAVE_NUMBER_FIELDS = ['wireLengthM', 'casingHeightM', 'correctionM', 'waterDensityKgM3', 'dipMeterBglM'] as const;
const AIR_NUMBER_FIELDS = ['airZeroVoltageV', 'samples', 'spreadMv'] as const;
const AIR_SOURCES = ['instant', 'controller', 'dashboard'];

export interface BridgeRequest {
  type: 'request';
  requestId: string;
  action: BridgeAction;
  /** Calibration site key / site topic; absent only for `status` without a site. */
  siteKey?: string;
  calibration?: Record<string, unknown>;
  command?: { key: GroundCommandKey; value: number | string };
}
export type BridgeInbound = { type: 'ready' } | BridgeRequest;

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

export function validSiteKey(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 128 && SITE_KEY_REGEX.test(v);
}

/**
 * The calibration fields a write may carry, type-checked; anything else makes the message invalid.
 *   save   (Step 2 / Advanced)  wireLengthM, casingHeightM, correctionM, waterDensityKgM3, dipMeterBglM, notes
 *   airCal (Step 1)             airZeroVoltageV, levelStatus, source, samples, spreadMv
 */
export function sanitizeCalibrationInput(v: unknown, action: 'save' | 'airCal' = 'save'): Record<string, unknown> | null {
  if (!isPlainObject(v)) return null;
  const numbers: readonly string[] = action === 'airCal' ? AIR_NUMBER_FIELDS : SAVE_NUMBER_FIELDS;
  const out: Record<string, unknown> = {};
  for (const [k, value] of Object.entries(v)) {
    if (numbers.includes(k)) {
      if (!(typeof value === 'number' && Number.isFinite(value))) return null;
      out[k] = value;
    } else if (action === 'save' && k === 'notes') {
      if (typeof value !== 'string' || value.length > 1000) return null;
      out[k] = value;
    } else if (action === 'airCal' && k === 'levelStatus') {
      if (typeof value !== 'string' || value.length > 24) return null;
      out[k] = value;
    } else if (action === 'airCal' && k === 'source') {
      if (typeof value !== 'string' || !AIR_SOURCES.includes(value)) return null;
      out[k] = value;
    } else {
      return null;
    }
  }
  return out;
}

/**
 * { key: AIR_CAL | WIRE | CASING | CORRECTION | DENSITY, value: finite number within the firmware limits
 * (or the key's word, e.g. AIR_CAL 'START') }, exactly.
 */
export function sanitizeCommand(v: unknown): { key: GroundCommandKey; value: number | string } | null {
  if (!isPlainObject(v)) return null;
  const keys = Object.keys(v);
  if (keys.length !== 2 || !keys.includes('key') || !keys.includes('value')) return null;
  if (typeof v.key !== 'string' || !(COMMAND_KEYS as string[]).includes(v.key)) return null;
  const key = v.key as GroundCommandKey;
  const value = v.value;
  const lim = GROUND_COMMAND_LIMITS[key];
  if (lim.word && value === lim.word) return { key, value };
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < lim.min || value > lim.max) return null;
  return { key, value };
}

/** Schema check of a message from the dashboard: the parsed message, or null to ignore it. */
export function parseBridgeMessage(data: unknown): BridgeInbound | null {
  if (!isPlainObject(data)) return null;
  try {
    if (JSON.stringify(data).length > MAX_MESSAGE_CHARS) return null;
  } catch {
    return null;
  }
  if (data.channel !== BRIDGE_CHANNEL || data.v !== BRIDGE_VERSION) return null;
  if (data.type === 'ready') return Object.keys(data).length === 3 ? { type: 'ready' } : null;
  if (data.type !== 'request') return null;
  const allowed = new Set(['channel', 'v', 'type', 'requestId', 'action', 'siteKey', 'calibration', 'command']);
  if (!Object.keys(data).every((k) => allowed.has(k))) return null;
  if (typeof data.requestId !== 'string' || !REQUEST_ID_REGEX.test(data.requestId)) return null;
  if (!(BRIDGE_ACTIONS as readonly unknown[]).includes(data.action)) return null;
  const action = data.action as BridgeAction;
  const base = { type: 'request' as const, requestId: data.requestId, action };

  if (action === 'status' && data.siteKey === undefined) {
    return data.calibration === undefined && data.command === undefined ? base : null;
  }
  if (!validSiteKey(data.siteKey)) return null;
  const siteKey = data.siteKey;
  if (action === 'save' || action === 'airCal') {
    if (data.command !== undefined) return null;
    const calibration = sanitizeCalibrationInput(data.calibration, action);
    return calibration ? { ...base, siteKey, calibration } : null;
  }
  if (action === 'command') {
    if (data.calibration !== undefined) return null;
    const command = sanitizeCommand(data.command);
    return command ? { ...base, siteKey, command } : null;
  }
  if (data.calibration !== undefined || data.command !== undefined) return null;
  return { ...base, siteKey };
}

/** What the API may send back across the channel (its JSON body, filtered to these keys). */
const RESPONSE_KEYS = [
  // calibration
  'siteKey', 'persisted', 'calibration', 'history', 'warnings', 'report', 'reportText', 'canEdit', 'spec',
  // status / command
  'broker', 'sites', 'topic', 'siteId', 'siteTopic', 'telemetry', 'telemetryAt', 'status', 'statusAt', 'lastAck',
  'ok', 'commandId', 'payload', 'sentAt', 'key', 'value',
  // errors
  'errors', 'code', 'error', 'message',
];
export function filterResponseBody(body: unknown): Record<string, unknown> {
  if (!isPlainObject(body)) return {};
  const out: Record<string, unknown> = {};
  for (const k of RESPONSE_KEYS) if (k in body) out[k] = body[k];
  return out;
}

// ─── Live events (Socket.IO → dashboard) ─────────────────────────────────────

const TELEMETRY_NUMBERS = [
  'water_level_bgl_m', 'temperature_c', 'level_voltage_v', 'temperature_voltage_v', 'depth_m',
  'wire_length_m', 'casing_height_m', 'correction_m', 'air_zero_v', 'uptime_s', 'cal_count', 'seq', 'signal_csq',
  'head_m', 'dtw_m', 'noise_mv', 'water_density_kg_m3',
];
const TELEMETRY_TEXTS = ['level_status', 'temperature_status', 'field_status', 'fw'];
const shortText = (v: unknown, max = 48): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);
const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export function filterTelemetry(t: unknown): Record<string, number | string> | null {
  if (!isPlainObject(t)) return null;
  const out: Record<string, number | string> = {};
  for (const k of TELEMETRY_NUMBERS) { const n = finite(t[k]); if (n !== undefined) out[k] = n; }
  for (const k of TELEMETRY_TEXTS) { const s = shortText(t[k]); if (s !== undefined) out[k] = s; }
  return out;
}

function filterAck(a: unknown) {
  if (!isPlainObject(a)) return null;
  const key = shortText(a.key, 24);
  const result = shortText(a.result, 24);
  if (!key || !result) return null;
  const out: Record<string, unknown> = { key, result, accepted: a.accepted === true, value: finite(a.value) ?? shortText(a.value) ?? null };
  const reason = shortText(a.reason, 200);
  if (reason) out.reason = reason;
  const cal = finite(a.cal_count);
  if (cal !== undefined) out.cal_count = cal;
  return out;
}

export function filterBroker(b: unknown) {
  if (!isPlainObject(b)) return null;
  return {
    configured: b.configured === true, connected: b.connected === true,
    state: shortText(b.state, 24) ?? 'unknown', prefix: shortText(b.prefix, 96) ?? '',
  };
}

/** Why the backend gave a site its status (services/groundMonitoringMqttService.ts GroundStatusReason). */
export const GROUND_STATUS_REASONS = ['telemetry', 'status', 'lwt', 'stale_timeout', 'no_data'] as const;
const statusReason = (v: unknown) => ((GROUND_STATUS_REASONS as readonly unknown[]).includes(v) ? (v as string) : null);

export interface SnapshotView {
  telemetry: Record<string, number | string> | null;
  telemetryAt: string | null;
  status: 'online' | 'offline' | null;
  statusAt: string | null;
  statusReason: string | null;
}
function filterSnapshot(s: unknown): Partial<SnapshotView> {
  if (!isPlainObject(s)) return {};
  return {
    telemetry: s.telemetry ? filterTelemetry(s.telemetry) : null,
    telemetryAt: shortText(s.telemetryAt, 40) ?? null,
    status: s.status === 'online' || s.status === 'offline' ? s.status : null,
    statusAt: shortText(s.statusAt, 40) ?? null,
    statusReason: statusReason(s.statusReason),
  };
}

export type LiveEvent = 'telemetry' | 'status' | 'ack' | 'broker';

/** A Socket.IO payload → the fields the dashboard may see, or null to drop it. */
export function filterLiveEvent(event: LiveEvent, d: unknown): Record<string, unknown> | null {
  if (event === 'broker') return filterBroker(d);
  if (!isPlainObject(d) || !validSiteKey(d.siteTopic)) return null;
  const head = { siteTopic: d.siteTopic, receivedAt: shortText(d.receivedAt, 40) ?? null };
  if (event === 'telemetry') {
    const telemetry = filterTelemetry(d.telemetry);
    return telemetry ? { ...head, retained: d.retained === true, telemetry } : null;
  }
  if (event === 'status') {
    return d.status === 'online' || d.status === 'offline' ? { ...head, retained: d.retained === true, status: d.status, reason: statusReason(d.reason) } : null;
  }
  const ack = filterAck(d.ack);
  return ack ? { ...head, ack, commandId: shortText(d.commandId, 64) ?? null } : null;
}

// ─── The wrapper's side ──────────────────────────────────────────────────────

export interface GroundEndpoints {
  calibration: (siteKey: string) => string;
  restore: (siteKey: string) => string;
  /** POST Air Calibration (omit: `airCal` answers 503). */
  airCalibration?: (siteKey: string) => string;
  status?: (topic?: string) => string;
  command?: string;
}
/** @deprecated name kept for existing imports. */
export type CalibrationEndpoints = GroundEndpoints;

export type JoinResult = { ok: true; siteTopic: string; snapshot: unknown; broker: unknown } | { ok: false; error: string };

export interface LiveLink {
  /** socket.emit('joinGroundSite', topic, ack); resolve with the server's ack. */
  join: (topic: string) => Promise<JoinResult>;
  leave: () => void;
}

interface MessageLike { source: unknown; origin: string; data: unknown }
interface FrameWindow { postMessage: (message: unknown, targetOrigin: string) => void }

// ─── Restore after reload ────────────────────────────────────────────────────

/** Calibration of the selected site as the dashboard's calApply() reads it. */
export interface RestoredCalibration {
  siteKey: string;
  persisted: boolean;
  calibration: Record<string, number | string | boolean | null>;
  dimsSaved: boolean;
  canEdit?: boolean;
}
export interface RestoredSite { siteTopic: string; siteId?: string; status?: 'online' | 'offline' }
/** The last known view of the dashboard, handed over in `hello` after a reload. */
export interface GroundRestoreState {
  siteTopic: string;
  sites: RestoredSite[];
  broker: ReturnType<typeof filterBroker>;
  snapshot: Partial<SnapshotView> | null;
  calibration: RestoredCalibration | null;
  /** ISO time the state was last written. */
  savedAt: string | null;
}

/** Last known readings older than this are not restored (the site still is). */
export const RESTORE_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const MAX_RESTORED_SITES = 200;
const MAX_CALIBRATION_FIELDS = 40;
const SAVE_DELAY_MS = 1000;

function sanitizeSites(v: unknown): RestoredSite[] {
  if (!Array.isArray(v)) return [];
  const out: RestoredSite[] = [];
  for (const s of v.slice(0, MAX_RESTORED_SITES)) {
    if (!isPlainObject(s) || !validSiteKey(s.siteTopic)) continue;
    const site: RestoredSite = { siteTopic: s.siteTopic };
    const id = shortText(s.siteId, 64);
    if (id) site.siteId = id;
    if (s.status === 'online' || s.status === 'offline') site.status = s.status;
    out.push(site);
  }
  return out;
}

function sanitizeCalibration(v: unknown, siteTopic: string): RestoredCalibration | null {
  if (!isPlainObject(v) || v.siteKey !== siteTopic || !isPlainObject(v.calibration)) return null;
  const calibration: RestoredCalibration['calibration'] = {};
  for (const [k, value] of Object.entries(v.calibration).slice(0, MAX_CALIBRATION_FIELDS)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(k)) continue;
    if (value === null || typeof value === 'boolean' || finite(value) !== undefined) calibration[k] = value as number | boolean | null;
    else if (shortText(value, 200) !== undefined) calibration[k] = value as string;
  }
  const out: RestoredCalibration = { siteKey: siteTopic, persisted: v.persisted === true, calibration, dimsSaved: v.dimsSaved === true };
  if (typeof v.canEdit === 'boolean') out.canEdit = v.canEdit;
  return out;
}

/**
 * A stored restore state → the fields the dashboard may see, or null. Readings and calibration older
 * than RESTORE_MAX_AGE_MS (or with no saved time) are dropped; the selected site alone is kept.
 */
export function sanitizeRestoreState(v: unknown, now = Date.now()): GroundRestoreState | null {
  if (!isPlainObject(v) || !validSiteKey(v.siteTopic)) return null;
  const siteTopic = v.siteTopic;
  const savedAt = shortText(v.savedAt, 40) ?? null;
  const at = savedAt ? Date.parse(savedAt) : NaN;
  const recent = Number.isFinite(at) && now - at <= RESTORE_MAX_AGE_MS && at <= now + 60_000;
  return {
    siteTopic,
    sites: sanitizeSites(v.sites),
    broker: recent && v.broker ? filterBroker(v.broker) : null,
    snapshot: recent && v.snapshot ? filterSnapshot(v.snapshot) : null,
    calibration: recent ? sanitizeCalibration(v.calibration, siteTopic) : null,
    savedAt: recent ? savedAt : null,
  };
}

export interface RestoreStore {
  load: () => unknown;
  save: (state: GroundRestoreState) => void;
}
export interface BridgeDeps {
  /** The dashboard iframe's contentWindow (null before it loads). */
  getFrameWindow: () => FrameWindow | null;
  apiFetch: (input: string, init?: RequestInit) => Promise<Response>;
  endpoints: GroundEndpoints;
  /** UI hints only (the API decides, per site): canCalibrateGroundSite. */
  canEdit: () => boolean;
  canCommand?: () => boolean;
  /** Socket.IO site rooms (omit: `watch` answers LIVE_UNAVAILABLE). */
  live?: LiveLink;
  /** Where the last known view is kept across reloads (omit: nothing is restored). */
  store?: RestoreStore;
  /** Clock (tests). */
  now?: () => number;
}

/** Join with a timeout (a socket that is down never answers). */
export function joinWithTimeout(emitJoin: (topic: string, ack: (r: JoinResult) => void) => void, topic: string, ms = WATCH_TIMEOUT_MS): Promise<JoinResult> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve({ ok: false, error: 'timeout' }); } }, ms);
    emitJoin(topic, (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r && typeof r === 'object' ? r : { ok: false, error: 'server_error' });
    });
  });
}

const JOIN_ERRORS: Record<string, string> = {
  invalid_topic: 'That is not a Ground Monitoring site topic.',
  unauthorized: 'Your session is not valid for live data; sign in again.',
  forbidden: 'Ground Monitoring is not enabled for your account.',
  not_found: 'This site is not registered to your account. Ask an administrator to assign it to you.',
  rate_limited: 'Too many site changes; wait a minute.',
  timeout: 'The SpaceIoT backend did not answer (live link down?).',
  not_connected: 'The live link to the SpaceIoT backend is down.',
};

/**
 * The wrapper's side of the channel. `onMessage` is the window 'message' listener; `hello` tells the
 * dashboard the bridge is there (call it on iframe load); `pushLive` / `onLinkChange` forward the
 * page's Socket.IO events. Messages use targetOrigin '*' because a sandboxed document's origin is
 * opaque and cannot be named; they go only to the iframe's own window and never carry credentials.
 */
export function createGroundMonitoringBridge(deps: BridgeDeps) {
  let inFlight = 0;
  let watched: string | null = null;
  let link: boolean | null = null;
  const now = deps.now ?? Date.now;
  const post = (message: Record<string, unknown>) => {
    const frame = deps.getFrameWindow();
    if (frame) frame.postMessage({ channel: BRIDGE_CHANNEL, v: BRIDGE_VERSION, ...message }, '*');
  };

  // ── Last known view (restored in `hello` after a reload) ──
  // Read on first use (the first hello), not at creation: the page may still be rendering on the
  // server, or the signed-in user not loaded yet.
  let restore: GroundRestoreState | null = null;
  let restoreLoaded = false;
  const loadRestore = () => {
    if (restoreLoaded) return;
    restoreLoaded = true;
    try { restore = sanitizeRestoreState(deps.store?.load(), now()); } catch { restore = null; }
  };
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  const flush = () => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (!dirty || !restore || !deps.store) return;
    dirty = false;
    try { deps.store.save({ ...restore, savedAt: new Date(now()).toISOString() }); } catch { /* best effort */ }
  };
  const remember = (change: (r: GroundRestoreState) => void, siteTopic?: string) => {
    if (!deps.store) return;
    loadRestore();
    if (siteTopic && (!restore || restore.siteTopic !== siteTopic)) {
      restore = { siteTopic, sites: restore?.sites ?? [], broker: restore?.broker ?? null, snapshot: null, calibration: null, savedAt: null };
    }
    if (!restore) return;
    change(restore);
    dirty = true;
    if (!saveTimer) saveTimer = setTimeout(flush, SAVE_DELAY_MS);
  };
  const snap = (r: GroundRestoreState): Partial<SnapshotView> => (r.snapshot ??= {});

  const hello = () => {
    loadRestore();
    const msg: Record<string, unknown> = { type: 'hello', canEdit: !!deps.canEdit(), canCommand: !!deps.canCommand?.() };
    if (restore) msg.restore = restore;
    post(msg);
    if (link !== null) post({ type: 'live', event: 'link', data: { connected: link } });
  };

  /** Successful API replies the dashboard will need again after a reload. */
  function rememberReply(req: BridgeRequest, data: Record<string, unknown>) {
    if (req.action === 'status' && req.siteKey === undefined) {
      remember((r) => {
        if (Array.isArray(data.sites)) r.sites = sanitizeSites(data.sites);
        if (data.broker) r.broker = filterBroker(data.broker);
      });
    } else if (['load', 'save', 'airCal', 'restore'].includes(req.action) && req.siteKey && restore?.siteTopic === req.siteKey && isPlainObject(data.calibration)) {
      remember((r) => {
        const prevSaved = r.calibration?.dimsSaved === true;
        const history = Array.isArray(data.history) ? data.history : [];
        r.calibration = sanitizeCalibration({
          siteKey: req.siteKey, persisted: data.persisted, calibration: data.calibration, canEdit: data.canEdit,
          dimsSaved: req.action === 'save' || prevSaved || history.some((h) => isPlainObject(h) && h.action === 'save'),
        }, r.siteTopic);
      });
    }
  }
  const reply = (req: BridgeRequest, ok: boolean, status: number, data: Record<string, unknown>) =>
    post({ type: 'response', requestId: req.requestId, action: req.action, ok, status, data });

  function joinView(r: JoinResult) {
    if (!r.ok) return null;
    return { siteTopic: r.siteTopic, snapshot: filterSnapshot(r.snapshot), broker: filterBroker(r.broker) };
  }

  async function watch(req: BridgeRequest) {
    if (!deps.live) return reply(req, false, 503, { code: 'LIVE_UNAVAILABLE', error: 'Live data is not available.' });
    const topic = req.siteKey!;
    // The dashboard's selected site (before the join answers, so its calibration load is kept too).
    remember(() => undefined, topic);
    const r = await deps.live.join(topic);
    if (!r.ok) {
      // Socket not up yet (typical right after a reload): keep the site so the join runs on connect
      // (onLinkChange) and its snapshot is pushed then. Refusals end the watch.
      if (r.error === 'not_connected' || r.error === 'timeout') watched = topic;
      else if (watched === topic) watched = null;
      return reply(req, false, r.error === 'forbidden' ? 403 : r.error === 'not_found' ? 404 : r.error === 'invalid_topic' ? 400 : 503, { code: r.error.toUpperCase(), error: JOIN_ERRORS[r.error] ?? 'Live data could not be opened.' });
    }
    watched = r.siteTopic;
    const view = joinView(r)!;
    rememberSnapshot(view);
    reply(req, true, 200, view);
  }

  function rememberSnapshot(view: { siteTopic: string; snapshot: Partial<SnapshotView>; broker: ReturnType<typeof filterBroker> }) {
    remember((r) => {
      // A snapshot without a reading (e.g. after a backend restart) keeps the last one we had.
      const prev = r.snapshot ?? {};
      r.snapshot = { ...prev, ...Object.fromEntries(Object.entries(view.snapshot).filter(([, v]) => v !== null)) };
      if (view.broker) r.broker = view.broker;
    }, view.siteTopic);
  }

  async function run(req: BridgeRequest) {
    if (req.action === 'watch') return watch(req);
    let url: string;
    let init: RequestInit;
    if (req.action === 'status') {
      if (!deps.endpoints.status) return reply(req, false, 503, { code: 'LIVE_UNAVAILABLE', error: 'Live data is not available.' });
      url = deps.endpoints.status(req.siteKey);
      init = { method: 'GET' };
    } else if (req.action === 'command') {
      if (!deps.endpoints.command) return reply(req, false, 503, { code: 'LIVE_UNAVAILABLE', error: 'Commands are not available.' });
      url = deps.endpoints.command;
      init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: req.siteKey, command: req.command!.key, value: req.command!.value }) };
    } else if (req.action === 'airCal') {
      if (!deps.endpoints.airCalibration) return reply(req, false, 503, { code: 'CALIBRATION_UNAVAILABLE', error: 'Air Calibration is not available.' });
      url = deps.endpoints.airCalibration(req.siteKey!);
      init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req.calibration) };
    } else {
      url = req.action === 'restore' ? deps.endpoints.restore(req.siteKey!) : deps.endpoints.calibration(req.siteKey!);
      init = req.action === 'load'
        ? { method: 'GET' }
        : req.action === 'save'
          ? { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req.calibration) }
          : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
    }
    let status = 0;
    let body: unknown = null;
    try {
      const res = await deps.apiFetch(url, init);
      status = res.status;
      try { body = await res.json(); } catch { body = null; }
    } catch {
      reply(req, false, 0, { code: 'NETWORK_ERROR', error: 'The SpaceIoT API could not be reached.' });
      return;
    }
    const data = filterResponseBody(body);
    const ok = status >= 200 && status < 300;
    if (ok) rememberReply(req, data);
    reply(req, ok, status, data);
  }

  function onMessage(event: MessageLike) {
    const frame = deps.getFrameWindow();
    if (!frame || event.source !== frame || event.origin !== 'null') return;
    const msg = parseBridgeMessage(event.data);
    if (!msg) return;
    if (msg.type === 'ready') { hello(); return; }
    if (inFlight >= MAX_IN_FLIGHT) {
      reply(msg, false, 429, { code: 'BRIDGE_BUSY', error: 'Too many requests at once.' });
      return;
    }
    inFlight++;
    void run(msg).finally(() => { inFlight--; });
  }

  /** A Socket.IO event for the dashboard; site events only for the watched site. */
  function pushLive(event: LiveEvent, payload: unknown) {
    const data = filterLiveEvent(event, payload);
    if (!data) return;
    if (event !== 'broker' && data.siteTopic !== watched) return;
    if (event === 'broker') remember((r) => { r.broker = data as ReturnType<typeof filterBroker>; });
    else if (event === 'telemetry') {
      remember((r) => {
        const s = snap(r);
        s.telemetry = data.telemetry as Record<string, number | string>;
        // Same rule as the dashboard: only a fresh (non-retained) packet is a live reading.
        if (data.retained !== true) s.telemetryAt = new Date(now()).toISOString();
      }, data.siteTopic as string);
    } else if (event === 'status') {
      remember((r) => {
        const s = snap(r);
        s.status = data.status as 'online' | 'offline';
        s.statusAt = new Date(now()).toISOString();
        s.statusReason = (data.reason as string | null) ?? null;
      }, data.siteTopic as string);
    }
    post({ type: 'live', event, data });
  }

  /** The page's socket (dis)connected: tell the dashboard; after a reconnect re-join and send a snapshot. */
  function onLinkChange(connected: boolean) {
    link = connected;
    post({ type: 'live', event: 'link', data: { connected } });
    if (connected && watched && deps.live) {
      const topic = watched;
      void deps.live.join(topic).then((r) => {
        if (watched !== topic) return;
        if (!r.ok) {
          if (r.error !== 'not_connected' && r.error !== 'timeout') watched = null;
          return;
        }
        const view = joinView(r)!;
        rememberSnapshot(view);
        post({ type: 'live', event: 'snapshot', data: view });
      });
    }
  }

  function dispose() {
    flush();
    if (watched && deps.live) deps.live.leave();
    watched = null;
  }

  return {
    onMessage, hello, pushLive, onLinkChange, dispose,
    /** Write the last known view now (call on pagehide; otherwise it is written within a second). */
    flush,
    get watchedTopic() { return watched; },
    get restoreState() { loadRestore(); return restore; },
  };
}

/** The original name, kept for existing callers and tests. */
export const createCalibrationBridge = createGroundMonitoringBridge;

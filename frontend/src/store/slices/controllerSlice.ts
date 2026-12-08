/**
 * 4G I/O controllers — listing / detail / live state.
 *
 * Types mirror the backend response (controllerDeviceController.listControllers +
 * controllerService.snapshot). Writes (channel configuration, DO commands) live in
 * lib/controllerRegistryApi.ts; this slice holds no credentials.
 */
import { createSlice, createAsyncThunk, PayloadAction } from '@reduxjs/toolkit';
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import type { ControllerIoConfig } from '@/lib/controllerRegistry';
import { ControllerChannels, pickChannels } from '@/lib/controllerChannels';
import { ControllerPresence, pickPresence } from '@/lib/controllerPresence';
import { ControllerCommandView, pickCommand, upsertCommand } from '@/lib/controllerCommands';
import { ControllerAlarm, compareAlarms, pickAlarm, upsertOpenAlarm } from '@/lib/controllerAlarms';
import { InterlockRule, pickInterlocks } from '@/lib/controllerInterlocks';
import {
  ActivityItem, activityFromCommand, activityFromLink, activityFromLog, activityFromPresence, mergeActivity,
} from '@/lib/dashboard';
import {
  AgeAnchor, ControllerLinkState, ControllerThresholds, DEFAULT_THRESHOLDS, describeApiError,
  HISTORY_RANGES, HistoryRangeKey, HistorySample, restartAgeFromSnapshot, pickThresholds,
} from '@/lib/controllerStatus';

// ─── Types (mirror backend responses) ────────────────────────────────────────

export interface ControllerIoState {
  di: boolean[];
  do: boolean[];
  aiV: number[];
  aoV: number[];
  uptimeS: number;
}

/** Backend controllerService.snapshot() */
export interface ControllerLiveSnapshot {
  deviceId: string;
  controllerId: string;
  linkState: ControllerLinkState;
  telemetryAgeMs: number | null;
  lastTelemetryAt: string | null;
  state: ControllerIoState | null;
  firmwareVersion: string | null;
  lastRebootDetectedAt: string | null;
  rejectedTelemetryCount: number;
  brokerConnected: boolean;
  /** MQTT connection presence (D3.3), independent of linkState. "unavailable" when absent. */
  presence: ControllerPresence;
  /** Firmware wire protocol reported in telemetry: 1 = text commands, no ACK; 2 = command IDs + ACK. */
  protocolVersion: number;
  /** Backend safety flag (CONTROLLER_COMMANDS_ENABLED). Used only to explain disabled DO buttons. */
  commandsEnabled: boolean;
  /** Latest signal / operator / supply values the backend has seen (null = none reported yet). */
  cellular?: ControllerCellular | null;
}

/** Cellular diagnostics reported by the firmware. Never invented: absent = not reported. */
export interface ControllerCellular {
  rssiDbm?: number;
  csq?: number;
  operator?: string;
  supplyMv?: number;
}

/** Registration metadata entered by an authorized user (D3.1). Declared values, not reported. */
export interface ControllerRegistrationInfo {
  communicationType: string;
  project: string;
  siteName: string;
  /** Phase 2B links (absent on legacy controllers that only have the text labels). */
  projectId?: string;
  plantId?: string;
  siteId?: string;
  plantName?: string;
  simNumber?: string;
  simProvider?: string;
  hardwareVersion?: string;
  firmwareVersion?: string;           // declared at registration
  installationNotes?: string;
  registeredAt?: string;
}

/** NetworkDevice JSON with the public controller section (the password hash is never sent). */
export interface ControllerDevice {
  _id: string;
  name: string;
  description?: string;
  status: 'online' | 'offline' | 'error' | 'provisioning';
  tags: string[];
  gsm?: { imei?: string; location?: { lat: number; lng: number } };
  controller: {
    controllerId: string;
    model: string;
    credentialsIssuedAt?: string;       // timestamps only; passwords/hashes never reach the store
    credentialsRotatedAt?: string;
    firmwareVersion?: string;           // firmware-REPORTED version
    assetId?: string;                   // human Controller ID (D3.1); never an MQTT identity
    io?: ControllerIoConfig;
    registration?: ControllerRegistrationInfo;
    channels?: ControllerChannels;      // tags / units / scaling / DO feedback (display only)
    interlocks?: InterlockRule[];       // Phase 2C DO interlocks & permissives (enforced by the backend)
    // Fleet commissioning (hardware identity + provisioning lifecycle; no secrets)
    boardProfileId?: string;
    hardwareRevision?: string;
    expectedPinoutHash?: string;
    macAddress?: string;
    simIccid?: string;
    apn?: string;
    provisioningStatus?: string;
    provisioningArmedUntil?: string | null;
    provisionedAt?: string | null;
    bootstrapCount?: number;
    recoveryRequestedAt?: string | null;
    lastReportedFirmwareVersion?: string;
    lastReportedPinoutHash?: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface ControllerListEntry {
  device: ControllerDevice;
  live: ControllerLiveSnapshot;
  /** Telemetry age anchored to a local monotonic clock (null = never reported). */
  ageAnchor: AgeAnchor | null;
  /** Latest cellular values: from the REST snapshot, then updated by live telemetry. */
  signal?: ControllerCellular;
  /** Age of the last backend-detected restart, anchored to the local monotonic clock. */
  restartAnchor?: AgeAnchor | null;
}

export interface ControllerApiError {
  status: number | null;
  message: string;
}

export interface ControllerDetailStatus {
  id: string | null;
  loading: boolean;
  loaded: boolean;
  error: ControllerApiError | null;
  lastLoadedAt: string | null;
}

export interface ControllerHistoryState {
  rangeKey: HistoryRangeKey;
  rangeStart: number;
  rangeEnd: number;
  samples: HistorySample[];
  loading: boolean;
  error: ControllerApiError | null;
}

/**
 * Server-wide 4G controller switches (audit P1-7), from GET /api/controllers and
 * GET /api/controllers/:id. null = not reported yet. Read-only booleans; they only explain the UI
 * (ControllerConfigBanner), the backend enforces them.
 */
export interface ControllerFeatureFlags {
  /** False: the backend does not receive controller telemetry, so every controller shows offline. */
  controllerMqttSubscribe: boolean | null;
  /** False: CONTROLLER_COMMANDS_ENABLED is off, so output commands are refused. */
  controllerCommandsEnabled: boolean | null;
}

interface ControllerState {
  entries: ControllerListEntry[];
  thresholds: ControllerThresholds;
  brokerConnected: boolean | null;
  featureFlags: ControllerFeatureFlags;
  loading: boolean;
  loaded: boolean;
  error: ControllerApiError | null;
  lastLoadedAt: string | null;
  detail: ControllerDetailStatus;
  history: Record<string, ControllerHistoryState>;
  /** Read-only command audit per device (only for devices whose history was fetched). */
  commands: Record<string, ControllerCommandsState>;
  /** Dashboard activity feed: recent logged events + live room events (bounded, deduplicated). */
  activity: ControllerActivityState;
  /** Open process alarms (Phase 2A) for the caller's controllers: REST load + live socket events. */
  alarms: ControllerAlarmsState;
}

export interface ControllerAlarmsState {
  /** Open (not CLOSED) alarms, most important first. */
  items: ControllerAlarm[];
  loaded: boolean;
  loading: boolean;
  error: ControllerApiError | null;
}

const ALARMS_MAX = 200;

export interface ControllerActivityState {
  items: ActivityItem[];
  /** Live entries are only collected after the feed was requested (dashboard open). */
  enabled: boolean;
  loading: boolean;
  error: ControllerApiError | null;
}

const ACTIVITY_MAX = 30;

export interface ControllerCommandsState {
  items: ControllerCommandView[];
  loading: boolean;
  error: ControllerApiError | null;
}

const initialState: ControllerState = {
  entries: [],
  thresholds: DEFAULT_THRESHOLDS,
  brokerConnected: null,
  featureFlags: { controllerMqttSubscribe: null, controllerCommandsEnabled: null },
  loading: false,
  loaded: false,
  error: null,
  lastLoadedAt: null,
  detail: { id: null, loading: false, loaded: false, error: null, lastLoadedAt: null },
  history: {},
  commands: {},
  activity: { items: [], enabled: false, loading: false, error: null },
  alarms: { items: [], loaded: false, loading: false, error: null },
};

// ─── Safe field selection ────────────────────────────────────────────────────
// API responses may contain fields that must not reach the UI (pendingCommands,
// commandsEnabled, MQTT topics, mqttMode, ICCID/APN, any credential metadata).
// Only the fields named below are ever copied into the store. Registration metadata (asset ID,
// IMEI, project, site, SIM number/provider, notes) is copied for the registry and edit form
// only; the D2 monitoring panels do not render it.

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const nonNeg = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

function pickRegistration(r: unknown): ControllerRegistrationInfo | undefined {
  if (!r || typeof r !== 'object') return undefined;
  const x = r as Record<string, unknown>;
  const picked: ControllerRegistrationInfo = {
    communicationType: String(x.communicationType ?? ''),
    project: String(x.project ?? ''),
    siteName: String(x.siteName ?? ''),
  };
  for (const k of ['simNumber', 'simProvider', 'hardwareVersion', 'firmwareVersion', 'installationNotes', 'registeredAt', 'plantName'] as const) {
    const v = str(x[k]);
    if (v !== undefined) picked[k] = v;
  }
  for (const k of ['projectId', 'plantId', 'siteId'] as const) {
    const v = x[k];
    if (typeof v === 'string' && /^[0-9a-fA-F]{24}$/.test(v)) picked[k] = v;
  }
  return picked;
}

function pickGsm(g: unknown): ControllerDevice['gsm'] {
  if (!g || typeof g !== 'object') return undefined;
  const x = g as Record<string, any>;
  const loc = x.location;
  return {
    ...(str(x.imei) ? { imei: x.imei } : {}),
    ...(loc && typeof loc.lat === 'number' && typeof loc.lng === 'number' ? { location: { lat: loc.lat, lng: loc.lng } } : {}),
  };
}

function pickDevice(d: ControllerDevice): ControllerDevice {
  const io = d.controller?.io;
  return {
    _id: String(d._id),
    name: String(d.name ?? ''),
    description: typeof d.description === 'string' ? d.description : undefined,
    status: d.status,
    tags: Array.isArray(d.tags) ? d.tags.filter((t) => typeof t === 'string') : [],
    gsm: pickGsm(d.gsm),
    controller: {
      controllerId: String(d.controller?.controllerId ?? ''),
      model: String(d.controller?.model ?? ''),
      ...(typeof d.controller?.firmwareVersion === 'string' ? { firmwareVersion: d.controller.firmwareVersion } : {}),
      ...(str(d.controller?.assetId) ? { assetId: d.controller.assetId } : {}),
      ...(str(d.controller?.credentialsIssuedAt) ? { credentialsIssuedAt: d.controller.credentialsIssuedAt } : {}),
      ...(str(d.controller?.credentialsRotatedAt) ? { credentialsRotatedAt: d.controller.credentialsRotatedAt } : {}),
      ...(io && typeof io === 'object' ? { io: { di: nonNeg(io.di), do: nonNeg(io.do), ai: nonNeg(io.ai), ao: nonNeg(io.ao) } } : {}),
      ...(d.controller?.registration ? { registration: pickRegistration(d.controller.registration) } : {}),
      ...(d.controller?.channels ? { channels: pickChannels(d.controller.channels) } : {}),
      ...(Array.isArray(d.controller?.interlocks) ? { interlocks: pickInterlocks(d.controller.interlocks) } : {}),
      ...pickFleet(d.controller as unknown as Record<string, unknown>),
    },
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

/** Fleet commissioning fields, typed copies only. */
function pickFleet(c: Record<string, unknown> | undefined): Partial<ControllerDevice['controller']> {
  if (!c) return {};
  const out: Record<string, unknown> = {};
  for (const k of ['boardProfileId', 'hardwareRevision', 'expectedPinoutHash', 'macAddress', 'simIccid', 'apn', 'provisioningStatus', 'lastReportedFirmwareVersion', 'lastReportedPinoutHash'] as const) {
    if (typeof c[k] === 'string') out[k] = c[k];
  }
  for (const k of ['provisioningArmedUntil', 'provisionedAt', 'recoveryRequestedAt'] as const) {
    if (typeof c[k] === 'string' || c[k] === null) out[k] = c[k];
  }
  if (typeof c.bootstrapCount === 'number') out.bootstrapCount = c.bootstrapCount;
  return out as Partial<ControllerDevice['controller']>;
}

const boolArr = (v: unknown): boolean[] => (Array.isArray(v) ? v.map((x) => x === true) : []);
const numArr = (v: unknown): number[] => (Array.isArray(v) ? v.map((x) => (typeof x === 'number' ? x : Number.NaN)) : []);

function pickState(s: ControllerIoState | null | undefined): ControllerIoState | null {
  if (!s || typeof s !== 'object') return null;
  return { di: boolArr(s.di), do: boolArr(s.do), aiV: numArr(s.aiV), aoV: numArr(s.aoV), uptimeS: Number(s.uptimeS) };
}

function pickLive(l: ControllerLiveSnapshot): ControllerLiveSnapshot {
  return {
    deviceId: String(l.deviceId),
    controllerId: String(l.controllerId ?? ''),
    linkState: l.linkState,
    telemetryAgeMs: typeof l.telemetryAgeMs === 'number' ? l.telemetryAgeMs : null,
    lastTelemetryAt: l.lastTelemetryAt ?? null,
    state: pickState(l.state),
    firmwareVersion: typeof l.firmwareVersion === 'string' ? l.firmwareVersion : null,
    lastRebootDetectedAt: l.lastRebootDetectedAt ?? null,
    rejectedTelemetryCount: Number(l.rejectedTelemetryCount ?? 0),
    brokerConnected: l.brokerConnected === true,
    presence: pickPresence(l.presence),
    protocolVersion: l.protocolVersion === 2 ? 2 : 1,
    commandsEnabled: l.commandsEnabled === true,
    cellular: pickCellular(l.cellular),
  };
}

/** Only well-typed cellular fields are kept; returns null when nothing was reported. */
export function pickCellular(raw: unknown): ControllerCellular | null {
  if (!raw || typeof raw !== 'object') return null;
  const x = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const out: ControllerCellular = {};
  if (n(x.rssiDbm) !== undefined) out.rssiDbm = x.rssiDbm as number;
  if (n(x.csq) !== undefined) out.csq = x.csq as number;
  if (typeof x.operator === 'string' && x.operator.trim()) out.operator = x.operator.trim().slice(0, 32);
  if (n(x.supplyMv) !== undefined) out.supplyMv = x.supplyMv as number;
  return Object.keys(out).length ? out : null;
}

function toEntry(device: ControllerDevice, live: ControllerLiveSnapshot, anchorMono: number, prev?: ControllerListEntry): ControllerListEntry {
  const safeLive = pickLive(live);
  const restartAge = restartAgeFromSnapshot(safeLive.lastTelemetryAt, safeLive.telemetryAgeMs, safeLive.lastRebootDetectedAt);
  return {
    device: pickDevice(device),
    live: safeLive,
    ageAnchor: typeof safeLive.telemetryAgeMs === 'number' ? { ageMs: safeLive.telemetryAgeMs, anchorMono } : null,
    signal: safeLive.cellular ? { ...prev?.signal, ...safeLive.cellular } : prev?.signal,
    restartAnchor: restartAge !== null ? { ageMs: restartAge, anchorMono } : null,
  };
}

function pickSample(s: unknown): HistorySample | null {
  if (!s || typeof s !== 'object') return null;
  const r = s as Record<string, unknown>;
  const t = Date.parse(String(r.ts));
  if (!Number.isFinite(t)) return null;
  return { t, di: boolArr(r.di), do: boolArr(r.do), aiV: numArr(r.aiV), aoV: numArr(r.aoV) };
}

// ─── Thunks ──────────────────────────────────────────────────────────────────

/**
 * JSON request headers for the controller / hierarchy / report calls. The Authorization header is
 * added by lib/apiFetch.ts (current token, one shared refresh on an expired session).
 */
export const jsonHeaders = (): Record<string, string> => ({ 'Content-Type': 'application/json' });

interface ListResponse {
  controllers: Array<{ device: ControllerDevice; live: ControllerLiveSnapshot }>;
  thresholds?: Partial<ControllerThresholds>;
  controllerMqttSubscribe?: unknown;
  controllerCommandsEnabled?: unknown;
}

/** Copies only the two booleans; anything else (missing, non-boolean) keeps the previous value. */
export function pickFeatureFlags(r: unknown, previous: ControllerFeatureFlags): ControllerFeatureFlags {
  const x = r && typeof r === 'object' ? (r as Record<string, unknown>) : {};
  return {
    controllerMqttSubscribe: typeof x.controllerMqttSubscribe === 'boolean' ? x.controllerMqttSubscribe : previous.controllerMqttSubscribe,
    controllerCommandsEnabled: typeof x.controllerCommandsEnabled === 'boolean' ? x.controllerCommandsEnabled : previous.controllerCommandsEnabled,
  };
}

export const fetchControllers = createAsyncThunk<
  { response: ListResponse; anchorMono: number; loadedAt: string },
  void,
  { rejectValue: ControllerApiError }
>('controllers/fetchAll', async (_, { rejectWithValue }) => {
  let res: Response;
  try {
    res = await apiFetch(API_ENDPOINTS.CONTROLLERS, { headers: jsonHeaders(), cache: 'no-store' });
  } catch {
    return rejectWithValue({ status: null, message: describeApiError(null) });
  }
  if (!res.ok) return rejectWithValue({ status: res.status, message: describeApiError(res.status) });
  try {
    const response = (await res.json()) as ListResponse;
    if (!Array.isArray(response?.controllers)) throw new Error('bad shape');
    return { response, anchorMono: performance.now(), loadedAt: new Date().toISOString() };
  } catch {
    return rejectWithValue({ status: res.status, message: 'The server returned an unexpected response.' });
  }
});

interface DetailResponse {
  controller: ControllerDevice;
  live: ControllerLiveSnapshot;
  thresholds?: Partial<ControllerThresholds>;
  controllerMqttSubscribe?: unknown;
  controllerCommandsEnabled?: unknown;
  // pendingCommands, topics, mqttMode are present in the response but intentionally unused.
}

/** GET /api/controllers/:id — read-only. 404 = not found OR not owned (never distinguished). */
export const fetchControllerDetail = createAsyncThunk<
  { id: string; response: DetailResponse; anchorMono: number; loadedAt: string },
  string,
  { rejectValue: ControllerApiError }
>('controllers/fetchDetail', async (id, { rejectWithValue }) => {
  let res: Response;
  try {
    res = await apiFetch(API_ENDPOINTS.CONTROLLER_DETAIL(id), { headers: jsonHeaders(), cache: 'no-store' });
  } catch {
    return rejectWithValue({ status: null, message: describeApiError(null) });
  }
  if (res.status === 404) return rejectWithValue({ status: 404, message: 'Controller not found.' });
  if (!res.ok) return rejectWithValue({ status: res.status, message: describeApiError(res.status) });
  try {
    const response = (await res.json()) as DetailResponse;
    if (!response?.controller?._id || !response?.live) throw new Error('bad shape');
    return { id, response, anchorMono: performance.now(), loadedAt: new Date().toISOString() };
  } catch {
    return rejectWithValue({ status: res.status, message: 'The server returned an unexpected response.' });
  }
});

/** GET /api/controllers/:id/telemetry?from&to&limit — sampled history, read-only. */
export const fetchControllerHistory = createAsyncThunk<
  { id: string; rangeKey: HistoryRangeKey; rangeStart: number; rangeEnd: number; samples: HistorySample[] },
  { id: string; rangeKey: HistoryRangeKey },
  { rejectValue: ControllerApiError }
>('controllers/fetchHistory', async ({ id, rangeKey }, { rejectWithValue }) => {
  const rangeEnd = Date.now();
  const rangeStart = rangeEnd - HISTORY_RANGES[rangeKey].ms;
  const qs = new URLSearchParams({ from: new Date(rangeStart).toISOString(), to: new Date(rangeEnd).toISOString(), limit: '2000' });
  let res: Response;
  try {
    res = await apiFetch(`${API_ENDPOINTS.CONTROLLER_TELEMETRY(id)}?${qs}`, { headers: jsonHeaders(), cache: 'no-store' });
  } catch {
    return rejectWithValue({ status: null, message: describeApiError(null) });
  }
  if (!res.ok) {
    return rejectWithValue({ status: res.status, message: res.status === 404 ? 'Controller not found.' : describeApiError(res.status) });
  }
  try {
    const body = (await res.json()) as { samples?: unknown[] };
    if (!Array.isArray(body?.samples)) throw new Error('bad shape');
    const samples = body.samples.map(pickSample).filter((s): s is HistorySample => s !== null).sort((a, b) => a.t - b.t);
    return { id, rangeKey, rangeStart, rangeEnd, samples };
  } catch {
    return rejectWithValue({ status: res.status, message: 'The server returned an unexpected response.' });
  }
});

/** GET /api/controllers/:id/commands?limit=20 — read-only audit of the latest commands. */
export const fetchControllerCommands = createAsyncThunk<
  { id: string; items: ControllerCommandView[] },
  string,
  { rejectValue: ControllerApiError }
>('controllers/fetchCommands', async (id, { rejectWithValue }) => {
  let res: Response;
  try {
    res = await apiFetch(`${API_ENDPOINTS.CONTROLLER_COMMANDS(id)}?limit=20`, { headers: jsonHeaders(), cache: 'no-store' });
  } catch {
    return rejectWithValue({ status: null, message: describeApiError(null) });
  }
  if (!res.ok) return rejectWithValue({ status: res.status, message: res.status === 404 ? 'Controller not found.' : describeApiError(res.status) });
  try {
    const body = (await res.json()) as { commands?: unknown[] };
    if (!Array.isArray(body?.commands)) throw new Error('bad shape');
    const items = body.commands.map(pickCommand).filter((c): c is ControllerCommandView => c !== null)
      .reduce<ControllerCommandView[]>((acc, c) => upsertCommand(acc, c, 20), []);
    return { id, items };
  } catch {
    return rejectWithValue({ status: res.status, message: 'The server returned an unexpected response.' });
  }
});

/** GET /api/controllers/activity — recent events for the caller's own controllers (dashboard). */
export const fetchControllerActivity = createAsyncThunk<
  ActivityItem[],
  void,
  { rejectValue: ControllerApiError }
>('controllers/fetchActivity', async (_, { rejectWithValue }) => {
  let res: Response;
  try {
    res = await apiFetch(`${API_ENDPOINTS.CONTROLLER_ACTIVITY}?limit=${ACTIVITY_MAX}`, { headers: jsonHeaders(), cache: 'no-store' });
  } catch {
    return rejectWithValue({ status: null, message: describeApiError(null) });
  }
  if (!res.ok) return rejectWithValue({ status: res.status, message: describeApiError(res.status) });
  try {
    const body = (await res.json()) as { activity?: unknown[] };
    if (!Array.isArray(body?.activity)) throw new Error('bad shape');
    return body.activity.map(activityFromLog).filter((a): a is ActivityItem => a !== null);
  } catch {
    return rejectWithValue({ status: res.status, message: 'The server returned an unexpected response.' });
  }
});

/** GET /api/controllers/alarms?status=open — open alarms for the caller's own controllers. */
export const fetchControllerAlarms = createAsyncThunk<
  ControllerAlarm[],
  void,
  { rejectValue: ControllerApiError }
>('controllers/fetchAlarms', async (_, { rejectWithValue }) => {
  let res: Response;
  try {
    res = await apiFetch(`${API_ENDPOINTS.CONTROLLER_ALARMS}?status=open&limit=${ALARMS_MAX}`, { headers: jsonHeaders(), cache: 'no-store' });
  } catch {
    return rejectWithValue({ status: null, message: describeApiError(null) });
  }
  if (!res.ok) return rejectWithValue({ status: res.status, message: describeApiError(res.status) });
  try {
    const body = (await res.json()) as { alarms?: unknown[] };
    if (!Array.isArray(body?.alarms)) throw new Error('bad shape');
    return body.alarms.map(pickAlarm).filter((a): a is ControllerAlarm => a !== null && a.status !== 'CLOSED').sort(compareAlarms);
  } catch {
    return rejectWithValue({ status: res.status, message: 'The server returned an unexpected response.' });
  }
});

// ─── Real-time payloads (backend socket events) ──────────────────────────────

export interface ControllerTelemetryEvent {
  deviceId: string;
  receivedAt: string;
  state: ControllerIoState;
  rebooted: boolean;
  firmwareVersion?: string;
  rssiDbm?: number;
  csq?: number;
  operator?: string;
  supplyMv?: number;
  /** Firmware wire protocol of this telemetry (1 or 2). */
  protocolVersion?: number;
  /** Local monotonic time of receipt (added by the socket hook). */
  anchorMono: number;
}

export interface ControllerStatusEvent {
  deviceId: string;
  linkState: ControllerLinkState;
  lastTelemetryAt: string | null;
  brokerConnected: boolean;
  /** Local receive time (added by the socket hook; used for the activity feed). */
  receivedAt?: string;
}

/** Backend `controllerPresence` socket event (room controller:{deviceId} only). */
export interface ControllerPresenceEvent {
  deviceId: string;
  presence: unknown;
  receivedAt?: string;
}

const pushActivity = (state: ControllerState, item: ActivityItem | null) => {
  if (!item || !state.activity.enabled) return;
  state.activity.items = mergeActivity(state.activity.items, item, ACTIVITY_MAX);
};

// ─── Slice ───────────────────────────────────────────────────────────────────

const controllerSlice = createSlice({
  name: 'controllers',
  initialState,
  reducers: {
    controllerTelemetryReceived(state, action: PayloadAction<ControllerTelemetryEvent>) {
      const e = state.entries.find((x) => x.device._id === action.payload.deviceId);
      if (!e) return; // never create entries from socket data — only the REST list defines membership
      const p = action.payload;
      e.live.state = pickState(p.state);
      e.live.lastTelemetryAt = p.receivedAt;
      e.live.linkState = 'live';
      if (typeof p.firmwareVersion === 'string') e.live.firmwareVersion = p.firmwareVersion;
      if (p.protocolVersion === 1 || p.protocolVersion === 2) e.live.protocolVersion = p.protocolVersion;
      if (p.rebooted) {
        e.live.lastRebootDetectedAt = p.receivedAt;
        e.restartAnchor = { ageMs: 0, anchorMono: p.anchorMono };
      }
      const cellular = pickCellular(p);
      if (cellular) e.signal = { ...e.signal, ...cellular };
      e.ageAnchor = { ageMs: 0, anchorMono: p.anchorMono };
    },
    /** Fresh snapshot from an authorized joinController ack (e.g. after a reconnect). */
    controllerSnapshotReceived(state, action: PayloadAction<{ snapshot: ControllerLiveSnapshot; anchorMono: number }>) {
      const { snapshot, anchorMono } = action.payload;
      const i = state.entries.findIndex((x) => x.device._id === snapshot.deviceId);
      if (i < 0) return;
      state.entries[i] = toEntry(state.entries[i].device, snapshot, anchorMono, state.entries[i]);
    },
    controllerStatusReceived(state, action: PayloadAction<ControllerStatusEvent>) {
      state.brokerConnected = action.payload.brokerConnected;
      const e = state.entries.find((x) => x.device._id === action.payload.deviceId);
      if (!e) return;
      if (action.payload.receivedAt) {
        pushActivity(state, activityFromLink(e.device._id, e.live.linkState, action.payload.linkState, action.payload.receivedAt));
      }
      e.live.linkState = action.payload.linkState;
      e.live.brokerConnected = action.payload.brokerConnected;
    },
    /** MQTT connection presence changed. Never touches the telemetry link state. */
    controllerPresenceReceived(state, action: PayloadAction<ControllerPresenceEvent>) {
      const e = state.entries.find((x) => x.device._id === action.payload.deviceId);
      if (!e) return; // never create entries from socket data
      const next = pickPresence(action.payload.presence);
      if (action.payload.receivedAt) {
        pushActivity(state, activityFromPresence(e.device._id, e.live.presence, next, action.payload.receivedAt));
      }
      e.live.presence = next;
    },
    /** The controller was deleted (own action or `controllerDeleted` socket event): drop all its data. */
    controllerRemoved(state, action: PayloadAction<string>) {
      const id = action.payload;
      state.entries = state.entries.filter((e) => e.device._id !== id);
      delete state.history[id];
      delete state.commands[id];
      state.alarms.items = state.alarms.items.filter((a) => a.deviceId !== id);
      if (state.detail.id === id) {
        state.detail = { ...state.detail, loading: false, loaded: false, error: { status: 404, message: 'This controller was deleted.' } };
      }
    },
    /**
     * `controllerAlarm` socket event or an acknowledge response. Raised / re-raised / cleared /
     * acknowledged alarms are upserted; CLOSED ones leave the open list.
     */
    controllerAlarmReceived(state, action: PayloadAction<unknown>) {
      const alarm = pickAlarm(action.payload);
      if (!alarm) return;
      state.alarms.items = upsertOpenAlarm(state.alarms.items, alarm, ALARMS_MAX);
    },
    /** controllerCommandUpdate socket event. Only updates devices whose command list is loaded. */
    controllerCommandUpdated(state, action: PayloadAction<{ deviceId: string; command: unknown; receivedAt?: string }>) {
      if (action.payload.receivedAt && state.entries.some((x) => x.device._id === action.payload.deviceId)) {
        pushActivity(state, activityFromCommand(action.payload.deviceId, action.payload.command, action.payload.receivedAt));
      }
      const list = state.commands[action.payload.deviceId];
      const cmd = pickCommand(action.payload.command);
      if (!list || !cmd) return;
      list.items = upsertCommand(list.items, cmd, 20);
    },
  },
  extraReducers: (builder) => {
    builder
      .addCase(fetchControllers.pending, (state) => {
        state.loading = true;
      })
      .addCase(fetchControllers.fulfilled, (state, action) => {
        const { response, anchorMono, loadedAt } = action.payload;
        const previous = new Map(state.entries.map((e) => [e.device._id, e]));
        state.entries = response.controllers.map(({ device, live }) => toEntry(device, live, anchorMono, previous.get(String(device._id))));
        state.thresholds = pickThresholds(response.thresholds);
        state.featureFlags = pickFeatureFlags(response, state.featureFlags);
        state.brokerConnected = response.controllers[0]?.live.brokerConnected ?? state.brokerConnected;
        state.loading = false;
        state.loaded = true;
        state.error = null;
        state.lastLoadedAt = loadedAt;
      })
      .addCase(fetchControllers.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload ?? { status: null, message: describeApiError(null) };
      })
      // ── Detail (D2) ──
      .addCase(fetchControllerDetail.pending, (state, action) => {
        if (state.detail.id !== action.meta.arg) {
          state.detail = { id: action.meta.arg, loading: true, loaded: false, error: null, lastLoadedAt: null };
        } else {
          state.detail.loading = true;
        }
      })
      .addCase(fetchControllerDetail.fulfilled, (state, action) => {
        const { id, response, anchorMono, loadedAt } = action.payload;
        if (state.detail.id !== id) return; // user navigated to another controller meanwhile
        const i = state.entries.findIndex((e) => e.device._id === id);
        const entry = toEntry(response.controller, response.live, anchorMono, i >= 0 ? state.entries[i] : undefined);
        if (i >= 0) state.entries[i] = entry; else state.entries.push(entry);
        if (response.thresholds) state.thresholds = pickThresholds(response.thresholds);
        state.featureFlags = pickFeatureFlags(response, state.featureFlags);
        state.brokerConnected = entry.live.brokerConnected;
        state.detail = { id, loading: false, loaded: true, error: null, lastLoadedAt: loadedAt };
      })
      .addCase(fetchControllerDetail.rejected, (state, action) => {
        if (state.detail.id !== action.meta.arg) return;
        state.detail.loading = false;
        state.detail.error = action.payload ?? { status: null, message: describeApiError(null) };
        if (action.payload?.status === 404) {
          // Not found / not owned: drop any cached data so nothing stale is shown.
          state.entries = state.entries.filter((e) => e.device._id !== action.meta.arg);
          state.detail.loaded = false;
        }
      })
      // ── Dashboard activity feed ──
      .addCase(fetchControllerActivity.pending, (state) => {
        state.activity.enabled = true;
        state.activity.loading = true;
      })
      .addCase(fetchControllerActivity.fulfilled, (state, action) => {
        // Logged events are the base; live events received meanwhile are merged (deduplicated).
        const live = state.activity.items.filter((i) => i.source === 'live');
        state.activity.items = [...action.payload, ...live].reduce<ActivityItem[]>((acc, i) => mergeActivity(acc, i, ACTIVITY_MAX), []);
        state.activity.loading = false;
        state.activity.error = null;
      })
      .addCase(fetchControllerActivity.rejected, (state, action) => {
        state.activity.loading = false;
        state.activity.error = action.payload ?? { status: null, message: describeApiError(null) };
      })
      // ── Process alarms (Phase 2A) ──
      .addCase(fetchControllerAlarms.pending, (state) => {
        state.alarms.loading = true;
      })
      .addCase(fetchControllerAlarms.fulfilled, (state, action) => {
        state.alarms = { items: action.payload.slice(0, ALARMS_MAX), loaded: true, loading: false, error: null };
      })
      .addCase(fetchControllerAlarms.rejected, (state, action) => {
        state.alarms.loading = false;
        state.alarms.error = action.payload ?? { status: null, message: describeApiError(null) };
      })
      // ── Command audit (read-only) ──
      .addCase(fetchControllerCommands.pending, (state, action) => {
        const prev = state.commands[action.meta.arg];
        state.commands[action.meta.arg] = { items: prev?.items ?? [], loading: true, error: null };
      })
      .addCase(fetchControllerCommands.fulfilled, (state, action) => {
        state.commands[action.payload.id] = { items: action.payload.items, loading: false, error: null };
      })
      .addCase(fetchControllerCommands.rejected, (state, action) => {
        const prev = state.commands[action.meta.arg];
        state.commands[action.meta.arg] = { items: prev?.items ?? [], loading: false, error: action.payload ?? { status: null, message: describeApiError(null) } };
      })
      // ── History (D2) ──
      .addCase(fetchControllerHistory.pending, (state, action) => {
        const { id, rangeKey } = action.meta.arg;
        const prev = state.history[id];
        state.history[id] = {
          rangeKey,
          rangeStart: prev?.rangeKey === rangeKey ? prev.rangeStart : 0,
          rangeEnd: prev?.rangeKey === rangeKey ? prev.rangeEnd : 0,
          samples: prev?.rangeKey === rangeKey ? prev.samples : [],
          loading: true,
          error: null,
        };
      })
      .addCase(fetchControllerHistory.fulfilled, (state, action) => {
        const { id, rangeKey, rangeStart, rangeEnd, samples } = action.payload;
        if (state.history[id]?.rangeKey !== rangeKey) return; // a newer range was selected
        state.history[id] = { rangeKey, rangeStart, rangeEnd, samples, loading: false, error: null };
      })
      .addCase(fetchControllerHistory.rejected, (state, action) => {
        const { id, rangeKey } = action.meta.arg;
        const h = state.history[id];
        if (!h || h.rangeKey !== rangeKey) return;
        h.loading = false;
        h.error = action.payload ?? { status: null, message: describeApiError(null) };
      });
  },
});

export const {
  controllerTelemetryReceived, controllerStatusReceived, controllerSnapshotReceived, controllerPresenceReceived, controllerCommandUpdated,
  controllerRemoved, controllerAlarmReceived,
} = controllerSlice.actions;
export default controllerSlice.reducer;

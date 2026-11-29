/**
 * 4G I/O controllers — READ-ONLY listing state (Stage D1).
 *
 * Uses only GET /api/controllers. Types mirror the backend response
 * (controllerDeviceController.listControllers + controllerService.snapshot).
 * Contains no command, provisioning or credential functionality by design.
 */
import { createSlice, createAsyncThunk, PayloadAction } from '@reduxjs/toolkit';
import { API_ENDPOINTS } from '@/lib/config';
import type { ControllerIoConfig } from '@/lib/controllerRegistry';
import { ControllerPresence, pickPresence } from '@/lib/controllerPresence';
import { ControllerCommandView, pickCommand, upsertCommand } from '@/lib/controllerCommands';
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
  /** Present in the API response but deliberately NOT copied into the store or rendered. */
  commandsEnabled?: never;
}

/** Registration metadata entered by an authorized user (D3.1). Declared values, not reported. */
export interface ControllerRegistrationInfo {
  communicationType: string;
  project: string;
  siteName: string;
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
  };
  createdAt: string;
  updatedAt: string;
}

export interface ControllerListEntry {
  device: ControllerDevice;
  live: ControllerLiveSnapshot;
  /** Telemetry age anchored to a local monotonic clock (null = never reported). */
  ageAnchor: AgeAnchor | null;
  /** Signal values seen in live telemetry this session (not part of the REST snapshot). */
  signal?: { rssiDbm?: number; csq?: number };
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

interface ControllerState {
  entries: ControllerListEntry[];
  thresholds: ControllerThresholds;
  brokerConnected: boolean | null;
  loading: boolean;
  loaded: boolean;
  error: ControllerApiError | null;
  lastLoadedAt: string | null;
  detail: ControllerDetailStatus;
  history: Record<string, ControllerHistoryState>;
  /** Read-only command audit per device (only for devices whose history was fetched). */
  commands: Record<string, ControllerCommandsState>;
}

export interface ControllerCommandsState {
  items: ControllerCommandView[];
  loading: boolean;
  error: ControllerApiError | null;
}

const initialState: ControllerState = {
  entries: [],
  thresholds: DEFAULT_THRESHOLDS,
  brokerConnected: null,
  loading: false,
  loaded: false,
  error: null,
  lastLoadedAt: null,
  detail: { id: null, loading: false, loaded: false, error: null, lastLoadedAt: null },
  history: {},
  commands: {},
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
  for (const k of ['simNumber', 'simProvider', 'hardwareVersion', 'firmwareVersion', 'installationNotes', 'registeredAt'] as const) {
    const v = str(x[k]);
    if (v !== undefined) picked[k] = v;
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
    },
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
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
  };
}

function toEntry(device: ControllerDevice, live: ControllerLiveSnapshot, anchorMono: number, prev?: ControllerListEntry): ControllerListEntry {
  const safeLive = pickLive(live);
  const restartAge = restartAgeFromSnapshot(safeLive.lastTelemetryAt, safeLive.telemetryAgeMs, safeLive.lastRebootDetectedAt);
  return {
    device: pickDevice(device),
    live: safeLive,
    ageAnchor: typeof safeLive.telemetryAgeMs === 'number' ? { ageMs: safeLive.telemetryAgeMs, anchorMono } : null,
    signal: prev?.signal,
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

export const authHeaders = (): Record<string, string> => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (typeof window !== 'undefined') {
    const token = localStorage.getItem('token');
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  return headers;
};

interface ListResponse {
  controllers: Array<{ device: ControllerDevice; live: ControllerLiveSnapshot }>;
  thresholds?: Partial<ControllerThresholds>;
}

export const fetchControllers = createAsyncThunk<
  { response: ListResponse; anchorMono: number; loadedAt: string },
  void,
  { rejectValue: ControllerApiError }
>('controllers/fetchAll', async (_, { rejectWithValue }) => {
  let res: Response;
  try {
    res = await fetch(API_ENDPOINTS.CONTROLLERS, { headers: authHeaders(), cache: 'no-store' });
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
    res = await fetch(API_ENDPOINTS.CONTROLLER_DETAIL(id), { headers: authHeaders(), cache: 'no-store' });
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
    res = await fetch(`${API_ENDPOINTS.CONTROLLER_TELEMETRY(id)}?${qs}`, { headers: authHeaders(), cache: 'no-store' });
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
    res = await fetch(`${API_ENDPOINTS.CONTROLLER_COMMANDS(id)}?limit=20`, { headers: authHeaders(), cache: 'no-store' });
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

// ─── Real-time payloads (backend socket events) ──────────────────────────────

export interface ControllerTelemetryEvent {
  deviceId: string;
  receivedAt: string;
  state: ControllerIoState;
  rebooted: boolean;
  firmwareVersion?: string;
  rssiDbm?: number;
  csq?: number;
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
}

/** Backend `controllerPresence` socket event (room controller:{deviceId} only). */
export interface ControllerPresenceEvent {
  deviceId: string;
  presence: unknown;
}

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
      if (typeof p.rssiDbm === 'number' || typeof p.csq === 'number') e.signal = { rssiDbm: p.rssiDbm, csq: p.csq };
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
      e.live.linkState = action.payload.linkState;
      e.live.brokerConnected = action.payload.brokerConnected;
    },
    /** MQTT connection presence changed. Never touches the telemetry link state. */
    controllerPresenceReceived(state, action: PayloadAction<ControllerPresenceEvent>) {
      const e = state.entries.find((x) => x.device._id === action.payload.deviceId);
      if (!e) return; // never create entries from socket data
      e.live.presence = pickPresence(action.payload.presence);
    },
    /** controllerCommandUpdate socket event. Only updates devices whose command list is loaded. */
    controllerCommandUpdated(state, action: PayloadAction<{ deviceId: string; command: unknown }>) {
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
} = controllerSlice.actions;
export default controllerSlice.reducer;

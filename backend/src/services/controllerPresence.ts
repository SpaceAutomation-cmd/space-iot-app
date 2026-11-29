/**
 * MQTT connection presence for 4G controllers (D3.3) — LOCAL Aedes broker only.
 *
 * Presence answers "is the controller's MQTT session open right now?" and is deliberately
 * independent of the telemetry link state (live / stale / offline), which answers "how old is
 * the last valid telemetry?". A controller can be connected but silent, or (briefly) report
 * telemetry age "live" while its session has just dropped.
 *
 * This module is pure in-memory bookkeeping: no database, no Socket.io, no broker. The
 * controller service feeds it broker events and turns the returned changes into bounded
 * persistence, room-scoped emits and rate-limited activity-log entries.
 *
 * Rules:
 *   - "connected" is reported ONLY while an authenticated session is open in this process.
 *     A stored "connected" value (e.g. from before a restart) is never shown as connected.
 *   - Sessions are tracked per client object, not per controller ID. Aedes lets the newest
 *     session with a duplicate client ID win; a late disconnect from a replaced session is
 *     ignored instead of marking the controller disconnected.
 *   - Nothing here ever sees, stores or returns a password, hash or IP address.
 *
 * HiveMQ / AWS IoT modes cannot observe broker sessions from the backend, so presence is
 * reported as "unavailable" there (see docs/controllers-4g.md).
 */
import {
  PRESENCE_FLAP_THRESHOLD, PRESENCE_FLAP_WINDOW_MS, PRESENCE_HISTORY_WINDOW_MS, PRESENCE_TAKEOVER_SETTLE_MS,
} from './controllerProtocol';

export const STORED_PRESENCE_STATES = ['never_connected', 'connected', 'disconnected'] as const;
export type StoredPresenceState = (typeof STORED_PRESENCE_STATES)[number];
export type PresenceState = StoredPresenceState | 'unavailable';

export const DISCONNECT_REASONS = [
  'client_disconnect',   // controller sent an MQTT DISCONNECT
  'keepalive_timeout',   // broker saw no packet within 1.5 × the keepalive interval
  'connection_error',    // protocol / socket error on the session
  'connection_lost',     // TCP connection closed without DISCONNECT
  'session_takeover',    // a newer session logged in with the same client ID
  'backend_restart',     // the in-process broker restarted with the backend
] as const;
export type DisconnectReason = (typeof DISCONNECT_REASONS)[number];

export const AUTH_FAILURE_REASONS = [
  'identity_mismatch',      // username ≠ client ID
  'missing_credentials',    // no username or password
  'unknown_controller',     // no such controller (never persisted)
  'credentials_not_issued', // controller exists but has no credentials yet
  'bad_credentials',        // wrong password
  'internal_error',         // verification failed internally (fail closed)
] as const;
export type AuthFailureReason = (typeof AUTH_FAILURE_REASONS)[number];

/** Persisted shape (NetworkDevice.controller.presence). No IP addresses, no secrets. */
export interface StoredPresence {
  state?: StoredPresenceState;
  lastConnectedAt?: Date | string;
  lastDisconnectedAt?: Date | string;
  lastDisconnectReason?: DisconnectReason;
  lastAuthFailureAt?: Date | string;
  lastAuthFailureReason?: AuthFailureReason;
  authFailureCount?: number;
  connectCount?: number;
  takeoverCount?: number;
  lastTakeoverAt?: Date | string;
  flapping?: boolean;
  flappingSince?: Date | string;
}

/** Public shape sent over REST snapshots and the controllerPresence socket event. */
export interface PublicPresence {
  supported: boolean;
  state: PresenceState;
  connectedSince: string | null;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  lastDisconnectReason: DisconnectReason | null;
  lastAuthFailureAt: string | null;
  lastAuthFailureReason: AuthFailureReason | null;
  authFailureCount: number;
  authFailuresLastHour: number;
  connectCount: number;
  connectsLastHour: number;
  takeoverCount: number;
  lastTakeoverAt: string | null;
  flapping: boolean;
}

interface Session {
  client: object;
  controllerId: string;
  reason?: DisconnectReason;
  closed: boolean;
  replaced?: boolean;
}

/** Bookkeeping owned by the controller service (persistence / emit / log throttles). */
export interface PresenceIo {
  dirty: boolean;
  lastWriteAt?: number;
  lastEmitAt?: number;
  emitPending: boolean;
  lastLogAt?: number;
  pendingLog: Partial<Record<PresenceEvent, number>>;
}

export interface PresenceEntry {
  controllerId: string;
  deviceId: string;
  state: StoredPresenceState;
  connectedSince?: number;
  lastConnectedAt?: number;
  lastDisconnectedAt?: number;
  lastDisconnectReason?: DisconnectReason;
  lastAuthFailureAt?: number;
  lastAuthFailureReason?: AuthFailureReason;
  authFailureCount: number;
  connectCount: number;
  takeoverCount: number;
  lastTakeoverAt?: number;
  flapping: boolean;
  flappingSince?: number;
  /** Connection / auth-failure timestamps within PRESENCE_HISTORY_WINDOW_MS (bounded). */
  connects: number[];
  authFailures: number[];
  current: Session | null;
  takeoverPending?: { by: object; at: number };
  /** Emission of a takeover disconnect is held until the new session is ready (or this passes). */
  takeoverSettleUntil?: number;
  io: PresenceIo;
}

export type PresenceEvent = 'connected' | 'disconnected' | 'takeover' | 'flapping_started' | 'flapping_cleared' | 'auth_failure';

export interface PresenceChange {
  controllerId: string;
  events: PresenceEvent[];
  /** now = emit at once; throttled = emit at most every PRESENCE_EMIT_MIN_GAP_MS; hold = wait for sweep / next session. */
  emit: 'now' | 'throttled' | 'hold';
}

const MAX_WINDOW_ENTRIES = 200;

const toMs = (v: Date | string | number | undefined | null): number | undefined => {
  if (v === undefined || v === null) return undefined;
  const t = typeof v === 'number' ? v : new Date(v).getTime();
  return Number.isFinite(t) ? t : undefined;
};
const iso = (ms: number | undefined): string | null => (ms === undefined ? null : new Date(ms).toISOString());
const nonNegInt = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const oneOf = <T extends string>(list: readonly T[], v: unknown): T | undefined =>
  (typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : undefined);

function pushBounded(list: number[], t: number): void {
  list.push(t);
  if (list.length > MAX_WINDOW_ENTRIES) list.splice(0, list.length - MAX_WINDOW_ENTRIES);
}
const countSince = (list: number[], since: number): number => list.reduce((n, t) => (t >= since ? n + 1 : n), 0);
function prune(list: number[], since: number): void {
  let i = 0;
  while (i < list.length && list[i] < since) i++;
  if (i > 0) list.splice(0, i);
}

const emptyIo = (): PresenceIo => ({ dirty: false, emitPending: false, pendingLog: {} });

/** A detached entry built from a stored record (used for display when nothing is in memory). */
export function entryFromStored(controllerId: string, deviceId: string, stored?: StoredPresence | null): PresenceEntry {
  const s = stored ?? {};
  const state = oneOf(STORED_PRESENCE_STATES, s.state) ?? (toMs(s.lastConnectedAt) !== undefined ? 'disconnected' : 'never_connected');
  return {
    controllerId,
    deviceId,
    state,
    lastConnectedAt: toMs(s.lastConnectedAt),
    lastDisconnectedAt: toMs(s.lastDisconnectedAt),
    lastDisconnectReason: oneOf(DISCONNECT_REASONS, s.lastDisconnectReason),
    lastAuthFailureAt: toMs(s.lastAuthFailureAt),
    lastAuthFailureReason: oneOf(AUTH_FAILURE_REASONS, s.lastAuthFailureReason),
    authFailureCount: nonNegInt(s.authFailureCount),
    connectCount: nonNegInt(s.connectCount),
    takeoverCount: nonNegInt(s.takeoverCount),
    lastTakeoverAt: toMs(s.lastTakeoverAt),
    flapping: false,          // flapping is a live, windowed condition; it is re-derived, never restored
    connects: [],
    authFailures: [],
    current: null,
    io: emptyIo(),
  };
}

/** Persisted record for an entry. "connected" is stored only while a session is open. */
export function toStored(e: PresenceEntry): StoredPresence {
  const d = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms));
  return {
    state: e.current ? 'connected' : e.state === 'connected' ? 'disconnected' : e.state,
    lastConnectedAt: d(e.lastConnectedAt),
    lastDisconnectedAt: d(e.lastDisconnectedAt),
    lastDisconnectReason: e.lastDisconnectReason,
    lastAuthFailureAt: d(e.lastAuthFailureAt),
    lastAuthFailureReason: e.lastAuthFailureReason,
    authFailureCount: e.authFailureCount,
    connectCount: e.connectCount,
    takeoverCount: e.takeoverCount,
    lastTakeoverAt: d(e.lastTakeoverAt),
    flapping: e.flapping,
    flappingSince: d(e.flappingSince),
  };
}

export const UNAVAILABLE_PRESENCE: Readonly<PublicPresence> = Object.freeze({
  supported: false, state: 'unavailable', connectedSince: null, lastConnectedAt: null, lastDisconnectedAt: null,
  lastDisconnectReason: null, lastAuthFailureAt: null, lastAuthFailureReason: null, authFailureCount: 0,
  authFailuresLastHour: 0, connectCount: 0, connectsLastHour: 0, takeoverCount: 0, lastTakeoverAt: null, flapping: false,
});

export function publicPresence(e: PresenceEntry | undefined, supported: boolean, now: number): PublicPresence {
  if (!supported || !e) return { ...UNAVAILABLE_PRESENCE };
  const since = now - PRESENCE_HISTORY_WINDOW_MS;
  // Never fake online: "connected" requires an open session in this process.
  const state: PresenceState = e.current ? 'connected' : e.state === 'connected' ? 'disconnected' : e.state;
  return {
    supported: true,
    state,
    connectedSince: e.current ? iso(e.connectedSince) : null,
    lastConnectedAt: iso(e.lastConnectedAt),
    lastDisconnectedAt: iso(e.lastDisconnectedAt),
    lastDisconnectReason: e.lastDisconnectReason ?? null,
    lastAuthFailureAt: iso(e.lastAuthFailureAt),
    lastAuthFailureReason: e.lastAuthFailureReason ?? null,
    authFailureCount: e.authFailureCount,
    authFailuresLastHour: countSince(e.authFailures, since),
    connectCount: e.connectCount,
    connectsLastHour: countSince(e.connects, since),
    takeoverCount: e.takeoverCount,
    lastTakeoverAt: iso(e.lastTakeoverAt),
    flapping: e.flapping,
  };
}

export class PresenceTracker {
  private entries = new Map<string, PresenceEntry>();
  private sessions = new WeakMap<object, Session>();

  get(controllerId: string): PresenceEntry | undefined { return this.entries.get(controllerId); }
  values(): IterableIterator<PresenceEntry> { return this.entries.values(); }
  delete(controllerId: string): void { this.entries.delete(controllerId); }
  clear(): void { this.entries.clear(); this.sessions = new WeakMap(); }

  /** Add an entry for a known controller (never for an unverified ID). Returns the entry. */
  ensure(controllerId: string, deviceId: string): PresenceEntry {
    let e = this.entries.get(controllerId);
    if (!e) {
      e = entryFromStored(controllerId, deviceId);
      this.entries.set(controllerId, e);
    } else if (!e.deviceId && deviceId) {
      e.deviceId = deviceId;
    }
    return e;
  }

  /**
   * Load a stored record at startup. With brokerRestarted (local mode: the broker lives in this
   * process), a stored "connected" becomes "disconnected / backend_restart". Never overwrites an
   * entry that already saw live events. Returns true when the stored record needs rewriting.
   */
  load(controllerId: string, deviceId: string, stored: StoredPresence | null | undefined, brokerRestarted: boolean, now: number): boolean {
    const existing = this.entries.get(controllerId);
    if (existing) {
      if (!existing.deviceId) existing.deviceId = deviceId;
      return false;
    }
    const e = entryFromStored(controllerId, deviceId, stored);
    this.entries.set(controllerId, e);
    if (brokerRestarted && (stored?.state === 'connected' || stored?.flapping === true)) {
      if (e.state === 'connected') {
        e.state = 'disconnected';
        e.lastDisconnectedAt = now;
        e.lastDisconnectReason = 'backend_restart';
      }
      e.io.dirty = true;
      return true;
    }
    return false;
  }

  /** The broker accepted a controller's credentials (called before Aedes registers the session). */
  authenticated(controllerId: string, client: object, now: number): void {
    const e = this.entries.get(controllerId);
    if (e?.current && e.current.client !== client && !e.current.closed) e.takeoverPending = { by: client, at: now };
  }

  /** The session is fully established (CONNACK sent). */
  ready(controllerId: string, deviceId: string, client: object, now: number): PresenceChange {
    const e = this.ensure(controllerId, deviceId);
    const events: PresenceEvent[] = [];
    const prev = e.current;
    if (prev && prev.client !== client && !prev.closed) {
      // The old session's close has not been seen yet (late-disconnect ordering): newest wins.
      prev.replaced = true;
      e.takeoverCount += 1;
      e.lastTakeoverAt = now;
      events.push('takeover');
    }
    e.takeoverPending = undefined;
    e.takeoverSettleUntil = undefined;

    const session: Session = { client, controllerId, closed: false };
    this.sessions.set(client, session);
    e.current = session;
    e.state = 'connected';
    e.connectedSince = now;
    e.lastConnectedAt = now;
    e.connectCount += 1;
    prune(e.connects, now - PRESENCE_HISTORY_WINDOW_MS);
    pushBounded(e.connects, now);
    events.push('connected');

    if (!e.flapping && countSince(e.connects, now - PRESENCE_FLAP_WINDOW_MS) >= PRESENCE_FLAP_THRESHOLD) {
      e.flapping = true;
      e.flappingSince = now;
      events.push('flapping_started');
    }
    return { controllerId, events, emit: 'now' };
  }

  keepaliveTimeout(client: object): void {
    const s = this.sessions.get(client);
    if (s && !s.reason) s.reason = 'keepalive_timeout';
  }

  clientError(client: object): void {
    const s = this.sessions.get(client);
    if (s && !s.reason) s.reason = 'connection_error';
  }

  /** The session closed. Returns null when it is not the controller's current session. */
  closed(client: object, cleanDisconnect: boolean, now: number): PresenceChange | null {
    const s = this.sessions.get(client);
    if (!s || s.closed) return null;
    s.closed = true;
    const e = this.entries.get(s.controllerId);
    if (!e || e.current !== s) return null; // replaced session: its late disconnect is ignored

    const pending = e.takeoverPending;
    const takeover = !!pending && pending.by !== client && now - pending.at <= PRESENCE_TAKEOVER_SETTLE_MS;
    e.current = null;
    e.state = 'disconnected';
    e.connectedSince = undefined;
    e.lastDisconnectedAt = now;
    e.lastDisconnectReason = takeover ? 'session_takeover' : s.reason ?? (cleanDisconnect ? 'client_disconnect' : 'connection_lost');
    if (!takeover) {
      e.takeoverPending = undefined;
      return { controllerId: e.controllerId, events: ['disconnected'], emit: 'now' };
    }
    e.takeoverCount += 1;
    e.lastTakeoverAt = now;
    e.takeoverSettleUntil = now + PRESENCE_TAKEOVER_SETTLE_MS;
    // Hold the "disconnected" emit: the replacing session is normally ready within milliseconds.
    return { controllerId: e.controllerId, events: ['disconnected', 'takeover'], emit: 'hold' };
  }

  /** A known controller failed authentication. */
  authFailure(controllerId: string, deviceId: string, reason: AuthFailureReason, now: number): PresenceChange {
    const e = this.ensure(controllerId, deviceId);
    e.lastAuthFailureAt = now;
    e.lastAuthFailureReason = reason;
    e.authFailureCount += 1;
    prune(e.authFailures, now - PRESENCE_HISTORY_WINDOW_MS);
    pushBounded(e.authFailures, now);
    return { controllerId, events: ['auth_failure'], emit: 'throttled' };
  }

  /** Periodic: finish held takeovers, clear flapping, prune windows. */
  sweep(now: number): PresenceChange[] {
    const changes: PresenceChange[] = [];
    for (const e of this.entries.values()) {
      const events: PresenceEvent[] = [];
      let emit = false;
      if (e.takeoverSettleUntil !== undefined && now >= e.takeoverSettleUntil) {
        e.takeoverSettleUntil = undefined;
        e.takeoverPending = undefined;
        emit = true; // the replacing session never became ready: publish the disconnect
      }
      if (e.flapping && countSince(e.connects, now - PRESENCE_FLAP_WINDOW_MS) < PRESENCE_FLAP_THRESHOLD) {
        e.flapping = false;
        e.flappingSince = undefined;
        events.push('flapping_cleared');
        emit = true;
      }
      prune(e.connects, now - PRESENCE_HISTORY_WINDOW_MS);
      prune(e.authFailures, now - PRESENCE_HISTORY_WINDOW_MS);
      if (emit) changes.push({ controllerId: e.controllerId, events, emit: 'now' });
    }
    return changes;
  }
}

// ─── Aedes wiring ─────────────────────────────────────────────────────────────

/** What the broker wiring calls; implemented by the controller service. */
export interface PresenceSink {
  presenceClientReady(client: object, controllerId: string): void;
  presenceKeepaliveTimeout(client: object): void;
  presenceClientError(client: object): void;
  presenceClientClosed(client: object, cleanDisconnect: boolean): void;
}

type Identity = { kind: string; controllerId?: string };

/**
 * Forward Aedes session events for authenticated CONTROLLER identities only. Anonymous,
 * legacy and internal clients are ignored. A failing sink never affects the broker.
 */
export function attachControllerPresence(aedes: any, identityOf: (client: any) => Identity, sink: PresenceSink): void {
  const controllerOf = (client: any): string | null => {
    if (!client) return null;
    const id = identityOf(client);
    return id.kind === 'controller' && id.controllerId ? id.controllerId : null;
  };
  const safe = (fn: () => void) => { try { fn(); } catch (e) { console.error('[Controllers] presence handler error:', e); } };

  aedes.on('clientReady', (client: any) => {
    const id = controllerOf(client);
    if (id) safe(() => sink.presenceClientReady(client, id));
  });
  aedes.on('keepaliveTimeout', (client: any) => {
    if (controllerOf(client)) safe(() => sink.presenceKeepaliveTimeout(client));
  });
  aedes.on('clientError', (client: any) => {
    if (controllerOf(client)) safe(() => sink.presenceClientError(client));
  });
  aedes.on('clientDisconnect', (client: any) => {
    // Aedes sets _disconnected only when a valid MQTT DISCONNECT packet was received.
    if (controllerOf(client)) safe(() => sink.presenceClientClosed(client, client?._disconnected === true));
  });
}

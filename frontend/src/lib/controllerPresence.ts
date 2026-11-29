/**
 * 4G controller MQTT CONNECTION presence (D3.3): PURE helpers, no imports, unit-testable.
 *
 * Presence ("is the controller's MQTT session open?") is shown separately from the telemetry
 * link state (Online / Stale / Offline), which this module never changes or redefines.
 *
 * Mirrors backend/src/services/controllerPresence.ts. Only the fields named here are ever copied
 * from API / socket payloads; anything missing, malformed or unknown falls back to "unavailable".
 * "Connected" is shown only when the backend explicitly reports an open session.
 */

export type ControllerPresenceState = 'connected' | 'disconnected' | 'never_connected' | 'unavailable';

export const DISCONNECT_REASON_LABELS: Record<string, string> = {
  client_disconnect: 'Controller disconnected cleanly',
  keepalive_timeout: 'Keepalive timeout (no packets from the controller)',
  connection_error: 'Connection error',
  connection_lost: 'Connection lost',
  session_takeover: 'Replaced by a newer session with the same identity',
  backend_restart: 'Backend restarted',
};

export const AUTH_FAILURE_REASON_LABELS: Record<string, string> = {
  identity_mismatch: 'Username does not match the client ID',
  missing_credentials: 'No username or password sent',
  unknown_controller: 'Unknown controller',
  credentials_not_issued: 'Credentials have not been issued',
  bad_credentials: 'Invalid credentials',
  internal_error: 'Verification error',
};

export interface ControllerPresence {
  supported: boolean;
  state: ControllerPresenceState;
  connectedSince: string | null;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  lastDisconnectReason: string | null;
  lastAuthFailureAt: string | null;
  lastAuthFailureReason: string | null;
  authFailureCount: number;
  authFailuresLastHour: number;
  connectCount: number;
  connectsLastHour: number;
  takeoverCount: number;
  lastTakeoverAt: string | null;
  flapping: boolean;
}

export const UNAVAILABLE_PRESENCE: ControllerPresence = {
  supported: false, state: 'unavailable', connectedSince: null, lastConnectedAt: null, lastDisconnectedAt: null,
  lastDisconnectReason: null, lastAuthFailureAt: null, lastAuthFailureReason: null, authFailureCount: 0,
  authFailuresLastHour: 0, connectCount: 0, connectsLastHour: 0, takeoverCount: 0, lastTakeoverAt: null, flapping: false,
};

const STATES: ControllerPresenceState[] = ['connected', 'disconnected', 'never_connected'];
const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const knownKey = (labels: Record<string, string>, v: unknown): string | null =>
  (typeof v === 'string' && Object.prototype.hasOwnProperty.call(labels, v) ? v : null);

/** Safe copy of a backend presence object. Anything unexpected → "unavailable". */
export function pickPresence(raw: unknown): ControllerPresence {
  if (!raw || typeof raw !== 'object') return { ...UNAVAILABLE_PRESENCE };
  const x = raw as Record<string, unknown>;
  if (x.supported !== true || !STATES.includes(x.state as ControllerPresenceState)) return { ...UNAVAILABLE_PRESENCE };
  const state = x.state as ControllerPresenceState;
  return {
    supported: true,
    state,
    connectedSince: state === 'connected' ? isoOrNull(x.connectedSince) : null,
    lastConnectedAt: isoOrNull(x.lastConnectedAt),
    lastDisconnectedAt: isoOrNull(x.lastDisconnectedAt),
    lastDisconnectReason: knownKey(DISCONNECT_REASON_LABELS, x.lastDisconnectReason),
    lastAuthFailureAt: isoOrNull(x.lastAuthFailureAt),
    lastAuthFailureReason: knownKey(AUTH_FAILURE_REASON_LABELS, x.lastAuthFailureReason),
    authFailureCount: count(x.authFailureCount),
    authFailuresLastHour: count(x.authFailuresLastHour),
    connectCount: count(x.connectCount),
    connectsLastHour: count(x.connectsLastHour),
    takeoverCount: count(x.takeoverCount),
    lastTakeoverAt: isoOrNull(x.lastTakeoverAt),
    flapping: x.flapping === true,
  };
}

export type PresenceBadgeKey = 'connected' | 'disconnected' | 'awaiting' | 'flapping' | 'unavailable';

export interface PresenceDescription {
  key: PresenceBadgeKey;
  label: string;
  description: string;
}

export function describePresence(p: ControllerPresence | null | undefined): PresenceDescription {
  if (!p || !p.supported || p.state === 'unavailable') {
    return { key: 'unavailable', label: 'Not available', description: 'MQTT connection status is not available in this broker mode' };
  }
  if (p.state === 'never_connected') {
    return { key: 'awaiting', label: 'Awaiting first connection', description: 'The controller has not connected to the MQTT broker yet' };
  }
  if (p.flapping) {
    return {
      key: 'flapping',
      label: p.state === 'connected' ? 'Connected · unstable' : 'Disconnected · unstable',
      description: 'Reconnecting repeatedly (5 or more connections within 10 minutes)',
    };
  }
  if (p.state === 'connected') return { key: 'connected', label: 'Connected', description: 'MQTT session is open' };
  const reason = p.lastDisconnectReason ? DISCONNECT_REASON_LABELS[p.lastDisconnectReason] : null;
  return { key: 'disconnected', label: 'Disconnected', description: reason ? `Last disconnect: ${reason}` : 'MQTT session is closed' };
}

export const formatDisconnectReason = (r: string | null): string | null => (r ? DISCONNECT_REASON_LABELS[r] ?? null : null);
export const formatAuthFailureReason = (r: string | null): string | null => (r ? AUTH_FAILURE_REASON_LABELS[r] ?? null : null);

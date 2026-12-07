/**
 * Socket.IO connections authenticated with the current access token (audit P1-1).
 *
 * The server checks the token only when a socket connects (backend middleware/socketAuth.ts), so:
 *   - every live socket is tracked, and when lib/apiFetch.ts obtains a refreshed token its
 *     `socket.auth` is updated, so the next (re)connect presents the new token;
 *   - a socket the server refused ("Invalid token" — expired session) triggers the shared refresh
 *     once and reconnects with the new token; when the session has ended it stays disconnected.
 * Sockets leave the registry when the page disconnects them (`socket.disconnect()` / `close()`),
 * also when they never connected — Socket.IO emits no 'disconnect' event then, so the call itself
 * is wrapped — and a later refresh never revives a socket its page has closed.
 */
import { io, Socket } from 'socket.io-client';
import { SOCKET_CONFIG } from './config';
import { getAccessToken, onAccessTokenChange, refreshSession } from './apiFetch';

/** The parts of a Socket.IO client socket the token sync uses (a real Socket satisfies it). */
export interface AuthSocketLike {
  auth: unknown;
  readonly connected: boolean;
  readonly active: boolean;
  connect(): unknown;
  disconnect(): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

const live = new Set<AuthSocketLike>();

const tokenOf = (socket: AuthSocketLike): string | null => {
  const auth = socket.auth as { token?: unknown } | undefined;
  return typeof auth?.token === 'string' ? auth.token : null;
};

/** Point a socket at a token for its next handshake; reconnect it if the server had refused it. */
export function applyAccessToken(socket: AuthSocketLike, token: string | null): void {
  socket.auth = token ? { token } : {};
  // `active === false` and not connected: the server refused the handshake and Socket.IO will
  // not retry on its own. With a fresh token, try again.
  if (token && !socket.connected && !socket.active) socket.connect();
}

/**
 * Track a socket for token sync: refreshed tokens are applied to it, and a handshake refused by
 * the server triggers one shared refresh (at most once until the socket connects again).
 */
export function trackSocket<T extends AuthSocketLike>(socket: T): T {
  live.add(socket);
  let refreshing = false;
  let refreshedOnce = false;
  socket.on('connect', () => { refreshedOnce = false; });
  socket.on('connect_error', () => {
    if (socket.active) return;   // transport problem: Socket.IO reconnects by itself
    if (refreshing || refreshedOnce) return;
    refreshing = true;
    refreshedOnce = true;
    void refreshSession(tokenOf(socket))
      .then((outcome) => {
        if (outcome.ok && live.has(socket)) applyAccessToken(socket, outcome.session.token);
      })
      .finally(() => { refreshing = false; });
  });
  // Untrack on the page's own disconnect (socket.close() calls disconnect() too).
  const disconnect = socket.disconnect.bind(socket);
  (socket as AuthSocketLike).disconnect = () => {
    live.delete(socket);
    return disconnect();
  };
  return socket;
}

/** Number of sockets currently tracked (diagnostics / tests). */
export const trackedSocketCount = (): number => live.size;

onAccessTokenChange((token) => {
  for (const socket of live) applyAccessToken(socket, token);
});

export function createAuthenticatedSocket(): Socket {
  const token = getAccessToken();
  const socket = io(SOCKET_CONFIG.URL, {
    ...SOCKET_CONFIG.OPTIONS,
    auth: token ? { token } : {},
  });
  return trackSocket(socket);
}

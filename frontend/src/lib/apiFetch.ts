/**
 * Authenticated requests to the Space IoT API (audit P1-1).
 *
 *   apiFetch(url, init)    fetch() with `Authorization: Bearer <access token>`. The token is read
 *                          from localStorage on every call (login, refresh and logout all write
 *                          there), so a request never goes out as `Bearer null`: with no token the
 *                          header is left off. On a 401 whose `code` says the session token is
 *                          unusable (expired, invalid, missing), the session is refreshed ONCE —
 *                          concurrent 401s share a single POST /api/auth/refresh — and the request
 *                          is retried once with the new token. A refused refresh (401 / 403) ends
 *                          the session: stored tokens are cleared and the app logs out. A network
 *                          or server error during the refresh logs no one out; the original 401
 *                          is returned. Any other 401 (wrong current password, a TTN API key
 *                          error) is returned unchanged.
 *   refreshSession()       the shared single-flight refresh (also used by getCurrentUser and the
 *                          Socket.IO reconnect in lib/socket.ts). Serialized across browser tabs
 *                          with the Web Locks API where available, so two tabs never spend the
 *                          same (rotating) refresh token.
 *   setAuthSessionHandlers registered once by the app (components/Providers.tsx): Redux updates on
 *                          refresh and on session end.
 *   onAccessTokenChange    lets lib/socket.ts re-authenticate live sockets with a refreshed token.
 *
 * Request bodies are re-sent on the retry, so pass strings / FormData / Blobs (not streams).
 * This module never imports the Redux store (no import cycle with the slices).
 */
import { API_ENDPOINTS } from './config';

/** 401 codes from backend middleware/auth.ts that mean "this access token cannot be used". */
export const SESSION_401_CODES: readonly string[] = ['TOKEN_EXPIRED', 'INVALID_TOKEN', 'INVALID_TOKEN_TYPE', 'NO_TOKEN', 'USER_NOT_FOUND'];

export interface RefreshedSession {
  token: string;
  refreshToken: string | null;
  /** The server's user object; null when the response carried none (older backend). */
  user: Record<string, unknown> | null;
}

export type RefreshOutcome =
  | { ok: true; session: RefreshedSession }
  /** no_refresh_token / rejected: the session was ended. unavailable: network or server problem, session kept. */
  | { ok: false; reason: 'no_refresh_token' | 'rejected' | 'unavailable' };

export interface AuthSessionHandlers {
  onRefreshed?: (session: RefreshedSession) => void;
  onSessionEnded?: () => void;
}

const KEYS = { token: 'token', refreshToken: 'refreshToken', user: 'user' } as const;
const LOCK_NAME = 'spaceiot-auth-refresh';

let handlers: AuthSessionHandlers = {};
const tokenListeners = new Set<(token: string | null) => void>();
let inflight: Promise<RefreshOutcome> | null = null;

// ─── Stored session ───────────────────────────────────────────────────────────

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;   // storage blocked (privacy mode)
  }
}

const usable = (v: string | null | undefined): string | null => (v && v !== 'null' && v !== 'undefined' ? v : null);

/** The current access token, or null. Never the strings "null" / "undefined". */
export function getAccessToken(): string | null {
  return usable(storage()?.getItem(KEYS.token));
}

export function getRefreshToken(): string | null {
  return usable(storage()?.getItem(KEYS.refreshToken));
}

/** The stored user object, or null when missing or not valid JSON. */
export function getStoredUser(): Record<string, unknown> | null {
  const raw = usable(storage()?.getItem(KEYS.user));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Persist a session. The refresh token and user are written only when present: a missing user
 * never overwrites the stored one with the string "undefined".
 */
export function storeSession(session: { token: string; refreshToken?: string | null; user?: unknown }): void {
  const ls = storage();
  if (!ls || !usable(session.token)) return;
  ls.setItem(KEYS.token, session.token);
  if (typeof session.refreshToken === 'string' && usable(session.refreshToken)) ls.setItem(KEYS.refreshToken, session.refreshToken);
  if (session.user && typeof session.user === 'object') ls.setItem(KEYS.user, JSON.stringify(session.user));
}

export function clearStoredSession(): void {
  const ls = storage();
  if (!ls) return;
  ls.removeItem(KEYS.token);
  ls.removeItem(KEYS.user);
  ls.removeItem(KEYS.refreshToken);
}

/** `{ Authorization: 'Bearer …' }` for the current token, or `{}` when there is none. */
export function authHeader(): Record<string, string> {
  const token = getAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// ─── App hooks ────────────────────────────────────────────────────────────────

/** Register the app's session handlers (one set at a time). Returns an unregister function. */
export function setAuthSessionHandlers(next: AuthSessionHandlers): () => void {
  handlers = next;
  return () => { if (handlers === next) handlers = {}; };
}

/** Subscribe to access-token changes (refreshed token, or null when the session ended). */
export function onAccessTokenChange(listener: (token: string | null) => void): () => void {
  tokenListeners.add(listener);
  return () => { tokenListeners.delete(listener); };
}

function notifyToken(token: string | null): void {
  for (const listener of tokenListeners) {
    try { listener(token); } catch { /* a listener must not break the request */ }
  }
}

function endSession(): void {
  clearStoredSession();
  notifyToken(null);
  try { handlers.onSessionEnded?.(); } catch { /* ignore handler errors */ }
}

// ─── Refresh (single flight) ──────────────────────────────────────────────────

/**
 * Refresh the session once for everyone waiting. `failedToken` is the access token a request was
 * refused with: if the stored token already differs (another request or tab refreshed meanwhile),
 * that newer session is used instead of spending the refresh token again.
 */
export function refreshSession(failedToken: string | null = getAccessToken()): Promise<RefreshOutcome> {
  if (!inflight) {
    inflight = runExclusive(() => refreshNow(failedToken)).finally(() => { inflight = null; });
  }
  return inflight;
}

function runExclusive(task: () => Promise<RefreshOutcome>): Promise<RefreshOutcome> {
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
  // locks.request() resolves with the callback's resolved value; this lib.dom typing nests the Promise.
  if (locks && typeof locks.request === 'function') return locks.request(LOCK_NAME, task) as unknown as Promise<RefreshOutcome>;
  return task();
}

async function refreshNow(failedToken: string | null): Promise<RefreshOutcome> {
  const current = getAccessToken();
  if (current && current !== failedToken) {
    return { ok: true, session: { token: current, refreshToken: getRefreshToken(), user: getStoredUser() } };
  }
  const refreshToken = getRefreshToken();
  if (!refreshToken) {
    endSession();
    return { ok: false, reason: 'no_refresh_token' };
  }

  let res: Response;
  try {
    res = await fetch(API_ENDPOINTS.AUTH_REFRESH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  if (res.status === 401 || res.status === 403) {
    endSession();
    return { ok: false, reason: 'rejected' };
  }
  if (!res.ok) return { ok: false, reason: 'unavailable' };

  let data: { token?: unknown; refreshToken?: unknown; user?: unknown } | null = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (typeof data?.token !== 'string' || !usable(data.token)) return { ok: false, reason: 'unavailable' };

  const session: RefreshedSession = {
    token: data.token,
    refreshToken: typeof data.refreshToken === 'string' && usable(data.refreshToken) ? data.refreshToken : null,
    user: data.user && typeof data.user === 'object' ? (data.user as Record<string, unknown>) : null,
  };
  storeSession(session);
  if (!session.user) session.user = getStoredUser();
  notifyToken(session.token);
  try { handlers.onRefreshed?.(session); } catch { /* ignore handler errors */ }
  return { ok: true, session };
}

// ─── Requests ─────────────────────────────────────────────────────────────────

function withToken(init: RequestInit, token: string | null): RequestInit {
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  else headers.delete('Authorization');
  return { ...init, headers };
}

/** True when a 401 response says the access token itself is unusable. */
export async function isSessionFailure(res: Response): Promise<boolean> {
  if (res.status !== 401) return false;
  try {
    const body = await res.clone().json();
    return typeof body?.code === 'string' && SESSION_401_CODES.includes(body.code);
  } catch {
    return false;
  }
}

/** fetch() with the current access token, one shared refresh on a session 401, and one retry. */
export async function apiFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const sent = getAccessToken();
  const first = await fetch(input, withToken(init, sent));
  if (!(await isSessionFailure(first))) return first;

  const outcome = await refreshSession(sent);
  if (!outcome.ok) return first;
  return fetch(input, withToken(init, outcome.session.token));
}

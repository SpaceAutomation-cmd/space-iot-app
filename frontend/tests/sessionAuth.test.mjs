// Batch 1 — Sessions & Auth (frontend).
//   P0-1  Hard reload: Providers + AuthGuard + authSlice never leave state.token === null after
//         getCurrentUser (no second getCurrentUser from ConfigLoader; fulfilled sets the token).
//   P0-2  A refresh stores token and user in Redux and localStorage — never "undefined".
//   M1    The refresh token lives only in the backend's httpOnly cookie (modelled by `jar`): it is
//         never written to localStorage; refresh / logout send `credentials: 'include'`; a legacy
//         localStorage refresh token is removed on boot and exchanged once for the cookie.
//   P1-1  apiFetch: one shared refresh for concurrent 401s, one retry, logout when the refresh is
//         refused; lib/socket keeps socket.auth in step; no page hand-builds `Bearer ${token}`.
//   P2-7  /console is a protected route.
// The real modules run against an in-memory localStorage and a fake API (global fetch stub).
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import './helpers/tsResolve.mjs';

// ─── Browser globals (before the modules load) ─────────────────────────────────

class MemoryStorage {
  #m = new Map();
  getItem(k) { return this.#m.has(k) ? this.#m.get(k) : null; }
  setItem(k, v) { this.#m.set(k, String(v)); }
  removeItem(k) { this.#m.delete(k); }
  clear() { this.#m.clear(); }
  get length() { return this.#m.size; }
  key(i) { return [...this.#m.keys()][i] ?? null; }
  snapshot() { return Object.fromEntries(this.#m); }
}
const storage = new MemoryStorage();
globalThis.localStorage = storage;
globalThis.window = globalThis;

const api = await import('../src/lib/apiFetch.ts');
const sockets = await import('../src/lib/socket.ts');
const { API_ENDPOINTS: E } = await import('../src/lib/config.ts');
const auth = await import('../src/store/slices/authSlice.ts');
const { configureStore } = await import('@reduxjs/toolkit');

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const src = (rel) => readFileSync(join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');

// ─── Fake API ──────────────────────────────────────────────────────────────────

const USER = { _id: 'u1', email: 'operator@example.com', name: 'Op', role: 'operator', permissions: ['dashboard'], subpagePermissions: [] };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The backend as the client sees it: access tokens in `valid` pass; others get 401 TOKEN_EXPIRED
 * (or NO_TOKEN without a header). `rotations` maps a refresh token to the session it rotates to.
 */
/** The browser's cookie jar for the httpOnly refresh cookie (page code can never read it). */
const jar = { cookie: null };

function fakeApi({ valid = [], rotations = {}, refresh = 'rotate', refreshDelay = 15, refreshUser = USER } = {}) {
  const state = { valid: new Set(valid), calls: [], refreshCalls: 0 };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const header = new Headers(init.headers).get('Authorization');
    state.calls.push({ url, method: init.method ?? 'GET', auth: header, body: init.body, credentials: init.credentials });
    if (url === E.AUTH_REFRESH) {
      state.refreshCalls += 1;
      await delay(refreshDelay);
      if (refresh === 'network') throw new TypeError('Failed to fetch');
      if (refresh === 'server') return json(500, { error: 'Refresh failed' });
      if (refresh === 'superseded') {
        storage.setItem('token', 'access-3');   // the other tab stored its new access token
        state.valid.add('access-3');
        return json(401, { error: 'Token superseded', code: 'REFRESH_SUPERSEDED' });
      }
      // Cookie first (only sent with credentials: 'include'), then the legacy body field.
      const presented = (init.credentials === 'include' ? jar.cookie : null) ?? JSON.parse(init.body || '{}').refreshToken;
      const next = rotations[presented];
      if (refresh === 'reject' || !next) { jar.cookie = null; return json(401, { error: 'Token revoked' }); }
      if (next.accept !== false) state.valid.add(next.token);
      jar.cookie = next.refreshToken;   // Set-Cookie: spaceiot_rt=…; HttpOnly; Path=/api/auth
      return json(200, { success: true, token: next.token, ...(refreshUser ? { user: refreshUser } : {}) });
    }
    if (url === E.LOGOUT) { if (init.credentials === 'include') jar.cookie = null; return json(200, { success: true }); }
    if (url.endsWith('/api/auth/password')) return json(401, { error: 'Current password is incorrect' });   // a 401 that is not a session failure
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return json(401, { error: 'No token', code: 'NO_TOKEN' });
    if (!state.valid.has(token)) return json(401, { error: 'Token expired', code: 'TOKEN_EXPIRED' });
    if (url === E.ME) return json(200, { user: USER });
    return json(200, { ok: true, usedToken: token });
  };
  return state;
}

function session({ token = 'access-1', refreshToken = 'refresh-1', user = USER, legacy = false } = {}) {
  if (token !== undefined) storage.setItem('token', token);
  if (refreshToken && legacy) storage.setItem('refreshToken', refreshToken);   // stored by an older version
  else jar.cookie = refreshToken ?? null;
  if (user !== undefined) storage.setItem('user', typeof user === 'string' ? user : JSON.stringify(user));
}

/** The app store's auth part, with lib/apiFetch wired to it exactly as Providers' AuthSessionBridge does. */
function appStore() {
  const store = configureStore({ reducer: { auth: auth.default } });
  const events = { refreshed: 0, ended: 0 };
  api.setAuthSessionHandlers({
    onRefreshed: (s) => { events.refreshed += 1; store.dispatch(auth.sessionRefreshed({ token: s.token, user: s.user })); },
    onSessionEnded: () => { events.ended += 1; store.dispatch(auth.logout()); },
  });
  return { store, events };
}

/** AuthGuard's mount sequence: copy the stored session into Redux, then validate it once. */
async function hardReload(store) {
  store.dispatch(auth.setAuthFromStorage());
  return store.dispatch(auth.getCurrentUser());
}

const noUndefinedStrings = () => {
  for (const [k, v] of Object.entries(storage.snapshot())) assert.ok(v !== 'undefined' && v !== 'null', `localStorage.${k} is "${v}"`);
};

beforeEach(() => {
  api.clearStoredSession();
  storage.clear();
  jar.cookie = null;
  api.setAuthSessionHandlers({});
});

// ─── apiFetch ──────────────────────────────────────────────────────────────────

describe('P1-1 — apiFetch', () => {
  test('sends the stored token; with none (or "undefined" / "null") sends no Authorization header at all', async () => {
    const fake = fakeApi({ valid: ['access-1'] });
    session();
    const ok = await api.apiFetch(`${E.TICKETS}`);
    assert.equal(ok.status, 200);
    assert.equal(fake.calls[0].auth, 'Bearer access-1');

    for (const stale of [null, 'undefined', 'null']) {
      storage.clear();
      if (stale) storage.setItem('token', stale);
      fake.calls.length = 0;
      await api.apiFetch(`${E.TICKETS}`);
      assert.equal(fake.calls[0].auth, null, `no header for ${stale}`);
      assert.ok(fake.calls.every((c) => !/Bearer (null|undefined)/.test(c.auth ?? '')));
    }
  });

  test('concurrent 401s share ONE refresh; each request is retried once with the new token', async () => {
    const fake = fakeApi({ rotations: { 'refresh-1': { token: 'access-2', refreshToken: 'refresh-2' } } });
    session();
    const seen = [];
    const off = api.onAccessTokenChange((t) => seen.push(t));
    const { events } = appStore();
    try {
      const results = await Promise.all([E.TICKETS, E.DEVICES, E.MANIFOLDS, E.TICKET_STATS].map((u) => api.apiFetch(u, { headers: { 'Content-Type': 'application/json' } })));
      assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200]);
      for (const r of results) assert.equal((await r.json()).usedToken, 'access-2');
    } finally { off(); }

    assert.equal(fake.refreshCalls, 1, 'exactly one POST /api/auth/refresh');
    const data = fake.calls.filter((c) => c.url !== E.AUTH_REFRESH);
    assert.equal(data.length, 8, 'each request: first try + one retry');
    assert.equal(data.filter((c) => c.auth === 'Bearer access-1').length, 4);
    assert.equal(data.filter((c) => c.auth === 'Bearer access-2').length, 4);
    assert.ok(data.every((c) => c.url === E.AUTH_REFRESH || c.method === 'GET'));

    assert.equal(storage.getItem('token'), 'access-2');
    assert.equal(storage.getItem('refreshToken'), null, 'M1: the refresh token is never in localStorage');
    assert.equal(jar.cookie, 'refresh-2', 'rotated in the httpOnly cookie');
    const refreshCall = fake.calls.find((c) => c.url === E.AUTH_REFRESH);
    assert.equal(refreshCall.credentials, 'include');
    assert.deepEqual(JSON.parse(refreshCall.body), {}, 'no refresh token in the body');
    assert.deepEqual(JSON.parse(storage.getItem('user')), USER);
    assert.deepEqual(seen, ['access-2'], 'sockets are told once');
    assert.equal(events.refreshed, 1);
    assert.equal(events.ended, 0);
    noUndefinedStrings();
  });

  test('refresh refused (401): session cleared, app logged out once, original 401 returned, no retry', async () => {
    const fake = fakeApi({ refresh: 'reject' });
    session();
    const seen = [];
    const off = api.onAccessTokenChange((t) => seen.push(t));
    const { store, events } = appStore();
    store.dispatch(auth.setAuthFromStorage());
    try {
      const [a, b] = await Promise.all([api.apiFetch(E.TICKETS), api.apiFetch(E.DEVICES)]);
      assert.equal(a.status, 401);
      assert.equal(b.status, 401);
      assert.equal((await a.json()).code, 'TOKEN_EXPIRED', 'the original response body is still readable');
    } finally { off(); }
    assert.equal(fake.refreshCalls, 1);
    assert.equal(fake.calls.filter((c) => c.url !== E.AUTH_REFRESH).length, 2, 'no retries');
    assert.equal(events.ended, 1);
    assert.deepEqual(seen, [null]);
    assert.deepEqual(storage.snapshot(), {}, 'token, refresh token and user removed');
    assert.equal(store.getState().auth.token, null);
    assert.equal(store.getState().auth.isAuthenticated, false);
  });

  test('no refresh cookie: the one refresh is refused and the session ends', async () => {
    const fake = fakeApi();
    session({ refreshToken: null });
    const { events } = appStore();
    const r = await api.apiFetch(E.TICKETS);
    assert.equal(r.status, 401);
    assert.equal(fake.refreshCalls, 1);
    assert.equal(events.ended, 1);
    assert.equal(storage.getItem('token'), null);
  });

  test('refresh unavailable (network error or 5xx): nobody is logged out, the 401 is returned', async () => {
    for (const mode of ['network', 'server']) {
      storage.clear();
      const fake = fakeApi({ refresh: mode });
      session();
      const { events } = appStore();
      const r = await api.apiFetch(E.TICKETS);
      assert.equal(r.status, 401, mode);
      assert.equal(fake.refreshCalls, 1, mode);
      assert.equal(events.ended, 0, mode);
      assert.equal(storage.getItem('token'), 'access-1', `${mode}: session kept`);
      assert.equal(jar.cookie, 'refresh-1', `${mode}: refresh cookie kept`);
    }
  });

  test('a 401 that is not about the session (wrong current password) is returned untouched', async () => {
    const fake = fakeApi({ valid: ['access-1'] });
    session();
    const { events } = appStore();
    const r = await api.apiFetch(E.AUTH_PASSWORD, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401);
    assert.equal(fake.refreshCalls, 0);
    assert.equal(events.ended, 0);
    assert.equal(storage.getItem('token'), 'access-1');
  });

  test('retries only once: a retried request that fails again is returned, with no second refresh', async () => {
    const fake = fakeApi({ rotations: { 'refresh-1': { token: 'access-2', refreshToken: 'refresh-2', accept: false } } });
    session();
    appStore();
    const r = await api.apiFetch(E.DEVICES, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
    assert.equal(r.status, 401);
    assert.equal(fake.refreshCalls, 1);
    const sent = fake.calls.filter((c) => c.url === E.DEVICES);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map((c) => [c.method, c.body]), [['POST', '{"a":1}'], ['POST', '{"a":1}']], 'the body is re-sent on the retry');
  });

  test('a refresh response without a user keeps the stored user (never writes "undefined")', async () => {
    fakeApi({ rotations: { 'refresh-1': { token: 'access-2', refreshToken: 'refresh-2' } }, refreshUser: null });
    session();
    const { store } = appStore();
    store.dispatch(auth.setAuthFromStorage());
    const r = await api.apiFetch(E.TICKETS);
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(storage.getItem('user')), USER);
    assert.equal(store.getState().auth.token, 'access-2');
    assert.deepEqual(store.getState().auth.user, USER);
    noUndefinedStrings();
  });

  test('another tab already refreshed: the newer stored token is used, the refresh token is not spent again', async () => {
    const fake = fakeApi({ valid: ['access-2'] });
    session({ token: 'access-2', refreshToken: 'refresh-2' });
    const outcome = await api.refreshSession('access-1');   // this request had failed with the old token
    assert.equal(outcome.ok, true);
    assert.equal(outcome.session.token, 'access-2');
    assert.equal(fake.refreshCalls, 0);
  });

  test('REFRESH_SUPERSEDED (another tab rotated the cookie first): its access token is used, nobody is logged out', async () => {
    const fake = fakeApi({ refresh: 'superseded' });
    session();
    const { events } = appStore();
    const r = await api.apiFetch(E.TICKETS);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).usedToken, 'access-3');
    assert.equal(fake.refreshCalls, 1);
    assert.equal(events.ended, 0);
  });

  test('M1 migration: a legacy localStorage refresh token is removed on boot and exchanged once for the cookie', async () => {
    const fake = fakeApi({ rotations: { 'refresh-1': { token: 'access-2', refreshToken: 'refresh-2' } } });
    session({ legacy: true });
    assert.equal(storage.getItem('refreshToken'), 'refresh-1');
    api.adoptLegacyRefreshToken();   // what module start-up does in the browser
    assert.equal(storage.getItem('refreshToken'), null, 'not left in localStorage');
    const r = await api.apiFetch(E.TICKETS);
    assert.equal(r.status, 200);
    const first = fake.calls.find((c) => c.url === E.AUTH_REFRESH);
    assert.deepEqual(JSON.parse(first.body), { refreshToken: 'refresh-1' }, 'spent once in the body');
    assert.equal(first.credentials, 'include');
    assert.equal(jar.cookie, 'refresh-2', 'now in the httpOnly cookie');
    assert.equal(storage.getItem('refreshToken'), null);
    // The next refresh uses only the cookie.
    fake.valid.delete('access-2');
    fake.calls.length = 0;
    fakeApi({ rotations: { 'refresh-2': { token: 'access-4', refreshToken: 'refresh-3' } } });
    const again = await api.apiFetch(E.TICKETS);
    assert.equal(again.status, 200);
    assert.equal(jar.cookie, 'refresh-3');
  });

  test('sign-in requests accept the httpOnly cookie (credentials: include) and never store a refresh token', () => {
    const slice = src('store/slices/authSlice.ts');
    for (const ep of ['LOGIN', 'SETUP', 'REGISTER', 'GOOGLE_AUTH', 'VERIFY_OTP', 'LOGIN_2FA', 'LOGOUT']) {
      assert.match(slice, new RegExp(`fetch\\(API_ENDPOINTS\\.${ep}, \\{[^}]*credentials: 'include'`), ep);
    }
    assert.doesNotMatch(slice, /setItem\(\s*['"]refreshToken/);
    assert.doesNotMatch(src('lib/apiFetch.ts'), /setItem\(KEYS\.refreshToken/);
  });
});

// ─── Hard-reload hydration ─────────────────────────────────────────────────────

describe('P0-1 / P0-2 — hard reload (Providers + AuthGuard + authSlice)', () => {
  test('Providers no longer validates the session: only AuthGuard dispatches getCurrentUser, after setAuthFromStorage', () => {
    const providers = src('components/Providers.tsx').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    assert.doesNotMatch(providers, /getCurrentUser/, 'ConfigLoader must not dispatch getCurrentUser');
    assert.match(providers, /setAuthSessionHandlers\(/, 'apiFetch is wired to Redux');
    assert.match(providers, /<AuthSessionBridge \/>[\s\S]*<ConfigLoader \/>[\s\S]*<AuthGuard>/, 'handlers registered before any page request');
    const guard = src('components/AuthGuard.tsx');
    assert.ok(guard.indexOf('dispatch(setAuthFromStorage())') < guard.indexOf('dispatch(getCurrentUser())'));
  });

  test('valid stored session: token, user and isAuthenticated are set after getCurrentUser', async () => {
    fakeApi({ valid: ['access-1'] });
    session();
    const { store } = appStore();
    const tokens = [];
    store.subscribe(() => tokens.push(store.getState().auth.token));
    const action = await hardReload(store);
    assert.equal(action.type, 'auth/getCurrentUser/fulfilled');
    const s = store.getState().auth;
    assert.equal(s.token, 'access-1');
    assert.deepEqual(s.user, USER);
    assert.equal(s.isAuthenticated, true);
    assert.ok(tokens.every((t) => t === 'access-1'), `token never dropped to null: ${JSON.stringify(tokens)}`);
  });

  test('the old race (getCurrentUser before setAuthFromStorage) no longer wipes the token', async () => {
    fakeApi({ valid: ['access-1'] });
    session();
    const { store } = appStore();
    const pending = store.dispatch(auth.getCurrentUser());   // what ConfigLoader used to do first
    store.dispatch(auth.setAuthFromStorage());
    const action = await pending;
    assert.equal(action.type, 'auth/getCurrentUser/fulfilled');
    assert.equal(store.getState().auth.token, 'access-1');
    assert.equal(store.getState().auth.isAuthenticated, true);
  });

  test('expired access token on reload: refreshed once, Redux and localStorage hold the new token, refresh token and user', async () => {
    const fake = fakeApi({ rotations: { 'refresh-1': { token: 'access-2', refreshToken: 'refresh-2' } } });
    session();
    const { store, events } = appStore();
    const tokens = [];
    store.subscribe(() => tokens.push(store.getState().auth.token));
    const action = await hardReload(store);
    assert.equal(action.type, 'auth/getCurrentUser/fulfilled');
    assert.equal(fake.refreshCalls, 1);
    const s = store.getState().auth;
    assert.equal(s.token, 'access-2');
    assert.deepEqual(s.user, USER);
    assert.equal(s.isAuthenticated, true);
    assert.equal(events.refreshed, 1);
    assert.deepEqual(storage.snapshot(), { token: 'access-2', user: JSON.stringify(USER) });
    assert.equal(jar.cookie, 'refresh-2');
    assert.ok(!tokens.includes(null), `token never null during the refresh: ${JSON.stringify(tokens)}`);
    noUndefinedStrings();
  });

  test('a token stored next to user = "undefined" (left by the old refresh) recovers instead of sticking', async () => {
    fakeApi({ valid: ['access-1'] });
    session({ user: 'undefined' });
    const { store } = appStore();
    store.dispatch(auth.setAuthFromStorage());
    assert.equal(store.getState().auth.token, 'access-1', 'the token is restored even without a readable user');
    assert.equal(store.getState().auth.isAuthenticated, false);
    await store.dispatch(auth.getCurrentUser());
    assert.equal(store.getState().auth.token, 'access-1');
    assert.deepEqual(store.getState().auth.user, USER);
    assert.deepEqual(JSON.parse(storage.getItem('user')), USER);
  });

  test('revoked session on reload: logged out and storage cleared (no stuck half-session)', async () => {
    fakeApi({ refresh: 'reject' });
    session();
    const { store } = appStore();
    const action = await hardReload(store);
    assert.equal(action.type, 'auth/getCurrentUser/rejected');
    assert.equal(action.payload, 'SESSION_EXPIRED');
    assert.equal(store.getState().auth.token, null);
    assert.equal(store.getState().auth.isAuthenticated, false);
    assert.deepEqual(storage.snapshot(), {});
  });

  test('backend unreachable on reload: the session is kept', async () => {
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    session();
    const { store } = appStore();
    const action = await hardReload(store);
    assert.equal(action.payload, 'NETWORK_ERROR');
    assert.equal(store.getState().auth.token, 'access-1');
    assert.equal(storage.getItem('token'), 'access-1');
  });

  test('logoutUser sends the refresh cookie (and no "Bearer null" without an access token), then clears everything', async () => {
    const fake = fakeApi();
    session({ token: null, user: undefined });
    storage.removeItem('token');
    const { store } = appStore();
    await store.dispatch(auth.logoutUser());
    const call = fake.calls.find((c) => c.url === E.LOGOUT);
    assert.ok(call, 'POST /api/auth/logout sent');
    assert.equal(call.auth, null);
    assert.equal(call.credentials, 'include', 'the httpOnly cookie identifies the session');
    assert.deepEqual(JSON.parse(call.body), {}, 'no token in the body');
    assert.equal(jar.cookie, null, 'the server cleared the cookie');
    assert.deepEqual(storage.snapshot(), {});
    assert.equal(store.getState().auth.token, null);
  });
});

// ─── AuthGuard routes ──────────────────────────────────────────────────────────

describe('P2-7 — AuthGuard protected routes', () => {
  const guard = src('components/AuthGuard.tsx');
  const routes = JSON.parse(guard.match(/const protectedRoutes = (\[[^\]]*\]);/)[1].replace(/'/g, '"'));
  const isProtected = (path) => routes.some((r) => path.startsWith(r));

  test('/console (and its dashboards) require a session', () => {
    assert.ok(routes.includes('/console'));
    for (const p of ['/console', '/console/abc123', '/console?tab=widgets']) assert.ok(isProtected(p), p);
  });

  test('the existing protected routes are unchanged and public pages stay public', () => {
    for (const r of ['/dashboard', '/devices', '/manifolds', '/device', '/ttn', '/scada', '/oms', '/reports', '/sld', '/command-area-map', '/admin', '/tickets', '/documents', '/settings', '/onboarding']) {
      assert.ok(routes.includes(r), r);
    }
    for (const p of ['/', '/login', '/register', '/verify-otp', '/forgot-password', '/documentation']) assert.ok(!isProtected(p), p);
  });
});

// ─── Socket.IO token sync ──────────────────────────────────────────────────────

function fakeSocket(token, { connected = false, active = true } = {}) {
  const listeners = {};
  return {
    auth: token ? { token } : {}, connected, active, connects: 0,
    connect() { this.connects += 1; this.active = true; },
    disconnect() { this.active = false; this.connected = false; return this; },
    on(ev, fn) { (listeners[ev] ||= []).push(fn); return this; },
    fire(ev, ...args) { for (const fn of listeners[ev] ?? []) fn(...args); },
  };
}

describe('P1-1 — Socket.IO auth follows the refreshed token', () => {
  test('a refresh updates socket.auth on every live socket; a refused socket reconnects, a connected one is left alone', async () => {
    fakeApi({ rotations: { 'refresh-1': { token: 'access-2', refreshToken: 'refresh-2' } } });
    session();
    const live = sockets.trackSocket(fakeSocket('access-1', { connected: true, active: true }));
    const refused = sockets.trackSocket(fakeSocket('access-1', { connected: false, active: false }));
    try {
      await api.apiFetch(E.TICKETS);
      assert.deepEqual(live.auth, { token: 'access-2' });
      assert.deepEqual(refused.auth, { token: 'access-2' });
      assert.equal(live.connects, 0);
      assert.equal(refused.connects, 1);
    } finally { live.disconnect(); refused.disconnect(); }
  });

  test('a handshake the server refused triggers one shared refresh, then reconnects with the new token', async () => {
    const fake = fakeApi({ rotations: { 'refresh-1': { token: 'access-2', refreshToken: 'refresh-2' } } });
    session();
    const s = sockets.trackSocket(fakeSocket('access-1', { active: false }));
    try {
      s.fire('connect_error', new Error('Invalid token'));
      s.fire('connect_error', new Error('Invalid token'));   // repeated error while refreshing
      await delay(60);
      assert.equal(fake.refreshCalls, 1);
      assert.deepEqual(s.auth, { token: 'access-2' });
      assert.ok(s.connects >= 1);
    } finally { s.disconnect(); }
  });

  test('transport errors (socket still active) do not refresh; Socket.IO retries by itself', async () => {
    const fake = fakeApi();
    session();
    const s = sockets.trackSocket(fakeSocket('access-1', { active: true }));
    try {
      s.fire('connect_error', new Error('xhr poll error'));
      await delay(30);
      assert.equal(fake.refreshCalls, 0);
    } finally { s.disconnect(); }
  });

  test('a socket its page disconnected (even one that never connected) is untracked and never revived', async () => {
    fakeApi({ rotations: { 'refresh-1': { token: 'access-2', refreshToken: 'refresh-2' } } });
    session();
    const before = sockets.trackedSocketCount();
    const s = sockets.trackSocket(fakeSocket('access-1', { connected: false, active: false }));
    assert.equal(sockets.trackedSocketCount(), before + 1);
    s.disconnect();
    assert.equal(sockets.trackedSocketCount(), before);
    await api.apiFetch(E.TICKETS);
    assert.equal(s.connects, 0);
    assert.deepEqual(s.auth, { token: 'access-1' });
  });

  test('session ended: sockets lose their token and are not reconnected', async () => {
    fakeApi({ refresh: 'reject' });
    session();
    const s = sockets.trackSocket(fakeSocket('access-1', { active: false }));
    try {
      await api.apiFetch(E.TICKETS);
      assert.deepEqual(s.auth, {});
      assert.equal(s.connects, 0);
    } finally { s.disconnect(); }
  });
});

// ─── No hand-built Bearer headers left ─────────────────────────────────────────

describe('P1-1 — requests go through apiFetch', () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name)) files.push(p);
    }
  };
  walk(SRC);
  const rel = (p) => relative(SRC, p).split(sep).join('/');
  // apiFetch builds the header; logoutUser sends it without refreshing; the docs page shows curl samples.
  const ALLOWED = new Set(['lib/apiFetch.ts', 'store/slices/authSlice.ts', 'app/documentation/page.tsx']);

  test('no source file outside lib/apiFetch builds `Bearer ${token}` or reads the token from localStorage', () => {
    const offenders = [];
    for (const f of files) {
      const r = rel(f);
      if (ALLOWED.has(r)) continue;
      const code = readFileSync(f, 'utf8');
      if (/Bearer \$\{/.test(code)) offenders.push(`${r}: Bearer \${…}`);
      if (/localStorage\.getItem\(\s*['"]token['"]/.test(code) && r !== 'hooks/useHasStoredToken.ts') offenders.push(`${r}: localStorage token read`);
    }
    assert.deepEqual(offenders, []);
  });

  test('authSlice builds the header only in logoutUser (plain fetch: logging out never refreshes)', () => {
    const code = src('store/slices/authSlice.ts');
    const at = [...code.matchAll(/Bearer \$\{/g)].map((m) => m.index);
    assert.equal(at.length, 1);
    const logoutAt = code.indexOf("export const logoutUser");
    assert.ok(logoutAt > 0 && at[0] > logoutAt && at[0] < code.indexOf('const authSlice = createSlice'));
  });

  test('every socket is created through lib/socket (token sync), never with io() directly', () => {
    for (const f of files) {
      const r = rel(f);
      if (r === 'lib/socket.ts') continue;
      assert.doesNotMatch(readFileSync(f, 'utf8'), /import \{[^}]*\bio\b[^}]*\} from 'socket\.io-client'/, r);
    }
  });
});

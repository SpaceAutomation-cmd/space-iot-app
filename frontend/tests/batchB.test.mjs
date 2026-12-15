// Audit Fix Batch B (frontend):
//   SEC-01  15-minute access tokens: apiFetch's single-flight refresh renews the session at every
//           expiry (one /refresh per expiry however many requests are in flight), never logs out.
//   SEC-01  Content-Security-Policy on every app route (next.config.js), built from NEXT_PUBLIC_API_URL:
//           Next.js, Google Identity Services, Leaflet/OSM tiles and the API (HTTPS + WSS) allowed,
//           other script origins blocked; vercel.json does not add a second, conflicting app CSP.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import './helpers/tsResolve.mjs';

const require = createRequire(import.meta.url);

class MemoryStorage {
  #m = new Map();
  getItem(k) { return this.#m.has(k) ? this.#m.get(k) : null; }
  setItem(k, v) { this.#m.set(k, String(v)); }
  removeItem(k) { this.#m.delete(k); }
  clear() { this.#m.clear(); }
}
globalThis.localStorage = new MemoryStorage();
globalThis.window = globalThis;

const api = await import('../src/lib/apiFetch.ts');
const { API_ENDPOINTS: E } = await import('../src/lib/config.ts');

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

describe('SEC-01 — 15-minute access tokens renew silently', () => {
  test('a session spanning several expiries: one refresh per expiry, every request succeeds, no logout', async () => {
    // The backend: only the latest access token is accepted, until it expires (15 minutes later,
    // simulated by expire()). /refresh rotates the refresh token and issues the next access token.
    let generation = 0;
    let accepted = 'access-0';
    let refreshCalls = 0;
    let ended = 0;
    let cookie = 'refresh-0';   // httpOnly refresh cookie (M1): sent only with credentials: 'include'
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      if (url === E.AUTH_REFRESH) {
        refreshCalls += 1;
        await delay(10);
        const presented = init.credentials === 'include' ? cookie : null;
        if (presented !== `refresh-${generation}`) return json(401, { error: 'revoked' });
        generation += 1;
        accepted = `access-${generation}`;
        cookie = `refresh-${generation}`;
        return json(200, { success: true, token: accepted, user: { _id: 'u1', role: 'operator' } });
      }
      const auth = new Headers(init.headers).get('Authorization');
      if (!accepted || auth !== `Bearer ${accepted}`) return json(401, { error: 'Token expired', code: 'TOKEN_EXPIRED' });
      return json(200, { ok: true, url });
    };
    const expire = () => { accepted = null; };
    const unregister = api.setAuthSessionHandlers({ onSessionEnded: () => { ended += 1; } });
    api.storeSession({ token: 'access-0', user: { _id: 'u1' } });

    try {
      assert.equal((await api.apiFetch(E.DEVICES)).status, 200, 'fresh token works');
      for (let period = 1; period <= 3; period++) {
        expire();
        const before = refreshCalls;
        const results = await Promise.all(Array.from({ length: 5 }, (_, i) => api.apiFetch(`${E.DEVICES}?page=${i}`)));
        assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200], `period ${period}`);
        assert.equal(refreshCalls - before, 1, `exactly one refresh for 5 concurrent requests (period ${period})`);
        assert.equal(api.getAccessToken(), `access-${period}`, 'new token stored');
      }
      assert.equal(ended, 0, 'never logged out');
      assert.equal(cookie, 'refresh-3', 'rotated refresh token kept (httpOnly cookie)');
      assert.equal(localStorage.getItem('refreshToken'), null, 'never in localStorage');
    } finally {
      unregister();
      api.clearStoredSession();
    }
  });

  test('backend default is 15m, with the JWT_EXPIRE override documented', () => {
    const tokens = readFileSync(new URL('../../backend/src/utils/tokens.ts', import.meta.url), 'utf8');
    assert.match(tokens, /export const DEFAULT_ACCESS_TOKEN_TTL = '15m'/);
    assert.match(tokens, /env\.JWT_EXPIRE/);
    assert.match(readFileSync(new URL('../../docs/setup.md', import.meta.url), 'utf8'), /JWT_EXPIRE=15m/);
  });
});

describe('SEC-01 — app Content-Security-Policy', () => {
  const configFn = require('../next.config.js');
  const parse = (csp) => Object.fromEntries(csp.split('; ').map((d) => { const [k, ...v] = d.split(' '); return [k, v]; }));
  const appCsp = async (phase, apiUrl) => {
    const saved = process.env.NEXT_PUBLIC_API_URL;
    if (apiUrl === undefined) delete process.env.NEXT_PUBLIC_API_URL; else process.env.NEXT_PUBLIC_API_URL = apiUrl;
    try {
      const rules = await configFn(phase).headers();
      return rules.find((r) => r.source === '/:path((?!ground-monitoring/).*)').headers.find((h) => h.key === 'Content-Security-Policy').value;
    } finally {
      if (saved === undefined) delete process.env.NEXT_PUBLIC_API_URL; else process.env.NEXT_PUBLIC_API_URL = saved;
    }
  };

  test('production build: API over HTTPS + WSS, Google sign-in, map tiles; nothing else may run scripts', async () => {
    const d = parse(await appCsp('phase-production-build', 'https://api.spaceautotech.com'));
    assert.deepEqual(d['default-src'], ["'self'"]);
    assert.deepEqual(d['script-src'], ["'self'", "'unsafe-inline'", 'https://accounts.google.com'], 'no eval, no CDN origins');
    for (const origin of ['https://api.spaceautotech.com', 'wss://api.spaceautotech.com', 'https://accounts.google.com']) {
      assert.ok(d['connect-src'].includes(origin), origin);
    }
    assert.ok(!d['connect-src'].some((o) => o.startsWith('ws://') || o.includes('localhost')), 'no dev origins in production');
    assert.ok(d['img-src'].includes('https://*.tile.openstreetmap.org'), 'Leaflet tiles');
    assert.ok(d['img-src'].includes('https://unpkg.com'), 'Leaflet marker icons');
    assert.ok(d['img-src'].includes('https://*.googleusercontent.com'), 'Google avatars');
    assert.ok(d['frame-src'].includes('https://accounts.google.com'), 'Google sign-in iframe');
    assert.ok(d['style-src'].includes('https://fonts.googleapis.com'));
    assert.ok(d['font-src'].includes('https://fonts.gstatic.com'));
    assert.deepEqual(d['object-src'], ["'none'"]);
    assert.deepEqual(d['base-uri'], ["'self'"]);
    assert.deepEqual(d['frame-ancestors'], ["'none'"], 'consistent with X-Frame-Options DENY');
    for (const blocked of ['*', 'https:', 'http:', 'https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net', 'https://unpkg.com']) {
      assert.ok(!d['script-src'].includes(blocked), `script-src excludes ${blocked}`);
    }
  });

  test('dev server: eval for React Refresh and the local HMR / API sockets; local API without TLS', async () => {
    const d = parse(await appCsp('phase-development-server', undefined));
    assert.ok(d['script-src'].includes("'unsafe-eval'"));
    assert.ok(d['connect-src'].includes('http://localhost:5000'));
    assert.ok(d['connect-src'].includes('ws://localhost:5000'));
    assert.ok(d['connect-src'].includes('ws://localhost:*'));
  });

  test('the CSP is on every app route, but not on /ground-monitoring/* (which has its own sandbox policy)', async () => {
    const rules = await configFn('phase-development-server').headers();
    const withCsp = rules.filter((r) => r.headers.some((h) => h.key === 'Content-Security-Policy')).map((r) => r.source);
    assert.deepEqual(withCsp.sort(), ['/:path((?!ground-monitoring/).*)', '/ground-monitoring/:path*'].sort());
    const gm = rules.find((r) => r.source === '/ground-monitoring/:path*').headers.find((h) => h.key === 'Content-Security-Policy').value;
    assert.match(gm, /^sandbox /);
  });

  test('vercel.json adds no app-wide CSP (two policies would both apply); only the dashboard one, identical to next.config.js', () => {
    const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
    const csp = vercel.headers.flatMap((r) => r.headers.filter((h) => h.key === 'Content-Security-Policy').map((h) => [r.source, h.value]));
    assert.deepEqual(csp, [['/ground-monitoring/(.*)', configFn.GROUND_MONITORING_CSP]]);
  });

  test('buildContentSecurityPolicy ignores an unusable API URL instead of emitting a broken directive', () => {
    const d = parse(configFn.buildContentSecurityPolicy({ apiUrl: 'not a url' }));
    assert.deepEqual(d['connect-src'], ["'self'", 'https://accounts.google.com', 'data:', 'blob:']);
  });
});

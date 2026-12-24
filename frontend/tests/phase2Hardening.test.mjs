// Phase 2 hardening (frontend side, audit M-02 and L-10).
//   M-02  CSP script-src-attr 'none' (no inline event-handler attributes can run); the access
//         token is sent only to the API origin or this app's origin; the built HTML has no
//         inline handlers (scripts/checkBuiltHtml.mjs, run by CI after `next build`).
//   L-10  CI runs `next build` and the firmware host tests.
import { test, describe, beforeEach } from 'node:test';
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
const { API_BASE_URL } = await import('../src/lib/config.ts');
const { findInlineHandlers } = await import('../scripts/checkBuiltHtml.mjs');

const configFn = require('../next.config.js');
const parse = (csp) => Object.fromEntries(csp.split('; ').map((d) => { const [k, ...v] = d.split(' '); return [k, v]; }));
const repo = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('M-02: app CSP blocks inline event-handler attributes', () => {
  for (const dev of [false, true]) {
    test(`script-src-attr 'none' (${dev ? 'dev server' : 'production'})`, () => {
      const d = parse(configFn.buildContentSecurityPolicy({ apiUrl: 'https://api.spaceautotech.com', dev }));
      assert.deepEqual(d['script-src-attr'], ["'none'"]);
      assert.ok(d['script-src'].includes("'self'"), 'Next bootstrap scripts still load');
    });
  }

  test('the Ground Monitoring HMI keeps its own sandboxed policy (unchanged)', () => {
    assert.ok(!configFn.GROUND_MONITORING_CSP.includes('script-src-attr'));
  });
});

describe('M-02: built-HTML checker', () => {
  test('flags handler attributes and javascript: URLs in markup', () => {
    assert.equal(findInlineHandlers('<img src=x onerror=alert(1)>').length, 1);
    assert.equal(findInlineHandlers('<body onload="go()"><a href="javascript:void(0)">x</a></body>').length, 2);
    assert.equal(findInlineHandlers('<a href=" JavaScript:alert(1)">x</a>').length, 1);
  });

  test('ignores script and style bodies, data-* attributes and ordinary links', () => {
    const html = '<script>self.__next_f.push(["<img onerror=x>"])</script><style>a{}</style>'
      + '<div data-onload="x" class="online"></div><a href="/javascript-guide">x</a><link rel="preload" href="/a.css">';
    assert.deepEqual(findInlineHandlers(html), []);
  });
});

describe('M-02: the access token goes only to the API (or this app) origin', () => {
  let calls;
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('token', 'access-1');
    calls = [];
    globalThis.fetch = async (input, init = {}) => {
      calls.push({ url: String(input), auth: new Headers(init.headers).get('Authorization') });
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
  });

  test('mayCarryAccessToken: API origin yes; other origins and unparsable URLs no', () => {
    assert.equal(api.mayCarryAccessToken(`${API_BASE_URL}/api/devices`), true);
    assert.equal(api.mayCarryAccessToken(new URL('/api/x', API_BASE_URL)), true);
    assert.equal(api.mayCarryAccessToken('https://evil.example/api/devices'), false);
    assert.equal(api.mayCarryAccessToken(`${API_BASE_URL}.evil.example/api`), false, 'no prefix tricks');
    assert.equal(api.mayCarryAccessToken('http://[::1'), false);
  });

  test('apiFetch to the API carries the token; elsewhere it is stripped, even when the caller set one', async () => {
    await api.apiFetch(`${API_BASE_URL}/api/devices`);
    await api.apiFetch('https://evil.example/collect', { headers: { Authorization: 'Bearer access-1' } });
    assert.equal(calls[0].auth, 'Bearer access-1');
    assert.equal(calls[1].auth, null);
  });

  test('a 401 from a foreign origin never triggers a refresh', async () => {
    globalThis.fetch = async (input, init = {}) => {
      calls.push({ url: String(input), auth: new Headers(init.headers).get('Authorization') });
      return new Response(JSON.stringify({ code: 'TOKEN_EXPIRED' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    };
    const res = await api.apiFetch('https://evil.example/x');
    assert.equal(res.status, 401);
    assert.deepEqual(calls.map((c) => c.url), ['https://evil.example/x']);
    assert.equal(localStorage.getItem('token'), 'access-1', 'session untouched');
  });
});

describe('L-10: CI runs the production build and the firmware host tests', () => {
  const ci = repo('.github/workflows/ci.yml');

  test('frontend job runs next build with an absolute API URL, then the built-HTML check', () => {
    assert.match(ci, /run: npm run build/);
    assert.match(ci, /NEXT_PUBLIC_API_URL: https:\/\/api\.spaceautotech\.com/);
    assert.match(ci, /node scripts\/checkBuiltHtml\.mjs/);
  });

  test('backend job compiles (npm run build)', () => {
    assert.match(ci, /working-directory: backend[\s\S]*?Build \(tsc\)[\s\S]*?npm run build/);
  });

  test('firmware host tests: SpaceIoT library, GLT500T and the ESP32 transport header', () => {
    for (const script of [
      'firmware/libraries/SpaceIoT/extras/host_tests/run_tests.sh',
      'firmware/groundwater_glt500t/host_tests/run_tests.sh',
      'esp32/host_tests/run_tests.sh',
    ]) assert.ok(ci.includes(`sh ${script}`), script);
  });
});

// Phase 1 hardening (frontend side).
//   H-03  Google sign-in with 2FA on: googleLogin stores no session and the login page shows the
//         code prompt (GoogleAuthButton onRequire2FA); disabling 2FA always sends a code.
//   M-03  verify-2fa sends only the TOTP code (backup codes are stored by the server at setup).
//   H-02  controlAck listeners apply a command only when the device ACKNOWLEDGED it.
// The real authSlice runs against an in-memory localStorage and a stubbed fetch.
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import './helpers/tsResolve.mjs';

class MemoryStorage {
  #m = new Map();
  getItem(k) { return this.#m.has(k) ? this.#m.get(k) : null; }
  setItem(k, v) { this.#m.set(k, String(v)); }
  removeItem(k) { this.#m.delete(k); }
  clear() { this.#m.clear(); }
  get length() { return this.#m.size; }
  key(i) { return [...this.#m.keys()][i] ?? null; }
}
globalThis.localStorage = new MemoryStorage();
globalThis.window = globalThis;

const auth = await import('../src/store/slices/authSlice.ts');
const { configureStore } = await import('@reduxjs/toolkit');

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const src = (rel) => readFileSync(join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const USER = { _id: 'u1', email: 'operator@example.com', name: 'Op', role: 'operator', permissions: ['dashboard'], subpagePermissions: [] };

function store() { return configureStore({ reducer: { auth: auth.default } }); }
let calls;
function stubFetch(handler) {
  calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    return handler(url, init);
  };
}

beforeEach(() => { localStorage.clear(); });

describe('Google sign-in 2FA challenge (H-03)', () => {
  test('require2FA: fulfilled with the tempToken, but no session in Redux or localStorage', async () => {
    stubFetch(() => json(200, { success: true, require2FA: true, tempToken: 'tmp-1', isNewUser: false }));
    const s = store();
    const result = await s.dispatch(auth.googleLogin({ credential: 'google-id-token' })).unwrap();
    assert.equal(result.require2FA, true);
    assert.equal(result.tempToken, 'tmp-1');
    const st = s.getState().auth;
    assert.equal(st.isAuthenticated, false);
    assert.equal(st.token, null);
    assert.equal(localStorage.getItem('token'), null);
    assert.equal(localStorage.getItem('user'), null);
  });

  test('without 2FA the Google login still signs in', async () => {
    stubFetch(() => json(200, { success: true, token: 'access-1', isNewUser: false, user: USER }));
    const s = store();
    await s.dispatch(auth.googleLogin({ credential: 'google-id-token' })).unwrap();
    assert.equal(s.getState().auth.isAuthenticated, true);
    assert.equal(s.getState().auth.token, 'access-1');
  });

  test('GoogleAuthButton hands the challenge to the page; the login page opens its 2FA prompt', () => {
    const btn = src('components/GoogleAuthButton.tsx');
    assert.match(btn, /onRequire2FA\?: \(tempToken: string\) => void/);
    assert.match(btn, /if \(result\.require2FA\) \{[\s\S]{0,300}onRequire2FA\(result\.tempToken\)/);
    const require2FAAt = btn.indexOf('if (result.require2FA)');
    assert.ok(require2FAAt > 0 && require2FAAt < btn.indexOf('router.push(redirectTo)'), 'never navigates into the app before the second factor');
    const login = src('app/login/page.tsx');
    assert.match(login, /onRequire2FA=\{\(t\) => \{ setTempToken\(t\); setTwoFARequired\(true\); \}\}/);
  });
});

describe('2FA settings (H-03, M-03)', () => {
  test('verify2FA sends only the code; disable2FA sends the code (and password for local accounts)', async () => {
    localStorage.setItem('token', 'access-1');
    localStorage.setItem('user', JSON.stringify(USER));
    stubFetch(() => json(200, { success: true, user: { ...USER, twoFactorEnabled: true } }));
    const s = configureStore({ reducer: { auth: auth.default }, preloadedState: { auth: { ...store().getState().auth, token: 'access-1', isAuthenticated: true, user: USER } } });
    await s.dispatch(auth.verify2FA({ code: '123456' })).unwrap();
    assert.deepEqual(calls.at(-1).body, { code: '123456' });
    await s.dispatch(auth.disable2FA({ code: 'abc123-def456' })).unwrap();
    assert.deepEqual(calls.at(-1).body, { code: 'abc123-def456' });
  });

  test('the settings page no longer sends client backup codes and always asks for a code to disable', () => {
    const page = src('app/settings/page.tsx');
    assert.doesNotMatch(page, /verify2FA\(\{[^}]*backupCodes/);
    assert.match(page, /disable2FA\(\{\s*code: twoFADisableCode\.trim\(\)/);
    assert.match(page, /needs2FADisablePwd = user\?\.authProvider !== 'google'/);
    assert.match(page, /canDisable2FA = twoFADisableCode\.trim\(\)\.length >= 6/);
  });
});

describe('controlAck listeners apply only ACKNOWLEDGED commands (H-02)', () => {
  for (const rel of ['app/devices/[id]/page.tsx', 'components/ModernDeviceCard.tsx']) {
    test(rel, () => {
      const code = src(rel);
      const at = code.indexOf("socket.on('controlAck'");
      assert.ok(at > 0);
      const body = code.slice(at, at + 900);
      assert.match(body, /ack\.status && ack\.status !== 'ACKNOWLEDGED'/);
      const guard = body.indexOf("ack.status !== 'ACKNOWLEDGED'");
      const apply = body.search(/setRelays|setSetpoint|setLastValue/);
      assert.ok(guard > 0 && guard < apply, 'the status guard runs before any state change');
    });
  }
});

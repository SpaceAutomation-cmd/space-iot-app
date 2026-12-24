/**
 * secureCookieFlags / hardenCookie (audit M-01): central cookie hardening must add missing
 * attributes without overriding an explicit SameSite (e.g. None) or COOKIE_SECURE=false.
 * Run with: npm test (no database).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import { hardenCookie, secureCookieFlags } from '../middleware/securityHeaders';
import { refreshCookieHeader } from '../utils/refreshSession';

const count = (cookie: string, attr: string) =>
  cookie.split(';').slice(1).filter(p => p.split('=')[0].trim().toLowerCase() === attr.toLowerCase()).length;
const sameSite = (cookie: string) =>
  cookie.split(';').map(p => p.trim()).find(p => /^samesite=/i.test(p))?.split('=')[1];

describe('hardenCookie', () => {
  test('adds HttpOnly + SameSite=Lax (+ Secure in production) to a bare cookie', () => {
    assert.equal(hardenCookie('a=1', false, {}), 'a=1; HttpOnly; SameSite=Lax');
    assert.equal(hardenCookie('a=1', true, {}), 'a=1; HttpOnly; SameSite=Lax; Secure');
  });

  test('keeps an explicit SameSite=None (no second SameSite) and makes it Secure', () => {
    const out = hardenCookie('rt=x; Path=/api/auth; HttpOnly; SameSite=None', false, {});
    assert.equal(count(out, 'samesite'), 1);
    assert.equal(sameSite(out), 'None');
    assert.equal(count(out, 'secure'), 1);
  });

  test('keeps SameSite=Strict and any casing', () => {
    for (const c of ['a=1; SameSite=Strict', 'a=1; samesite=strict', 'a=1;SAMESITE=Strict']) {
      const out = hardenCookie(c, true, {});
      assert.equal(count(out, 'samesite'), 1, out);
      assert.match(sameSite(out)!, /strict/i);
    }
  });

  test('COOKIE_SECURE=false is honoured in production (except for SameSite=None)', () => {
    for (const v of ['false', '0', 'no', ' FALSE ']) {
      assert.equal(count(hardenCookie('a=1', true, { COOKIE_SECURE: v }), 'secure'), 0, v);
    }
    assert.equal(count(hardenCookie('a=1; SameSite=None', true, { COOKIE_SECURE: 'false' }), 'secure'), 1);
    assert.equal(count(hardenCookie('a=1', true, { COOKIE_SECURE: 'true' }), 'secure'), 1);
  });

  test('never duplicates Secure / HttpOnly already present', () => {
    const c = 'a=1; Secure; HttpOnly; SameSite=Lax';
    assert.equal(hardenCookie(c, true, {}), c);
  });

  test('a cookie value or other attribute that merely contains the words does not count', () => {
    const out = hardenCookie('pref=secure-httponly-samesite=none; Path=/secure', true, {});
    assert.equal(count(out, 'httponly'), 1);
    assert.equal(sameSite(out), 'Lax');
    assert.equal(count(out, 'secure'), 1);
  });

  test('refresh cookies built from env pass through unchanged in every supported combination', () => {
    const combos: NodeJS.ProcessEnv[] = [
      { NODE_ENV: 'production' },
      { NODE_ENV: 'production', REFRESH_COOKIE_SAMESITE: 'none' },
      { NODE_ENV: 'production', REFRESH_COOKIE_SAMESITE: 'strict' },
      { NODE_ENV: 'production', COOKIE_SECURE: 'false' },
      { NODE_ENV: 'development' },
      { NODE_ENV: 'development', REFRESH_COOKIE_SAMESITE: 'none' },
    ];
    for (const env of combos) {
      const cookie = refreshCookieHeader('tok', 60_000, env);
      assert.equal(hardenCookie(cookie, env.NODE_ENV === 'production', env), cookie, JSON.stringify(env));
    }
  });
});

describe('secureCookieFlags middleware (over HTTP)', () => {
  async function fetchCookies(isProduction: boolean, env: NodeJS.ProcessEnv, cookies: string[]): Promise<string[]> {
    const app = express();
    app.use(secureCookieFlags(isProduction, env));
    app.get('/', (_req, res) => { res.setHeader('Set-Cookie', cookies); res.json({ ok: true }); });
    const server = app.listen(0);
    try {
      await new Promise<void>(r => server.once('listening', () => r()));
      const { port } = server.address() as AddressInfo;
      return await new Promise<string[]>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
          res.resume();
          resolve(res.headers['set-cookie'] ?? []);
        }).on('error', reject);
      });
    } finally {
      server.close();
    }
  }

  test('SameSite=None refresh cookie reaches the client as None + Secure, once each', async () => {
    const env = { NODE_ENV: 'production', REFRESH_COOKIE_SAMESITE: 'none' };
    const [out] = await fetchCookies(true, env, [refreshCookieHeader('tok', 60_000, env)]);
    assert.equal(count(out, 'samesite'), 1);
    assert.equal(sameSite(out), 'None');
    assert.equal(count(out, 'secure'), 1);
    assert.equal(count(out, 'httponly'), 1);
  });

  test('COOKIE_SECURE=false in production: no Secure added', async () => {
    const env = { NODE_ENV: 'production', COOKIE_SECURE: 'false' };
    const [out] = await fetchCookies(true, env, ['a=1']);
    assert.equal(out, 'a=1; HttpOnly; SameSite=Lax');
  });

  test('bare cookies still get hardened (each cookie separately)', async () => {
    const out = await fetchCookies(true, {}, ['a=1', 'b=2; SameSite=Strict']);
    assert.deepEqual(out, ['a=1; HttpOnly; SameSite=Lax; Secure', 'b=2; SameSite=Strict; HttpOnly; Secure']);
  });
});

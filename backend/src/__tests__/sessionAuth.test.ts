/**
 * Batch 1 — Sessions & Auth.
 *   P0-2  POST /api/auth/refresh returns the user (same shape as GET /me) alongside the rotated tokens.
 *   P3    POST /api/auth/logout revokes the given refresh token even when the access token is expired
 *         or absent; a forged / foreign token revokes nothing.
 * Real auth routes over HTTP; models are in-memory; no database is contacted.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
delete process.env.JWT_REFRESH_SECRET;

import authRoutes from '../routes/authRoutes';
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { SystemConfig } from '../models/SystemConfig';
import { signAccessToken, signRefreshToken, verifyAccessToken, verifyRefreshToken } from '../utils/tokens';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const users = memoryCollection();
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let base = '';

const hash = (raw: string) => crypto.createHash('sha256').update(raw).digest('hex');
const DAY = 24 * 60 * 60 * 1000;

/** A user holding one stored (hashed) refresh token per raw token returned. */
async function mkSession(count = 1, extra: Record<string, unknown> = {}) {
  const user: any = await seed(users, {
    name: 'Session User', email: `session-${crypto.randomBytes(3).toString('hex')}@example.com`, role: 'operator',
    isActive: true, authProvider: 'google', permissions: ['dashboard', 'devices'], subpagePermissions: [],
    password: 'hashed-password-never-sent', twoFactorSecret: 'totp-secret-never-sent', refreshTokens: [], ...extra,
  });
  Object.assign(user, { save: async () => user, toObject: () => ({ ...user }) });
  const raws = Array.from({ length: count }, () => signRefreshToken(String(user._id)));
  user.refreshTokens = raws.map((raw) => ({ token: hash(raw), expiresAt: new Date(Date.now() + 30 * DAY) }));
  return { user, raws };
}

/** A correctly signed access token that expired a minute ago. */
function expiredAccessToken(userId: string): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    { _id: userId, type: 'access', iat: now - 3600, exp: now - 60 },
    process.env.JWT_SECRET as string,
    { algorithm: 'HS256', issuer: 'spaceiot-api', audience: 'spaceiot:access', jwtid: crypto.randomUUID() },
  );
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => undefined) as any, cookie: refreshCookieOf(res) };
}
/** The refresh token the response set in the httpOnly cookie ('' = cleared, null = not set). */
function refreshCookieOf(res: Response): string | null {
  const c = res.headers.getSetCookie().find((v) => v.startsWith('spaceiot_rt='));
  return c === undefined ? null : decodeURIComponent(c.split(';')[0].slice('spaceiot_rt='.length));
}
const stored = (user: any): string[] => user.refreshTokens.map((t: any) => t.token);
const logoutLogs = (user: any) => logs.docs.filter((l) => l.action === 'LOGOUT' && String(l.user) === String(user._id));

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {};
  restores.push(installStubs(User, users), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs));
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.reverse().forEach((r) => r());
  Object.assign(console, savedConsole);
});

// ─── P0-2: refresh returns the user ──────────────────────────────────────────

describe('P0-2 — POST /api/auth/refresh', () => {
  test('returns rotated tokens and the user, in the same shape as GET /me, with no secrets', async () => {
    const { user, raws: [oldRefresh] } = await mkSession();
    const r = await post('/api/auth/refresh', { refreshToken: oldRefresh });
    assert.equal(r.status, 200);
    assert.equal(r.json.success, true);

    // Rotated tokens: a new access token and a new refresh token, both for this user.
    assert.equal(verifyAccessToken(r.json.token).userId, String(user._id));
    assert.equal(r.json.refreshToken, undefined, 'M1: the refresh token is only in the httpOnly cookie');
    const newRefresh = r.cookie!;
    assert.ok(newRefresh);
    assert.notEqual(newRefresh, oldRefresh);
    assert.equal(verifyRefreshToken(newRefresh).userId, String(user._id));
    assert.ok(stored(user).includes(hash(newRefresh)), 'new refresh token stored (hashed)');
    assert.ok(!stored(user).includes(hash(oldRefresh)), 'old refresh token removed');

    // The user payload: what the frontend stores, so a refresh never leaves user = "undefined".
    const u = r.json.user;
    assert.ok(u && typeof u === 'object', 'user returned');
    assert.equal(String(u._id), String(user._id));
    assert.equal(u.email, user.email);
    assert.equal(u.role, 'operator');
    assert.deepEqual(u.permissions, ['dashboard', 'devices']);
    assert.deepEqual(u.subpagePermissions, []);
    for (const secret of ['password', 'refreshTokens', 'twoFactorSecret']) assert.ok(!(secret in u), `${secret} not sent`);
    const text = JSON.stringify(u);
    for (const leak of ['hashed-password-never-sent', 'totp-secret-never-sent', hash(newRefresh)]) assert.ok(!text.includes(leak));

    // Same object GET /me returns for the new access token.
    const me = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${r.json.token}` } });
    assert.equal(me.status, 200);
    const meUser = (await me.json()).user;
    assert.deepEqual(Object.keys(u).sort(), Object.keys(meUser).sort());
    assert.deepEqual(JSON.parse(JSON.stringify(u)), JSON.parse(JSON.stringify(meUser)));
  });

  test('a rotated-out refresh token is refused (401), so the response user is only sent on a valid refresh', async () => {
    const { raws: [oldRefresh] } = await mkSession();
    assert.equal((await post('/api/auth/refresh', { refreshToken: oldRefresh })).status, 200);
    const reuse = await post('/api/auth/refresh', { refreshToken: oldRefresh });
    assert.equal(reuse.status, 401);
    assert.equal(reuse.json.user, undefined);
  });
});

// ─── P3: logout revokes without a valid access token ─────────────────────────

describe('P3 — POST /api/auth/logout', () => {
  test('no Authorization header: the refresh token is revoked and the logout audited', async () => {
    const { user, raws: [refresh] } = await mkSession();
    const r = await post('/api/auth/logout', { refreshToken: refresh });
    assert.equal(r.status, 200);
    assert.equal(r.json.success, true);
    assert.equal(r.json.revoked, true);
    assert.ok(!stored(user).includes(hash(refresh)));
    assert.equal((await post('/api/auth/refresh', { refreshToken: refresh })).status, 401, 'revoked token can no longer refresh');
    const audit = logoutLogs(user);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].details.sessionRevoked, true);
    assert.ok(!JSON.stringify(audit[0]).includes(refresh), 'the token itself is never logged');
  });

  test('expired access token: not refused with TOKEN_EXPIRED — the refresh token is still revoked', async () => {
    const { user, raws: [refresh] } = await mkSession();
    const expired = expiredAccessToken(String(user._id));
    assert.throws(() => verifyAccessToken(expired), 'precondition: the access token really is expired');
    const r = await post('/api/auth/logout', { refreshToken: refresh }, { Authorization: `Bearer ${expired}` });
    assert.equal(r.status, 200);
    assert.equal(r.json.revoked, true);
    assert.ok(!stored(user).includes(hash(refresh)));
    assert.equal((await post('/api/auth/refresh', { refreshToken: refresh })).status, 401);
  });

  test('only the given session ends: the user’s other refresh tokens keep working', async () => {
    const { user, raws: [thisDevice, otherDevice] } = await mkSession(2);
    assert.equal((await post('/api/auth/logout', { refreshToken: thisDevice })).json.revoked, true);
    assert.ok(stored(user).includes(hash(otherDevice)));
    assert.equal((await post('/api/auth/refresh', { refreshToken: otherDevice })).status, 200);
  });

  test('forged, foreign-type, garbage or already-revoked tokens revoke nothing', async () => {
    const { user, raws: [refresh] } = await mkSession();
    const before = [...stored(user)];
    const forged = jwt.sign({ _id: String(user._id), type: 'refresh' }, crypto.randomBytes(32).toString('hex'));
    for (const bad of [forged, signAccessToken(String(user._id)), 'not-a-jwt', '', 42 as unknown as string]) {
      const r = await post('/api/auth/logout', { refreshToken: bad });
      assert.equal(r.status, 200, 'logout always succeeds for the client');
      assert.equal(r.json.revoked, false);
    }
    assert.deepEqual(stored(user), before, 'stored tokens untouched');
    assert.equal(logoutLogs(user).length, 0, 'nothing audited without proof of the session');

    // A second logout with the same token: already gone, nothing more to revoke.
    assert.equal((await post('/api/auth/logout', { refreshToken: refresh })).json.revoked, true);
    assert.equal((await post('/api/auth/logout', { refreshToken: refresh })).json.revoked, false);
  });

  test('valid access token and no refresh token: still 200 and audited (unchanged behaviour)', async () => {
    const { user, raws: [refresh] } = await mkSession();
    const r = await post('/api/auth/logout', {}, { Authorization: `Bearer ${signAccessToken(String(user._id))}` });
    assert.equal(r.status, 200);
    assert.equal(r.json.revoked, false);
    assert.ok(stored(user).includes(hash(refresh)), 'nothing revoked without the refresh token');
    assert.equal(logoutLogs(user).length, 1);
  });

  test('no credentials at all: 200, nothing revoked, nothing audited', async () => {
    const before = logs.docs.filter((l) => l.action === 'LOGOUT').length;
    const r = await post('/api/auth/logout', {});
    assert.equal(r.status, 200);
    assert.equal(r.json.revoked, false);
    assert.equal(logs.docs.filter((l) => l.action === 'LOGOUT').length, before);
  });
});

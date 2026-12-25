/**
 * JWT token-type separation tests.
 * Run with: npm test  (Node built-in test runner + ts-node, no database needed)
 *
 * Uses random throwaway secrets — never real ones.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
delete process.env.JWT_REFRESH_SECRET;

import {
  signAccessToken,
  signRefreshToken,
  signTotpChallengeToken,
  verifyAccessToken,
  verifyRefreshToken,
  verifyTotpChallengeToken,
  TokenError,
  LEGACY_REFRESH_CUTOFF,
} from '../utils/tokens';
import { auth } from '../middleware/auth';
import { socketAuth } from '../middleware/socketAuth';
import { refreshTokens, login2FA } from '../controllers/authController';
import { User } from '../models/User';
import { matches, applyUpdate } from './helpers/memoryModel';

const USER_ID = '507f1f77bcf86cd799439011';
const secret = () => process.env.JWT_SECRET as string;

/** Tokens exactly as the pre-change code issued them (all signed with JWT_SECRET). */
const legacy = {
  access: () => jwt.sign({ _id: USER_ID }, secret(), { expiresIn: '7d' }),
  refresh: () => jwt.sign({ _id: USER_ID, type: 'refresh' }, secret(), { expiresIn: '30d' }),
  totp: () => jwt.sign({ _id: USER_ID, type: 'totp_challenge' }, secret(), { expiresIn: '5m' }),
};

function expectTokenError(fn: () => unknown, code?: TokenError['code']) {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof TokenError, `expected TokenError, got ${String(err)}`);
    if (code) assert.equal(err.code, code);
    return true;
  });
}

// ─── Minimal Express req/res doubles ─────────────────────────────────────────

function mockRes() {
  const res: { statusCode: number; body: any; headers: Record<string, unknown>; status(c: number): any; json(b: any): any; setHeader(k: string, v: unknown): any; getHeader(k: string): unknown } = {
    statusCode: 200,
    body: undefined,
    headers: {} as Record<string, unknown>,
    setHeader(k: string, v: unknown) { this.headers[k.toLowerCase()] = v; return this; },
    getHeader(k: string) { return this.headers[k.toLowerCase()]; },
    status(c: number) { this.statusCode = c; return this; },
    json(b: any) { this.body = b; return this; },
  };
  return res;
}

function bearerReq(token: string): any {
  return { header: (name: string) => (name.toLowerCase() === 'authorization' ? `Bearer ${token}` : undefined) };
}

// ─── utils/tokens ────────────────────────────────────────────────────────────

describe('token utilities', () => {
  test('each token type is accepted only by its own verifier', () => {
    const access = signAccessToken(USER_ID);
    const refresh = signRefreshToken(USER_ID);
    const totp = signTotpChallengeToken(USER_ID);

    assert.equal(verifyAccessToken(access).userId, USER_ID);
    assert.equal(verifyRefreshToken(refresh).userId, USER_ID);
    assert.equal(verifyTotpChallengeToken(totp).userId, USER_ID);

    expectTokenError(() => verifyAccessToken(refresh));
    expectTokenError(() => verifyAccessToken(totp));
    expectTokenError(() => verifyRefreshToken(access));
    expectTokenError(() => verifyRefreshToken(totp));
    expectTokenError(() => verifyTotpChallengeToken(access));
    expectTokenError(() => verifyTotpChallengeToken(refresh));
  });

  test('new tokens carry type, issuer and audience claims', () => {
    const decoded = jwt.decode(signAccessToken(USER_ID)) as jwt.JwtPayload;
    assert.equal(decoded.type, 'access');
    assert.equal(decoded.iss, 'spaceiot-api');
    assert.equal(decoded.aud, 'spaceiot:access');
    assert.equal(decoded._id, USER_ID);
    assert.ok(decoded.jti, 'expected a jti claim');
    assert.notEqual(signRefreshToken(USER_ID), signRefreshToken(USER_ID), 'tokens must be unique');
  });

  test('refresh and TOTP tokens are not signed with the access key', () => {
    assert.throws(() => jwt.verify(signRefreshToken(USER_ID), secret()));
    assert.throws(() => jwt.verify(signTotpChallengeToken(USER_ID), secret()));
  });

  test('legacy access token (no type claim) is rejected everywhere (L-05: 7-day tokens retired)', () => {
    const t = legacy.access();
    expectTokenError(() => verifyAccessToken(t), 'INVALID_TOKEN');
    expectTokenError(() => verifyRefreshToken(t), 'INVALID_TOKEN_TYPE');
    expectTokenError(() => verifyTotpChallengeToken(t));
  });

  test('legacy refresh token: refresh verifier only, and only before LEGACY_REFRESH_CUTOFF', () => {
    const t = legacy.refresh();
    expectTokenError(() => verifyAccessToken(t), 'INVALID_TOKEN_TYPE');
    const v = verifyRefreshToken(t, LEGACY_REFRESH_CUTOFF - 1);
    assert.equal(v.userId, USER_ID);
    assert.equal(v.legacy, true);
    expectTokenError(() => verifyRefreshToken(t, LEGACY_REFRESH_CUTOFF), 'INVALID_TOKEN');
    assert.equal(LEGACY_REFRESH_CUTOFF, Date.parse('2026-12-28T00:00:00Z'));
  });

  test('legacy TOTP challenge token is rejected everywhere', () => {
    const t = legacy.totp();
    expectTokenError(() => verifyAccessToken(t), 'INVALID_TOKEN_TYPE');
    expectTokenError(() => verifyRefreshToken(t), 'INVALID_TOKEN_TYPE');
    expectTokenError(() => verifyTotpChallengeToken(t));
  });

  test('forged access-type claim signed with the wrong audience is rejected', () => {
    const forged = jwt.sign({ _id: USER_ID, type: 'access' }, secret(), {
      issuer: 'spaceiot-api', audience: 'spaceiot:refresh', expiresIn: '7d',
    });
    expectTokenError(() => verifyAccessToken(forged));
  });

  test('token with an unknown type is rejected as access', () => {
    const t = jwt.sign({ _id: USER_ID, type: 'admin' }, secret(), { expiresIn: '7d' });
    expectTokenError(() => verifyAccessToken(t), 'INVALID_TOKEN_TYPE');
  });

  test('expired tokens report TOKEN_EXPIRED', () => {
    const expired = jwt.sign({ _id: USER_ID, exp: Math.floor(Date.now() / 1000) - 60 }, secret());
    expectTokenError(() => verifyAccessToken(expired), 'TOKEN_EXPIRED');
    const expiredLegacyRefresh = jwt.sign(
      { _id: USER_ID, type: 'refresh', exp: Math.floor(Date.now() / 1000) - 60 }, secret()
    );
    expectTokenError(() => verifyRefreshToken(expiredLegacyRefresh), 'TOKEN_EXPIRED');
  });

  test('tokens signed with a different secret or alg "none" are rejected', () => {
    const other = jwt.sign({ _id: USER_ID }, crypto.randomBytes(64).toString('hex'));
    expectTokenError(() => verifyAccessToken(other), 'INVALID_TOKEN');
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ _id: USER_ID, type: 'access' })).toString('base64url');
    expectTokenError(() => verifyAccessToken(`${header}.${body}.`), 'INVALID_TOKEN');
    expectTokenError(() => verifyAccessToken('not-a-jwt'), 'INVALID_TOKEN');
  });

  test('token without a user id is rejected', () => {
    const t = jwt.sign({ foo: 'bar' }, secret(), { expiresIn: '7d' });
    expectTokenError(() => verifyAccessToken(t), 'INVALID_TOKEN');
  });

  test('JWT_REFRESH_SECRET, when set, signs refresh tokens', () => {
    process.env.JWT_REFRESH_SECRET = crypto.randomBytes(64).toString('hex');
    try {
      const t = signRefreshToken(USER_ID);
      assert.ok(jwt.verify(t, process.env.JWT_REFRESH_SECRET));
      assert.equal(verifyRefreshToken(t).userId, USER_ID);
      expectTokenError(() => verifyAccessToken(t));
    } finally {
      delete process.env.JWT_REFRESH_SECRET;
    }
  });
});

// ─── HTTP / socket consumers ─────────────────────────────────────────────────

describe('token consumers', () => {
  const originals = {
    findOne: (User as any).findOne,
    findById: (User as any).findById,
    findOneAndUpdate: (User as any).findOneAndUpdate,
  };
  /** Awaitable like a Mongoose query (select / lean chain). */
  const withoutId = (filter: any) => { const rest = { ...(filter ?? {}) }; delete rest._id; return rest; };
  const query = (v: unknown) => { const q: any = { select: () => q, lean: () => q, then: (a: any, b: any) => Promise.resolve(v).then(a, b) }; return q; };
  const fakeUser = {
    _id: USER_ID,
    isActive: true,
    twoFactorEnabled: false,
    refreshTokens: [] as { token: string; expiresAt: Date }[],
    async save() { return this; },
    toString() { return USER_ID; },
  };

  beforeEach(() => {
    fakeUser.refreshTokens = [];
    (User as any).findOne = (filter: any) => query(matches(fakeUser, withoutId(filter)) ? fakeUser : null);
    (User as any).findById = () => query(fakeUser);
    (User as any).findOneAndUpdate = async (filter: any, update: any) => {
      if (!matches(fakeUser, withoutId(filter))) return null;
      applyUpdate(fakeUser, update, filter);
      return fakeUser;
    };
  });
  afterEach(() => {
    (User as any).findOne = originals.findOne;
    (User as any).findById = originals.findById;
    (User as any).findOneAndUpdate = originals.findOneAndUpdate;
  });

  async function runAuth(token: string) {
    const req = bearerReq(token);
    const res = mockRes();
    let nextCalled = false;
    await auth(req, res as any, () => { nextCalled = true; });
    return { req, res, nextCalled };
  }

  test('auth middleware accepts a current access token', async () => {
    const { req, nextCalled } = await runAuth(signAccessToken(USER_ID));
    assert.equal(nextCalled, true);
    assert.equal(req.user, fakeUser);
  });

  test('auth middleware refuses a legacy access token with a refreshable 401 (L-05)', async () => {
    const { res, nextCalled } = await runAuth(legacy.access());
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'INVALID_TOKEN');
  });

  for (const [name, make] of [
    ['refresh token', () => signRefreshToken(USER_ID)],
    ['TOTP challenge token', () => signTotpChallengeToken(USER_ID)],
    ['legacy refresh token', legacy.refresh],
    ['legacy TOTP challenge token', legacy.totp],
  ] as const) {
    test(`auth middleware rejects a ${name}`, async () => {
      const { res, nextCalled } = await runAuth(make());
      assert.equal(nextCalled, false);
      assert.equal(res.statusCode, 401);
      assert.match(res.body.code, /^INVALID_TOKEN/);
    });
  }

  test('auth middleware reports expired access tokens as TOKEN_EXPIRED', async () => {
    const expired = jwt.sign({ _id: USER_ID, exp: Math.floor(Date.now() / 1000) - 60 }, secret());
    const { res, nextCalled } = await runAuth(expired);
    assert.equal(nextCalled, false);
    assert.equal(res.body.code, 'TOKEN_EXPIRED');
  });

  test('socket auth accepts access tokens and rejects refresh/TOTP tokens', async () => {
    // socketAuth also checks that the user exists and is active (L-02): stub the lookup.
    const savedFindOne = (User as any).findOne;
    (User as any).findOne = () => ({ select: () => ({ lean: async () => ({ isActive: true }) }) });
    try {
      const run = async (token: unknown) => {
        const socket = { handshake: { auth: { token } }, data: {} as { userId?: string } };
        let error: Error | undefined;
        await socketAuth(socket, (e) => { error = e; });
        return { socket, error };
      };
      const ok = await run(signAccessToken(USER_ID));
      assert.equal(ok.error, undefined);
      assert.equal(ok.socket.data.userId, USER_ID);
      for (const t of [legacy.access(), signRefreshToken(USER_ID), signTotpChallengeToken(USER_ID), legacy.refresh(), legacy.totp()]) {
        const r = await run(t);
        assert.ok(r.error, 'expected socket auth to reject token');
        assert.equal(r.socket.data.userId, undefined);
      }
      assert.ok((await run(undefined)).error);
    } finally {
      (User as any).findOne = savedFindOne;
    }
  });

  async function runRefresh(refreshToken: unknown) {
    const res = mockRes();
    await refreshTokens({ body: { refreshToken } } as any, res as any);
    return res;
  }

  function storeRefresh(raw: string) {
    fakeUser.refreshTokens.push({
      token: crypto.createHash('sha256').update(raw).digest('hex'),
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  }

  test('refresh endpoint rejects access and TOTP challenge tokens', async () => {
    for (const t of [signAccessToken(USER_ID), legacy.access(), signTotpChallengeToken(USER_ID), legacy.totp()]) {
      storeRefresh(t); // even if (somehow) stored, the type must still be rejected
      const res = await runRefresh(t);
      assert.equal(res.statusCode, 401);
    }
  });

  test('refresh endpoint rotates a valid refresh token and issues correctly typed tokens', async () => {
    const raw = signRefreshToken(USER_ID);
    storeRefresh(raw);
    const res = await runRefresh(raw);
    assert.equal(res.statusCode, 200);
    assert.equal(verifyAccessToken(res.body.token).userId, USER_ID);
    assert.equal(res.body.refreshToken, undefined, 'the refresh token is never in the body (M1)');
    const cookie = String((res.headers['set-cookie'] as string[]).find((c) => c.startsWith('spaceiot_rt=')));
    assert.match(cookie, /HttpOnly/);
    assert.equal(verifyRefreshToken(decodeURIComponent(cookie.split(';')[0].split('=')[1])).userId, USER_ID);
    // old token was rotated out
    const reused = await runRefresh(raw);
    assert.equal(reused.statusCode, 401);
  });

  test('refresh endpoint: a stored legacy refresh token works until LEGACY_REFRESH_CUTOFF, then is refused', async () => {
    const raw = legacy.refresh();
    storeRefresh(raw);
    const res = await runRefresh(raw);
    if (Date.now() < LEGACY_REFRESH_CUTOFF) {
      assert.equal(res.statusCode, 200);
      assert.equal(verifyAccessToken(res.body.token).legacy, false);
    } else {
      assert.equal(res.statusCode, 401);
    }
  });

  test('refresh endpoint rejects a non-string token', async () => {
    const res = await runRefresh({ $ne: null });
    assert.equal(res.statusCode, 401);
  });

  async function runLogin2FA(tempToken: unknown) {
    const res = mockRes();
    await login2FA({ body: { tempToken, code: '123456' } } as any, res as any);
    return res;
  }

  test('login-2fa rejects access and refresh tokens', async () => {
    for (const t of [signAccessToken(USER_ID), legacy.access(), signRefreshToken(USER_ID), legacy.refresh(), legacy.totp()]) {
      const res = await runLogin2FA(t);
      assert.equal(res.statusCode, 401);
    }
  });

  test('login-2fa accepts a TOTP challenge token (proceeds to the 2FA check)', async () => {
    // fakeUser has 2FA disabled, so a 400 "2FA not enabled" proves the token itself was accepted.
    const res = await runLogin2FA(signTotpChallengeToken(USER_ID));
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, '2FA not enabled');
  });
});

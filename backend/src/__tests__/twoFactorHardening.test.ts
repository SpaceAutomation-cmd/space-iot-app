/**
 * Phase 1 auth/2FA hardening (audit H-03, M-03, M-04).
 *  - Google sign-in issues a 2FA challenge (no session) when 2FA is on.
 *  - disable-2fa always needs a valid TOTP or backup code.
 *  - setup-2fa stores the server-generated backup codes; verify-2fa ignores client codes.
 *  - twoFactorSecret is encrypted at rest (enc:v1 AES-GCM); legacy plaintext still works
 *    and is re-encrypted on use.
 * Run with: npm test (no database: User/ActivityLog are stubbed). Throwaway keys only.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import speakeasy from 'speakeasy';
import { OAuth2Client } from 'google-auth-library';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
process.env.WIFI_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
delete process.env.TOTP_ENCRYPTION_KEY;

import {
  encryptTotpSecret, readTotpSecret, isEncryptedTotpSecret, TOTP_SECRET_PREFIX,
} from '../utils/totpSecret';
import {
  googleAuth, setup2FA, verify2FA, disable2FA, login2FA,
} from '../controllers/authController';
import '../middleware/auth'; // Express Request.user augmentation
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { signTotpChallengeToken, verifyTotpChallengeToken, verifyAccessToken } from '../utils/tokens';

const USER_ID = '507f1f77bcf86cd799439022';
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const totpNow = (secret: string) => speakeasy.totp({ secret, encoding: 'base32' });
/** A valid-format TOTP that is not the current one (or its ±1 window neighbours). */
function wrongTotp(secret: string): string {
  const near = new Set([-1, 0, 1].map(o => speakeasy.totp({ secret, encoding: 'base32', time: Math.floor(Date.now() / 1000) + o * 30 })));
  for (let i = 0; ; i++) { const c = String(i).padStart(6, '0'); if (!near.has(c)) return c; }
}

function mockRes() {
  const res: any = {
    statusCode: 200, body: undefined, headers: {} as Record<string, unknown>,
    setHeader(k: string, v: unknown) { this.headers[k.toLowerCase()] = v; return this; },
    getHeader(k: string) { return this.headers[k.toLowerCase()]; },
    status(c: number) { this.statusCode = c; return this; },
    json(b: any) { this.body = b; return this; },
  };
  return res;
}
const mkReq = (body: any, extra: any = {}) => ({ body, headers: {}, ip: '127.0.0.1', socket: {}, ...extra }) as any;

let user: any;
let saves = 0;
const audits: any[] = [];
const originals = {
  findById: (User as any).findById,
  findOne: (User as any).findOne,
  create: (ActivityLog as any).create,
  verifyIdToken: OAuth2Client.prototype.verifyIdToken,
};

function makeUser(extra: any = {}) {
  return {
    _id: USER_ID,
    email: 'twofa-user@example.test',
    name: 'Two Factor',
    role: 'operator',
    permissions: ['dashboard', 'devices'],
    subpagePermissions: [],
    isActive: true,
    authProvider: 'local',
    twoFactorEnabled: false,
    twoFactorSecret: undefined as string | undefined,
    twoFactorBackupCodes: [] as string[],
    refreshTokens: [] as any[],
    async save() { saves++; return this; },
    async comparePassword(p: string) { return p === 'Correct-Pass1'; },
    toString() { return USER_ID; },
    ...extra,
  };
}

beforeEach(() => {
  user = makeUser();
  saves = 0;
  audits.length = 0;
  (User as any).findById = async () => user;
  (User as any).findOne = async (filter: any) => (filter?.googleId && filter.googleId === user.googleId) || (filter?.email && filter.email === user.email) ? user : null;
  (ActivityLog as any).create = async (doc: any) => { audits.push(doc); return doc; };
});
afterEach(() => {
  (User as any).findById = originals.findById;
  (User as any).findOne = originals.findOne;
  (ActivityLog as any).create = originals.create;
  OAuth2Client.prototype.verifyIdToken = originals.verifyIdToken;
});

/** Enables 2FA through the real setup + verify endpoints; returns the plain secret and codes. */
async function enable2FA(): Promise<{ secret: string; backupCodes: string[] }> {
  const setup = mockRes();
  await setup2FA(mkReq({}, { user: { _id: USER_ID } }), setup);
  assert.equal(setup.statusCode, 200);
  const { secret, backupCodes } = setup.body;
  const verify = mockRes();
  await verify2FA(mkReq({ code: totpNow(secret) }, { user: { _id: USER_ID } }), verify);
  assert.equal(verify.statusCode, 200, JSON.stringify(verify.body));
  assert.equal(user.twoFactorEnabled, true);
  return { secret, backupCodes };
}

// ─── M-04: secret encryption helper ──────────────────────────────────────────

describe('totpSecret helper (M-04)', () => {
  test('round-trips with a versioned AES-GCM envelope and a fresh IV each time', () => {
    const plain = speakeasy.generateSecret({ length: 20 }).base32;
    const a = encryptTotpSecret(plain);
    const b = encryptTotpSecret(plain);
    assert.ok(a.startsWith(TOTP_SECRET_PREFIX));
    assert.ok(isEncryptedTotpSecret(a));
    assert.notEqual(a, b);
    assert.ok(!a.includes(plain), 'ciphertext must not contain the secret');
    assert.deepEqual(readTotpSecret(a), { secret: plain, legacy: false });
  });

  test('legacy plaintext base32 is accepted and flagged for re-encryption', () => {
    assert.deepEqual(readTotpSecret('JBSWY3DPEHPK3PXP'), { secret: 'JBSWY3DPEHPK3PXP', legacy: true });
    assert.equal(isEncryptedTotpSecret('JBSWY3DPEHPK3PXP'), false);
  });

  test('tampered, unknown-version and malformed values are refused without leaking them', () => {
    const enc = encryptTotpSecret('JBSWY3DPEHPK3PXP');
    const parts = enc.split(':');
    const last = parts[4];
    parts[4] = (last[0] === 'A' ? 'B' : 'A') + last.slice(1);
    for (const bad of [parts.join(':'), 'enc:v9:a:b:c', 'enc:v1:only-two:parts', 'not base32 !!']) {
      assert.throws(() => readTotpSecret(bad), (err: Error) => {
        assert.ok(!err.message.includes(bad), 'error must not echo the stored value');
        return true;
      });
    }
  });

  test('TOTP_ENCRYPTION_KEY becomes the primary key; values under the derived key still read (flagged)', () => {
    const before = encryptTotpSecret('JBSWY3DPEHPK3PXP');
    process.env.TOTP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    try {
      assert.deepEqual(readTotpSecret(before), { secret: 'JBSWY3DPEHPK3PXP', legacy: true });
      const after = encryptTotpSecret('JBSWY3DPEHPK3PXP');
      assert.deepEqual(readTotpSecret(after), { secret: 'JBSWY3DPEHPK3PXP', legacy: false });
    } finally {
      delete process.env.TOTP_ENCRYPTION_KEY;
    }
  });
});

// ─── M-03 / M-04: setup + verify ─────────────────────────────────────────────

describe('setup-2fa / verify-2fa (M-03, M-04)', () => {
  test('setup stores the secret encrypted and the hashes of exactly the codes it returned', async () => {
    const res = mockRes();
    await setup2FA(mkReq({}, { user: { _id: USER_ID } }), res);
    assert.equal(res.statusCode, 200);
    assert.ok(isEncryptedTotpSecret(user.twoFactorSecret), 'secret encrypted at rest');
    assert.ok(!user.twoFactorSecret.includes(res.body.secret));
    assert.equal(res.body.backupCodes.length, 8);
    assert.deepEqual(user.twoFactorBackupCodes, res.body.backupCodes.map(sha256));
    assert.equal(user.twoFactorEnabled, false, 'not enabled until verified');
  });

  test('verify ignores client-supplied backup codes', async () => {
    const setup = mockRes();
    await setup2FA(mkReq({}, { user: { _id: USER_ID } }), setup);
    const serverHashes = [...user.twoFactorBackupCodes];
    const res = mockRes();
    await verify2FA(mkReq({ code: totpNow(setup.body.secret), backupCodes: ['attacker-chosen'] }, { user: { _id: USER_ID } }), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(user.twoFactorBackupCodes, serverHashes);
    assert.ok(!user.twoFactorBackupCodes.includes(sha256('attacker-chosen')));
    assert.equal(JSON.stringify(res.body).includes(setup.body.secret), false, 'response never carries the secret');
  });

  test('verify rejects a wrong code and leaves 2FA off', async () => {
    const setup = mockRes();
    await setup2FA(mkReq({}, { user: { _id: USER_ID } }), setup);
    const res = mockRes();
    await verify2FA(mkReq({ code: wrongTotp(setup.body.secret) }, { user: { _id: USER_ID } }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(user.twoFactorEnabled, false);
  });

  test('verify of a pre-upgrade pending setup (plaintext secret, no stored codes) asks for a restart', async () => {
    user.twoFactorSecret = 'JBSWY3DPEHPK3PXP';
    const res = mockRes();
    await verify2FA(mkReq({ code: totpNow('JBSWY3DPEHPK3PXP'), backupCodes: ['aaaaaa-bbbbbb'] }, { user: { _id: USER_ID } }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'Setup expired');
    assert.equal(user.twoFactorEnabled, false);
  });
});

// ─── H-03: disable-2fa needs a second factor ─────────────────────────────────

describe('disable-2fa (H-03)', () => {
  const run = async (body: any) => { const res = mockRes(); await disable2FA(mkReq(body, { user: { _id: USER_ID } }), res); return res; };

  test('password alone is refused', async () => {
    await enable2FA();
    const res = await run({ password: 'Correct-Pass1' });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'Missing code');
    assert.equal(user.twoFactorEnabled, true);
  });

  test('wrong code is refused and audited', async () => {
    const { secret } = await enable2FA();
    const res = await run({ password: 'Correct-Pass1', code: wrongTotp(secret) });
    assert.equal(res.statusCode, 400);
    assert.equal(user.twoFactorEnabled, true);
    await new Promise(r => setImmediate(r));
    assert.ok(audits.some(a => a.action === 'TWO_FACTOR_DISABLE_FAILED'));
  });

  test('wrong password is refused even with a valid code (local account)', async () => {
    const { secret } = await enable2FA();
    const res = await run({ password: 'Wrong-Pass1', code: totpNow(secret) });
    assert.equal(res.statusCode, 401);
    assert.equal(user.twoFactorEnabled, true);
  });

  test('password + valid TOTP disables 2FA and clears the secret and codes', async () => {
    const { secret } = await enable2FA();
    const res = await run({ password: 'Correct-Pass1', code: totpNow(secret) });
    assert.equal(res.statusCode, 200);
    assert.equal(user.twoFactorEnabled, false);
    assert.equal(user.twoFactorSecret, undefined);
    assert.deepEqual(user.twoFactorBackupCodes, []);
  });

  test('a backup code also works', async () => {
    const { backupCodes } = await enable2FA();
    const res = await run({ password: 'Correct-Pass1', code: backupCodes[3] });
    assert.equal(res.statusCode, 200);
    assert.equal(user.twoFactorEnabled, false);
  });

  test('Google accounts need no password but still need a code', async () => {
    user.authProvider = 'google';
    const { secret } = await enable2FA();
    assert.equal((await run({})).statusCode, 400);
    assert.equal(user.twoFactorEnabled, true);
    const ok = await run({ code: totpNow(secret) });
    assert.equal(ok.statusCode, 200);
    assert.equal(user.twoFactorEnabled, false);
  });
});

// ─── login-2fa with encrypted / legacy secrets ───────────────────────────────

describe('login-2fa (M-03, M-04)', () => {
  const run = async (code: unknown) => { const res = mockRes(); await login2FA(mkReq({ tempToken: signTotpChallengeToken(USER_ID), code }), res); return res; };

  test('accepts a TOTP from the encrypted secret and issues a session', async () => {
    const { secret } = await enable2FA();
    const res = await run(totpNow(secret));
    assert.equal(res.statusCode, 200);
    assert.equal(verifyAccessToken(res.body.token).userId, USER_ID);
  });

  test('server-generated backup codes are one-time', async () => {
    const { backupCodes } = await enable2FA();
    assert.equal((await run(backupCodes[0])).statusCode, 200);
    assert.equal(user.twoFactorBackupCodes.length, 7);
    assert.equal((await run(backupCodes[0])).statusCode, 401);
  });

  test('a legacy plaintext secret still logs in and is re-encrypted', async () => {
    const legacy = speakeasy.generateSecret({ length: 20 }).base32;
    Object.assign(user, { twoFactorEnabled: true, twoFactorSecret: legacy, twoFactorBackupCodes: [sha256('aaaaaa-bbbbbb')] });
    const res = await run(totpNow(legacy));
    assert.equal(res.statusCode, 200);
    assert.ok(isEncryptedTotpSecret(user.twoFactorSecret));
    assert.equal(readTotpSecret(user.twoFactorSecret).secret, legacy);
  });

  test('rejects wrong codes and non-string codes', async () => {
    const { secret } = await enable2FA();
    assert.equal((await run(wrongTotp(secret))).statusCode, 401);
    assert.equal((await run({ $ne: null })).statusCode, 401);
    assert.equal((await run(['123456'])).statusCode, 401);
    assert.equal(user.twoFactorBackupCodes.length, 8, 'no backup code consumed');
  });
});

// ─── H-03: Google sign-in ────────────────────────────────────────────────────

describe('google sign-in 2FA gate (H-03)', () => {
  function stubGoogle(sub: string, email: string) {
    OAuth2Client.prototype.verifyIdToken = (async () => ({
      getPayload: () => ({ sub, email, email_verified: true, name: 'Two Factor', picture: undefined }),
    })) as any;
  }

  test('a 2FA-enabled Google user gets a challenge, not a session', async () => {
    user.authProvider = 'google';
    user.googleId = 'google-sub-1';
    await enable2FA();
    stubGoogle('google-sub-1', user.email);
    user.refreshTokens = [];
    const res = mockRes();
    await googleAuth(mkReq({ credential: 'x' }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.require2FA, true);
    assert.equal(res.body.token, undefined, 'no access token before the second factor');
    assert.equal(res.body.user, undefined);
    assert.equal(res.headers['set-cookie'], undefined, 'no refresh cookie before the second factor');
    assert.deepEqual(user.refreshTokens, []);
    assert.equal(verifyTotpChallengeToken(res.body.tempToken).userId, USER_ID);
    await new Promise(r => setImmediate(r));
    assert.ok(audits.some(a => a.action === 'LOGIN_2FA_CHALLENGE' && a.details?.method === 'google'));
  });

  test('the challenge completes through login-2fa (audited as google+2fa)', async () => {
    user.authProvider = 'google';
    user.googleId = 'google-sub-2';
    const { secret } = await enable2FA();
    stubGoogle('google-sub-2', user.email);
    const g = mockRes();
    await googleAuth(mkReq({ credential: 'x' }), g);
    const res = mockRes();
    await login2FA(mkReq({ tempToken: g.body.tempToken, code: totpNow(secret) }), res);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.token);
    await new Promise(r => setImmediate(r));
    assert.ok(audits.some(a => a.action === 'LOGIN_SUCCESS' && a.details?.method === 'google+2fa'));
  });

  test('a Google user without 2FA still signs in directly', async () => {
    user.authProvider = 'google';
    user.googleId = 'google-sub-3';
    stubGoogle('google-sub-3', user.email);
    const res = mockRes();
    await googleAuth(mkReq({ credential: 'x' }), res);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.token);
    assert.equal(res.body.require2FA, undefined);
  });

  test('linking by email refuses a disabled account', async () => {
    user.authProvider = 'google';
    user.isActive = false;
    stubGoogle('google-sub-new', user.email);
    const res = mockRes();
    await googleAuth(mkReq({ credential: 'x' }), res);
    assert.equal(res.statusCode, 403);
    assert.equal(user.googleId, undefined);
  });
});

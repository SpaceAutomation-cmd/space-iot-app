/**
 * Phase 1 / Item 2 — privilege, email verification and setup security tests.
 * Run with: npm test  (no database, no network — models, email and Google are stubbed)
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');

import { OAuth2Client } from 'google-auth-library';
import {
  User, ADMIN_EMAIL_CONST, DEFAULT_SIGNUP_ROLE,
  EMAIL_VERIFICATION_REQUIRED_SINCE, requiresEmailVerification,
} from '../models/User';
import { OTPModel } from '../models/OTP';
import { SetupLock, INITIAL_SETUP_LOCK_ID } from '../models/SetupLock';
import { SystemConfig } from '../models/SystemConfig';
import * as emailService from '../services/emailService';
import { register, login, googleAuth, setupSystem, refreshTokens } from '../controllers/authController';
import { auth } from '../middleware/auth';
import { signAccessToken, signRefreshToken } from '../utils/tokens';

const PASSWORD = 'Str0ngPassw0rd';
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);
const AFTER_CUTOFF = new Date(EMAIL_VERIFICATION_REQUIRED_SINCE.getTime() + 86_400_000);
const BEFORE_CUTOFF = new Date(EMAIL_VERIFICATION_REQUIRED_SINCE.getTime() - 86_400_000);

// ─── Test doubles ────────────────────────────────────────────────────────────

function mockRes() {
  return {
    statusCode: 200,
    body: undefined as any,
    status(c: number) { this.statusCode = c; return this; },
    json(b: any) { this.body = b; return this; },
    headers: {} as Record<string, unknown>,
    setHeader(k: string, v: unknown) { this.headers[k.toLowerCase()] = v; return this; },
    getHeader(k: string) { return this.headers[k.toLowerCase()]; },
  };
}

const tick = () => new Promise((r) => setImmediate(r));

/** In-memory stand-ins for the collections touched by the auth controller. */
const db = {
  users: [] as any[],
  locks: new Map<string, any>(),
  otpsSent: [] as string[],
  configSaves: [] as any[],
  failNextUserSave: false,
};

const restore: Array<() => void> = [];
function stub(obj: any, key: string, value: unknown) {
  const had = Object.prototype.hasOwnProperty.call(obj, key);
  const original = obj[key];
  obj[key] = value;
  restore.push(() => { if (had) obj[key] = original; else delete obj[key]; });
}

/** Run the real User pre-save middleware (role guard, password hashing) without a DB. */
async function runPreSave(doc: any): Promise<void> {
  // Mongoose 9 (Kareem 3): execPre returns a promise; the old callback form is never called.
  await (User.schema as any).s.hooks.execPre('save', doc, [{}]);
}

function storedUser(fields: Record<string, unknown>) {
  const doc: any = User.hydrate({
    _id: new mongoose.Types.ObjectId(),
    name: 'Test User',
    password: PASSWORD_HASH,
    authProvider: 'local',
    role: 'operator',
    permissions: ['dashboard', 'reports'],
    isActive: true,
    createdAt: AFTER_CUTOFF,
    ...fields,
  });
  db.users.push(doc);
  return doc;
}

beforeEach(() => {
  db.users = [];
  db.locks = new Map();
  db.otpsSent = [];
  db.configSaves = [];
  db.failNextUserSave = false;

  stub(User.prototype, 'save', async function (this: any) {
    await tick();
    if (db.failNextUserSave) { db.failNextUserSave = false; throw new Error('simulated save failure'); }
    if (this.isNew) {
      await runPreSave(this);
      if (!this.createdAt) this.createdAt = new Date();
      if (db.users.some((u) => u.email === this.email)) throw Object.assign(new Error('dup'), { code: 11000 });
      this.isNew = false;
      db.users.push(this);
    }
    return this;
  });
  const match = (q: any) => (u: any) =>
    Object.entries(q || {}).every(([k, v]) => String(u[k]) === String(v));
  stub(User, 'findOne', async (q: any) => db.users.find(match(q)) ?? null);
  stub(User, 'findById', async (id: any) => db.users.find((u) => String(u._id) === String(id)) ?? null);
  stub(User, 'exists', async (q: any) => { await tick(); return db.users.some(match(q)) ? { _id: 'x' } : null; });

  stub(OTPModel, 'deleteMany', async () => ({}));
  stub(OTPModel, 'create', async (doc: any) => doc);
  stub(emailService, 'sendOTPEmail', async (email: string) => { db.otpsSent.push(email); });

  // Emulates MongoDB's unique _id index: only the first insert of a given _id succeeds.
  stub(SetupLock, 'create', async (doc: any) => {
    await tick();
    if (db.locks.has(doc._id)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
    db.locks.set(doc._id, { ...doc });
    return doc;
  });
  stub(SetupLock, 'findOneAndUpdate', async (q: any, upd: any) => {
    const l = db.locks.get(q._id);
    if (!l || l.status !== q.status || !(l.startedAt < q.startedAt.$lt)) return null;
    Object.assign(l, upd.$set);
    return l;
  });
  stub(SetupLock, 'updateOne', async (q: any, upd: any) => {
    const l = db.locks.get(q._id);
    if (l) Object.assign(l, upd.$set);
    return {};
  });
  stub(SetupLock, 'deleteOne', async (q: any) => {
    const l = db.locks.get(q._id);
    if (l && (!q.status || l.status === q.status)) db.locks.delete(q._id);
    return {};
  });

  stub(SystemConfig, 'findOne', async () => null);
  stub(SystemConfig.prototype, 'save', async function (this: any) { db.configSaves.push(this.mode); return this; });
});

afterEach(() => { while (restore.length) restore.pop()!(); });

// ─── Default role / privilege escalation ─────────────────────────────────────

describe('signup never grants admin', () => {
  test('DEFAULT_SIGNUP_ROLE is least-privileged', () => {
    assert.ok(!['admin', 'super_admin'].includes(DEFAULT_SIGNUP_ROLE));
  });

  test('email registration assigns the default role, even if the body asks for admin', async () => {
    const res = mockRes();
    await register({
      body: { name: 'Eve', email: 'eve@example.com', password: PASSWORD, role: 'admin', permissions: ['admin'] },
    } as any, res as any);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.requireEmailVerification, true);
    assert.equal(res.body.token, undefined, 'registration must not issue a token');
    const u = db.users.find((x) => x.email === 'eve@example.com');
    assert.equal(u.role, DEFAULT_SIGNUP_ROLE);
    assert.ok(!u.permissions.includes('admin'));
    assert.equal(u.isEmailVerified, false);
    assert.deepEqual(db.otpsSent, ['eve@example.com']);
  });

  test('registering the designated super-admin email still requires email verification', async () => {
    const res = mockRes();
    await register({ body: { name: 'Boss', email: ADMIN_EMAIL_CONST, password: PASSWORD } } as any, res as any);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.token, undefined);
    const u = db.users.find((x) => x.email === ADMIN_EMAIL_CONST);
    assert.equal(u.role, 'super_admin');
    assert.equal(requiresEmailVerification(u), true, 'must verify before it can log in');
  });

  function stubGoogle(email: string) {
    stub(OAuth2Client.prototype, 'verifyIdToken', async () => ({
      getPayload: () => ({ sub: `g-${email}`, email, email_verified: true, name: 'G User' }),
    }));
  }

  test('Google sign-up assigns the default role', async () => {
    stubGoogle('newbie@example.com');
    const res = mockRes();
    await googleAuth({ body: { credential: 'fake' } } as any, res as any);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.isNewUser, true);
    assert.equal(res.body.user.role, DEFAULT_SIGNUP_ROLE);
  });

  test('Google sign-up with the designated email becomes super_admin (bootstrap preserved)', async () => {
    stubGoogle(ADMIN_EMAIL_CONST);
    const res = mockRes();
    await googleAuth({ body: { credential: 'fake' } } as any, res as any);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.user.role, 'super_admin');
  });

  test('a new User saved without an explicit role gets the default role, not admin', async () => {
    const doc: any = new User({ name: 'No Role', email: 'norole@example.com', password: PASSWORD });
    assert.equal(doc.role, 'admin', 'schema read-default is still admin (legacy docs)');
    await runPreSave(doc);
    assert.equal(doc.role, DEFAULT_SIGNUP_ROLE);
  });

  test('an explicitly assigned role is kept on save', async () => {
    const doc: any = new User({ name: 'Admin', email: 'a@example.com', password: PASSWORD, role: 'admin' });
    await runPreSave(doc);
    assert.equal(doc.role, 'admin');
  });

  test('existing legacy documents without a stored role are not demoted on read', () => {
    const legacy: any = User.hydrate({ _id: new mongoose.Types.ObjectId(), name: 'Old', email: 'old@example.com' });
    assert.equal(legacy.role, 'admin');
  });
});

// ─── Email verification ──────────────────────────────────────────────────────

describe('requiresEmailVerification', () => {
  const base = { authProvider: 'local', isEmailVerified: false, createdAt: AFTER_CUTOFF };
  test('unverified self-registered account after the cutoff must verify', () => {
    assert.equal(requiresEmailVerification(base), true);
  });
  test('exemptions: verified, Google, pre-cutoff, missing createdAt, admin-provisioned', () => {
    assert.equal(requiresEmailVerification({ ...base, isEmailVerified: true }), false);
    assert.equal(requiresEmailVerification({ ...base, authProvider: 'google' }), false);
    assert.equal(requiresEmailVerification({ ...base, createdAt: BEFORE_CUTOFF }), false);
    assert.equal(requiresEmailVerification({ ...base, createdAt: undefined }), false);
    assert.equal(requiresEmailVerification({ ...base, roleAssignedBy: new mongoose.Types.ObjectId() }), false);
  });
});

describe('login enforces email verification', () => {
  async function doLogin(email: string, password = PASSWORD) {
    const res = mockRes();
    await login({ body: { email, password } } as any, res as any);
    return res;
  }

  test('unverified account is refused, no token issued, and a fresh OTP is sent', async () => {
    storedUser({ email: 'unverified@example.com', isEmailVerified: false });
    const res = await doLogin('unverified@example.com');
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'EMAIL_NOT_VERIFIED');
    assert.equal(res.body.requireEmailVerification, true);
    assert.equal(res.body.token, undefined);
    assert.equal(res.body.refreshToken, undefined);
    assert.deepEqual(db.otpsSent, ['unverified@example.com']);
  });

  test('wrong password on an unverified account reveals nothing and sends no OTP', async () => {
    storedUser({ email: 'unverified2@example.com', isEmailVerified: false });
    const res = await doLogin('unverified2@example.com', 'Wr0ngPassword');
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.requireEmailVerification, undefined);
    assert.deepEqual(db.otpsSent, []);
  });

  test('verified account logs in normally', async () => {
    storedUser({ email: 'ok@example.com', isEmailVerified: true });
    const res = await doLogin('ok@example.com');
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.token);
    assert.equal(res.body.refreshToken, undefined, 'M1: never in the body');
    assert.ok((res.headers['set-cookie'] as string[]).some((c) => c.startsWith('spaceiot_rt=') && c.includes('HttpOnly')), 'httpOnly refresh cookie set');
  });

  test('grandfathered: account created before verification existed still logs in', async () => {
    storedUser({ email: 'legacy@example.com', isEmailVerified: false, createdAt: BEFORE_CUTOFF });
    const res = await doLogin('legacy@example.com');
    assert.equal(res.statusCode, 200);
  });

  test('admin-provisioned account logs in without self-verification', async () => {
    storedUser({ email: 'staff@example.com', isEmailVerified: false, roleAssignedBy: new mongoose.Types.ObjectId() });
    const res = await doLogin('staff@example.com');
    assert.equal(res.statusCode, 200);
  });

  test('existing tokens of an unverified account no longer authorize the API', async () => {
    const u = storedUser({ email: 'oldsession@example.com', isEmailVerified: false });
    const req: any = { header: () => `Bearer ${signAccessToken(String(u._id))}` };
    const res = mockRes();
    let nextCalled = false;
    await auth(req, res as any, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'EMAIL_NOT_VERIFIED');
  });

  test('refresh endpoint refuses unverified accounts', async () => {
    const u = storedUser({ email: 'oldrefresh@example.com', isEmailVerified: false });
    const raw = signRefreshToken(String(u._id));
    u.refreshTokens = [{ token: crypto.createHash('sha256').update(raw).digest('hex'), expiresAt: new Date(Date.now() + 86_400_000) }];
    const res = mockRes();
    await refreshTokens({ body: { refreshToken: raw } } as any, res as any);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'EMAIL_NOT_VERIFIED');
  });
});

// ─── /api/auth/setup ─────────────────────────────────────────────────────────

describe('setup endpoint', () => {
  const body = (email = 'first@example.com') => ({ name: 'First', email, password: PASSWORD });
  async function doSetup(b = body()) {
    const res = mockRes();
    await setupSystem({ body: b } as any, res as any);
    return res;
  }

  test('works on a genuinely empty system and creates exactly one admin', async () => {
    const res = await doSetup();
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.user.role, 'admin');
    assert.ok(res.body.token);
    assert.equal(db.users.length, 1);
    assert.equal(db.locks.get(INITIAL_SETUP_LOCK_ID).status, 'complete');
    assert.deepEqual(db.configSaves, ['single']);
  });

  test('designated super-admin email becomes super_admin during setup', async () => {
    const res = await doSetup(body(ADMIN_EMAIL_CONST));
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.user.role, 'super_admin');
  });

  test('cannot be rerun after it completed', async () => {
    assert.equal((await doSetup()).statusCode, 201);
    const again = await doSetup(body('second@example.com'));
    assert.equal(again.statusCode, 403);
    assert.match(again.body.message, /already/);   // register page relies on this wording
    assert.equal(db.users.length, 1);
  });

  test('refused when ANY user exists — including when only a super_admin or operators exist', async () => {
    storedUser({ email: 'op@example.com', role: 'operator' });
    const res = await doSetup();
    assert.equal(res.statusCode, 403);
    assert.equal(db.users.length, 1);
    assert.equal(db.configSaves.length, 0, 'system mode must not change');
  });

  test('refused even if a setup lock was completed but users were later removed', async () => {
    db.locks.set(INITIAL_SETUP_LOCK_ID, { _id: INITIAL_SETUP_LOCK_ID, status: 'complete', startedAt: new Date() });
    const res = await doSetup();
    assert.equal(res.statusCode, 409);
    assert.equal(db.users.length, 0);
  });

  test('concurrent setup requests: exactly one succeeds', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => doSetup(body(`racer${i}@example.com`)))
    );
    const winners = results.filter((r) => r.statusCode === 201);
    assert.equal(winners.length, 1, `expected 1 winner, got ${winners.length}`);
    for (const r of results.filter((x) => x.statusCode !== 201)) {
      assert.ok([403, 409].includes(r.statusCode));
      assert.match(r.body.message, /already/);
    }
    assert.equal(db.users.length, 1);
    assert.equal(db.users.filter((u) => u.role === 'admin').length, 1);
  });

  test('a fresh in-progress lock blocks setup; a stale one (crashed setup) can be taken over', async () => {
    db.locks.set(INITIAL_SETUP_LOCK_ID, { _id: INITIAL_SETUP_LOCK_ID, status: 'in_progress', startedAt: new Date() });
    assert.equal((await doSetup()).statusCode, 409);

    db.locks.get(INITIAL_SETUP_LOCK_ID).startedAt = new Date(Date.now() - 10 * 60 * 1000);
    assert.equal((await doSetup()).statusCode, 201);
  });

  test('a failed setup releases the lock so it can be retried', async () => {
    db.failNextUserSave = true;
    const failed = await doSetup();
    assert.equal(failed.statusCode, 500);
    assert.equal(db.locks.has(INITIAL_SETUP_LOCK_ID), false);
    assert.equal((await doSetup()).statusCode, 201);
  });
});

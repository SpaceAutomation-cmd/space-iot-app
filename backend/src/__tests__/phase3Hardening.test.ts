/**
 * Phase 3 hardening (audit L-01 … L-11).
 * Run with: npm test  (Node built-in test runner + ts-node, in-memory models, no database)
 *
 * Uses random throwaway secrets — never real ones.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import mongoose from 'mongoose';

process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(64).toString('hex');
process.env.WIFI_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

import authRoutes from '../routes/authRoutes';
import adminRoutes from '../routes/adminRoutes';
import deviceRoutes from '../routes/deviceRoutes';
import { LOGIN_FAILED_BODY } from '../controllers/authController';
import { User } from '../models/User';
import { Device } from '../models/Device';
import { ActivityLog } from '../models/ActivityLog';
import { SystemConfig } from '../models/SystemConfig';
import { Role } from '../models/Role';
import { TTNApplication } from '../models/TTNApplication';
import { DeviceCommand } from '../models/DeviceCommand';
import { ValveCommand } from '../models/ValveCommand';
import { signAccessToken } from '../utils/tokens';
import { socketAuth, disconnectUserSockets, userSocketRoom } from '../middleware/socketAuth';
import { CIPHERTEXT_PREFIX, decrypt, encrypt, isCurrentCiphertext, resetEncryptionKeyCacheForTests } from '../utils/encryption';
import { reencryptLegacyCiphertexts } from '../services/ciphertextMigration';
import { canonicalHosts, forceHttps, redirectHost } from '../middleware/securityHeaders';
import { OWNER_LIST_MAX_LIMIT, ownerListParams, setListHeaders } from '../utils/queryParams';
import { RETENTION, ttlSeconds } from '../utils/retention';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

// Test doubles stand in for Mongoose documents and models: one loosely typed alias, not any everywhere.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const users = memoryCollection();
const devices = memoryCollection();
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const restores: Array<() => void> = [];
const disconnected: string[] = [];
let server: http.Server;
let base = '';
const savedConsole = { log: console.log, warn: console.warn, error: console.error };

const withDocMethods = (doc: Loose) => Object.assign(doc, { save: async () => doc, toObject: () => ({ ...doc }) });
const mkUser = async (role: string, extra: Record<string, unknown> = {}) => withDocMethods(await seed(users, {
  name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true,
  authProvider: 'google', permissions: ['dashboard'], subpagePermissions: [], refreshTokens: [], ...extra,
}));
const mkLocalUser = async (password: string, extra: Record<string, unknown> = {}) => {
  const u = await mkUser('operator', { authProvider: 'local', isEmailVerified: true, loginAttempts: 0, ...extra });
  u.comparePassword = async (p: string) => p === password;
  u.isLocked = () => !!(u.lockUntil && u.lockUntil > new Date());
  return u;
};

async function call(method: string, urlPath: string, user?: Loose, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = ['Bearer', signAccessToken(String(user._id))].join(' ');
  const res = await fetch(`${base}${urlPath}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: Loose;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: res.status, json, headers: res.headers };
}
const login = (email: string, password: string) => call('POST', '/api/auth/login', undefined, { email, password });

let admin: Loose;

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {};
  restores.push(installStubs(User, users), installStubs(Device, devices), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs));
  admin = await mkUser('admin');
  const app = express();
  app.use(express.json());
  app.set('io', { in: (room: string) => ({ disconnectSockets: () => { disconnected.push(room); } }) });
  app.use('/api/auth', authRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/devices', deviceRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as import("net").AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.reverse().forEach((r) => r());
  Object.assign(console, savedConsole);
});

// ─── L-01: account enumeration and lockout ───────────────────────────────────

describe('L-01 — sign-in failures are indistinguishable', () => {
  test('unknown email, Google-only account and wrong password get the same 401 body', async () => {
    const local = await mkLocalUser('Correct-Horse-9');
    const google = await mkUser('operator');
    const bodies = [
      await login('nobody-here@example.com', 'Whatever-1'),
      await login(google.email, 'Whatever-1'),
      await login(local.email, 'Wrong-Pass-1'),
    ];
    for (const r of bodies) {
      assert.equal(r.status, 401);
      assert.deepEqual(r.json, { ...LOGIN_FAILED_BODY });
    }
    const reasons = logs.docs.filter((l) => l.action === 'LOGIN_FAILED').map((l) => l.details?.reason);
    for (const reason of ['unknown_email', 'wrong_login_method', 'bad_password']) assert.ok(reasons.includes(reason), reason);
  });

  test('reaching the lock threshold and a locked account answer like a wrong password', async () => {
    const local = await mkLocalUser('Correct-Horse-9');
    for (let i = 0; i < 5; i++) {
      const r = await login(local.email, `Wrong-Pass-${i}`);
      assert.equal(r.status, 401);
      assert.deepEqual(r.json, { ...LOGIN_FAILED_BODY });
    }
    assert.ok(local.lockUntil > new Date(), 'account locked');
    assert.ok(logs.docs.some((l) => l.action === 'ACCOUNT_LOCKED' && String(l.user) === String(local._id)));
    // While locked even the correct password gets the generic answer.
    const r = await login(local.email, 'Correct-Horse-9');
    assert.equal(r.status, 401);
    assert.deepEqual(r.json, { ...LOGIN_FAILED_BODY });
  });

  test('a disabled account is reported only after the correct password', async () => {
    const local = await mkLocalUser('Correct-Horse-9', { isActive: false });
    const wrong = await login(local.email, 'Wrong-Pass-1');
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.json, { ...LOGIN_FAILED_BODY });
    const right = await login(local.email, 'Correct-Horse-9');
    assert.equal(right.status, 403);
    assert.equal(right.json.error, 'Account disabled');
  });

  test('send-otp answers the same for an unknown and an already verified address', async () => {
    const verified = await mkLocalUser('x', { isEmailVerified: true });
    const a = await call('POST', '/api/auth/send-otp', undefined, { email: 'nobody-else@example.com', type: 'email_verification' });
    const b = await call('POST', '/api/auth/send-otp', undefined, { email: verified.email, type: 'email_verification' });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.deepEqual(a.json, b.json);
  });
});

// ─── L-03: generic 403 ───────────────────────────────────────────────────────

describe('L-03 — role 403s do not list the required roles', () => {
  test('an operator calling an admin route gets the generic FORBIDDEN body', async () => {
    const op = await mkUser('operator');
    const r = await call('GET', '/api/admin/users', op);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'FORBIDDEN');
    assert.equal(r.json.requiredRoles, undefined);
    assert.equal(r.json.currentRole, undefined);
  });
});

// ─── L-02: sockets of inactive users ─────────────────────────────────────────

describe('L-02 — socket handshake checks the account', () => {
  const runAuth = async (found: unknown, opts: { throws?: boolean } = {}) => {
    const original = (User as Loose).findOne;
    (User as Loose).findOne = () => ({
      select: () => ({ lean: async () => { if (opts.throws) throw new Error('db down'); return found; } }),
    });
    const id = new mongoose.Types.ObjectId().toString();
    const joined: string[] = [];
    const socket = { handshake: { auth: { token: signAccessToken(id) } }, data: {} as { userId?: string }, join: (room: string) => { joined.push(room); } };
    let error: Error | undefined;
    try {
      await socketAuth(socket, (err?: Error) => { error = err; });
    } finally {
      (User as Loose).findOne = original;
    }
    return { error, socket, joined, id };
  };

  test('an active user is accepted and joins the per-user room', async () => {
    const r = await runAuth({ isActive: true });
    assert.equal(r.error, undefined);
    assert.equal(r.socket.data.userId, r.id);
    assert.deepEqual(r.joined, [userSocketRoom(r.id)]);
  });

  test('a deleted user, a disabled user and a failed lookup are refused', async () => {
    assert.equal((await runAuth(null)).error?.message, 'Invalid token');
    assert.equal((await runAuth({ isActive: false })).error?.message, 'Account disabled');
    const failed = await runAuth(null, { throws: true });
    assert.equal(failed.error?.message, 'Authentication unavailable');
    assert.equal(failed.socket.data.userId, undefined);
  });

  test('disconnectUserSockets closes the user room and never throws', () => {
    const rooms: string[] = [];
    disconnectUserSockets({ in: (room) => ({ disconnectSockets: () => { rooms.push(room); } }) }, 'u1');
    assert.deepEqual(rooms, ['user-sockets:u1']);
    disconnectUserSockets(undefined, 'u1');
    disconnectUserSockets({ in: () => { throw new Error('adapter down'); } }, 'u1');
  });

  test('disabling and deleting a user disconnects their sockets', async () => {
    const target = await mkUser('operator');
    const off = await call('PATCH', `/api/admin/users/${target._id}/active`, admin, { isActive: false });
    assert.equal(off.status, 200);
    assert.ok(disconnected.includes(userSocketRoom(String(target._id))));

    const other = await mkUser('operator');
    const del = await call('DELETE', `/api/admin/users/${other._id}`, admin);
    assert.equal(del.status, 200);
    assert.ok(disconnected.includes(userSocketRoom(String(other._id))));
  });
});

// ─── L-04: authenticated encryption ──────────────────────────────────────────

describe('L-04 — AES-256-GCM at rest', () => {
  const legacyCbc = (plain: string) => {
    const iv = crypto.randomBytes(16);
    const c = crypto.createCipheriv('aes-256-cbc', Buffer.from(process.env.WIFI_ENCRYPTION_KEY!, 'hex'), iv);
    return `${iv.toString('hex')}:${c.update(plain, 'utf8', 'hex')}${c.final('hex')}`;
  };

  test('round trip in the versioned format, with a fresh IV each time', () => {
    const a = encrypt('wifi-pass-1');
    const b = encrypt('wifi-pass-1');
    assert.ok(a.startsWith(CIPHERTEXT_PREFIX));
    assert.ok(isCurrentCiphertext(a));
    assert.notEqual(a, b);
    assert.equal(decrypt(a), 'wifi-pass-1');
  });

  test('a tampered value, an unknown version and a malformed value are refused', () => {
    const v = encrypt('secret-value');
    const last = v.slice(-1) === '0' ? '1' : '0';
    assert.throws(() => decrypt(v.slice(0, -1) + last), /failed authentication/);
    assert.throws(() => decrypt(v.replace('gcm:v1:', 'gcm:v2:')), /Unsupported ciphertext version/);
    assert.throws(() => decrypt('gcm:v1:abc'), /Invalid ciphertext format/);
    assert.throws(() => decrypt('not-a-ciphertext'), /Invalid ciphertext format/);
  });

  test('legacy CBC values still decrypt', () => {
    const legacy = legacyCbc('old-password');
    assert.equal(isCurrentCiphertext(legacy), false);
    assert.equal(decrypt(legacy), 'old-password');
  });

  test('the start-up migration re-encrypts legacy values and leaves unreadable ones alone', async () => {
    const col = memoryCollection();
    const fake: Loose = {};
    installStubs(fake, col);
    const current = encrypt('already-new');
    const legacy = legacyCbc('needs-upgrade');
    const otherKey = (() => {
      const iv = crypto.randomBytes(16);
      const c = crypto.createCipheriv('aes-256-cbc', crypto.randomBytes(32), iv);
      return `${iv.toString('hex')}:${c.update('x', 'utf8', 'hex')}${c.final('hex')}`;
    })();
    const [d1, d2, d3] = [await seed(col, { secret: current }), await seed(col, { secret: legacy }), await seed(col, { secret: otherKey })];
    await seed(col, { name: 'no secret' });

    const [result] = await reencryptLegacyCiphertexts([{ label: 'Fake.secret', model: fake, field: 'secret' }]);
    assert.deepEqual(result, { label: 'Fake.secret', migrated: 1, failed: 1 });
    assert.equal(d1.secret, current, 'current value untouched');
    assert.ok(isCurrentCiphertext(d2.secret));
    assert.equal(decrypt(d2.secret), 'needs-upgrade');
    assert.equal(d3.secret, otherKey, 'value under another key is left as it was');

    const [again] = await reencryptLegacyCiphertexts([{ label: 'Fake.secret', model: fake, field: 'secret' }]);
    assert.equal(again.migrated, 0, 'second run is a no-op');
  });

  test('a changed key is picked up only after the cache reset', () => {
    const v = encrypt('k1');
    const saved = process.env.WIFI_ENCRYPTION_KEY;
    process.env.WIFI_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    resetEncryptionKeyCacheForTests();
    try {
      assert.throws(() => decrypt(v), /failed authentication/);
    } finally {
      process.env.WIFI_ENCRYPTION_KEY = saved;
      resetEncryptionKeyCacheForTests();
    }
    assert.equal(decrypt(v), 'k1');
  });
});

// ─── L-06: capped owner lists ────────────────────────────────────────────────

describe('L-06 — owner-scoped lists are capped and pageable', () => {
  test('ownerListParams caps the page size', () => {
    assert.deepEqual(ownerListParams({}), { page: 1, limit: OWNER_LIST_MAX_LIMIT, skip: 0 });
    assert.deepEqual(ownerListParams({ page: '3', limit: '10' }), { page: 3, limit: 10, skip: 20 });
    assert.equal(ownerListParams({ limit: '999999' }).limit, OWNER_LIST_MAX_LIMIT);
    assert.deepEqual(ownerListParams({ page: '-1', limit: 'abc' }), { page: 1, limit: OWNER_LIST_MAX_LIMIT, skip: 0 });
    const headers: Record<string, string> = {};
    setListHeaders({ setHeader: (k: string, v: string) => { headers[k] = v; } }, 42, 2, 10);
    assert.deepEqual(headers, { 'X-Total-Count': '42', 'X-Page': '2', 'X-Limit': '10' });
  });

  test('GET /api/devices still returns an array, with the totals in headers', async () => {
    const owner = admin;
    for (let i = 0; i < 3; i++) await seed(devices, { name: `dev-${i}`, owner: owner._id });
    await seed(devices, { name: 'someone-else', owner: new mongoose.Types.ObjectId() });
    const r = await call('GET', '/api/devices?page=1&limit=2', owner);
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json));
    assert.equal(r.json.length, 2);
    assert.equal(r.headers.get('x-total-count'), '3');
    assert.equal(r.headers.get('x-page'), '1');
    assert.equal(r.headers.get('x-limit'), '2');
  });
});

// ─── L-07: duplicate indexes ─────────────────────────────────────────────────

describe('L-07 — no duplicate schema indexes', () => {
  for (const model of [Role, TTNApplication, DeviceCommand, ValveCommand] as Loose[]) {
    test(`${model.modelName} declares each index once`, () => {
      const specs = model.schema.indexes().map(([fields]: [Record<string, unknown>]) => JSON.stringify(fields));
      assert.deepEqual(specs, [...new Set(specs)], `duplicate index on ${model.modelName}: ${specs.join(' ')}`);
    });
  }
});

// ─── L-08: HTTPS redirect host ───────────────────────────────────────────────

describe('L-08 — HTTPS redirect never follows an arbitrary Host', () => {
  test('redirectHost with and without CANONICAL_HOSTS', () => {
    const env = { CANONICAL_HOSTS: 'api.spaceautotech.com, api2.spaceautotech.com' } as NodeJS.ProcessEnv;
    assert.deepEqual(canonicalHosts(env), ['api.spaceautotech.com', 'api2.spaceautotech.com']);
    assert.equal(redirectHost('API2.spaceautotech.com', env), 'api2.spaceautotech.com');
    assert.equal(redirectHost('evil.example.com', env), 'api.spaceautotech.com');
    assert.equal(redirectHost('api.spaceautotech.com:8443', {} as NodeJS.ProcessEnv), 'api.spaceautotech.com:8443');
    for (const bad of ['evil.com/path', 'a b', 'x@evil.com', '', undefined, 'evil.com\r\nSet-Cookie: x']) {
      assert.equal(redirectHost(bad, {} as NodeJS.ProcessEnv), null, String(bad));
    }
  });

  test('forceHttps redirects to an allowed host or answers 400', () => {
    const run = (host: string | undefined, env: NodeJS.ProcessEnv) => {
      const out: { status?: number; location?: string; next?: boolean } = {};
      const req: Loose = { header: (n: string) => (n === 'x-forwarded-proto' ? 'http' : undefined), headers: { host }, originalUrl: '/api/health' };
      const res: Loose = {
        redirect: (s: number, l: string) => { out.status = s; out.location = l; },
        status: (s: number) => { out.status = s; return { json: () => undefined }; },
      };
      forceHttps(true, env)(req, res, () => { out.next = true; });
      return out;
    };
    assert.deepEqual(run('evil.example.com', { CANONICAL_HOSTS: 'api.spaceautotech.com' } as NodeJS.ProcessEnv),
      { status: 301, location: 'https://api.spaceautotech.com/api/health' });
    assert.equal(run('bad host', {} as NodeJS.ProcessEnv).status, 400);
  });
});

// ─── L-09: retention specs ───────────────────────────────────────────────────

describe('L-09 — command collections have retention', () => {
  test('valve and device command specs, defaults and TTL indexes', () => {
    assert.equal(RETENTION.valveCommand.envVar, 'VALVE_COMMAND_RETENTION_DAYS');
    assert.equal(ttlSeconds(RETENTION.valveCommand, {} as NodeJS.ProcessEnv), 180 * 86400);
    assert.equal(ttlSeconds(RETENTION.deviceCommand, {} as NodeJS.ProcessEnv), 30 * 86400);
    assert.equal(ttlSeconds(RETENTION.valveCommand, { VALVE_COMMAND_RETENTION_DAYS: '0' } as NodeJS.ProcessEnv), null);
    assert.equal(ttlSeconds(RETENTION.groundTelemetry, {} as NodeJS.ProcessEnv), null, 'historian stays permanent by default');
    for (const [model, spec] of [[ValveCommand, RETENTION.valveCommand], [DeviceCommand, RETENTION.deviceCommand]] as const) {
      const ttl = (model as Loose).schema.indexes().find(([, o]: [unknown, Loose]) => o?.name === spec.indexName);
      assert.ok(ttl, `${spec.label} TTL index declared`);
      assert.deepEqual(ttl[0], { createdAt: 1 });
      assert.ok(Number(ttl[1].expireAfterSeconds) > 0);
    }
  });
});

// ─── L-11: dependency hygiene ────────────────────────────────────────────────

describe('L-11 — unused dependencies are gone', () => {
  test('backend package.json has no uuid / net packages and no source imports them', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const name of ['uuid', '@types/uuid', 'net']) assert.equal(all[name], undefined, name);
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []);
    for (const file of walk(path.join(__dirname, '..'))) {
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /from ['"]uuid['"]|require\(['"]uuid['"]\)/, path.relative(__dirname, file));
    }
  });
});

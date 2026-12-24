/**
 * Security Phase 1 — H2 (audit trail with sanitized before/after), H3 (valve automation refused),
 * H4 (CORS allowlist), M1 (socket device-status ownership), M2 (crypto pair codes), M3 (auth rate
 * limits), M4 (hashed device API keys with legacy upgrade). Real routes/handlers over HTTP where
 * practical; models are in-memory; no broker, TTN or database is contacted.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
process.env.WIFI_ENCRYPTION_KEY = process.env.WIFI_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

import authRoutes from '../routes/authRoutes';
import adminRoutes from '../routes/adminRoutes';
import valveRoutes from '../routes/valveRoutes';
import deviceRoutes, { deviceRegistrationRouter } from '../routes/deviceRoutes';
import ttnRoutes from '../routes/ttnRoutes';
import wifiRoutes from '../routes/wifiRoutes';
import { User } from '../models/User';
import { Device } from '../models/Device';
import { DeviceCommand } from '../models/DeviceCommand';
import { Valve } from '../models/Valve';
import { ValveCommand } from '../models/ValveCommand';
import { Manifold } from '../models/Manifold';
import { TTNDevice } from '../models/TTNDevice';
import { TTNApplication } from '../models/TTNApplication';
import { TTNDownlink } from '../models/TTNDownlink';
import { WiFiConfig } from '../models/WiFiConfig';
import { SystemConfig } from '../models/SystemConfig';
import { ActivityLog } from '../models/ActivityLog';
import { signAccessToken } from '../utils/tokens';
import { REDACTED, sanitizeForAudit } from '../utils/auditSanitize';
import { logActivity } from '../utils/logActivity';
import { createCorsOriginCheck, corsAllowlist } from '../utils/corsPolicy';
import { rateLimitMax } from '../middleware/rateLimiter';
import { ownedDeviceStatus, registerResourceSocketHandlers } from '../sockets/resourceSocket';
import { newPairCode, PAIR_CODE_ALPHABET, PAIR_CODE_LENGTH } from '../controllers/deviceController';
import { generateApiKey, hashApiKey, isHashedApiKey, verifyApiKey } from '../utils/apiKeys';
import { verifyDeviceLogin } from '../services/mqttBrokerPolicy';
import { TTNService } from '../services/ttnService';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const users = memoryCollection();
const devices = memoryCollection();
const valves = memoryCollection();
const valveCommands = memoryCollection();
const manifolds = memoryCollection();
const ttnDevices = memoryCollection();
const ttnApps = memoryCollection();
const wifi = memoryCollection([['apiKey']]);
const sysConfigs = memoryCollection();
const logs = memoryCollection();
const deviceCommands = memoryCollection([['commandId']]);
const restores: Array<() => void> = [];
const published: string[] = [];
let server: http.Server;
let base = '';
const savedConsole = { log: console.log, warn: console.warn, error: console.error };

const withDocMethods = (doc: any) => Object.assign(doc, { save: async () => doc, toObject: () => ({ ...doc }) });
const mkUser = async (role: string, extra: Record<string, unknown> = {}) => withDocMethods(await seed(users, {
  name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true,
  authProvider: 'google', permissions: ['dashboard'], subpagePermissions: [], refreshTokens: [], ...extra,
}));

async function call(method: string, path: string, user?: any, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (user) h.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('spaceiot_rt='));
  return { status: res.status, json, text, refreshCookie: cookie ? decodeURIComponent(cookie.split(';')[0].slice('spaceiot_rt='.length)) : '' };
}
const logsFor = (action: string) => logs.docs.filter((l) => l.action === action);
const noSecret = (entry: unknown, ...secrets: string[]) => {
  const text = JSON.stringify(entry);
  for (const s of secrets) assert.ok(!text.includes(s), `audit entry leaked ${s.slice(0, 6)}…`);
};

let admin: any, engineer: any;

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = (...a: unknown[]) => { if (process.env.DEBUG_P1 && k === 'error') savedConsole.error(...a); };
  restores.push(
    installStubs(User, users), installStubs(Device, devices), installStubs(Valve, valves), installStubs(ValveCommand, valveCommands),
    installStubs(Manifold, manifolds), installStubs(TTNDevice, ttnDevices), installStubs(TTNApplication, ttnApps),
    installStubs(WiFiConfig, wifi), installStubs(SystemConfig, sysConfigs), installStubs(ActivityLog, logs),
    installStubs(DeviceCommand, deviceCommands),
  );
  // Documents built with `new Model()` are saved in memory.
  const protoSaves: Array<[any, any]> = [[ValveCommand, valveCommands], [TTNDownlink, null], [WiFiConfig, wifi], [SystemConfig, sysConfigs]];
  for (const [model, col] of protoSaves) {
    const original = model.prototype.save;
    model.prototype.save = async function save(this: any) {
      if (col && !col.docs.includes(this)) col.docs.push(this);
      return this;
    };
    restores.push(() => { model.prototype.save = original; });
  }
  const origCount = (ValveCommand as any).countDocuments;
  (ValveCommand as any).countDocuments = async () => 0;
  restores.push(() => { (ValveCommand as any).countDocuments = origCount; });

  admin = await mkUser('admin');
  engineer = await mkUser('engineer');

  const app = express();
  app.use(express.json());
  app.set('mqttClient', { publish: (topic: string, _p: string, _o?: unknown, cb?: (e?: Error) => void) => { published.push(topic); cb?.(); } });
  app.use('/api/auth', authRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/valves', valveRoutes);
  app.use('/api/devices/register', deviceRegistrationRouter);   // as server.ts mounts it
  app.use('/api/devices', deviceRoutes);
  app.use('/api/ttn', ttnRoutes);
  app.use('/api/device', wifiRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.reverse().forEach((r) => r());
  Object.assign(console, savedConsole);
});

// ─── H2: sanitizer ───────────────────────────────────────────────────────────

describe('H2 — audit sanitizer', () => {
  test('secret-looking keys are redacted at any depth; operators and prototype keys dropped', () => {
    const out: any = sanitizeForAudit({
      name: 'ok', password: 'p@ss', nested: { apiKey: 'k', otp: '123456', refreshToken: 't', mqttPassword: 'm', deep: { secret: 's' } },
      $set: { owner: 'x' }, list: [{ token: 'x', label: 'L' }], when: new Date('2026-01-01T00:00:00Z'),
    });
    assert.equal(out.name, 'ok');
    assert.equal(out.password, REDACTED);
    for (const k of ['apiKey', 'otp', 'refreshToken', 'mqttPassword']) assert.equal(out.nested[k], REDACTED, k);
    assert.equal(out.nested.deep.secret, REDACTED);
    assert.equal(out.$set, undefined);
    assert.deepEqual(out.list, [{ token: REDACTED, label: 'L' }]);
    assert.equal(out.when, '2026-01-01T00:00:00.000Z');
  });

  test('logActivity stores sanitized before/after and supports unauthenticated actors', async () => {
    await logActivity({ email: 'nobody@example.com' }, 'TEST_EVENT', 'test', 't', 'id1', { password: 'x' }, { before: { role: 'operator', apiKey: 'a' }, after: { role: 'engineer' } });
    const e = logsFor('TEST_EVENT')[0];
    assert.equal(e.user, undefined);
    assert.equal(e.userName, 'Unauthenticated');
    assert.deepEqual(e.before, { role: 'operator', apiKey: REDACTED });
    assert.deepEqual(e.after, { role: 'engineer' });
    assert.equal(e.details.password, REDACTED);
  });
});

// ─── H2: login / logout ──────────────────────────────────────────────────────

describe('H2 — authentication audit', () => {
  let local: any;
  before(async () => {
    local = await mkUser('operator', { authProvider: 'local', isEmailVerified: true, email: 'local-user@example.com', loginAttempts: 0 });
    local.comparePassword = async (p: string) => p === 'Correct-Horse-9';
    local.isLocked = () => !!(local.lockUntil && local.lockUntil > new Date());
  });

  test('unknown email, wrong password and success are each audited — never the password', async () => {
    const r1 = await call('POST', '/api/auth/login', undefined, { email: 'ghost@example.com', password: 'Wrong-Pass-1' });
    assert.equal(r1.status, 401);
    const r2 = await call('POST', '/api/auth/login', undefined, { email: local.email, password: 'Wrong-Pass-1' });
    assert.equal(r2.status, 401);
    const r3 = await call('POST', '/api/auth/login', undefined, { email: local.email, password: 'Correct-Horse-9' });
    assert.equal(r3.status, 200);

    const failed = logsFor('LOGIN_FAILED');
    assert.ok(failed.some((l) => l.details?.reason === 'unknown_email' && l.userEmail === 'ghost@example.com' && l.user === undefined));
    assert.ok(failed.some((l) => l.details?.reason === 'bad_password' && String(l.user) === String(local._id)));
    const ok = logsFor('LOGIN_SUCCESS').find((l) => String(l.user) === String(local._id));
    assert.ok(ok);
    assert.equal(ok.details.method, 'password');
    noSecret([...failed, ok], 'Wrong-Pass-1', 'Correct-Horse-9', r3.json.token, r3.refreshCookie);
    assert.ok(r3.refreshCookie, 'refresh token issued in the httpOnly cookie');
  });

  test('logout is audited', async () => {
    const r = await call('POST', '/api/auth/logout', local, {});
    assert.equal(r.status, 200);
    assert.ok(logsFor('LOGOUT').some((l) => String(l.user) === String(local._id)));
  });
});

// ─── H2: admin actions ───────────────────────────────────────────────────────

describe('H2 — admin actions with before/after', () => {
  test('role change records the old and new role; enable/disable and delete are audited', async () => {
    const target = await mkUser('operator');
    const r = await call('PATCH', `/api/admin/users/${target._id}/role`, admin, { role: 'supervisor' });
    assert.equal(r.status, 200, r.text);
    const e = logsFor('UPDATE_USER_ROLE').find((l) => l.targetId === String(target._id));
    assert.equal(e.before.role, 'operator');
    assert.equal(e.after.role, 'supervisor');
    assert.equal(String(e.user), String(admin._id));

    assert.equal((await call('PATCH', `/api/admin/users/${target._id}/active`, admin, { isActive: false })).status, 200);
    const d = logsFor('DISABLE_USER').find((l) => l.targetId === String(target._id));
    assert.deepEqual([d.before.isActive, d.after.isActive], [true, false]);

    const del = await call('DELETE', `/api/admin/users/${target._id}`, admin);
    assert.equal(del.status, 200, del.text);
    assert.ok(logsFor('DELETE_USER').some((l) => l.targetId === String(target._id) && l.before?.role === 'supervisor'));
  });

  test('system configuration changes are audited with before/after', async () => {
    const superAdmin = await mkUser('super_admin');
    const r = await call('PATCH', '/api/admin/config', superAdmin, { mode: 'single' });
    assert.equal(r.status, 200, r.text);
    const e = logsFor('UPDATE_SYSTEM_CONFIG').at(-1);
    assert.equal(e.after.mode, 'single');
    assert.equal(e.module, 'system');
  });
});

// ─── H2 + H3: valves ─────────────────────────────────────────────────────────

describe('H2/H3 — valves: commands audited, automation refused', () => {
  let valve: any, manifold: any;
  before(async () => {
    manifold = withDocMethods(await seed(manifolds, { manifoldId: 'MAN-A', name: 'Manifold A', owner: engineer._id }));
    valve = withDocMethods(await seed(valves, {
      manifoldId: manifold._id, valveNumber: 1, name: 'Valve 1', schedules: [{ scheduleId: 'old-1', action: 'ON', enabled: true }],
      operationalData: { mode: 'MANUAL', currentStatus: 'OFF', cycleCount: 0, autoOffDurationSec: 0 }, alarmConfig: {},
    }));
    // sendValveCommand populates manifoldId — return the valve with the manifold attached.
    const origFindById = (Valve as any).findById;
    (Valve as any).findById = (id: any) => {
      const doc = valves.docs.find((d) => String(d._id) === String(id)) ?? null;
      const p: any = Promise.resolve(doc);
      p.populate = () => Promise.resolve(doc);
      return p;
    };
    restores.push(() => { (Valve as any).findById = origFindById; });
  });

  test('valve command is published and audited with before/after status', async () => {
    const r = await call('POST', `/api/valves/${valve._id}/command`, engineer, { action: 'ON' });
    assert.equal(r.status, 200, r.text);
    assert.ok(published.includes('manifolds/MAN-A/command'));
    const e = logsFor('VALVE_COMMAND_SENT').find((l) => l.targetId === String(valve._id));
    assert.equal(e.details.command, 'ON');
    // SCADA-02: sending records the request; currentStatus waits for the device's report.
    assert.equal(e.before['operationalData.requestedStatus'], undefined);
    assert.equal(e.after['operationalData.requestedStatus'], 'ON');
    assert.equal(valve.operationalData.currentStatus, 'OFF');
  });

  test('H3: creating/editing schedules and switching to AUTO are refused (409) and audited', async () => {
    const c = await call('POST', `/api/valves/${valve._id}/schedules`, engineer, { action: 'ON', cronExpression: '0 6 * * *' });
    assert.equal(c.status, 409);
    assert.equal(c.json.code, 'AUTOMATION_NOT_ENABLED');
    assert.equal((await call('PUT', `/api/valves/${valve._id}/schedules/old-1`, engineer, { enabled: true })).status, 409);
    assert.equal((await call('PATCH', `/api/valves/${valve._id}/mode`, engineer, { mode: 'AUTO' })).status, 409);
    assert.equal(valve.operationalData.mode, 'MANUAL');
    assert.equal(valve.schedules.length, 1, 'nothing stored');
    assert.equal(logsFor('VALVE_AUTOMATION_BLOCKED').length, 3);
  });

  test('H3: MANUAL mode and deleting old schedules still work (and are audited)', async () => {
    assert.equal((await call('PATCH', `/api/valves/${valve._id}/mode`, engineer, { mode: 'MANUAL' })).status, 200);
    assert.ok(logsFor('VALVE_MODE_CHANGED').some((l) => l.after?.['operationalData.mode'] === 'MANUAL'));
    const d = await call('DELETE', `/api/valves/${valve._id}/schedules/old-1`, engineer);
    assert.equal(d.status, 200, d.text);
    assert.equal(valve.schedules.length, 0);
    assert.ok(logsFor('VALVE_SCHEDULE_DELETED').some((l) => l.before?.scheduleId === 'old-1'));
  });

  test('timer and alarm-config changes are audited with before/after', async () => {
    assert.equal((await call('PATCH', `/api/valves/${valve._id}/timer`, engineer, { autoOffDurationSec: 120 })).status, 200);
    const t = logsFor('VALVE_TIMER_CHANGED').at(-1);
    assert.equal(t.after['operationalData.autoOffDurationSec'], 120);
    assert.equal((await call('PATCH', `/api/valves/${valve._id}/alarm-config`, engineer, { enabled: true })).status, 200);
    assert.ok(logsFor('VALVE_ALARM_CONFIG_CHANGED').at(-1).after.alarmConfig.enabled);
  });
});

// ─── H2: relay control + TTN downlink ────────────────────────────────────────

describe('H2 — relay control and TTN downlinks are audited', () => {
  test('POST /api/devices/:id/control', async () => {
    const dev = withDocMethods(await seed(devices, { name: 'Relay', type: 'switch', mqttTopic: 'devices/r1', owner: engineer._id }));
    assert.equal((await call('POST', `/api/devices/${dev._id}/control`, engineer, { relay: 2, state: true })).status, 202);
    const e = logsFor('DEVICE_CONTROL_SENT').find((l) => l.targetId === String(dev._id));
    assert.deepEqual(e.details.payload, { relay: 2, state: true });
  });

  test('TTN downlink success and failure; the application API key is never logged', async () => {
    await seed(ttnDevices, { deviceId: 'node-1', applicationId: 'app-1', owner: engineer._id });
    const app = await seed(ttnApps, { applicationId: 'app-1', ttnRegion: 'eu1', owner: engineer._id });
    (app as any).getApiKey = () => 'NNSXS.SECRET-TTN-KEY';
    // Each request builds its own TTN client (SEC-03), so the class method is stubbed.
    const orig = { send: TTNService.prototype.sendDownlink };
    let fail = false;
    (TTNService.prototype as any).sendDownlink = async () => { if (fail) throw new Error('ttn down'); };
    // TTNApplication.findOne(...).select('+apiKeyEncrypted') returns the doc via the stub's select().
    try {
      const ok = await call('POST', '/api/ttn/applications/app-1/devices/node-1/downlink', engineer, { fPort: 2, payload: 'AQ==' });
      assert.equal(ok.status, 200, ok.text);
      fail = true;
      await call('POST', '/api/ttn/applications/app-1/devices/node-1/downlink', engineer, { fPort: 2, payload: 'AA==' });
    } finally {
      (TTNService.prototype as any).sendDownlink = orig.send;
    }
    const sent = logsFor('TTN_DOWNLINK_SENT')[0];
    assert.equal(sent.details.fPort, 2);
    assert.equal(sent.details.payload, 'AQ==');
    assert.equal(logsFor('TTN_DOWNLINK_FAILED').length, 1);
    noSecret(logs.docs, 'NNSXS.SECRET-TTN-KEY');
  });
});

// ─── H4 / M3 ─────────────────────────────────────────────────────────────────

describe('H4 — CORS allowlist (no wildcards)', () => {
  const check = (env: NodeJS.ProcessEnv, prod: boolean, origin?: string) =>
    new Promise<boolean>((resolve) => createCorsOriginCheck(env, prod)(origin, (err, allow) => resolve(!err && allow === true)));

  test('arbitrary *.vercel.app origins are rejected in production and development', async () => {
    for (const prod of [true, false]) {
      assert.equal(await check({}, prod, 'https://evil-site.vercel.app'), false, `prod=${prod}`);
      assert.equal(await check({ FRONTEND_URL: 'https://iot.spaceautotech.com' }, prod, 'https://space-iot-app.vercel.app'), false);
    }
  });

  test('only configured origins pass: production domain, FRONTEND_URL, CORS_ORIGIN list (exact)', async () => {
    const env = { FRONTEND_URL: 'https://app.example.com/', CORS_ORIGIN: 'https://preview-123.vercel.app, https://ops.example.com' };
    assert.equal(await check(env, true, 'https://iot.spaceautotech.com'), true);
    assert.equal(await check(env, true, 'https://app.example.com'), true);
    assert.equal(await check(env, true, 'https://preview-123.vercel.app'), true);
    assert.equal(await check(env, true, 'https://ops.example.com'), true);
    assert.equal(await check(env, true, 'https://ops.example.com.attacker.io'), false);
    assert.equal(await check(env, true, 'http://localhost:4000'), false, 'no localhost in production');
    assert.equal(await check(env, true, undefined), false, 'production requires an Origin header');
    assert.equal(await check(env, false, 'http://localhost:4000'), true);
    assert.equal(await check(env, false, 'http://192.168.1.20:4000'), true);
    assert.equal(await check(env, false, undefined), true);
    assert.ok(!corsAllowlist({ CORS_ORIGIN: 'javascript:alert(1), *, https://*.vercel.app' }, true).some((o) => o.includes('*') || o.startsWith('javascript')));
  });
});

describe('M3 — auth rate limits', () => {
  test('production defaults are strict; env overrides; junk falls back', () => {
    assert.equal(rateLimitMax({ NODE_ENV: 'production' }, 'AUTH_RATE_LIMIT_MAX'), 15);
    assert.equal(rateLimitMax({ NODE_ENV: 'production' }, 'REFRESH_RATE_LIMIT_MAX'), 60);
    assert.equal(rateLimitMax({ NODE_ENV: 'development' }, 'AUTH_RATE_LIMIT_MAX'), 100);
    assert.equal(rateLimitMax({ NODE_ENV: 'production', AUTH_RATE_LIMIT_MAX: '10' }, 'AUTH_RATE_LIMIT_MAX'), 10);
    for (const bad of ['0', '-5', 'abc', '1e9x']) assert.equal(rateLimitMax({ NODE_ENV: 'production', AUTH_RATE_LIMIT_MAX: bad }, 'AUTH_RATE_LIMIT_MAX'), 15, bad);
  });
});

// ─── M1 ──────────────────────────────────────────────────────────────────────

describe('M1 — requestDeviceStatus is ownership-checked', () => {
  const fakeSocket = (userId?: string) => {
    const handlers: Record<string, (...a: any[]) => void> = {};
    const emitted: Array<[string, any]> = [];
    return {
      data: { userId }, emitted, handlers,
      join: () => undefined, leave: () => undefined,
      emit: (e: string, d: any) => { emitted.push([e, d]); },
      on: (e: string, h: (...a: any[]) => void) => { handlers[e] = h; },
    };
  };

  test('owner gets the status; other users, unauthenticated sockets and junk ids get nothing', async () => {
    const owner = await mkUser('operator');
    const stranger = await mkUser('operator');
    const dev = await seed(devices, { name: 'Status dev', type: 'sensor', mqttTopic: 'devices/s', status: 'online', owner: owner._id });

    assert.deepEqual(await ownedDeviceStatus(fakeSocket(String(owner._id)), String(dev._id)), { deviceId: String(dev._id), status: 'online' });
    assert.equal(await ownedDeviceStatus(fakeSocket(String(stranger._id)), String(dev._id)), null);
    assert.equal(await ownedDeviceStatus(fakeSocket(undefined), String(dev._id)), null);
    assert.equal(await ownedDeviceStatus(fakeSocket(String(owner._id)), { $ne: null }), null);

    const s = fakeSocket(String(stranger._id));
    registerResourceSocketHandlers(s);
    s.handlers.requestDeviceStatus(String(dev._id));
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(s.emitted, [], 'nothing emitted to a non-owner');
  });
});

// ─── M2 ──────────────────────────────────────────────────────────────────────

describe('M2 — pair codes', () => {
  test('crypto-generated codes use the unambiguous alphabet and the expected length', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const c = newPairCode();
      assert.equal(c.length, PAIR_CODE_LENGTH);
      assert.ok([...c].every((ch) => PAIR_CODE_ALPHABET.includes(ch)), c);
      seen.add(c);
    }
    assert.ok(seen.size > 490, 'codes are not repeating');
  });

  test('generatePairCode no longer uses Math.random', async () => {
    const orig = Math.random;
    Math.random = () => { throw new Error('Math.random must not be used'); };
    try {
      const r = await call('POST', '/api/devices/pair/generate', engineer, {});
      assert.equal(r.status, 200);
      assert.equal(r.json.code.length, PAIR_CODE_LENGTH);
    } finally {
      Math.random = orig;
    }
  });
});

// ─── M4 ──────────────────────────────────────────────────────────────────────

describe('M4 — hashed device API keys', () => {
  test('hash format, constant-time verification, legacy detection', () => {
    const g = generateApiKey();
    assert.match(g.key, /^[0-9a-f]{64}$/);
    assert.ok(isHashedApiKey(g.stored) && !g.stored.includes(g.key));
    assert.equal(verifyApiKey(g.key, g.stored), 'hashed');
    assert.equal(verifyApiKey('wrong', g.stored), null);
    assert.equal(verifyApiKey(g.stored, g.stored), null, 'the stored hash is not itself a key');
    assert.equal(verifyApiKey('legacy-plain', 'legacy-plain'), 'legacy');
    assert.equal(verifyApiKey('', 'x'), null);
  });

  test('MQTT device login: hashed key works; legacy plaintext works once and is upgraded to the hash', async () => {
    const g = generateApiKey();
    const hashed = await seed(devices, { name: 'H', type: 'sensor', mqttTopic: 'devices/h', apiKey: g.stored, owner: engineer._id });
    assert.equal((await verifyDeviceLogin(String(hashed._id), g.key)).ok, true);
    const legacy = await seed(devices, { name: 'L', type: 'sensor', mqttTopic: 'devices/l', apiKey: 'old-plain-key-123', owner: engineer._id });
    assert.equal((await verifyDeviceLogin(String(legacy._id), 'old-plain-key-123')).ok, true);
    assert.equal(legacy.apiKey, hashApiKey('old-plain-key-123'), 'upgraded in place');
    assert.equal((await verifyDeviceLogin(String(legacy._id), 'old-plain-key-123')).ok, true, 'still works after upgrade');
  });

  test('WiFi config: key shown once, stored hashed, listed as prefix only, device auth works, rotation invalidates', async () => {
    const created = await call('POST', '/api/device/wifi', engineer, { deviceId: 'esp-wifi-1', ssid: 'Farm', password: 'wifi-pass-123' });
    assert.equal(created.status, 201, created.text);
    const key = created.json.apiKey;
    assert.match(key, /^[0-9a-f]{64}$/);
    const doc = wifi.docs.find((d) => d.deviceId === 'esp-wifi-1');
    assert.equal(doc.apiKey, hashApiKey(key), 'only the hash is stored');

    const list = await call('GET', '/api/device/wifi/list', engineer);
    assert.ok(!list.text.includes(key) && !list.text.includes(doc.apiKey));
    assert.equal(list.json.configs[0].apiKeyPrefix, key.slice(0, 8));

    const again = await call('POST', '/api/device/wifi', engineer, { deviceId: 'esp-wifi-1', ssid: 'Farm2', password: 'wifi-pass-456' });
    assert.ok(!again.text.includes(key), 'update does not re-reveal the key');

    // deviceAuth with the real key reaches the handler (anything but 401).
    assert.notEqual((await call('GET', '/api/device/esp-wifi-1/wifi', undefined, undefined, { 'X-API-Key': key })).status, 401);
    assert.equal((await call('GET', '/api/device/esp-wifi-1/wifi', undefined, undefined, { 'X-API-Key': doc.apiKey })).status, 401, 'hash is not a key');

    const rotated = await call('POST', '/api/device/wifi/esp-wifi-1/rotate-key', engineer, {});
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.json.apiKey, key);
    assert.equal((await call('GET', '/api/device/esp-wifi-1/wifi', undefined, undefined, { 'X-API-Key': key })).status, 401, 'old key revoked');
    assert.ok(logsFor('DEVICE_API_KEY_ROTATED').length >= 1);
    noSecret(logs.docs, key, rotated.json.apiKey);
    const stranger = await mkUser('engineer');
    assert.equal((await call('POST', '/api/device/wifi/esp-wifi-1/rotate-key', stranger, {})).status, 404);
  });

  test('legacy plaintext WiFi key still authenticates once and is upgraded', async () => {
    const owner = await mkUser('engineer');
    await seed(wifi, { deviceId: 'esp-legacy', ssid: 'Old', password: 'enc', apiKey: 'legacy-wifi-key-000', owner: owner._id });
    assert.notEqual((await call('GET', '/api/device/esp-legacy/wifi', undefined, undefined, { 'X-API-Key': 'legacy-wifi-key-000' })).status, 401);
    const doc = wifi.docs.find((d) => d.deviceId === 'esp-legacy');
    assert.equal(doc.apiKey, hashApiKey('legacy-wifi-key-000'));
    assert.equal(doc.apiKeyPrefix, 'legacy-w');
    assert.notEqual((await call('GET', '/api/device/esp-legacy/wifi', undefined, undefined, { 'X-API-Key': 'legacy-wifi-key-000' })).status, 401, 'works after upgrade');
  });

  test('register stores only the hash of a new device key', async () => {
    const r = await call('POST', '/api/devices/register', undefined, { mac: 'AA:BB:CC:44:44:44' });
    assert.equal(r.status, 201);
    const stored = devices.docs.find((d) => d.macAddress === 'AA:BB:CC:44:44:44');
    assert.equal(stored.apiKey, hashApiKey(r.json.apiKey));
    assert.ok(!mongoose.isValidObjectId(stored.apiKey));
  });
});

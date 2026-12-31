/**
 * Security Phase 0 — C1 (device claim takeover), C3 (credential leakage from /register),
 * C4 (control-role enforcement on valve / relay / TTN routes), H1 (device update allowlist), and the
 * C2 broker-exposure helpers. Real routers + auth middleware over HTTP; models are in-memory.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
const SHARED_USER = 'platform-shared-user';
const SHARED_PASS = 'platform-shared-password-DO-NOT-LEAK';
process.env.MQTT_USERNAME = SHARED_USER;
process.env.MQTT_PASSWORD = SHARED_PASS;

import deviceRoutes from '../routes/deviceRoutes';
import valveRoutes from '../routes/valveRoutes';
import ttnRoutes from '../routes/ttnRoutes';
import { User } from '../models/User';
import { Device } from '../models/Device';
import { DeviceCommand } from '../models/DeviceCommand';
import { Valve } from '../models/Valve';
import { Manifold } from '../models/Manifold';
import { TTNDevice } from '../models/TTNDevice';
import { TTNApplication } from '../models/TTNApplication';
import { ActivityLog } from '../models/ActivityLog';
import { signAccessToken } from '../utils/tokens';
import { brokerEndpoint, registerDevice, pairCodes, buildDeviceUpdate, normalizeMac } from '../controllers/deviceController';
import { internalBrokerHost, mqttAnonymousPolicy, mqttBindHost, verifyDeviceLogin } from '../services/mqttBrokerPolicy';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const users = memoryCollection();
const devices = memoryCollection([['macAddress']]);
const valves = memoryCollection();
const manifolds = memoryCollection();
const ttnDevices = memoryCollection();
const ttnApps = memoryCollection();
const logs = memoryCollection();
const deviceCommands = memoryCollection([['commandId']]);
const restores: Array<() => void> = [];
const published: string[] = [];
let server: http.Server;
let base = '';
const saved = { warn: console.warn, log: console.log };

const mkUser = (role: string, extra: Record<string, unknown> = {}) =>
  seed(users, { name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });

/**
 * Every equipment screen switched on, so the API page check (requirePage) lets the request through and
 * the BASE ROLE is what refuses a write: page permissions open screens, roles decide actions.
 */
const ALL_SCREENS = { permissions: ['dashboard', 'devices', 'scada', 'oms', 'reports', 'console'] };

async function call(method: string, path: string, user?: any, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
}

/** Calls the register handler directly (the router's IP rate limiter allows only 5 per 10 min). */
async function register(body: Record<string, unknown>, apiKeyHeader?: string) {
  const req: any = { body, header: (n: string) => (n.toLowerCase() === 'x-api-key' ? apiKeyHeader : undefined) };
  const out: { status: number; body: any } = { status: 200, body: undefined };
  const res: any = { status(c: number) { out.status = c; return this; }, json(b: any) { out.body = b; return this; } };
  await registerDevice(req, res);
  return out;
}

const issuePairCode = (user: any) => {
  const code = crypto.randomBytes(3).toString('hex').toUpperCase();
  pairCodes.set(code, { userId: String(user._id), expiresAt: Date.now() + 60_000 });
  return code;
};

let owner: any, attacker: any, engineer: any;
const NON_CONTROL_ROLES = ['viewer', 'operator', 'wua', 'survey', 'quality_assurance', 'executive_mechanic'];

before(async () => {
  for (const k of ['warn', 'log'] as const) console[k] = () => undefined;
  restores.push(
    installStubs(User, users), installStubs(Device, devices), installStubs(Valve, valves), installStubs(Manifold, manifolds),
    installStubs(TTNDevice, ttnDevices), installStubs(TTNApplication, ttnApps), installStubs(ActivityLog, logs),
    installStubs(DeviceCommand, deviceCommands),
  );
  owner = await mkUser('engineer');
  attacker = await mkUser('engineer');
  engineer = await mkUser('engineer');

  const app = express();
  app.use(express.json());
  app.set('mqttClient', { publish: (topic: string, _p: string, _o: unknown, cb?: (e?: Error) => void) => { published.push(topic); cb?.(); } });
  app.use('/api/devices', deviceRoutes);
  app.use('/api/valves', valveRoutes);
  app.use('/api/ttn', ttnRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.forEach((r) => r());
  Object.assign(console, saved);
});

// ─── C3 ──────────────────────────────────────────────────────────────────────

describe('C3 — POST /api/devices/register never leaks credentials', () => {
  let issuedKey = '';
  test('new device: 201 with its own apiKey once; shared MQTT_USERNAME / MQTT_PASSWORD never returned', async () => {
    const r = await register({ mac: 'aa:bb:cc:00:00:01', firmwareVersion: '1.0' });
    assert.equal(r.status, 201);
    assert.match(r.body.apiKey, /^[0-9a-f]{64}$/);
    issuedKey = r.body.apiKey;
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes(SHARED_PASS) && !text.includes(SHARED_USER), 'no shared broker credentials');
    assert.equal(r.body.mqttUser, undefined);
    assert.equal(r.body.mqttPassword, undefined);
    const stored = devices.docs.find((d) => d.macAddress === 'AA:BB:CC:00:00:01');
    assert.ok(stored, 'MAC stored in canonical form');
    assert.equal(stored.owner, undefined, 'no pair code → unowned');
  });

  test('existing MAC without proof → 409 and NO apiKey (any MAC spelling)', async () => {
    for (const mac of ['AA:BB:CC:00:00:01', 'aa-bb-cc-00-00-01', 'aabbcc000001']) {
      const r = await register({ mac });
      assert.equal(r.status, 409, mac);
      assert.equal(r.body.code, 'ALREADY_REGISTERED');
      const text = JSON.stringify(r.body);
      assert.ok(!('apiKey' in r.body) && !text.includes(SHARED_PASS), mac);
    }
    const stored = devices.docs.find((d) => d.macAddress === 'AA:BB:CC:00:00:01');
    assert.ok(!('apiKey' in (await register({ mac: 'AA:BB:CC:00:00:01' }, 'wrong-key')).body), 'wrong key: still nothing');
    assert.equal((await register({ mac: 'AA:BB:CC:00:00:01' }, stored.apiKey)).status, 409, 'the stored hash itself is not a valid key');
  });

  test('existing MAC WITH its apiKey (X-API-Key) → 200, metadata updated, key not echoed', async () => {
    const stored = devices.docs.find((d) => d.macAddress === 'AA:BB:CC:00:00:01');
    const r = await register({ mac: 'AA:BB:CC:00:00:01', firmwareVersion: '2.0', ip: '10.0.0.5' }, issuedKey);
    assert.equal(r.status, 200);
    assert.equal(String(r.body.deviceId), String(stored._id));
    assert.equal(r.body.apiKey, undefined);
    assert.equal(stored.firmwareVersion, '2.0');
  });

  test('a pair code assigns an owner on registration only to an UNOWNED device', async () => {
    const victim = await seed(devices, { name: 'Victim', type: 'sensor', mqttTopic: 'devices/v', macAddress: 'AA:BB:CC:00:00:02', apiKey: 'victim-key', owner: owner._id });
    const r = await register({ mac: 'AA:BB:CC:00:00:02', pairCode: issuePairCode(attacker) }, 'victim-key');
    assert.equal(r.status, 200);
    assert.equal(String(victim.owner), String(owner._id), 'owner unchanged');
  });

  test('broker endpoint: a bare host name plus the port, as the firmware needs', () => {
    const ep = (env: Record<string, string>) => brokerEndpoint(env as NodeJS.ProcessEnv);
    assert.deepEqual(ep({ MQTT_BROKER_URL: 'mqtts://u:p@abc.s1.eu.hivemq.cloud:8883', MQTT_PORT: '1883' }), { mqttBroker: 'abc.s1.eu.hivemq.cloud', mqttPort: 8883 });
    assert.deepEqual(ep({ MQTT_BROKER_URL: 'mqtts://abc.example.com' }), { mqttBroker: 'abc.example.com', mqttPort: 8883 });
    assert.deepEqual(ep({ MQTT_BROKER_URL: 'abc.example.com', MQTT_PORT: '8883' }), { mqttBroker: 'abc.example.com', mqttPort: 8883 });
    assert.deepEqual(ep({ MQTT_BROKER_HOST: '192.168.1.100' }), { mqttBroker: '192.168.1.100', mqttPort: 1883 });
  });

  test('invalid MAC → 400', async () => {
    assert.equal((await register({ mac: 'not-a-mac' })).status, 400);
    assert.equal((await register({})).status, 400);
  });
});

// ─── C1 ──────────────────────────────────────────────────────────────────────

describe('C1 — POST /api/devices/claim', () => {
  test("claiming another user's device fails (409) and is audited; ownership unchanged", async () => {
    const owned = await seed(devices, { name: 'Pump A', type: 'sensor', mqttTopic: 'devices/a', macAddress: 'AA:BB:CC:00:00:10', owner: owner._id });
    const r = await call('POST', '/api/devices/claim', attacker, { mac: 'aa:bb:cc:00:00:10', pairCode: issuePairCode(attacker) });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, 'ALREADY_OWNED');
    assert.equal(String(owned.owner), String(owner._id));
    assert.ok(logs.docs.some((l) => l.action === 'DEVICE_CLAIM_REJECTED' && l.details?.reason === 'already_owned' && String(l.user) === String(attacker._id)));
  });

  test('claiming by name is no longer possible', async () => {
    await seed(devices, { name: 'Unowned By Name', type: 'sensor', mqttTopic: 'devices/n', macAddress: 'AA:BB:CC:00:00:11' });
    const r = await call('POST', '/api/devices/claim', attacker, { name: 'Unowned By Name', pairCode: issuePairCode(attacker) });
    assert.equal(r.status, 400);
    const dev = devices.docs.find((d) => d.name === 'Unowned By Name');
    assert.equal(dev.owner, undefined);
    assert.ok(logs.docs.some((l) => l.action === 'DEVICE_CLAIM_REJECTED' && l.details?.reason === 'invalid_request'));
  });

  test('an unowned device is claimed by MAC + own valid pair code; the code is single-use', async () => {
    const code = issuePairCode(owner);
    const r = await call('POST', '/api/devices/claim', owner, { mac: 'AA-BB-CC-00-00-11', pairCode: code });
    assert.equal(r.status, 200);
    const dev = devices.docs.find((d) => d.macAddress === 'AA:BB:CC:00:00:11');
    assert.equal(String(dev.owner), String(owner._id));
    assert.equal(pairCodes.has(code), false);
    assert.ok(logs.docs.some((l) => l.action === 'DEVICE_CLAIMED' && l.targetId === String(dev._id)));
  });

  test("someone else's pair code, an expired code, or an unknown MAC is refused", async () => {
    await seed(devices, { name: 'Free', type: 'sensor', mqttTopic: 'devices/f', macAddress: 'AA:BB:CC:00:00:12' });
    assert.equal((await call('POST', '/api/devices/claim', attacker, { mac: 'AA:BB:CC:00:00:12', pairCode: issuePairCode(owner) })).status, 403);
    pairCodes.set('EXPIRD', { userId: String(attacker._id), expiresAt: Date.now() - 1 });
    assert.equal((await call('POST', '/api/devices/claim', attacker, { mac: 'AA:BB:CC:00:00:12', pairCode: 'EXPIRD' })).status, 400);
    assert.equal((await call('POST', '/api/devices/claim', attacker, { mac: 'AA:BB:CC:99:99:99', pairCode: issuePairCode(attacker) })).status, 404);
    assert.equal(devices.docs.find((d) => d.macAddress === 'AA:BB:CC:00:00:12').owner, undefined);
  });
});

// ─── H1 ──────────────────────────────────────────────────────────────────────

describe('H1 — PUT /api/devices/:id allowlist', () => {
  test('owner, apiKey, macAddress, mqttTopic and operators are ignored; name/type still editable', async () => {
    const dev = await seed(devices, { name: 'Relay Box', type: 'switch', mqttTopic: 'devices/rb', macAddress: 'AA:BB:CC:00:00:20', apiKey: 'orig-key', owner: owner._id });
    const r = await call('PUT', `/api/devices/${dev._id}`, owner, {
      name: 'Relay Box 2', type: 'sensor',
      owner: String(attacker._id), apiKey: 'attacker-key', macAddress: 'FF:FF:FF:FF:FF:FF', mqttTopic: 'devices/victim', status: 'online',
      $set: { owner: String(attacker._id) },
    });
    assert.equal(r.status, 200);
    assert.equal(dev.name, 'Relay Box 2');
    assert.equal(dev.type, 'sensor');
    assert.equal(String(dev.owner), String(owner._id));
    assert.equal(dev.apiKey, 'orig-key');
    assert.equal(dev.macAddress, 'AA:BB:CC:00:00:20');
    assert.equal(dev.mqttTopic, 'devices/rb');
  });

  test('invalid values are rejected; another user cannot edit', async () => {
    const dev = devices.docs.find((d) => d.macAddress === 'AA:BB:CC:00:00:20');
    assert.equal((await call('PUT', `/api/devices/${dev._id}`, owner, { type: 'bomb' })).status, 400);
    assert.equal((await call('PUT', `/api/devices/${dev._id}`, owner, { settings: { $where: 1 } })).status, 400);
    assert.equal((await call('PUT', `/api/devices/${dev._id}`, attacker, { name: 'mine' })).status, 404);
    assert.deepEqual(buildDeviceUpdate({ owner: 'x', apiKey: 'y' }), { $set: {} });
  });
});

// ─── C4 ──────────────────────────────────────────────────────────────────────

describe('C4 — control roles on valve, relay and TTN downlink routes', () => {
  const valveId = new mongoose.Types.ObjectId().toString();
  const guarded: Array<[string, string, unknown]> = [
    ['POST', `/api/valves/${valveId}/command`, { action: 'ON' }],
    ['PATCH', `/api/valves/${valveId}/mode`, { mode: 'AUTO' }],
    ['PATCH', `/api/valves/${valveId}/alarm-config`, {}],
    ['PATCH', `/api/valves/${valveId}/timer`, {}],
    ['POST', `/api/valves/${valveId}/schedules`, {}],
    ['PUT', `/api/valves/${valveId}/schedules/s1`, {}],
    ['DELETE', `/api/valves/${valveId}/schedules/s1`, undefined],
    ['POST', '/api/ttn/applications/app1/devices/dev1/downlink', { payload: 'AQ==' }],
  ];

  test('every non-control role (incl. viewer, operator) gets 403 on every guarded route, and it is audited', async () => {
    for (const role of NON_CONTROL_ROLES) {
      const u = await mkUser(role, ALL_SCREENS);
      for (const [method, path, body] of guarded) {
        const r = await call(method, path, u, body);
        assert.equal(r.status, 403, `${role} ${method} ${path}`);
        assert.equal(r.json.code, 'FORBIDDEN');
      }
    }
    assert.ok(logs.docs.some((l) => l.action === 'CONTROL_ACCESS_DENIED' && l.module === 'valves'));
    assert.ok(logs.docs.some((l) => l.action === 'CONTROL_ACCESS_DENIED' && l.module === 'ttn'));
  });

  test('relay control: a viewer who OWNS the device is still refused; nothing is published', async () => {
    const viewer = await mkUser('viewer', ALL_SCREENS);
    const dev = await seed(devices, { name: 'Viewer relay', type: 'switch', mqttTopic: 'devices/vr', owner: viewer._id });
    const before = published.length;
    const r = await call('POST', `/api/devices/${dev._id}/control`, viewer, { relay: 1, state: true });
    assert.equal(r.status, 403);
    assert.equal(published.length, before);
  });

  test('control roles pass the guard: relay command is published; valve/TTN handlers are reached', async () => {
    const dev = await seed(devices, { name: 'Eng relay', type: 'switch', mqttTopic: 'devices/er', owner: engineer._id });
    (dev as any).save = async () => dev;
    const r = await call('POST', `/api/devices/${dev._id}/control`, engineer, { relay: 1, state: true });
    assert.equal(r.status, 202, 'accepted; the device ACK closes the command (H-02)');
    assert.ok(published.includes(`devices/${dev._id}/control`), 'strict devices/{_id}/control topic, not the legacy mqttTopic');
    // Valve: invalid action → handler validation (400), i.e. the role guard let it through.
    assert.equal((await call('POST', `/api/valves/${valveId}/command`, engineer, { action: 'BAD' })).status, 400);
    // TTN: handler runs and reports the unknown device (404), not 403.
    assert.equal((await call('POST', '/api/ttn/applications/app1/devices/dev1/downlink', engineer, { payload: 'AQ==' })).status, 404);
    for (const role of ['supervisor', 'admin', 'super_admin', 'ews', 'ows']) {
      const u = await mkUser(role);
      assert.equal((await call('POST', `/api/valves/${valveId}/command`, u, { action: 'BAD' })).status, 400, role);
    }
  });

  test('unauthenticated → 401', async () => {
    assert.equal((await call('POST', `/api/valves/${valveId}/command`, undefined, { action: 'ON' })).status, 401);
  });
});

// ─── C2 helpers ──────────────────────────────────────────────────────────────

describe('C2 — broker exposure and device login', () => {
  test('bind host defaults to 127.0.0.1; explicit MQTT_BIND_HOST is honoured; junk falls back', () => {
    assert.equal(mqttBindHost({}), '127.0.0.1');
    assert.equal(mqttBindHost({ MQTT_BIND_HOST: '0.0.0.0' }), '0.0.0.0');
    assert.equal(mqttBindHost({ MQTT_BIND_HOST: '192.168.1.20' }), '192.168.1.20');
    assert.equal(mqttBindHost({ MQTT_BIND_HOST: 'bad host; rm -rf' }), '127.0.0.1');
    assert.equal(internalBrokerHost('0.0.0.0'), '127.0.0.1');
    assert.equal(internalBrokerHost('127.0.0.1'), '127.0.0.1');
  });

  test('anonymous policy: deny unless MQTT_ALLOW_ANONYMOUS_TELEMETRY is exactly "true"', () => {
    assert.equal(mqttAnonymousPolicy({}), 'deny');
    for (const v of ['TRUE', '1', 'yes', ' true']) assert.equal(mqttAnonymousPolicy({ MQTT_ALLOW_ANONYMOUS_TELEMETRY: v }), 'deny', v);
    assert.equal(mqttAnonymousPolicy({ MQTT_ALLOW_ANONYMOUS_TELEMETRY: 'true' }), 'telemetry-only');
  });

  test('device login: deviceId + its apiKey; returns linked manifolds; wrong key / unknown id refused', async () => {
    const dev = await seed(devices, { name: 'Manifold ESP', type: 'sensor', mqttTopic: 'devices/m', macAddress: 'AA:BB:CC:00:00:30', apiKey: 'device-key-123', owner: owner._id });
    await seed(manifolds, { manifoldId: 'MAN-7', esp32DeviceId: dev._id, owner: owner._id });
    assert.deepEqual(await verifyDeviceLogin(String(dev._id), 'device-key-123'), { ok: true, manifoldIds: ['MAN-7'] });
    assert.deepEqual(await verifyDeviceLogin(String(dev._id), 'wrong'), { ok: false });
    assert.deepEqual(await verifyDeviceLogin(new mongoose.Types.ObjectId().toString(), 'device-key-123'), { ok: false });
    assert.deepEqual(await verifyDeviceLogin('not-an-id', 'x'), { ok: false });
  });

  test('MAC normalisation', () => {
    assert.equal(normalizeMac('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
    assert.equal(normalizeMac('AABBCCDDEEFF'), 'AA:BB:CC:DD:EE:FF');
    for (const bad of ['', 'AA:BB', 'GG:BB:CC:DD:EE:FF', 42, null]) assert.equal(normalizeMac(bad), null);
  });
});

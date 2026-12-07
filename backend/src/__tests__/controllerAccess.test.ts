/**
 * Ownership, role and credential-exposure tests through the REAL /api/controllers router
 * (auth → ownership → role → rate limit → handler) over HTTP on 127.0.0.1, plus Socket.io
 * room authorization. Models are in-memory; publishing is a recorder.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
delete process.env.CONTROLLER_COMMANDS_ENABLED;
process.env.MQTT_MODE = 'local';

import controllerRoutes from '../routes/controllerRoutes';
import { User } from '../models/User';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ActivityLog } from '../models/ActivityLog';
import { signAccessToken } from '../utils/tokens';
import { controllerService } from '../services/controllerService';
import { verifySecret } from '../services/controllerCredentials';
import { joinControllerRoom } from '../sockets/controllerSocket';
import { memoryCollection, installStubs, seed, MemoryCollection } from './helpers/memoryModel';
import { regBody, TEST_PROJECT } from './helpers/registration';

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId']]);
const commands = memoryCollection([['commandId']]);
const history = memoryCollection();
const logs = memoryCollection();
const restores: Array<() => void> = [];
const published: string[] = [];
let server: http.Server;
let base = '';

// Operators have no SCADA page by default (role preset). These tests model an operator an admin
// granted SCADA, so the ROLE (not the module permission) is what refuses writes.
const SCADA_GRANTED = { permissions: ['dashboard', 'reports', 'scada'] };
const mkUser = async (role: string, extra: Record<string, unknown> = {}) =>
  seed(users, { name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });

let owner: any, operatorOwner: any, stranger: any;
let ownedCtrl: any, operatorCtrl: any, plainDevice: any;

async function call(method: string, path: string, user?: any, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : undefined };
}

before(async () => {
  restores.push(
    installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands),
    installStubs(ControllerTelemetry, history), installStubs(ActivityLog, logs),
  );
  controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async (t) => { published.push(t); } });

  owner = await mkUser('engineer');
  operatorOwner = await mkUser('operator', SCADA_GRANTED);
  stranger = await mkUser('admin');
  const ctrl = (o: any, id: string) => seed(devices, {
    owner: o._id, name: `ctrl ${id}`, protocol: 'gsm', status: 'online', tags: [],
    controller: { controllerId: id, model: 'io-4di4do-2ai2ao', mqttPasswordHash: 'scrypt$16384$8$1$c2FsdA==$aGFzaA==', credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0, lastTelemetryAt: new Date() },
  });
  ownedCtrl = await ctrl(owner, 'c4g-1111111111111111');
  operatorCtrl = await ctrl(operatorOwner, 'c4g-2222222222222222');
  await ctrl(stranger, 'c4g-3333333333333333');
  plainDevice = await seed(devices, { owner: owner._id, name: 'plain gsm', protocol: 'gsm', status: 'offline', mqttDeviceId: 'gsm-1', tags: [] });

  const app = express();
  app.use(express.json());
  app.use('/api/controllers', controllerRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  controllerService.reset();
  restores.forEach((r) => r());
  delete process.env.MQTT_MODE;
});

beforeEach(() => { published.length = 0; });

describe('authentication & ownership', () => {
  test('no token → 401 on every route', async () => {
    for (const [m, p] of [['GET', '/api/controllers'], ['GET', `/api/controllers/${ownedCtrl._id}`], ['POST', `/api/controllers/${ownedCtrl._id}/commands`]]) {
      assert.equal((await call(m, p)).status, 401, `${m} ${p}`);
    }
  });

  test('list returns only the caller\'s controllers (not plain devices, not others\')', async () => {
    const r = await call('GET', '/api/controllers', owner);
    assert.equal(r.status, 200);
    const ids = r.json.controllers.map((c: any) => c.device._id);
    assert.deepEqual(ids, [String(ownedCtrl._id)]);
  });

  test('another user\'s controller is 404 on every route — even for an admin', async () => {
    const id = String(ownedCtrl._id); // owned by `owner`, requested by `stranger` (an admin)
    for (const [m, p, b] of [
      ['GET', `/api/controllers/${id}`, undefined],
      ['GET', `/api/controllers/${id}/commands`, undefined],
      ['GET', `/api/controllers/${id}/telemetry`, undefined],
      ['POST', `/api/controllers/${id}/commands`, { channel: 'DO1', value: 1, clientRequestId: 'abcdefgh-1' }],
      ['POST', `/api/controllers/${id}/credentials/rotate`, {}],
    ] as const) {
      const r = await call(m, p, stranger, b);
      assert.equal(r.status, 404, `${m} ${p}`);
    }
    assert.equal(published.length, 0);
  });

  test('a plain (non-controller) device and malformed IDs are 404', async () => {
    assert.equal((await call('GET', `/api/controllers/${plainDevice._id}`, owner)).status, 404);
    assert.equal((await call('GET', '/api/controllers/not-an-id', owner)).status, 404);
  });
});

describe('role-based control', () => {
  test('operator owner can VIEW but not command, provision or rotate', async () => {
    assert.equal((await call('GET', `/api/controllers/${operatorCtrl._id}`, operatorOwner)).status, 200);
    const cmd = await call('POST', `/api/controllers/${operatorCtrl._id}/commands`, operatorOwner, { channel: 'DO1', value: 1, clientRequestId: 'abcdefgh-2' });
    assert.equal(cmd.status, 403);
    assert.equal((await call('POST', '/api/controllers', operatorOwner, { name: 'x' })).status, 403);
    assert.equal((await call('POST', `/api/controllers/${operatorCtrl._id}/credentials/rotate`, operatorOwner, {})).status, 403);
    assert.equal(published.length, 0);
    assert.ok(logs.docs.some((l) => l.action === 'CONTROLLER_ACCESS_DENIED' && String(l.user) === String(operatorOwner._id)));
  });

  test('every approved control role passes the role check', async () => {
    for (const role of ['super_admin', 'admin', 'engineer', 'supervisor', 'ews', 'ows']) {
      const u = await mkUser(role, { project: TEST_PROJECT });
      const r = await call('POST', '/api/controllers', u, regBody({ name: `${role} ctrl` }));
      assert.equal(r.status, 201, role);
    }
  });
});

describe('commands through HTTP', () => {
  test('disabled by default: 503 COMMANDS_DISABLED, zero publishes, blocked event logged', async () => {
    const r = await call('POST', `/api/controllers/${ownedCtrl._id}/commands`, owner, { channel: 'DO1', value: 1, clientRequestId: 'abcdefgh-3' });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, 'COMMANDS_DISABLED');
    assert.equal(published.length, 0);
    assert.ok(logs.docs.some((l) => l.action === 'CONTROLLER_COMMAND_BLOCKED'));
  });

  test('unknown body fields are rejected (no arbitrary input reaches the service)', async () => {
    const r = await call('POST', `/api/controllers/${ownedCtrl._id}/commands`, owner, { channel: 'DO1', value: 1, clientRequestId: 'abcdefgh-4', payload: 'DO1=1;rm' });
    assert.equal(r.status, 400);
    assert.equal(published.length, 0);
  });
});

describe('credentials: never issued at registration, never stored or returned in plaintext', () => {
  test('registration (local mode) creates the record only: no password, no hash, no provisioning block', async () => {
    const u = await mkUser('engineer', { project: TEST_PROJECT });
    const r = await call('POST', '/api/controllers', u, regBody({ name: 'Pump house 1' }));
    assert.equal(r.status, 201);
    assert.equal(r.json.provisioning, undefined);
    assert.ok(!/password|credential/i.test(r.text), 'no credential material in the response');
    const id = r.json.controller.controller.controllerId;
    assert.match(id, /^c4g-[0-9a-f]{16}$/, 'MQTT identity is still system-generated');
    assert.equal(r.json.controller.status, 'provisioning');

    const stored = devices.docs.find((d) => d.controller?.controllerId === id);
    assert.equal(stored.controller.mqttPasswordHash, undefined);
    assert.equal(stored.controller.credentialsIssuedAt, undefined);
    // The broker's authenticate hook verifies against the stored hash, so it refuses this controller.
    assert.equal(await verifySecret('any-password', stored.controller.mqttPasswordHash), false);
    assert.ok(!r.text.includes(process.env.MQTT_PASSWORD ?? '__no_shared_password__'));

    const detail = await call('GET', `/api/controllers/${stored._id}`, u);
    assert.ok(!detail.text.includes('mqttPasswordHash'));
    const list = await call('GET', '/api/controllers', u);
    assert.ok(!list.text.includes('mqttPasswordHash'));
  });

  test('credentials are issued later only through rotation (one-time password, only a hash stored)', async () => {
    const u = await mkUser('engineer', { project: TEST_PROJECT });
    const created = await call('POST', '/api/controllers', u, regBody());
    const stored = devices.docs.find((d) => d.controller?.controllerId === created.json.controller.controller.controllerId);
    const r = await call('POST', `/api/controllers/${stored._id}/credentials/rotate`, u, {});
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.json.firstIssue, true);
    assert.ok(stored.controller.credentialsIssuedAt, 'first issuance records credentialsIssuedAt');
    assert.equal(stored.controller.credentialsRotatedAt, undefined);
    assert.ok(logs.docs.some((l) => l.action === 'CONTROLLER_CREDENTIALS_ISSUED'));
    assert.equal(r.json.credentials.username, stored.controller.controllerId);
    assert.ok(stored.controller.mqttPasswordHash.startsWith('scrypt$'));
    assert.ok(!JSON.stringify(stored).includes(r.json.credentials.password), 'plaintext never persisted');
    assert.ok(!JSON.stringify(logs.docs).includes(r.json.credentials.password), 'plaintext never logged');
    assert.equal(await verifySecret(r.json.credentials.password, stored.controller.mqttPasswordHash), true);

    // A second call ROTATES: the previous password stops verifying.
    const again = await call('POST', `/api/controllers/${stored._id}/credentials/rotate`, u, {});
    assert.equal(again.json.firstIssue, false);
    assert.ok(stored.controller.credentialsRotatedAt);
    assert.equal(await verifySecret(r.json.credentials.password, stored.controller.mqttPasswordHash), false);
    assert.equal(await verifySecret(again.json.credentials.password, stored.controller.mqttPasswordHash), true);
  });

  test('the controller identity cannot be chosen by the client', async () => {
    const r = await call('POST', '/api/controllers', owner, { name: 'x', controller: { controllerId: 'c4g-3333333333333333' } });
    assert.equal(r.status, 400);
  });

  test('rotation returns a new one-time password and replaces the hash', async () => {
    const before = ownedCtrl.controller.mqttPasswordHash;
    const r = await call('POST', `/api/controllers/${ownedCtrl._id}/credentials/rotate`, owner, {});
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.notEqual(ownedCtrl.controller.mqttPasswordHash, before);
    assert.equal(await verifySecret(r.json.credentials.password, ownedCtrl.controller.mqttPasswordHash), true);
  });

  test('AWS mode: certificate-based — no password issued, rotation not applicable', async () => {
    process.env.MQTT_MODE = 'aws';
    try {
      const u = await mkUser('engineer', { project: TEST_PROJECT });
      const r = await call('POST', '/api/controllers', u, regBody({ name: 'aws ctrl' }));
      assert.equal(r.status, 201);
      assert.equal(r.json.provisioning, undefined);
      const stored = devices.docs.find((d) => d.controller?.controllerId === r.json.controller.controller.controllerId);
      assert.equal(stored.controller.mqttPasswordHash, undefined);
      assert.equal((await call('POST', `/api/controllers/${stored._id}/credentials/rotate`, u, {})).status, 400);
    } finally {
      process.env.MQTT_MODE = 'local';
    }
  });
});

describe('rate limits', () => {
  test('provisioning is limited to 10 per hour per user', async () => {
    const u = await mkUser('supervisor', { project: TEST_PROJECT });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await call('POST', '/api/controllers', u, regBody({ name: `rl ${i}` }))).status);
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(201));
    assert.equal(statuses[10], 429);
    assert.ok(logs.docs.some((l) => l.action === 'CONTROLLER_RATE_LIMITED' && String(l.user) === String(u._id)));
  });

  test('commands are limited to 20 per minute per user', async () => {
    const u = await mkUser('ews');
    const d = await seed(devices, {
      owner: u._id, name: 'rl ctrl', protocol: 'gsm', status: 'online', tags: [],
      controller: { controllerId: 'c4g-4444444444444444', model: 'io-4di4do-2ai2ao', credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0 },
    });
    let last = 0;
    for (let i = 0; i < 21; i++) {
      last = (await call('POST', `/api/controllers/${d._id}/commands`, u, { channel: 'DO1', value: 1, clientRequestId: `rate-limit-${i}x` })).status;
    }
    assert.equal(last, 429);
    assert.equal(published.length, 0);
  });
});

describe('Socket.io room authorization', () => {
  const socket = (userId: unknown) => {
    const rooms: string[] = [];
    return { rooms, data: { userId: userId as string }, join: (r: string) => { rooms.push(r); }, leave: () => undefined, on: () => undefined };
  };

  test('owner joins and gets a snapshot; never triggers a publish', async () => {
    const s = socket(String(owner._id));
    const r = await joinControllerRoom(s, String(ownedCtrl._id));
    assert.equal(r.ok, true);
    assert.deepEqual(s.rooms, [`controller:${ownedCtrl._id}`]);
    assert.equal(published.length, 0);
    assert.ok(!JSON.stringify(r).includes('mqttPasswordHash'));
  });

  test('non-owner, invalid IDs and non-controller devices are refused', async () => {
    for (const [uid, did] of [
      [String(stranger._id), String(ownedCtrl._id)],
      [String(owner._id), 'nope'],
      [String(owner._id), String(plainDevice._id)],
      [String(owner._id), { $ne: null }],
      [undefined, String(ownedCtrl._id)],
    ] as const) {
      const s = socket(uid);
      const r = await joinControllerRoom(s, did);
      assert.equal(r.ok, false);
      assert.deepEqual(s.rooms, []);
    }
  });

  test('inactive or unverified users are refused even for their own controller', async () => {
    const inactive = await mkUser('engineer', { isActive: false });
    const unverified = await mkUser('engineer', { authProvider: 'local', isEmailVerified: false, createdAt: new Date() });
    for (const u of [inactive, unverified]) {
      const d = await seed(devices, {
        owner: u._id, name: 'x', protocol: 'gsm', status: 'online', tags: [],
        controller: { controllerId: `c4g-${crypto.randomBytes(8).toString('hex')}`, model: 'io-4di4do-2ai2ao', credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0 },
      });
      const s = socket(String(u._id));
      assert.equal((await joinControllerRoom(s, String(d._id))).ok, false);
      assert.deepEqual(s.rooms, []);
    }
  });
});

/**
 * Phase 1A security prerequisites (audit G8/G9):
 *  - Socket.IO resource rooms (device, network device, manifold, TTN) and manifold status are
 *    ownership-checked (sockets/resourceSocket.ts).
 *  - Valve alarm acknowledge/resolve require a control role, via the REAL valve router over HTTP.
 * In-memory models only; no database, no broker.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');

import valveRoutes from '../routes/valveRoutes';
import { User } from '../models/User';
import { Device } from '../models/Device';
import { NetworkDevice } from '../models/NetworkDevice';
import { Manifold } from '../models/Manifold';
import { Valve } from '../models/Valve';
import { TTNApplication } from '../models/TTNApplication';
import { signAccessToken } from '../utils/tokens';
import {
  registerResourceSocketHandlers, authorizeDeviceRoom, authorizeNetworkDeviceRoom, authorizeManifoldRoom,
  authorizeTTNApplicationRoom, ownedManifoldStatus, ResourceSocketLike,
} from '../sockets/resourceSocket';
import { joinControllerRoom } from '../sockets/controllerSocket';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const users = memoryCollection();
const devices = memoryCollection();
const netDevices = memoryCollection();
const manifolds = memoryCollection();
const valves = memoryCollection();
const ttnApps = memoryCollection();
const restores: Array<() => void> = [];
let server: http.Server;
let base = '';
let alice: any, bob: any, inactive: any, aliceOperator: any;
let aDevice: any, bDevice: any, aNet: any, bNet: any, aMf: any, bMf: any, aValve: any, bValve: any, aCtrl: any;

const mkUser = (name: string, role = 'engineer', extra: Record<string, unknown> = {}) =>
  seed(users, { name, email: `${name}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });

function fakeSocket(userId: unknown) {
  const handlers: Record<string, (...a: any[]) => void> = {};
  const s = {
    data: { userId: userId === undefined ? undefined : String(userId) },
    rooms: [] as string[],
    emitted: [] as Array<{ event: string; data: any }>,
    join(r: string) { this.rooms.push(r); },
    leave(r: string) { this.rooms = this.rooms.filter((x) => x !== r); },
    emit(event: string, data: unknown) { this.emitted.push({ event, data }); return true; },
    on(event: string, h: (...a: any[]) => void) { handlers[event] = h; },
    fire: async (event: string, arg: unknown) => { handlers[event]?.(arg); for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); },
  };
  return s;
}

before(async () => {
  restores.push(
    installStubs(User, users), installStubs(Device, devices), installStubs(NetworkDevice, netDevices),
    installStubs(Manifold, manifolds), installStubs(Valve, valves), installStubs(TTNApplication, ttnApps),
  );
  alice = await mkUser('alice');
  bob = await mkUser('bob');
  inactive = await mkUser('inactive', 'engineer', { isActive: false });
  // The SCADA page is on (the valve API's page check passes), so the operator ROLE is what refuses
  // alarm writes below.
  aliceOperator = await mkUser('alice-operator', 'operator', { permissions: ['dashboard', 'scada', 'reports'] });

  aDevice = await seed(devices, { name: 'A dev', owner: alice._id, mqttTopic: 'devices/a' });
  bDevice = await seed(devices, { name: 'B dev', owner: bob._id, mqttTopic: 'devices/b' });
  aNet = await seed(netDevices, { name: 'A net', owner: alice._id, protocol: 'wifi', status: 'online', tags: [] });
  bNet = await seed(netDevices, { name: 'B net', owner: bob._id, protocol: 'wifi', status: 'online', tags: [] });
  aCtrl = await seed(netDevices, { name: 'A ctrl', owner: alice._id, protocol: 'gsm', status: 'online', tags: [],
    controller: { controllerId: 'c4g-aaaaaaaaaaaa1111', model: 'io-4di4do-2ai2ao', rejectedTelemetryCount: 0 } });
  aMf = await seed(manifolds, { manifoldId: 'MF-ALICE', name: 'A mf', owner: alice._id, status: 'Active' });
  bMf = await seed(manifolds, { manifoldId: 'MF-BOB', name: 'B mf', owner: bob._id, status: 'Active' });
  await seed(ttnApps, { applicationId: 'alice-app', name: 'A app', owner: alice._id });
  await seed(ttnApps, { applicationId: 'bob-app', name: 'B app', owner: bob._id });
  const valve = async (mf: any, n: number) => {
    const v = await seed(valves, {
      manifoldId: mf._id, valveNumber: n, esp32PinNumber: 18,
      operationalData: { currentStatus: 'FAULT', mode: 'AUTO' },
      alarms: [{ alarmId: `AL-${n}`, severity: 'CRITICAL', message: 'fault', timestamp: new Date(), acknowledged: false, resolved: false }],
    });
    Object.defineProperty(v, 'save', { value: async function save(this: any) { return this; }, enumerable: false });
    return v;
  };
  aValve = await valve(aMf, 1);
  bValve = await valve(bMf, 2);

  const app = express();
  app.use(express.json());
  app.use('/api/valves', valveRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.forEach((r) => r());
});

describe('G8 — socket resource rooms are ownership-checked', () => {
  test('owners can join their own rooms (room names unchanged)', async () => {
    const s = fakeSocket(alice._id) as unknown as ResourceSocketLike;
    assert.equal(await authorizeDeviceRoom(s, String(aDevice._id)), `device_${aDevice._id}`);
    assert.equal(await authorizeNetworkDeviceRoom(s, String(aNet._id)), `netdev-${aNet._id}`);
    assert.equal(await authorizeManifoldRoom(s, 'MF-ALICE'), 'manifold-MF-ALICE');
    assert.equal(await authorizeManifoldRoom(s, String(aMf._id)), `manifold-${aMf._id}`, 'existing callers that pass the _id keep working');
    assert.equal(await authorizeTTNApplicationRoom(s, 'alice-app'), 'ttn-alice-app');
  });

  test('user A cannot join user B\'s manifold, network-device, TTN or device rooms', async () => {
    const s = fakeSocket(alice._id);
    registerResourceSocketHandlers(s as unknown as ResourceSocketLike);
    await s.fire('joinManifold', 'MF-BOB');
    await s.fire('joinManifold', String(bMf._id));
    await s.fire('joinNetworkDevice', String(bNet._id));
    await s.fire('joinTTNApplication', 'bob-app');
    await s.fire('joinDevice', String(bDevice._id));
    assert.deepEqual(s.rooms, []);
    assert.deepEqual(s.emitted, [], 'denials are silent — existence is not revealed');
  });

  test('wired handlers join authorized rooms; leave works', async () => {
    const s = fakeSocket(alice._id);
    registerResourceSocketHandlers(s as unknown as ResourceSocketLike);
    await s.fire('joinManifold', 'MF-ALICE');
    await s.fire('joinNetworkDevice', String(aNet._id));
    await s.fire('joinTTNApplication', 'alice-app');
    await s.fire('joinDevice', String(aDevice._id));
    assert.deepEqual(s.rooms.sort(), [`device_${aDevice._id}`, 'manifold-MF-ALICE', `netdev-${aNet._id}`, 'ttn-alice-app'].sort());
    await s.fire('leaveManifold', 'MF-ALICE');
    await s.fire('leaveDevice', String(aDevice._id));
    assert.ok(!s.rooms.includes('manifold-MF-ALICE') && !s.rooms.includes(`device_${aDevice._id}`));
  });

  test('user A cannot read user B\'s manifold status; own status still works', async () => {
    const s = fakeSocket(alice._id);
    registerResourceSocketHandlers(s as unknown as ResourceSocketLike);
    await s.fire('requestManifoldStatus', String(bMf._id));
    assert.deepEqual(s.emitted, []);
    assert.equal(await ownedManifoldStatus(s as unknown as ResourceSocketLike, String(bMf._id)), null);
    await s.fire('requestManifoldStatus', String(aMf._id));
    const emitted = s.emitted as unknown as Array<{ event: string; data: any }>;
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].event, 'manifoldStatus');
    assert.deepEqual(emitted[0].data.valves, [{ valveNumber: 1, status: 'FAULT', mode: 'AUTO' }]);
    assert.equal(emitted[0].data.manifoldId, 'MF-ALICE');
  });

  test('unauthenticated, inactive, unknown and malformed inputs never join', async () => {
    for (const userId of [undefined, 'not-an-id', String(new mongoose.Types.ObjectId()), String(inactive._id)]) {
      const s = fakeSocket(userId) as unknown as ResourceSocketLike;
      assert.equal(await authorizeManifoldRoom(s, 'MF-ALICE'), null, String(userId));
      assert.equal(await authorizeDeviceRoom(s, String(aDevice._id)), null);
    }
    const s = fakeSocket(alice._id) as unknown as ResourceSocketLike;
    for (const bad of [undefined, null, 42, '', 'x'.repeat(65), { $ne: null }, 'not-an-object-id']) {
      assert.equal(await authorizeNetworkDeviceRoom(s, bad), null, JSON.stringify(bad));
      assert.equal(await authorizeDeviceRoom(s, bad), null);
    }
    for (const bad of [undefined, 42, '', { $ne: null }]) {
      assert.equal(await authorizeManifoldRoom(s, bad), null);
      assert.equal(await authorizeTTNApplicationRoom(s, bad), null);
    }
  });

  test('existing controller room ownership still enforced', async () => {
    const own = fakeSocket(alice._id);
    assert.equal((await joinControllerRoom(own as any, String(aCtrl._id))).ok, true);
    const other = fakeSocket(bob._id);
    assert.equal((await joinControllerRoom(other as any, String(aCtrl._id))).ok, false);
  });
});

describe('G9 — valve alarm acknowledge/resolve require a control role', () => {
  const call = async (path: string, user?: any) => {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: user ? { Authorization: `Bearer ${signAccessToken(String(user._id))}` } : {} });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const alarm = (v: any) => valves.docs.find((d) => String(d._id) === String(v._id)).alarms[0];

  test('unauthenticated → 401', async () => {
    assert.equal((await call(`/api/valves/${aValve._id}/alarms/AL-1/acknowledge`)).status, 401);
  });

  test('operator (not a control role) cannot acknowledge or resolve, even on an owned valve', async () => {
    // aliceOperator owns nothing here; give her a valve she owns to prove the ROLE is what blocks.
    const opMf = await seed(manifolds, { manifoldId: 'MF-OP', name: 'op mf', owner: aliceOperator._id, status: 'Active' });
    const opValve = await seed(valves, { manifoldId: opMf._id, valveNumber: 9, esp32PinNumber: 19, operationalData: { currentStatus: 'FAULT' },
      alarms: [{ alarmId: 'AL-9', severity: 'CRITICAL', message: 'fault', timestamp: new Date(), acknowledged: false, resolved: false }] });
    Object.defineProperty(opValve, 'save', { value: async function save(this: any) { return this; } });
    for (const action of ['acknowledge', 'resolve']) {
      const r = await call(`/api/valves/${opValve._id}/alarms/AL-9/${action}`, aliceOperator);
      assert.equal(r.status, 403, action);
      assert.equal(r.json.error, 'FORBIDDEN');
    }
    assert.equal(opValve.alarms[0].acknowledged, false);
    assert.equal(opValve.alarms[0].resolved, false);
  });

  for (const role of ['engineer', 'admin', 'supervisor', 'ows', 'ews', 'super_admin']) {
    test(`${role} (control role) can acknowledge an alarm on an owned valve`, async () => {
      const u = await mkUser(`${role}-x`, role);
      const mf = await seed(manifolds, { manifoldId: `MF-${role}`, name: 'mf', owner: u._id, status: 'Active' });
      const v = await seed(valves, { manifoldId: mf._id, valveNumber: 3, esp32PinNumber: 21, operationalData: { currentStatus: 'FAULT' },
        alarms: [{ alarmId: 'AL-3', severity: 'WARNING', message: 'w', timestamp: new Date(), acknowledged: false, resolved: false }] });
      Object.defineProperty(v, 'save', { value: async function save(this: any) { return this; } });
      const r = await call(`/api/valves/${v._id}/alarms/AL-3/acknowledge`, u);
      assert.equal(r.status, 200, role);
      assert.equal(v.alarms[0].acknowledged, true);
    });
  }

  test('a control role still cannot acknowledge or resolve another owner\'s valve alarm (ownership unchanged)', async () => {
    for (const action of ['acknowledge', 'resolve']) {
      const r = await call(`/api/valves/${bValve._id}/alarms/AL-2/${action}`, alice);
      assert.equal(r.status, 403, action);
    }
    assert.equal(alarm(bValve).acknowledged, false);
    assert.equal(alarm(bValve).resolved, false);
  });

  test('owner with a control role: resolve behaviour unchanged (resolved + auto-acknowledged)', async () => {
    const r = await call(`/api/valves/${aValve._id}/alarms/AL-1/resolve`, alice);
    assert.equal(r.status, 200);
    assert.equal(alarm(aValve).resolved, true);
    assert.equal(alarm(aValve).acknowledged, true);
  });

  test('viewing alarms is still allowed for view-only roles on owned valves', async () => {
    const opMf = manifolds.docs.find((m) => m.manifoldId === 'MF-OP');
    const opValve = valves.docs.find((v) => String(v.manifoldId) === String(opMf._id));
    const res = await fetch(`${base}/api/valves/${opValve._id}/alarms`, { headers: { Authorization: `Bearer ${signAccessToken(String(aliceOperator._id))}` } });
    assert.equal(res.status, 200);
  });
});

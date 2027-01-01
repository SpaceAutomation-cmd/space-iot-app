/**
 * Phase 1A security prerequisites (audit G8):
 *  - Socket.IO resource rooms (device, network device, TTN) are ownership-checked
 *    (sockets/resourceSocket.ts).
 * In-memory models only; no database, no broker.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import mongoose from 'mongoose';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');

import { User } from '../models/User';
import { Device } from '../models/Device';
import { NetworkDevice } from '../models/NetworkDevice';
import { TTNApplication } from '../models/TTNApplication';
import {
  registerResourceSocketHandlers, authorizeDeviceRoom, authorizeNetworkDeviceRoom,
  authorizeTTNApplicationRoom, ResourceSocketLike,
} from '../sockets/resourceSocket';
import { joinControllerRoom } from '../sockets/controllerSocket';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const users = memoryCollection();
const devices = memoryCollection();
const netDevices = memoryCollection();
const ttnApps = memoryCollection();
const restores: Array<() => void> = [];
let alice: any, bob: any, inactive: any;
let aDevice: any, bDevice: any, aNet: any, bNet: any, aCtrl: any;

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
    installStubs(TTNApplication, ttnApps),
  );
  alice = await mkUser('alice');
  bob = await mkUser('bob');
  inactive = await mkUser('inactive', 'engineer', { isActive: false });
  aDevice = await seed(devices, { name: 'A dev', owner: alice._id, mqttTopic: 'devices/a' });
  bDevice = await seed(devices, { name: 'B dev', owner: bob._id, mqttTopic: 'devices/b' });
  aNet = await seed(netDevices, { name: 'A net', owner: alice._id, protocol: 'wifi', status: 'online', tags: [] });
  bNet = await seed(netDevices, { name: 'B net', owner: bob._id, protocol: 'wifi', status: 'online', tags: [] });
  aCtrl = await seed(netDevices, { name: 'A ctrl', owner: alice._id, protocol: 'gsm', status: 'online', tags: [],
    controller: { controllerId: 'c4g-aaaaaaaaaaaa1111', model: 'io-4di4do-2ai2ao', rejectedTelemetryCount: 0 } });
  await seed(ttnApps, { applicationId: 'alice-app', name: 'A app', owner: alice._id });
  await seed(ttnApps, { applicationId: 'bob-app', name: 'B app', owner: bob._id });
});

after(() => restores.forEach((r) => r()));

describe('G8 — socket resource rooms are ownership-checked', () => {
  test('owners can join their own rooms (room names unchanged)', async () => {
    const s = fakeSocket(alice._id) as unknown as ResourceSocketLike;
    assert.equal(await authorizeDeviceRoom(s, String(aDevice._id)), `device_${aDevice._id}`);
    assert.equal(await authorizeNetworkDeviceRoom(s, String(aNet._id)), `netdev-${aNet._id}`);
    assert.equal(await authorizeTTNApplicationRoom(s, 'alice-app'), 'ttn-alice-app');
  });

  test('user A cannot join user B\'s network-device, TTN or device rooms', async () => {
    const s = fakeSocket(alice._id);
    registerResourceSocketHandlers(s as unknown as ResourceSocketLike);
    await s.fire('joinNetworkDevice', String(bNet._id));
    await s.fire('joinTTNApplication', 'bob-app');
    await s.fire('joinDevice', String(bDevice._id));
    assert.deepEqual(s.rooms, []);
    assert.deepEqual(s.emitted, [], 'denials are silent — existence is not revealed');
  });

  test('wired handlers join authorized rooms; leave works', async () => {
    const s = fakeSocket(alice._id);
    registerResourceSocketHandlers(s as unknown as ResourceSocketLike);
    await s.fire('joinNetworkDevice', String(aNet._id));
    await s.fire('joinTTNApplication', 'alice-app');
    await s.fire('joinDevice', String(aDevice._id));
    assert.deepEqual(s.rooms.sort(), [`device_${aDevice._id}`, `netdev-${aNet._id}`, 'ttn-alice-app'].sort());
    await s.fire('leaveDevice', String(aDevice._id));
    assert.ok(!s.rooms.includes(`device_${aDevice._id}`));
  });

  test('unauthenticated, inactive, unknown and malformed inputs never join', async () => {
    for (const userId of [undefined, 'not-an-id', String(new mongoose.Types.ObjectId()), String(inactive._id)]) {
      const s = fakeSocket(userId) as unknown as ResourceSocketLike;
      assert.equal(await authorizeDeviceRoom(s, String(aDevice._id)), null);
    }
    const s = fakeSocket(alice._id) as unknown as ResourceSocketLike;
    for (const bad of [undefined, null, 42, '', 'x'.repeat(65), { $ne: null }, 'not-an-object-id']) {
      assert.equal(await authorizeNetworkDeviceRoom(s, bad), null, JSON.stringify(bad));
      assert.equal(await authorizeDeviceRoom(s, bad), null);
    }
    for (const bad of [undefined, 42, '', { $ne: null }]) {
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

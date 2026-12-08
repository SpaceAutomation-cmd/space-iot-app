/**
 * PUT /api/network-devices/:id security fix: owner / identity / credential fields can no
 * longer be changed through the generic update endpoint; legitimate edits still work.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import '../middleware/auth'; // loads the Express `req.user` type augmentation for ts-node
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ActivityLog } from '../models/ActivityLog';
import {
  buildNetworkDeviceUpdate, updateNetworkDevice, deleteNetworkDevice, updateNetworkDeviceStatus,
} from '../controllers/networkDeviceController';
import { controllerService } from '../services/controllerService';
import { memoryCollection, installStubs, seed, MemoryCollection } from './helpers/memoryModel';

const OWNER = new mongoose.Types.ObjectId();
const ATTACKER = new mongoose.Types.ObjectId();
const CID = 'c4g-5555555555555555';

let devices: MemoryCollection, commands: MemoryCollection, logs: MemoryCollection;
let restores: Array<() => void> = [];
let ctrl: any, plain: any;

function res() {
  const headers: Record<string, string> = {};
  return {
    statusCode: 200, body: undefined as any, headers,
    status(c: number) { this.statusCode = c; return this; },
    json(b: any) { this.body = b; return this; },
    set(k: string, v: string) { headers[k] = v; return this; },
  };
}
const req = (id: string, body: unknown, role = 'engineer') =>
  ({ params: { id }, body, user: { _id: OWNER, role, name: 'Owner', email: 'o@example.com' }, app: { get: () => undefined } }) as any;

beforeEach(async () => {
  devices = memoryCollection([['controller.controllerId']]);
  commands = memoryCollection();
  logs = memoryCollection();
  restores = [installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands), installStubs(ActivityLog, logs)];
  controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined });
  ctrl = await seed(devices, {
    owner: OWNER, name: 'Controller', protocol: 'gsm', status: 'online', tags: [],
    gsm: { imei: '111111111111111' },
    controller: { controllerId: CID, model: 'io-4di4do-2ai2ao', mqttPasswordHash: 'scrypt$x', credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0 },
  });
  plain = await seed(devices, { owner: OWNER, name: 'Plain', protocol: 'gsm', status: 'offline', mqttDeviceId: 'gsm-a', tags: [] });
});

afterEach(() => { controllerService.reset(); restores.forEach((r) => r()); });

describe('buildNetworkDeviceUpdate (allowlist)', () => {
  test('always-protected fields are ignored for every device', () => {
    for (const isController of [true, false]) {
      const r = buildNetworkDeviceUpdate({
        owner: ATTACKER, _id: 'x', controller: { controllerId: 'c4g-0000000000000000' },
        'controller.controllerId': 'c4g-0000000000000000', 'controller.mqttPasswordHash': 'h',
        lastSeen: new Date(), signalStrength: 99, createdAt: 1, updatedAt: 1, __v: 9, $set: { owner: ATTACKER },
      }, isController);
      assert.ok(!('error' in r));
      if (!('error' in r)) {
        assert.deepEqual(r.set, {});
        assert.ok(r.ignored.includes('owner') && r.ignored.includes('controller') && r.ignored.includes('$set'));
      }
    }
  });

  test('controllers: protocol/status/mqttDeviceId/other sections ignored; gsm metadata allowed field-by-field', () => {
    const r = buildNetworkDeviceUpdate({
      name: '  Renamed  ', description: 'd', tags: ['a'], protocol: 'wifi', status: 'offline', mqttDeviceId: 'hijack',
      wifi: { ssid: 'x' }, gsm: { imei: '222222222222222', apn: 'www', location: { lat: 1, lng: 2 } },
    }, true);
    assert.ok(!('error' in r));
    if (!('error' in r)) {
      assert.deepEqual(r.set, { name: 'Renamed', description: 'd', tags: ['a'], 'gsm.imei': '222222222222222', 'gsm.apn': 'www' });
      for (const f of ['protocol', 'status', 'mqttDeviceId', 'wifi', 'gsm.location']) assert.ok(r.ignored.includes(f), f);
    }
  });

  test('ordinary devices keep their previously editable fields', () => {
    const r = buildNetworkDeviceUpdate({ name: 'n', status: 'online', protocol: 'gsm', mqttDeviceId: 'gsm-b', gsm: { imei: '3' } }, false);
    assert.ok(!('error' in r));
    if (!('error' in r)) assert.deepEqual(r.set, { name: 'n', status: 'online', protocol: 'gsm', mqttDeviceId: 'gsm-b', gsm: { imei: '3' } });
  });

  test('wrong types are rejected', () => {
    for (const body of [null, [], 'x', { name: '' }, { name: 5 }, { tags: 'a' }, { status: 'stale' }, { gsm: 'x' }, { protocol: 'zigbee' }]) {
      assert.ok('error' in buildNetworkDeviceUpdate(body, false), JSON.stringify(body));
    }
    assert.ok('error' in buildNetworkDeviceUpdate({ gsm: { imei: 123 } }, true));
  });
});

describe('PUT /api/network-devices/:id handler', () => {
  test('ownership and identity manipulation on a controller has no effect', async () => {
    const r = res();
    await updateNetworkDevice(req(String(ctrl._id), {
      owner: String(ATTACKER), controller: { controllerId: 'c4g-0000000000000000', mqttPasswordHash: 'x' },
      mqttDeviceId: 'victim-topic', protocol: 'wifi', status: 'offline', name: 'Still mine',
    }), r as any);
    assert.equal(r.statusCode, 200);
    const stored = devices.docs.find((d) => String(d._id) === String(ctrl._id));
    assert.equal(String(stored.owner), String(OWNER));
    assert.equal(stored.controller.controllerId, CID);
    assert.equal(stored.controller.mqttPasswordHash, 'scrypt$x');
    assert.equal(stored.mqttDeviceId, undefined);
    assert.equal(stored.protocol, 'gsm');
    assert.equal(stored.status, 'online');
    assert.equal(stored.name, 'Still mine');
    assert.ok(r.headers['X-Ignored-Fields'].includes('owner'));
  });

  test('controller IMEI cannot be changed or cleared through the generic PUT (no validation bypass)', async () => {
    for (const imei of ['490154203237518', 'not-an-imei', '', null]) {
      const r = res();
      await updateNetworkDevice(req(String(ctrl._id), { name: 'Renamed', gsm: { imei } }), r as any);
      assert.equal(r.statusCode, 400, String(imei));
      assert.equal(r.body.code, 'IMEI_CHANGE_NOT_ALLOWED');
    }
    const stored = devices.docs.find((d) => String(d._id) === String(ctrl._id));
    assert.equal(stored.gsm.imei, '111111111111111', 'IMEI unchanged');
    assert.equal(stored.name, 'Controller', 'the whole request is refused, nothing partially applied');
  });

  test('controller: the generic modal may resend the unchanged IMEI alongside other edits', async () => {
    const r = res();
    await updateNetworkDevice(req(String(ctrl._id), { name: 'Renamed', gsm: { imei: ' 111111111111111 ', apn: 'iot.apn' } }), r as any);
    assert.equal(r.statusCode, 200);
    const stored = devices.docs.find((d) => String(d._id) === String(ctrl._id));
    assert.equal(stored.name, 'Renamed');
    assert.equal(stored.gsm.imei, '111111111111111');
    assert.equal(stored.gsm.apn, 'iot.apn');
  });

  test('ordinary GSM device IMEI edits are unaffected', async () => {
    const r = res();
    await updateNetworkDevice(req(String(plain._id), { gsm: { imei: '123' } }), r as any);
    assert.equal(r.statusCode, 200);
  });

  test('ordinary device: legitimate edit works, owner change is ignored', async () => {
    const r = res();
    await updateNetworkDevice(req(String(plain._id), { name: 'Edited', owner: String(ATTACKER), mqttDeviceId: 'gsm-z', status: 'online' }), r as any);
    assert.equal(r.statusCode, 200);
    const stored = devices.docs.find((d) => String(d._id) === String(plain._id));
    assert.equal(stored.name, 'Edited');
    assert.equal(stored.mqttDeviceId, 'gsm-z');
    assert.equal(String(stored.owner), String(OWNER));
  });

  test("another user's device is 404", async () => {
    const r = res();
    const other = { ...req(String(ctrl._id), { name: 'x' }), user: { _id: ATTACKER, role: 'admin', name: 'A', email: 'a@x.com' } };
    await updateNetworkDevice(other, r as any);
    assert.equal(r.statusCode, 404);
  });

  test('status endpoint refuses controllers (backend-managed) and invalid statuses', async () => {
    const r1 = res();
    await updateNetworkDeviceStatus(req(String(ctrl._id), { status: 'offline' }), r1 as any);
    assert.equal(r1.statusCode, 409);
    const r2 = res();
    await updateNetworkDeviceStatus(req(String(plain._id), { status: 'stale' }), r2 as any);
    assert.equal(r2.statusCode, 400);
  });
});

describe('DELETE /api/network-devices/:id', () => {
  test('operator cannot delete a controller; ordinary device deletion unchanged', async () => {
    // Without the 4G Controllers module the controller is hidden (404, audit P2-2) ...
    const r0 = res();
    await deleteNetworkDevice(req(String(ctrl._id), undefined, 'operator'), r0 as any);
    assert.equal(r0.statusCode, 404);
    // ... and with it, the operator role still may not delete it (403).
    const r1 = res();
    const withModule = req(String(ctrl._id), undefined, 'operator');
    Object.assign(withModule.user, { permissions: ['dashboard', 'scada'], subpagePermissions: ['scada.controllers'], subpagePermissionsExplicit: true });
    await deleteNetworkDevice(withModule, r1 as any);
    assert.equal(r1.statusCode, 403);
    assert.ok(devices.docs.some((d) => String(d._id) === String(ctrl._id)));
    const r2 = res();
    await deleteNetworkDevice(req(String(plain._id), undefined, 'operator'), r2 as any);
    assert.equal(r2.statusCode, 200);
  });

  test('control roles below admin can no longer delete a controller', async () => {
    for (const role of ['engineer', 'supervisor', 'ews', 'ows']) {
      const r = res();
      await deleteNetworkDevice(req(String(ctrl._id), undefined, role), r as any);
      assert.equal(r.statusCode, 403, role);
    }
    assert.ok(devices.docs.some((d) => String(d._id) === String(ctrl._id)));
  });

  test('admin deletes own controller through the legacy route with the shared cleanup', async () => {
    await seed(commands, {
      commandId: 'c1', device: ctrl._id, controllerId: CID, owner: OWNER, issuedBy: OWNER, clientRequestId: 'abcdefgh',
      channel: 'DO1', kind: 'digital', requestedValue: 1, expectedValue: 1, payload: 'DO1=1', status: 'SENT', expiresAt: new Date(Date.now() + 10_000),
    });
    const r = res();
    await deleteNetworkDevice(req(String(ctrl._id), undefined, 'admin'), r as any);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.controllerId, CID);
    assert.ok(!devices.docs.some((d) => String(d._id) === String(ctrl._id)));
    assert.equal(commands.docs[0].status, 'CANCELLED');
    assert.equal(commands.docs[0].failureReason, 'device_deleted');
    assert.ok(logs.docs.some((l) => l.action === 'CONTROLLER_DELETED'));
  });
});

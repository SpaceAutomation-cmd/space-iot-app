/**
 * The valve manifold feature is removed: its API is gone, stored data is left alone, and what was
 * shared with it (ESP32 deletion, saved console dashboards) keeps working.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { readFileSync } from 'fs';
import mongoose from 'mongoose';
import '../middleware/auth';   // Express Request.user augmentation
import { ConsoleDashboard } from '../models/ConsoleDashboard';
import { Device } from '../models/Device';
import { deleteDevice } from '../controllers/deviceController';
import { getTemplates } from '../controllers/consoleDashboardController';
import { addWidgetSchema, createDashboardSchema } from '../utils/validate';
import { installStubs, memoryCollection, seed } from './helpers/memoryModel';

function fakeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
}

describe('manifold feature removed', () => {
  test('server.ts has no manifold / valve / component API, topic or sweep', () => {
    const server = readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8');
    assert.doesNotMatch(server, /manifold|valve|\/api\/components/i);
    for (const topic of ['devices/+/data', 'devices/+/online', 'devices/+/ack', 'gsm/+/data']) assert.ok(server.includes(`'${topic}'`), topic);
    assert.match(server, /expireDeviceCommands\(/);
    assert.match(server, /markSilentDevicesOffline\(/);
  });

  test('new dashboards and widgets cannot use it; the template is gone', () => {
    const create = (deviceType: string) => createDashboardSchema.safeParse({ name: 'x', deviceRef: { deviceType } }).success;
    assert.deepEqual(['ttn', 'wifi', 'mqtt', 'manifold'].map(create), [true, true, true, false]);
    const widget = (apiType: string) => addWidgetSchema.safeParse({ type: 'button', onPress: { apiType }, layout: { x: 0, y: 0, w: 1, h: 1 } }).success;
    assert.deepEqual(['mqtt', 'ttn-downlink', 'none', 'valve'].map(widget), [true, true, true, false]);
    const res = fakeRes();
    getTemplates({} as any, res);
    assert.ok(res.body.templates.length >= 4);
    assert.ok(!res.body.templates.some((t: any) => t.deviceType === 'manifold'));
  });

  test('a dashboard saved earlier with a manifold and a valve widget is still valid', () => {
    const doc = new ConsoleDashboard({
      owner: new mongoose.Types.ObjectId(), name: 'Old', deviceRef: { deviceType: 'manifold', manifoldId: 'M-1' },
      widgets: [{ widgetId: 'w', type: 'button', onPress: { apiType: 'valve', valveId: 'v', valveAction: 'ON' }, layout: { i: 'w', x: 0, y: 0, w: 1, h: 1 } }],
    });
    assert.equal(doc.validateSync(), undefined);
  });

  test('an ESP32 device is deleted by its owner only', async () => {
    const devices = memoryCollection();
    const restore = installStubs(Device, devices);
    try {
      const owner = new mongoose.Types.ObjectId();
      const dev: any = await seed(devices, { name: 'Board', owner });
      const run = async (userId: unknown) => {
        const res = fakeRes();
        await deleteDevice({ params: { id: String(dev._id) }, user: { _id: userId }, app: { get: () => undefined } } as any, res);
        return res.statusCode;
      };
      assert.equal(await run(new mongoose.Types.ObjectId()), 404);
      assert.equal(devices.docs.length, 1);
      assert.equal(await run(owner), 200);
      assert.equal(devices.docs.length, 0);
    } finally { restore(); }
  });
});

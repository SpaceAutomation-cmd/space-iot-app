/**
 * GET /api/manifolds/device-config (audit F-02): a manifold controller reads its own code and valve
 * pins with its Device _id + API key, and nothing else.
 */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import path from 'path';
import { readFileSync } from 'fs';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import mongoose from 'mongoose';
import '../middleware/auth'; // loads the Express `req.user` type augmentation for ts-node
import { Device } from '../models/Device';
import { Manifold } from '../models/Manifold';
import { Valve } from '../models/Valve';
import manifoldDeviceRoutes from '../routes/manifoldDeviceRoutes';
import { generateApiKey } from '../utils/apiKeys';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const keyA = generateApiKey(), keyB = generateApiKey(), keyC = generateApiKey();
type Seeded = { _id: unknown };
let a: Seeded, b: Seeded, unlinked: Seeded;
let server: Server;
let url = '';
let restores: Array<() => void> = [];

const call = (headers: Record<string, string>) => fetch(url, { headers });
const as = (id: unknown, key: string) => call({ 'X-Device-Id': String(id), 'X-API-Key': key });

before(async () => {
  const app = express();
  app.use('/api/manifolds/device-config', manifoldDeviceRoutes);
  await new Promise<void>((ok) => { server = app.listen(0, '127.0.0.1', ok); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/manifolds/device-config`;
});
after(() => { server.close(); });

beforeEach(async () => {
  const devices = memoryCollection(), manifolds = memoryCollection(), valves = memoryCollection();
  restores = [installStubs(Device, devices), installStubs(Manifold, manifolds), installStubs(Valve, valves)];
  a = await seed(devices, { name: 'A', apiKey: keyA.stored });
  b = await seed(devices, { name: 'B', apiKey: keyB.stored });
  unlinked = await seed(devices, { name: 'C', apiKey: keyC.stored });
  for (const [device, code, pins] of [[a, 'MANIFOLD-A', [16, 17, 18, 19]], [b, 'MANIFOLD-B', [21, 22, 23, 25]]] as const) {
    const m = await seed(manifolds, { manifoldId: code, esp32DeviceId: device._id, owner: new mongoose.Types.ObjectId() });
    for (const n of [3, 1, 4, 2]) await seed(valves, { manifoldId: m._id, valveNumber: n, esp32PinNumber: pins[n - 1] });
  }
});
afterEach(() => restores.forEach((r) => r()));

describe('manifold settings for the device', () => {
  test('its own key: manifold code and the 4 pins in valve order, server time, nothing else', async () => {
    const res = await as(a._id, keyA.key);
    assert.equal(res.status, 200);
    const { serverTime, ...body } = (await res.json()) as { serverTime: number };
    assert.ok(Math.abs(Date.now() - serverTime) < 5_000, 'the board takes its clock from here');
    assert.deepEqual(body, {
      manifoldId: 'MANIFOLD-A',
      valves: [16, 17, 18, 19].map((esp32PinNumber, i) => ({ valveNumber: i + 1, esp32PinNumber })),
    });
  });

  test('missing, wrong, or another device\'s key: the same 401', async () => {
    const answers = await Promise.all([
      call({}), as(a._id, ''), as(a._id, 'wrong'), as(a._id, keyB.key), as(a._id, keyA.stored),
      as(new mongoose.Types.ObjectId(), keyA.key), as('not-an-id', keyA.key), call({ 'X-API-Key': keyA.key }),
    ]);
    const bodies = await Promise.all(answers.map((r) => r.text()));
    for (const r of answers) assert.equal(r.status, 401);
    assert.equal(new Set(bodies).size, 1);
  });

  test('a device without a manifold: 404', async () => {
    assert.equal((await as(unlinked._id, keyC.key)).status, 404);
  });

  test('server.ts mounts it before CORS and before the signed-in /api/manifolds router', () => {
    const src = readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8');
    const at = src.indexOf("app.use('/api/manifolds/device-config'");
    assert.ok(at > 0);
    assert.ok(at < src.indexOf('app.use(cors(corsOptions))'));
    assert.ok(at < src.indexOf("app.use('/api/manifolds', manifoldRoutes)"));
  });
});

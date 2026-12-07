/**
 * 4G controller (ESP32 + EC200U): cellular diagnostics in telemetry (operator, supply voltage)
 * and the per-channel display configuration endpoint (PUT /api/controllers/:id/channels).
 * Models are in-memory; nothing is published.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';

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
import { controllerService, ControllerService } from '../services/controllerService';
import { cellularFrom, parseTelemetry, stateTopic } from '../services/controllerProtocol';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';
import { regBody, TEST_PROJECT } from './helpers/registration';

const base4 = { di: [0, 0, 0, 0], do: [0, 0, 0, 0], ai_v: [1.1, 2.2], ao_v: [0, 0], uptime_s: 100 };
const parse = (extra: Record<string, unknown>) => parseTelemetry(JSON.stringify({ ...base4, ...extra }));

describe('telemetry: operator and supply voltage', () => {
  test('well-formed op and vbat_mv are accepted', () => {
    const r = parse({ op: 'Vi India', vbat_mv: 3812, csq: 20, rssi_dbm: -73 });
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.equal(r.telemetry.operator, 'Vi India');
    assert.equal(r.telemetry.supplyMv, 3812);
    assert.deepEqual(cellularFrom(r.telemetry), { rssiDbm: -73, csq: 20, operator: 'Vi India', supplyMv: 3812 });
  });

  test('malformed optional fields are ignored, never invented, and never reject the telemetry', () => {
    for (const extra of [
      { op: '' }, { op: '<script>' }, { op: 'x'.repeat(40) }, { op: 42 },
      { vbat_mv: 3.8 }, { vbat_mv: 100 }, { vbat_mv: 99999 }, { vbat_mv: '3800' },
    ]) {
      const r = parse(extra);
      assert.ok(r.ok, JSON.stringify(extra));
      if (!r.ok) continue;
      assert.equal(r.telemetry.operator, undefined);
      assert.equal(r.telemetry.supplyMv, undefined);
    }
  });

  test('telemetry without cellular fields yields no cellular object', () => {
    const r = parse({});
    assert.ok(r.ok);
    if (r.ok) assert.equal(cellularFrom(r.telemetry), null);
  });
});

describe('service: latest cellular values survive in the snapshot', () => {
  test('merged across messages, emitted live, and null before any report', async () => {
    const devices = memoryCollection([['controller.controllerId']]);
    const commands = memoryCollection([['commandId'], ['device', 'clientRequestId']]);
    const history = memoryCollection();
    const restore = [installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands), installStubs(ControllerTelemetry, history)];
    const ID = 'c4g-aabbccddeeff0011';
    const device = await seed(devices, {
      owner: new mongoose.Types.ObjectId(), name: 'Bench', protocol: 'gsm', status: 'provisioning',
      controller: { controllerId: ID, model: 'io-4di4do-2ai2ao', rejectedTelemetryCount: 0 },
    });
    const emitted: any[] = [];
    const svc = new ControllerService();
    svc.init({ isBrokerConnected: () => true, emit: (_room, event, data) => emitted.push({ event, data }), publish: async () => undefined });
    try {
      assert.equal(svc.snapshot(device).cellular, null);
      await svc.handleMessage(stateTopic(ID), Buffer.from(JSON.stringify({ ...base4, csq: 18, rssi_dbm: -77, op: 'Airtel', vbat_mv: 3900 })));
      await svc.handleMessage(stateTopic(ID), Buffer.from(JSON.stringify({ ...base4, uptime_s: 102, csq: 21, rssi_dbm: -71 })));
      assert.deepEqual(svc.snapshot(device).cellular, { csq: 21, rssiDbm: -71, operator: 'Airtel', supplyMv: 3900 });
      const first = emitted.find((e) => e.event === 'controllerTelemetry');
      assert.equal(first.data.operator, 'Airtel');
      assert.equal(first.data.supplyMv, 3900);
    } finally {
      svc.reset();
      restore.forEach((r) => r());
    }
  });
});

// ─── HTTP: PUT /api/controllers/:id/channels ─────────────────────────────────

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId'], ['controller.assetId']]);
const commands = memoryCollection([['commandId']]);
const logs = memoryCollection();
const restores: Array<() => void> = [];
let server: http.Server;
let base = '';

// Operators have no SCADA page by default (role preset). These tests model an operator an admin
// granted SCADA, so the ROLE (not the module permission) is what refuses writes.
const SCADA_GRANTED = { permissions: ['dashboard', 'reports', 'scada'] };
const mkUser = (role: string, extra: Record<string, unknown> = {}) =>
  seed(users, { name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });

async function call(method: string, path: string, user?: any, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

const emptyChannels = () => ({ di: [{}, {}, {}, {}], do: [{}, {}, {}, {}], ai: [{}, {}] });
const validChannels = () => ({
  di: [{ tag: 'Pump Run', onText: 'Running', offText: 'Stopped' }, { tag: 'Valve Open' }, {}, {}],
  do: [{ tag: 'Pump Start', feedbackDi: 1 }, { tag: 'Valve', feedbackDi: 2 }, {}, {}],
  ai: [{ tag: 'Line Pressure', unit: 'bar', inMin: 0.5, inMax: 3, outMin: 0, outMax: 10, decimals: 2 }, { tag: 'Tank Level', unit: '%' }],
});

let owner: any, operator: any, stranger: any, deviceId = '';
const put = (user: any, body: unknown, id = deviceId) => call('PUT', `/api/controllers/${id}/channels`, user, body);

before(async () => {
  restores.push(installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands), installStubs(ActivityLog, logs));
  controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined });
  const app = express();
  app.use(express.json());
  app.use('/api/controllers', controllerRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  owner = await mkUser('engineer', { project: TEST_PROJECT });
  stranger = await mkUser('engineer', { project: TEST_PROJECT });
  const reg = await call('POST', '/api/controllers', owner, regBody());
  assert.equal(reg.status, 201);
  deviceId = String(reg.json.controller._id);
  // An operator who owns the device (ownership passes, role does not).
  operator = await mkUser('operator', { project: TEST_PROJECT, ...SCADA_GRANTED });
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  controllerService.reset();
  restores.forEach((r) => r());
  delete process.env.MQTT_MODE;
});

describe('channel configuration endpoint', () => {
  test('owner with a control role saves tags, feedback and scaling; detail returns them', async () => {
    const r = await put(owner, validChannels());
    assert.equal(r.status, 200);
    const ch = r.json.controller.controller.channels;
    assert.equal(ch.di[0].tag, 'Pump Run');
    assert.equal(ch.do[0].feedbackDi, 1);
    assert.deepEqual(ch.ai[0], { tag: 'Line Pressure', unit: 'bar', inMin: 0.5, inMax: 3, outMin: 0, outMax: 10, decimals: 2 });
    const detail = await call('GET', `/api/controllers/${deviceId}`, owner);
    assert.equal(detail.json.controller.controller.channels.ai[1].unit, '%');
    assert.ok(logs.docs.some((l) => l.action === 'CONTROLLER_CHANNELS_UPDATED'));
  });

  test('blank text and null numbers clear values', async () => {
    const body = validChannels();
    body.di[0] = { tag: '  ', onText: '', offText: '' } as any;
    (body.ai[0] as any) = { tag: 'P', inMin: null, inMax: null, outMin: null, outMax: null };
    const r = await put(owner, body);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.controller.controller.channels.di[0], {});
    assert.deepEqual(r.json.controller.controller.channels.ai[0], { tag: 'P' });
  });

  test('rejects wrong channel counts, out-of-range feedback, partial or inverted scaling, unknown keys', async () => {
    const cases: Array<[string, any]> = [
      ['3 DI', { ...emptyChannels(), di: [{}, {}, {}] }],
      ['3 AI', { ...emptyChannels(), ai: [{}, {}, {}] }],
      ['feedback DI5', { ...emptyChannels(), do: [{ feedbackDi: 5 }, {}, {}, {}] }],
      ['feedback 0', { ...emptyChannels(), do: [{ feedbackDi: 0 }, {}, {}, {}] }],
      ['partial scaling', { ...emptyChannels(), ai: [{ inMin: 0, inMax: 3 }, {}] }],
      ['inverted input', { ...emptyChannels(), ai: [{ inMin: 3, inMax: 0, outMin: 0, outMax: 10 }, {}] }],
      ['flat output', { ...emptyChannels(), ai: [{ inMin: 0, inMax: 3, outMin: 5, outMax: 5 }, {}] }],
      ['too many decimals', { ...emptyChannels(), ai: [{ decimals: 7 }, {}] }],
      ['long tag', { ...emptyChannels(), di: [{ tag: 'x'.repeat(41) }, {}, {}, {}] }],
      ['unknown key', { ...emptyChannels(), di: [{ pin: 32 }, {}, {}, {}] }],
      ['unknown top-level key', { ...emptyChannels(), ao: [] }],
      ['missing section', { di: [{}, {}, {}, {}], do: [{}, {}, {}, {}] }],
    ];
    for (const [name, body] of cases) {
      const r = await put(owner, body);
      assert.equal(r.status, 400, name);
    }
  });

  test('operators are refused; other users get 404; unauthenticated gets 401', async () => {
    // Give the operator ownership of a separate controller so only the role check can refuse.
    const own = await seed(devices, {
      owner: operator._id, name: 'Op ctrl', protocol: 'gsm', status: 'provisioning',
      controller: { controllerId: 'c4g-0011223344556677', model: 'io-4di4do-2ai2ao', io: { di: 4, do: 4, ai: 2, ao: 2 }, rejectedTelemetryCount: 0 },
    });
    assert.equal((await put(operator, emptyChannels(), String(own._id))).status, 403);
    assert.equal((await put(stranger, emptyChannels())).status, 404);
    assert.equal((await put(undefined, emptyChannels())).status, 401);
  });
});

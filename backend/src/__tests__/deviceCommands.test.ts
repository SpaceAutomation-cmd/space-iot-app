/**
 * Wi-Fi device control lifecycle (audit H-02): POST /api/devices/:id/control is a tracked
 * DeviceCommand — validated payload, QoS 0 / no retain on the strict devices/{_id}/control topic
 * with a commandId, expiry, `controlAck` only on the device ACK (or expiry), and no lastSeen bump
 * on send. Run with: npm test (in-memory models, no broker).
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { readFileSync } from 'fs';
import mongoose from 'mongoose';
import '../middleware/auth';   // Express Request.user augmentation
import { Device } from '../models/Device';
import { DeviceCommand } from '../models/DeviceCommand';
import { ActivityLog } from '../models/ActivityLog';
import { controlDevice } from '../controllers/deviceController';
import {
  DEVICE_COMMAND_TIMEOUT_MS, deviceControlTopic, expireDeviceCommands, handleDeviceAck, issueDeviceCommand, parseDeviceControl,
} from '../services/deviceCommands';
import type { MqttPublisher } from '../services/valveCommands';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

function fakeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
}
function fakePublisher(opts: { connected?: boolean; err?: Error } = {}) {
  const published: Array<{ topic: string; payload: any; options: any }> = [];
  const pub: MqttPublisher & { published: typeof published } = {
    connected: opts.connected ?? true,
    published,
    publish(topic, message, options, cb) {
      published.push({ topic, payload: JSON.parse(message), options });
      setImmediate(() => cb?.(opts.err));
      return undefined;
    },
  };
  return pub;
}
function fakeIo() {
  const events: Array<{ room: string; event: string; data: any }> = [];
  return { events, to: (room: string) => ({ emit: (event: string, data: unknown) => { events.push({ room, event, data }); } }) };
}
function recorder() {
  const events: Array<{ room: string; event: string; data: any }> = [];
  return { events, emit: (room: string, event: string, data: unknown) => { events.push({ room, event, data }); } };
}

const devices = memoryCollection();
const commands = memoryCollection([['commandId']]);
const logs = memoryCollection();
const restores: Array<() => void> = [];
const ownerId = new mongoose.Types.ObjectId();
const LAST_SEEN = new Date('2026-01-01T00:00:00Z');
let device: any;

function req(body: any, app: { mqttClient?: any; io?: any }, id = String(device._id)) {
  const store: Record<string, unknown> = { mqttClient: app.mqttClient, io: app.io };
  return { body, params: { id }, user: { _id: ownerId, name: 'Owner', email: 'owner@example.test', role: 'operator' }, app: { get: (k: string) => store[k] } } as any;
}

before(() => {
  restores.push(installStubs(Device, devices), installStubs(DeviceCommand, commands), installStubs(ActivityLog, logs));
});
after(() => restores.forEach((r) => r()));
beforeEach(async () => {
  devices.docs.length = 0;
  commands.docs.length = 0;
  logs.docs.length = 0;
  device = await seed(devices, {
    name: 'Pump panel', owner: ownerId, status: 'online', lastSeen: LAST_SEEN,
    mqttTopic: 'legacy/custom/topic', macAddress: undefined, settings: { value: 0 }, lastData: { timestamp: LAST_SEEN, value: 0 },
  });
});

describe('parseDeviceControl', () => {
  test('accepts the payloads the screens and firmware use', () => {
    assert.deepEqual(parseDeviceControl({ relay: 3, state: true }), { ok: true, payload: { relay: 3, state: true } });
    assert.deepEqual(parseDeviceControl({ relay: 'all', state: false }), { ok: true, payload: { relay: 'all', state: false } });
    assert.deepEqual(parseDeviceControl({ setpoint: 4.5 }), { ok: true, payload: { setpoint: 4.5 } });
    assert.deepEqual(parseDeviceControl({ value: 1 }), { ok: true, payload: { value: 1 } });
    assert.deepEqual(parseDeviceControl({ cmd: 'reset_wifi' }), { ok: true, payload: { cmd: 'reset_wifi' } });
  });

  test('refuses malformed or unknown commands (and never forwards extra fields)', () => {
    for (const bad of [{}, { relay: 3 }, { relay: 3, state: 'on' }, { relay: -1, state: true }, { relay: 99, state: true },
      { relay: 1.5, state: true }, { setpoint: 'x' }, { setpoint: Infinity }, { value: 'abc' }, { cmd: 'change_wifi', ssid: 'x', pass: 'y' }, { cmd: 'rm -rf' }]) {
      assert.equal(parseDeviceControl(bad).ok, false, JSON.stringify(bad));
    }
    const r = parseDeviceControl({ relay: 1, state: true, extra: { $where: 1 } });
    assert.ok(r.ok && !('extra' in r.payload));
  });
});

describe('POST /api/devices/:id/control', () => {
  test('publishes QoS 0, no retain, on devices/{_id}/control with a commandId; 202; no lastSeen bump; no controlAck yet', async () => {
    const pub = fakePublisher();
    const io = fakeIo();
    const res = fakeRes();
    await controlDevice(req({ relay: 2, state: true }, { mqttClient: pub, io }), res);
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.status, 'SENT');
    assert.equal(pub.published.length, 1);
    const [msg] = pub.published;
    assert.equal(msg.topic, `devices/${device._id}/control`, 'strict topic, never the legacy mqttTopic');
    assert.deepEqual(msg.options, { qos: 0, retain: false });
    assert.deepEqual(msg.payload, { relay: 2, state: true, commandId: res.body.commandId });
    assert.equal(device.lastSeen.getTime(), LAST_SEEN.getTime(), 'sending is not proof of life');
    assert.equal(io.events.length, 0, 'controlAck waits for the device');
    const stored: any = commands.docs[0];
    assert.equal(stored.status, 'SENT');
    assert.equal(String(stored.device), String(device._id));
    assert.ok(stored.expiresAt.getTime() - Date.now() <= DEVICE_COMMAND_TIMEOUT_MS);
  });

  test('a value command does not write lastData / settings until the device ACKs', async () => {
    const res = fakeRes();
    await controlDevice(req({ value: 1 }, { mqttClient: fakePublisher() }), res);
    assert.equal(res.statusCode, 202);
    assert.equal(device.settings.value, 0);
    await handleDeviceAck(String(device._id), JSON.stringify({ commandId: res.body.commandId }));
    assert.equal(device.settings.value, 1);
    assert.equal(device.lastData.value, 1);
    assert.equal(device.lastSeen.getTime(), LAST_SEEN.getTime());
  });

  test('400 on a malformed body (nothing published or stored)', async () => {
    const pub = fakePublisher();
    const res = fakeRes();
    await controlDevice(req({ relay: 'x', state: true }, { mqttClient: pub }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(pub.published.length, 0);
    assert.equal(commands.docs.length, 0);
  });

  test('another owner’s device is 404', async () => {
    const res = fakeRes();
    await controlDevice(req({ relay: 0, state: true }, { mqttClient: fakePublisher() }, String(new mongoose.Types.ObjectId())), res);
    assert.equal(res.statusCode, 404);
  });

  test('broker refusal → 503 and the command is FAILED (announced)', async () => {
    const io = fakeIo();
    const res = fakeRes();
    await controlDevice(req({ relay: 0, state: true }, { mqttClient: fakePublisher({ connected: false }), io }), res);
    assert.equal(res.statusCode, 503);
    assert.equal((commands.docs[0] as any).status, 'FAILED');
    assert.equal(io.events[0].event, 'controlAck');
    assert.equal(io.events[0].data.status, 'FAILED');
  });
});

describe('device ACK + expiry', () => {
  async function sent(payload: Record<string, unknown> = { relay: 1, state: true }) {
    return issueDeviceCommand({ device, payload, issuedBy: ownerId, publisher: fakePublisher() });
  }

  test('ACK → ACKNOWLEDGED and controlAck { deviceId, payload, commandId, status }', async () => {
    const cmd = await sent();
    const rec = recorder();
    const out = await handleDeviceAck(String(device._id), JSON.stringify({ commandId: cmd.commandId, success: true }), { emit: rec.emit });
    assert.equal(out.result, 'acknowledged');
    assert.equal((commands.docs[0] as any).status, 'ACKNOWLEDGED');
    assert.equal(rec.events.length, 1);
    const [e] = rec.events;
    assert.equal(e.room, `device_${device._id}`);
    assert.equal(e.event, 'controlAck');
    assert.equal(e.data.deviceId, String(device._id));
    assert.deepEqual(e.data.payload, { relay: 1, state: true });
    assert.equal(e.data.commandId, cmd.commandId);
    assert.equal(e.data.status, 'ACKNOWLEDGED');
  });

  test('success:false → FAILED with the firmware message', async () => {
    const cmd = await sent();
    const rec = recorder();
    const out = await handleDeviceAck(String(device._id), JSON.stringify({ commandId: cmd.commandId, success: false, message: 'relay index out of range' }), { emit: rec.emit });
    assert.equal(out.result, 'failed');
    assert.equal((commands.docs[0] as any).status, 'FAILED');
    assert.equal(rec.events[0].data.status, 'FAILED');
    assert.equal(rec.events[0].data.message, 'relay index out of range');
  });

  test('an ACK from another device, a replayed ACK, or junk is ignored', async () => {
    const cmd = await sent();
    const rec = recorder();
    const other = String(new mongoose.Types.ObjectId());
    assert.equal((await handleDeviceAck(other, JSON.stringify({ commandId: cmd.commandId }), { emit: rec.emit })).result, 'unknown_command');
    assert.equal((commands.docs[0] as any).status, 'SENT');
    await handleDeviceAck(String(device._id), JSON.stringify({ commandId: cmd.commandId }), { emit: rec.emit });
    assert.equal((await handleDeviceAck(String(device._id), JSON.stringify({ commandId: cmd.commandId }), { emit: rec.emit })).result, 'already_closed');
    assert.equal(rec.events.length, 1, 'one controlAck per command');
    assert.equal((await handleDeviceAck(String(device._id), 'not json')).result, 'invalid_json');
    assert.equal((await handleDeviceAck(String(device._id), '{"commandId":5}')).result, 'invalid_command_id');
    assert.equal((await handleDeviceAck('legacy-topic-name', JSON.stringify({ commandId: cmd.commandId }))).result, 'unknown_device');
  });

  test('no ACK before expiresAt → EXPIRED (announced once); a late ACK cannot revive it', async () => {
    const cmd = await sent();
    const rec = recorder();
    assert.equal(await expireDeviceCommands({ emit: rec.emit, now: Date.now() + DEVICE_COMMAND_TIMEOUT_MS - 1000 }), 0);
    assert.equal(await expireDeviceCommands({ emit: rec.emit, now: Date.now() + DEVICE_COMMAND_TIMEOUT_MS + 1000 }), 1);
    assert.equal((commands.docs[0] as any).status, 'EXPIRED');
    assert.equal(rec.events[0].data.status, 'EXPIRED');
    assert.equal(await expireDeviceCommands({ emit: rec.emit, now: Date.now() + DEVICE_COMMAND_TIMEOUT_MS * 3 }), 0);
    assert.equal((await handleDeviceAck(String(device._id), JSON.stringify({ commandId: cmd.commandId }))).result, 'already_closed');
    assert.equal((commands.docs[0] as any).status, 'EXPIRED');
  });

  test('topic helper is the ACL command topic', () => {
    assert.equal(deviceControlTopic('a'.repeat(24)), `devices/${'a'.repeat(24)}/control`);
  });
});

describe('wiring', () => {
  const src = (rel: string) => readFileSync(path.join(__dirname, '..', rel), 'utf8');
  test('server.ts handles devices/{id}/ack, subscribes to it on external brokers, and runs the expiry sweep', () => {
    const server = src('server.ts');
    assert.match(server, /type === 'ack'[\s\S]{0,400}handleDeviceAck\(deviceId, message/);
    assert.match(server, /awsIotService\.subscribe\('devices\/\+\/ack'\)/);
    assert.match(server, /'devices\/\+\/ack',/);
    assert.match(server, /expireDeviceCommands\(\{ emit: emitToRoom \}\)/);
  });
  test('the controller no longer bumps lastSeen or publishes QoS 1', () => {
    const ctl = src('controllers/deviceController.ts');
    const body = ctl.slice(ctl.indexOf('export const controlDevice'), ctl.indexOf('// ─── Hardware identity helpers'));
    assert.doesNotMatch(body, /lastSeen\s*=|\.save\(\)/);
    assert.doesNotMatch(body, /qos: 1/);
    assert.doesNotMatch(body, /mqttTopic/);
  });
});

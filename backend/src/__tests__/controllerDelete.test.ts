/**
 * DELETE /api/controllers/:id — through the REAL router and auth middleware, with an IN-PROCESS
 * Aedes broker on 127.0.0.1 (ephemeral port) and synthetic MQTT clients only. Models are
 * in-memory; nothing reaches a real broker, database or controller.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import * as net from 'net';
import express from 'express';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
process.env.MQTT_MODE = 'local';
delete process.env.CONTROLLER_COMMANDS_ENABLED;

import controllerRoutes from '../routes/controllerRoutes';
import { User } from '../models/User';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ActivityLog } from '../models/ActivityLog';
import { signAccessToken } from '../utils/tokens';
import { controllerService, verifyControllerLogin } from '../services/controllerService';
import { createControllerAcl, applyControllerAcl } from '../services/mqttAcl';
import { attachControllerPresence } from '../services/controllerPresence';
import { controllerRoom } from '../services/controllerProtocol';
import { hashSecret } from '../services/controllerCredentials';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const INTERNAL = { internalClientId: 'backend-publisher', internalUsername: 'spaceiot-backend-internal', internalPassword: 'internal-secret-delete-test' };
const CID = { live: 'c4g-d0d0d0d0d0d0d0d0', other: 'c4g-d1d1d1d1d1d1d1d1', cloud: 'c4g-d2d2d2d2d2d2d2d2' };
const PW = 'delete-test-password-0123456789abcdef';

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId']]);
const commands = memoryCollection();
const telemetry = memoryCollection();
const logs = memoryCollection();
const restores: Array<() => void> = [];
const socketEmits: Array<{ room: string; event: string; data: any }> = [];
const socketLeaves: string[] = [];
const mqttClients: mqtt.MqttClient[] = [];
const saved = { log: console.log, warn: console.warn, error: console.error };
let aedes: any, broker: net.Server, brokerPort = 0, server: http.Server, base = '';
let admin: any, superAdmin: any, engineer: any, supervisor: any, operator: any;
const dev: Record<string, any> = {};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 4000, what = 'condition') {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(20); }
}
// Operators have no SCADA page by default (role preset). These tests model an operator an admin
// granted SCADA, so the ROLE (not the module permission) is what refuses writes.
const SCADA_GRANTED = { permissions: ['dashboard', 'reports', 'scada'] };
const mkUser = (role: string, extra: Record<string, unknown> = {}) =>
  seed(users, { name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });

async function call(method: string, path: string, user?: any) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
const del = (id: string, user?: any) => call('DELETE', `/api/controllers/${id}`, user);
const exists = (d: any) => devices.docs.some((x) => String(x._id) === String(d._id));

function mqttLogin(controllerId: string): Promise<{ client: mqtt.MqttClient; ok: boolean }> {
  return new Promise((resolve) => {
    const client = mqtt.connect(`mqtt://127.0.0.1:${brokerPort}`, { clientId: controllerId, username: controllerId, password: PW, reconnectPeriod: 0, connectTimeout: 3000 });
    mqttClients.push(client);
    client.once('connect', () => resolve({ client, ok: true }));
    client.once('error', () => resolve({ client, ok: false }));
    client.once('close', () => resolve({ client, ok: false }));
  });
}

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = () => undefined;
  restores.push(
    installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands),
    installStubs(ControllerTelemetry, telemetry), installStubs(ActivityLog, logs),
  );
  admin = await mkUser('admin');
  superAdmin = await mkUser('super_admin');
  engineer = await mkUser('engineer');
  supervisor = await mkUser('supervisor');
  operator = await mkUser('operator', SCADA_GRANTED);

  const hash = await hashSecret(PW);
  for (const [k, cid] of Object.entries(CID)) {
    dev[k] = await seed(devices, {
      owner: engineer._id, name: `Pump ${k}`, protocol: 'gsm', status: 'online', tags: [], gsm: { imei: '490154203237518' },
      controller: { controllerId: cid, model: 'io-4di4do-2ai2ao', assetId: `PH-${k.toUpperCase()}`, mqttPasswordHash: hash, credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0 },
    });
  }
  dev.plain = await seed(devices, { owner: admin._id, name: 'Plain GSM', protocol: 'gsm', status: 'offline', tags: [] });

  controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined });
  controllerService.setPresenceSupported(true);

  aedes = await Aedes.createBroker();
  const acl = createControllerAcl({
    ...INTERNAL,
    verifyController: verifyControllerLogin,
    onControllerAuthenticated: (client, cid, deviceId) => controllerService.presenceAuthenticated(client, cid, deviceId),
    onControllerAuthFailure: (f) => controllerService.presenceAuthFailure(f),
  });
  applyControllerAcl(aedes, acl);
  attachControllerPresence(aedes, acl.identityOf, controllerService);
  broker = net.createServer(aedes.handle);
  await new Promise<void>((r) => broker.listen(0, '127.0.0.1', () => r()));
  brokerPort = (broker.address() as net.AddressInfo).port;

  const app = express();
  app.use(express.json());
  app.set('io', {
    to: (room: string) => ({ emit: (event: string, data: any) => socketEmits.push({ room, event, data }) }),
    in: (room: string) => ({ socketsLeave: (r: string) => socketLeaves.push(r ?? room) }),
  });
  app.use('/api/controllers', controllerRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
});

after(async () => {
  for (const c of mqttClients) c.end(true);
  await new Promise<void>((r) => aedes.close(() => r()));
  await new Promise<void>((r) => broker.close(() => r()));
  await new Promise<void>((r) => server.close(() => r()));
  controllerService.reset();
  restores.forEach((r) => r());
  Object.assign(console, saved);
  delete process.env.MQTT_MODE;
});

describe('DELETE /api/controllers/:id — authorization', () => {
  test('only admin / super_admin: the owner engineer, supervisor and operator are refused and logged', async () => {
    for (const u of [engineer, supervisor, operator]) {
      const r = await del(String(dev.other._id), u);
      assert.equal(r.status, 403, u.role);
      assert.equal(r.json.code, 'FORBIDDEN');
    }
    assert.ok(exists(dev.other));
    assert.ok(logs.docs.filter((l) => l.action === 'CONTROLLER_ACCESS_DENIED' && l.details?.action === 'delete').length >= 3);
  });

  test('a refused caller learns nothing: a non-existent id is also 403, not 404', async () => {
    assert.equal((await del('0123456789abcdef01234567', engineer)).status, 403);
  });

  test('unauthenticated → 401', async () => {
    assert.equal((await del(String(dev.other._id))).status, 401);
    assert.ok(exists(dev.other));
  });

  test('admin: malformed id, unknown id and non-controller devices → 404 (nothing deleted)', async () => {
    assert.equal((await del('not-an-id', admin)).status, 404);
    assert.equal((await del('0123456789abcdef01234567', admin)).status, 404);
    assert.equal((await del(String(dev.plain._id), admin)).status, 404);
    assert.ok(exists(dev.plain));
  });
});

describe('DELETE /api/controllers/:id — safe removal', () => {
  test("admin deletes another user's connected controller: session closed, login refused, records kept, audited, room told", async () => {
    const { client, ok } = await mqttLogin(CID.live);
    assert.ok(ok, 'controller connected before deletion');
    let closed = false;
    client.on('close', () => { closed = true; });

    await seed(commands, {
      commandId: 'cmd-open', device: dev.live._id, controllerId: CID.live, owner: engineer._id, issuedBy: engineer._id, clientRequestId: 'req-00000001',
      channel: 'DO1', kind: 'digital', requestedValue: 1, expectedValue: 1, payload: 'DO1=1', status: 'SENT', expiresAt: new Date(Date.now() + 10_000),
    });
    await seed(telemetry, { device: dev.live._id, controllerId: CID.live, ts: new Date(), di: [false, false, false, false] });

    const r = await del(String(dev.live._id), admin);
    assert.equal(r.status, 200);
    assert.equal(r.json.controllerId, CID.live);
    assert.equal(r.json.sessionClosed, true);
    assert.equal(r.json.mqttMode, 'local');
    assert.match(r.json.brokerNote, /revoked/);
    assert.ok(!exists(dev.live), 'device removed from the registry');

    await waitFor(() => closed, 4000, 'broker to close the live session');
    const again = await mqttLogin(CID.live);
    assert.equal(again.ok, false, 'the deleted credential can no longer log in');

    const cmd = commands.docs.find((c) => c.commandId === 'cmd-open');
    assert.equal(cmd.status, 'CANCELLED', 'open command cancelled');
    assert.equal(cmd.failureReason, 'device_deleted');
    assert.equal(telemetry.docs.length, 1, 'telemetry history is kept (expires by its TTL)');

    const log = logs.docs.find((l) => l.action === 'CONTROLLER_DELETED' && l.targetId === String(dev.live._id));
    assert.ok(log, 'deletion audited');
    assert.equal(String(log.user), String(admin._id));
    assert.ok(log.timestamp instanceof Date);
    assert.equal(log.details.controllerId, CID.live);
    assert.equal(log.details.assetId, 'PH-LIVE');
    assert.equal(log.details.ownerId, String(engineer._id));
    assert.equal(log.details.deletedOwnController, false);

    const room = controllerRoom(String(dev.live._id));
    assert.ok(socketEmits.some((e) => e.room === room && e.event === 'controllerDeleted' && e.data.deviceId === String(dev.live._id)));
    assert.ok(socketLeaves.includes(room));
  });

  test('a deleted controller is gone for everyone: repeat delete and owner reads → 404', async () => {
    assert.equal((await del(String(dev.live._id), superAdmin)).status, 404);
    assert.equal((await call('GET', `/api/controllers/${dev.live._id}`, engineer)).status, 404);
  });

  test('super_admin can delete; a controller with no live session reports sessionClosed=false', async () => {
    const r = await del(String(dev.other._id), superAdmin);
    assert.equal(r.status, 200);
    assert.equal(r.json.sessionClosed, false);
    assert.ok(!exists(dev.other));
  });

  test('external broker modes return the manual revocation step', async () => {
    process.env.MQTT_MODE = 'cloud';
    try {
      const r = await del(String(dev.cloud._id), admin);
      assert.equal(r.status, 200);
      assert.equal(r.json.mqttMode, 'cloud');
      assert.match(r.json.brokerNote, new RegExp(CID.cloud));
    } finally {
      process.env.MQTT_MODE = 'local';
    }
  });
});

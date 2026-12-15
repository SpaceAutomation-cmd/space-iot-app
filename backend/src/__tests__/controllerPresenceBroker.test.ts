/**
 * D3.3 MQTT connection presence, end to end against an IN-PROCESS Aedes broker bound to
 * 127.0.0.1 on an ephemeral port, with synthetic MQTT clients only (no external broker, no
 * physical controller). Models are in-memory; Socket.io emits are recorded.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as net from 'net';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mqttPacket = require('mqtt-packet');

process.env.MQTT_MODE = 'local';

import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ActivityLog } from '../models/ActivityLog';
import { User } from '../models/User';
import { controllerService, verifyControllerLogin } from '../services/controllerService';
import { createControllerAcl, applyControllerAcl } from '../services/mqttAcl';
import { attachControllerPresence } from '../services/controllerPresence';
import { controllerRoom } from '../services/controllerProtocol';
import { hashSecret } from '../services/controllerCredentials';
import { joinControllerRoom } from '../sockets/controllerSocket';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const INTERNAL = { internalClientId: 'backend-publisher', internalUsername: 'spaceiot-backend-internal', internalPassword: 'internal-secret-presence' };
const id = (c: string) => `c4g-${c.repeat(16)}`;
const CTRL = { A: id('a'), B: id('b'), N: id('c'), T: id('d'), F: id('e'), P: id('f'), L: id('1'), K: id('2'), R: id('3'), X: id('4') };
const UNKNOWN = id('9');
const pw = (k: string) => `presence-test-password-${k}-0123456789`;

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId']]);
const commands = memoryCollection();
const logs = memoryCollection();
const restores: Array<() => void> = [];
const emits: Array<{ room: string; event: string; data: any }> = [];
const presenceWrites: Array<{ filter: any; value: any }> = [];
const consoleLines: string[] = [];
const devId: Record<string, string> = {};
let offset = 0;
let owner: any, stranger: any;
let aedes: any;
let server: net.Server;
let port = 0;
const clients: mqtt.MqttClient[] = [];
const sockets: net.Socket[] = [];
const saved = { log: console.log, warn: console.warn, error: console.error };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 4000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
const presenceEmits = (k: keyof typeof CTRL) => emits.filter((e) => e.event === 'controllerPresence' && e.data.deviceId === devId[k]);
const lastPresence = (k: keyof typeof CTRL) => presenceEmits(k).at(-1)?.data.presence;
const snapshotPresence = (k: keyof typeof CTRL) => controllerService.presenceSnapshot(devices.docs.find((d) => d.controller.controllerId === CTRL[k]));
const logsFor = (k: keyof typeof CTRL) => logs.docs.filter((l) => l.targetId === devId[k]);

function connect(opts: mqtt.IClientOptions): Promise<{ client: mqtt.MqttClient; ok: boolean }> {
  return new Promise((resolve) => {
    const client = mqtt.connect(`mqtt://127.0.0.1:${port}`, { reconnectPeriod: 0, connectTimeout: 3000, ...opts });
    clients.push(client);
    client.once('connect', () => resolve({ client, ok: true }));
    client.once('error', () => resolve({ client, ok: false }));
    client.once('close', () => resolve({ client, ok: false }));
  });
}
const login = (k: keyof typeof CTRL, extra: mqtt.IClientOptions = {}) =>
  connect({ clientId: CTRL[k], username: CTRL[k], password: pw(k), ...extra });
const end = (c: mqtt.MqttClient) => new Promise<void>((r) => c.end(false, {}, () => r()));

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) {
    console[k] = (...args: unknown[]) => { consoleLines.push(args.map(String).join(' ')); };
  }
  restores.push(
    installStubs(User, users), installStubs(NetworkDevice, devices),
    installStubs(ControllerCommand, commands), installStubs(ActivityLog, logs),
  );
  const origUpdateOne = (NetworkDevice as any).updateOne;
  (NetworkDevice as any).updateOne = (filter: any, update: any) => {
    if (update?.$set?.['controller.presence']) presenceWrites.push({ filter, value: update.$set['controller.presence'] });
    return origUpdateOne(filter, update);
  };

  owner = await seed(users, { name: 'owner', email: 'owner@example.com', role: 'engineer', isActive: true, authProvider: 'google' });
  stranger = await seed(users, { name: 'stranger', email: 'stranger@example.com', role: 'admin', isActive: true, authProvider: 'google' });
  for (const [k, cid] of Object.entries(CTRL)) {
    const controller: any = { controllerId: cid, model: 'io-4di4do-2ai2ao', rejectedTelemetryCount: 0 };
    if (k !== 'N') { controller.mqttPasswordHash = await hashSecret(pw(k)); controller.credentialsIssuedAt = new Date(); }
    if (k === 'R') controller.presence = { state: 'connected', lastConnectedAt: new Date(Date.now() - 60_000), connectCount: 3 };
    const doc = await seed(devices, {
      owner: k === 'B' ? stranger._id : owner._id, name: `ctrl ${k}`, protocol: 'gsm', status: 'offline', tags: [], controller,
    });
    devId[k] = String(doc._id);
  }

  controllerService.init({
    isBrokerConnected: () => true,
    emit: (room, event, data) => { emits.push({ room, event, data }); },
    publish: async () => undefined,
    now: () => Date.now() + offset,
  });
  controllerService.setPresenceSupported(true);
  await controllerService.start();
  controllerService.stop(); // ticks are driven manually below

  aedes = await Aedes.createBroker();
  const acl = createControllerAcl({
    ...INTERNAL,
    verifyController: verifyControllerLogin,
    onControllerAuthenticated: (client, cid, deviceId) => controllerService.presenceAuthenticated(client, cid, deviceId),
    onControllerAuthFailure: (f) => controllerService.presenceAuthFailure(f),
  });
  applyControllerAcl(aedes, acl);
  attachControllerPresence(aedes, acl.identityOf, controllerService);
  server = net.createServer(aedes.handle);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as net.AddressInfo).port;
});

after(async () => {
  for (const c of clients) c.end(true);
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => aedes.close(() => r()));
  await new Promise<void>((r) => server.close(() => r()));
  controllerService.reset();
  restores.forEach((r) => r());
  Object.assign(console, saved);
  delete process.env.MQTT_MODE;
});

describe('connection lifecycle (local Aedes)', () => {
  test('a registered controller that never connected shows never_connected, not online', () => {
    assert.equal(snapshotPresence('A').state, 'never_connected');
    assert.equal(snapshotPresence('A').supported, true);
  });

  test('successful login → connected, emitted only to the owner\'s controller room', async () => {
    const { client, ok } = await login('A');
    assert.ok(ok);
    await waitFor(() => lastPresence('A')?.state === 'connected', 4000, 'connected emit');
    const e = presenceEmits('A').at(-1)!;
    assert.equal(e.room, controllerRoom(devId.A));
    assert.equal(snapshotPresence('A').state, 'connected');
    assert.ok(snapshotPresence('A').connectedSince);
    await end(client);
  });

  test('clean DISCONNECT → disconnected / client_disconnect', async () => {
    await waitFor(() => lastPresence('A')?.state === 'disconnected', 4000, 'disconnect emit');
    assert.equal(lastPresence('A').lastDisconnectReason, 'client_disconnect');
    assert.equal(snapshotPresence('A').connectedSince, null);
  });

  test('dropped TCP connection → disconnected / connection_lost', async () => {
    const { client } = await login('L');
    await waitFor(() => lastPresence('L')?.state === 'connected');
    (client as any).stream.destroy();
    await waitFor(() => lastPresence('L')?.state === 'disconnected', 4000, 'connection_lost');
    assert.equal(lastPresence('L').lastDisconnectReason, 'connection_lost');
  });

  test('silent client → broker keepalive timeout → disconnected / keepalive_timeout', async () => {
    const sock = net.connect(port, '127.0.0.1');
    sockets.push(sock);
    sock.on('error', () => undefined);
    await new Promise<void>((r) => sock.once('connect', () => r()));
    sock.write(mqttPacket.generate({
      cmd: 'connect', protocolId: 'MQTT', protocolVersion: 4, clean: true, keepalive: 1,
      clientId: CTRL.K, username: CTRL.K, password: Buffer.from(pw('K')),
    }));
    await waitFor(() => lastPresence('K')?.state === 'connected', 4000, 'raw connect');
    // No PINGREQ is ever sent: Aedes closes the session after 1.5 × keepalive.
    await waitFor(() => lastPresence('K')?.state === 'disconnected', 5000, 'keepalive timeout');
    assert.equal(lastPresence('K').lastDisconnectReason, 'keepalive_timeout');
  });

  test('anonymous and legacy clients never create presence', async () => {
    const before = emits.filter((e) => e.event === 'controllerPresence').length;
    // Anonymous clients are refused by default; the refusal must not create presence either.
    const { ok } = await connect({ clientId: 'legacy-esp32-presence' });
    assert.equal(ok, false);
    await sleep(150);
    assert.equal(emits.filter((e) => e.event === 'controllerPresence').length, before);
  });
});

describe('authentication failures (safe categories)', () => {
  test('wrong password on a known controller → refused, bad_credentials recorded', async () => {
    const before = presenceEmits('B').length;
    const { ok } = await connect({ clientId: CTRL.B, username: CTRL.B, password: 'definitely-wrong-password' });
    assert.equal(ok, false, 'login must still be refused');
    await waitFor(() => presenceEmits('B').length > before, 4000, 'auth failure emit');
    const p = lastPresence('B');
    assert.equal(p.state, 'never_connected', 'a failed login is never shown as online');
    assert.equal(p.lastAuthFailureReason, 'bad_credentials');
    assert.ok(p.lastAuthFailureAt);
    assert.equal(presenceEmits('B').at(-1)!.room, controllerRoom(devId.B));
  });

  test('controller without issued credentials → credentials_not_issued', async () => {
    const { ok } = await connect({ clientId: CTRL.N, username: CTRL.N, password: 'anything-at-all-123' });
    assert.equal(ok, false);
    await waitFor(() => lastPresence('N')?.lastAuthFailureReason === 'credentials_not_issued');
  });

  test('username ≠ client ID → identity_mismatch, attributed to the claimed known controller', async () => {
    const { ok } = await connect({ clientId: CTRL.X, username: CTRL.A, password: pw('A') });
    assert.equal(ok, false);
    await waitFor(() => snapshotPresence('X').lastAuthFailureReason === 'identity_mismatch', 4000, 'mismatch');
  });

  test('unknown controller IDs are counted in memory only, never written to the database', async () => {
    const docsBefore = devices.docs.length;
    const writesBefore = presenceWrites.length;
    const statsBefore = controllerService.unattributedAuthFailures();
    for (let i = 0; i < 3; i++) {
      const { ok } = await connect({ clientId: UNKNOWN, username: UNKNOWN, password: 'guess-guess-guess' });
      assert.equal(ok, false);
    }
    const { ok } = await connect({ clientId: id('8'), username: id('7'), password: 'x-x-x-x-x-x' });
    assert.equal(ok, false);
    await waitFor(() => controllerService.unattributedAuthFailures().total >= statsBefore.total + 4, 4000, 'unattributed counter');
    const stats = controllerService.unattributedAuthFailures();
    assert.ok((stats.byReason.unknown_controller ?? 0) >= 3);
    assert.ok((stats.byReason.identity_mismatch ?? 0) >= 1);
    await controllerService.tick();
    assert.equal(devices.docs.length, docsBefore);
    assert.ok(!presenceWrites.slice(writesBefore).some((w) => [UNKNOWN, id('8'), id('7')].includes(w.filter['controller.controllerId'])));
    assert.ok(!logs.docs.some((l) => [UNKNOWN, id('8'), id('7')].includes(l.details?.controllerId)));
  });
});

describe('duplicate client ID', () => {
  test('newest session wins; takeover counted; no false disconnect; old client is closed', async () => {
    const first = await login('T');
    assert.ok(first.ok);
    await waitFor(() => lastPresence('T')?.state === 'connected');
    const firstClosed = new Promise<void>((r) => first.client.once('close', () => r()));
    const second = await login('T');
    assert.ok(second.ok);
    await firstClosed;
    await waitFor(() => (lastPresence('T')?.takeoverCount ?? 0) === 1, 4000, 'takeover emit');
    const p = lastPresence('T');
    assert.equal(p.state, 'connected');
    assert.equal(p.lastDisconnectReason, 'session_takeover');
    assert.ok(!presenceEmits('T').some((e) => e.data.presence.state === 'disconnected'), 'takeover must not flash disconnected');
    await sleep(200);
    assert.equal(snapshotPresence('T').state, 'connected', 'the replaced session\'s close is ignored');
    await end(second.client);
    await waitFor(() => lastPresence('T')?.state === 'disconnected');
  });
});

describe('flapping, persistence and activity log bounds', () => {
  test('5 connections within 10 minutes → flapping', async () => {
    for (let i = 0; i < 5; i++) {
      const { client, ok } = await login('F');
      assert.ok(ok);
      await end(client);
    }
    await waitFor(() => lastPresence('F')?.flapping === true, 4000, 'flapping');
    assert.ok(lastPresence('F').connectsLastHour >= 5);
    assert.equal(snapshotPresence('F').flapping, true);
  });

  test('≤ 1 presence write per controller per 10 s; the latest state is written after the gap', async () => {
    const writes = () => presenceWrites.filter((w) => String(w.filter._id) === devId.P);
    for (let i = 0; i < 3; i++) {
      const { client } = await login('P');
      await end(client);
    }
    await waitFor(() => lastPresence('P')?.connectCount === 3 && lastPresence('P')?.state === 'disconnected');
    await controllerService.tick();
    assert.equal(writes().length, 1, '6 transitions within 10 s → one write');
    offset += 10_001;
    await controllerService.tick();
    assert.equal(writes().length, 2, 'coalesced write after the gap');
    const stored = devices.docs.find((d) => String(d._id) === devId.P).controller.presence;
    assert.equal(stored.state, 'disconnected');
    assert.equal(stored.connectCount, 3);
    await controllerService.tick();
    assert.equal(writes().length, 2, 'nothing new → no further writes');
  });

  test('≤ 1 activity-log entry per controller per minute; the summary keeps event categories', async () => {
    await waitFor(() => logsFor('P').length >= 1);
    assert.equal(logsFor('P').length, 1, 'only the first event in the window is logged');
    assert.equal(logsFor('P')[0].action, 'CONTROLLER_MQTT_CONNECTED');
    offset += 60_001;
    await controllerService.tick();
    await waitFor(() => logsFor('P').length === 2, 4000, 'summary entry');
    const summary = logsFor('P')[1];
    assert.equal(summary.action, 'CONTROLLER_MQTT_DISCONNECTED');
    assert.equal(summary.details.summary, true);
    assert.equal(summary.details.counts.connected, 2);
    assert.equal(summary.details.counts.disconnected, 3);
    assert.equal(summary.userRole, 'system');
    assert.equal(String(summary.user), String(owner._id));
  });

  test('flapping and takeover are logged under their own categories', async () => {
    offset += 60_001;
    await controllerService.tick();
    await waitFor(() => logsFor('F').some((l) => l.action === 'CONTROLLER_MQTT_FLAPPING'), 4000, 'flapping log');
    await waitFor(() => logsFor('T').some((l) => l.action === 'CONTROLLER_MQTT_SESSION_TAKEOVER' || l.details?.counts?.takeover), 4000, 'takeover log');
  });
});

describe('restart, rooms and secrecy', () => {
  test('a stored "connected" record from before a restart loads as disconnected / backend_restart', async () => {
    const p = snapshotPresence('R');
    assert.equal(p.state, 'disconnected');
    assert.equal(p.lastDisconnectReason, 'backend_restart');
    assert.equal(p.connectCount, 3);
    await controllerService.tick();
    await waitFor(() => devices.docs.find((d) => String(d._id) === devId.R).controller.presence.state === 'disconnected');
  });

  test('a stranger cannot join the room; the owner\'s join snapshot includes presence', async () => {
    const sock = (userId: string) => ({ data: { userId }, rooms: [] as string[], join(r: string) { this.rooms.push(r); }, leave() {}, on() {} });
    const s = sock(String(stranger._id));
    const denied = await joinControllerRoom(s, devId.A);
    assert.equal(denied.ok, false);
    assert.deepEqual(s.rooms, []);
    const o = sock(String(owner._id));
    const ok: any = await joinControllerRoom(o, devId.A);
    assert.equal(ok.ok, true);
    assert.deepEqual(o.rooms, [controllerRoom(devId.A)]);
    assert.equal(ok.snapshot.presence.supported, true);
    assert.ok(['connected', 'disconnected', 'never_connected'].includes(ok.snapshot.presence.state));
  });

  test('every presence emit targets exactly its own controller room', () => {
    const all = emits.filter((e) => e.event === 'controllerPresence');
    assert.ok(all.length > 0);
    for (const e of all) assert.equal(e.room, controllerRoom(e.data.deviceId));
    const allowed = new Set(Object.values(devId).map(controllerRoom));
    for (const e of emits) assert.ok(allowed.has(e.room), e.room);
  });

  test('no password, hash or internal secret appears in emits, stored presence, logs or console output', () => {
    const secrets = [...Object.keys(CTRL).map(pw), 'definitely-wrong-password', 'guess-guess-guess', INTERNAL.internalPassword];
    const hashes = devices.docs.map((d) => d.controller.mqttPasswordHash).filter(Boolean);
    const haystack = [
      JSON.stringify(emits), JSON.stringify(presenceWrites), JSON.stringify(logs.docs), consoleLines.join('\n'),
    ].join('\n');
    for (const s of [...secrets, ...hashes]) assert.ok(!haystack.includes(s), 'secret leaked');
    assert.ok(!/scrypt\$/.test(haystack));
    assert.ok(!/127\.0\.0\.1|remoteAddress/.test(JSON.stringify(presenceWrites) + JSON.stringify(emits)), 'no addresses stored or emitted');
  });

  test('unsupported broker mode: presence is unavailable and broker events are ignored', async () => {
    controllerService.setPresenceSupported(false);
    try {
      const before = emits.length;
      assert.equal(snapshotPresence('A').state, 'unavailable');
      const { client, ok } = await login('A');
      assert.ok(ok, 'authentication itself is unaffected');
      await sleep(150);
      await end(client);
      await sleep(150);
      assert.equal(emits.length, before);
    } finally {
      controllerService.setPresenceSupported(true);
    }
  });
});

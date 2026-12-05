/**
 * Firmware protocol v2: command IDs, controller acknowledgements, inbound flood guard,
 * ACL for controllers/{id}/ack, anonymous refusal on the TLS listener, TLS config parsing.
 * In-memory models only; no broker, no hardware.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ControllerService } from '../services/controllerService';
import {
  ackTopic, buildCommandPayload, commandTopic, parseCommandAck, parseControllerTopic, parseTelemetry,
  stateTopic, validateCommand, TELEMETRY_BURST,
} from '../services/controllerProtocol';
import { createControllerAcl, decidePublish, decideSubscribe, decideForward, MqttIdentity } from '../services/mqttAcl';
import { readMqttTlsConfig } from '../services/mqttTlsListener';
import { memoryCollection, installStubs, seed, MemoryCollection } from './helpers/memoryModel';

const A = 'c4g-0000000000000a0a';
const B = 'c4g-0000000000000b0b';
const OWNER = new mongoose.Types.ObjectId();
const UUID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const tele = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ di: [0, 0, 0, 0], do: [0, 0, 0, 0], ai_v: [1, 2], ao_v: [0, 0], uptime_s: 100, ...over });

describe('protocol v2 wire format', () => {
  test('telemetry `proto` is accepted only as an integer 1–9', () => {
    const p = (v: unknown) => { const r = parseTelemetry(tele({ proto: v })); return r.ok ? r.telemetry.protocolVersion : 'invalid'; };
    assert.equal(p(2), 2);
    assert.equal(p(1), 1);
    for (const bad of [0, 10, '2', 2.5, null, -1]) assert.equal(p(bad), undefined, String(bad));
    const plain = parseTelemetry(tele());
    assert.ok(plain.ok && plain.telemetry.protocolVersion === undefined, 'prototype telemetry has no protocol version');
  });

  test('v1 keeps the prototype text payload; v2 is JSON carrying the command ID', () => {
    const dout = validateCommand({ channel: 'DO2', value: 1 });
    const aout = validateCommand({ channel: 'AO1', value: 1.65 });
    assert.ok(dout.ok && aout.ok);
    if (!dout.ok || !aout.ok) return;
    assert.equal(buildCommandPayload(dout.command, UUID, undefined), 'DO2=1');
    assert.equal(buildCommandPayload(dout.command, UUID, 1), 'DO2=1');
    assert.equal(buildCommandPayload(aout.command, UUID, 1), 'AO1=1.65');
    assert.deepEqual(JSON.parse(buildCommandPayload(dout.command, UUID, 2)), { id: UUID, ch: 'DO2', v: 1 });
    assert.deepEqual(JSON.parse(buildCommandPayload(aout.command, UUID, 2)), { id: UUID, ch: 'AO1', v: 1.65 });
    assert.ok(buildCommandPayload(aout.command, UUID, 2).length <= 128);
  });

  test('ACK parsing is strict', () => {
    assert.deepEqual(parseCommandAck(`{"id":"${UUID}","st":"ok"}`), { ok: true, ack: { commandId: UUID, accepted: true } });
    assert.deepEqual(parseCommandAck(`{"id":"${UUID}","st":"rejected","code":"bad_channel"}`),
      { ok: true, ack: { commandId: UUID, accepted: false, code: 'bad_channel' } });
    for (const bad of [
      '', 'nope', '[]', '{}', `{"id":"x","st":"ok"}`, `{"id":"${UUID}","st":"done"}`,
      `{"id":"${UUID}","st":"rejected","code":"Bad Code!"}`, `{"id":"${UUID}","st":"ok","code":7}`,
      `{"id":"${UUID}","st":"ok","pad":"${'x'.repeat(300)}"}`,
    ]) assert.equal(parseCommandAck(bad).ok, false, bad.slice(0, 40));
  });

  test('topic parser accepts state/cmd/ack only, for valid controller IDs', () => {
    assert.deepEqual(parseControllerTopic(ackTopic(A)), { controllerId: A, kind: 'ack' });
    assert.equal(parseControllerTopic(`controllers/${A}/status`), null);
    assert.equal(parseControllerTopic('controllers/not-an-id/ack'), null);
  });
});

describe('ACL for the ack topic', () => {
  const ctrlA: MqttIdentity = { kind: 'controller', controllerId: A };
  test('a controller may publish only its own state and ack', () => {
    assert.ok(decidePublish(ctrlA, stateTopic(A)));
    assert.ok(decidePublish(ctrlA, ackTopic(A)));
    assert.ok(!decidePublish(ctrlA, ackTopic(B)), 'cannot acknowledge another controller');
    assert.ok(!decidePublish(ctrlA, commandTopic(A)), 'cannot command itself');
  });
  test('nobody else may publish acks; nobody but the backend receives them', () => {
    assert.ok(!decidePublish({ kind: 'anonymous' }, ackTopic(A)));
    assert.ok(!decidePublish({ kind: 'internal' }, ackTopic(A)), 'backend cannot forge acks');
    assert.ok(!decideSubscribe({ kind: 'anonymous' }, 'controllers/+/ack'));
    assert.ok(!decideSubscribe(ctrlA, ackTopic(A)));
    assert.ok(!decideForward({ kind: 'anonymous' }, ackTopic(A)));
    assert.ok(!decideForward(ctrlA, ackTopic(A)));
    assert.ok(decideForward({ kind: 'internal' }, ackTopic(A)));
  });
});

describe('TLS listener: anonymous refusal and config', () => {
  const INTERNAL = { internalClientId: 'backend-publisher', internalUsername: 'spaceiot-backend-internal', internalPassword: 'internal-secret' };
  const run = (acl: ReturnType<typeof createControllerAcl>, client: any, user?: string, pw?: string) =>
    new Promise<{ ok: boolean | null; code?: number }>((r) => acl.authenticate(client, user, pw ? Buffer.from(pw) : undefined, (e, ok) => r({ ok, code: (e as any)?.returnCode })));

  test('restricted connection: anonymous refused, controller accepted; plain connection unchanged', async () => {
    const tlsConn = {};
    const acl = createControllerAcl({
      ...INTERNAL,
      verifyController: async (_id, pw) => pw === 'good-password-123',
      requireAuthenticated: (c) => c.conn === tlsConn,
      anonymous: 'telemetry-only',
    });
    assert.deepEqual(await run(acl, { id: 'legacy-esp32', conn: tlsConn }), { ok: false, code: 5 }, 'TLS listener refuses anonymous even in transition mode');
    assert.equal((await run(acl, { id: A, conn: tlsConn }, A, 'good-password-123')).ok, true);
    assert.equal((await run(acl, { id: 'legacy-esp32', conn: {} })).ok, true, 'plain listener: transition mode admits anonymous');
    const strict = createControllerAcl({ ...INTERNAL, verifyController: async () => false });
    assert.deepEqual(await run(strict, { id: 'legacy-esp32', conn: {} }), { ok: false, code: 5 }, 'default: anonymous refused on every listener');
  });

  test('a throwing restriction hook fails closed', async () => {
    const acl = createControllerAcl({ ...INTERNAL, verifyController: async () => false, requireAuthenticated: () => { throw new Error('x'); } });
    assert.equal((await run(acl, { id: 'legacy-esp32', conn: {} })).ok, false);
  });

  test('config: off by default, all-or-nothing, validated port', () => {
    assert.deepEqual(readMqttTlsConfig({}), { enabled: false });
    assert.ok('error' in readMqttTlsConfig({ MQTT_TLS_PORT: '8883' }));
    assert.ok('error' in readMqttTlsConfig({ MQTT_TLS_PORT: 'abc', MQTT_TLS_CERT_PATH: 'c', MQTT_TLS_KEY_PATH: 'k' }));
    assert.ok('error' in readMqttTlsConfig({ MQTT_PORT: '8883', MQTT_TLS_PORT: '8883', MQTT_TLS_CERT_PATH: 'c', MQTT_TLS_KEY_PATH: 'k' }));
    assert.deepEqual(readMqttTlsConfig({ MQTT_TLS_PORT: '8883', MQTT_TLS_CERT_PATH: '/c.pem', MQTT_TLS_KEY_PATH: '/k.pem' }),
      { enabled: true, port: 8883, certPath: '/c.pem', keyPath: '/k.pem' });
  });
});

describe('command lifecycle with acknowledgements', () => {
  let devices: MemoryCollection, commands: MemoryCollection, history: MemoryCollection;
  let restores: Array<() => void>;
  let svc: ControllerService;
  let published: Array<{ topic: string; payload: string }>;
  let emitted: Array<{ room: string; event: string; data: any }>;
  let offset = 0;
  let devA: any, devB: any;
  let rid = 0;
  let warn: typeof console.warn;
  const send = (payload: string, id = A) => svc.handleMessage(stateTopic(id), Buffer.from(payload));
  const ack = (payload: string, id = A) => svc.handleMessage(ackTopic(id), Buffer.from(payload));
  const issue = (device: any, channel: string, value: number) =>
    svc.issueCommand({ device, issuedBy: String(OWNER), channel, value, clientRequestId: `req-${String(++rid).padStart(8, '0')}` });
  const doc = (commandId: string) => commands.docs.find((c) => c.commandId === commandId);

  beforeEach(async () => {
    warn = console.warn; console.warn = () => undefined;
    devices = memoryCollection([['controller.controllerId']]);
    commands = memoryCollection([['commandId'], ['device', 'clientRequestId']]);
    history = memoryCollection();
    restores = [installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands), installStubs(ControllerTelemetry, history)];
    offset = 0; published = []; emitted = []; rid = 0;
    process.env.CONTROLLER_COMMANDS_ENABLED = 'true';
    const mk = (id: string) => seed(devices, {
      owner: OWNER, name: id, protocol: 'gsm', status: 'provisioning',
      controller: { controllerId: id, model: 'io-4di4do-2ai2ao', credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0 },
    });
    devA = await mk(A); devB = await mk(B);
    svc = new ControllerService();
    svc.init({
      now: () => Date.now() + offset,
      isBrokerConnected: () => true,
      emit: (room, event, data) => emitted.push({ room, event, data }),
      publish: async (topic, payload) => { published.push({ topic, payload }); },
    });
  });
  afterEach(() => {
    console.warn = warn;
    svc.reset();
    restores.forEach((r) => r());
    delete process.env.CONTROLLER_COMMANDS_ENABLED;
  });

  test('prototype firmware (no proto) still gets the exact text command and no ACK is expected', async () => {
    await send(tele());
    const { command } = await issue(devA, 'DO1', 1);
    assert.deepEqual(published, [{ topic: commandTopic(A), payload: 'DO1=1' }]);
    assert.equal(command.protocolVersion, 1);
    assert.equal(command.status, 'SENT');
  });

  test('v2: JSON command with the command ID; ACK → ACKNOWLEDGED; telemetry → CONFIRMED', async () => {
    await send(tele({ proto: 2 }));
    const t = emitted.find((e) => e.event === 'controllerTelemetry');
    assert.equal(t?.data.protocolVersion, 2, 'live telemetry event tells the UI the firmware protocol');
    const { command } = await issue(devA, 'DO1', 1);
    assert.deepEqual(JSON.parse(published[0].payload), { id: command.commandId, ch: 'DO1', v: 1 });
    assert.equal(doc(command.commandId).protocolVersion, 2);

    await ack(JSON.stringify({ id: command.commandId, st: 'ok' }));
    assert.equal(doc(command.commandId).status, 'ACKNOWLEDGED', 'ACK is not confirmation');
    assert.ok(doc(command.commandId).ackedAt);
    const upd = emitted.filter((e) => e.event === 'controllerCommandUpdate').at(-1);
    assert.equal(upd?.data.command.status, 'ACKNOWLEDGED');
    assert.equal(upd?.room, `controller:${devA._id}`);

    await send(tele({ proto: 2, do: [1, 0, 0, 0], uptime_s: 102 }));
    assert.equal(doc(command.commandId).status, 'CONFIRMED');
  });

  test('v2: ACK without matching telemetry still times out (an ACK never proves the output)', async () => {
    await send(tele({ proto: 2 }));
    const { command } = await issue(devA, 'DO3', 1);
    await ack(JSON.stringify({ id: command.commandId, st: 'ok' }));
    offset += 16_000;
    await svc.tick();
    assert.equal(doc(command.commandId).status, 'TIMEOUT');
  });

  test('v2: rejected ACK → REJECTED with code; later telemetry cannot confirm it', async () => {
    await send(tele({ proto: 2 }));
    const { command } = await issue(devA, 'AO1', 1.2);
    await ack(JSON.stringify({ id: command.commandId, st: 'rejected', code: 'value_out_of_range' }));
    const d = doc(command.commandId);
    assert.equal(d.status, 'REJECTED');
    assert.equal(d.rejectCode, 'value_out_of_range');
    assert.ok(d.resolvedAt);
    await send(tele({ proto: 2, ao_v: [1.2, 0], uptime_s: 104 }));
    assert.equal(doc(command.commandId).status, 'REJECTED');
  });

  test('duplicate, late, unknown and foreign ACKs never change a command', async () => {
    await send(tele({ proto: 2 }));
    await send(tele({ proto: 2 }), B);
    const { command } = await issue(devA, 'DO2', 1);
    await ack(JSON.stringify({ id: command.commandId, st: 'ok' }));
    await ack(JSON.stringify({ id: command.commandId, st: 'rejected', code: 'x' }));   // duplicate / contradicting
    assert.equal(doc(command.commandId).status, 'ACKNOWLEDGED');

    const other = await issue(devA, 'DO4', 1);
    await ack(JSON.stringify({ id: other.command.commandId, st: 'ok' }), B);            // controller B acks A's command
    assert.equal(doc(other.command.commandId).status, 'SENT', 'a controller cannot acknowledge another controller’s command');

    await ack(JSON.stringify({ id: UUID, st: 'ok' }));                                // unknown command id
    await ack('not json');
    offset += 16_000; await svc.tick();
    await ack(JSON.stringify({ id: other.command.commandId, st: 'ok' }));             // late (after TIMEOUT)
    assert.equal(doc(other.command.commandId).status, 'TIMEOUT');
  });

  test('reflashing back to prototype firmware switches commands back to text', async () => {
    await send(tele({ proto: 2 }));
    await send(tele({ uptime_s: 101 }));
    await issue(devA, 'DO1', 0);
    assert.equal(published.at(-1)?.payload, 'DO1=0');
  });

  test('inbound flood guard: a burst passes, sustained excess is dropped', async () => {
    const before = emitted.filter((e) => e.event === 'controllerTelemetry').length;
    for (let i = 0; i < 50; i++) await send(tele({ uptime_s: 100 + i }));
    const processed = emitted.filter((e) => e.event === 'controllerTelemetry').length - before;
    assert.equal(processed, TELEMETRY_BURST);
    offset += 1000;                      // 1 s later: TELEMETRY_RATE_PER_S tokens refilled
    await send(tele({ uptime_s: 200 }));
    assert.equal(emitted.filter((e) => e.event === 'controllerTelemetry').length - before, TELEMETRY_BURST + 1);
  });
});

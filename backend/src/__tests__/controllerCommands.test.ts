/**
 * 4G controller service: telemetry ingestion, command lifecycle, safety gate, status.
 * No database or broker — models are in-memory, publish is a recorder.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ControllerService, ControllerServiceError } from '../services/controllerService';
import { COMMAND_TIMEOUT_MS, OFFLINE_AFTER_MS, stateTopic, commandTopic, controllerRoom } from '../services/controllerProtocol';
import { memoryCollection, installStubs, seed, MemoryCollection } from './helpers/memoryModel';

const ID = 'c4g-00112233445566aa';
const OWNER = new mongoose.Types.ObjectId();

let devices: MemoryCollection, commands: MemoryCollection, history: MemoryCollection;
let restores: Array<() => void> = [];
let svc: ControllerService;
let offset = 0;
let published: Array<{ topic: string; payload: string }>;
let emitted: Array<{ room: string; event: string; data: any }>;
let brokerUp = true;
let publishFails = false;
let device: any;

const now = () => Date.now() + offset;
const advance = (ms: number) => { offset += ms; };

function telemetry(over: Partial<{ di: number[]; do: number[]; ai_v: number[]; ao_v: number[]; uptime_s: number }> = {}) {
  return JSON.stringify({ di: [0, 0, 0, 0], do: [0, 0, 0, 0], ai_v: [1.1, 2.2], ao_v: [0, 0], uptime_s: 100, ...over });
}
const send = (payload: string, id = ID) => svc.handleMessage(stateTopic(id), Buffer.from(payload));
const cmdDoc = (commandId: string) => commands.docs.find((c) => c.commandId === commandId);
let rid = 0;
const issue = (channel: string, value: number | boolean, clientRequestId = `req-${String(++rid).padStart(8, '0')}`) =>
  svc.issueCommand({ device, issuedBy: String(OWNER), channel, value, clientRequestId });

beforeEach(async () => {
  devices = memoryCollection([['controller.controllerId']]);
  commands = memoryCollection([['commandId'], ['device', 'clientRequestId']]);
  history = memoryCollection();
  restores = [installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands), installStubs(ControllerTelemetry, history)];
  offset = 0; published = []; emitted = []; brokerUp = true; publishFails = false; rid = 0;
  process.env.CONTROLLER_COMMANDS_ENABLED = 'true';

  device = await seed(devices, {
    owner: OWNER, name: 'Bench', protocol: 'gsm', status: 'provisioning',
    controller: { controllerId: ID, model: 'io-4di4do-2ai2ao', credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0 },
  });

  svc = new ControllerService();
  svc.init({
    now,
    isBrokerConnected: () => brokerUp,
    emit: (room, event, data) => emitted.push({ room, event, data }),
    publish: async (topic, payload) => {
      if (publishFails) throw new Error('broker rejected');
      published.push({ topic, payload });
    },
  });
});

afterEach(() => {
  svc.reset();
  restores.forEach((r) => r());
  delete process.env.CONTROLLER_COMMANDS_ENABLED;
});

describe('telemetry ingestion', () => {
  test('valid telemetry updates state, persists online status and emits ONLY to the device room', async () => {
    await send(telemetry({ di: [1, 0, 0, 0] }));
    const room = controllerRoom(String(device._id));
    assert.ok(emitted.length > 0);
    assert.ok(emitted.every((e) => e.room === room), 'no global emits');
    const t = emitted.find((e) => e.event === 'controllerTelemetry');
    assert.deepEqual(t?.data.state.di, [true, false, false, false]);
    assert.ok(emitted.some((e) => e.event === 'controllerStatus' && e.data.linkState === 'live'));
    assert.equal(devices.docs[0].status, 'online');
    assert.ok(devices.docs[0].controller.lastTelemetryAt);
    assert.equal(history.docs.length, 1);
  });

  test('telemetry for an unknown controller is dropped', async () => {
    await send(telemetry(), 'c4g-ffffffffffffffff');
    assert.equal(emitted.length, 0);
    assert.equal(history.docs.length, 0);
  });

  test('invalid telemetry is rejected: no emit, no status change, counter incremented', async () => {
    await send('{"di":[0,0],"do":"bad"}');
    assert.equal(emitted.length, 0);
    assert.equal(devices.docs[0].status, 'provisioning');
    assert.equal(devices.docs[0].controller.rejectedTelemetryCount, 1);
    assert.ok(devices.docs[0].controller.lastRejectReason);
  });

  test('messages on the command topic are ignored by ingestion', async () => {
    await svc.handleMessage(commandTopic(ID), Buffer.from('DO1=1'));
    assert.equal(emitted.length, 0);
  });

  test('goes offline after 30 s without telemetry (status persisted, room notified)', async () => {
    await send(telemetry());
    emitted = [];
    advance(OFFLINE_AFTER_MS + 1);
    await svc.tick();
    assert.equal(devices.docs[0].status, 'offline');
    assert.ok(emitted.some((e) => e.event === 'controllerStatus' && e.data.linkState === 'offline'));
  });
});

describe('safety gate', () => {
  for (const value of [undefined, 'false', 'TRUE', '1', 'yes', ' true']) {
    test(`commands disabled when CONTROLLER_COMMANDS_ENABLED=${JSON.stringify(value)} → 503 and ZERO publishes`, async () => {
      if (value === undefined) delete process.env.CONTROLLER_COMMANDS_ENABLED;
      else process.env.CONTROLLER_COMMANDS_ENABLED = value;
      await send(telemetry());
      await assert.rejects(issue('DO1', 1), (e: any) => e instanceof ControllerServiceError && e.status === 503 && e.code === 'COMMANDS_DISABLED');
      assert.equal(published.length, 0);
      assert.equal(commands.docs.length, 0, 'not even an audit record is created');
    });
  }

  test('refused when the controller is not live (never reported, or stale) → 409, zero publishes', async () => {
    await assert.rejects(issue('DO1', 1), (e: any) => e.status === 409 && e.code === 'CONTROLLER_NOT_LIVE');
    await send(telemetry());
    advance(7_000);
    await assert.rejects(issue('DO1', 1), (e: any) => e.code === 'CONTROLLER_NOT_LIVE');
    assert.equal(published.length, 0);
  });

  test('refused when the backend broker link is down → 503, FAILED audit record, zero publishes', async () => {
    await send(telemetry());
    brokerUp = false;
    await assert.rejects(issue('DO1', 1), (e: any) => e.status === 503 && e.code === 'BROKER_DISCONNECTED');
    assert.equal(published.length, 0);
    assert.equal(commands.docs[0].status, 'FAILED');
    assert.equal(commands.docs[0].failureReason, 'broker_disconnected');
  });

  test('invalid command values are rejected before anything is published', async () => {
    await send(telemetry());
    for (const [ch, v] of [['AO1', 3.31], ['AO1', -0.1], ['DO5', 1], ['DO1', 2]] as const) {
      await assert.rejects(issue(ch, v), (e: any) => e.status === 400);
    }
    await assert.rejects(svc.issueCommand({ device, issuedBy: String(OWNER), channel: 'DO1', value: 1, clientRequestId: 'x' }), (e: any) => e.code === 'INVALID_REQUEST_ID');
    assert.equal(published.length, 0);
  });
});

describe('command lifecycle', () => {
  test('publish success is SENT, not success; CONFIRMED only when telemetry reports the state', async () => {
    await send(telemetry());
    const { command } = await issue('DO1', 1);
    assert.deepEqual(published, [{ topic: commandTopic(ID), payload: 'DO1=1' }]);
    assert.equal(command.status, 'SENT');

    await send(telemetry({ do: [0, 0, 0, 0], uptime_s: 102 }));
    assert.equal(cmdDoc(command.commandId).status, 'SENT', 'non-matching telemetry keeps waiting');

    await send(telemetry({ do: [1, 0, 0, 0], uptime_s: 104 }));
    assert.equal(cmdDoc(command.commandId).status, 'CONFIRMED');
    assert.equal(cmdDoc(command.commandId).observedValue, 1);
    assert.ok(emitted.some((e) => e.event === 'controllerCommandUpdate' && e.data.command.status === 'CONFIRMED'));
  });

  test('AO confirms within ±0.02 V of the DAC-quantized value only', async () => {
    await send(telemetry());
    const { command } = await issue('AO1', 1.65);   // DAC code 128 → 1.6565 V → firmware reports 1.66
    assert.equal(published[0].payload, 'AO1=1.65');
    await send(telemetry({ ao_v: [1.6, 0], uptime_s: 102 }));
    assert.equal(cmdDoc(command.commandId).status, 'SENT');
    await send(telemetry({ ao_v: [1.66, 0], uptime_s: 104 }));
    assert.equal(cmdDoc(command.commandId).status, 'CONFIRMED');
  });

  test('times out after 15 s; a late matching telemetry does NOT turn it into CONFIRMED', async () => {
    await send(telemetry());
    const { command } = await issue('DO2', 1);
    advance(COMMAND_TIMEOUT_MS + 1);
    await svc.tick();
    assert.equal(cmdDoc(command.commandId).status, 'TIMEOUT');
    await send(telemetry({ do: [0, 1, 0, 0], uptime_s: 130 }));
    assert.equal(cmdDoc(command.commandId).status, 'TIMEOUT');
  });

  test('a reboot (uptime decreased) fails open commands instead of confirming them', async () => {
    await send(telemetry({ uptime_s: 500 }));
    const { command } = await issue('DO1', 0); // reboot resets DO to 0 — must NOT count as confirmation
    await send(telemetry({ uptime_s: 3 }));
    assert.equal(cmdDoc(command.commandId).status, 'FAILED');
    assert.equal(cmdDoc(command.commandId).failureReason, 'controller_rebooted');
    assert.ok(emitted.some((e) => e.event === 'controllerTelemetry' && e.data.rebooted === true));
  });

  test('broker publish failure marks the command FAILED', async () => {
    await send(telemetry());
    publishFails = true;
    const { command } = await issue('DO3', 1);
    assert.equal(command.status, 'FAILED');
    assert.equal(cmdDoc(command.commandId).failureReason, 'publish_failed');
  });

  test('a newer command on the same channel supersedes the open one', async () => {
    await send(telemetry());
    const first = await issue('DO4', 1);
    const second = await issue('DO4', 0);
    assert.equal(cmdDoc(first.command.commandId).status, 'SUPERSEDED');
    assert.equal(cmdDoc(second.command.commandId).status, 'SENT');
    assert.equal(published.length, 2);
  });

  test('idempotency: the same clientRequestId never publishes twice', async () => {
    await send(telemetry());
    const a = await issue('DO1', 1, 'same-request-0001');
    const b = await issue('DO1', 1, 'same-request-0001');
    assert.equal(published.length, 1);
    assert.equal(b.duplicate, true);
    assert.equal(a.command.commandId, b.command.commandId);
  });

  test('requesting the current state is flagged noChangeExpected', async () => {
    await send(telemetry({ do: [1, 0, 0, 0] }));
    const { command } = await issue('DO1', 1);
    assert.equal(command.noChangeExpected, true);
  });

  test('NO replay: reconnects, ticks and repeated telemetry never publish again', async () => {
    await send(telemetry());
    const { command } = await issue('DO1', 1);
    assert.equal(published.length, 1);
    brokerUp = false; await svc.tick();
    brokerUp = true; await svc.tick();
    advance(COMMAND_TIMEOUT_MS + 1); await svc.tick();
    await send(telemetry({ uptime_s: 200 }));
    await send(telemetry({ uptime_s: 1 }));      // reboot
    assert.equal(published.length, 1, 'exactly one publish, ever');
    assert.equal(cmdDoc(command.commandId).status, 'TIMEOUT');
  });

  test('deleting a device cancels open commands and drops later telemetry', async () => {
    await send(telemetry());
    const { command } = await issue('DO1', 1);
    await svc.cancelForDeletedDevice(String(device._id), ID);
    assert.equal(cmdDoc(command.commandId).status, 'CANCELLED');
    devices.docs.length = 0;
    emitted = [];
    await send(telemetry({ uptime_s: 300 }));
    assert.equal(emitted.length, 0);
  });
});

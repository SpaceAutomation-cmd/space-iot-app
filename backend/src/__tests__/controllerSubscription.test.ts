/**
 * CONTROLLER_MQTT_SUBSCRIBE opt-in: no controller subscription on external brokers unless
 * the flag is exactly "true"; refusals never crash startup; independent of commands.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import * as net from 'net';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import {
  subscribeControllerState, mqttJsSubscriber, controllerSubscriptionEnabled, CONTROLLER_STATE_TOPIC_FILTER,
  CONTROLLER_ACK_TOPIC_FILTER,
} from '../services/controllerSubscription';
import { ControllerService, ControllerServiceError, commandsEnabled } from '../services/controllerService';
import { validateEnv } from '../utils/validateEnv';

const saved = { sub: process.env.CONTROLLER_MQTT_SUBSCRIBE, cmd: process.env.CONTROLLER_COMMANDS_ENABLED };
const setFlag = (v: string | undefined) => {
  if (v === undefined) delete process.env.CONTROLLER_MQTT_SUBSCRIBE; else process.env.CONTROLLER_MQTT_SUBSCRIBE = v;
};
let warn: typeof console.warn, log: typeof console.log;

beforeEach(() => {
  warn = console.warn; log = console.log;
  console.warn = () => undefined; console.log = () => undefined;
  delete process.env.CONTROLLER_COMMANDS_ENABLED;
});
afterEach(() => {
  console.warn = warn; console.log = log;
  setFlag(saved.sub);
  if (saved.cmd === undefined) delete process.env.CONTROLLER_COMMANDS_ENABLED; else process.env.CONTROLLER_COMMANDS_ENABLED = saved.cmd;
});

function recorder() {
  const calls: string[] = [];
  return { calls, subscribe: async (filter: string) => { calls.push(filter); } };
}

describe('flag gating', () => {
  test('1. unset → no controller state subscription', async () => {
    setFlag(undefined);
    const r = recorder();
    assert.equal(await subscribeControllerState(r.subscribe, 'cloud'), 'disabled');
    assert.deepEqual(r.calls, []);
  });

  test('2. "false" → no subscription', async () => {
    setFlag('false');
    const r = recorder();
    assert.equal(await subscribeControllerState(r.subscribe, 'aws'), 'disabled');
    assert.deepEqual(r.calls, []);
  });

  for (const value of ['TRUE', 'True', '1', 'yes', ' true', 'true ', 'on', '']) {
    test(`3. ${JSON.stringify(value)} → no subscription`, async () => {
      setFlag(value);
      const r = recorder();
      assert.equal(controllerSubscriptionEnabled(), false);
      assert.equal(await subscribeControllerState(r.subscribe, 'cloud'), 'disabled');
      assert.deepEqual(r.calls, []);
    });
  }

  test('4. exact "true" → subscription attempted for controllers/+/state, then controllers/+/ack (no other filters)', async () => {
    setFlag('true');
    const r = recorder();
    assert.equal(await subscribeControllerState(r.subscribe, 'cloud'), 'subscribed');
    assert.deepEqual(r.calls, [CONTROLLER_STATE_TOPIC_FILTER, CONTROLLER_ACK_TOPIC_FILTER]);
    assert.equal(CONTROLLER_STATE_TOPIC_FILTER, 'controllers/+/state');
    assert.equal(CONTROLLER_ACK_TOPIC_FILTER, 'controllers/+/ack');
  });

  test('4b. a refused ACK subscription keeps state monitoring ("subscribed")', async () => {
    setFlag('true');
    const calls: string[] = [];
    const sub = async (f: string) => { calls.push(f); if (f === CONTROLLER_ACK_TOPIC_FILTER) throw new Error('not authorized'); };
    assert.equal(await subscribeControllerState(sub, 'cloud'), 'subscribed');
    assert.deepEqual(calls, [CONTROLLER_STATE_TOPIC_FILTER, CONTROLLER_ACK_TOPIC_FILTER]);
  });
});

describe('5. refusals and errors never crash startup', () => {
  beforeEach(() => setFlag('true'));

  test('rejected promise → "failed", no throw', async () => {
    assert.equal(await subscribeControllerState(async () => { throw new Error('not authorized'); }, 'aws'), 'failed');
  });

  test('synchronous throw → "failed", no throw', async () => {
    assert.equal(await subscribeControllerState(() => { throw new Error('boom'); }, 'aws'), 'failed');
  });

  test('mqtt.js adapter: SUBACK 0x80 refusal and callback errors are failures', async () => {
    const refused = { subscribe: (_t: string, _o: any, cb: any) => cb(null, [{ topic: 'x', qos: 128 }]) };
    const errored = { subscribe: (_t: string, _o: any, cb: any) => cb(new Error('connection closed')) };
    const empty = { subscribe: (_t: string, _o: any, cb: any) => cb(null, []) };
    const granted = { subscribe: (_t: string, _o: any, cb: any) => cb(null, [{ topic: 'x', qos: 1 }]) };
    assert.equal(await subscribeControllerState(mqttJsSubscriber(refused), 'cloud'), 'failed');
    assert.equal(await subscribeControllerState(mqttJsSubscriber(errored), 'cloud'), 'failed');
    assert.equal(await subscribeControllerState(mqttJsSubscriber(empty), 'cloud'), 'failed');
    assert.equal(await subscribeControllerState(mqttJsSubscriber(granted), 'cloud'), 'subscribed');
  });

  test('real broker refusal (in-process Aedes on 127.0.0.1): client stays connected, legacy topics keep working', async () => {
    const aedes: any = await Aedes.createBroker();
    aedes.authorizeSubscribe = (_c: any, sub: any, cb: any) =>
      sub.topic.startsWith('controllers/') ? cb(null, null) : cb(null, sub);
    const server = net.createServer(aedes.handle);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `mqtt://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    const client = mqtt.connect(url, { reconnectPeriod: 0, clientId: `test-${crypto.randomBytes(3).toString('hex')}` });
    try {
      await new Promise<void>((r, j) => { client.once('connect', () => r()); client.once('error', j); });
      await new Promise<void>((r) => client.subscribe('devices/+/data', { qos: 0 }, () => r()));

      assert.equal(await subscribeControllerState(mqttJsSubscriber(client), 'cloud'), 'failed');
      assert.equal(client.connected, true, 'refusal must not disconnect the backend client');

      const got = new Promise<string>((r) => client.once('message', (t) => r(t)));
      client.publish('devices/legacy-1/data', '{"temperature":21}', { qos: 0 });
      assert.equal(await got, 'devices/legacy-1/data');
    } finally {
      client.end(true);
      await new Promise<void>((r) => aedes.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('env validation: an unrecognised CONTROLLER_MQTT_SUBSCRIBE value warns but does not abort startup', () => {
    const env = { ...process.env };
    const realExit = process.exit;
    let exitCode: number | undefined;
    (process as any).exit = (code: number) => { exitCode = code; throw new Error('process.exit called'); };
    try {
      Object.assign(process.env, {
        MONGODB_URI: 'mongodb://localhost/test', GOOGLE_CLIENT_ID: 'x', FRONTEND_URL: 'http://localhost:4000',
        JWT_SECRET: crypto.randomBytes(64).toString('hex'), WIFI_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
        MQTT_MODE: 'local', CONTROLLER_MQTT_SUBSCRIBE: 'TRUE',
      });
      delete process.env.CONTROLLER_COMMANDS_ENABLED;
      delete process.env.JWT_REFRESH_SECRET;
      assert.doesNotThrow(() => validateEnv());
      assert.equal(exitCode, undefined);
      assert.equal(controllerSubscriptionEnabled(), false);
    } finally {
      (process as any).exit = realExit;
      process.env = env;
    }
  });
});

describe('6. commands remain independently controlled', () => {
  test('subscription enabled does NOT enable commands (503, zero publishes)', async () => {
    setFlag('true');
    delete process.env.CONTROLLER_COMMANDS_ENABLED;
    assert.equal(commandsEnabled(), false);
    const published: string[] = [];
    const svc = new ControllerService();
    svc.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async (t) => { published.push(t); } });
    const device = { _id: 'd1', owner: 'u1', controller: { controllerId: 'c4g-0123456789abcdef', lastTelemetryAt: new Date() } };
    await assert.rejects(
      svc.issueCommand({ device, issuedBy: 'u1', channel: 'DO1', value: 1, clientRequestId: 'independent-1' }),
      (e: any) => e instanceof ControllerServiceError && e.code === 'COMMANDS_DISABLED'
    );
    assert.deepEqual(published, []);
    svc.reset();
  });

  test('commands enabled does NOT enable the subscription', async () => {
    setFlag(undefined);
    process.env.CONTROLLER_COMMANDS_ENABLED = 'true';
    const r = recorder();
    assert.equal(await subscribeControllerState(r.subscribe, 'cloud'), 'disabled');
    assert.deepEqual(r.calls, []);
  });
});

/**
 * MQTT ACL tests: pure decision table + an end-to-end run against an in-process Aedes
 * broker bound to 127.0.0.1 on an ephemeral port (no external/live broker is used).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as net from 'net';
import Aedes from 'aedes';
import mqtt from 'mqtt';
import {
  decidePublish, decideSubscribe, decideForward, createControllerAcl, applyControllerAcl, MqttIdentity,
} from '../services/mqttAcl';

const A = 'c4g-aaaaaaaaaaaaaaaa';
const B = 'c4g-bbbbbbbbbbbbbbbb';
const PW_A = 'pw-for-controller-a-0123456789';
const PW_B = 'pw-for-controller-b-0123456789';
const INTERNAL = { internalClientId: 'backend-publisher', internalUsername: 'spaceiot-backend-internal', internalPassword: 'internal-secret-xyz' };

const ctrlA: MqttIdentity = { kind: 'controller', controllerId: A };
const internal: MqttIdentity = { kind: 'internal' };
const anon: MqttIdentity = { kind: 'anonymous' };

describe('ACL decision table', () => {
  test('controller may publish only its own state topic', () => {
    assert.ok(decidePublish(ctrlA, `controllers/${A}/state`));
    assert.ok(!decidePublish(ctrlA, `controllers/${B}/state`));
    assert.ok(!decidePublish(ctrlA, `controllers/${A}/cmd`));
    assert.ok(!decidePublish(ctrlA, 'devices/x/data'));
    assert.ok(!decidePublish(ctrlA, 'manifolds/m/status'));
  });

  test('controller may subscribe only to its own command topic (no wildcards)', () => {
    assert.ok(decideSubscribe(ctrlA, `controllers/${A}/cmd`));
    for (const f of [`controllers/${B}/cmd`, 'controllers/+/cmd', 'controllers/#', '#', `controllers/${A}/state`, 'devices/+/data']) {
      assert.ok(!decideSubscribe(ctrlA, f), f);
    }
  });

  test('anonymous clients keep legacy topics but get nothing in the controller namespace', () => {
    assert.ok(decidePublish(anon, 'devices/x/data'));
    assert.ok(decidePublish(anon, 'gsm/x/data'));
    assert.ok(!decidePublish(anon, `controllers/${A}/cmd`));
    assert.ok(!decidePublish(anon, `controllers/${A}/state`));
    assert.ok(decideSubscribe(anon, 'devices/+/data'));
    assert.ok(decideSubscribe(anon, '#'));                 // allowed, but…
    assert.ok(!decideForward(anon, `controllers/${A}/cmd`)); // …never receives controller traffic
    assert.ok(!decideForward(anon, `controllers/${A}/state`));
    assert.ok(!decideSubscribe(anon, 'controllers/+/state'));
    assert.ok(decideForward(anon, 'devices/x/data'));
  });

  test('internal publisher may send commands but not fake controller state', () => {
    assert.ok(decidePublish(internal, `controllers/${A}/cmd`));
    assert.ok(!decidePublish(internal, `controllers/${A}/state`));
    assert.ok(decidePublish(internal, 'devices/x/control'));
  });

  test('controller receives only its own command topic', () => {
    assert.ok(decideForward(ctrlA, `controllers/${A}/cmd`));
    assert.ok(!decideForward(ctrlA, `controllers/${B}/cmd`));
    assert.ok(!decideForward(ctrlA, 'devices/x/control'));
  });
});

describe('identity resolution', () => {
  const acl = createControllerAcl({
    ...INTERNAL,
    verifyController: async (id, pw) => (id === A && pw === PW_A) || (id === B && pw === PW_B),
  });

  test('valid controller credentials with matching client ID', async () => {
    assert.deepEqual(await acl.resolveIdentity(A, A, PW_A), ctrlA);
  });
  test('wrong password, mismatched client ID, missing credentials and spoofed IDs are rejected', async () => {
    for (const [cid, user, pw] of [
      [A, A, 'wrong'], [A, B, PW_B], [B, A, PW_A], [A, undefined, undefined], ['random-client', A, PW_A],
    ] as const) {
      const r = await acl.resolveIdentity(cid, user, pw);
      assert.ok(r instanceof Error, `${cid}/${user}`);
    }
  });
  test('internal identity requires the exact client ID, username and secret', async () => {
    assert.deepEqual(await acl.resolveIdentity(INTERNAL.internalClientId, INTERNAL.internalUsername, INTERNAL.internalPassword), internal);
    assert.ok((await acl.resolveIdentity(INTERNAL.internalClientId, undefined, undefined)) instanceof Error);
    assert.ok((await acl.resolveIdentity('other', INTERNAL.internalUsername, INTERNAL.internalPassword)) instanceof Error);
    assert.ok((await acl.resolveIdentity(INTERNAL.internalClientId, INTERNAL.internalUsername, 'nope')) instanceof Error);
  });
  test('legacy clients without credentials remain anonymous', async () => {
    assert.deepEqual(await acl.resolveIdentity('ESP32-123abc', undefined, undefined), anon);
    assert.deepEqual(await acl.resolveIdentity('ESP32-123abc', 'shared-user', 'shared-pass'), anon);
  });
  test('verifyController errors fail closed', async () => {
    const throwing = createControllerAcl({ ...INTERNAL, verifyController: async () => { throw new Error('db down'); } });
    assert.ok((await throwing.resolveIdentity(A, A, PW_A)) instanceof Error);
  });
});

// ─── End-to-end against an in-process broker ─────────────────────────────────

describe('end-to-end with in-process Aedes (127.0.0.1, ephemeral port)', () => {
  let aedes: any;
  let server: net.Server;
  let url = '';
  const processed: string[] = [];
  const clients: mqtt.MqttClient[] = [];

  before(async () => {
    aedes = new (Aedes as any)();
    applyControllerAcl(aedes, createControllerAcl({
      ...INTERNAL,
      verifyController: async (id, pw) => (id === A && pw === PW_A) || (id === B && pw === PW_B),
    }));
    aedes.on('publish', (packet: any, client: any) => { if (client) processed.push(packet.topic); });
    server = net.createServer(aedes.handle);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `mqtt://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  });

  after(async () => {
    for (const c of clients) c.end(true);
    await new Promise<void>((r) => aedes.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });

  function connect(opts: mqtt.IClientOptions): Promise<{ client: mqtt.MqttClient; ok: boolean }> {
    return new Promise((resolve) => {
      const client = mqtt.connect(url, { reconnectPeriod: 0, connectTimeout: 3000, ...opts });
      clients.push(client);
      client.once('connect', () => resolve({ client, ok: true }));
      client.once('error', () => resolve({ client, ok: false }));
      client.once('close', () => resolve({ client, ok: false }));
    });
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test('spoofing a controller or the backend client ID is refused at CONNECT', async () => {
    assert.equal((await connect({ clientId: A })).ok, false);                                      // no credentials
    assert.equal((await connect({ clientId: A, username: A, password: 'wrong' })).ok, false);
    assert.equal((await connect({ clientId: INTERNAL.internalClientId })).ok, false);
  });

  test('routing: controller gets only its own commands; wildcard listeners see no controller traffic', async () => {
    const ctrl = await connect({ clientId: A, username: A, password: PW_A });
    const other = await connect({ clientId: B, username: B, password: PW_B });
    const backend = await connect({ clientId: INTERNAL.internalClientId, username: INTERNAL.internalUsername, password: INTERNAL.internalPassword });
    const snoop = await connect({ clientId: 'legacy-esp32' });
    assert.ok(ctrl.ok && other.ok && backend.ok && snoop.ok);

    const ctrlGot: string[] = [], otherGot: string[] = [], snoopGot: string[] = [];
    ctrl.client.on('message', (t, p) => ctrlGot.push(`${t}|${p}`));
    other.client.on('message', (t) => otherGot.push(t));
    snoop.client.on('message', (t) => snoopGot.push(t));

    await new Promise<void>((r) => ctrl.client.subscribe(`controllers/${A}/cmd`, { qos: 0 }, () => r()));
    await new Promise<void>((r) => other.client.subscribe(`controllers/${B}/cmd`, { qos: 0 }, () => r()));
    await new Promise<void>((r) => snoop.client.subscribe('#', { qos: 0 }, () => r()));
    // A controller trying to listen to someone else's commands gets a failed SUBACK.
    const granted = await new Promise<any[]>((r) => ctrl.client.subscribe(`controllers/${B}/cmd`, { qos: 0 }, (_e, g) => r(g ?? [])));
    assert.equal(granted[0]?.qos, 128);

    backend.client.publish(`controllers/${A}/cmd`, 'DO1=1', { qos: 0 });
    ctrl.client.publish(`controllers/${A}/state`, '{"di":[0,0,0,0]}', { qos: 0 });
    snoop.client.publish('devices/legacy/data', '{"temperature":1}', { qos: 0 });
    await sleep(300);

    assert.deepEqual(ctrlGot, [`controllers/${A}/cmd|DO1=1`]);
    assert.deepEqual(otherGot, []);
    assert.ok(snoopGot.includes('devices/legacy/data'), 'legacy traffic still flows');
    assert.ok(!snoopGot.some((t) => t.startsWith('controllers/')), 'wildcard subscriber must not see controller traffic');
    assert.ok(processed.includes(`controllers/${A}/state`), 'backend sees the controller state publish');
    assert.ok(processed.includes('devices/legacy/data'));
  });

  test('unauthorized publishes are dropped (and never reach the controller)', async () => {
    const ctrl = await connect({ clientId: A, username: A, password: PW_A });
    const ctrlGot: string[] = [];
    ctrl.client.on('message', (t) => ctrlGot.push(t));
    await new Promise<void>((r) => ctrl.client.subscribe(`controllers/${A}/cmd`, { qos: 0 }, () => r()));

    const countState = () => processed.filter((t) => t === `controllers/${A}/state`).length;
    const stateBefore = countState();
    const cmdBefore = processed.filter((t) => t === `controllers/${A}/cmd`).length;

    const attacker = await connect({ clientId: 'attacker' });
    attacker.client.publish(`controllers/${A}/cmd`, 'DO1=1', { qos: 0 });
    const imposter = await connect({ clientId: B, username: B, password: PW_B });
    imposter.client.publish(`controllers/${A}/state`, '{}', { qos: 0 });
    await sleep(300);

    assert.deepEqual(ctrlGot, [], 'controller must not receive an unauthorized command');
    assert.equal(countState(), stateBefore, 'imposter state must not be processed');
    assert.equal(processed.filter((t) => t === `controllers/${A}/cmd`).length, cmdBefore, 'attacker command must not be processed');
  });
});

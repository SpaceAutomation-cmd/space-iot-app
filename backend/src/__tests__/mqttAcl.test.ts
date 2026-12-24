/**
 * MQTT ACL tests: pure decision table + an end-to-end run against an in-process Aedes
 * broker bound to 127.0.0.1 on an ephemeral port (no external/live broker is used).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as net from 'net';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import {
  decidePublish, decideSubscribe, decideForward, createControllerAcl, applyControllerAcl, MqttIdentity,
} from '../services/mqttAcl';

const A = 'c4g-aaaaaaaaaaaaaaaa';
const B = 'c4g-bbbbbbbbbbbbbbbb';
const PW_A = 'pw-for-controller-a-0123456789';
const PW_B = 'pw-for-controller-b-0123456789';
const DEV = 'd'.repeat(24);                 // ESP32 deviceId (Device._id hex)
const DEV_KEY = 'esp32-api-key-0123456789abcdef';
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

  test('anonymous (default deny): no publish, subscribe or delivery anywhere', () => {
    for (const t of ['devices/x/data', 'gsm/x/data', 'devices/x/control', 'manifolds/m1/command', `controllers/${A}/cmd`]) {
      assert.ok(!decidePublish(anon, t), t);
      assert.ok(!decideForward(anon, t), t);
    }
    for (const f of ['#', 'devices/+/data', 'devices/x/control', 'controllers/+/state']) assert.ok(!decideSubscribe(anon, f), f);
  });

  test("anonymous 'telemetry-only' transition mode: telemetry publish only, never commands, never subscribe", () => {
    for (const t of ['devices/x/data', 'devices/x/online', 'manifolds/m1/status', 'manifolds/m1/ack', 'gsm/x/data', 'gsm/x/location']) {
      assert.ok(decidePublish(anon, t, 'telemetry-only'), t);
    }
    for (const t of ['devices/x/control', 'manifolds/m1/command', `controllers/${A}/cmd`, `controllers/${A}/state`, 'devices/+/data', 'devices/x/data/extra', 'other/x/data']) {
      assert.ok(!decidePublish(anon, t, 'telemetry-only'), t);
    }
    assert.ok(!decideSubscribe(anon, '#'));
    assert.ok(!decideForward(anon, 'devices/x/control'));
  });

  test('ESP32 device: own telemetry and own command topics only (plus its linked manifolds)', () => {
    const dev = { kind: 'device' as const, deviceId: 'a'.repeat(24), manifoldIds: ['MAN-1'] };
    const other = 'b'.repeat(24);
    for (const t of [`devices/${dev.deviceId}/data`, `devices/${dev.deviceId}/online`, 'manifolds/MAN-1/status', 'manifolds/MAN-1/ack']) assert.ok(decidePublish(dev, t), t);
    for (const t of [`devices/${dev.deviceId}/control`, `devices/${other}/data`, `devices/${other}/control`, 'manifolds/MAN-1/command', 'manifolds/MAN-2/status', `controllers/${A}/state`]) {
      assert.ok(!decidePublish(dev, t), t);
    }
    assert.ok(decideSubscribe(dev, `devices/${dev.deviceId}/control`));
    assert.ok(decideSubscribe(dev, 'manifolds/MAN-1/command'));
    for (const f of ['#', 'devices/+/control', `devices/${other}/control`, 'manifolds/MAN-2/command', `devices/${dev.deviceId}/data`]) assert.ok(!decideSubscribe(dev, f), f);
    assert.ok(decideForward(dev, `devices/${dev.deviceId}/control`));
    assert.ok(!decideForward(dev, `devices/${other}/control`));
  });

  test('ESP32 device: control ACKs on its own ack topic; manifold config reaches only its manifolds (H-02, M-07)', () => {
    const dev = { kind: 'device' as const, deviceId: 'a'.repeat(24), manifoldIds: ['MAN-1'] };
    const other = 'b'.repeat(24);
    assert.ok(decidePublish(dev, `devices/${dev.deviceId}/ack`));
    assert.ok(!decidePublish(dev, `devices/${other}/ack`), 'no ACKs for another device');
    assert.ok(!decidePublish({ kind: 'anonymous' }, `devices/${dev.deviceId}/ack`, 'telemetry-only'), 'anonymous clients cannot ACK');
    assert.ok(decideSubscribe(dev, 'manifolds/MAN-1/config'));
    assert.ok(decideForward(dev, 'manifolds/MAN-1/config'));
    for (const t of ['manifolds/MAN-2/config', 'manifolds/+/config']) {
      assert.ok(!decideSubscribe(dev, t), t);
      assert.ok(!decideForward(dev, t), t);
    }
    assert.ok(!decidePublish(dev, 'manifolds/MAN-1/config'), 'devices cannot publish config');
    assert.ok(!decideSubscribe({ kind: 'anonymous' }, 'manifolds/MAN-1/config'));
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
  test('clients without a recognised identity are refused by default (incl. shared broker credentials)', async () => {
    for (const r of [await acl.resolveIdentity('ESP32-123abc', undefined, undefined), await acl.resolveIdentity('ESP32-123abc', 'shared-user', 'shared-pass')]) {
      assert.ok(r instanceof Error);
      assert.equal((r as any).reason, 'anonymous_not_allowed');
    }
    const legacy = createControllerAcl({ ...INTERNAL, verifyController: async () => false, anonymous: 'telemetry-only' });
    assert.deepEqual(await legacy.resolveIdentity('ESP32-123abc', undefined, undefined), anon);
  });

  test('device identity: deviceId + apiKey; the device ID format is reserved', async () => {
    const id = 'c'.repeat(24);
    const devAcl = createControllerAcl({
      ...INTERNAL, verifyController: async () => false, anonymous: 'telemetry-only',
      verifyDevice: async (d, pw) => (d === id && pw === 'api-key-ok' ? { ok: true, manifoldIds: ['MAN-9'] } : { ok: false }),
    });
    assert.deepEqual(await devAcl.resolveIdentity(id, id, 'api-key-ok'), { kind: 'device', deviceId: id, manifoldIds: ['MAN-9'] });
    // Even in telemetry-only mode a device-format client ID never falls back to anonymous.
    for (const [cid, user, pw] of [[id, id, 'wrong'], [id, undefined, undefined], [id, 'someone', 'api-key-ok'], ['x', id, 'api-key-ok']] as const) {
      assert.ok((await devAcl.resolveIdentity(cid, user, pw)) instanceof Error, `${cid}/${user}`);
    }
    const throwing = createControllerAcl({ ...INTERNAL, verifyController: async () => false, verifyDevice: async () => { throw new Error('db'); } });
    assert.ok((await throwing.resolveIdentity(id, id, 'api-key-ok')) instanceof Error, 'fails closed');
  });
  test('verifyController errors fail closed', async () => {
    const throwing = createControllerAcl({ ...INTERNAL, verifyController: async () => { throw new Error('db down'); } });
    assert.ok((await throwing.resolveIdentity(A, A, PW_A)) instanceof Error);
  });
});

describe('refusal reason categories (D3.3)', () => {
  const verdicts: Record<string, any> = {
    [A]: { ok: true, deviceId: 'dev-a' },
    [B]: { ok: false, reason: 'credentials_not_issued', deviceId: 'dev-b' },
  };
  const acl = createControllerAcl({
    ...INTERNAL,
    verifyController: async (id, pw) => (id === A ? (pw === PW_A ? verdicts[A] : { ok: false, reason: 'bad_credentials', deviceId: 'dev-a' }) : verdicts[id] ?? { ok: false, reason: 'unknown_controller' }),
  });
  const reasonOf = async (cid: string, user?: string, pw?: string) => ((await acl.resolveIdentity(cid, user, pw)) as any).reason;

  test('each refusal carries a safe category and the same CONNACK return code', async () => {
    assert.equal(await reasonOf(A, A, 'wrong'), 'bad_credentials');
    assert.equal(await reasonOf(B, B, 'x'), 'credentials_not_issued');
    assert.equal(await reasonOf('c4g-0000000000000000', 'c4g-0000000000000000', 'x'), 'unknown_controller');
    assert.equal(await reasonOf(A, B, PW_B), 'identity_mismatch');
    assert.equal(await reasonOf(A, undefined, undefined), 'missing_credentials');
    assert.equal(await reasonOf(INTERNAL.internalClientId, undefined, undefined), 'reserved_identity');
    for (const args of [[A, A, 'wrong'], [B, B, 'x'], [A, B, PW_B], [A, undefined, undefined]] as const) {
      const r: any = await acl.resolveIdentity(args[0], args[1], args[2]);
      assert.equal(r.returnCode, 4);
      assert.ok(!JSON.stringify({ ...r, message: r.message }).includes('wrong'), 'password never in the error');
    }
  });

  test('legacy boolean verifiers still work (false = bad_credentials, throw = internal_error)', async () => {
    const boolAcl = createControllerAcl({ ...INTERNAL, verifyController: async (_id, pw) => pw === PW_A });
    assert.deepEqual(await boolAcl.resolveIdentity(A, A, PW_A), ctrlA);
    assert.equal(((await boolAcl.resolveIdentity(A, A, 'no')) as any).reason, 'bad_credentials');
    const throwing = createControllerAcl({ ...INTERNAL, verifyController: async () => { throw new Error('db down'); } });
    assert.equal(((await throwing.resolveIdentity(A, A, PW_A)) as any).reason, 'internal_error');
  });

  test('hooks receive categories (never passwords) and a throwing hook never changes the outcome', async () => {
    const seen: any[] = [];
    const hooked = createControllerAcl({
      ...INTERNAL,
      verifyController: async (_id, pw) => (pw === PW_A ? { ok: true, deviceId: 'dev-a' } : { ok: false, reason: 'bad_credentials', deviceId: 'dev-a' }),
      onControllerAuthenticated: (_c, id, dev) => { seen.push({ ok: id, dev }); throw new Error('hook bug'); },
      onControllerAuthFailure: (f) => { seen.push(f); throw new Error('hook bug'); },
    });
    const run = (user: string, pw: string) => new Promise<boolean | null>((r) =>
      hooked.authenticate({ id: A }, user, Buffer.from(pw), (_e, ok) => r(ok)));
    assert.equal(await run(A, PW_A), true);
    assert.equal(await run(A, 'wrong-password-zz'), false);
    assert.deepEqual(seen, [{ ok: A, dev: 'dev-a' }, { controllerId: A, reason: 'bad_credentials', deviceId: 'dev-a' }]);
    assert.ok(!JSON.stringify(seen).includes('wrong-password-zz'));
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
    aedes = await Aedes.createBroker();
    applyControllerAcl(aedes, createControllerAcl({
      ...INTERNAL,
      verifyController: async (id, pw) => (id === A && pw === PW_A) || (id === B && pw === PW_B),
      verifyDevice: async (id, pw) => (id === DEV && pw === DEV_KEY ? { ok: true, manifoldIds: ['MAN-1'] } : { ok: false }),
      anonymous: 'telemetry-only',   // transition mode; default-deny is covered below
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
    const snoop = await connect({ clientId: 'legacy-esp32' });   // anonymous, telemetry-only mode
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
    assert.deepEqual(snoopGot, [], 'anonymous clients cannot subscribe to anything (not even #)');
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

  test('C2: anonymous clients cannot command relays or valves (devices/+/control, manifolds/+/command)', async () => {
    const dev = await connect({ clientId: DEV, username: DEV, password: DEV_KEY });
    assert.ok(dev.ok, 'device logs in with deviceId + apiKey');
    const devGot: string[] = [];
    dev.client.on('message', (t) => devGot.push(t));
    await new Promise<void>((r) => dev.client.subscribe([`devices/${DEV}/control`, 'manifolds/MAN-1/command'], { qos: 0 }, () => r()));

    const attacker = await connect({ clientId: 'anon-attacker' });
    assert.ok(attacker.ok, 'transition mode admits the anonymous client…');
    const before = processed.length;
    // Allowed actions first: Aedes disconnects a client on its first unauthorized publish.
    const granted = await new Promise<any[]>((r) => attacker.client.subscribe(`devices/${DEV}/control`, { qos: 0 }, (_e, g) => r(g ?? [])));
    attacker.client.publish(`devices/${DEV}/data`, '{"pressure":1}', { qos: 0 });   // telemetry is allowed
    await sleep(150);
    attacker.client.publish(`devices/${DEV}/control`, '{"relay":1,"state":true}', { qos: 0 });
    const attacker2 = await connect({ clientId: 'anon-attacker-2' });
    attacker2.client.publish('manifolds/MAN-1/command', '{"action":"OPEN"}', { qos: 0 });
    await sleep(300);

    assert.equal(granted[0]?.qos, 128, '…but it cannot subscribe to command topics');
    assert.deepEqual(devGot, [], 'the device never receives an anonymous command');
    const after = processed.slice(before);
    assert.ok(!after.includes(`devices/${DEV}/control`) && !after.includes('manifolds/MAN-1/command'), 'commands never reach the backend either');
    assert.ok(after.includes(`devices/${DEV}/data`), 'legacy telemetry still accepted in transition mode');
  });

  test("device: receives only its own commands; cannot publish commands or other devices' telemetry", async () => {
    const dev = await connect({ clientId: DEV, username: DEV, password: DEV_KEY });
    const backend = await connect({ clientId: INTERNAL.internalClientId, username: INTERNAL.internalUsername, password: INTERNAL.internalPassword });
    assert.ok(dev.ok && backend.ok);
    const devGot: string[] = [];
    dev.client.on('message', (t) => devGot.push(t));
    await new Promise<void>((r) => dev.client.subscribe([`devices/${DEV}/control`, 'manifolds/MAN-1/command'], { qos: 0 }, () => r()));
    const denied = await new Promise<any[]>((r) => dev.client.subscribe(`devices/${'e'.repeat(24)}/control`, { qos: 0 }, (_e, g) => r(g ?? [])));
    assert.equal(denied[0]?.qos, 128);

    const before = processed.length;
    backend.client.publish(`devices/${DEV}/control`, '{"relay":1}', { qos: 0 });
    backend.client.publish('manifolds/MAN-1/command', '{"a":1}', { qos: 0 });
    backend.client.publish(`devices/${'e'.repeat(24)}/control`, '{"relay":1}', { qos: 0 });
    dev.client.publish(`devices/${DEV}/data`, '{}', { qos: 0 });   // allowed (sent first: a refused publish disconnects)
    await sleep(300);
    const spoofer = await connect({ clientId: DEV, username: DEV, password: DEV_KEY });   // takes over the session
    spoofer.client.publish(`devices/${'e'.repeat(24)}/data`, '{}', { qos: 0 });
    const selfCommander = await connect({ clientId: DEV, username: DEV, password: DEV_KEY });
    selfCommander.client.publish(`devices/${DEV}/control`, '{}', { qos: 0 });
    await sleep(300);

    assert.deepEqual(devGot.sort(), [`devices/${DEV}/control`, 'manifolds/MAN-1/command'].sort());
    const after = processed.slice(before);
    assert.ok(!after.includes(`devices/${'e'.repeat(24)}/data`), 'no spoofing another device');
    assert.equal(after.filter((t) => t === `devices/${DEV}/control`).length, 1, "only the backend command, not the device's own");
    assert.ok(after.includes(`devices/${DEV}/data`));
    assert.equal((await connect({ clientId: DEV, username: DEV, password: 'wrong-key' })).ok, false, 'wrong apiKey refused');
  });
});

describe('default-deny broker (no transition mode)', () => {
  test('anonymous clients are refused at CONNECT; devices and the backend still connect', async () => {
    const aedes: any = await Aedes.createBroker();
    applyControllerAcl(aedes, createControllerAcl({
      ...INTERNAL,
      verifyController: async () => false,
      verifyDevice: async (id, pw) => (id === DEV && pw === DEV_KEY ? { ok: true, manifoldIds: [] } : { ok: false }),
    }));
    const server = net.createServer(aedes.handle);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `mqtt://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    const opened: mqtt.MqttClient[] = [];
    const tryConnect = (opts: mqtt.IClientOptions) => new Promise<boolean>((resolve) => {
      const c = mqtt.connect(url, { reconnectPeriod: 0, connectTimeout: 3000, ...opts });
      opened.push(c);
      c.once('connect', () => resolve(true));
      c.once('error', () => resolve(false));
      c.once('close', () => resolve(false));
    });
    try {
      assert.equal(await tryConnect({ clientId: 'legacy-esp32' }), false);
      assert.equal(await tryConnect({ clientId: 'legacy-esp32', username: 'shared-user', password: 'shared-pass' }), false);
      assert.equal(await tryConnect({ clientId: DEV, username: DEV, password: DEV_KEY }), true);
      assert.equal(await tryConnect({ clientId: INTERNAL.internalClientId, username: INTERNAL.internalUsername, password: INTERNAL.internalPassword }), true);
    } finally {
      for (const c of opened) c.end(true);
      await new Promise<void>((r) => aedes.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

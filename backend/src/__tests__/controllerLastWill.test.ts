/**
 * Audit Fix Batch B — firmware hardening and its backend counterpart:
 *  - FW-04  the 4G firmware registers an MQTT last will ("offline" on controllers/{id}/state, QoS 0,
 *           not retained) before connecting; the backend marks the controller offline as soon as the
 *           broker delivers it, blocks commands, never counts it as rejected telemetry, and goes back
 *           to live on the next valid telemetry.
 *  - FW-03  FAILSAFE_AFTER_S falls back to 300 s when config.h does not define it.
 *  - FW-02  scada_device.ino verifies TLS certificates (setCACert, no setInsecure).
 * The firmware checks read the sketch sources (no toolchain here); config.example.h is only read.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { readFileSync } from 'fs';
import { X509Certificate } from 'crypto';
import mongoose from 'mongoose';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ControllerService, ControllerServiceError } from '../services/controllerService';
import { OFFLINE_WILL_PAYLOAD, isOfflineWill, parseTelemetry, stateTopic } from '../services/controllerProtocol';
import { memoryCollection, installStubs, seed, MemoryCollection } from './helpers/memoryModel';

const REPO = path.join(__dirname, '..', '..', '..');
const readRepo = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8');
/** Source without // line comments and block comments, so assertions only see code. */
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"])\/\/.*$/gm, '$1');

const ID = 'c4g-00112233445566bb';
const OWNER = new mongoose.Types.ObjectId();
let devices: MemoryCollection, commands: MemoryCollection, history: MemoryCollection;
let restores: Array<() => void> = [];
let svc: ControllerService;
let offset = 0;
let emitted: Array<{ room: string; event: string; data: any }>;
let device: any;
const now = () => Date.now() + offset;
const telemetry = () => JSON.stringify({ di: [0, 0, 0, 0], do: [0, 0, 0, 0], ai_v: [1.1, 2.2], ao_v: [0, 0], uptime_s: 100 + Math.floor(offset / 1000) });
const send = (payload: string) => svc.handleMessage(stateTopic(ID), Buffer.from(payload));
const statusEvents = () => emitted.filter((e) => e.event === 'controllerStatus').map((e) => e.data.linkState);
const stored = () => devices.docs.find((d) => d.controller?.controllerId === ID);

beforeEach(async () => {
  devices = memoryCollection([['controller.controllerId']]);
  commands = memoryCollection([['commandId'], ['device', 'clientRequestId']]);
  history = memoryCollection();
  restores = [installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands), installStubs(ControllerTelemetry, history)];
  offset = 0; emitted = [];
  process.env.CONTROLLER_COMMANDS_ENABLED = 'true';
  device = await seed(devices, {
    owner: OWNER, name: 'Bench', protocol: 'gsm', status: 'provisioning',
    controller: { controllerId: ID, model: 'io-4di4do-2ai2ao', credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0 },
  });
  svc = new ControllerService();
  svc.init({ now, isBrokerConnected: () => true, emit: (room, event, data) => emitted.push({ room, event, data }), publish: async () => undefined });
});

afterEach(() => {
  svc.reset();
  restores.forEach((r) => r());
  delete process.env.CONTROLLER_COMMANDS_ENABLED;
});

describe('FW-04 — last will on the state topic', () => {
  test('payload recognition is exact; telemetry is never mistaken for it', () => {
    assert.equal(OFFLINE_WILL_PAYLOAD, 'offline');
    assert.equal(isOfflineWill('offline'), true);
    assert.equal(isOfflineWill(Buffer.from('offline\r\n')), true);
    for (const other of ['', 'OFFLINE', 'online', 'offline please', '{"online":false}', telemetry(), 'x'.repeat(100)]) {
      assert.equal(isOfflineWill(other), false, other.slice(0, 20));
    }
    assert.equal(parseTelemetry('offline').ok, false, 'the will is not telemetry');
  });

  test('live controller → will → offline at once (not after 30 s), commands refused, status persisted', async () => {
    await send(telemetry());
    assert.equal(svc.snapshot(stored()).linkState, 'live');
    offset += 1_000;
    await send('offline');
    assert.equal(svc.snapshot(stored()).linkState, 'offline', 'offline 1 s after the last telemetry');
    assert.equal(statusEvents().at(-1), 'offline');
    assert.equal(stored().status, 'offline');
    assert.equal(stored().controller.rejectedTelemetryCount ?? 0, 0, 'not a rejected message');
    assert.equal(svc.snapshot(stored()).rejectedTelemetryCount, 0);
    await assert.rejects(
      svc.issueCommand({ device: stored(), issuedBy: String(OWNER), channel: 'DO1', value: 1, clientRequestId: 'req-00000001' }),
      (e: any) => e instanceof ControllerServiceError && e.code === 'CONTROLLER_NOT_LIVE',
    );

    // The periodic sweep keeps it offline (telemetry age alone would still say live).
    const before = statusEvents().length;
    await svc.tick();
    assert.equal(svc.snapshot(stored()).linkState, 'offline');
    // (The first tick may re-emit because it learns the broker state; it must still say offline.)
    assert.ok(statusEvents().slice(before).every((l) => l === 'offline'), 'no flapping back to live');
    await svc.tick();
    assert.ok(statusEvents().slice(before).every((l) => l === 'offline'));
  });

  test('the next valid telemetry brings it back to live', async () => {
    await send(telemetry());
    offset += 500;
    await send('offline');
    offset += 10_000;
    await send(telemetry());
    assert.equal(svc.snapshot(stored()).linkState, 'live');
    assert.equal(statusEvents().at(-1), 'live');
    await svc.tick();
    assert.equal(svc.snapshot(stored()).linkState, 'live');
  });

  test('a will from a controller that never reported leaves it provisioning; a repeated will emits once', async () => {
    await send('offline');
    assert.equal(svc.snapshot(stored()).linkState, 'provisioning');
    assert.deepEqual(statusEvents(), []);
    await send(telemetry());
    offset += 100;
    await send('offline');
    await send('offline');
    assert.equal(statusEvents().filter((s) => s === 'offline').length, 1);
  });

  test('restart: stored "online" with old telemetry is corrected to offline at start-up (sweep alone never would)', async () => {
    const doc = stored();
    doc.status = 'online';
    doc.controller.lastTelemetryAt = new Date(now() - 10 * 60_000);
    const fresh = await seed(devices, {
      owner: OWNER, name: 'Fresh', protocol: 'gsm', status: 'online',
      controller: { controllerId: 'c4g-00112233445566cc', model: 'io-4di4do-2ai2ao', lastTelemetryAt: new Date(now() - 2_000) },
    });
    const savedError = console.error;
    console.error = () => undefined;                       // presence load has no stub here
    try { await svc.start(); } finally { console.error = savedError; }
    assert.equal(stored().status, 'offline', 'the dead controller is no longer stored online');
    assert.deepEqual(emitted.filter((e) => e.event === 'controllerStatus').map((e) => [e.data.deviceId, e.data.linkState]), [[String(doc._id), 'offline']], 'and every open view is told');
    assert.equal(devices.docs.find((d) => String(d._id) === String(fresh._id)).status, 'online', 'a live controller is untouched');
    await svc.tick();
    assert.equal(stored().status, 'offline');
  });

  test('firmware registers the will before connecting: QoS 0, not retained, state topic, payload "offline"', () => {
    const ino = code(readRepo('firmware/spaceiot_4g_io_controller/spaceiot_4g_io_controller.ino'));
    const will = ino.indexOf('AT+QMTCFG=\\"will\\"');
    assert.ok(will > 0, 'AT+QMTCFG="will" is sent');
    assert.match(ino, /AT\+QMTCFG=\\"will\\"," \+ idx \+ ",1,0,0,\\"" \+ topicState \+ "\\",\\"offline\\""/);
    assert.ok(will < ino.indexOf('AT+QMTOPEN='), 'before QMTOPEN');
    assert.ok(will < ino.indexOf('AT+QMTCONN='), 'before QMTCONN');
  });
});

describe('FW-03 — fail-safe default', () => {
  test('FAILSAFE_AFTER_S falls back to 300 s when config.h does not define it; 0 warns at compile time', () => {
    const ino = code(readRepo('firmware/spaceiot_4g_io_controller/spaceiot_4g_io_controller.ino'));
    assert.match(ino, /#ifndef FAILSAFE_AFTER_S\s*\n#define FAILSAFE_AFTER_S 300\s*\n#endif/);
    assert.ok(ino.indexOf('#ifndef FAILSAFE_AFTER_S') > ino.indexOf('#include "config.h"'), 'after config.h, so config.h can override it');
    assert.match(ino, /#if FAILSAFE_AFTER_S == 0\s*\n#warning /);
    assert.match(ino, /FAILSAFE_AFTER_S > 0 && !failsafeApplied/, 'the loop still honours the value');
  });

  test('config.example.h: placeholders only (no token, password or broker host) and a non-zero fail-safe', () => {
    const cfg = readRepo('firmware/spaceiot_4g_io_controller/config.example.h');
    const failsafe = Number(/#define FAILSAFE_AFTER_S\s+(\d+)/.exec(cfg)?.[1]);
    assert.ok(failsafe > 0, 'FAILSAFE_AFTER_S must not default to 0 (hold outputs)');
    assert.match(cfg, /#define PROVISIONING_TOKEN\s+"REPLACE_WITH_[A-Z_]+"/);
    assert.match(cfg, /#define CTRL_MQTT_PASSWORD\s+"REPLACE_WITH_[A-Z_]+"/);
    assert.match(cfg, /#define MQTT_HOST\s+"REPLACE_WITH_[A-Z_]+"/);
    assert.doesNotMatch(cfg, /spt_[A-Za-z0-9_-]{20,}/, 'no provisioning token');
    const withoutPinoutHash = cfg.split(/\r?\n/).filter((l) => !l.includes('BOARD_PINOUT_HASH')).join('\n');
    assert.doesNotMatch(withoutPinoutHash, /"[A-Za-z0-9_-]{40,}"/, 'no long secret-looking string');
    assert.doesNotMatch(cfg, /[0-9a-f]{32}\.s\d\.[a-z]{2}\.hivemq\.cloud/i, 'no real HiveMQ cluster host');
  });
});

// The CA now lives in the shared esp32/spaceiot_secure_transport.h (audit M-09); same guarantees.
describe('FW-02 — scada_device.ino verifies TLS', () => {
  const ino = readRepo('esp32/scada_device.ino');
  const hdr = readRepo('esp32/spaceiot_secure_transport.h').replace(/\r\n/g, '\n');
  test('no setInsecure(); both TLS clients use setCACert(SPACEIOT_ROOT_CA)', () => {
    assert.doesNotMatch(code(ino), /setInsecure\s*\(/);
    assert.doesNotMatch(code(hdr), /setInsecure\s*\(/);
    assert.match(code(ino), /#include "spaceiot_secure_transport\.h"/);
    assert.equal((code(ino).match(/\.setCACert\(SPACEIOT_ROOT_CA\)/g) || []).length, 2, 'HTTPS registration and MQTT');
  });

  test('the CA is configurable (root_ca.h / ROOT_CA_PEM) and defaults to the ISRG roots', () => {
    assert.match(hdr, /__has_include\("root_ca\.h"\)/);
    assert.match(hdr, /#ifdef ROOT_CA_PEM\s*\nstatic const char SPACEIOT_ROOT_CA\[\] = ROOT_CA_PEM;/);
    const pems = hdr.match(/-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----/g) || [];
    assert.equal(pems.length, 2, 'ISRG Root X1 + X2');
    const fingerprints = pems.map((p: string) => new X509Certificate(p).fingerprint256);
    assert.deepEqual(fingerprints, [
      '96:BC:EC:06:26:49:76:F3:74:60:77:9A:CF:28:C5:A7:CF:E8:A3:C0:AA:E1:1A:8F:FC:EE:05:C0:BD:DF:08:C6',
      '69:72:9B:8E:15:A8:6E:FC:17:7A:57:AF:B7:17:1D:FC:64:AD:D2:8C:2F:CA:8C:F1:50:7E:34:45:3C:CB:14:70',
    ]);
    for (const p of pems) assert.ok(new X509Certificate(p).ca, 'a CA certificate');
  });
});

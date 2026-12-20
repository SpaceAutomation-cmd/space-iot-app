/**
 * Ground Monitoring on the private HiveMQ Cloud broker (services/groundMonitoringMqttService.ts):
 *  - protocol: topic prefix and topic parsing, telemetry / LWT / ACK payload checks, WIRE / CORRECTION
 *    validation;
 *  - service: TLS-only connection from env, subscriptions, cache + Socket.IO events per site room,
 *    QoS 1 non-retained command publish, ACK forwarding matched to the command and audited;
 *  - API: GET /status and POST /command through the real router (auth → page → module → role →
 *    limiter), audit log entries; calibration commands from operators / engineers on sites they own
 *    or that are shared with them (allowedUsers), refused for view-only roles (403) and unassigned sites (404);
 *  - sockets: joinGroundSite checks user, page and module and keeps one site room per socket;
 *  - config: credentials only from env (documented empty in .env.example), routes mounted.
 * In-memory models and a fake MQTT client; no database, broker or network.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import express from 'express';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');

import groundMonitoringRoutes from '../routes/groundMonitoringRoutes';
import { setGroundMonitoringService } from '../controllers/groundMonitoringController';
import { joinGroundSite } from '../sockets/groundMonitoringSocket';
import {
  DEFAULT_GROUND_TOPIC_PREFIX, GROUND_BROKER_ROOM, GroundMonitoringService, groundSiteRoom, groundTopicPrefix,
  groundStaleTimeoutMs, normalizeSiteTopic, parseAck, parseGroundTopic, parseStatus, parseTelemetry, validateGroundCommand,
} from '../services/groundMonitoringMqttService';
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { SystemConfig } from '../models/SystemConfig';
import { signAccessToken } from '../utils/tokens';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';
import { GroundSite } from '../models/GroundSite';

const ROOT = path.resolve(__dirname, '../../..');
const P = DEFAULT_GROUND_TOPIC_PREFIX;
const SITE = `${P}/bw3`;

// ─── Fake MQTT client ────────────────────────────────────────────────────────

class FakeMqttClient extends EventEmitter {
  connected = false;
  subscribed: Array<{ topics: string[]; opts: unknown }> = [];
  published: Array<{ topic: string; payload: string; opts: any }> = [];
  failPublish: Error | null = null;
  ended = false;
  constructor(public url: string, public options: any) { super(); }
  subscribe(topics: string[], opts: unknown, cb: (err?: Error | null) => void) { this.subscribed.push({ topics, opts }); cb(null); return this; }
  publish(topic: string, payload: string, opts: any, cb: (err?: Error) => void) {
    this.published.push({ topic, payload, opts });
    cb(this.failPublish ?? undefined);
    return this;
  }
  end() { this.ended = true; this.connected = false; return this; }
  brokerConnects() { this.connected = true; this.emit('connect'); }
  deliver(topic: string, payload: unknown, retain = false) {
    this.emit('message', topic, Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)), { retain });
  }
}

const ENV = { GROUND_MQTT_URL: 'mqtts://cluster.example.hivemq.cloud:8883', GROUND_MQTT_USERNAME: 'svc', GROUND_MQTT_PASSWORD: 'not-a-real-secret' };

function makeService(env: Record<string, string> = ENV) {
  const clients: FakeMqttClient[] = [];
  const emits: Array<[string, string, any]> = [];
  const audits: Array<[any, string, string, string | undefined, Record<string, unknown> | undefined]> = [];
  let now = Date.UTC(2026, 11, 13, 6, 0, 0);
  const svc = new GroundMonitoringService(env as NodeJS.ProcessEnv, ((url: string, opts: any) => {
    const c = new FakeMqttClient(url, opts);
    clients.push(c);
    return c as any;
  }) as any);
  svc.start({
    emit: (room, event, data) => { emits.push([room, event, data]); },
    audit: (actor, action, module, target, _id, details) => { audits.push([actor, action, module, target, details]); },
    now: () => now,
  });
  return { svc, clients, emits, audits, tick: (ms: number) => { now += ms; } };
}

const TELEMETRY = {
  water_level_bgl_m: 18.42, temperature_c: 27.1, level_voltage_v: 1.234, temperature_voltage_v: 0.745, depth_m: 50,
  wire_length_m: 52, correction_m: 0.15, uptime_s: 3600, level_status: 'OK', temperature_status: 'OK',
  cal_count: 3, seq: 120, signal_csq: 21, fw: '2.0.1',
  head_m: 27.5, dtw_m: 24.5, noise_mv: 0.42, water_density_kg_m3: 1000, field_status: 'ok',
};

// ─── Protocol ────────────────────────────────────────────────────────────────

describe('Ground Monitoring protocol', () => {
  test('topic prefix: default capuf/glt500t; env override; wildcards and traversal refused', () => {
    assert.equal(groundTopicPrefix({}), 'capuf/glt500t');
    assert.equal(groundTopicPrefix({ GROUND_MQTT_TOPIC_PREFIX: 'acme/glt500t/' }), 'acme/glt500t');
    for (const bad of ['a/+', '#', 'a/#/b', '../x', 'a//b', 'a b']) assert.equal(groundTopicPrefix({ GROUND_MQTT_TOPIC_PREFIX: bad }), 'capuf/glt500t', bad);
  });

  test('topic parsing: telemetry, LWT status and calibration ack; everything else ignored', () => {
    assert.deepEqual(parseGroundTopic(`${P}/bw3`, P), { kind: 'telemetry', siteId: 'bw3', siteTopic: SITE });
    assert.deepEqual(parseGroundTopic(`${P}/bw3/status`, P), { kind: 'status', siteId: 'bw3', siteTopic: SITE });
    assert.deepEqual(parseGroundTopic(`${P}/bw3/calibration/ack`, P), { kind: 'ack', siteId: 'bw3', siteTopic: SITE });
    for (const t of [`${P}/bw3/calibration/cmd`, `${P}/bw3/other`, `${P}`, `${P}/`, `${P}/../x`, `${P}/..`, 'other/glt500t/bw3', `${P}x/bw3`, `${P}/${'a'.repeat(65)}`, 5]) {
      assert.equal(parseGroundTopic(t, P), null, String(t));
    }
    assert.deepEqual(normalizeSiteTopic(` ${SITE} `, P), { siteTopic: SITE, siteId: 'bw3' });
    assert.equal(normalizeSiteTopic(`${SITE}/status`, P), null, 'a status topic is not a site');
    assert.equal(normalizeSiteTopic(`${P}/+`, P), null);
  });

  test('telemetry: known fields only, numbers finite (numeric strings accepted), short texts', () => {
    const t = parseTelemetry(JSON.stringify({ ...TELEMETRY, extra: 'x', seq: '121', depth_m: 'abc', fw: '<script>'.repeat(10) }))!;
    assert.equal(t.water_level_bgl_m, 18.42);
    assert.equal(t.seq, 121);
    assert.equal('depth_m' in t, false);
    assert.equal('fw' in t, false, 'over-long text dropped');
    assert.equal('extra' in t, false);
    assert.deepEqual([t.head_m, t.dtw_m, t.noise_mv, t.water_density_kg_m3, t.field_status], [27.5, 24.5, 0.42, 1000, 'ok'], 'v2.2 fields');
    assert.equal(parseTelemetry('not json'), null);
    assert.equal(parseTelemetry('[1,2]'), null);
    assert.equal(parseTelemetry('{"unknown":1}'), null);
    assert.equal(parseTelemetry(JSON.stringify({ water_level_bgl_m: 1, pad: 'x'.repeat(5000) })), null, 'oversized payload');
  });

  test('LWT status: online / offline in plain text, JSON string or { status }', () => {
    assert.equal(parseStatus('online'), 'online');
    assert.equal(parseStatus(' OFFLINE\n'), 'offline');
    assert.equal(parseStatus('"online"'), 'online');
    assert.equal(parseStatus('{"status":"offline"}'), 'offline');
    assert.equal(parseStatus('maybe'), null);
    assert.equal(parseStatus('{bad'), null);
  });

  test('calibration ACK: key / value / result / reason / cal_count', () => {
    assert.deepEqual(parseAck('{"key":"WIRE","value":52,"result":"ok","cal_count":4}'), { key: 'WIRE', value: 52, result: 'ok', accepted: true, cal_count: 4 });
    const rej = parseAck('{"key":"correction","value":"99","result":"rejected","reason":"out of range\\u0007"}')!;
    assert.deepEqual(rej, { key: 'CORRECTION', value: 99, result: 'rejected', accepted: false, reason: 'out of range' });
    assert.equal(parseAck('{"value":1,"result":"ok"}'), null);
    assert.equal(parseAck('{"key":"WIRE","value":1}'), null);
    assert.equal(parseAck('{"key":"WIRE;DROP","result":"ok"}'), null);
  });

  test('AIR_CAL=START (the 30 s routine) and DENSITY 900..1300 kg/m³ (1 dp)', () => {
    assert.deepEqual(validateGroundCommand('AIR_CAL', 'START'), { ok: true, key: 'AIR_CAL', value: 'START', payload: 'AIR_CAL=START' });
    assert.equal((validateGroundCommand('air_cal', ' start ') as any).payload, 'AIR_CAL=START');
    assert.deepEqual(validateGroundCommand('DENSITY', 1025), { ok: true, key: 'DENSITY', value: 1025, payload: 'DENSITY=1025.0' });
    assert.equal((validateGroundCommand('DENSITY', 1000.04) as any).payload, 'DENSITY=1000.0');
    const code = (c: unknown, v: unknown) => (validateGroundCommand(c, v) as any).code;
    assert.equal(code('DENSITY', 899.9), 'VALUE_OUT_OF_RANGE');
    assert.equal(code('DENSITY', 1300.1), 'VALUE_OUT_OF_RANGE');
    assert.equal(code('DENSITY', 'START'), 'VALUE_INVALID', 'only AIR_CAL takes a word');
    assert.equal(code('WIRE', 'START'), 'VALUE_INVALID');
    assert.equal(code('AIR_CAL', 'STOP'), 'VALUE_INVALID');
  });

  test('AIR_CAL 0.35..1.5 V (4 dp), WIRE 0.1..1000 m, CASING 0..20 m, signed CORRECTION ±60 m; JSON numbers only, rounded to 3 dp', () => {
    assert.deepEqual(validateGroundCommand('WIRE', 52), { ok: true, key: 'WIRE', value: 52, payload: 'WIRE=52.000' });
    assert.deepEqual(validateGroundCommand('wire', 0.1), { ok: true, key: 'WIRE', value: 0.1, payload: 'WIRE=0.100' });
    assert.equal((validateGroundCommand('WIRE', 1000) as any).payload, 'WIRE=1000.000');
    assert.deepEqual(validateGroundCommand('AIR_CAL', 0.81), { ok: true, key: 'AIR_CAL', value: 0.81, payload: 'AIR_CAL=0.8100' });
    assert.equal((validateGroundCommand('AIR_CAL', 0.81234) as any).payload, 'AIR_CAL=0.8123');
    assert.equal((validateGroundCommand('CASING', 0) as any).payload, 'CASING=0.000');
    assert.equal((validateGroundCommand('CASING', 0.6) as any).payload, 'CASING=0.600');
    assert.equal((validateGroundCommand('CORRECTION', 0) as any).payload, 'CORRECTION=0.000');
    assert.equal((validateGroundCommand('CORRECTION', -0.2) as any).payload, 'CORRECTION=-0.200');
    assert.equal((validateGroundCommand('CORRECTION', -60) as any).payload, 'CORRECTION=-60.000');
    assert.equal((validateGroundCommand('CORRECTION', 60) as any).payload, 'CORRECTION=60.000');
    assert.equal((validateGroundCommand('CORRECTION', 1.23456) as any).payload, 'CORRECTION=1.235');
    assert.equal((validateGroundCommand('CORRECTION', -0.0001) as any).payload, 'CORRECTION=0.000', 'no "-0.000"');
    const code = (c: unknown, v: unknown) => (validateGroundCommand(c, v) as any).code;
    assert.equal(code('WIRE', 0.09), 'VALUE_OUT_OF_RANGE');
    assert.equal(code('WIRE', 1000.01), 'VALUE_OUT_OF_RANGE');
    assert.equal(code('AIR_CAL', 0.34), 'VALUE_OUT_OF_RANGE');
    assert.equal(code('AIR_CAL', 1.51), 'VALUE_OUT_OF_RANGE');
    assert.equal(code('CASING', -0.01), 'VALUE_OUT_OF_RANGE');
    assert.equal(code('CASING', 20.01), 'VALUE_OUT_OF_RANGE');
    assert.equal(code('CORRECTION', -60.001), 'VALUE_OUT_OF_RANGE');
    assert.equal(code('CORRECTION', 60.001), 'VALUE_OUT_OF_RANGE');
    assert.equal(code('WIRE', '52'), 'VALUE_INVALID');
    assert.equal(code('WIRE', NaN), 'VALUE_INVALID');
    assert.equal(code('WIRE', Infinity), 'VALUE_INVALID');
    for (const c of ['REBOOT', 'OTA_BEGIN', 'READ_NOW', 'WIRE=5', '', null]) assert.equal(code(c, 1), 'COMMAND_INVALID', String(c));
  });
});

// ─── Service ─────────────────────────────────────────────────────────────────

describe('GroundMonitoringService', () => {
  test('not configured without URL / USERNAME / PASSWORD; plain mqtt:// is refused (TLS only)', () => {
    const none = makeService({});
    assert.equal(none.clients.length, 0);
    assert.deepEqual(none.svc.brokerInfo(), { configured: false, connected: false, state: 'not_configured', prefix: P });
    const plain = makeService({ ...ENV, GROUND_MQTT_URL: 'mqtt://cluster.example.hivemq.cloud:1883' });
    assert.equal(plain.clients.length, 0);
    assert.equal(plain.svc.brokerInfo().state, 'error');
  });

  test('connects over TLS with env credentials and subscribes to the three topic filters at QoS 1', () => {
    const { svc, clients, emits } = makeService();
    const c = clients[0];
    assert.equal(c.url, ENV.GROUND_MQTT_URL);
    assert.equal(c.options.username, 'svc');
    assert.equal(c.options.password, ENV.GROUND_MQTT_PASSWORD);
    assert.equal(c.options.rejectUnauthorized, true);
    assert.match(c.options.clientId, /^spaceiot-backend-ground-[0-9a-f]{8}$/);
    c.brokerConnects();
    assert.deepEqual(c.subscribed, [{ topics: [`${P}/+`, `${P}/+/status`, `${P}/+/calibration/ack`], opts: { qos: 1 } }]);
    assert.equal(svc.brokerInfo().connected, true);
    assert.deepEqual(emits.at(-1)!.slice(0, 2), [GROUND_BROKER_ROOM, 'groundBroker']);
    assert.equal(emits.at(-1)![2].connected, true);
  });

  test('telemetry and LWT status are cached and emitted to the site room only', () => {
    const { svc, clients, emits } = makeService();
    const c = clients[0];
    c.brokerConnects();
    emits.length = 0;
    c.deliver(SITE, TELEMETRY);
    c.deliver(`${SITE}/status`, 'online', true);
    c.deliver(`${P}/other/status`, 'offline');
    c.deliver(`${SITE}/calibration/cmd`, 'WIRE=1');      // not subscribed; ignored even if delivered
    c.deliver(SITE, 'garbage');
    assert.deepEqual(emits.map(([room, ev]) => [room, ev]), [
      [groundSiteRoom(SITE), 'groundTelemetry'], [groundSiteRoom(SITE), 'groundStatus'], [groundSiteRoom(`${P}/other`), 'groundStatus'],
    ]);
    assert.deepEqual(emits[0][2].telemetry, TELEMETRY);
    assert.equal(emits[0][2].retained, false);
    assert.equal(emits[1][2].retained, true);
    const snap = svc.snapshot(SITE);
    assert.equal(snap.siteId, 'bw3');
    assert.equal(snap.status, 'online');
    assert.equal(snap.telemetry!.water_level_bgl_m, 18.42);
    assert.deepEqual(svc.knownSites().map((s) => s.siteId).sort(), ['bw3', 'other']);
    assert.equal(svc.snapshot(`${P}/never`).telemetry, null);
  });

  test('stale sweep: no fresh telemetry within 90 s → offline (stale_timeout), broadcast to the site room once', () => {
    const { svc, clients, emits, tick } = makeService();
    clients[0].brokerConnects();
    clients[0].deliver(SITE, TELEMETRY);
    assert.deepEqual([svc.snapshot(SITE).status, svc.snapshot(SITE).statusReason], ['online', 'telemetry'], 'fresh telemetry = online');
    emits.length = 0;
    tick(89_000);
    assert.deepEqual(svc.sweepStale(), [], 'inside the window');
    tick(2_000);
    assert.deepEqual(svc.sweepStale(), [SITE]);
    assert.deepEqual(emits.map(([room, ev, d]) => [room, ev, d.status, d.reason, d.retained]), [[groundSiteRoom(SITE), 'groundStatus', 'offline', 'stale_timeout', false]]);
    const snap = svc.snapshot(SITE);
    assert.deepEqual([snap.status, snap.statusReason], ['offline', 'stale_timeout']);
    assert.equal(snap.telemetry!.water_level_bgl_m, 18.42, 'the last reading is kept (shown as offline)');
    assert.deepEqual(svc.sweepStale(), [], 'announced once');
    assert.equal(svc.knownSites()[0].statusReason, 'stale_timeout');
  });

  test('a live "online" with no telemetry also times out; GROUND_STALE_TIMEOUT_MS sets the window', () => {
    assert.equal(groundStaleTimeoutMs({} as NodeJS.ProcessEnv), 90_000);
    assert.equal(groundStaleTimeoutMs({ GROUND_STALE_TIMEOUT_MS: '30000' } as NodeJS.ProcessEnv), 30_000);
    for (const bad of ['', 'abc', '5000', '-1', '1e5', '99999999999']) assert.equal(groundStaleTimeoutMs({ GROUND_STALE_TIMEOUT_MS: bad } as NodeJS.ProcessEnv), 90_000, bad);
    const { svc, clients, tick } = makeService({ ...ENV, GROUND_STALE_TIMEOUT_MS: '30000' });
    assert.equal(svc.staleTimeoutMs, 30_000);
    clients[0].brokerConnects();
    clients[0].deliver(`${SITE}/status`, 'online');
    assert.equal(svc.snapshot(SITE).status, 'online');
    tick(31_000);
    assert.deepEqual(svc.sweepStale(), [SITE]);
  });

  test('start-up guard: a retained "online" with no fresh telemetry since boot is not live (offline, no_data)', () => {
    const { svc, clients, emits } = makeService();
    clients[0].brokerConnects();
    emits.length = 0;
    clients[0].deliver(SITE, TELEMETRY, true);                    // retained replay of an old reading
    clients[0].deliver(`${SITE}/status`, 'online', true);         // retained "online" of a dead controller
    const snap = svc.snapshot(SITE);
    assert.deepEqual([snap.status, snap.statusReason], ['offline', 'no_data']);
    assert.equal(snap.telemetryAt, null, 'a retained reading is never counted as fresh');
    assert.equal(snap.telemetry!.water_level_bgl_m, 18.42, 'but its values are shown');
    assert.deepEqual(emits.map(([, ev, d]) => [ev, d.retained, d.status ?? null, d.reason ?? null]), [
      ['groundTelemetry', true, null, null], ['groundStatus', true, 'offline', 'no_data'],
    ]);
  });

  test('LWT "offline" is applied at once; fresh telemetry recovers to online and is announced', () => {
    const { svc, clients, emits, tick } = makeService();
    clients[0].brokerConnects();
    clients[0].deliver(SITE, TELEMETRY);
    tick(1_000);
    emits.length = 0;
    clients[0].deliver(`${SITE}/status`, 'offline');
    assert.deepEqual([svc.snapshot(SITE).status, svc.snapshot(SITE).statusReason], ['offline', 'lwt'], 'no waiting for the sweep');
    assert.deepEqual(emits.map(([, ev, d]) => [ev, d.status, d.reason]), [['groundStatus', 'offline', 'lwt']]);
    emits.length = 0;
    tick(5_000);
    clients[0].deliver(SITE, { ...TELEMETRY, seq: 121 });
    assert.deepEqual([svc.snapshot(SITE).status, svc.snapshot(SITE).statusReason], ['online', 'telemetry']);
    assert.deepEqual(emits.map(([, ev, d]) => [ev, d.status ?? null, d.reason ?? null]), [['groundTelemetry', null, null], ['groundStatus', 'online', 'telemetry']]);
    // The same recovery after a stale timeout.
    tick(120_000);
    svc.sweepStale();
    clients[0].deliver(SITE, { ...TELEMETRY, seq: 122 });
    assert.equal(svc.snapshot(SITE).status, 'online');
    // A retained "online" right after fresh telemetry is believed.
    clients[0].deliver(`${SITE}/status`, 'online', true);
    assert.deepEqual([svc.snapshot(SITE).status, svc.snapshot(SITE).statusReason], ['online', 'status']);
  });

  test('the sweep timer starts with the broker and is cleared by stop()', () => {
    const { svc } = makeService();
    assert.ok((svc as any).sweepTimer, 'running');
    svc.stop();
    assert.equal((svc as any).sweepTimer, null, 'cleared on shutdown');
  });

  test('commands: QoS 1, not retained, to {site}/calibration/cmd; refused while disconnected', async () => {
    const { svc, clients } = makeService();
    const actor = { _id: 'u1', name: 'Eng', role: 'engineer' };
    await assert.rejects(svc.sendCommand(SITE, { key: 'WIRE', value: 52, payload: 'WIRE=52.000' }, actor), (e: any) => e.code === 'BROKER_UNAVAILABLE');
    clients[0].brokerConnects();
    const sent = await svc.sendCommand(SITE, { key: 'WIRE', value: 52, payload: 'WIRE=52.000' }, actor);
    assert.deepEqual(clients[0].published, [{ topic: `${SITE}/calibration/cmd`, payload: 'WIRE=52.000', opts: { qos: 1, retain: false } }]);
    assert.match(sent.commandId, /^[0-9a-f-]{36}$/);
    clients[0].failPublish = new Error('not authorized');
    await assert.rejects(svc.sendCommand(SITE, { key: 'CORRECTION', value: 1, payload: 'CORRECTION=1.000' }, actor), (e: any) => e.code === 'PUBLISH_FAILED');
  });

  test('ACK forwarding: emitted to the site room, matched to the pending command and audited', async () => {
    const { svc, clients, emits, audits, tick } = makeService();
    const c = clients[0];
    c.brokerConnects();
    const actor = { _id: 'u1', name: 'Eng', role: 'engineer' };
    const sent = await svc.sendCommand(SITE, { key: 'WIRE', value: 52, payload: 'WIRE=52.000' }, actor);
    tick(1500);
    emits.length = 0;
    c.deliver(`${SITE}/calibration/ack`, { key: 'WIRE', value: 52, result: 'ok', cal_count: 4 });
    assert.equal(emits.length, 1);
    const [room, ev, data] = emits[0];
    assert.equal(room, groundSiteRoom(SITE));
    assert.equal(ev, 'groundAck');
    assert.equal(data.commandId, sent.commandId);
    assert.deepEqual(data.ack, { key: 'WIRE', value: 52, result: 'ok', accepted: true, cal_count: 4 });
    assert.equal(audits.length, 1);
    assert.equal(audits[0][1], 'GROUND_COMMAND_ACKED');
    assert.equal(audits[0][0], actor);
    assert.equal(audits[0][3], SITE);
    assert.equal(audits[0][4]!.latencyMs, 1500);
    assert.equal(svc.snapshot(SITE).lastAck!.commandId, sent.commandId);

    // A second ack for the same key no longer matches a command; a rejection is audited as such.
    c.deliver(`${SITE}/calibration/ack`, { key: 'WIRE', value: 52, result: 'ok' });
    assert.equal(emits.at(-1)![2].commandId, null);
    await svc.sendCommand(SITE, { key: 'CORRECTION', value: 70, payload: 'CORRECTION=70.000' }, actor);
    c.deliver(`${SITE}/calibration/ack`, { key: 'CORRECTION', value: 70, result: 'rejected', reason: 'out of range' });
    assert.equal(audits.at(-1)![1], 'GROUND_COMMAND_REJECTED');
    assert.equal(audits.at(-1)![4]!.reason, 'out of range');

    // Retained acks are history: never matched to a command sent now.
    await svc.sendCommand(SITE, { key: 'WIRE', value: 53, payload: 'WIRE=53.000' }, actor);
    c.deliver(`${SITE}/calibration/ack`, { key: 'WIRE', value: 52, result: 'ok' }, true);
    assert.equal(emits.at(-1)![2].commandId, null);
  });

  test('a pending command expires after 5 minutes', async () => {
    const { clients, emits, svc, tick } = makeService();
    clients[0].brokerConnects();
    await svc.sendCommand(SITE, { key: 'WIRE', value: 52, payload: 'WIRE=52.000' }, { _id: 'u1' });
    tick(5 * 60_000 + 1);
    clients[0].deliver(`${SITE}/calibration/ack`, { key: 'WIRE', value: 52, result: 'ok' });
    assert.equal(emits.at(-1)![2].commandId, null);
  });
});

// ─── API + sockets ───────────────────────────────────────────────────────────

const users = memoryCollection();
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const groundSites = memoryCollection([['siteTopic']]);
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let base = '';
let engineer: any, admin: any, operator: any, noScada: any, inactive: any;
let opOwner: any, opShared: any, engShared: any, engOutsider: any, owsShared: any, viewerShared: any;
let ctx: ReturnType<typeof makeService>;

const mkUser = (role: string, permissions: string[], extra: Record<string, unknown> = {}) =>
  seed(users, { name: `${role} ${crypto.randomBytes(2).toString('hex')}`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', permissions, subpagePermissions: [], ...extra });

async function call(method: string, pathAndQuery: string, user?: any, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}/api/ground-monitoring${pathAndQuery}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
const actions = () => logs.docs.map((l) => l.action);

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {};
  restores.push(installStubs(User, users), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs), installStubs(GroundSite, groundSites));
  engineer = await mkUser('engineer', ['dashboard', 'scada']);
  opOwner = await mkUser('operator', ['dashboard', 'scada']);
  opShared = await mkUser('operator', ['dashboard', 'scada']);
  engShared = await mkUser('engineer', ['dashboard', 'scada']);
  engOutsider = await mkUser('engineer', ['dashboard', 'scada']);
  owsShared = await mkUser('ows', ['dashboard', 'scada']);
  viewerShared = await mkUser('viewer', ['dashboard', 'scada']);
  // Per-customer registry: both test sites belong to the engineer (admins see every site). bw3 is shared
  // (Admin Panel › Site Access) with an operator, an engineer and two view-only users; bw5 belongs to an operator.
  for (const siteId of ['bw3', 'bw4']) {
    await seed(groundSites, {
      siteTopic: `${P}/${siteId}`, siteId, owner: engineer._id, enabled: true,
      allowedUsers: siteId === 'bw3' ? [opShared._id, engShared._id, owsShared._id, viewerShared._id] : [],
    });
  }
  await seed(groundSites, { siteTopic: `${P}/bw5`, siteId: 'bw5', owner: opOwner._id, allowedUsers: [], enabled: true });
  admin = await mkUser('admin', ['dashboard', 'scada']);
  operator = await mkUser('operator', ['dashboard', 'scada']);
  noScada = await mkUser('operator', ['dashboard', 'reports']);
  inactive = await mkUser('engineer', ['dashboard', 'scada'], { isActive: false });
  const app = express();
  app.use(express.json());
  app.use('/api/ground-monitoring', groundMonitoringRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.forEach((r) => r());
  Object.assign(console, savedConsole);
});

describe('/api/ground-monitoring', () => {
  beforeEach(() => {
    ctx = makeService();
    setGroundMonitoringService(ctx.svc);
    logs.docs.length = 0;
  });

  test('auth, page and module are required for status and command', async () => {
    assert.equal((await call('GET', '/status')).status, 401);
    assert.equal((await call('POST', '/command', undefined, { topic: SITE, command: 'WIRE', value: 5 })).status, 401);
    const r = await call('GET', '/status', noScada);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'PAGE_FORBIDDEN');
    assert.equal((await call('POST', '/command', noScada, { topic: SITE, command: 'WIRE', value: 5 })).status, 403);
    assert.equal(ctx.clients[0].published.length, 0);
  });

  test('GET /status: broker state and known sites; with ?topic the cached telemetry, status and ack', async () => {
    let r = await call('GET', '/status', engineer);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { broker: { configured: true, connected: false, state: 'connecting', prefix: P }, sites: [] });
    ctx.clients[0].brokerConnects();
    ctx.clients[0].deliver(SITE, TELEMETRY);
    ctx.clients[0].deliver(`${SITE}/status`, 'online');
    r = await call('GET', `/status?topic=${encodeURIComponent(SITE)}`, engineer);
    assert.equal(r.status, 200);
    assert.equal(r.json.broker.connected, true);
    assert.equal(r.json.topic, SITE);
    assert.equal(r.json.siteId, 'bw3');
    assert.equal(r.json.status, 'online');
    assert.deepEqual(r.json.telemetry, TELEMETRY);
    assert.equal(r.json.sites[0].siteTopic, SITE);
    // Another customer (no registered sites) sees no sites, and the site answers 404 like an unknown one.
    const other = await call('GET', `/status?topic=${encodeURIComponent(SITE)}`, operator);
    assert.equal(other.status, 404);
    assert.equal(other.json.code, 'SITE_NOT_FOUND');
    assert.deepEqual((await call('GET', '/status', operator)).json.sites, []);
    assert.equal((await call('GET', `/status?topic=${encodeURIComponent(SITE)}`, admin)).status, 200, 'admins see every site');
    assert.equal((await call('GET', `/status?topic=${encodeURIComponent('capuf/#')}`, operator)).json.code, 'TOPIC_INVALID');
    assert.equal((await call('GET', `/status?topic=${encodeURIComponent('elsewhere/bw3')}`, operator)).status, 400);
  });

  test('POST /command: view-only roles (OWS, viewer) are refused (403) even on a site shared with them; audited; nothing is published', async () => {
    ctx.clients[0].brokerConnects();
    const r = await call('POST', '/command', owsShared, { topic: SITE, command: 'WIRE', value: 52 });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'FORBIDDEN');
    assert.deepEqual(actions(), ['GROUND_COMMAND_DENIED']);
    assert.equal(logs.docs[0].target, SITE);
    for (const command of ['AIR_CAL', 'CASING', 'CORRECTION']) {
      assert.equal((await call('POST', '/command', viewerShared, { topic: SITE, command, value: command === 'AIR_CAL' ? 0.81 : 0.5 })).status, 403);
    }
    assert.equal(ctx.clients[0].published.length, 0);
    assert.equal((await call('POST', '/command', inactive, { topic: SITE, command: 'WIRE', value: 52 })).status, 403, 'inactive accounts are refused by auth');
    assert.equal(ctx.clients[0].published.length, 0);
  });

  test('POST /command: strict validation (topic, command whitelist, numeric range, no extra fields)', async () => {
    ctx.clients[0].brokerConnects();
    const bad = [
      [{ topic: 'elsewhere/bw3', command: 'WIRE', value: 5 }, 'TOPIC_INVALID'],
      [{ topic: `${SITE}/status`, command: 'WIRE', value: 5 }, 'TOPIC_INVALID'],
      [{ topic: SITE, command: 'REBOOT', value: 1 }, 'COMMAND_INVALID'],
      [{ topic: SITE, command: 'WIRE', value: '52' }, 'VALUE_INVALID'],
      [{ topic: SITE, command: 'WIRE', value: 0.05 }, 'VALUE_OUT_OF_RANGE'],
      [{ topic: SITE, command: 'WIRE', value: 1001 }, 'VALUE_OUT_OF_RANGE'],
      [{ topic: SITE, command: 'CORRECTION', value: -61 }, 'VALUE_OUT_OF_RANGE'],
      [{ topic: SITE, command: 'AIR_CAL', value: 2 }, 'VALUE_OUT_OF_RANGE'],
      [{ topic: SITE, command: 'CASING', value: 25 }, 'VALUE_OUT_OF_RANGE'],
      [{ topic: SITE, command: 'CORRECTION', value: 61 }, 'VALUE_OUT_OF_RANGE'],
      [{ topic: SITE, command: 'WIRE', value: 5, retain: true }, 'COMMAND_INVALID'],
    ] as const;
    for (const [body, code] of bad) {
      const r = await call('POST', '/command', engineer, body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.json.code, code, JSON.stringify(body));
    }
    assert.equal(ctx.clients[0].published.length, 0);
  });

  test('POST /command: engineer publishes WIRE, admin publishes CORRECTION; both audited; ACK is forwarded and audited', async () => {
    const c = ctx.clients[0];
    c.brokerConnects();
    const r = await call('POST', '/command', engineer, { topic: SITE, command: 'WIRE', value: 52.25 });
    assert.equal(r.status, 202);
    assert.equal(r.json.payload, 'WIRE=52.250');
    assert.equal(r.json.topic, `${SITE}/calibration/cmd`);
    assert.deepEqual(c.published.at(-1), { topic: `${SITE}/calibration/cmd`, payload: 'WIRE=52.250', opts: { qos: 1, retain: false } });
    const r2 = await call('POST', '/command', admin, { topic: SITE, command: 'CORRECTION', value: 0.15 });
    assert.equal(r2.status, 202);
    assert.equal(c.published.at(-1)!.payload, 'CORRECTION=0.150');
    await new Promise((res) => setImmediate(res));
    assert.deepEqual(actions(), ['GROUND_COMMAND_SENT', 'GROUND_COMMAND_SENT']);
    const sentLog = logs.docs[0];
    assert.equal(sentLog.module, 'ground_monitoring');
    assert.equal(sentLog.target, SITE);
    assert.equal(sentLog.details.payload, 'WIRE=52.250');
    assert.equal(sentLog.details.commandId, r.json.commandId);
    assert.equal(String(sentLog.user), String(engineer._id));

    ctx.emits.length = 0;
    c.deliver(`${SITE}/calibration/ack`, { key: 'WIRE', value: 52.25, result: 'ok', cal_count: 5 });
    assert.deepEqual(ctx.emits.map(([room, ev, d]) => [room, ev, d.commandId]), [[groundSiteRoom(SITE), 'groundAck', r.json.commandId]]);
    assert.equal(ctx.audits.at(-1)![1], 'GROUND_COMMAND_ACKED');
    assert.equal(String(ctx.audits.at(-1)![0]._id), String(engineer._id));
  });

  test('POST /command: operators and engineers send AIR_CAL / WIRE / CASING / CORRECTION to sites they own or that are shared with them', async () => {
    const c = ctx.clients[0];
    c.brokerConnects();
    const bw5 = `${P}/bw5`;
    const cases: Array<[any, string, string, number | string, string]> = [
      [opOwner, bw5, 'AIR_CAL', 0.8123, 'AIR_CAL=0.8123'],
      [opOwner, bw5, 'WIRE', 40, 'WIRE=40.000'],
      [opShared, SITE, 'AIR_CAL', 'START', 'AIR_CAL=START'],
      [opShared, SITE, 'CASING', 0.6, 'CASING=0.600'],
      [engShared, SITE, 'CORRECTION', -0.2, 'CORRECTION=-0.200'],
      [engShared, SITE, 'WIRE', 52, 'WIRE=52.000'],
    ];
    for (const [user, topic, command, value, payload] of cases) {
      const r = await call('POST', '/command', user, { topic, command, value });
      assert.equal(r.status, 202, `${user.role} ${command} on ${topic}: ${JSON.stringify(r.json)}`);
      assert.deepEqual(c.published.at(-1), { topic: `${topic}/calibration/cmd`, payload, opts: { qos: 1, retain: false } });
    }
    await new Promise((res) => setImmediate(res));
    const sent = logs.docs.filter((l) => l.action === 'GROUND_COMMAND_SENT');
    assert.deepEqual(sent.map((l) => [String(l.user), l.userRole, l.target]), cases.map(([u, topic]) => [String(u._id), u.role, topic]));
  });

  test('POST /command: operators and engineers cannot command a site they are not assigned to (404, audited, nothing published)', async () => {
    const c = ctx.clients[0];
    c.brokerConnects();
    for (const [user, topic] of [[operator, SITE], [engOutsider, SITE], [opShared, `${P}/bw4`], [engShared, `${P}/bw5`]] as Array<[any, string]>) {
      const r = await call('POST', '/command', user, { topic, command: 'WIRE', value: 52 });
      assert.equal(r.status, 404, `${user.role} on ${topic}`);
      assert.equal(r.json.code, 'SITE_NOT_FOUND');
    }
    assert.equal(c.published.length, 0);
    await new Promise((res) => setImmediate(res));
    assert.equal(logs.docs.filter((l) => l.action === 'GROUND_COMMAND_DENIED' && l.details?.reason === 'site_not_in_scope').length, 4);
  });

  test('POST /command while the broker is down: 503 BROKER_UNAVAILABLE, audited as failed', async () => {
    const r = await call('POST', '/command', engineer, { topic: SITE, command: 'WIRE', value: 52 });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, 'BROKER_UNAVAILABLE');
    await new Promise((res) => setImmediate(res));
    assert.deepEqual(actions(), ['GROUND_COMMAND_FAILED']);
  });
});

describe('joinGroundSite (Socket.IO)', () => {
  const fakeSocket = (userId?: string) => {
    const rooms = new Set<string>();
    return { data: { userId } as { userId?: string; groundSite?: string }, rooms, join: (r: string) => { rooms.add(r); }, leave: (r: string) => { rooms.delete(r); }, on: () => undefined };
  };

  test('checks the topic, the user, the SCADA page and the Ground Monitoring module', async () => {
    const svc = makeService().svc;
    assert.deepEqual(await joinGroundSite(fakeSocket(String(engineer._id)), 'capuf/#', svc), { ok: false, error: 'invalid_topic' });
    assert.deepEqual(await joinGroundSite(fakeSocket(undefined), SITE, svc), { ok: false, error: 'unauthorized' });
    assert.deepEqual(await joinGroundSite(fakeSocket(String(inactive._id)), SITE, svc), { ok: false, error: 'unauthorized' });
    const denied = fakeSocket(String(noScada._id));
    assert.deepEqual(await joinGroundSite(denied, SITE, svc), { ok: false, error: 'forbidden' });
    assert.equal(denied.rooms.size, 0);
  });

  test('an allowed viewer joins the site room and the broker room, gets the snapshot, and switches sites cleanly', async () => {
    const { svc, clients } = makeService();
    clients[0].brokerConnects();
    clients[0].deliver(SITE, TELEMETRY);
    const s = fakeSocket(String(engineer._id));
    const r: any = await joinGroundSite(s, SITE, svc);
    assert.equal(r.ok, true);
    assert.equal(r.snapshot.telemetry.water_level_bgl_m, 18.42);
    assert.equal(r.broker.connected, true);
    assert.deepEqual([...s.rooms].sort(), [GROUND_BROKER_ROOM, groundSiteRoom(SITE)].sort());
    await joinGroundSite(s, `${P}/bw4`, svc);
    assert.deepEqual([...s.rooms].sort(), [GROUND_BROKER_ROOM, groundSiteRoom(`${P}/bw4`)].sort());
  });

  test("another customer's site: not_found, no room joined (admins may join any site)", async () => {
    const { svc } = makeService();
    const s = fakeSocket(String(operator._id));
    assert.deepEqual(await joinGroundSite(s, SITE, svc), { ok: false, error: 'not_found' });
    assert.equal(s.rooms.size, 0);
    assert.equal((await joinGroundSite(fakeSocket(String(admin._id)), `${P}/unregistered-site`, svc) as any).ok, true);
  });
});

describe('configuration', () => {
  test('credentials come only from env: .env.example documents the keys empty; no broker secrets in source', () => {
    const example = readFileSync(path.join(ROOT, 'backend/.env.example'), 'utf8');
    for (const k of ['GROUND_MQTT_URL', 'GROUND_MQTT_USERNAME', 'GROUND_MQTT_PASSWORD']) assert.match(example, new RegExp(`^${k}=$`, 'm'), k);
    assert.match(example, /^GROUND_MQTT_TOPIC_PREFIX=capuf\/glt500t$/m);
    const src = readFileSync(path.join(ROOT, 'backend/src/services/groundMonitoringMqttService.ts'), 'utf8');
    assert.doesNotMatch(src, /hivemq\.cloud/i, 'no broker host hard-coded');
    assert.doesNotMatch(src, /password:\s*['"]/, 'no literal password');
    assert.doesNotMatch(src, /console\.\w+\([^)]*\b(password|username|url)\b/, 'credential values never logged');
  });

  test('server.ts mounts the routes after the calibration API, registers the socket handlers and starts/stops the service', () => {
    const server = readFileSync(path.join(ROOT, 'backend/src/server.ts'), 'utf8');
    const cal = server.indexOf("app.use('/api/ground-monitoring/calibration', groundCalibrationRoutes)");
    const gm = server.indexOf("app.use('/api/ground-monitoring', groundMonitoringRoutes)");
    assert.ok(cal > 0 && gm > cal);
    assert.match(server, /registerGroundMonitoringSocketHandlers\(socket\)/);
    assert.match(server, /groundMonitoringService\.start\(/);
    assert.match(server, /groundMonitoringService\.stop\(\)/);
  });
});

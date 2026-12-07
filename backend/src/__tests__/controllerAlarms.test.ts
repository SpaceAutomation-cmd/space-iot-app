/**
 * Phase 2A — 4G controller Alarm Engine: AI HH/H/L/LL limits in engineering units, deadband
 * hysteresis (no chatter), DI state alarms, ACTIVE → ACKNOWLEDGED → CLEARED lifecycle, live
 * socket events, ActivityLog for acknowledgements/resolutions, e-mail deduplication and RBAC.
 * Telemetry enters through ControllerService.handleMessage exactly as from MQTT; models are
 * in-memory; nothing is published and no e-mail leaves the process (fake notifier).
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
delete process.env.CONTROLLER_COMMANDS_ENABLED;
process.env.MQTT_MODE = 'local';

import controllerRoutes from '../routes/controllerRoutes';
import { User } from '../models/User';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ActivityLog } from '../models/ActivityLog';
import { Alarm } from '../models/Alarm';
import { signAccessToken } from '../utils/tokens';
import { ControllerService, controllerService } from '../services/controllerService';
import { ControllerAlarmEngine, alarmEmailCooldownMs, controllerAlarmEngine, publicAlarm } from '../services/controllerAlarmEngine';
import { evaluateRules, limitConditionActive, rulesFromChannels, scaleAi } from '../services/controllerAlarmRules';
import { alarmEmailContent } from '../services/emailService';
import { stateTopic } from '../services/controllerProtocol';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId']]);
const commands = memoryCollection([['commandId']]);
const history = memoryCollection();
const alarms = memoryCollection();
const logs = memoryCollection();
const restores: Array<() => void> = [];

// 0–3 V → 0–30 bar, so bar = volts × 10.
const PRESSURE = { tag: 'Header Pressure', unit: 'bar', inMin: 0, inMax: 3, outMin: 0, outMax: 30, decimals: 1 };
const io = { di: 4, do: 4, ai: 2, ao: 2 };

let clock = Date.UTC(2026, 11, 5, 8, 0, 0);
const emitted: Array<{ room: string; event: string; data: any }> = [];
const mails: Array<{ to: string; severity: string; message: string }> = [];
let engine: ControllerAlarmEngine;
let svc: ControllerService;
let seq = 0;

// Operators have no SCADA page by default (role preset). These tests model an operator an admin
// granted SCADA, so the ROLE (not the module permission) is what refuses writes.
const SCADA_GRANTED = { permissions: ['dashboard', 'reports', 'scada'] };
const mkUser = (role: string, extra: Record<string, unknown> = {}) =>
  seed(users, { name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });

async function mkController(ownerId: unknown, channels: Record<string, unknown>) {
  const controllerId = `c4g-${crypto.randomBytes(8).toString('hex')}`;
  const device = await seed(devices, {
    owner: ownerId, name: `Pump House ${++seq}`, protocol: 'gsm', status: 'provisioning',
    controller: { controllerId, model: 'io-4di4do-2ai2ao', io, channels, rejectedTelemetryCount: 0 },
  });
  return { device, controllerId, deviceId: String(device._id) };
}

let uptime = 100;
async function send(controllerId: string, aiV: [number, number], di: number[] = [1, 1, 1, 1], stepMs = 2_000) {
  clock += stepMs;
  uptime += 2;
  await svc.handleMessage(stateTopic(controllerId), Buffer.from(JSON.stringify({ di, do: [0, 0, 0, 0], ai_v: aiV, ao_v: [0, 0], uptime_s: uptime })));
  await engine.idle();
}

const alarmsOf = (deviceId: string) => alarms.docs.filter((a) => a.sourceId === deviceId);
const openOf = (deviceId: string, code?: string) => alarmsOf(deviceId).filter((a) => a.open && (!code || a.code === code));
const effects = (deviceId: string) => emitted.filter((e) => e.event === 'controllerAlarm' && e.data.deviceId === deviceId).map((e) => `${e.data.alarm.code}:${e.data.effect}`);

before(() => {
  restores.push(
    installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands),
    installStubs(ControllerTelemetry, history), installStubs(Alarm, alarms), installStubs(ActivityLog, logs),
  );
});
after(() => { restores.forEach((r) => r()); delete process.env.MQTT_MODE; });

beforeEach(() => {
  engine = new ControllerAlarmEngine();
  engine.init({
    emit: (room, event, data) => emitted.push({ room, event, data }),
    notify: async (alarm, to) => { mails.push({ to: to.email, severity: alarm.severity, message: alarm.message }); },
    now: () => clock,
    emailCooldownMs: 30 * 60_000,
  });
  svc = new ControllerService();
  svc.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined, now: () => clock, alarms: engine });
});

// ─── Pure rules ─────────────────────────────────────────────────────────────

describe('alarm rules (pure)', () => {
  test('limits are evaluated in engineering units; unscaled channels use volts', () => {
    assert.equal(scaleAi(1.5, PRESSURE), 15);
    assert.equal(scaleAi(1.5, { tag: 'raw' }), 1.5);
    assert.equal(scaleAi(Number.NaN, PRESSURE), null);
    const rules = rulesFromChannels({ ai: [{ ...PRESSURE, alarmsEnabled: true, high: 20, highHigh: 25 }, { high: 2, alarmsEnabled: true }], di: [] });
    assert.deepEqual(rules.map((r) => `${r.channel}:${r.limit}:${r.unit}`), ['AI1:HH:bar', 'AI1:H:bar', 'AI2:H:V']);
    const ev = evaluateRules(rules, { aiV: [2.2, 1.0], di: [] }, { ai: [PRESSURE, {}] } as any, () => false);
    assert.deepEqual(ev.map((e) => e.active), [false, true, false]);   // 22 bar ≥ H 20 only
  });

  test('nothing is evaluated unless alarmsEnabled is true; DI NONE is no rule', () => {
    assert.equal(rulesFromChannels({ ai: [{ ...PRESSURE, high: 20 }], di: [{ alarmOnState: 'NONE' }] } as any).length, 0);
  });

  test('deadband hysteresis: raise at the limit, clear only past limit − deadband', () => {
    // H = 20, deadband 1
    assert.equal(limitConditionActive(20, 20, 'high', 1, false), true);
    assert.equal(limitConditionActive(19.5, 20, 'high', 1, true), true);    // inside the band: stays active
    assert.equal(limitConditionActive(19.5, 20, 'high', 1, false), false);  // inside the band: stays normal
    assert.equal(limitConditionActive(18.9, 20, 'high', 1, true), false);
    // L = 5, deadband 0.5
    assert.equal(limitConditionActive(5, 5, 'low', 0.5, false), true);
    assert.equal(limitConditionActive(5.4, 5, 'low', 0.5, true), true);
    assert.equal(limitConditionActive(5.6, 5, 'low', 0.5, true), false);
  });

  test('e-mail cooldown env is bounded with a safe default', () => {
    assert.equal(alarmEmailCooldownMs({}), 30 * 60_000);
    assert.equal(alarmEmailCooldownMs({ ALARM_EMAIL_COOLDOWN_MINUTES: '5' }), 5 * 60_000);
    for (const bad of ['0', '-3', '99999', 'abc', '1.5']) assert.equal(alarmEmailCooldownMs({ ALARM_EMAIL_COOLDOWN_MINUTES: bad }), 30 * 60_000, bad);
  });

  test('alarm e-mails escape user-configured text', () => {
    const { subject, html } = alarmEmailContent({
      severity: 'CRITICAL', message: '<img src=x onerror=alert(1)> HH', controllerName: 'P&H <1>', channel: 'AI1', tag: '<b>x</b>',
      value: 29, threshold: 25, unit: 'bar', raisedAt: new Date(clock).toISOString(), deviceId: 'abc',
    }, 'https://iot.example.com');
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('<b>x</b>'));
    assert.ok(html.includes('&lt;img'));
    assert.ok(!/[\r\n]/.test(subject));
    assert.ok(html.includes('https://iot.example.com/scada/controllers/abc'));
  });
});

// ─── Engine over live telemetry ──────────────────────────────────────────────

describe('AI limit alarms (HH / H / L / LL)', () => {
  test('each limit raises its own alarm with the configured value and threshold', async () => {
    const owner = await mkUser('engineer');
    const { controllerId, deviceId } = await mkController(owner._id, {
      ai: [{ ...PRESSURE, alarmsEnabled: true, lowLow: 3, low: 6, high: 20, highHigh: 25, deadband: 0.5 }, {}], di: [], do: [],
    });

    await send(controllerId, [1.5, 0]);                      // 15 bar: normal
    assert.equal(alarmsOf(deviceId).length, 0);

    await send(controllerId, [2.7, 0]);                      // 27 bar: H and HH
    const hh = openOf(deviceId, 'CONTROLLER_AI_HIGH_HIGH')[0];
    const h = openOf(deviceId, 'CONTROLLER_AI_HIGH')[0];
    assert.ok(hh && h);
    assert.equal(hh.severity, 'CRITICAL');
    assert.equal(h.severity, 'MEDIUM');
    assert.equal(hh.value, 27);
    assert.equal(hh.threshold, 25);
    assert.equal(hh.unit, 'bar');
    assert.equal(hh.tag, 'Header Pressure');
    assert.equal(hh.status, 'ACTIVE_UNACK');
    assert.match(hh.message, /Header Pressure \(AI1\) High-High alarm: 27\.0 bar ≥ 25\.0 bar/);

    await send(controllerId, [1.0, 0]);                      // 10 bar: H/HH clear (wait for ack)
    assert.equal(openOf(deviceId, 'CONTROLLER_AI_HIGH')[0].status, 'CLEARED_UNACK');
    assert.equal(openOf(deviceId, 'CONTROLLER_AI_HIGH_HIGH')[0].clearValue, 10);

    await send(controllerId, [0.5, 0]);                      // 5 bar: L
    await send(controllerId, [0.2, 0]);                      // 2 bar: LL
    assert.equal(openOf(deviceId, 'CONTROLLER_AI_LOW')[0].active, true);
    assert.equal(openOf(deviceId, 'CONTROLLER_AI_LOW_LOW')[0].severity, 'CRITICAL');
    assert.deepEqual(effects(deviceId), [
      'CONTROLLER_AI_HIGH_HIGH:RAISED', 'CONTROLLER_AI_HIGH:RAISED',
      'CONTROLLER_AI_HIGH_HIGH:CLEARED', 'CONTROLLER_AI_HIGH:CLEARED',
      'CONTROLLER_AI_LOW:RAISED', 'CONTROLLER_AI_LOW_LOW:RAISED',
    ]);
    // Room-scoped, never global.
    assert.ok(emitted.filter((e) => e.event === 'controllerAlarm').every((e) => e.room === `controller:${deviceId}`));
  });

  test('deadband prevents chatter around the limit; without it the alarm re-raises', async () => {
    const owner = await mkUser('engineer');
    const withBand = await mkController(owner._id, { ai: [{ ...PRESSURE, alarmsEnabled: true, high: 20, deadband: 1 }, {}], di: [], do: [] });
    for (const v of [2.0, 1.95, 2.05, 1.92, 2.01, 1.95]) await send(withBand.controllerId, [v, 0]);   // 20…19.2 bar
    let a = openOf(withBand.deviceId)[0];
    assert.equal(a.active, true);
    assert.equal(a.occurrenceCount, 1);
    assert.deepEqual(effects(withBand.deviceId), ['CONTROLLER_AI_HIGH:RAISED']);
    await send(withBand.controllerId, [1.85, 0]);           // 18.5 bar < 20 − 1 → clears
    a = openOf(withBand.deviceId)[0];
    assert.equal(a.status, 'CLEARED_UNACK');

    const noBand = await mkController(owner._id, { ai: [{ ...PRESSURE, alarmsEnabled: true, high: 20 }, {}], di: [], do: [] });
    for (const v of [2.0, 1.95, 2.05, 1.92]) await send(noBand.controllerId, [v, 0]);
    assert.equal(openOf(noBand.deviceId)[0].occurrenceCount, 2, 'chatter: the same episode re-raised');
    assert.equal(alarmsOf(noBand.deviceId).length, 1, 'still one episode (deduplicated by fingerprint)');
  });

  test('writes only on transitions, never per packet', async () => {
    const owner = await mkUser('engineer');
    const { controllerId, deviceId } = await mkController(owner._id, { ai: [{ ...PRESSURE, alarmsEnabled: true, high: 20 }, {}], di: [], do: [] });
    await send(controllerId, [2.5, 0]);
    const updatedAt = openOf(deviceId)[0].updatedAt;
    for (let i = 0; i < 5; i++) await send(controllerId, [2.6, 0]);
    assert.equal(openOf(deviceId)[0].updatedAt, updatedAt);
    assert.equal(effects(deviceId).length, 1);
  });
});

describe('DI state alarms', () => {
  test('alarm on LOW with configured severity and message; clears to CLEARED_UNACK and stays visible', async () => {
    const owner = await mkUser('engineer');
    const { controllerId, deviceId } = await mkController(owner._id, {
      ai: [{}, {}], do: [],
      di: [{}, { tag: 'Pump Trip', alarmOnState: 'LOW', alarmSeverity: 'WARNING', alarmMessage: 'Pump tripped on overload' }, { alarmOnState: 'HIGH' }, { alarmOnState: 'NONE' }],
    });
    await send(controllerId, [0, 0], [1, 1, 0, 1]);
    assert.equal(alarmsOf(deviceId).length, 0);
    await send(controllerId, [0, 0], [1, 0, 1, 0]);
    const di2 = openOf(deviceId).find((a) => a.channel === 'DI2');
    const di3 = openOf(deviceId).find((a) => a.channel === 'DI3');
    assert.equal(di2.severity, 'WARNING');
    assert.equal(di2.message, 'Pump tripped on overload');
    assert.equal(di3.severity, 'HIGH');                     // DI default
    assert.equal(openOf(deviceId).length, 2, 'DI4 NONE never alarms');
    await send(controllerId, [0, 0], [1, 1, 0, 0]);
    assert.equal(openOf(deviceId).find((a) => a.channel === 'DI2').status, 'CLEARED_UNACK');
  });
});

describe('lifecycle and operator actions (engine)', () => {
  test('ACTIVE → ACKNOWLEDGED → cleared closes; a cleared alarm closes on acknowledge; resolve refuses while active', async () => {
    const owner = await mkUser('engineer');
    const { controllerId, deviceId } = await mkController(owner._id, { ai: [{ ...PRESSURE, alarmsEnabled: true, high: 20 }, {}], di: [], do: [] });
    await send(controllerId, [2.5, 0]);
    const id = String(openOf(deviceId)[0]._id);

    await assert.rejects(engine.resolve(id, String(owner._id), owner), (e: any) => e.status === 409 && e.code === 'ALARM_STILL_ACTIVE');
    const ack = await engine.acknowledge(id, String(owner._id), owner, 'Operator on site');
    assert.equal(ack.effect, 'ACKNOWLEDGED');
    assert.equal(ack.alarm.status, 'ACTIVE_ACK');
    assert.equal(ack.alarm.ackNote, 'Operator on site');
    assert.equal((await engine.acknowledge(id, String(owner._id), owner)).effect, 'NO_CHANGE');

    await send(controllerId, [1.0, 0]);
    const closed = alarmsOf(deviceId)[0];
    assert.equal(closed.status, 'CLOSED');
    assert.equal(closed.open, false);

    // New episode → cleared → resolve with a note closes it.
    await send(controllerId, [2.5, 0]);
    await send(controllerId, [1.0, 0]);
    const second = openOf(deviceId)[0];
    assert.equal(second.status, 'CLEARED_UNACK');
    const res = await engine.resolve(String(second._id), String(owner._id), owner, 'Sensor recalibrated');
    assert.equal(res.alarm.status, 'CLOSED');
    assert.equal(res.alarm.resolutionNote, 'Sensor recalibrated');
    assert.equal(publicAlarm(res.alarm).resolvedBy, owner.name);
    assert.ok(!JSON.stringify(publicAlarm(res.alarm)).includes(String(owner._id)), 'no user IDs in the public view');

    // Another owner cannot touch it.
    const other = await mkUser('admin');
    await assert.rejects(engine.acknowledge(String(second._id), String(other._id), other), (e: any) => e.status === 404);
  });

  test('removing or disabling a rule clears its active alarm; deleting the controller closes open alarms', async () => {
    const owner = await mkUser('engineer');
    const { device, controllerId, deviceId } = await mkController(owner._id, { ai: [{ ...PRESSURE, alarmsEnabled: true, high: 20 }, {}], di: [], do: [] });
    await send(controllerId, [2.5, 0]);
    device.controller.channels = { ai: [{ ...PRESSURE, alarmsEnabled: false, high: 20 }, {}], di: [], do: [] };
    await svc.channelsUpdated(device);
    const a = openOf(deviceId)[0];
    assert.equal(a.status, 'CLEARED_UNACK');
    assert.match(a.resolutionNote, /rule removed or disabled/);
    await send(controllerId, [2.9, 0]);                      // disabled: no new alarm
    assert.equal(alarmsOf(deviceId).length, 1);

    await engine.closeForDeletedDevice(deviceId);
    assert.equal(openOf(deviceId).length, 0);
  });
});

describe('e-mail notifications', () => {
  test('CRITICAL/HIGH only, once per condition per cooldown, across episodes', async () => {
    mails.length = 0;
    const owner = await mkUser('engineer');
    const { controllerId, deviceId } = await mkController(owner._id, {
      ai: [{ ...PRESSURE, alarmsEnabled: true, high: 20, highHigh: 25 }, {}], di: [], do: [],
    });
    await send(controllerId, [2.7, 0]);                      // H (MEDIUM, no mail) + HH (CRITICAL, mail)
    assert.equal(mails.length, 1);
    assert.equal(mails[0].severity, 'CRITICAL');
    assert.equal(mails[0].to, owner.email);

    // The fault chatters: re-raised several times, still one mail.
    for (let i = 0; i < 4; i++) { await send(controllerId, [1.0, 0]); await send(controllerId, [2.7, 0]); }
    assert.equal(mails.length, 1);

    // Acknowledge + clear (closes), then a NEW episode within the cooldown: still no mail.
    const hh = openOf(deviceId, 'CONTROLLER_AI_HIGH_HIGH')[0];
    await engine.acknowledge(String(hh._id), String(owner._id), owner);
    await send(controllerId, [1.0, 0]);
    assert.equal(openOf(deviceId, 'CONTROLLER_AI_HIGH_HIGH').length, 0);
    await send(controllerId, [2.7, 0]);
    assert.equal(mails.length, 1);

    // A restarted engine (empty memory) still honours the cooldown from the database.
    engine.reset();
    await send(controllerId, [1.0, 0]);
    await send(controllerId, [2.7, 0]);
    assert.equal(mails.length, 1);

    // After the cooldown a new raise e-mails again.
    clock += 31 * 60_000;
    await send(controllerId, [1.0, 0]);
    await send(controllerId, [2.7, 0]);
    assert.equal(mails.length, 2);
    assert.ok(alarmsOf(deviceId).some((a) => a.emailNotifiedAt));
  });

  test('no notifier (SMTP not configured) → no e-mail, alarms still recorded', async () => {
    const quiet = new ControllerAlarmEngine();
    quiet.init({ emit: () => undefined, notify: null, now: () => clock });
    const s2 = new ControllerService();
    s2.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined, now: () => clock, alarms: quiet });
    const owner = await mkUser('engineer');
    const { controllerId, deviceId } = await mkController(owner._id, { ai: [{ ...PRESSURE, alarmsEnabled: true, highHigh: 25 }, {}], di: [], do: [] });
    const before = mails.length;
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      clock += 2_000;
      await s2.handleMessage(stateTopic(controllerId), Buffer.from(JSON.stringify({ di: [0, 0, 0, 0], do: [0, 0, 0, 0], ai_v: [2.9, 0], ao_v: [0, 0], uptime_s: 50 })));
      await quiet.idle();
    } finally { console.warn = warn; }
    assert.equal(mails.length, before);
    assert.equal(openOf(deviceId).length, 1);
  });
});

// ─── HTTP: listing, acknowledge / resolve RBAC, alarm configuration RBAC ─────

describe('alarm API and RBAC', () => {
  let server: http.Server;
  let base = '';
  let owner: any, supervisor: any, operator: any, stranger: any;
  let ctrl: { controllerId: string; deviceId: string; device: any };

  async function call(method: string, path: string, user?: any, body?: unknown) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
    const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  }
  const channelsBody = (ai0: Record<string, unknown>, di1: Record<string, unknown> = {}) => ({
    di: [{}, di1, {}, {}], do: [{}, {}, {}, {}], ai: [ai0, {}],
  });

  before(async () => {
    controllerAlarmEngine.reset();
    controllerAlarmEngine.init({ emit: (room, event, data) => emitted.push({ room, event, data }), notify: null, now: () => clock });
    controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined, now: () => clock, alarms: controllerAlarmEngine });
    const app = express();
    app.use(express.json());
    app.use('/api/controllers', controllerRoutes);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as any).port}`;

    owner = await mkUser('engineer');
    supervisor = await mkUser('supervisor');
    operator = await mkUser('operator', SCADA_GRANTED);
    stranger = await mkUser('admin');
    ctrl = await mkController(owner._id, { ai: [{ ...PRESSURE }, {}], di: [{}, {}, {}, {}], do: [{}, {}, {}, {}] });
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    controllerService.reset();
    controllerAlarmEngine.reset();
  });

  test('engineer configures limits and DI rules; invalid limits are rejected', async () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ['unordered', { ...PRESSURE, alarmsEnabled: true, low: 20, high: 10 }],
      ['HH below H', { ...PRESSURE, alarmsEnabled: true, high: 20, highHigh: 20 }],
      ['enabled without limits', { ...PRESSURE, alarmsEnabled: true }],
      ['negative deadband', { ...PRESSURE, alarmsEnabled: true, high: 20, deadband: -1 }],
      ['string limit', { ...PRESSURE, alarmsEnabled: true, high: 'abc' }],
    ];
    for (const [name, ai0] of bad) assert.equal((await call('PUT', `/api/controllers/${ctrl.deviceId}/channels`, owner, channelsBody(ai0))).status, 400, name);
    assert.equal((await call('PUT', `/api/controllers/${ctrl.deviceId}/channels`, owner, channelsBody(PRESSURE, { alarmOnState: 'SOMETIMES' }))).status, 400);
    assert.equal((await call('PUT', `/api/controllers/${ctrl.deviceId}/channels`, owner, channelsBody(PRESSURE, { alarmSeverity: 'INFO', alarmOnState: 'LOW' }))).status, 400);

    const ok = await call('PUT', `/api/controllers/${ctrl.deviceId}/channels`, owner,
      channelsBody({ ...PRESSURE, alarmsEnabled: true, low: 6, high: 20, highHigh: 25, deadband: 0.5 }, { tag: 'Trip', alarmOnState: 'LOW', alarmSeverity: 'CRITICAL', alarmMessage: 'Trip!' }));
    assert.equal(ok.status, 200);
    const saved = ok.json.controller.controller.channels;
    assert.deepEqual({ ...saved.ai[0] }, { ...PRESSURE, alarmsEnabled: true, low: 6, high: 20, highHigh: 25, deadband: 0.5 });
    assert.equal(saved.di[1].alarmSeverity, 'CRITICAL');
    const log = logs.docs.find((l) => l.action === 'CONTROLLER_ALARM_CONFIG_CHANGED' && l.targetId === ctrl.deviceId);
    assert.ok(log, 'alarm configuration change audited');
    assert.equal(log.after.alarms.ai[0].high, 20);
    assert.deepEqual(log.before.alarms.ai[0], { inMin: 0, inMax: 3, outMin: 0, outMax: 30 });
  });

  test('a supervisor (control role, not engineer) may rename channels but not change alarm rules', async () => {
    // Make the supervisor own a controller with existing rules.
    const own = await mkController(supervisor._id, { ai: [{ ...PRESSURE, alarmsEnabled: true, high: 20 }, {}], di: [{}, {}, {}, {}], do: [{}, {}, {}, {}] });
    const rename = await call('PUT', `/api/controllers/${own.deviceId}/channels`, supervisor, channelsBody({ ...PRESSURE, tag: 'Renamed', alarmsEnabled: true, high: 20 }));
    assert.equal(rename.status, 200);
    const change = await call('PUT', `/api/controllers/${own.deviceId}/channels`, supervisor, channelsBody({ ...PRESSURE, alarmsEnabled: true, high: 28 }));
    assert.equal(change.status, 403);
    assert.equal(change.json.code, 'ALARM_CONFIG_FORBIDDEN');
    const disable = await call('PUT', `/api/controllers/${own.deviceId}/channels`, supervisor, channelsBody({ ...PRESSURE, alarmsEnabled: false, high: 20 }));
    assert.equal(disable.status, 403);
    assert.ok(logs.docs.some((l) => l.action === 'CONTROLLER_ACCESS_DENIED' && l.details?.action === 'update_alarm_config'));
  });

  test('list: own alarms only, with severity / status / device / date filters', async () => {
    await send(ctrl.controllerId, [2.7, 0], [1, 0, 1, 1]);   // H + HH + DI2 (CRITICAL)
    const all = await call('GET', '/api/controllers/alarms', owner);
    assert.equal(all.status, 200);
    assert.deepEqual(all.json.alarms.map((a: any) => a.channel + ':' + (a.limit ?? a.alarmOnState)).sort(), ['AI1:H', 'AI1:HH', 'DI2:LOW']);
    assert.equal(all.json.summary.open, 3);
    assert.equal(all.json.summary.bySeverity.CRITICAL, 2);
    const crit = await call('GET', '/api/controllers/alarms?severity=CRITICAL', owner);
    assert.equal(crit.json.alarms.length, 2);
    assert.equal((await call('GET', `/api/controllers/alarms?deviceId=${ctrl.deviceId}&status=ACTIVE_UNACK`, owner)).json.alarms.length, 3);
    assert.equal((await call('GET', '/api/controllers/alarms?status=history', owner)).json.alarms.length, 0);
    const future = new Date(clock + 60_000).toISOString();
    assert.equal((await call('GET', `/api/controllers/alarms?from=${future}`, owner)).json.alarms.length, 0);
    assert.equal((await call('GET', '/api/controllers/alarms?severity=SEVERE', owner)).status, 400);
    assert.equal((await call('GET', '/api/controllers/alarms?status=weird', owner)).status, 400);
    // Operators (view-only) may list their own; strangers see none of these.
    assert.equal((await call('GET', '/api/controllers/alarms', operator)).json.alarms.length, 0);
    assert.equal((await call('GET', '/api/controllers/alarms', stranger)).json.alarms.length, 0);
    assert.equal((await call('GET', '/api/controllers/alarms')).status, 401);
  });

  test('acknowledge / resolve: control roles on own alarms; audited with before/after', async () => {
    const hh = openOf(ctrl.deviceId, 'CONTROLLER_AI_HIGH_HIGH')[0];
    const url = (id: string, action: string) => `/api/controllers/alarms/${id}/${action}`;

    // Operator owning an alarm still cannot acknowledge (role), stranger gets 404, junk id 404.
    const opCtrl = await mkController(operator._id, { ai: [{ ...PRESSURE, alarmsEnabled: true, high: 20 }, {}], di: [], do: [] });
    await send(opCtrl.controllerId, [2.5, 0]);
    const opAlarm = openOf(opCtrl.deviceId)[0];
    assert.equal((await call('POST', url(String(opAlarm._id), 'acknowledge'), operator, {})).status, 403);
    assert.equal((await call('POST', url(String(hh._id), 'acknowledge'), stranger, {})).status, 404);
    assert.equal((await call('POST', url('not-an-id', 'acknowledge'), owner, {})).status, 404);
    assert.equal((await call('POST', url(String(hh._id), 'acknowledge'), owner, { note: 'x', extra: 1 })).status, 400);

    const resolveActive = await call('POST', url(String(hh._id), 'resolve'), owner, {});
    assert.equal(resolveActive.status, 409);
    assert.equal(resolveActive.json.code, 'ALARM_STILL_ACTIVE');

    const ack = await call('POST', url(String(hh._id), 'acknowledge'), owner, { note: 'Investigating' });
    assert.equal(ack.status, 200);
    assert.equal(ack.json.alarm.status, 'ACTIVE_ACK');
    assert.equal(ack.json.alarm.acknowledgedBy, owner.name);
    const log = logs.docs.find((l) => l.action === 'CONTROLLER_ALARM_ACKNOWLEDGED' && l.details?.alarmId === String(hh._id));
    assert.ok(log);
    assert.deepEqual(log.before, { status: 'ACTIVE_UNACK', active: true, acknowledged: false });
    assert.equal(log.after.status, 'ACTIVE_ACK');
    assert.ok(emitted.some((e) => e.event === 'controllerAlarm' && e.data.effect === 'ACKNOWLEDGED' && e.data.alarm.id === String(hh._id)));

    // Value back to normal: H/HH clear; DI2 still in alarm.
    await send(ctrl.controllerId, [1.0, 0], [1, 0, 1, 1]);
    const h = openOf(ctrl.deviceId, 'CONTROLLER_AI_HIGH')[0];
    assert.equal(h.status, 'CLEARED_UNACK');
    const resolved = await call('POST', url(String(h._id), 'resolve'), supervisor, { note: 'x' });
    assert.equal(resolved.status, 404, 'supervisor does not own this controller');
    const r = await call('POST', url(String(h._id), 'resolve'), owner, { note: 'Pressure relief adjusted' });
    assert.equal(r.status, 200);
    assert.equal(r.json.alarm.status, 'CLOSED');
    assert.ok(logs.docs.some((l) => l.action === 'CONTROLLER_ALARM_RESOLVED' && l.details?.note === 'Pressure relief adjusted'));
    assert.equal((await call('GET', '/api/controllers/alarms?status=history', owner)).json.alarms.length, 2);   // HH (closed on clear after ack) + H

    // The controller activity feed exposes the alarm actions with safe details only.
    const feed = await call('GET', '/api/controllers/activity', owner);
    const item = feed.json.activity.find((a: any) => a.action === 'CONTROLLER_ALARM_RESOLVED');
    assert.equal(item.details.channel, 'AI1');
    assert.equal(item.details.severity, 'MEDIUM');
    assert.equal(item.details.note, undefined);
  });
});

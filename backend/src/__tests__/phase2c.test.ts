/**
 * Phase 2C — DO interlocks & permissives (pre-publish evaluation, fail-safe, no bypass, RBAC,
 * audit), controller report exports (CSV / XLSX / PDF generation, scope, validation, audit) and
 * the legacy DeviceData retention policy (TTL schema + collMod sync). In-memory models; the
 * publish function is a recorder — nothing reaches a broker.
 */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import zlib from 'zlib';
import express from 'express';
import mongoose from 'mongoose';
import ExcelJS from 'exceljs';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
process.env.MQTT_MODE = 'local';

import controllerRoutes from '../routes/controllerRoutes';
import reportRoutes from '../routes/reportRoutes';
import { User } from '../models/User';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ActivityLog } from '../models/ActivityLog';
import { Alarm } from '../models/Alarm';
import { Project } from '../models/Project';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import {
  DEFAULT_DEVICE_DATA_RETENTION_DAYS, DEVICE_DATA_TTL_INDEX, DeviceData, deviceDataRetentionDays, deviceDataTtlSeconds, syncDeviceDataRetention,
} from '../models/DeviceData';
import { signAccessToken } from '../utils/tokens';
import { ControllerService, ControllerServiceError, controllerService } from '../services/controllerService';
import { evaluateInterlocks, describeCondition, InterlockRule } from '../services/controllerInterlocks';
import { stateTopic } from '../services/controllerProtocol';
import { csvField, formatTime, utcOffsetLabel } from '../services/reports/reportTable';
import { pdfString } from '../services/reports/pdfWriter';
import { memoryCollection, installStubs, seed, MemoryCollection } from './helpers/memoryModel';

// 0–3 V → 0–100 %  (percent = volts × 33.33…)
const LEVEL = { tag: 'Tank Level', unit: '%', inMin: 0, inMax: 3, outMin: 0, outMax: 100, decimals: 1 };
const io = { di: 4, do: 4, ai: 2, ao: 2 };
const telemetry = (over: Record<string, unknown> = {}) =>
  Buffer.from(JSON.stringify({ di: [0, 0, 0, 0], do: [0, 0, 0, 0], ai_v: [1.5, 1.5], ao_v: [0, 0], uptime_s: 100, ...over }));

const rule = (over: Partial<InterlockRule> & Pick<InterlockRule, 'condition'>): InterlockRule => ({
  id: `rule-${crypto.randomBytes(4).toString('hex')}`, target: 'DO1', action: 'ON', type: 'INTERLOCK', reason: 'Dry-run protection: tank level below 15%', enabled: true, ...over,
});

// ─── Interlock engine (service level) ────────────────────────────────────────

describe('interlocks: pure evaluation', () => {
  const ctx = (aiV: number[], di: boolean[], critical: boolean | null = false) =>
    ({ state: { aiV, di }, channels: { ai: [LEVEL, {}], di: [{}, {}, { tag: 'Valve Open' }, {}] } as any, hasActiveCriticalAlarm: critical });
  const dry = rule({ condition: { source: 'AI', channel: 'AI1', operator: '<', value: 15 } });

  test('AI condition uses the scaled engineering value; action ON/OFF/BOTH and enabled are honoured', () => {
    const hits = evaluateInterlocks([dry], 'DO1', true, ctx([0.3, 0], [false, false, false, false]));   // 10 %
    assert.equal(hits.length, 1);
    assert.equal(hits[0].observed, '10 %');
    assert.equal(hits[0].condition, 'AI1 Tank Level < 15 %');
    assert.equal(hits[0].failSafe, false);
    assert.equal(evaluateInterlocks([dry], 'DO1', false, ctx([0.3, 0], [])).length, 0, 'OFF not guarded');
    assert.equal(evaluateInterlocks([dry], 'DO2', true, ctx([0.3, 0], [])).length, 0, 'other output');
    assert.equal(evaluateInterlocks([dry], 'DO1', true, ctx([1.5, 0], [])).length, 0, '50 % is fine');
    assert.equal(evaluateInterlocks([{ ...dry, enabled: false }], 'DO1', true, ctx([0.3, 0], [])).length, 0);
    assert.equal(evaluateInterlocks([{ ...dry, action: 'BOTH' }], 'DO1', false, ctx([0.3, 0], [])).length, 1);
  });

  test('permissive DI rule; critical-alarm rule; unknown inputs fail safe', () => {
    const permissive = rule({ target: 'DO2', type: 'PERMISSIVE', reason: 'Valve must be open', condition: { source: 'DI', channel: 'DI3', state: 'HIGH' } });
    assert.equal(evaluateInterlocks([permissive], 'DO2', true, ctx([1, 1], [false, false, false, false])).length, 1);
    assert.equal(evaluateInterlocks([permissive], 'DO2', true, ctx([1, 1], [false, false, true, false])).length, 0);
    assert.equal(describeCondition(permissive.condition, ctx([], []).channels), 'DI3 Valve Open is HIGH');
    const crit = rule({ condition: { source: 'CRITICAL_ALARM' } });
    assert.equal(evaluateInterlocks([crit], 'DO1', true, ctx([1, 1], [], true)).length, 1);
    assert.equal(evaluateInterlocks([crit], 'DO1', true, ctx([1, 1], [], false)).length, 0);
    const unknownAlarm = evaluateInterlocks([crit], 'DO1', true, ctx([1, 1], [], null));
    assert.equal(unknownAlarm[0].failSafe, true);
    const noState = evaluateInterlocks([permissive, dry], 'DO1', true, { state: null, channels: null, hasActiveCriticalAlarm: false });
    assert.equal(noState.length, 1);
    assert.equal(noState[0].failSafe, true);
    assert.equal(noState[0].observed, 'no fresh telemetry');
    const missing = evaluateInterlocks([permissive], 'DO2', true, { state: { aiV: [1], di: [true] }, channels: null, hasActiveCriticalAlarm: false });
    assert.equal(missing[0].failSafe, true, 'DI3 not reported → block, even for a permissive');
  });
});

describe('interlocks: enforced before publishing (ControllerService)', () => {
  const ID = 'c4g-0a0b0c0d0e0f1011';
  let devices: MemoryCollection, commands: MemoryCollection, history: MemoryCollection, alarms: MemoryCollection;
  let restores: Array<() => void> = [];
  let svc: ControllerService;
  let published: string[];
  let device: any;
  let rid = 0;
  const issue = (channel: string, value: number) =>
    svc.issueCommand({ device, issuedBy: String(device.owner), channel, value, clientRequestId: `req-${String(++rid).padStart(8, '0')}` });

  beforeEach(async () => {
    devices = memoryCollection([['controller.controllerId']]);
    commands = memoryCollection([['commandId'], ['device', 'clientRequestId']]);
    history = memoryCollection();
    alarms = memoryCollection();
    restores = [installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands), installStubs(ControllerTelemetry, history), installStubs(Alarm, alarms)];
    process.env.CONTROLLER_COMMANDS_ENABLED = 'true';
    published = [];
    device = await seed(devices, {
      owner: new mongoose.Types.ObjectId(), name: 'Pump House', protocol: 'gsm', status: 'provisioning',
      controller: {
        controllerId: ID, model: 'io-4di4do-2ai2ao', io, credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0,
        channels: { ai: [LEVEL, {}], di: [{}, {}, {}, {}], do: [{}, {}, {}, {}] },
        interlocks: [
          rule({ id: 'dry-run-0001', condition: { source: 'AI', channel: 'AI1', operator: '<', value: 15 } }),
          rule({ id: 'critical-0002', target: 'DO2', action: 'BOTH', reason: 'Stop on any critical alarm', condition: { source: 'CRITICAL_ALARM' } }),
        ],
      },
    });
    svc = new ControllerService();
    svc.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async (_t, p) => { published.push(p); } });
  });
  afterEach(() => { svc.reset(); restores.forEach((r) => r()); delete process.env.CONTROLLER_COMMANDS_ENABLED; });

  test('a triggered interlock refuses with 409 INTERLOCK_BLOCKED and the reasons; nothing is published or stored', async () => {
    await svc.handleMessage(stateTopic(ID), telemetry({ ai_v: [0.3, 0] }));   // 10 %
    await assert.rejects(issue('DO1', 1), (e: any) => {
      assert.ok(e instanceof ControllerServiceError);
      assert.equal(e.status, 409);
      assert.equal(e.code, 'INTERLOCK_BLOCKED');
      const hits = e.details?.interlocks as any[];
      assert.equal(hits.length, 1);
      assert.equal(hits[0].reason, 'Dry-run protection: tank level below 15%');
      assert.equal(hits[0].observed, '10 %');
      assert.match(e.message, /Dry-run protection/);
      return true;
    });
    assert.equal(published.length, 0);
    assert.equal(commands.docs.length, 0);
    // OFF is not guarded by this rule, and a healthy level allows ON.
    await issue('DO1', 0);
    await svc.handleMessage(stateTopic(ID), telemetry({ ai_v: [1.5, 0], uptime_s: 102 }));
    await issue('DO1', 1);
    assert.equal(published.length, 2);
  });

  test('active CRITICAL alarm blocks; alarm lookup failure blocks fail-safe', async () => {
    await svc.handleMessage(stateTopic(ID), telemetry());
    await issue('DO2', 1);
    assert.equal(published.length, 1, 'no critical alarm: allowed');
    await seed(alarms, { owner: device.owner, sourceType: 'controller', sourceId: String(device._id), open: true, active: true, severity: 'CRITICAL', code: 'CONTROLLER_AI_HIGH_HIGH' });
    await assert.rejects(issue('DO2', 0), (e: any) => e.code === 'INTERLOCK_BLOCKED');
    const restore = Alarm.findOne;
    (Alarm as any).findOne = () => { throw new Error('db down'); };
    const err = console.error;
    console.error = () => undefined;
    try {
      await alarms.stubs.deleteOne({ severity: 'CRITICAL' });
      await assert.rejects(issue('DO2', 1), (e: any) => e.details.interlocks[0].failSafe === true);
    } finally { (Alarm as any).findOne = restore; console.error = err; }
  });

  test('fail-safe: after a restart, before fresh telemetry is in memory, a sensor rule blocks', async () => {
    device.controller.lastTelemetryAt = new Date();   // link looks live from the stored snapshot …
    await assert.rejects(issue('DO1', 1), (e: any) => {  // … but there is no fresh in-memory reading
      assert.equal(e.code, 'INTERLOCK_BLOCKED');
      assert.equal(e.details.interlocks[0].failSafe, true);
      assert.equal(e.details.interlocks[0].observed, 'no fresh telemetry');
      return true;
    });
    assert.equal(published.length, 0);
    // An output without rules is unaffected.
    await issue('DO3', 1);
    assert.equal(published.length, 1);
  });
});

// ─── HTTP: interlock configuration RBAC + audit, blocked command, reports ─────

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId'], ['controller.assetId']]);
const commands = memoryCollection([['commandId'], ['device', 'clientRequestId']]);
const history = memoryCollection();
const logs = memoryCollection();
const alarms = memoryCollection();
const projects = memoryCollection();
const plants = memoryCollection();
const sites = memoryCollection();
const restores: Array<() => void> = [];
let server: http.Server;
let base = '';
let engineer: any, supervisor: any, operator: any, stranger: any;
let ctrl: any, other: any;
const published: string[] = [];

// Operators have no SCADA page by default (role preset). These tests model an operator an admin
// granted SCADA, so the ROLE (not the module permission) is what refuses writes.
const SCADA_GRANTED = { permissions: ['dashboard', 'reports', 'scada'] };
const mkUser = (role: string, extra: Record<string, unknown> = {}) => seed(users, { name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });
async function call(method: string, path: string, user?: any, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const buf = Buffer.from(await res.arrayBuffer());
  let json: any;
  if ((res.headers.get('content-type') ?? '').includes('json')) json = JSON.parse(buf.toString('utf8'));
  return { status: res.status, json, buf, headers: res.headers };
}
const logsFor = (a: string) => logs.docs.filter((l) => l.action === a);

describe('HTTP', () => {
  before(async () => {
    restores.push(
      installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands),
      installStubs(ControllerTelemetry, history), installStubs(ActivityLog, logs), installStubs(Alarm, alarms),
      installStubs(Project, projects), installStubs(Plant, plants), installStubs(Site, sites),
    );
    process.env.CONTROLLER_COMMANDS_ENABLED = 'true';
    controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async (_t, p) => { published.push(p); } });
    const app = express();
    app.use(express.json());
    app.use('/api/controllers', controllerRoutes);
    app.use('/api/reports', reportRoutes);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as any).port}`;

    engineer = await mkUser('engineer');
    supervisor = await mkUser('supervisor');
    operator = await mkUser('operator', SCADA_GRANTED);
    stranger = await mkUser('engineer');
    const project = await seed(projects, { code: 'ALPHA', name: 'Alpha Project', nameKey: 'alpha project', owner: engineer._id, status: 'active' });
    const site = await seed(sites, { code: 'VA', name: 'Village A', projectId: project._id, plantId: new mongoose.Types.ObjectId(), status: 'active' });
    ctrl = await seed(devices, {
      owner: engineer._id, name: 'Pump House', protocol: 'gsm', status: 'online',
      controller: {
        controllerId: 'c4g-1111222233334444', assetId: 'PH-01', model: 'io-4di4do-2ai2ao', io, credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0,
        channels: { ai: [LEVEL, { tag: '=HYPERLINK("http://x")' }], di: [{ tag: 'Pump Run' }, {}, {}, {}], do: [{}, {}, {}, {}] },
        registration: { communicationType: '4G', siteName: 'Village A', project: 'Alpha Project', projectId: project._id, siteId: site._id, registeredBy: engineer._id, registeredAt: new Date() },
      },
    });
    other = await seed(devices, {
      owner: stranger._id, name: 'Not yours', protocol: 'gsm', status: 'online',
      controller: { controllerId: 'c4g-5555666677778888', model: 'io-4di4do-2ai2ao', io, rejectedTelemetryCount: 0 },
    });
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    controllerService.reset();
    restores.forEach((r) => r());
    delete process.env.CONTROLLER_COMMANDS_ENABLED;
    delete process.env.MQTT_MODE;
  });

  describe('interlock configuration', () => {
    const body = (over: Record<string, unknown> = {}) => ({
      interlocks: [{ target: 'DO1', action: 'ON', condition: { source: 'AI', channel: 'AI1', operator: '<', value: 15 }, reason: 'Dry-run protection: tank level below 15%', ...over }],
    });

    test('engineer saves rules (ids generated, audited before/after); bad rules are 400', async () => {
      const r = await call('PUT', `/api/controllers/${ctrl._id}/interlocks`, engineer, body());
      assert.equal(r.status, 200);
      const saved = r.json.controller.controller.interlocks;
      assert.equal(saved.length, 1);
      assert.match(saved[0].id, /^[0-9a-f-]{36}$/);
      assert.equal(saved[0].type, 'INTERLOCK');
      assert.equal(saved[0].enabled, true);
      const log = logsFor('CONTROLLER_INTERLOCKS_CHANGED').pop();
      assert.deepEqual(log.before.interlocks, []);
      assert.equal(log.after.interlocks[0].condition, 'AI1 Tank Level < 15 %');
      // An edit keeps the id; the audit shows both versions.
      const again = await call('PUT', `/api/controllers/${ctrl._id}/interlocks`, engineer, body({ id: saved[0].id, enabled: false }));
      assert.equal(again.json.controller.controller.interlocks[0].id, saved[0].id);
      assert.equal(logsFor('CONTROLLER_INTERLOCKS_CHANGED').pop().before.interlocks[0].enabled, true);

      for (const [name, b] of [
        ['DO5', body({ target: 'DO5' })], ['AI3', body({ condition: { source: 'AI', channel: 'AI3', operator: '<', value: 1 } })],
        ['DI9', body({ condition: { source: 'DI', channel: 'DI9', state: 'HIGH' } })], ['no reason', body({ reason: ' ' })],
        ['bad op', body({ condition: { source: 'AI', channel: 'AI1', operator: '==', value: 1 } })], ['unknown key', body({ bypass: true })],
        ['bad action', body({ action: 'TOGGLE' })], ['too many', { interlocks: Array.from({ length: 33 }, () => body().interlocks[0]) }],
      ] as const) {
        assert.equal((await call('PUT', `/api/controllers/${ctrl._id}/interlocks`, engineer, b)).status, 400, name);
      }
    });

    test('only engineer / admin / super_admin may change interlocks (denials audited); others get 404 for foreign controllers', async () => {
      const own = await seed(devices, { owner: supervisor._id, name: 'Sup', protocol: 'gsm', status: 'online', controller: { controllerId: 'c4g-9999aaaabbbbcccc', model: 'io-4di4do-2ai2ao', io, rejectedTelemetryCount: 0 } });
      assert.equal((await call('PUT', `/api/controllers/${own._id}/interlocks`, supervisor, body())).status, 403);
      assert.ok(logsFor('CONTROLLER_ACCESS_DENIED').some((l) => l.details?.action === 'update_interlocks'));
      assert.equal((await call('PUT', `/api/controllers/${ctrl._id}/interlocks`, stranger, body())).status, 404);
      assert.equal((await call('PUT', `/api/controllers/${ctrl._id}/interlocks`, operator, body())).status, 404);
      assert.equal((await call('PUT', `/api/controllers/${ctrl._id}/interlocks`, undefined, body())).status, 401);
    });

    test('a blocked command returns 409 INTERLOCK_BLOCKED with reasons, is audited, and cannot be bypassed', async () => {
      await call('PUT', `/api/controllers/${ctrl._id}/interlocks`, engineer, body());
      await controllerService.handleMessage(stateTopic(ctrl.controller.controllerId), telemetry({ ai_v: [0.3, 0] }));
      const r = await call('POST', `/api/controllers/${ctrl._id}/commands`, engineer, { channel: 'DO1', value: 1, clientRequestId: 'req-block-0001' });
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'INTERLOCK_BLOCKED');
      assert.equal(r.json.interlocks[0].reason, 'Dry-run protection: tank level below 15%');
      const log = logsFor('CONTROLLER_COMMAND_BLOCKED').pop();
      assert.equal(log.details.code, 'INTERLOCK_BLOCKED');
      assert.equal(log.details.interlocks[0].reason, 'Dry-run protection: tank level below 15%');
      assert.equal(published.length, 0);
      for (const extra of [{ bypassInterlocks: true }, { force: true }, { override: 'yes' }]) {
        const b = await call('POST', `/api/controllers/${ctrl._id}/commands`, engineer, { channel: 'DO1', value: 1, clientRequestId: 'req-block-0002', ...extra });
        assert.equal(b.status, 400, JSON.stringify(extra));
      }
      assert.equal(published.length, 0);
    });
  });

  describe('report exports', () => {
    before(async () => {
      const t0 = Date.now() - 3_600_000;
      for (let i = 0; i < 3; i++) {
        await seed(history, { device: ctrl._id, controllerId: ctrl.controller.controllerId, ts: new Date(t0 + i * 60_000), di: [true, false, false, false], do: [i === 2, false, false, false], aiV: [0.75 * (i + 1), 1.234], aoV: [0, 0], uptimeS: 100 + i, reason: 'interval' });
      }
      await seed(history, { device: other._id, controllerId: other.controller.controllerId, ts: new Date(t0), di: [false, false, false, false], do: [false, false, false, false], aiV: [2, 2], aoV: [0, 0], uptimeS: 1, reason: 'interval' });
      await seed(alarms, {
        owner: engineer._id, sourceType: 'controller', sourceId: String(ctrl._id), sourceName: 'Pump House', code: 'CONTROLLER_AI_LOW', channel: 'AI1', tag: 'Tank Level',
        severity: 'MEDIUM', status: 'CLOSED', message: 'Tank Level (AI1) Low alarm', limit: 'L', threshold: 20, deadband: 1, unit: '%', value: 12.5,
        active: false, acknowledged: true, open: false, occurrenceCount: 2, raisedAt: new Date(t0), lastOccurredAt: new Date(t0),
        acknowledgedAt: new Date(t0 + 60_000), acknowledgedBy: { user: engineer._id, name: 'Asha Engineer' }, clearedAt: new Date(t0 + 120_000), closedAt: new Date(t0 + 120_000),
      });
      await seed(alarms, { owner: stranger._id, sourceType: 'controller', sourceId: String(other._id), code: 'CONTROLLER_DI_ALARM', severity: 'HIGH', status: 'ACTIVE_UNACK', message: 'secret', active: true, acknowledged: false, open: true, occurrenceCount: 1, raisedAt: new Date(t0) });
      await seed(commands, { commandId: crypto.randomUUID(), device: ctrl._id, status: 'CONFIRMED', channel: 'DO1', createdAt: new Date(t0) });
      await seed(commands, { commandId: crypto.randomUUID(), device: ctrl._id, status: 'TIMEOUT', channel: 'DO2', createdAt: new Date(t0) });
    });
    const url = (type: string, qs: string) => `/api/reports/controllers/${type}?${qs}`;

    test('telemetry CSV: tag + engineering-unit columns, scaled values, own controllers only, formula text neutralised', async () => {
      const r = await call('GET', url('telemetry', 'format=csv&utcOffset=330'), engineer);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') ?? '', /text\/csv/);
      assert.match(r.headers.get('content-disposition') ?? '', /attachment; filename="controller-telemetry_\d{8}_\d{4}\.csv"/);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.deepEqual([...r.buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM');
      const lines = r.buf.toString('utf8').slice(1).trim().split('\r\n');
      const header = lines[0].split(',');
      assert.equal(header[0], 'Time (UTC+05:30)');
      assert.equal(header[3], 'Tank Level (AI1)');
      assert.equal(header[4], 'AI1 unit');
      assert.ok(header.includes("'=HYPERLINK(\"\"http://x\"\") (AI2)") || lines[0].includes("\"'=HYPERLINK(\"\"http://x\"\") (AI2)\""), 'formula neutralised');
      assert.ok(header.includes('Pump Run (DI1)'));
      // 3 seeded samples + the live telemetry fed by the blocked-command test above.
      const own = history.docs.filter((d) => String(d.device) === String(ctrl._id)).length;
      assert.ok(own >= 3);
      assert.equal(lines.length, 1 + own, 'header + own samples only (the other owner\'s sample is excluded)');
      const first = lines[1].split(',');
      assert.equal(first[1], 'Pump House');
      assert.equal(first[3], '25', '0.75 V → 25 %');
      assert.equal(first[4], '%');
      assert.ok(r.buf.toString('utf8').includes('1.234,V'), 'unscaled AI in volts');
      assert.ok(!r.buf.toString('utf8').includes('Not yours'));
      const log = logsFor('REPORT_EXPORTED').pop();
      assert.equal(log.module, 'reports');
      assert.equal(log.details.report, 'telemetry');
      assert.equal(log.details.format, 'csv');
      assert.equal(log.details.rows, own);
    });

    test('Excel: data sheet with typed cells + Info sheet with filters and legend', async () => {
      const r = await call('GET', url('telemetry', `format=xlsx&controllerId=${ctrl._id}`), engineer);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      assert.equal(r.buf.subarray(0, 2).toString('latin1'), 'PK', 'zip container');
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(r.buf as any);
      assert.deepEqual(wb.worksheets.map((w) => w.name), ['Controller Telemetry & Historia', 'Info']);
      const ws = wb.worksheets[0];
      assert.equal(ws.getCell('D1').value, 'Tank Level (AI1)');
      assert.equal(ws.getCell('D2').type, ExcelJS.ValueType.Number);
      assert.equal(ws.getCell('D2').value, 25);
      assert.equal(ws.getCell('F1').value, '=HYPERLINK("http://x") (AI2)');
      assert.equal(ws.getCell('F1').type, ExcelJS.ValueType.String);
      assert.equal(ws.getCell('F1').formula, undefined, 'never a formula');
      const info: any[][] = [];
      wb.getWorksheet('Info')!.eachRow({ includeEmpty: true }, (row) => { info.push((row.values as any[]).slice(1)); });
      assert.ok(info.some((row) => row[0] === 'Controller' && row[1] === 'Pump House (PH-01)'));
      assert.ok(info.some((row) => String(row[0] ?? '').includes('AI1 Tank Level [0–3 V → 0–100 %]')));
    });

    test('PDF: valid structure, pages, title and rows', async () => {
      const r = await call('GET', url('alarms', 'format=pdf'), engineer);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'application/pdf');
      const pdf = r.buf.toString('latin1');
      assert.ok(pdf.startsWith('%PDF-1.4'));
      assert.ok(pdf.trimEnd().endsWith('%%EOF'));
      const startxref = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
      assert.ok(pdf.slice(startxref).startsWith('xref'));
      const offsets = [...pdf.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
      offsets.forEach((o, i) => assert.ok(pdf.slice(o).startsWith(`${i + 1} 0 obj`), `object ${i + 1} offset`));
      assert.match(pdf, /\/Type \/Pages \/Kids \[[^\]]+\] \/Count 1/);
      const streams = [...pdf.matchAll(/stream\n([\s\S]*?)\nendstream/g)].map((m) => zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'));
      const text = streams.join('\n');
      assert.match(text, /\(Alarm History Report\)/);
      assert.match(text, /\(Tank Level/);
      assert.match(text, /\(Asha Engineer/);
      assert.ok(!text.includes('secret'), 'other owner\'s alarm excluded');
    });

    test('health summary counts commands and alarms in scope; hierarchy and controller filters scope the rows', async () => {
      const r = await call('GET', url('health', 'format=json'), engineer);
      assert.equal(r.status, 200);
      const labels = r.json.columns.map((c: any) => c.label);
      const row = r.json.rows.find((x: any[]) => x[0] === 'Pump House');
      assert.equal(row[labels.indexOf('Commands')], 2);
      assert.equal(row[labels.indexOf('Confirmed')], 1);
      assert.equal(row[labels.indexOf('Failed / timeout')], 1);
      assert.ok(row[labels.indexOf('Blocked by interlock')] >= 1, 'the blocked command above is counted');
      assert.equal(row[labels.indexOf('Site')], 'Village A');
      assert.equal(r.json.rows.length, 1, 'only own controllers');
      assert.equal(logsFor('REPORT_EXPORTED').filter((l) => l.details.format === 'json').length, 0, 'previews are not audited');

      const site = sites.docs[0];
      assert.equal((await call('GET', url('health', `format=json&siteId=${site._id}`), engineer)).json.rows.length, 1);
      assert.equal((await call('GET', url('health', `format=json&siteId=${new mongoose.Types.ObjectId()}`), engineer)).json.rows.length, 0);
      assert.equal((await call('GET', url('health', 'format=json&projectId=none'), engineer)).json.rows.length, 0);
      const foreign = await call('GET', url('telemetry', `format=json&controllerId=${other._id}`), engineer);
      assert.equal(foreign.json.rows.length, 0, 'another owner\'s controller id yields nothing');
      assert.ok(foreign.json.meta.some(([k, v]: string[]) => k === 'Controller' && v === 'Not found'));
      const strangerView = await call('GET', url('health', `format=json&projectId=${projects.docs[0]._id}`), stranger);
      assert.ok(strangerView.json.meta.some(([k, v]: string[]) => k === 'Project' && v === '(not available)'), 'no project name outside scope');
    });

    test('validation, authentication and unknown reports', async () => {
      assert.equal((await call('GET', url('telemetry', 'format=csv'))).status, 401);
      assert.equal((await call('GET', url('pumps', 'format=csv'), engineer)).status, 404);
      const now = Date.now();
      for (const qs of [
        'format=docx', 'from=yesterday', `from=${new Date(now).toISOString()}&to=${new Date(now - 1000).toISOString()}`,
        `from=${new Date(now - 40 * 86_400_000).toISOString()}`, 'utcOffset=900', 'siteId=bad', 'controllerId=PH-01', 'unknown=1',
      ]) {
        assert.equal((await call('GET', url('telemetry', qs), engineer)).status, 400, qs);
      }
      assert.equal((await call('GET', url('alarms', `format=csv&from=${new Date(now - 300 * 86_400_000).toISOString()}`), engineer)).status, 200, 'alarms allow up to a year');
    });

    test('formatting helpers', () => {
      assert.equal(utcOffsetLabel(330), 'UTC+05:30');
      assert.equal(utcOffsetLabel(-210), 'UTC-03:30');
      assert.equal(formatTime('2026-12-05T08:00:00Z', 330), '2026-12-05 13:30:00');
      assert.equal(formatTime(null, 0), '');
      assert.equal(csvField('=1+1'), "'=1+1");
      assert.equal(csvField('-5 bar'), "'-5 bar");
      assert.equal(csvField(-5), '-5', 'numbers are not touched');
      assert.equal(csvField('a,"b"'), '"a,""b"""');
      assert.equal(pdfString('Tank (≥ 15 %) \\ m³/h — ok'), 'Tank \\(>= 15 %\\) \\\\ m\xb3/h \x97 ok');
      assert.equal(pdfString('名'), '?');
    });
  });
});

// ─── DeviceData retention ─────────────────────────────────────────────────────

describe('DeviceData retention (TTL)', () => {
  test('days from env: default 90, 0 disables, bad values fall back', () => {
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      assert.equal(deviceDataRetentionDays({}), DEFAULT_DEVICE_DATA_RETENTION_DAYS);
      assert.equal(deviceDataRetentionDays({ DEVICE_DATA_RETENTION_DAYS: '30' }), 30);
      assert.equal(deviceDataRetentionDays({ DEVICE_DATA_RETENTION_DAYS: '0' }), 0);
      for (const bad of ['-1', '1.5', 'abc', '3651']) assert.equal(deviceDataRetentionDays({ DEVICE_DATA_RETENTION_DAYS: bad }), 90, bad);
      assert.equal(deviceDataTtlSeconds({ DEVICE_DATA_RETENTION_DAYS: '0' }), null);
      assert.equal(deviceDataTtlSeconds({ DEVICE_DATA_RETENTION_DAYS: '7' }), 7 * 86_400);
    } finally { console.warn = warn; }
  });

  test('the schema declares a named TTL index on timestamp (default 90 days) next to the query index', () => {
    const idx = DeviceData.schema.indexes();
    const ttl = idx.find(([, opts]) => (opts as any)?.name === DEVICE_DATA_TTL_INDEX);
    assert.ok(ttl, 'TTL index declared');
    assert.deepEqual(ttl?.[0], { timestamp: 1 });
    assert.equal((ttl?.[1] as any).expireAfterSeconds, deviceDataTtlSeconds(process.env));
    assert.ok(idx.some(([fields]) => JSON.stringify(fields) === JSON.stringify({ deviceId: 1, timestamp: -1 })));
  });

  test('sync: updates an existing index with collMod, otherwise leaves indexes alone', async () => {
    const calls: any[] = [];
    const db = { command: async (c: any) => { calls.push(c); return { ok: 1 }; } };
    const coll = (indexes: any[]) => ({ collectionName: 'devicedatas', indexes: async () => indexes });
    const ttl = (s: number) => [{ name: '_id_' }, { name: DEVICE_DATA_TTL_INDEX, expireAfterSeconds: s }];
    const log = console.log;
    const warn = console.warn;
    console.log = () => undefined;
    console.warn = () => undefined;
    try {
      assert.equal(await syncDeviceDataRetention(coll(ttl(90 * 86_400)), db, { DEVICE_DATA_RETENTION_DAYS: '30' }), 'updated');
      assert.deepEqual(calls[0], { collMod: 'devicedatas', index: { name: DEVICE_DATA_TTL_INDEX, expireAfterSeconds: 30 * 86_400 } });
      assert.equal(await syncDeviceDataRetention(coll(ttl(90 * 86_400)), db, {}), 'unchanged');
      assert.equal(await syncDeviceDataRetention(coll([{ name: '_id_' }]), db, {}), 'missing');
      assert.equal(await syncDeviceDataRetention(coll([{ name: '_id_' }]), db, { DEVICE_DATA_RETENTION_DAYS: '0' }), 'disabled');
      assert.equal(await syncDeviceDataRetention(coll(ttl(90 * 86_400)), db, { DEVICE_DATA_RETENTION_DAYS: '0' }), 'disabled_index_present');
      const gone = { collectionName: 'devicedatas', indexes: async () => { throw Object.assign(new Error('ns not found'), { code: 26, codeName: 'NamespaceNotFound' }); } };
      assert.equal(await syncDeviceDataRetention(gone, db, {}), 'missing');
      assert.equal(calls.length, 1, 'collMod only when the value changed; never create/drop');
    } finally { console.log = log; console.warn = warn; }
  });
});

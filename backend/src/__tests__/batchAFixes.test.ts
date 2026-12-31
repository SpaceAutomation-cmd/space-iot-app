/**
 * Audit Fix Batch A — SCADA safety, backend security and ops hygiene:
 *  - SCADA-05  valve `duration` validation (unit + controller 400)
 *  - SCADA-02  requestedStatus vs reportedStatus; publish callback awaited; FAILED → 503; no optimistic state
 *  - SCADA-01  autoOffAt persisted + DB-backed auto-off sweep (startup reconciliation), duration in payload
 *  - SCADA-03 / MQTT-02  ACK matched by { commandId, manifoldId }; success:false → FAILED with message
 *  - expiry emits `commandStatus`
 *  - SEC-03   TTN clients are per call: concurrent requests never share credentials
 *  - SEC-05 / SEC-13  phone OTP disabled (501), no plaintext OTP log, OTP `type` whitelisted
 *  - SEC-06   /api/teams scoped for non-admins
 *  - SEC-14   GET /api/admin/config never writes; ensureSystemConfig seeds with $setOnInsert
 *  - OPS-04   /api/health 503 when MongoDB is down
 *  - OPS-05   DB-based device offline sweep
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import path from 'path';
import { readFileSync } from 'fs';
import mongoose from 'mongoose';

process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(64).toString('hex');

import '../middleware/auth';   // Express Request.user augmentation (ts-node loads it per import)
import { Valve } from '../models/Valve';
import { Manifold } from '../models/Manifold';
import { ValveCommand } from '../models/ValveCommand';
import { ActivityLog } from '../models/ActivityLog';
import { Device } from '../models/Device';
import { Team } from '../models/Team';
import { TTNApplication } from '../models/TTNApplication';
import { TTNDevice } from '../models/TTNDevice';
import { SystemConfig, ensureSystemConfig, DEFAULT_SYSTEM_CONFIG } from '../models/SystemConfig';
import {
  MAX_VALVE_DURATION_S, VALVE_COMMAND_TIMEOUT_MS, parseValveDuration, issueValveCommand, runValveAutoOffSweep,
  expireValveCommands, handleManifoldAck, validStatusEntries, MqttPublisher,
} from '../services/valveCommands';
import { sendValveCommand } from '../controllers/valveController';
import { getTeams, getTeam } from '../controllers/teamController';
import { sendOTP, verifyOTP, phoneOtpDisabled } from '../controllers/authController';
import { getSystemConfig } from '../controllers/adminController';
import { healthHandler } from '../routes/health';
import { TTNService, createTTNClient, ttnService } from '../services/ttnService';
import { syncAllTTNApplications } from '../services/ttnSync';
import { markSilentDevicesOffline, DEVICE_OFFLINE_AFTER_MS } from '../services/deviceOfflineSweep';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const SRC = path.join(__dirname, '..');
const read = (rel: string) => readFileSync(path.join(SRC, rel), 'utf8');

// ─── helpers ──────────────────────────────────────────────────────────────────

function fakeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
}

/** A publisher that records publishes and answers the callback with `err` (or never, when 'hang'). */
function fakePublisher(opts: { connected?: boolean; err?: Error } = {}) {
  const published: Array<{ topic: string; payload: any; options: any }> = [];
  const pub: MqttPublisher & { published: typeof published } = {
    connected: opts.connected ?? true,
    published,
    publish(topic, message, options, cb) {
      published.push({ topic, payload: JSON.parse(message), options });
      setImmediate(() => cb?.(opts.err));
      return undefined;
    },
  };
  return pub;
}

function recorder() {
  const events: Array<{ room: string; event: string; data: any }> = [];
  return { events, emit: (room: string, event: string, data: unknown) => { events.push({ room, event, data }); } };
}

const valves = memoryCollection();
const manifolds = memoryCollection();
const commands = memoryCollection([['commandId']]);
const logs = memoryCollection();
const restores: Array<() => void> = [];
const ownerId = new mongoose.Types.ObjectId();
let manifold: any;
let otherManifold: any;

async function seedValve(over: Record<string, any> = {}) {
  const doc: any = await seed(valves, {
    manifoldId: manifold._id,
    valveNumber: over.valveNumber ?? 1,
    operationalData: { currentStatus: 'OFF', mode: 'MANUAL', cycleCount: 0, totalRuntime: 0, autoOffDurationSec: 0, ...(over.operationalData ?? {}) },
  });
  // The controller saves the loaded document; the in-memory doc is the stored one.
  Object.defineProperty(doc, 'save', { value: async () => doc, enumerable: false });
  return doc;
}

before(async () => {
  restores.push(installStubs(Valve, valves), installStubs(Manifold, manifolds), installStubs(ValveCommand, commands), installStubs(ActivityLog, logs));
  manifold = await seed(manifolds, { manifoldId: 'MANIFOLD-A1', owner: ownerId, name: 'A' });
  otherManifold = await seed(manifolds, { manifoldId: 'MANIFOLD-B2', owner: ownerId, name: 'B' });
});

after(() => restores.forEach((r) => r()));

beforeEach(() => {
  valves.docs.length = 0;
  commands.docs.length = 0;
  logs.docs.length = 0;
});

// ─── SCADA-05 ─────────────────────────────────────────────────────────────────

describe('SCADA-05 — duration validation', () => {
  test('parseValveDuration accepts absent or an integer 1..MAX, refuses the rest', () => {
    assert.deepEqual(parseValveDuration(undefined), { ok: true, value: undefined });
    assert.deepEqual(parseValveDuration(null), { ok: true, value: undefined });
    assert.deepEqual(parseValveDuration(1), { ok: true, value: 1 });
    assert.deepEqual(parseValveDuration(MAX_VALVE_DURATION_S), { ok: true, value: 14_400 });
    for (const bad of [0, -5, 1.5, NaN, Infinity, MAX_VALVE_DURATION_S + 1, '60', true, {}, [60]]) {
      assert.equal(parseValveDuration(bad).ok, false, JSON.stringify(bad));
    }
  });

  test('POST /api/valves/:id/command with an invalid duration → 400, nothing published or stored', async () => {
    const valve = await seedValve();
    const pub = fakePublisher();
    for (const duration of [0, -1, 2.5, 14_401, '30', 1e9]) {
      const res = fakeRes();
      await sendValveCommand({
        body: { action: 'ON', duration }, params: { id: String(valve._id) }, user: { _id: ownerId },
        app: { get: (k: string) => (k === 'mqttClient' ? pub : undefined) },
      } as any, res);
      assert.equal(res.statusCode, 400, JSON.stringify(duration));
      assert.equal(res.body.code, 'INVALID_DURATION');
    }
    assert.equal(pub.published.length, 0);
    assert.equal(commands.docs.length, 0);
  });
});

// ─── SCADA-02 / SCADA-01 via the controller ───────────────────────────────────

async function postCommand(valve: any, body: Record<string, unknown>, pub: MqttPublisher | null) {
  const res = fakeRes();
  await sendValveCommand({
    body, params: { id: String(valve._id) }, user: { _id: ownerId }, ip: '127.0.0.1', headers: {},
    app: { get: (k: string) => (k === 'mqttClient' ? pub : undefined) },
  } as any, res);
  return res;
}

describe('SCADA-02 — requested vs reported state', () => {
  test('a sent ON records requestedStatus; currentStatus/reportedStatus stay as the device reported', async () => {
    const valve = await seedValve();
    const pub = fakePublisher();
    const res = await postCommand(valve, { action: 'ON' }, pub);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.status, 'SENT');
    assert.equal(res.body.requestedStatus, 'ON');
    assert.equal(res.body.reportedStatus, 'OFF');
    assert.equal(valve.operationalData.currentStatus, 'OFF', 'no optimistic currentStatus');
    assert.equal(valve.operationalData.requestedStatus, 'ON');
    assert.ok(valve.operationalData.autoOffAt, 'an ON without a duration still gets an OFF time (N-01)');
    assert.equal(commands.docs[0].status, 'SENT');
    assert.equal(pub.published[0].topic, 'manifolds/MANIFOLD-A1/command');
    assert.equal(pub.published[0].options.qos, 0);
  });

  test('a timed ON stores autoOffAt on the valve and the command, and sends duration to the firmware', async () => {
    const valve = await seedValve();
    const pub = fakePublisher();
    const before = Date.now();
    const res = await postCommand(valve, { action: 'ON', duration: 600 }, pub);

    assert.equal(res.statusCode, 200);
    assert.equal(pub.published[0].payload.duration, 600);
    const at = new Date(valve.operationalData.autoOffAt).getTime();
    assert.ok(at >= before + 600_000 && at <= Date.now() + 600_000, 'autoOffAt ≈ now + duration');
    assert.equal(commands.docs[0].durationSec, 600);
    assert.ok(commands.docs[0].autoOffAt instanceof Date);
    assert.ok(res.body.autoOffAt);
  });

  test('OFF cancels a pending timed OFF and its payload has duration 0', async () => {
    const valve = await seedValve({ operationalData: { currentStatus: 'ON', autoOffAt: new Date(Date.now() + 60_000) } });
    const pub = fakePublisher();
    const res = await postCommand(valve, { action: 'OFF', duration: 600 }, pub);
    assert.equal(res.statusCode, 200);
    assert.equal(valve.operationalData.autoOffAt, undefined);
    assert.equal(pub.published[0].payload.duration, 0);
    assert.equal(valve.operationalData.currentStatus, 'ON', 'still ON until the device reports');
  });

  test('broker disconnected → 503 COMMAND_NOT_SENT, command FAILED, valve untouched', async () => {
    const valve = await seedValve();
    const res = await postCommand(valve, { action: 'ON', duration: 60 }, fakePublisher({ connected: false }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'COMMAND_NOT_SENT');
    assert.equal(res.body.status, 'FAILED');
    assert.equal(commands.docs[0].status, 'FAILED');
    assert.equal(commands.docs[0].errorMessage, 'broker_disconnected');
    assert.equal(valve.operationalData.requestedStatus, undefined);
    assert.equal(valve.operationalData.autoOffAt, undefined);
    assert.equal(valve.operationalData.cycleCount, 0);
  });

  test('publish callback error → FAILED + commandStatus event', async () => {
    const valve = await seedValve();
    const rec = recorder();
    const cmd = await issueValveCommand({
      manifold, valve, action: 'ON', issuedBy: ownerId, publisher: fakePublisher({ err: new Error('boom') }), emit: rec.emit,
    });
    assert.equal(cmd.status, 'FAILED');
    assert.equal(commands.docs[0].status, 'FAILED');
    assert.equal(commands.docs[0].errorMessage, 'publish_failed');
    assert.deepEqual(rec.events.map((e) => [e.room, e.event, e.data.status]), [['manifold-MANIFOLD-A1', 'commandStatus', 'FAILED']]);
  });

  test('no publisher at all → FAILED (never SENT)', async () => {
    const valve = await seedValve();
    const cmd = await issueValveCommand({ manifold, valve, action: 'OFF', issuedBy: ownerId, publisher: null });
    assert.equal(cmd.status, 'FAILED');
  });
});

// ─── SCADA-03 / MQTT-02 ───────────────────────────────────────────────────────

describe('SCADA-03 / MQTT-02 — manifold ACK', () => {
  async function sentCommand(action: 'ON' | 'OFF', durationSec?: number) {
    const valve = await seedValve();
    const cmd = await issueValveCommand({ manifold, valve, action, durationSec, issuedBy: ownerId, publisher: fakePublisher() });
    // As commandValve() stores them: both belong to this command.
    const requestedAt = new Date(new Date(cmd.expiresAt).getTime() - VALVE_COMMAND_TIMEOUT_MS);
    if (durationSec) await Valve.updateOne({ _id: valve._id }, { $set: { 'operationalData.autoOffAt': cmd.autoOffAt, 'operationalData.requestedAt': requestedAt } });
    return { valve, cmd };
  }

  test('success ACK → ACKNOWLEDGED; reportedStatus/currentStatus set; events emitted', async () => {
    const { valve, cmd } = await sentCommand('ON');
    const rec = recorder();
    const r = await handleManifoldAck('MANIFOLD-A1', JSON.stringify({ commandId: cmd.commandId, success: true }), { emit: rec.emit });
    assert.equal(r.result, 'acknowledged');
    assert.equal(commands.docs[0].status, 'ACKNOWLEDGED');
    assert.equal(valve.operationalData.currentStatus, 'ON');
    assert.equal(valve.operationalData.reportedStatus, 'ON');
    assert.deepEqual(rec.events.map((e) => e.event), ['commandAcknowledged', 'manifoldStatus']);
  });

  test('success:false → FAILED with the firmware message; no reported state; pending auto-off dropped', async () => {
    const { valve, cmd } = await sentCommand('ON', 120);
    assert.ok(valve.operationalData.autoOffAt);
    const rec = recorder();
    const r = await handleManifoldAck('MANIFOLD-A1', JSON.stringify({ commandId: cmd.commandId, success: false, message: 'Relay stuck' }), { emit: rec.emit });
    assert.equal(r.result, 'failed');
    assert.equal(commands.docs[0].status, 'FAILED');
    assert.equal(commands.docs[0].errorMessage, 'Relay stuck');
    assert.equal(valve.operationalData.currentStatus, 'OFF');
    assert.equal(valve.operationalData.reportedStatus, undefined);
    assert.equal(valve.operationalData.autoOffAt, undefined);
    assert.equal(rec.events[0].event, 'commandStatus');
    assert.equal(rec.events[0].data.status, 'FAILED');
    assert.equal(rec.events[0].data.message, 'Relay stuck');
  });

  test('an ACK published by another manifold does not touch the command', async () => {
    const { valve, cmd } = await sentCommand('ON');
    const r = await handleManifoldAck(otherManifold.manifoldId, JSON.stringify({ commandId: cmd.commandId, success: true }));
    assert.equal(r.result, 'unknown_command');
    assert.equal(commands.docs[0].status, 'SENT');
    assert.equal(valve.operationalData.currentStatus, 'OFF');
  });

  test('malformed ACKs are rejected', async () => {
    assert.equal((await handleManifoldAck('MANIFOLD-A1', 'not json')).result, 'invalid_json');
    assert.equal((await handleManifoldAck('MANIFOLD-A1', JSON.stringify({ commandId: 5 }))).result, 'invalid_command_id');
    assert.equal((await handleManifoldAck('NOPE', JSON.stringify({ commandId: 'x' }))).result, 'unknown_manifold');
  });

  test('status messages: only valid entries are accepted', () => {
    assert.deepEqual(
      validStatusEntries([{ valveNumber: 1, status: 'ON' }, { valveNumber: 0, status: 'ON' }, { valveNumber: 2, status: 'OPEN' }, { valveNumber: 3, status: 'FAULT', mode: 'X' }, null]),
      [{ valveNumber: 1, status: 'ON' }, { valveNumber: 3, status: 'FAULT' }],
    );
    assert.deepEqual(validStatusEntries('x'), []);
  });
});

// ─── SCADA-01 sweep ───────────────────────────────────────────────────────────

describe('SCADA-01 — DB-backed auto-off reconciliation', () => {
  test('a valve whose autoOffAt passed (e.g. across a restart) gets an AUTO_OFF OFF command', async () => {
    const due = await seedValve({ valveNumber: 1, operationalData: { currentStatus: 'ON', autoOffAt: new Date(Date.now() - 5_000) } });
    const later = await seedValve({ valveNumber: 2, operationalData: { currentStatus: 'ON', autoOffAt: new Date(Date.now() + 60_000) } });
    const pub = fakePublisher();

    const results = await runValveAutoOffSweep({ publisher: pub });
    assert.deepEqual(results.map((r) => r.status), ['SENT']);
    assert.equal(pub.published.length, 1);
    assert.deepEqual([pub.published[0].payload.action, pub.published[0].payload.valveNumber], ['OFF', 1]);
    assert.equal(commands.docs[0].source, 'AUTO_OFF');
    assert.equal(due.operationalData.autoOffAt, undefined, 'claimed');
    assert.equal(due.operationalData.requestedStatus, 'OFF');
    assert.equal(due.operationalData.currentStatus, 'ON', 'reported state waits for the device');
    assert.ok(later.operationalData.autoOffAt, 'not yet due: untouched');

    // A second sweep finds nothing to do (no duplicate OFF).
    assert.deepEqual(await runValveAutoOffSweep({ publisher: pub }), []);
    assert.equal(pub.published.length, 1);
  });

  test('a failed auto-off publish is retried later instead of being lost', async () => {
    const due = await seedValve({ operationalData: { currentStatus: 'ON', autoOffAt: new Date(Date.now() - 1_000) } });
    const now = Date.now();
    const results = await runValveAutoOffSweep({ publisher: fakePublisher({ connected: false }), now });
    assert.deepEqual(results.map((r) => r.status), ['FAILED']);
    assert.ok(new Date(due.operationalData.autoOffAt).getTime() > now, 'rescheduled');
  });

  test('server.ts runs the sweep at startup and on an interval; no in-memory setTimeout auto-off remains', () => {
    const server = read('server.ts');
    assert.match(server, /runValveAutoOffSweep\(/);
    assert.match(server, /expireValveCommands\(/);
    const controller = read('controllers/valveController.ts');
    assert.doesNotMatch(controller, /setTimeout\(/);
  });
});

describe('command expiry', () => {
  test('PENDING/SENT past expiresAt → EXPIRED with a commandStatus event to the manifold room', async () => {
    const valve = await seedValve();
    const cmd = await issueValveCommand({ manifold, valve, action: 'ON', issuedBy: ownerId, publisher: fakePublisher() });
    const rec = recorder();
    assert.equal(await expireValveCommands({ emit: rec.emit, now: Date.now() + 60_000 }), 1);
    assert.equal(commands.docs[0].status, 'EXPIRED');
    assert.equal(rec.events[0].room, 'manifold-MANIFOLD-A1');
    assert.equal(rec.events[0].event, 'commandStatus');
    assert.equal(rec.events[0].data.commandId, cmd.commandId);
    assert.equal(rec.events[0].data.status, 'EXPIRED');
    assert.equal(await expireValveCommands({ emit: rec.emit, now: Date.now() + 60_000 }), 0);
  });
});

// ─── SEC-03 ───────────────────────────────────────────────────────────────────

describe('SEC-03 — TTN clients do not share credentials', () => {
  const realFetch = globalThis.fetch;
  after(() => { globalThis.fetch = realFetch; });

  test('two concurrent clients each use their own application and API key', async () => {
    const seen: Array<{ url: string; auth: string }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      seen.push({ url: String(url), auth: init.headers.Authorization });
      await new Promise((r) => setTimeout(r, String(url).includes('app-a') ? 30 : 5));   // interleave
      return new Response(JSON.stringify({ end_devices: [] }), { status: 200 });
    }) as typeof fetch;

    const a = createTTNClient({ region: 'eu1', applicationId: 'app-a', apiKey: 'KEY-A' });
    const b = createTTNClient({ region: 'nam1', applicationId: 'app-b', apiKey: 'KEY-B' });
    await Promise.all([a.getDevices(), b.getDevices(), a.getDevices()]);

    for (const s of seen) {
      if (s.url.includes('app-a')) { assert.equal(s.auth, 'Bearer KEY-A'); assert.match(s.url, /^https:\/\/eu1\./); }
      else { assert.match(s.url, /app-b/); assert.equal(s.auth, 'Bearer KEY-B'); assert.match(s.url, /^https:\/\/nam1\./); }
    }
    assert.equal(seen.length, 3);
  });

  test('a client config cannot be changed after creation; the shared singleton has no credentials', async () => {
    const cfg = { region: 'eu1', applicationId: 'app-a', apiKey: 'KEY-A' };
    const client = createTTNClient(cfg);
    cfg.applicationId = 'hijacked';
    assert.equal(client.isInitialized(), true);
    assert.equal((client as any).initialize, undefined);
    assert.equal(ttnService.isInitialized(), false);
    await assert.rejects(() => ttnService.getDevices(), /not initialized/);
    let url = '';
    globalThis.fetch = (async (u: any) => { url = String(u); return new Response('{}', { status: 200 }); }) as typeof fetch;
    await client.getDevices();
    assert.match(url, /applications\/app-a\//);
  });

  test('controllers never re-initialize a shared client', () => {
    assert.doesNotMatch(read('controllers/ttnController.ts'), /ttnService\.initialize\(/);
    assert.doesNotMatch(read('server.ts'), /ttnService\.initialize\(/);
  });

  test('the periodic sync builds one client per application', async () => {
    const apps = memoryCollection();
    const devs = memoryCollection();
    const r1 = installStubs(TTNApplication, apps);
    const r2 = installStubs(TTNDevice, devs);
    try {
      for (const [applicationId, key] of [['app-1', 'K1'], ['app-2', 'K2']]) {
        const doc: any = await seed(apps, { applicationId, ttnRegion: 'eu1', owner: ownerId, isActive: true });
        Object.defineProperty(doc, 'getApiKey', { value: () => key });
        Object.defineProperty(doc, 'save', { value: async () => doc });
      }
      const configs: any[] = [];
      const result = await syncAllTTNApplications((config) => {
        configs.push(config);
        return { getDevices: async () => [{ ids: { device_id: `d-${config.applicationId}`, dev_eui: '00', application_ids: { application_id: config.applicationId } } }] } as unknown as TTNService;
      });
      assert.deepEqual(result, { synced: ['app-1', 'app-2'], failed: [] });
      assert.deepEqual(configs.map((c) => [c.applicationId, c.apiKey]), [['app-1', 'K1'], ['app-2', 'K2']]);
    } finally { r1(); r2(); }
  });
});

// ─── SEC-05 / SEC-13 ──────────────────────────────────────────────────────────

describe('SEC-05 / SEC-13 — OTP', () => {
  test('phone OTP endpoints answer 501 and generate nothing', async () => {
    const res = fakeRes();
    phoneOtpDisabled({} as any, res);
    assert.equal(res.statusCode, 501);
    assert.equal(res.body.error, 'PHONE_OTP_DISABLED');

    const viaSend = fakeRes();
    await sendOTP({ body: { phone: '+15555550100', type: 'phone_verification' } } as any, viaSend);
    assert.equal(viaSend.statusCode, 501);

    const viaVerify = fakeRes();
    await verifyOTP({ body: { identifier: '+15555550100', otp: '123456', type: 'phone_verification' }, user: { _id: ownerId } } as any, viaVerify);
    assert.equal(viaVerify.statusCode, 501);
  });

  test('routes /send-phone-otp and /verify-phone-otp use the disabled handler', () => {
    const routes = read('routes/authRoutes.ts');
    assert.match(routes, /'\/send-phone-otp',[^\n]*phoneOtpDisabled\)/);
    assert.match(routes, /'\/verify-phone-otp',[^\n]*phoneOtpDisabled\)/);
  });

  test('no OTP code is written to the console', () => {
    const email = read('services/emailService.ts');
    assert.doesNotMatch(email, /console\.(log|info|warn)\([^\n]*\$\{otp\}/);
  });

  test('verify-otp whitelists type and requires string fields', async () => {
    for (const body of [
      { identifier: 'a@example.com', otp: '123456', type: 'admin_grant' },
      { identifier: 'a@example.com', otp: '123456', type: { $ne: null } },
      { identifier: { $ne: null }, otp: '123456', type: 'email_verification' },
      { identifier: 'a@example.com', otp: ['123456'], type: 'email_verification' },
    ]) {
      const res = fakeRes();
      await verifyOTP({ body } as any, res);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }
    const res = fakeRes();
    await sendOTP({ body: { email: 'a@example.com', type: { $gt: '' } } } as any, res);
    assert.equal(res.statusCode, 400);
  });
});

// ─── SEC-06 ───────────────────────────────────────────────────────────────────

describe('SEC-06 — /api/teams scoping', () => {
  type Call = { method: string; filter: any; select?: string; populate: Array<[string, string]> };
  let calls: Call[] = [];
  const saved: Record<string, any> = {};

  before(() => {
    const fake = (method: string) => (filter: any) => {
      const call: Call = { method, filter, populate: [] };
      calls.push(call);
      const q: any = {
        select: (s: string) => { call.select = s; return q; },
        populate: (p: string, f: string) => { call.populate.push([p, f]); return q; },
        sort: () => q,
        then: (ok: any, fail: any) => Promise.resolve(method === 'find' ? [] : { _id: filter?._id ?? filter, name: 'T' }).then(ok, fail),
      };
      return q;
    };
    for (const m of ['find', 'findOne', 'findById']) { saved[m] = (Team as any)[m]; (Team as any)[m] = fake(m); }
  });
  after(() => { for (const m of Object.keys(saved)) (Team as any)[m] = saved[m]; });
  beforeEach(() => { calls = []; });

  test('admin and super_admin list every team with member details', async () => {
    for (const role of ['admin', 'super_admin']) {
      calls = [];
      const res = fakeRes();
      await getTeams({ user: { _id: ownerId, role } } as any, res);
      assert.equal(res.body.success, true);
      assert.deepEqual(calls[0].filter, undefined);
      assert.ok(calls[0].populate.some(([p, f]) => p === 'members' && f.includes('email')));
    }
  });

  test('operators and engineers only list teams they belong to, without member e-mail/phone/role', async () => {
    for (const role of ['operator', 'engineer']) {
      calls = [];
      const res = fakeRes();
      await getTeams({ user: { _id: ownerId, role } } as any, res);
      assert.equal(res.body.success, true);
      assert.deepEqual(calls[0].filter, { members: ownerId });
      const members = calls[0].populate.find(([p]) => p === 'members');
      assert.ok(members);
      assert.doesNotMatch(members![1], /email|phone|role/);
      assert.ok(!calls[0].populate.some(([p]) => p === 'createdBy'));
      assert.ok(calls[0].select && !/createdBy/.test(calls[0].select));
    }
  });

  test('GET /api/teams/:id for a non-member is scoped to membership (404 when not a member)', async () => {
    const id = String(new mongoose.Types.ObjectId());
    const res = fakeRes();
    await getTeam({ params: { id }, user: { _id: ownerId, role: 'operator' } } as any, res);
    assert.equal(calls[0].method, 'findOne');
    assert.deepEqual(calls[0].filter, { _id: id, members: ownerId });

    // No match → 404.
    (Team as any).findOne = () => ({ select() { return this; }, populate() { return this; }, then: (ok: any) => Promise.resolve(null).then(ok) });
    const miss = fakeRes();
    await getTeam({ params: { id }, user: { _id: ownerId, role: 'operator' } } as any, miss);
    assert.equal(miss.statusCode, 404);
  });
});

// ─── SEC-14 ───────────────────────────────────────────────────────────────────

describe('SEC-14 — system config', () => {
  test('GET /api/admin/config reads only and reports defaults when nothing is stored', async () => {
    const cfgs = memoryCollection();
    const restore = installStubs(SystemConfig, cfgs);
    let writes = 0;
    const wrapped = ['create', 'updateOne', 'findOneAndUpdate', 'updateMany'];
    const saved = wrapped.map((m) => (SystemConfig as any)[m]);
    wrapped.forEach((m) => { (SystemConfig as any)[m] = async () => { writes += 1; }; });
    try {
      const res = fakeRes();
      await getSystemConfig({} as any, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual({ mode: res.body.config.mode, adminAccessMode: res.body.config.adminAccessMode }, DEFAULT_SYSTEM_CONFIG);
      assert.equal(writes, 0);
      assert.equal(cfgs.docs.length, 0);
    } finally {
      wrapped.forEach((m, i) => { (SystemConfig as any)[m] = saved[i]; });
      restore();
    }
  });

  test('ensureSystemConfig upserts defaults with $setOnInsert only (never overwrites)', async () => {
    const saved = (SystemConfig as any).updateOne;
    const seen: any[] = [];
    (SystemConfig as any).updateOne = async (...args: any[]) => { seen.push(args); return { upsertedCount: seen.length === 1 ? 1 : 0 }; };
    try {
      assert.equal(await ensureSystemConfig(), 'created');
      assert.equal(await ensureSystemConfig(), 'exists');
      assert.deepEqual(seen[0][1], { $setOnInsert: DEFAULT_SYSTEM_CONFIG });
      assert.equal(seen[0][2].upsert, true);
    } finally { (SystemConfig as any).updateOne = saved; }
  });
});

// ─── OPS-04 / OPS-05 ──────────────────────────────────────────────────────────

describe('OPS-04 — health', () => {
  const run = (db: boolean | (() => boolean)) => {
    const res = fakeRes();
    healthHandler({ environment: 'test', databaseConnected: typeof db === 'function' ? db : () => db, mqttConnected: () => true })({} as any, res);
    return res;
  };
  test('200 ok with the database, 503 unavailable without it (same body shape)', () => {
    const up = run(true);
    const down = run(false);
    assert.equal(up.statusCode, 200);
    assert.equal(up.body.status, 'ok');
    assert.equal(down.statusCode, 503);
    assert.equal(down.body.status, 'unavailable');
    assert.equal(down.body.services.database, 'disconnected');
    assert.deepEqual(Object.keys(down.body).sort(), Object.keys(up.body).sort());
  });
  test('a throwing DB probe counts as down', () => {
    assert.equal(run(() => { throw new Error('x'); }).statusCode, 503);
  });
});

describe('OPS-05 — DB-based device offline sweep', () => {
  test('marks devices silent past the cutoff (or never seen) offline and emits deviceStatus', async () => {
    const devs = memoryCollection();
    const restore = installStubs(Device, devs);
    try {
      const now = Date.now();
      const stale = await seed(devs, { name: 'stale', status: 'online', lastSeen: new Date(now - DEVICE_OFFLINE_AFTER_MS - 1_000) });
      const never = await seed(devs, { name: 'never', status: 'online' });
      const fresh = await seed(devs, { name: 'fresh', status: 'online', lastSeen: new Date(now - 1_000) });
      const off = await seed(devs, { name: 'off', status: 'offline', lastSeen: new Date(0) });
      const rec = recorder();
      const marked = await markSilentDevicesOffline({ emit: rec.emit, now });
      assert.deepEqual(marked.sort(), [String(stale._id), String(never._id)].sort());
      assert.equal(stale.status, 'offline');
      assert.equal(never.status, 'offline');
      assert.equal(fresh.status, 'online');
      assert.equal(off.status, 'offline');
      assert.deepEqual(rec.events.map((e) => e.event), ['deviceStatus', 'deviceStatus']);
      assert.ok(rec.events.every((e) => e.room.startsWith('device_')));
    } finally { restore(); }
  });
});

// ─── Ops hygiene (source / config) ────────────────────────────────────────────

describe('ops hygiene', () => {
  test('backend engines pin Node 20/22 and .nvmrc says 22', () => {
    const pkg = JSON.parse(readFileSync(path.join(SRC, '..', 'package.json'), 'utf8'));
    // Batch 2: mongoose 9 and require(esm) for aedes 1.x need Node >= 20.19 / >= 22.12.
    assert.equal(pkg.engines.node, '^20.19.0 || ^22.12.0');
    assert.equal(readFileSync(path.join(SRC, '..', '.nvmrc'), 'utf8').trim(), '22');
  });

  test('debug routes require an admin; shutdown and process handlers are installed', () => {
    const server = read('server.ts');
    assert.match(server, /app\.use\('\/api\/debug', auth, authorize\('admin'\)\)/);
    assert.match(server, /process\.on\('SIGTERM'/);
    assert.match(server, /process\.on\('unhandledRejection'/);
    assert.match(server, /process\.on\('uncaughtException'/);
  });
});

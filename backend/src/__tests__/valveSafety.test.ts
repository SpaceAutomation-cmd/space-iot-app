/**
 * Valve safety, server part: N-01 (MAX_ON), N-04 (OFF in AUTO), N-15 (OFF is never rate limited),
 * N-06 + ownership (OFF and confirmation before a delete), F-06 (default pins), OFF retries.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-secret-0123456789';
process.env.WIFI_ENCRYPTION_KEY = process.env.WIFI_ENCRYPTION_KEY || 'a'.repeat(64);

import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import express from 'express';
import mongoose from 'mongoose';
import '../middleware/auth';
import { Valve } from '../models/Valve';
import { Manifold } from '../models/Manifold';
import { Component } from '../models/Component';
import { Device } from '../models/Device';
import { ValveCommand } from '../models/ValveCommand';
import { ActivityLog } from '../models/ActivityLog';
import { configureValveTimer, confirmValveClosed, deleteValve, sendValveCommand } from '../controllers/valveController';
import { deleteDevice } from '../controllers/deviceController';
import { createManifold, deleteManifold, DEFAULT_VALVE_PINS } from '../controllers/manifoldController';
import { requireEquipmentControlRole } from '../middleware/authorize';
import { createApiLimiter, valveCommandLimiter } from '../middleware/rateLimiter';
import {
  AUTO_OFF_RETRY_MS, VALVE_COMMAND_TIMEOUT_MS, MAX_VALVE_DURATION_S, OFF_GIVE_UP_MS, OFF_RETRY_GAPS_MS, MqttPublisher,
  handleManifoldAck, reportedStatusUpdate, resumeUnconfirmedOffs, runValveAutoOffSweep, settleReportedStatus, statusEntry, switchOffAndConfirm, validStatusEntries,
} from '../services/valveCommands';
import { listOnValves } from '../services/longOnValvesReport';
import { memoryCollection, installStubs, matches, seed } from './helpers/memoryModel';

// Loose document / response type of the in-memory models and fake responses.
type Loose = any;

const HOUR = 3_600_000;
const MAX_MS = MAX_VALVE_DURATION_S * 1000;
const valves = memoryCollection();
const manifolds = memoryCollection();
const components = memoryCollection();
const devices = memoryCollection();
const commands = memoryCollection([['commandId']]);
const logs = memoryCollection();
const restores: Array<() => void> = [];
const ownerId = new mongoose.Types.ObjectId();
const strangerId = new mongoose.Types.ObjectId();
let manifold: Loose;

type Sent = { topic: string; payload: Loose };
/** `confirm`: the board ACKs every command it receives, or only those of the listed valves. */
function board(opts: { connected?: boolean; confirm?: boolean | number[]; offDelayMs?: number } = {}) {
  const sent: Sent[] = [];
  const pub: MqttPublisher & { sent: Sent[]; connected: boolean } = {
    connected: opts.connected ?? true,
    sent,
    publish(topic, message, _options, cb) {
      const payload = JSON.parse(message);
      setTimeout(() => {
        sent.push({ topic, payload });
        cb?.();
        if (opts.confirm === true || (Array.isArray(opts.confirm) && opts.confirm.includes(payload.valveNumber))) {
          setTimeout(() => void handleManifoldAck('MANIFOLD-A1', JSON.stringify({ commandId: payload.commandId, success: true })), 5);
        }
      }, payload.action === 'OFF' ? opts.offDelayMs ?? 0 : 0);
      return undefined;
    },
  };
  return pub;
}
const actions = (pub: { sent: Sent[] }) => pub.sent.map((s) => `${s.payload.action}${s.payload.valveNumber}`);

function fakeRes() {
  const res: Loose = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
}
const req = (over: Loose, pub: MqttPublisher | null = null) => ({
  body: {}, params: {}, user: { _id: ownerId }, ip: '127.0.0.1', headers: {},
  app: { get: (k: string) => (k === 'mqttClient' ? pub : undefined) }, ...over,
}) as Loose;

async function seedValve(valveNumber: number, op: Record<string, Loose> = {}) {
  const doc: Loose = await seed(valves, {
    manifoldId: manifold._id, valveNumber, valveId: `MANIFOLD-A1-V${valveNumber}`, alarms: [],
    operationalData: { currentStatus: 'OFF', mode: 'MANUAL', cycleCount: 0, totalRuntime: 0, autoOffDurationSec: 0, ...op },
  });
  Object.defineProperty(doc, 'save', { value: async () => doc, enumerable: false });
  return doc;
}
async function command(valve: Loose, body: Loose, pub: MqttPublisher | null) {
  const res = fakeRes();
  await sendValveCommand(req({ body, params: { id: String(valve._id) } }, pub), res);
  return res;
}

before(async () => {
  restores.push(installStubs(Valve, valves), installStubs(Manifold, manifolds), installStubs(Component, components),
    installStubs(Device, devices), installStubs(ValveCommand, commands), installStubs(ActivityLog, logs));
});
after(() => restores.forEach((r) => r()));
beforeEach(async () => {
  for (const c of [valves, manifolds, components, devices, commands, logs]) c.docs.length = 0;
  manifold = await seed(manifolds, { manifoldId: 'MANIFOLD-A1', owner: ownerId, name: 'A' });
});

describe('N-01 — MAX_ON', () => {
  test('an ON without a duration gets 4 hours, stored and sent to the board', async () => {
    const valve = await seedValve(1);
    const pub = board();
    const t0 = Date.now();
    const res = await command(valve, { action: 'ON' }, pub);
    assert.equal(res.statusCode, 200);
    assert.equal(pub.sent[0].payload.duration, 14_400);
    assert.equal(res.body.durationSec, 14_400);
    const at = valve.operationalData.autoOffAt.getTime();
    assert.ok(at >= t0 + MAX_MS && at <= Date.now() + MAX_MS);
  });

  test('a duration above MAX_ON is refused and nothing is sent', async () => {
    const valve = await seedValve(1);
    const pub = board();
    const res = await command(valve, { action: 'ON', duration: MAX_VALVE_DURATION_S + 1 }, pub);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'INVALID_DURATION');
    assert.equal(pub.sent.length, 0);
  });

  test('the per-valve timer setting is limited to MAX_ON too', async () => {
    const valve = await seedValve(1);
    for (const autoOffDurationSec of [MAX_VALVE_DURATION_S + 1, -1, '60', 1.5]) {
      const res = fakeRes();
      await configureValveTimer(req({ params: { id: String(valve._id) }, body: { autoOffDurationSec } }), res);
      assert.equal(res.statusCode, 400, String(autoOffDurationSec));
    }
  });

  test('ON again after 3 hours only gets the remaining hour', async () => {
    const onSince = new Date(Date.now() - 3 * HOUR);
    const valve = await seedValve(1, { currentStatus: 'ON', requestedStatus: 'ON', onSince, autoOffAt: new Date(Date.now() + HOUR) });
    const pub = board();
    const res = await command(valve, { action: 'ON', duration: MAX_VALVE_DURATION_S }, pub);
    assert.equal(res.statusCode, 200);
    assert.ok(pub.sent[0].payload.duration <= 3600 && pub.sent[0].payload.duration >= 3595, String(pub.sent[0].payload.duration));
    assert.equal(valve.operationalData.onSince.getTime(), onSince.getTime());
  });

  test('when 4 hours are over, ON is refused until the valve is OFF', async () => {
    const valve = await seedValve(1, { currentStatus: 'ON', onSince: new Date(Date.now() - 4 * HOUR), autoOffAt: new Date() });
    const pub = board();
    const res = await command(valve, { action: 'ON' }, pub);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'MAX_ON_REACHED');
    assert.equal(pub.sent.length, 0);
  });

  test('the OFF comes from the database: a sweep with no earlier state sends it, also in AUTO mode', async () => {
    const valve = await seedValve(1);
    await command(valve, { action: 'ON' }, board());
    valve.operationalData.mode = 'AUTO';
    const pub = board();
    assert.deepEqual(await runValveAutoOffSweep({ publisher: pub, now: Date.now() + MAX_MS - 10_000 }), []);
    await runValveAutoOffSweep({ publisher: pub, now: Date.now() + MAX_MS });
    assert.deepEqual(actions(pub), ['OFF1']);
  });

  test('the OFF time is stored before the ON is published (server stops in between)', async () => {
    const valve = await seedValve(1);
    let atPublish: unknown;
    await command(valve, { action: 'ON', duration: 60 }, {
      connected: true, publish: (_t, _m, _o, cb) => { atPublish = valve.operationalData.autoOffAt; cb?.(); return undefined; },
    });
    assert.ok(atPublish instanceof Date);
  });

  test('valves already ON at the update: 4 hours from the last ON command', async () => {
    const old = await seedValve(1, { currentStatus: 'ON', lastCommand: { action: 'ON', timestamp: new Date(Date.now() - 5 * HOUR) } });
    const recent = await seedValve(2, { currentStatus: 'ON', lastCommand: { action: 'ON', timestamp: new Date(Date.now() - HOUR) } });
    // Last command was an OFF that was lost: the ON is in the command history.
    const lostOff = await seedValve(3, { currentStatus: 'ON', requestedStatus: 'OFF', lastCommand: { action: 'OFF', timestamp: new Date() } });
    await seed(commands, { commandId: 'h1', valveId: lostOff._id, action: 'ON', status: 'ACKNOWLEDGED', createdAt: new Date(Date.now() - 6 * HOUR) });
    const pub = board();
    await runValveAutoOffSweep({ publisher: pub });
    assert.deepEqual(actions(pub).sort(), ['OFF1', 'OFF3']);
    assert.equal(old.operationalData.currentStatus, 'ON', 'not shown as OFF before the board confirms');
    assert.ok(Math.abs(recent.operationalData.autoOffAt.getTime() - (Date.now() + 3 * HOUR)) < 5_000);
  });
});

describe('the board reports ON or FAULT although the last command was OFF', () => {
  for (const status of ['ON', 'FAULT']) {
    test(`${status}: OFF is sent at once, without a site check`, async () => {
      const recently = new Date(Date.now() - 60_000);
      const valve = await seedValve(1, {
        currentStatus: status, reportedStatus: status, reportedAt: new Date(), requestedStatus: 'OFF', requestedAt: recently,
        lastCommand: { action: 'OFF', timestamp: recently },
      });
      // Its last ON was only 10 minutes ago, so MAX_ON alone would leave it ON for almost 4 hours.
      await seed(commands, { commandId: 'h', valveId: valve._id, action: 'ON', status: 'ACKNOWLEDGED', createdAt: new Date(Date.now() - 600_000) });
      const names: Record<string, Loose[]> = { valves: valves.docs, manifolds: manifolds.docs, valvecommands: commands.docs };
      const { on } = await listOnValves({ collection: (n: string) => ({ find: (f: Loose) => ({ toArray: async () => names[n].filter((d) => matches(d, f)) }) }) });
      assert.deepEqual(on.map((r) => r.goesOffAtUpdate), [true], 'the read-only list agrees');
      const pub = board();
      await runValveAutoOffSweep({ publisher: pub });
      assert.deepEqual(actions(pub), ['OFF1']);
      assert.ok(valve.operationalData.offPendingSince, 'retried until confirmed');
    });
  }

  test('a valve that was sent ON keeps its time', async () => {
    const at = new Date(Date.now() - 600_000);
    const valve = await seedValve(1, { currentStatus: 'ON', reportedStatus: 'ON', reportedAt: new Date(), requestedStatus: 'ON', requestedAt: at, lastCommand: { action: 'ON', timestamp: at } });
    const pub = board();
    await runValveAutoOffSweep({ publisher: pub });
    assert.equal(pub.sent.length, 0);
    assert.equal(valve.operationalData.autoOffAt.getTime(), at.getTime() + MAX_MS);
  });
});

describe('N-04 / N-15 — OFF is never blocked', () => {
  test('OFF works in AUTO mode; ON is still refused there', async () => {
    const valve = await seedValve(1, { mode: 'AUTO', currentStatus: 'ON' });
    const pub = board();
    assert.equal((await command(valve, { action: 'ON' }, pub)).statusCode, 400);
    assert.equal((await command(valve, { action: 'OFF' }, pub)).statusCode, 200);
    assert.deepEqual(actions(pub), ['OFF1']);
  });

  test('a bad duration does not stop an OFF', async () => {
    const valve = await seedValve(1, { currentStatus: 'ON' });
    const pub = board();
    assert.equal((await command(valve, { action: 'OFF', duration: 'x' }, pub)).statusCode, 200);
    assert.deepEqual(actions(pub), ['OFF1']);
  });

  test('after both rate limits are used up, ON gets 429 and OFF still passes', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', createApiLimiter({ max: 12 }));
    app.post('/api/valves/:id/command', valveCommandLimiter, (_req, res) => { res.json({ ok: true }); });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/valves/v1/command`;
    const post = async (action: string) => (await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
    })).status;
    try {
      const on: number[] = [];
      for (let i = 0; i < 14; i++) on.push(await post('ON'));
      assert.deepEqual(on.slice(0, 10), Array(10).fill(200));
      assert.deepEqual(on.slice(10), [429, 429, 429, 429], 'valve limit (10), then API limit (12)');
      for (let i = 0; i < 20; i++) assert.equal(await post('OFF'), 200);
      assert.equal(await post('ON'), 429);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('OFF retries', () => {
  test('an unconfirmed OFF is sent again with growing gaps, then stops with an "OFF not confirmed" alarm', async () => {
    const valve = await seedValve(2, { currentStatus: 'ON', onSince: new Date() });
    const pub = board();
    const events: Loose[] = [];
    const t0 = Date.now();
    await command(valve, { action: 'OFF' }, pub);
    const times: number[] = [];
    for (let s = 5; s <= 45 * 60; s += 5) {
      const n = pub.sent.length;
      await runValveAutoOffSweep({ publisher: pub, now: t0 + s * 1000, emit: (_r, event, data) => events.push({ event, data }) });
      if (pub.sent.length > n) times.push(s);
    }
    const gaps = times.map((t, i) => t - (times[i - 1] ?? 0));
    assert.ok(times.length >= 5 && times.length <= 9, `sends: ${times}`);
    OFF_RETRY_GAPS_MS.forEach((g, i) => assert.ok(Math.abs(gaps[i] - g / 1000) <= 10, `gap ${i}: ${gaps[i]}`));
    assert.ok(times[times.length - 1] * 1000 <= OFF_GIVE_UP_MS + 5_000, 'no send after the limit');
    assert.equal(valve.alarms.length, 1, 'one alarm');
    assert.match(valve.alarms[0].message, /OFF not confirmed: valve 2/);
    assert.equal(valve.alarms[0].severity, 'CRITICAL');
    assert.ok(events.some((e) => e.event === 'commandStatus' && /OFF not confirmed/.test(e.data.message)));
    assert.equal(valve.operationalData.currentStatus, 'ON', 'never shown as OFF');
    assert.ok(valve.operationalData.offPendingSince, 'still marked as not confirmed');
  });

  test('a new ON cancels the OFF retries: no OFF until the new ON time is over', async () => {
    const valve = await seedValve(1, { currentStatus: 'ON', onSince: new Date() });
    const pub = board();
    const t0 = Date.now();
    await command(valve, { action: 'OFF' }, pub);
    assert.ok(valve.operationalData.offRetryAt);
    const res = await command(valve, { action: 'ON', duration: 7200 }, pub);
    assert.equal(res.statusCode, 200);
    assert.equal(valve.operationalData.offRetryAt, undefined);
    assert.equal(valve.operationalData.offPendingSince, undefined);
    for (const min of [1, 5, 10, 31, 60, 110]) await runValveAutoOffSweep({ publisher: pub, now: t0 + min * 60_000 });
    assert.deepEqual(actions(pub), ['OFF1', 'ON1'], 'no old OFF closed the new ON');
    assert.equal(valve.alarms.length, 0);
    await runValveAutoOffSweep({ publisher: pub, now: Date.now() + 7200_000 });
    assert.deepEqual(actions(pub), ['OFF1', 'ON1', 'OFF1']);
  });

  test('a retry running at the same moment as a new ON never arrives after it', async () => {
    for (const onFirst of [true, false]) {
      valves.docs.length = 0;
      const valve = await seedValve(1, { currentStatus: 'ON', requestedStatus: 'OFF', offPendingSince: new Date(Date.now() - 40_000), offAttempts: 1, offRetryAt: new Date(Date.now() - 1) });
      const pub = board({ offDelayMs: 80 });   // the OFF is slow to reach the broker
      const on = () => command(valve, { action: 'ON', duration: 60 }, pub);
      const sweep = () => runValveAutoOffSweep({ publisher: pub });
      await Promise.all(onFirst ? [on(), sweep()] : [sweep(), new Promise((r) => setTimeout(r, 30)).then(on)]);
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(actions(pub), onFirst ? ['ON1'] : ['OFF1', 'ON1']);
      assert.equal(actions(pub).at(-1), 'ON1', `onFirst=${onFirst}: ${actions(pub)}`);
    }
  });

  test('an ON that could not be sent puts the OFF retries back', async () => {
    const valve = await seedValve(1, { currentStatus: 'ON' });
    await command(valve, { action: 'OFF' }, board());
    const retryAt = valve.operationalData.offRetryAt;
    const res = await command(valve, { action: 'ON' }, board({ connected: false }));
    assert.equal(res.statusCode, 503);
    assert.deepEqual(valve.operationalData.offRetryAt, retryAt);
    assert.equal(valve.operationalData.requestedStatus, 'OFF');
  });

  test('ACK or a later OFF status stops the retries; a status right after the OFF does not', async () => {
    const acked = await seedValve(1, { currentStatus: 'ON' });
    await command(acked, { action: 'OFF' }, board({ confirm: true }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(acked.operationalData.currentStatus, 'OFF');
    assert.equal(acked.operationalData.offRetryAt, undefined);

    const byStatus = await seedValve(2, { currentStatus: 'ON' });
    await command(byStatus, { action: 'OFF' }, board());
    await settleReportedStatus(byStatus, 'OFF', Date.now() + 500);
    assert.ok(byStatus.operationalData.offRetryAt, 'could be older than the OFF');
    await settleReportedStatus(byStatus, 'OFF', Date.now() + 5_000);
    assert.equal(byStatus.operationalData.offRetryAt, undefined);
  });

  test('a status OFF sent just before a new ON arrives does not remove its OFF time', async () => {
    const valve = await seedValve(1);
    await command(valve, { action: 'ON', duration: 600 }, board());
    await settleReportedStatus(valve, 'OFF', Date.now() + 1_000);
    assert.ok(valve.operationalData.autoOffAt);
  });

  test('a late ACK of the old OFF does not show a valve as OFF after a new ON', async () => {
    const valve = await seedValve(1, { currentStatus: 'ON' });
    const pub = board();
    await command(valve, { action: 'OFF' }, pub);
    const offId = pub.sent[0].payload.commandId;
    await command(valve, { action: 'ON' }, pub);
    await handleManifoldAck('MANIFOLD-A1', JSON.stringify({ commandId: offId, success: true }));
    assert.equal(valve.operationalData.currentStatus, 'ON');
    assert.ok(valve.operationalData.autoOffAt);
  });

  test('broker down at the OFF time: retried soon, alarm after 30 minutes, sent once the broker is back', async () => {
    const valve = await seedValve(1, { currentStatus: 'ON', onSince: new Date(Date.now() - MAX_MS), autoOffAt: new Date() });
    const t0 = Date.now() + 1;
    const pub = board({ connected: false });
    for (let ms = 0; ms <= OFF_GIVE_UP_MS + 60_000; ms += AUTO_OFF_RETRY_MS) await runValveAutoOffSweep({ publisher: pub, now: t0 + ms });
    assert.equal(valve.alarms.length, 1);
    pub.connected = true;
    await runValveAutoOffSweep({ publisher: pub, now: t0 + OFF_GIVE_UP_MS + 120_000 });
    assert.deepEqual(actions(pub), ['OFF1']);
  });

  test('board back online after the retries stopped: a new round starts', async () => {
    const valve = await seedValve(1, { currentStatus: 'ON', requestedStatus: 'OFF', offPendingSince: new Date(Date.now() - 2 * HOUR), offAttempts: 8, offAlarmAt: new Date() });
    const pub = board();
    await runValveAutoOffSweep({ publisher: pub });
    assert.equal(pub.sent.length, 0);
    await resumeUnconfirmedOffs(manifold._id);
    await runValveAutoOffSweep({ publisher: pub });
    assert.deepEqual(actions(pub), ['OFF1']);
    assert.ok(valve.operationalData.offPendingSince);
  });
});

describe('N-06 / ownership — deleting', () => {
  const del = async (user: Loose, pub: MqttPublisher | null) => {
    const res = fakeRes();
    await deleteManifold(req({ params: { id: String(manifold._id) }, user: { _id: user } }, pub), res);
    return res;
  };

  test('another user: 404, no OFF sent, manifold and valves untouched', async () => {
    await seedValve(1, { currentStatus: 'ON' });
    const pub = board({ confirm: true });
    assert.equal((await del(strangerId, pub)).statusCode, 404);
    assert.equal(pub.sent.length, 0);
    assert.equal(manifolds.docs.length, 1);
    assert.equal(valves.docs.length, 1);
  });

  test('the real model cascade runs only for the manifold that was deleted', async () => {
    restores[1]();   // real Manifold statics, fake MongoDB collection below
    const wiped: string[] = [];
    const V: Loose = Valve, C: Loose = Component, coll: Loose = Manifold.collection;
    const saved = [V.deleteMany, C.deleteMany];
    V.deleteMany = async (f: Loose) => { wiped.push(`valves:${f.manifoldId}`); };
    C.deleteMany = async (f: Loose) => { wiped.push(`components:${f.manifoldId}`); };
    coll.findOneAndDelete = async (f: Loose) => (matches(manifold, f) ? { _id: manifold._id, manifoldId: 'MANIFOLD-A1' } : null);
    try {
      assert.equal(await Manifold.findOneAndDelete({ _id: manifold._id, owner: strangerId }), null);
      assert.deepEqual(wiped, [], "another user's request removes nothing");
      await Manifold.findOneAndDelete({ _id: manifold._id, owner: ownerId });
      assert.deepEqual(wiped, [`valves:${manifold._id}`, `components:${manifold._id}`]);
    } finally {
      [V.deleteMany, C.deleteMany] = saved;
      delete coll.findOneAndDelete;
      restores[1] = installStubs(Manifold, manifolds);
    }
  });

  test('OFF goes to every valve before the delete', async () => {
    await seedValve(1, { currentStatus: 'ON' });
    await seedValve(2);
    const pub = board({ confirm: true });
    const res = await del(ownerId, pub);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(actions(pub).sort(), ['OFF1', 'OFF2']);
    assert.equal(manifolds.docs.length, 0);
  });

  test('blocked delete: 409 and the message names exactly the valves that did not confirm', { timeout: 20_000 }, async () => {
    for (const n of [1, 2, 3]) await seedValve(n, { currentStatus: 'ON' });
    await seedValve(4);
    const res = await del(ownerId, board({ confirm: [1] }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'VALVE_OFF_NOT_CONFIRMED');
    assert.match(res.body.message, /Valve 2 and Valve 3 did not confirm OFF/);
    assert.doesNotMatch(res.body.message, /Valve [14]/);
    assert.deepEqual(res.body.unconfirmedValves.map((v: Loose) => v.valveNumber), [2, 3]);
    assert.equal(manifolds.docs.length, 1);
    assert.equal(valves.docs.length, 4);
  });

  test('broker down: a valve that is ON blocks at once; a manifold with all valves OFF can be deleted', async () => {
    const valve = await seedValve(1, { currentStatus: 'ON' });
    const t0 = Date.now();
    const res = await del(ownerId, board({ connected: false }));
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /Valve 1 did not confirm OFF/);
    assert.ok(Date.now() - t0 < 2_000);
    valve.operationalData.currentStatus = 'OFF';
    assert.equal((await del(ownerId, board({ connected: false }))).statusCode, 200);
  });

  test('old firmware that never reports: a valve sent ON blocks the delete, also after an unconfirmed OFF', async () => {
    const valve = await seedValve(3);
    const pub = board();
    await command(valve, { action: 'ON' }, pub);
    await command(valve, { action: 'OFF' }, pub);
    assert.equal(valve.operationalData.currentStatus, 'OFF', 'never reported by the board');
    const open = await switchOffAndConfirm({ manifold, valves: [valve], issuedBy: ownerId, publisher: pub, waitMs: 50, pollMs: 10 });
    assert.deepEqual(open.map((v) => v.valveNumber), [3]);
  });

  test('single valve: same check, message and ownership rule', { timeout: 20_000 }, async () => {
    const valve = await seedValve(2, { currentStatus: 'ON' });
    const run = async (user: Loose, pub: MqttPublisher) => {
      const res = fakeRes();
      await deleteValve(req({ params: { id: String(valve._id) }, user: { _id: user } }, pub), res);
      return res;
    };
    const other = board({ confirm: true });
    assert.equal((await run(strangerId, other)).statusCode, 403);
    assert.equal(other.sent.length, 0);
    const blocked = await run(ownerId, board({ connected: false }));
    assert.equal(blocked.statusCode, 409);
    assert.match(blocked.body.message, /^Valve not deleted: Valve 2 did not confirm OFF/);
    assert.equal(valves.docs.length, 1);
    assert.equal((await run(ownerId, board({ confirm: true }))).statusCode, 200);
    assert.equal(valves.docs.length, 0);
  });
});

describe('deleting the board of a manifold', () => {
  const linked = async (owner: Loose = ownerId) => {
    const device = await seed(devices, { owner, name: 'Board' });
    manifold.esp32DeviceId = device._id;
    return device;
  };
  const del = async (device: Loose, pub: MqttPublisher | null) => {
    const res = fakeRes();
    await deleteDevice(req({ params: { id: String(device._id) } }, pub), res);
    return res;
  };

  test('every valve confirms OFF: the device is deleted after that', async () => {
    const device = await linked();
    const valve = await seedValve(1, { currentStatus: 'ON' });
    const pub = board({ confirm: true });
    const res = await del(device, pub);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(actions(pub), ['OFF1']);
    assert.equal(valve.operationalData.currentStatus, 'OFF');
    assert.equal(devices.docs.length, 0);
  });

  test('a valve does not confirm: 409 with its name, the device stays', { timeout: 20_000 }, async () => {
    const device = await linked();
    await seedValve(1, { currentStatus: 'ON' });
    await seedValve(2, { currentStatus: 'ON' });
    const res = await del(device, board({ confirm: [1] }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'VALVE_OFF_NOT_CONFIRMED');
    assert.match(res.body.message, /^Device not deleted: Valve 2 did not confirm OFF/);
    assert.deepEqual(res.body.unconfirmedValves.map((v: Loose) => v.valveNumber), [2]);
    assert.equal(devices.docs.length, 1);
  });

  test('no broker: a valve that is ON blocks the delete', async () => {
    const device = await linked();
    await seedValve(1, { currentStatus: 'ON' });
    assert.equal((await del(device, null)).statusCode, 409);
    assert.equal(devices.docs.length, 1);
  });

  test("another user's device: 404; another user's manifold: 403; no OFF is sent and nothing is deleted", async () => {
    await seedValve(1, { currentStatus: 'ON' });
    const pub = board({ confirm: true });
    assert.equal((await del(await linked(strangerId), pub)).statusCode, 404);
    const own = await linked();
    manifold.owner = strangerId;
    assert.equal((await del(own, pub)).statusCode, 403);
    assert.equal(pub.sent.length, 0);
    assert.equal(devices.docs.length, 2);
  });

  test('a device without a manifold is deleted as before', async () => {
    const device = await seed(devices, { owner: ownerId, name: 'Sensor' });
    const pub = board();
    assert.equal((await del(device, pub)).statusCode, 200);
    assert.equal(pub.sent.length, 0);
    assert.equal(devices.docs.length, 0);
  });
});

describe('F-06 — default pins of a new manifold', () => {
  test('25, 26, 27, 33 without gpioPins; given pins are kept', async () => {
    assert.deepEqual(DEFAULT_VALVE_PINS, [25, 26, 27, 33]);
    const device = await seed(devices, { owner: ownerId, name: 'd' });
    const protos: Loose[] = [Manifold.prototype, Valve.prototype];
    const saved = protos.map((p) => p.save);
    protos.forEach((p) => { p.save = async function save() { return this; }; });
    try {
      for (const [gpioPins, want] of [[undefined, [25, 26, 27, 33]], [[16, 17, 18, 19], [16, 17, 18, 19]]] as const) {
        const res = fakeRes();
        await createManifold(req({ body: { name: 'N', esp32DeviceId: String(device._id), gpioPins } }), res);
        assert.equal(res.statusCode, 201);
        assert.deepEqual(res.body.valves.map((v: Loose) => v.esp32PinNumber), want);
      }
    } finally {
      protos.forEach((p, i) => { p.save = saved[i]; });
    }
  });
});

describe('read-only list before the update', () => {
  test('names the valves that will go OFF, uses only find, and agrees with the sweep', async () => {
    await seedValve(1, { currentStatus: 'ON', lastCommand: { action: 'ON', timestamp: new Date(Date.now() - 5 * HOUR) } });
    await seedValve(2, { currentStatus: 'ON', lastCommand: { action: 'ON', timestamp: new Date(Date.now() - HOUR) } });
    await seedValve(3, { requestedStatus: 'ON', requestedAt: new Date(Date.now() - 9 * HOUR), lastCommand: { action: 'ON', timestamp: new Date(Date.now() - 9 * HOUR) } });
    await seedValve(4);
    const names: Record<string, Loose[]> = { valves: valves.docs, manifolds: manifolds.docs, valvecommands: commands.docs };
    const snapshot = JSON.stringify(names);
    const db = { collection: (n: string) => ({ find: (f: Loose) => ({ toArray: async () => names[n].filter((d) => matches(d, f)) }) }) };
    const { on, unknown, off } = await listOnValves(db);
    assert.deepEqual(on.map((r) => [r.valveNumber, r.goesOffAtUpdate, r.confirmedByBoard]), [[3, true, false], [1, true, true], [2, false, true]]);
    assert.deepEqual([unknown.map((r) => r.valveNumber), off], [[4], 0]);
    assert.equal(JSON.stringify(names), snapshot, 'nothing changed');
    const pub = board();
    await runValveAutoOffSweep({ publisher: pub });
    assert.deepEqual(actions(pub).sort(), ['OFF1', 'OFF3']);
  });

  test('saved status OFF is not trusted: the last ON command decides, unknown valves are listed apart', async () => {
    const ago = (h: number) => new Date(Date.now() - h * HOUR);
    // Old record: only lastCommand, board never reported.
    await seedValve(1, { lastCommand: { action: 'ON', timestamp: ago(6) } });
    // OFF was sent after the ON, but never confirmed.
    const lost = await seedValve(2, { requestedStatus: 'OFF', requestedAt: ago(1), lastCommand: { action: 'OFF', timestamp: ago(1) } });
    await seed(commands, { commandId: 'a', valveId: lost._id, action: 'ON', status: 'EXPIRED', createdAt: ago(7) });
    // The board reported OFF after the last ON.
    const off = await seedValve(3, { reportedStatus: 'OFF', reportedAt: ago(2), requestedStatus: 'OFF' });
    await seed(commands, { commandId: 'b', valveId: off._id, action: 'ON', status: 'ACKNOWLEDGED', createdAt: ago(3) });
    // The board reported OFF before the last ON; the ON is only in the history.
    const stale = await seedValve(4, { reportedStatus: 'OFF', reportedAt: ago(9), requestedStatus: 'OFF' });
    await seed(commands, { commandId: 'c', valveId: stale._id, action: 'ON', status: 'SENT', createdAt: ago(5) });
    const names: Record<string, Loose[]> = { valves: valves.docs, manifolds: manifolds.docs, valvecommands: commands.docs };
    const r = await listOnValves({ collection: (n: string) => ({ find: (f: Loose) => ({ toArray: async () => names[n].filter((d) => matches(d, f)) }) }) });
    assert.deepEqual(r.on.map((x) => [x.valveNumber, x.savedStatus, x.confirmedByBoard, x.goesOffAtUpdate]), [[1, 'OFF', false, true]]);
    assert.deepEqual(r.unknown.map((x) => x.valveNumber), [4, 2]);
    assert.equal(r.off, 1);
    const pub = board();
    await runValveAutoOffSweep({ publisher: pub });
    assert.deepEqual(actions(pub), ['OFF1'], 'the server does what the list says');
  });
});

describe('"Checked on site, valve is closed"', () => {
  const user = { _id: ownerId, name: 'Asha', email: 'asha@example.test', role: 'engineer' };
  const confirm = async (valve: Loose, over: Loose = {}) => {
    const res = fakeRes();
    await confirmValveClosed(req({ params: { id: String(valve._id) }, body: { confirm: true }, user, ...over }, over.pub ?? null), res);
    return res;
  };
  /** The board keeps reporting ON 5 hours after the ON, although OFF was sent. */
  const stuck = (n: number) => seedValve(n, {
    currentStatus: 'ON', reportedStatus: 'ON', reportedAt: new Date(), onSince: new Date(Date.now() - 5 * HOUR), requestedStatus: 'OFF',
    requestedAt: new Date(Date.now() - HOUR), offPendingSince: new Date(Date.now() - HOUR), offAttempts: 8, offAlarmAt: new Date(),
  });

  test('a silent old board does not block a new ON after 4 hours; one that keeps reporting ON does', async () => {
    const silent = await seedValve(1);
    await command(silent, { action: 'ON' }, board());
    const t = Date.now() + MAX_MS;
    await runValveAutoOffSweep({ publisher: board(), now: t });
    assert.ok(silent.operationalData.offPendingSince);
    assert.equal((await command(silent, { action: 'ON' }, board())).statusCode, 200);
    assert.equal((await command(await stuck(2), { action: 'ON' }, board())).body.code, 'MAX_ON_REACHED');
  });

  test('clears the block, sends nothing, keeps user and time, and a new ON works afterwards', async () => {
    const valve = await stuck(2);
    const pub = board();
    const res = await confirm(valve, { pub });
    assert.equal(res.statusCode, 200);
    assert.equal(pub.sent.length, 0, 'never sends a command');
    assert.equal(commands.docs.length, 0);
    const op = valve.operationalData;
    assert.deepEqual([op.offPendingSince, op.offRetryAt, op.onSince, op.autoOffAt], [undefined, undefined, undefined, undefined]);
    assert.ok(op.siteCheckedAt instanceof Date);
    assert.equal(String(op.siteCheckedBy), String(ownerId));
    assert.equal(op.currentStatus, 'ON', 'the device-reported state is not rewritten');
    const log = logs.docs.find((l) => l.action === 'VALVE_CLOSED_CONFIRMED_ON_SITE');
    assert.equal(String(log.user), String(ownerId));
    assert.equal(log.userName, 'Asha');
    assert.ok(log.timestamp instanceof Date);
    await runValveAutoOffSweep({ publisher: pub });
    assert.equal(pub.sent.length, 0, 'no OFF or ON follows');
    assert.equal((await command(valve, { action: 'ON', duration: 600 }, pub)).statusCode, 200);
  });

  test('the board reports ON again afterwards: OFF is sent again, and ON is not locked out', async () => {
    const valve = await stuck(1);
    await confirm(valve);
    valve.operationalData.reportedAt = new Date(Date.now() + 10);
    const pub = board();
    await runValveAutoOffSweep({ publisher: pub, now: Date.now() + 20 });
    assert.deepEqual(actions(pub), ['OFF1']);
    valve.operationalData.reportedAt = new Date(Date.now() + 10_000);
    assert.equal((await command(valve, { action: 'ON' }, pub)).statusCode, 200);
  });

  test('a delete that a silent board blocked works after the check', async () => {
    const valve = await seedValve(3);
    const pub = board();
    await command(valve, { action: 'ON' }, pub);
    await command(valve, { action: 'OFF' }, pub);
    await confirm(valve);
    const res = fakeRes();
    await deleteValve(req({ params: { id: String(valve._id) } }, pub), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  });

  test('refused: another user, no confirmation, nothing waiting, a valve that is running', async () => {
    const valve = await stuck(1);
    assert.equal((await confirm(valve, { user: { _id: strangerId, role: 'admin' } })).statusCode, 403);
    assert.equal((await confirm(valve, { body: {} })).body.code, 'CONFIRMATION_REQUIRED');
    assert.ok(valve.operationalData.offPendingSince, 'still blocked');
    const running = await seedValve(2);
    await command(running, { action: 'ON' }, board());
    assert.equal((await confirm(running)).body.code, 'NOTHING_TO_CONFIRM');
    assert.ok(running.operationalData.autoOffAt, 'a running valve keeps its OFF time');
    assert.equal(logs.docs.filter((l) => l.action === 'VALVE_CLOSED_CONFIRMED_ON_SITE').length, 0);
  });

  test('the route needs a control role', () => {
    const routes = readFileSync(path.join(__dirname, '..', 'routes', 'valveRoutes.ts'), 'utf8');
    assert.match(routes, /post\('\/:id\/confirm-closed', requireEquipmentControlRole\('valves', 'confirm_closed'\)/);
    const res = fakeRes();
    let passed = false;
    requireEquipmentControlRole('valves', 'confirm_closed')(req({ user: { _id: ownerId, role: 'operator', isActive: true } }), res, () => { passed = true; });
    assert.equal(res.statusCode, 403);
    assert.equal(passed, false);
  });
});

test('manifoldStatus marks an OFF the board did not confirm', () => {
  const entry = (op: Loose) => statusEntry({ valveNumber: 1, operationalData: op });
  assert.deepEqual(entry({ currentStatus: 'OFF', reportedAt: new Date() }), { valveNumber: 1, status: 'OFF' });
  assert.deepEqual(entry({ currentStatus: 'ON', offPendingSince: new Date() }), { valveNumber: 1, status: 'ON' });
  for (const op of [{}, { reportedAt: new Date(), onSince: new Date() }, { reportedAt: new Date(), offPendingSince: new Date() }]) {
    assert.deepEqual(entry({ currentStatus: 'OFF', ...op }), { valveNumber: 1, status: 'OFF', unconfirmed: true });
  }
});

describe('messages of the new and the old manifold firmware', () => {
  // Both texts were written by statusJson() / ackJson() of esp32/spaceiot_valve_guard.h.
  const NEW_STATUS = '{"manifoldId":"MANIFOLD-A1","deviceId":"0123456789abcdef01234567","timestamp":391000,"valves":[{"valveNumber":1,"status":"OFF","cycleCount":1,"pin":12,"mode":"MANUAL","alarmActive":false,"timerSec":0,"offReason":"LINK_LOSS","offAgoSec":90},{"valveNumber":2,"status":"OFF","cycleCount":1,"pin":13,"mode":"MANUAL","alarmActive":false,"timerSec":0,"offReason":"TIMER","offAgoSec":330},{"valveNumber":3,"status":"ON","cycleCount":1,"pin":14,"mode":"AUTO","alarmActive":false,"timerSec":0},{"valveNumber":4,"status":"FAULT","cycleCount":1,"pin":15,"mode":"MANUAL","alarmActive":true,"timerSec":0}]}';
  const refusal = (id: string) => `{"commandId":"${id}","manifoldId":"MANIFOLD-A1","deviceId":"0123456789abcdef01234567","valveNumber":1,"action":"ON","success":false,"message":"ON refused: sent before the board connected","timestamp":391000}`;

  /** What server.ts does with a manifolds/{code}/status message. */
  async function report(message: string, at: Date) {
    const entries = validStatusEntries(JSON.parse(message).valves);
    for (const entry of entries) {
      const updated: Loose = await Valve.findOneAndUpdate({ manifoldId: manifold._id, valveNumber: entry.valveNumber }, reportedStatusUpdate(entry, at), { returnDocument: 'after' });
      await settleReportedStatus(updated, entry.status, at.getTime());
    }
    return entries;
  }

  test('after a reconnect the server stores the real state, the reason and the time, and ends the ON period', async () => {
    const all = [await seedValve(1), await seedValve(2), await seedValve(3), await seedValve(4)];
    const pub = board({ confirm: true });
    await command(all[0], { action: 'ON' }, pub);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(all[0].operationalData.currentStatus, 'ON');
    const at = new Date(Date.now() + 10 * 60_000);
    const entries = await report(NEW_STATUS, at);
    assert.deepEqual(entries.map((e) => e.offReason), ['LINK_LOSS', 'TIMER', undefined, undefined]);
    const op = all[0].operationalData;
    assert.equal(op.currentStatus, 'OFF');
    assert.equal(op.offReason, 'LINK_LOSS');
    assert.equal(op.offAt.getTime(), at.getTime() - 90_000);
    assert.equal(op.autoOffAt, undefined);
    assert.equal(op.onSince, undefined);
    assert.equal(all[2].operationalData.currentStatus, 'ON');
    assert.equal(all[3].operationalData.currentStatus, 'FAULT');
  });

  test('the reason goes away when the valve is ON again', async () => {
    const valve = await seedValve(1, { offReason: 'MAX_ON', offAt: new Date() });
    await report(JSON.stringify({ valves: [{ valveNumber: 1, status: 'ON' }] }), new Date());
    assert.equal(valve.operationalData.offReason, undefined);
    assert.equal(valve.operationalData.offAt, undefined);
  });

  test('the status of an old board (no reason) is still accepted', async () => {
    const valve = await seedValve(1, { currentStatus: 'ON' });
    const old = { manifoldId: 'MANIFOLD-A1', deviceId: 'x', timestamp: 5, valves: [{ valveNumber: 1, status: 'OFF', cycleCount: 3, pin: 12, mode: 'AUTO', alarmActive: false, timerSec: 0 }] };
    assert.deepEqual(await report(JSON.stringify(old), new Date()), [{ valveNumber: 1, status: 'OFF', mode: 'AUTO' }]);
    assert.equal(valve.operationalData.currentStatus, 'OFF');
    assert.equal(valve.operationalData.mode, 'AUTO');
    assert.equal(valve.operationalData.offReason, undefined);
  });

  test('an unknown reason or a wrong age is dropped, the state is kept', () => {
    assert.deepEqual(validStatusEntries([
      { valveNumber: 1, status: 'OFF', offReason: { $gt: '' }, offAgoSec: 5 }, { valveNumber: 2, status: 'OFF', offReason: 'TIMER', offAgoSec: -1 },
      { valveNumber: 3, status: 'ON', offReason: 'TIMER', offAgoSec: 1 },
    ]), [{ valveNumber: 1, status: 'OFF' }, { valveNumber: 2, status: 'OFF', offReason: 'TIMER' }, { valveNumber: 3, status: 'ON' }]);
  });

  test('a refused ON is FAILED with the reason of the board and leaves no OFF time behind', async () => {
    const valve = await seedValve(1);
    const pub = board();
    await command(valve, { action: 'ON' }, pub);
    assert.ok(Math.abs(pub.sent[0].payload.timestamp - Date.now()) < 5_000, 'the board checks the age of the ON by this');
    const events: Loose[] = [];
    const r = await handleManifoldAck('MANIFOLD-A1', refusal(pub.sent[0].payload.commandId), { emit: (_room, event, data) => events.push([event, data]) });
    assert.equal(r.result, 'failed');
    assert.equal(events[0][0], 'commandStatus');
    assert.equal(events[0][1].message, 'ON refused: sent before the board connected');
    assert.equal(valve.operationalData.autoOffAt, undefined);
    assert.equal(valve.operationalData.onSince, undefined);
    assert.equal(VALVE_COMMAND_TIMEOUT_MS, commands.docs[0].expiresAt.getTime() - valve.operationalData.requestedAt.getTime());
  });

  test('a late refusal of an old ON leaves the OFF time of a newer command alone', async () => {
    const valve = await seedValve(1);
    const pub = board();
    await command(valve, { action: 'ON', duration: 600 }, pub);
    await new Promise((r) => setTimeout(r, 5));
    await command(valve, { action: 'ON', duration: 60 }, pub);
    const { autoOffAt, onSince } = valve.operationalData;
    assert.ok(autoOffAt && onSince);
    assert.equal((await handleManifoldAck('MANIFOLD-A1', refusal(pub.sent[0].payload.commandId))).result, 'failed');
    assert.deepEqual([valve.operationalData.autoOffAt, valve.operationalData.onSince], [autoOffAt, onSince]);
    // The newer ON is refused too: now nothing is left to switch OFF.
    await handleManifoldAck('MANIFOLD-A1', refusal(pub.sent[1].payload.commandId));
    assert.deepEqual([valve.operationalData.autoOffAt, valve.operationalData.onSince], [undefined, undefined]);
  });
});

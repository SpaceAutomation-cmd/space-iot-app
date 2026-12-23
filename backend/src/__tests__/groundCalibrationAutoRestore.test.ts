/**
 * Ground Monitoring calibration persistence: MongoDB (GroundSensorCalibration) is the source of truth.
 *  - auto-restore (services/groundMonitoringMqttService.ts): a registered controller that reboots,
 *    comes online or reports factory defaults gets its saved AIR_CAL / WIRE / CASING / CORRECTION /
 *    DENSITY pushed back (QoS 1 to {site}/calibration/cmd) and the restore is audited
 *    (GROUND_CALIBRATION_AUTO_RESTORED); matching telemetry sends nothing; per-site cooldown and an
 *    hourly cap stop MQTT spam; a user's calibration (pending command or recent ack) is left alone;
 *    keys older firmware rejects as unknown are not sent again; unregistered sites, retained
 *    telemetry and a missing loader never trigger it; controller values never reach MongoDB;
 *    GROUND_CALIBRATION_AUTO_RESTORE defaults to on only in production and is logged at start-up;
 *  - ownership (services/groundCalibrationStore.ts): the record follows the site through every owner
 *    change (PATCH /sites/:id, PUT /admin/ground-sites/:id/access, PUT /admin/users/:id/ground-sites),
 *    so the calibration is never orphaned and GET keeps returning it (persisted: true);
 *  - firmware NVS (firmware/groundwater_glt500t): brownout-safe dual-slot storage in all three header
 *    copies, defaults written only on a blank first boot; the host tests run when g++ is available.
 * In-memory models and a fake MQTT client; no database or broker is contacted.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import express from 'express';

process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(64).toString('hex');

import adminRoutes from '../routes/adminRoutes';
import groundMonitoringRoutes from '../routes/groundMonitoringRoutes';
import groundCalibrationRoutes from '../routes/groundCalibrationRoutes';
import { setGroundMonitoringService } from '../controllers/groundMonitoringController';
import {
  AUTO_RESTORE_ACTOR, DEFAULT_GROUND_TOPIC_PREFIX, DEFAULT_RESTORE_COOLDOWN_MS, GroundMonitoringService, RESTORE_MAX_ATTEMPTS,
  calibrationAutoRestoreSetting, calibrationMismatches, describeAutoRestore,
} from '../services/groundMonitoringMqttService';
import { DeviceCalibration, adoptSiteCalibration, savedDeviceCalibration } from '../services/groundCalibrationStore';
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { SystemConfig } from '../models/SystemConfig';
import { GroundSite } from '../models/GroundSite';
import { GroundSensorCalibration } from '../models/GroundSensorCalibration';
import { signAccessToken } from '../utils/tokens';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const ROOT = path.resolve(__dirname, '../../..');
const P = DEFAULT_GROUND_TOPIC_PREFIX;
const SITE = `${P}/restore-1`;

// ─── Fake broker ─────────────────────────────────────────────────────────────

class FakeMqttClient extends EventEmitter {
  connected = false;
  published: Array<{ topic: string; payload: string; opts: any }> = [];
  constructor(public url: string, public options: any) { super(); }
  subscribe(_t: string[], _o: unknown, cb: (err?: Error | null) => void) { cb(null); return this; }
  publish(topic: string, payload: string, opts: any, cb: (err?: Error) => void) { this.published.push({ topic, payload, opts }); cb(); return this; }
  end() { this.connected = false; return this; }
  brokerConnects() { this.connected = true; this.emit('connect'); }
}

const BROKER = { GROUND_MQTT_URL: 'mqtts://cluster.example.hivemq.cloud:8883', GROUND_MQTT_USERNAME: 'svc', GROUND_MQTT_PASSWORD: 'not-a-real-secret' };
/** Auto-restore is off by default outside production, so the behaviour tests switch it on. */
const ENV = { ...BROKER, GROUND_CALIBRATION_AUTO_RESTORE: 'true' };

/** The record saved in MongoDB, as the device must hold it. */
const SAVED: DeviceCalibration = { WIRE: 52, CASING: 0.6, CORRECTION: 0.15, DENSITY: 1000, AIR_CAL: 0.8123 };
/** What the controller reports when it matches the saved record. */
const MATCHING = { wire_length_m: 52, casing_height_m: 0.6, correction_m: 0.15, water_density_kg_m3: 1000, air_zero_v: 0.8123 };
/** What it reports after a reset to factory defaults (EC200U defaults). */
const DEFAULTS = { wire_length_m: 30, casing_height_m: 0, correction_m: 0, water_density_kg_m3: 1000, air_zero_v: 0.5 };

function makeService(opts: { env?: Record<string, string>; saved?: DeviceCalibration | null; registered?: string[]; loader?: boolean } = {}) {
  const clients: FakeMqttClient[] = [];
  const audits: Array<{ actor: any; action: string; target?: string; details?: Record<string, any> }> = [];
  let now = Date.UTC(2026, 11, 20, 6, 0, 0);
  let saved = opts.saved === undefined ? SAVED : opts.saved;
  let loads = 0;
  const svc = new GroundMonitoringService({ ...ENV, ...(opts.env ?? {}) } as NodeJS.ProcessEnv, ((url: string, o: any) => {
    const c = new FakeMqttClient(url, o);
    clients.push(c);
    return c as any;
  }) as any);
  svc.setRegisteredSites(opts.registered ?? [SITE]);
  svc.start({
    emit: () => undefined,
    audit: (actor, action, _m, target, _id, details) => { audits.push({ actor, action, target, details }); },
    ...(opts.loader === false ? {} : { loadCalibration: async () => { loads++; return saved; } }),
    now: () => now,
  });
  clients[0].brokerConnects();
  const c = clients[0];
  return {
    svc, c, audits,
    tick: (ms: number) => { now += ms; },
    setSaved: (v: DeviceCalibration | null) => { saved = v; },
    loads: () => loads,
    restored: () => audits.filter((a) => a.action === 'GROUND_CALIBRATION_AUTO_RESTORED'),
    async telemetry(fields: Record<string, unknown>, site = SITE, retained = false) {
      c.emit('message', site, Buffer.from(JSON.stringify({ water_level_bgl_m: 18.4, level_status: 'ok', fw: '2.3.0-4g', ...fields })), { retain: retained });
      await svc.restoreSettled();
    },
    async status(payload: string, retained = false) {
      c.emit('message', `${SITE}/status`, Buffer.from(payload), { retain: retained });
      await svc.restoreSettled();
    },
    async ack(ack: Record<string, unknown>) {
      c.emit('message', `${SITE}/calibration/ack`, Buffer.from(JSON.stringify(ack)), { retain: false });
      await svc.restoreSettled();
    },
  };
}

const payloads = (c: FakeMqttClient) => c.published.map((p) => p.payload);

// ─── Auto-restore ────────────────────────────────────────────────────────────

describe('Calibration auto-restore (MongoDB → controller)', () => {
  const quiet = { log: console.log, warn: console.warn, error: console.error };
  before(() => { for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {}; });
  after(() => { Object.assign(console, quiet); });

  test('a controller reporting factory defaults gets the saved calibration back, QoS 1, audited', async () => {
    const t = makeService();
    await t.telemetry({ ...DEFAULTS, uptime_s: 40 });
    assert.deepEqual(t.c.published.map((p) => p.topic), Array(4).fill(`${SITE}/calibration/cmd`));
    assert.deepEqual(payloads(t.c), ['WIRE=52.000', 'CASING=0.600', 'CORRECTION=0.150', 'AIR_CAL=0.8123'], 'density already matched: not sent');
    for (const p of t.c.published) assert.deepEqual(p.opts, { qos: 1, retain: false });
    const [audit] = t.restored();
    assert.equal(t.restored().length, 1);
    assert.equal(audit.actor, AUTO_RESTORE_ACTOR);
    assert.equal(audit.target, SITE);
    assert.equal(audit.details!.trigger, 'mismatch');
    assert.deepEqual(audit.details!.keys, ['WIRE', 'CASING', 'CORRECTION', 'AIR_CAL']);
    assert.deepEqual(audit.details!.values, { WIRE: 52, CASING: 0.6, CORRECTION: 0.15, AIR_CAL: 0.8123 });
    assert.deepEqual(audit.details!.controllerValues, { WIRE: 30, CASING: 0, CORRECTION: 0, AIR_CAL: 0.5 });
    assert.equal(audit.details!.uptimeS, 40);
    // The controller acks: audited as the auto-restore's, not a user's.
    await t.ack({ key: 'WIRE', value: 52, result: 'applied', cal_count: 4 });
    assert.ok(t.audits.some((a) => a.action === 'GROUND_CALIBRATION_AUTO_RESTORE_ACKED' && a.actor === AUTO_RESTORE_ACTOR));
    assert.equal(t.audits.some((a) => a.action === 'GROUND_COMMAND_ACKED'), false);
  });

  test('telemetry that matches the saved calibration sends nothing (within 0.001 after device rounding)', async () => {
    const t = makeService();
    await t.telemetry({ ...MATCHING, uptime_s: 100 });
    await t.telemetry({ ...MATCHING, wire_length_m: 52.0004, air_zero_v: 0.81234, uptime_s: 160 });
    t.tick(DEFAULT_RESTORE_COOLDOWN_MS + 1);
    await t.status('online');
    await t.telemetry({ ...MATCHING, uptime_s: 5 });
    assert.deepEqual(t.c.published, []);
    assert.deepEqual(t.restored(), []);
    assert.ok(t.loads() >= 1, 'the saved record was compared');
  });

  test('cooldown and an hourly cap: a controller that keeps its defaults is not spammed', async () => {
    const t = makeService();
    let uptime = 10;
    const send = async () => { uptime += 60; await t.telemetry({ ...DEFAULTS, uptime_s: uptime }); };
    await send();
    assert.equal(t.restored().length, 1);
    for (let i = 0; i < 4; i++) { t.tick(60_000); await send(); }          // every minute, inside the cooldown
    assert.equal(t.restored().length, 1, 'nothing more inside the cooldown');
    t.tick(DEFAULT_RESTORE_COOLDOWN_MS); await send();
    t.tick(DEFAULT_RESTORE_COOLDOWN_MS); await send();
    assert.equal(t.restored().length, RESTORE_MAX_ATTEMPTS);
    const published = t.c.published.length;
    for (let i = 0; i < 5; i++) { t.tick(DEFAULT_RESTORE_COOLDOWN_MS); await send(); }
    assert.equal(t.c.published.length, published, `at most ${RESTORE_MAX_ATTEMPTS} restores an hour`);
    assert.equal(t.audits.filter((a) => a.action === 'GROUND_CALIBRATION_AUTO_RESTORE_PAUSED').length, 1, 'one pause entry, not one per reading');
    t.tick(60 * 60_000); await send();
    assert.equal(t.restored().length, RESTORE_MAX_ATTEMPTS + 1, 'tried again once the hour rolled on');
  });

  test('a reboot (uptime_s went down) or a live "online" is checked at once, even inside the cooldown', async () => {
    const t = makeService();
    await t.telemetry({ ...DEFAULTS, uptime_s: 3000 });
    assert.equal(t.restored().length, 1);
    t.tick(60_000);
    await t.telemetry({ ...DEFAULTS, uptime_s: 12 });                        // rebooted into defaults again
    assert.equal(t.restored().length, 2);
    assert.equal(t.restored()[1].details!.trigger, 'reboot');
    t.tick(60_000);
    await t.status('online');
    await t.telemetry({ ...DEFAULTS, uptime_s: 72 });
    assert.equal(t.restored().length, 3);
    assert.equal(t.restored()[2].details!.trigger, 'online');
    // A retained "online" replayed by the broker is not a reconnect.
    t.tick(60_000);
    await t.status('online', true);
    await t.telemetry({ ...DEFAULTS, uptime_s: 132 });
    assert.equal(t.restored().length, 3);
  });

  test("a user's calibration is never undone: pending command and grace window after a command or ack", async () => {
    const t = makeService();
    await t.svc.sendCommand(SITE, { key: 'AIR_CAL', value: 'START', payload: 'AIR_CAL=START' }, { name: 'Engineer', email: 'e@example.com', role: 'engineer' });
    t.c.published.length = 0;
    t.tick(30_000);
    await t.telemetry({ ...MATCHING, air_zero_v: 0.8051, uptime_s: 400 });  // capture running / just done
    assert.deepEqual(t.c.published, [], 'user command pending');
    await t.ack({ key: 'AIR_CAL', value: 0.8051, result: 'applied', cal_count: 9 });
    t.tick(5 * 60_000);
    await t.telemetry({ ...MATCHING, air_zero_v: 0.8051, uptime_s: 700 });
    assert.deepEqual(t.c.published, [], 'inside the grace window after the ack');
    // The dashboard saved the new zero: nothing differs any more.
    t.setSaved({ ...SAVED, AIR_CAL: 0.8051 });
    t.svc.calibrationChanged(SITE);
    t.tick(6 * 60_000);
    await t.telemetry({ ...MATCHING, air_zero_v: 0.8051, uptime_s: 1060 });
    assert.deepEqual(t.c.published, []);
    // Had it not been saved, MongoDB would win once the grace window ended.
    t.setSaved(SAVED);
    t.svc.calibrationChanged(SITE);
    await t.telemetry({ ...MATCHING, air_zero_v: 0.8051, uptime_s: 1120 });
    assert.deepEqual(payloads(t.c), ['AIR_CAL=0.8123']);
  });

  test('keys an older controller rejects as unknown are not sent again', async () => {
    const t = makeService();
    await t.telemetry({ ...DEFAULTS, water_density_kg_m3: 998, uptime_s: 10 });
    assert.ok(payloads(t.c).includes('DENSITY=1000.0'));
    await t.ack({ key: 'DENSITY', value: null, result: 'rejected', reason: 'unknown_key' });
    t.c.published.length = 0;
    t.tick(DEFAULT_RESTORE_COOLDOWN_MS + 1);
    await t.telemetry({ ...MATCHING, water_density_kg_m3: 998, uptime_s: 400 });
    assert.deepEqual(t.c.published, [], 'only DENSITY differs and this controller does not know it');
    assert.equal(t.audits.some((a) => a.action === 'GROUND_CALIBRATION_AUTO_RESTORE_REJECTED'), true);
  });

  test('fields the controller does not report are not compared; a site without a saved record is left alone', async () => {
    const t = makeService();
    await t.telemetry({ wire_length_m: 52, correction_m: 0.15, uptime_s: 10 });   // older firmware: no casing / density / air zero
    assert.deepEqual(t.c.published, []);
    const blank = makeService({ saved: null });
    await blank.telemetry({ ...DEFAULTS, uptime_s: 10 });
    assert.deepEqual(blank.c.published, []);
  });

  test('never for unregistered sites, retained telemetry, a disconnected broker, no loader or GROUND_CALIBRATION_AUTO_RESTORE=false', async () => {
    const other = makeService({ registered: [SITE], env: { GROUND_REQUIRE_REGISTERED_SITES: 'false' } });
    await other.telemetry({ ...DEFAULTS, uptime_s: 10 }, `${P}/not-registered`);
    assert.deepEqual(other.c.published, [], 'unregistered');
    const retained = makeService();
    await retained.telemetry({ ...DEFAULTS, uptime_s: 10 }, SITE, true);
    assert.deepEqual(retained.c.published, [], 'retained replay');
    const offline = makeService();
    offline.c.connected = false;
    await offline.telemetry({ ...DEFAULTS, uptime_s: 10 });
    assert.deepEqual(offline.c.published, [], 'broker down');
    const noLoader = makeService({ loader: false });
    await noLoader.telemetry({ ...DEFAULTS, uptime_s: 10 });
    assert.deepEqual(noLoader.c.published, [], 'no loader');
    const off = makeService({ env: { GROUND_CALIBRATION_AUTO_RESTORE: 'false' } });
    await off.telemetry({ ...DEFAULTS, uptime_s: 10 });
    assert.deepEqual(off.c.published, [], 'switched off');
    assert.equal(off.svc.autoRestore, false);
  });

  test('GROUND_CALIBRATION_AUTO_RESTORE: default on only in production; explicit true / false always wins', () => {
    const on = (env: Record<string, string | undefined>) => calibrationAutoRestoreSetting(env as NodeJS.ProcessEnv).enabled;
    // Defaults
    assert.equal(on({ NODE_ENV: 'production' }), true);
    assert.equal(on({ NODE_ENV: 'development' }), false);
    assert.equal(on({ NODE_ENV: 'test' }), false);
    assert.equal(on({}), false, 'NODE_ENV unset is not production');
    assert.equal(on({ NODE_ENV: 'production', GROUND_CALIBRATION_AUTO_RESTORE: '' }), true, 'empty = unset');
    // Explicit values (any case, trimmed)
    assert.equal(on({ NODE_ENV: 'development', GROUND_CALIBRATION_AUTO_RESTORE: 'true' }), true);
    assert.equal(on({ NODE_ENV: 'test', GROUND_CALIBRATION_AUTO_RESTORE: ' TRUE ' }), true);
    assert.equal(on({ NODE_ENV: 'production', GROUND_CALIBRATION_AUTO_RESTORE: 'false' }), false);
    assert.equal(on({ NODE_ENV: 'production', GROUND_CALIBRATION_AUTO_RESTORE: 'False' }), false);
    // Anything else is ignored: the default applies and the value is reported
    assert.deepEqual(calibrationAutoRestoreSetting({ NODE_ENV: 'development', GROUND_CALIBRATION_AUTO_RESTORE: 'yes' } as NodeJS.ProcessEnv),
      { enabled: false, source: 'default', invalid: 'yes' });
    assert.deepEqual(calibrationAutoRestoreSetting({ NODE_ENV: 'production', GROUND_CALIBRATION_AUTO_RESTORE: '1' } as NodeJS.ProcessEnv),
      { enabled: true, source: 'default', invalid: '1' });
    // The service uses the same rule
    assert.equal(new GroundMonitoringService({ ...BROKER, NODE_ENV: 'test' } as NodeJS.ProcessEnv).autoRestore, false);
    assert.equal(new GroundMonitoringService({ ...BROKER, NODE_ENV: 'production' } as NodeJS.ProcessEnv).autoRestore, true);
  });

  test('without the flag a development backend never restores, and start-up logs ENABLED / DISABLED once', async () => {
    const lines: Array<{ level: string; text: string }> = [];
    const orig = { log: console.log, warn: console.warn };
    console.log = (...a: unknown[]) => { lines.push({ level: 'log', text: a.join(' ') }); };
    console.warn = (...a: unknown[]) => { lines.push({ level: 'warn', text: a.join(' ') }); };
    try {
      const dev = makeService({ env: { GROUND_CALIBRATION_AUTO_RESTORE: '', NODE_ENV: 'development' } });
      await dev.telemetry({ ...DEFAULTS, uptime_s: 10 });
      assert.deepEqual(dev.c.published, [], 'off by default in development');
      assert.equal(dev.svc.autoRestore, false);
      dev.svc.start({ emit: () => undefined }); // a second start() does not log again
      const prod = makeService({ env: { GROUND_CALIBRATION_AUTO_RESTORE: '', NODE_ENV: 'production' } });
      await prod.telemetry({ ...DEFAULTS, uptime_s: 10 });
      assert.equal(prod.restored().length, 1, 'on by default in production');
      makeService({ env: { GROUND_CALIBRATION_AUTO_RESTORE: 'maybe', NODE_ENV: 'test' } });
      // Logged even when the broker is not configured
      new GroundMonitoringService({ NODE_ENV: 'production', GROUND_CALIBRATION_AUTO_RESTORE: 'false' } as NodeJS.ProcessEnv).start({ emit: () => undefined });
    } finally {
      console.log = orig.log;
      console.warn = orig.warn;
    }
    const restoreLines = lines.filter((l) => l.text.includes('Calibration auto-restore'));
    assert.deepEqual(restoreLines.map((l) => l.text), [
      '[Ground MQTT] Calibration auto-restore DISABLED (default for NODE_ENV=development; set GROUND_CALIBRATION_AUTO_RESTORE=true|false to override)',
      '[Ground MQTT] Calibration auto-restore ENABLED (default for NODE_ENV=production; set GROUND_CALIBRATION_AUTO_RESTORE=true|false to override)',
      '[Ground MQTT] Calibration auto-restore DISABLED (default for NODE_ENV=test; set GROUND_CALIBRATION_AUTO_RESTORE=true|false to override) (ignored invalid GROUND_CALIBRATION_AUTO_RESTORE="maybe")',
      '[Ground MQTT] Calibration auto-restore DISABLED (GROUND_CALIBRATION_AUTO_RESTORE=false)',
    ]);
    assert.equal(restoreLines[2].level, 'warn', 'an invalid value is a warning');
    assert.equal(describeAutoRestore({ enabled: true, source: 'env' }), '[Ground MQTT] Calibration auto-restore ENABLED (GROUND_CALIBRATION_AUTO_RESTORE=true)');
  });

  test('send order: CASING before WIRE when the new wire would not clear the current casing', () => {
    assert.deepEqual(calibrationMismatches({ WIRE: 3, CASING: 1 }, { wire_length_m: 52, casing_height_m: 5 }), ['CASING', 'WIRE']);
    assert.deepEqual(calibrationMismatches({ WIRE: 52, CASING: 5 }, { wire_length_m: 3, casing_height_m: 1 }), ['WIRE', 'CASING']);
    assert.deepEqual(calibrationMismatches({ WIRE: 52 }, { wire_length_m: 52.0009 }), []);
    assert.deepEqual(calibrationMismatches({ WIRE: 52 }, { wire_length_m: 52.0021 }), ['WIRE']);
  });

  test('savedDeviceCalibration: only stored fields; AIR_CAL only after a real Air Calibration', () => {
    assert.equal(savedDeviceCalibration(null), null);
    assert.deepEqual(savedDeviceCalibration({ wireLengthM: 40, casingHeightM: 0.5, correctionM: -0.1, airZeroVoltageV: 0.79 }), { WIRE: 40, CASING: 0.5, CORRECTION: -0.1 });
    assert.deepEqual(
      savedDeviceCalibration({ wireLengthM: 40, airZeroVoltageV: 0.81234, airCalibratedAt: new Date(), waterDensityKgM3: 1001.04 }),
      { WIRE: 40, AIR_CAL: 0.8123, DENSITY: 1001 },
    );
  });
});

// ─── Ownership: the record follows the site ──────────────────────────────────

const users = memoryCollection();
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const groundSites = memoryCollection([['siteTopic']]);
const cals = memoryCollection([['owner', 'siteTopic']]);

describe('Calibration is never orphaned by a GroundSite owner change', () => {
  const restores: Array<() => void> = [];
  const quiet = { log: console.log, warn: console.warn, error: console.error };
  let server: http.Server;
  let base = '';
  let admin: any, engA: any, engB: any;
  const TOPIC = `${P}/owned-cal`;
  const svc = new GroundMonitoringService({} as NodeJS.ProcessEnv, (() => { throw new Error('no broker'); }) as any);

  const mkUser = (role: string) => seed(users, {
    name: `${role} ${crypto.randomBytes(2).toString('hex')}`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`,
    role, isActive: true, authProvider: 'google', permissions: ['dashboard', 'scada'], subpagePermissions: [],
  });
  async function call(method: string, url: string, user: any, body?: unknown) {
    const res = await fetch(`${base}${url}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${signAccessToken(String(user._id))}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  }
  const site = () => groundSites.docs.find((d) => d.siteTopic === TOPIC);
  const records = () => cals.docs.filter((d) => d.siteTopic === TOPIC);
  const getCal = (user: any) => call('GET', `/api/ground-monitoring/calibration/${encodeURIComponent(TOPIC)}`, user);

  before(async () => {
    for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {};
    restores.push(installStubs(User, users), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs), installStubs(GroundSite, groundSites), installStubs(GroundSensorCalibration, cals));
    svc.start({ emit: () => undefined });
    setGroundMonitoringService(svc);
    admin = await mkUser('admin');
    engA = await mkUser('engineer');
    engB = await mkUser('engineer');
    await seed(groundSites, { siteTopic: TOPIC, siteId: 'owned-cal', owner: engA._id, allowedUsers: [], enabled: true });
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);
    app.use('/api/ground-monitoring/calibration', groundCalibrationRoutes);
    app.use('/api/ground-monitoring', groundMonitoringRoutes);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    restores.reverse().forEach((r) => r());
    Object.assign(console, quiet);
  });

  const expectKept = async (user: any, label: string) => {
    const r = await getCal(user);
    assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.persisted, true, `${label}: still the saved record, not factory defaults`);
    assert.equal(r.json.calibration.wireLengthM, 47.5, label);
    assert.equal(r.json.calibration.casingHeightM, 0.45, label);
    assert.equal(r.json.calibration.airZeroVoltageV, 0.8031, label);
    assert.equal(records().length, 1, `${label}: one record, nothing duplicated or deleted`);
    assert.equal(String(records()[0].owner), String(site().owner), `${label}: kept under the current site owner`);
  };

  test('the owner calibrates the site', async () => {
    assert.equal((await call('PUT', `/api/ground-monitoring/calibration/${encodeURIComponent(TOPIC)}`, engA, { wireLengthM: 47.5, casingHeightM: 0.45, correctionM: 0.05 })).status, 200);
    assert.equal((await call('POST', `/api/ground-monitoring/calibration/${encodeURIComponent(TOPIC)}/air-calibration`, engA, { airZeroVoltageV: 0.8031, levelStatus: 'ok' })).status, 200);
    await expectKept(engA, 'owner');
  });

  test('PATCH /sites/:id transfers the site: the calibration moves with it', async () => {
    const r = await call('PATCH', `/api/ground-monitoring/sites/${site()._id}`, admin, { owner: String(engB._id) });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(String(site().owner), String(engB._id));
    await expectKept(engB, 'new owner');
    const audit = logs.docs.filter((l) => l.action === 'GROUND_SITE_UPDATED').at(-1);
    assert.equal(audit.details.calibrationMoved, true);
  });

  test('PUT /admin/users/:id/ground-sites revoking the owner hands site and calibration to the admin', async () => {
    assert.equal((await call('PUT', `/api/admin/users/${engB._id}/ground-sites`, admin, { siteIds: [] })).status, 200);
    assert.equal(String(site().owner), String(admin._id));
    await expectKept(admin, 'acting admin');
  });

  test('PUT /admin/ground-sites/:id/access unchecking the owner keeps the calibration too', async () => {
    assert.equal((await call('PATCH', `/api/ground-monitoring/sites/${site()._id}`, admin, { owner: String(engA._id) })).status, 200);
    await expectKept(engA, 'back to the first owner');
    const r = await call('PUT', `/api/admin/ground-sites/${site()._id}/access`, admin, { allowedUsers: [String(engB._id)] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(String(site().owner), String(admin._id));
    await expectKept(admin, 'owner unchecked');
    await expectKept(engB, 'a user the site is now shared with');
  });

  test('a stale record left under an earlier owner is still found (newest wins) and is never deleted', async () => {
    const t = `${P}/stale-owner`;
    await seed(groundSites, { siteTopic: t, siteId: 'stale-owner', owner: engB._id, allowedUsers: [], enabled: true });
    await seed(cals, { owner: engA._id, siteTopic: t, deviceKey: t, sensorModel: 'GLT500T', wireLengthM: 61, casingHeightM: 0.3, correctionM: 0, calibrationStatus: 'VALID', updatedAt: new Date('2026-12-01T00:00:00Z'), history: [] });
    const r = await call('GET', `/api/ground-monitoring/calibration/${encodeURIComponent(t)}`, engB);
    assert.equal(r.json.persisted, true, 'served to the current owner');
    assert.equal(r.json.calibration.wireLengthM, 61);
    // The new owner already holds another record of the topic: nothing is moved or lost.
    await seed(cals, { owner: engB._id, siteTopic: t, deviceKey: t, sensorModel: 'GLT500T', wireLengthM: 20, calibrationStatus: 'VALID', updatedAt: new Date('2026-11-01T00:00:00Z'), history: [] });
    const moved = await adoptSiteCalibration(t, engB._id);
    assert.equal(moved.moved, false);
    assert.equal(cals.docs.filter((d) => d.siteTopic === t).length, 2);
    assert.equal((await call('GET', `/api/ground-monitoring/calibration/${encodeURIComponent(t)}`, engB)).json.calibration.wireLengthM, 61, 'the newest record wins');
  });
});

// ─── Firmware NVS ────────────────────────────────────────────────────────────

describe('GLT500T firmware NVS (brownout- and upgrade-safe)', () => {
  const FW = path.join(ROOT, 'firmware/groundwater_glt500t');
  const header = readFileSync(path.join(FW, 'glt500t_calibration.h'), 'utf8');

  test('the three header copies are byte-identical', () => {
    for (const dir of ['glt500t_ec200u', 'glt500t_wifi']) {
      assert.equal(readFileSync(path.join(FW, dir, 'glt500t_calibration.h'), 'utf8'), header, dir);
    }
  });

  test('same namespace and keys, plus a CRC and a backup slot written first', () => {
    for (const k of ['"glt500t"', '"air_zero_v"', '"wire_length_m"', '"casing_height_m"', '"correction_m"', '"dens"', '"air_cal"', '"cal_crc"', '"cal_bak"']) {
      assert.ok(header.includes(k), k);
    }
    const write = header.slice(header.indexOf('writeRecord('), header.indexOf('readField('));
    assert.ok(write.indexOf('KEY_BACKUP') < write.indexOf('KEY_WIRE'), 'backup before the primary record');
    assert.ok(write.lastIndexOf('KEY_CRC') > write.lastIndexOf('KEY_AIR_CAL'), 'CRC last');
    assert.doesNotMatch(header, /\.clear\(\)/, 'NVS is never wiped');
  });

  test('both sketches write defaults only on a blank first boot', () => {
    for (const ino of ['glt500t_ec200u/glt500t_ec200u.ino', 'glt500t_wifi/glt500t_wifi.ino']) {
      const src = readFileSync(path.join(FW, ino), 'utf8');
      const body = src.slice(src.indexOf('void loadSettings()'));
      const fn = body.slice(0, body.indexOf('\n}\n'));
      assert.match(fn, /glt500t::load\(cal, &st\)/, ino);
      assert.match(fn, /st == glt500t::LOAD_BLANK/, ino);
      assert.doesNotMatch(fn, /if \(!glt500t::load\(cal\)\)/, `${ino}: no save(defaults) when a load is incomplete`);
    }
  });

  const gxx = spawnSync('g++', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' });
  test('host tests (restart, brownout, corrupt primary, legacy migration)', { skip: gxx.status !== 0 ? 'g++ not installed' : false }, () => {
    const r = spawnSync('sh', [path.join(FW, 'host_tests/run_tests.sh')], { encoding: 'utf8', cwd: path.join(FW, 'host_tests') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, / 0 failures/);
  });
});

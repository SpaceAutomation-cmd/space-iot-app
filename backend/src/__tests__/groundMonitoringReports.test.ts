/**
 * Ground Monitoring historian + Reports › Groundwater Monitoring:
 *  - historian throttling in GroundMonitoringService (first reading, 60 s interval, status /
 *    cal_count change, >= 0.05 m water-level move, retained replays skipped, DB errors never break
 *    the live stream) and the GroundTelemetry model (no TTL, compound index);
 *  - GET /api/reports/ground-monitoring/sites: historian sites merged with live ones;
 *  - GET /api/reports/ground-monitoring/telemetry: JSON summary + preview, CSV (formula text
 *    neutralised), Excel (header block + typed cells), PDF, downsampling, validation, audit;
 *  - the reports.ground_monitoring module permission (defaults, legacy users, enforcement).
 * In-memory models; no database, broker or network beyond a local HTTP server.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import zlib from 'zlib';
import { readFileSync } from 'fs';
import express from 'express';
import ExcelJS from 'exceljs';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');

import reportRoutes from '../routes/reportRoutes';
import { setGroundMonitoringService } from '../controllers/groundMonitoringController';
import {
  DEFAULT_GROUND_TOPIC_PREFIX, GroundMonitoringService, HISTORY_BGL_DELTA_M, historySaveIntervalMs, historySaveReason, toHistoryDoc,
  statusSaveDebounceMs, DEFAULT_STATUS_SAVE_DEBOUNCE_MS,
} from '../services/groundMonitoringMqttService';
import {
  GROUND_MAX_SCAN, downsample, isFaultStatus, parseReportTopic, summarizeGround, validTimeZone, zoneOffsetLabel, zonedTime,
} from '../services/reports/groundReports';
import { GroundTelemetry } from '../models/GroundTelemetry';
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { SystemConfig } from '../models/SystemConfig';
import { canAccessSubpage, defaultSubpagesForRole, SUBPAGE_DEFINITIONS, SUBPAGE_LABELS, ROLE_MATRIX_SUBPAGES } from '../models/modulePermissions';
import { ALL_MODULES } from '../models/Role';
import { signAccessToken } from '../utils/tokens';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';
import { GroundSite } from '../models/GroundSite';

const ROOT = path.resolve(__dirname, '../../..');
const P = DEFAULT_GROUND_TOPIC_PREFIX;
const SITE = `${P}/bw3`;
const T0 = Date.UTC(2026, 11, 13, 6, 0, 0);   // 11:30 in Asia/Kolkata

// ─── Historian throttling ─────────────────────────────────────────────────────

function historian(env: Record<string, string> = {}) {
  const saved: any[] = [];
  const emits: any[] = [];
  let now = T0;
  let fail: Error | null = null;
  const svc = new GroundMonitoringService(env as NodeJS.ProcessEnv, (() => { throw new Error('no broker in this test'); }) as any);
  svc.start({
    emit: (room, event, data) => { emits.push([room, event, data]); },
    persist: async (doc) => { if (fail) throw fail; saved.push(doc); },
    now: () => now,
  });
  const send = (t: Record<string, unknown>, retained = false) => svc.handleMessage(SITE, JSON.stringify(t), retained);
  return { svc, saved, emits, send, tick: (ms: number) => { now += ms; }, failWith: (e: Error | null) => { fail = e; } };
}
const base = { water_level_bgl_m: 12.5, temperature_c: 26.4, level_status: 'OK', temperature_status: 'OK', cal_count: 3, signal_csq: 21 };
const flush = () => new Promise((r) => setImmediate(r));

describe('Ground Monitoring historian', () => {
  const quiet = { log: console.log, error: console.error };
  before(() => { console.log = () => {}; console.error = () => {}; });
  after(() => Object.assign(console, quiet));

  test('interval from GROUND_HISTORY_SAVE_INTERVAL_SEC: default 60 s; invalid values fall back', () => {
    assert.equal(historySaveIntervalMs({}), 60_000);
    assert.equal(historySaveIntervalMs({ GROUND_HISTORY_SAVE_INTERVAL_SEC: '300' }), 300_000);
    for (const bad of ['0', '-5', 'abc', '1.5', '90000', '']) assert.equal(historySaveIntervalMs({ GROUND_HISTORY_SAVE_INTERVAL_SEC: bad }), 60_000, bad);
    assert.equal(new GroundMonitoringService({ GROUND_HISTORY_SAVE_INTERVAL_SEC: '15' } as any).historyIntervalMs, 15_000);
  });

  test('throttle: first reading, then once per interval, at once on status / cal_count change or a 0.05 m move', async () => {
    const h = historian({ GROUND_STATUS_SAVE_DEBOUNCE_MS: '0' });
    h.send(base);
    assert.equal(h.saved.length, 1, 'first reading after start-up');
    h.tick(10_000); h.send({ ...base, water_level_bgl_m: 12.53 });
    assert.equal(h.saved.length, 1, '0.03 m and 10 s: skipped');
    h.tick(10_000); h.send({ ...base, water_level_bgl_m: 12.549 });
    assert.equal(h.saved.length, 1, '0.049 m from the last STORED point: skipped');
    h.tick(10_000); h.send({ ...base, water_level_bgl_m: 12.55 });
    assert.equal(h.saved.length, 2, '0.05 m from the last stored point: stored at once');
    h.tick(5_000); h.send({ ...base, water_level_bgl_m: 12.55, level_status: 'OPEN' });
    assert.equal(h.saved.length, 3, 'level_status change');
    h.tick(5_000); h.send({ ...base, water_level_bgl_m: 12.55, level_status: 'OPEN', temperature_status: 'SHORT' });
    assert.equal(h.saved.length, 4, 'temperature_status change');
    h.tick(5_000); h.send({ ...base, water_level_bgl_m: 12.55, level_status: 'OPEN', temperature_status: 'SHORT', cal_count: 4 });
    assert.equal(h.saved.length, 5, 'cal_count change');
    const same = { ...base, water_level_bgl_m: 12.55, level_status: 'OPEN', temperature_status: 'SHORT', cal_count: 4 };
    h.tick(59_000); h.send(same);
    assert.equal(h.saved.length, 5, '59 s since the last stored point: skipped');
    h.tick(1_000); h.send(same);
    assert.equal(h.saved.length, 6, '60 s: interval save');
    h.tick(120_000); h.send(same, true);
    assert.equal(h.saved.length, 6, 'a retained replay is live data only, never history');
    assert.equal(h.emits.filter((e) => e[1] === 'groundTelemetry').length, 10, 'every reading still streams live');
    assert.equal(historySaveReason(undefined, base as any, T0, 60_000), 'first');
    assert.equal(HISTORY_BGL_DELTA_M, 0.05);
  });

  test('status debounce from GROUND_STATUS_SAVE_DEBOUNCE_MS: default 30 s, 0 disables, invalid values fall back', () => {
    assert.equal(DEFAULT_STATUS_SAVE_DEBOUNCE_MS, 30_000);
    assert.equal(statusSaveDebounceMs({}), 30_000);
    assert.equal(statusSaveDebounceMs({ GROUND_STATUS_SAVE_DEBOUNCE_MS: '0' }), 0);
    assert.equal(statusSaveDebounceMs({ GROUND_STATUS_SAVE_DEBOUNCE_MS: '120000' }), 120_000);
    for (const bad of ['-1', 'abc', '1.5', '999999999', '']) assert.equal(statusSaveDebounceMs({ GROUND_STATUS_SAVE_DEBOUNCE_MS: bad }), 30_000, bad);
    assert.equal(new GroundMonitoringService({ GROUND_STATUS_SAVE_DEBOUNCE_MS: '5000' } as any).statusDebounceMs, 5_000);
  });

  test('status debounce: rapid level_status / temperature_status flips inside the window are not saved again', () => {
    const h = historian();
    h.send(base);
    assert.equal(h.saved.length, 1, 'first reading');
    h.tick(1_000); h.send({ ...base, level_status: 'OPEN' });
    assert.equal(h.saved.length, 2, 'first status change saves at once');
    for (let i = 0; i < 20; i++) {
      h.tick(1_000);
      h.send({ ...base, level_status: i % 2 ? 'OPEN' : 'OK', temperature_status: i % 3 ? 'OK' : 'SHORT' });
    }
    assert.equal(h.saved.length, 2, '20 flips in 20 s: no extra rows');
    h.tick(5_000); h.send({ ...base, level_status: 'SHORT' });
    assert.equal(h.saved.length, 2, '26 s after the last status save: still debounced');
  });

  test('status debounce: a flip after the window saves at once', () => {
    const h = historian({ GROUND_STATUS_SAVE_DEBOUNCE_MS: '30000' });
    h.send(base);
    h.tick(1_000); h.send({ ...base, level_status: 'OPEN' });
    assert.equal(h.saved.length, 2);
    h.tick(10_000); h.send({ ...base, level_status: 'OK' });
    assert.equal(h.saved.length, 2, 'inside the window');
    h.tick(20_000); h.send({ ...base, level_status: 'OK' });
    assert.equal(h.saved.length, 3, '30 s after the last status save, status differs from the stored one: saved');
    assert.equal(h.saved[2].levelStatus, 'OK');
    h.tick(1_000); h.send({ ...base, level_status: 'OPEN' });
    assert.equal(h.saved.length, 3, 'the window restarts from that save');
    h.tick(30_000); h.send({ ...base, level_status: 'OPEN' });
    assert.equal(h.saved.length, 4);
  });

  test('status debounce never delays cal_count changes, level moves or the interval save', () => {
    const h = historian();
    h.send(base);
    h.tick(1_000); h.send({ ...base, level_status: 'OPEN' });
    assert.equal(h.saved.length, 2);
    h.tick(1_000); h.send({ ...base, level_status: 'OK', cal_count: 4 });
    assert.equal(h.saved.length, 3, 'cal_count change saves immediately despite the status debounce');
    h.tick(1_000); h.send({ ...base, level_status: 'OPEN', cal_count: 5 });
    assert.equal(h.saved.length, 4, 'and again');
    h.tick(1_000); h.send({ ...base, level_status: 'OK', cal_count: 5, water_level_bgl_m: 12.6 });
    assert.equal(h.saved.length, 5, '0.05 m move still saves at once');
    const same = { ...base, level_status: 'OK', cal_count: 5, water_level_bgl_m: 12.6 };
    h.tick(59_000); h.send(same);
    assert.equal(h.saved.length, 5);
    h.tick(1_000); h.send(same);
    assert.equal(h.saved.length, 6, 'the 60 s interval save is unchanged');
    assert.equal(historySaveReason({ at: 0, levelStatus: 'OK', statusSavedAt: 0 }, { level_status: 'OPEN', cal_count: 2 }, 1_000, 60_000, 30_000), 'calibration');
    assert.equal(historySaveReason({ at: 0, levelStatus: 'OK', statusSavedAt: 0 }, { level_status: 'OPEN' }, 1_000, 60_000, 30_000), null);
    assert.equal(historySaveReason({ at: 0, levelStatus: 'OK', statusSavedAt: 0 }, { level_status: 'OPEN' }, 30_000, 60_000, 30_000), 'status');
  });

  test('stored document: camelCase fields, server timestamp, only the fields the reading carried', async () => {
    const h = historian();
    h.send({ ...base, level_voltage_v: 1.234, temperature_voltage_v: 0.9, depth_m: 30, wire_length_m: 42.5, correction_m: 0.25, uptime_s: 99, seq: 7, fw: '2.0.1' });
    const d = h.saved[0];
    assert.deepEqual(Object.keys(d).sort(), [
      'calCount', 'correctionM', 'depthM', 'fw', 'levelStatus', 'levelVoltageV', 'seq', 'signalCsq', 'siteId', 'siteTopic', 'temperatureC',
      'temperatureStatus', 'temperatureVoltageV', 'timestamp', 'uptimeS', 'waterLevelBglM', 'wireLengthM',
    ]);
    assert.equal(d.siteTopic, SITE);
    assert.equal(d.siteId, 'bw3');
    assert.equal(d.timestamp.getTime(), T0);
    assert.equal(d.waterLevelBglM, 12.5);
    assert.equal(d.fw, '2.0.1');
    assert.deepEqual(Object.keys(toHistoryDoc(SITE, 'bw3', new Date(T0), { temperature_c: 20 })).sort(), ['siteId', 'siteTopic', 'temperatureC', 'timestamp']);
  });

  test('database errors are logged (at most once a minute) and never interrupt live streaming', async () => {
    const h = historian();
    const errors: unknown[][] = [];
    console.error = (...a: unknown[]) => { errors.push(a); };
    try {
      h.failWith(new Error('db down'));
      h.send(base);
      h.tick(30_000); h.send({ ...base, level_status: 'OPEN' });
      await flush();
      assert.equal(errors.length, 1, 'one log line within a minute');
      assert.match(String(errors[0][1]), /db down/);
      assert.equal(h.emits.filter((e) => e[1] === 'groundTelemetry').length, 2);
      const sync = new GroundMonitoringService({} as any);
      sync.start({ emit: () => undefined, persist: () => { throw new Error('sync failure'); } });
      assert.equal(sync.handleMessage(SITE, JSON.stringify(base)), 'telemetry', 'a throwing writer does not break handling');
      h.failWith(null);
      h.tick(60_000); h.send(base);
      assert.equal(h.saved.length, 1, 'writes resume');
    } finally {
      console.error = () => {};
    }
  });

  test('without a writer (tests, other tools) nothing is stored; the model has no TTL index', () => {
    const svc = new GroundMonitoringService({} as any);
    svc.start({ emit: () => undefined });
    assert.equal(svc.handleMessage(SITE, JSON.stringify(base)), 'telemetry');
    const indexes = GroundTelemetry.schema.indexes();
    assert.ok(indexes.some(([spec]) => JSON.stringify(spec) === JSON.stringify({ siteTopic: 1, timestamp: -1 })), 'compound index');
    assert.ok(indexes.every(([, opts]) => (opts as any)?.expireAfterSeconds === undefined), 'no TTL: history is permanent');
    for (const p of ['siteId', 'timestamp']) assert.equal((GroundTelemetry.schema.path(p) as any).options.index, true, p);
    const server = readFileSync(path.join(ROOT, 'backend/src/server.ts'), 'utf8');
    assert.match(server, /persist: persistGroundTelemetry/);
    assert.match(readFileSync(path.join(ROOT, 'backend/.env.example'), 'utf8'), /^GROUND_HISTORY_SAVE_INTERVAL_SEC=60$/m);
  });
});

// ─── Report helpers ───────────────────────────────────────────────────────────

describe('Groundwater report helpers', () => {
  test('time zones: IANA names only, canonical; times and offsets in that zone', () => {
    assert.equal(validTimeZone('Asia/Kolkata'), 'Asia/Kolkata');
    assert.equal(validTimeZone('UTC'), 'UTC');
    for (const bad of ['Mars/Olympus', '../etc', 'Asia/Kolkata; rm', '', 5, 'A'.repeat(80)]) assert.equal(validTimeZone(bad), null, String(bad));
    assert.equal(zonedTime(new Date(T0), 'Asia/Kolkata'), '2026-12-13 11:30:00');
    assert.equal(zonedTime(new Date(T0), 'UTC'), '2026-12-13 06:00:00');
    assert.equal(zonedTime(null, 'UTC'), '');
    assert.equal(zoneOffsetLabel(new Date(T0), 'Asia/Kolkata'), 'UTC+05:30');
    assert.equal(zoneOffsetLabel(new Date(T0), 'America/New_York'), 'UTC-05:00');
  });

  test('site topics: stored topics of 2..6 safe segments; no wildcards or traversal', () => {
    assert.deepEqual(parseReportTopic(SITE), { siteTopic: SITE, siteId: 'bw3' });
    assert.deepEqual(parseReportTopic('old/prefix/site-1'), { siteTopic: 'old/prefix/site-1', siteId: 'site-1' });
    for (const bad of ['bw3', `${P}/+`, `${P}/#`, `${P}/..`, `${P}/bw3/`, `${P}/b w3`, { $ne: 1 }, 'a/'.repeat(120)]) assert.equal(parseReportTopic(bad), null, String(bad));
  });

  test('summary over every reading; faults use the dashboard rule; downsampling keeps the last reading', () => {
    const docs: any[] = [
      { timestamp: new Date(T0), waterLevelBglM: 12, temperatureC: 25, signalCsq: 20, levelStatus: 'OK', temperatureStatus: 'ok' },
      { timestamp: new Date(T0 + 60_000), waterLevelBglM: 13, temperatureC: 27, signalCsq: 22, levelStatus: 'OPEN', temperatureStatus: 'OK' },
      { timestamp: new Date(T0 + 120_000), waterLevelBglM: 12.5, levelStatus: 'VALID', temperatureStatus: 'SHORT' },
    ];
    assert.deepEqual(summarizeGround(docs), {
      count: 3, minBglM: 12, maxBglM: 13, avgBglM: 12.5, minTempC: 25, maxTempC: 27, avgTempC: 26, avgCsq: 21, faultCount: 2,
      firstTimestamp: new Date(T0).toISOString(), lastTimestamp: new Date(T0 + 120_000).toISOString(),
    });
    assert.deepEqual(summarizeGround([]), {
      count: 0, minBglM: null, maxBglM: null, avgBglM: null, minTempC: null, maxTempC: null, avgTempC: null, avgCsq: null, faultCount: 0, firstTimestamp: null, lastTimestamp: null,
    });
    for (const ok of ['OK', 'valid', 'Normal', 'GOOD', '', undefined]) assert.equal(isFaultStatus(ok), false, String(ok));
    for (const bad of ['OPEN', 'SHORT', 'FAULT', 'out_of_range']) assert.equal(isFaultStatus(bad), true, bad);
    const items = Array.from({ length: 1001 }, (_, i) => i);
    const d = downsample(items, 100);
    assert.ok(d.items.length <= 100);
    assert.equal(d.stride, 11);
    assert.equal(d.items[0], 0);
    assert.equal(d.items[d.items.length - 1], 1000, 'last reading kept');
    assert.deepEqual(downsample([1, 2, 3], 5), { items: [1, 2, 3], stride: 1 });
  });
});

// ─── HTTP ─────────────────────────────────────────────────────────────────────

const users = memoryCollection();
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const history = memoryCollection();
const groundSites = memoryCollection([['siteTopic']]);
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let baseUrl = '';
let live: GroundMonitoringService;

/** A user saved since module permissions exist: explicit module list (the role preset unless given). */
const mkUser = (role: string, permissions: string[], subpages?: string[], extra: Record<string, unknown> = {}) =>
  seed(users, {
    name: `${role} ${crypto.randomBytes(2).toString('hex')}`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`,
    role, isActive: true, authProvider: 'google', permissions,
    subpagePermissions: subpages ?? defaultSubpagesForRole(role), subpagePermissionsExplicit: true, ...extra,
  });

async function call(pathAndQuery: string, user?: any) {
  const headers: Record<string, string> = {};
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${baseUrl}/api/reports/ground-monitoring${pathAndQuery}`, { headers });
  const buf = Buffer.from(await res.arrayBuffer());
  const json = (res.headers.get('content-type') ?? '').includes('json') ? JSON.parse(buf.toString('utf8')) : undefined;
  return { status: res.status, json, buf, headers: res.headers };
}
const range = (fromMs: number, toMs: number) => `from=${new Date(fromMs).toISOString()}&to=${new Date(toMs).toISOString()}`;
const exported = () => logs.docs.filter((l) => l.action === 'REPORT_EXPORTED');

describe('/api/reports/ground-monitoring', () => {
  let engineer: any, admin: any, operator: any, legacyOperator: any, reportsOff: any, granted: any;

  before(async () => {
    for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {};
    restores.push(installStubs(User, users), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs), installStubs(GroundTelemetry, history), installStubs(GroundSite, groundSites));
    engineer = await mkUser('engineer', ['dashboard', 'scada', 'reports']);
    // Per-customer registry: every test site belongs to the engineer; admins see all sites.
    for (const siteId of ['bw3', 'old-well', 'new-site', 'dense']) await seed(groundSites, { siteTopic: `${P}/${siteId}`, siteId, owner: engineer._id, enabled: true, ...(siteId === 'bw3' ? { displayName: 'Village Well 3' } : {}) });
    admin = await mkUser('admin', ['dashboard']);
    operator = await mkUser('operator', ['dashboard', 'reports']);
    legacyOperator = await seed(users, { name: 'Legacy', email: `legacy-${crypto.randomBytes(3).toString('hex')}@example.com`, role: 'operator', isActive: true, authProvider: 'google', permissions: ['dashboard', 'reports'], subpagePermissions: [] });
    reportsOff = await mkUser('engineer', ['dashboard', 'scada']);
    granted = await mkUser('operator', ['dashboard', 'reports'], ['reports.ground_monitoring']);

    // Stored history: 3 readings at bw3 (one with formula-like firmware text and a fault), 1 at an old site.
    await seed(history, { siteTopic: SITE, siteId: 'bw3', timestamp: new Date(T0), waterLevelBglM: 12, depthM: 30, temperatureC: 25, levelVoltageV: 1.2, temperatureVoltageV: 0.8, wireLengthM: 42, correctionM: 0.25, signalCsq: 20, levelStatus: 'OK', temperatureStatus: 'OK', calCount: 3, fw: '2.0.1' });
    await seed(history, { siteTopic: SITE, siteId: 'bw3', timestamp: new Date(T0 + 60_000), waterLevelBglM: 13, temperatureC: 27, signalCsq: 22, levelStatus: 'OPEN', temperatureStatus: 'OK', fw: '=HYPERLINK("http://x")' });
    await seed(history, { siteTopic: SITE, siteId: 'bw3', timestamp: new Date(T0 + 120_000), waterLevelBglM: 12.5, temperatureC: 26, signalCsq: 21, levelStatus: 'OK', temperatureStatus: 'OK', fw: '2.0.1' });
    await seed(history, { siteTopic: `${P}/old-well`, siteId: 'old-well', timestamp: new Date(T0 - 86_400_000), waterLevelBglM: 8 });

    live = new GroundMonitoringService({} as any);
    live.start({ emit: () => undefined, now: () => T0 + 300_000 });
    live.handleMessage(`${P}/new-site/status`, 'online');
    live.handleMessage(`${P}/new-site`, JSON.stringify({ water_level_bgl_m: 4 }));
    live.handleMessage(SITE, JSON.stringify({ water_level_bgl_m: 12.4 }));
    setGroundMonitoringService(live);

    const app = express();
    app.use(express.json());
    app.use('/api/reports', reportRoutes);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    restores.forEach((r) => r());
    Object.assign(console, savedConsole);
  });
  beforeEach(() => { logs.docs.length = 0; });

  test('permission: reports.ground_monitoring is required (default for engineer / admin; legacy users keep it)', async () => {
    assert.equal((await call('/sites')).status, 401);
    assert.equal((await call(`/telemetry?topic=${SITE}`)).status, 401);
    for (const [who, user] of [['operator (role preset)', operator], ['engineer without the Reports page', reportsOff]] as const) {
      for (const p of ['/sites', `/telemetry?topic=${SITE}`]) {
        const r = await call(p, user);
        assert.equal(r.status, 403, `${who} ${p}`);
        assert.equal(r.json.code, 'MODULE_FORBIDDEN');
        assert.deepEqual(r.json.requiredModules, ['reports.ground_monitoring']);
      }
    }
    for (const user of [engineer, admin, legacyOperator, granted]) assert.equal((await call('/sites', user)).status, 200);
    assert.ok(logs.docs.some((l) => l.action === 'MODULE_ACCESS_DENIED'), 'denials are audited');
  });

  test('GET /sites: historian sites merged with live ones (offline sites stay reportable)', async () => {
    const r = await call('/sites', engineer);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const by = Object.fromEntries(r.json.sites.map((s: any) => [s.siteId, s]));
    assert.deepEqual(Object.keys(by), ['bw3', 'new-site', 'old-well'], 'sorted by site id');
    assert.deepEqual(by['old-well'], { siteTopic: `${P}/old-well`, siteId: 'old-well', displayName: '', lastSeenAt: new Date(T0 - 86_400_000).toISOString(), live: false, status: null, hasHistory: true });
    assert.deepEqual(by['new-site'], { siteTopic: `${P}/new-site`, siteId: 'new-site', displayName: '', lastSeenAt: new Date(T0 + 300_000).toISOString(), live: true, status: 'online', hasHistory: false });
    assert.equal(by.bw3.displayName, 'Village Well 3', 'registered name shown alongside the site id');
    assert.equal(by.bw3.live, true);
    assert.equal(by.bw3.hasHistory, true);
    assert.equal(by.bw3.lastSeenAt, new Date(T0 + 300_000).toISOString(), 'the newer of stored and live');
  });

  test("isolation: another customer sees none of these sites; every format answers 404 SITE_NOT_FOUND", async () => {
    const r = await call('/sites', granted);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.sites, []);
    for (const format of ['json', 'csv', 'xlsx', 'pdf']) {
      const t = await call(`/telemetry?topic=${encodeURIComponent(SITE)}&format=${format}&${range(T0 - 60_000, T0 + 3_600_000)}`, granted);
      assert.equal(t.status, 404, format);
      assert.equal(t.json.code, 'SITE_NOT_FOUND');
    }
    assert.equal(exported().filter((l) => String(l.user) === String(granted._id)).length, 0);
    const all = await call('/sites', admin);
    assert.deepEqual(all.json.sites.map((s: any) => s.siteId), ['bw3', 'new-site', 'old-well']);
  });

  test('JSON preview: summary over the period, 13 columns, rows in Asia/Kolkata by default; not audited', async () => {
    const r = await call(`/telemetry?topic=${encodeURIComponent(SITE)}&${range(T0 - 60_000, T0 + 3_600_000)}`, engineer);
    assert.equal(r.status, 200);
    assert.equal(r.json.tz, 'Asia/Kolkata');
    assert.deepEqual(r.json.site, { siteTopic: SITE, siteId: 'bw3' });
    assert.deepEqual(r.json.summary, {
      count: 3, minBglM: 12, maxBglM: 13, avgBglM: 12.5, minTempC: 25, maxTempC: 27, avgTempC: 26, avgCsq: 21, faultCount: 1,
      firstTimestamp: new Date(T0).toISOString(), lastTimestamp: new Date(T0 + 120_000).toISOString(),
    });
    assert.deepEqual(r.json.columns.map((c: any) => c.label), [
      'Timestamp', 'Site ID', 'Water Level (m BGL)', 'Water Column Depth (m)', 'Temperature (°C)', 'Level Voltage (V)', 'Temp Voltage (V)',
      'Wire Length (m)', 'Correction (m)', 'Signal (CSQ)', 'Level Status', 'Temp Status', 'Firmware',
    ]);
    assert.deepEqual(r.json.rows[0], ['2026-12-13 11:30:00', 'bw3', 12, 30, 25, 1.2, 0.8, 42, 0.25, 20, 'OK', 'OK', '2.0.1']);
    assert.equal(r.json.rows.length, 3);
    assert.equal(r.json.previewLimit, 100);
    assert.ok(r.json.meta.some(([k, v]: string[]) => k === 'Time zone' && v === 'Asia/Kolkata (UTC+05:30)'));
    // siteTopic alias, another zone, and the old site under a former prefix.
    const utc = await call(`/telemetry?siteTopic=${SITE}&tz=UTC&${range(T0 - 60_000, T0 + 3_600_000)}`, engineer);
    assert.equal(utc.json.rows[0][0], '2026-12-13 06:00:00');
    const empty = await call(`/telemetry?topic=${SITE}&${range(T0 + 3_600_000, T0 + 7_200_000)}`, engineer);
    assert.equal(empty.json.summary.count, 0);
    assert.match(empty.json.notes[0], /No readings/);
    assert.equal(exported().length, 0, 'previews are not audited');
  });

  test('CSV: BOM, the 13 columns, formula text neutralised, attachment headers, audited', async () => {
    const r = await call(`/telemetry?topic=${SITE}&format=csv&${range(T0 - 60_000, T0 + 3_600_000)}`, engineer);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /text\/csv/);
    assert.match(r.headers.get('content-disposition') ?? '', /^attachment; filename="groundwater-bw3_\d{8}_\d{4}\.csv"$/);
    assert.equal(r.headers.get('x-report-rows'), '3');
    assert.deepEqual([...r.buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const lines = r.buf.toString('utf8').slice(1).trim().split('\r\n');
    assert.equal(lines[0], 'Timestamp,Site ID,Water Level (m BGL),Water Column Depth (m),Temperature (°C),Level Voltage (V),Temp Voltage (V),Wire Length (m),Correction (m),Signal (CSQ),Level Status,Temp Status,Firmware');
    assert.equal(lines.length, 4);
    assert.ok(lines[2].endsWith(`,OPEN,OK,"'=HYPERLINK(""http://x"")"`), `formula neutralised: ${lines[2]}`);
    const log = exported().pop();
    assert.equal(log.module, 'reports');
    assert.equal(log.details.report, 'ground_monitoring');
    assert.equal(log.details.format, 'csv');
    assert.equal(log.details.rows, 3);
    assert.equal(log.details.filters.siteTopic, SITE);
    assert.equal(log.details.filters.tz, 'Asia/Kolkata');
  });

  test('Excel: site, period and summary above the table; typed numbers; text never a formula; Info sheet', async () => {
    const r = await call(`/telemetry?topic=${SITE}&format=xlsx&${range(T0 - 60_000, T0 + 3_600_000)}`, admin);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.buf as any);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Groundwater Monitoring Report', 'Info']);
    const ws = wb.worksheets[0];
    const rows: any[][] = [];
    ws.eachRow({ includeEmpty: true }, (row) => { rows.push((row.values as any[]).slice(1)); });
    assert.equal(rows[0][0], 'Groundwater Monitoring Report');
    const meta = Object.fromEntries(rows.filter((x) => x.length === 2).map(([k, v]) => [k, v]));
    assert.equal(meta.Site, 'bw3');
    assert.match(meta.Period, /^2026-12-13 11:29:00 to 2026-12-13 12:30:00$/);
    assert.equal(meta['Water level min / max / avg'], '12.000 / 13.000 / 12.500 m BGL');
    assert.equal(meta['Fault readings'], '1');
    const header = rows.findIndex((x) => x[0] === 'Timestamp') + 1;
    assert.ok(header > 5);
    assert.equal(ws.getCell(header + 1, 3).type, ExcelJS.ValueType.Number);
    assert.equal(ws.getCell(header + 1, 3).value, 12);
    const fw = ws.getCell(header + 2, 13);
    assert.equal(fw.value, '=HYPERLINK("http://x")');
    assert.equal(fw.type, ExcelJS.ValueType.String);
    assert.equal(fw.formula, undefined, 'never a formula');
    assert.equal((ws.views[0] as any).ySplit, header, 'column header row frozen');
    assert.equal(exported().pop().details.format, 'xlsx');
  });

  test('PDF: valid structure with title, site, summary and rows', async () => {
    const r = await call(`/telemetry?topic=${SITE}&format=pdf&${range(T0 - 60_000, T0 + 3_600_000)}`, engineer);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/pdf');
    const pdf = r.buf.toString('latin1');
    assert.ok(pdf.startsWith('%PDF-1.4'));
    assert.ok(pdf.trimEnd().endsWith('%%EOF'));
    const startxref = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
    assert.ok(pdf.slice(startxref).startsWith('xref'));
    const text = [...pdf.matchAll(/stream\n([\s\S]*?)\nendstream/g)].map((m) => zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1')).join('\n');
    assert.match(text, /\(Groundwater Monitoring Report\)/);
    assert.match(text, /\(bw3\)/);
    assert.match(text, /12\.000 \/ 13\.000 \/ 12\.500 m BGL/);
    assert.match(text, /\(2026-12-13 11:31:00/);
    assert.equal(exported().pop().details.format, 'pdf');
  });

  test('large periods are downsampled evenly for files (summary still over every reading)', async () => {
    const topic = `${P}/dense`;
    const start = T0 - 10 * 86_400_000;
    for (let i = 0; i < 2_500; i++) await seed(history, { siteTopic: topic, siteId: 'dense', timestamp: new Date(start + i * 60_000), waterLevelBglM: 10 + (i % 10) / 100, levelStatus: 'OK' });
    const r = await call(`/telemetry?topic=${topic}&format=pdf&${range(start - 1, start + 3 * 86_400_000)}`, engineer);
    assert.equal(r.status, 200);
    const rows = Number(r.headers.get('x-report-rows'));
    assert.ok(rows <= 2_000 && rows >= 1_200, `PDF rows ${rows}`);
    const log = exported().pop();
    assert.equal(log.details.readings, 2_500);
    assert.equal(log.details.downsampled, true);
    assert.equal(log.details.stride, 2);
    const preview = await call(`/telemetry?topic=${topic}&${range(start - 1, start + 3 * 86_400_000)}`, engineer);
    assert.equal(preview.json.summary.count, 2_500);
    assert.equal(preview.json.rows.length, 100, 'JSON preview: 100 rows');
    assert.equal(GROUND_MAX_SCAN, 250_000);
  });

  test('validation: topic, format, dates, 31-day limit, time zone, unknown parameters', async () => {
    const now = Date.now();
    for (const qs of [
      '', 'topic=bw3', `topic=${P}/%2B`, `topic=${P}/..`, `topic=${SITE}&siteTopic=${P}/other`, `topic=${SITE}&format=docx`,
      `topic=${SITE}&from=yesterday`, `topic=${SITE}&${range(now, now - 1000)}`, `topic=${SITE}&${range(now - 32 * 86_400_000, now)}`,
      `topic=${SITE}&tz=Mars/Base`, `topic=${SITE}&unknown=1`, `topic[$ne]=x`,
    ]) {
      const r = await call(`/telemetry?${qs}`, engineer);
      assert.equal(r.status, 400, qs);
    }
    assert.equal((await call(`/telemetry?topic=${SITE}&${range(now - 31 * 86_400_000, now)}`, engineer)).status, 200, '31 days allowed');
  });

  test('catalogue: label, Reports page, role defaults, role matrix row, legacy behaviour', () => {
    assert.deepEqual(SUBPAGE_DEFINITIONS.reports, ['reports.controllers', 'reports.ground_monitoring', 'reports.pump', 'reports.electrical', 'reports.oms', 'reports.rssi']);
    assert.equal(SUBPAGE_LABELS['reports.ground_monitoring'], 'Groundwater Monitoring Reports');
    for (const role of ['super_admin', 'admin', 'engineer']) assert.ok(defaultSubpagesForRole(role).includes('reports.ground_monitoring'), role);
    for (const role of ['operator', 'supervisor', 'wua', 'quality_assurance', 'ews']) assert.ok(!defaultSubpagesForRole(role).includes('reports.ground_monitoring'), role);
    assert.ok(defaultSubpagesForRole('operator').includes('reports.controllers'), 'other report tabs unchanged');
    assert.ok(ROLE_MATRIX_SUBPAGES.includes('reports.ground_monitoring'));
    assert.ok((ALL_MODULES as readonly string[]).includes('reports.ground_monitoring'));
    const legacy = { role: 'operator', permissions: ['dashboard', 'reports'], subpagePermissions: [] as string[] };
    assert.equal(canAccessSubpage(legacy, 'reports.ground_monitoring'), true, 'legacy: no stored report keys → every report tab');
    assert.equal(canAccessSubpage({ ...legacy, subpagePermissions: ['reports.pump'] }, 'reports.ground_monitoring'), false, 'legacy with stored report keys: per-page rule');
    assert.equal(canAccessSubpage({ ...legacy, permissions: ['dashboard'] }, 'reports.ground_monitoring'), true, 'legacy ["dashboard"] falls back to role pages (reports)');
  });
});

/**
 * Phase 3 (Live SLD / GIS Command Area Map) backend:
 *  - GroundSite coordinates: validateGroundCoordinates (ranges, both-or-neither, clearing) and the
 *    /api/ground-monitoring/sites API (POST / PATCH / GET, audited, owner-scoped);
 *  - GET /sites carries the latest cached telemetry (never invented);
 *  - joinGroundOverview: read-only live rooms for every registered, enabled site the user may see.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(64).toString('hex');
import http from 'http';
import express from 'express';
import groundMonitoringRoutes from '../routes/groundMonitoringRoutes';
import { setGroundMonitoringService } from '../controllers/groundMonitoringController';
import { DEFAULT_GROUND_TOPIC_PREFIX, GroundMonitoringService, GROUND_BROKER_ROOM, groundSiteRoom } from '../services/groundMonitoringMqttService';
import { joinGroundOverview, joinGroundSite, leaveGroundOverview, MAX_OVERVIEW_SITES } from '../sockets/groundMonitoringSocket';
import { syncGroundSiteRegistry } from '../services/groundSiteAccess';
import { GroundSite, validateGroundCoordinates } from '../models/GroundSite';
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { SystemConfig } from '../models/SystemConfig';
import { signAccessToken } from '../utils/tokens';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const P = DEFAULT_GROUND_TOPIC_PREFIX;
const users = memoryCollection();
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const groundSites = memoryCollection([['siteTopic']]);
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let base = '';
let engineer: any, engineer2: any, admin: any, operator: any, noScada: any;

const mkUser = (role: string, permissions: string[] = ['dashboard', 'scada']) =>
  seed(users, {
    name: `${role} ${crypto.randomBytes(2).toString('hex')}`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`,
    role, isActive: true, authProvider: 'google', permissions, subpagePermissions: [],
  });

async function call(method: string, url: string, user?: any, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}/api/ground-monitoring${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
const flush = () => new Promise((r) => setImmediate(r));

function makeService(env: Record<string, string> = {}) {
  const svc = new GroundMonitoringService(env as NodeJS.ProcessEnv, (() => { throw new Error('no broker'); }) as any);
  svc.start({ emit: () => undefined });
  return svc;
}
const fakeSocket = (userId?: string) => {
  const rooms = new Set<string>();
  return {
    data: { userId } as { userId?: string; groundSite?: string; groundOverview?: string[] },
    rooms, join: (r: string) => { rooms.add(r); }, leave: (r: string) => { rooms.delete(r); }, on: () => undefined,
  };
};

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {};
  restores.push(installStubs(User, users), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs), installStubs(GroundSite, groundSites));
  engineer = await mkUser('engineer');
  engineer2 = await mkUser('engineer');
  admin = await mkUser('admin');
  operator = await mkUser('operator');
  noScada = await mkUser('operator', ['dashboard', 'reports']);
  const app = express();
  app.use(express.json());
  app.use('/api/ground-monitoring', groundMonitoringRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.reverse().forEach((r) => r());
  Object.assign(console, savedConsole);
});

describe('GroundSite coordinates — validateGroundCoordinates', () => {
  test('valid pairs, including the range limits', () => {
    assert.deepEqual(validateGroundCoordinates({ latitude: 18.5204, longitude: 73.8567 }), { ok: true, value: { latitude: 18.5204, longitude: 73.8567 } });
    for (const [latitude, longitude] of [[90, 180], [-90, -180], [0, 0]]) {
      assert.deepEqual(validateGroundCoordinates({ latitude, longitude }), { ok: true, value: { latitude, longitude } });
    }
  });

  test('out of range, non-numeric and non-finite values are rejected', () => {
    for (const bad of [
      { latitude: 90.0001, longitude: 0 }, { latitude: -91, longitude: 0 }, { latitude: 0, longitude: 180.5 }, { latitude: 0, longitude: -181 },
      { latitude: '18.5', longitude: 73 }, { latitude: Number.NaN, longitude: 73 }, { latitude: 18, longitude: Infinity },
    ]) assert.equal(validateGroundCoordinates(bad).ok, false, JSON.stringify(bad));
    assert.equal(validateGroundCoordinates('18,73').ok, false);
    assert.equal(validateGroundCoordinates([18, 73]).ok, false);
    assert.equal(validateGroundCoordinates({ latitude: 1, longitude: 2, altitude: 3 }).ok, false, 'unknown keys');
  });

  test('latitude without longitude (or the reverse) is rejected', () => {
    const lat = validateGroundCoordinates({ latitude: 18.5 });
    assert.equal(lat.ok, false);
    assert.match((lat as any).message, /required together/);
    assert.equal(validateGroundCoordinates({ longitude: 73.8 }).ok, false);
    assert.equal(validateGroundCoordinates({ latitude: 18.5, longitude: null }).ok, false);
  });

  test('null, undefined, {} and both-null clear the coordinates', () => {
    for (const clear of [null, undefined, {}, { latitude: null, longitude: null }]) {
      assert.deepEqual(validateGroundCoordinates(clear), { ok: true, value: null }, JSON.stringify(clear));
    }
  });
});

describe('GroundSite coordinates — /api/ground-monitoring/sites', () => {
  const svc = makeService();
  before(() => setGroundMonitoringService(svc));
  beforeEach(() => { logs.docs.length = 0; });

  test('POST stores valid coordinates (audited); invalid or partial ones are 400 and nothing is created', async () => {
    const ok = await call('POST', '/sites', engineer, { siteTopic: `${P}/geo-1`, displayName: 'Geo well', coordinates: { latitude: 18.52, longitude: 73.85 } });
    assert.equal(ok.status, 201);
    assert.deepEqual(ok.json.site.coordinates, { latitude: 18.52, longitude: 73.85 });
    await flush();
    const created = logs.docs.find((l) => l.action === 'GROUND_SITE_CREATED');
    assert.deepEqual(created.details.coordinates, { latitude: 18.52, longitude: 73.85 });
    for (const coordinates of [{ latitude: 95, longitude: 73 }, { latitude: 18 }, { latitude: 18, longitude: 200 }, { lat: 1, lng: 2 }, 'x']) {
      const r = await call('POST', '/sites', engineer, { siteTopic: `${P}/geo-bad`, coordinates });
      assert.equal(r.status, 400, JSON.stringify(coordinates));
    }
    assert.equal(groundSites.docs.some((d) => d.siteTopic === `${P}/geo-bad`), false);
    const none = await call('POST', '/sites', engineer, { siteTopic: `${P}/geo-none` });
    assert.equal(none.json.site.coordinates, null, 'no GPS is null, never a default position');
  });

  test('PATCH sets, rejects invalid, clears with null / {}; changes are audited; other customers get 404', async () => {
    const doc = groundSites.docs.find((d) => d.siteTopic === `${P}/geo-none`);
    const set = await call('PATCH', `/sites/${doc._id}`, engineer, { coordinates: { latitude: -33.86, longitude: 151.2 } });
    assert.equal(set.status, 200);
    assert.deepEqual(set.json.site.coordinates, { latitude: -33.86, longitude: 151.2 });
    assert.equal((await call('PATCH', `/sites/${doc._id}`, engineer, { coordinates: { latitude: -33.86 } })).status, 400, 'lat only');
    assert.equal((await call('PATCH', `/sites/${doc._id}`, engineer, { coordinates: { latitude: 0, longitude: -190 } })).status, 400);
    assert.equal((await call('PATCH', `/sites/${doc._id}`, engineer2, { coordinates: { latitude: 1, longitude: 1 } })).status, 404, 'owner-scoped');
    const cleared = await call('PATCH', `/sites/${doc._id}`, engineer, { coordinates: null });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.site.coordinates, null);
    assert.equal(groundSites.docs.find((d) => d.siteTopic === `${P}/geo-none`).coordinates, undefined, 'removed from the document');
    const again = await call('PATCH', `/sites/${doc._id}`, engineer, { coordinates: {} });
    assert.equal(again.status, 200, 'clearing twice is a no-op');
    await flush();
    const changes = logs.docs.filter((l) => l.action === 'GROUND_SITE_UPDATED').map((l) => l.details.changes.coordinates);
    assert.deepEqual(changes, [{ latitude: -33.86, longitude: 151.2 }, null]);
  });

  test('GET returns coordinates and the latest cached telemetry (null before any reading)', async () => {
    let r = await call('GET', '/sites', engineer);
    const geo = r.json.sites.find((s: any) => s.siteTopic === `${P}/geo-1`);
    assert.deepEqual(geo.coordinates, { latitude: 18.52, longitude: 73.85 });
    assert.equal(geo.telemetry, null);
    svc.handleMessage(`${P}/geo-1`, JSON.stringify({ water_level_bgl_m: 12.34, temperature_c: 26.1, signal_csq: 19, level_status: 'OK' }));
    r = await call('GET', '/sites', engineer);
    const live = r.json.sites.find((s: any) => s.siteTopic === `${P}/geo-1`);
    assert.equal(live.telemetry.water_level_bgl_m, 12.34);
    assert.equal(live.telemetry.signal_csq, 19);
    assert.ok(live.telemetryAt);
    const other = await call('GET', '/sites', engineer2);
    assert.equal(other.json.sites.some((s: any) => s.siteTopic === `${P}/geo-1`), false, 'another customer never sees it');
  });
});

describe('joinGroundOverview (read-only live rooms for the SLD / GIS map)', () => {
  let svc: GroundMonitoringService;
  before(async () => {
    groundSites.docs.length = 0;
    await seed(groundSites, { siteTopic: `${P}/own-a`, siteId: 'own-a', owner: engineer._id, enabled: true });
    await seed(groundSites, { siteTopic: `${P}/own-b`, siteId: 'own-b', owner: engineer._id, enabled: true });
    await seed(groundSites, { siteTopic: `${P}/own-off`, siteId: 'own-off', owner: engineer._id, enabled: false });
    await seed(groundSites, { siteTopic: `${P}/theirs`, siteId: 'theirs', owner: engineer2._id, enabled: true });
    svc = makeService({ GROUND_REQUIRE_REGISTERED_SITES: 'true' });
    await syncGroundSiteRegistry(svc);
    svc.handleMessage(`${P}/own-a`, JSON.stringify({ water_level_bgl_m: 8.5 }));
  });

  test('a customer joins only their own registered, enabled sites, with snapshots', async () => {
    const s = fakeSocket(String(engineer._id));
    const r: any = await joinGroundOverview(s, svc);
    assert.equal(r.ok, true);
    assert.deepEqual(r.sites.map((x: any) => x.siteTopic), [`${P}/own-a`, `${P}/own-b`]);
    assert.equal(r.sites[0].snapshot.telemetry.water_level_bgl_m, 8.5);
    assert.equal(r.sites[1].snapshot.telemetry, null, 'no reading yet: null, not invented');
    assert.equal(r.truncated, false);
    assert.deepEqual([...s.rooms].sort(), [GROUND_BROKER_ROOM, groundSiteRoom(`${P}/own-a`), groundSiteRoom(`${P}/own-b`)].sort());
    assert.ok(!s.rooms.has(groundSiteRoom(`${P}/theirs`)));
  });

  test('admins get every enabled registered site; users with no sites get none; no SCADA page is forbidden', async () => {
    const a: any = await joinGroundOverview(fakeSocket(String(admin._id)), svc);
    assert.deepEqual(a.sites.map((x: any) => x.siteTopic), [`${P}/own-a`, `${P}/own-b`, `${P}/theirs`]);
    const op: any = await joinGroundOverview(fakeSocket(String(operator._id)), svc);
    assert.deepEqual(op.sites, []);
    const denied = fakeSocket(String(noScada._id));
    assert.deepEqual(await joinGroundOverview(denied, svc), { ok: false, error: 'forbidden' });
    assert.equal(denied.rooms.size, 0);
    assert.deepEqual(await joinGroundOverview(fakeSocket(undefined), svc), { ok: false, error: 'unauthorized' });
    assert.ok(MAX_OVERVIEW_SITES >= 100);
  });

  test('overview and single-site watch never drop each other\'s rooms; leave cleans up', async () => {
    const s = fakeSocket(String(engineer._id));
    await joinGroundOverview(s, svc);
    await joinGroundSite(s, `${P}/own-a`, svc);
    await joinGroundSite(s, `${P}/own-b`, svc);
    assert.ok(s.rooms.has(groundSiteRoom(`${P}/own-a`)), 'switching the watched site keeps the overview room');
    await leaveGroundOverview(s);
    assert.ok(s.rooms.has(groundSiteRoom(`${P}/own-b`)), 'the watched site stays');
    assert.ok(!s.rooms.has(groundSiteRoom(`${P}/own-a`)));
    assert.equal(s.data.groundOverview, undefined);
  });
});

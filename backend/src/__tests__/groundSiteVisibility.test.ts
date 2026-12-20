/**
 * Ground Monitoring site visibility (GroundSite.allowedUsers), managed only from the Admin Panel:
 *  - PUT /api/admin/ground-sites/:id/access (per site) and PUT /api/admin/users/:id/ground-sites
 *    (per user) grant 1 or many users access to live status, the site list (dropdown, SLD, GIS),
 *    the socket watch / overview and Groundwater reports;
 *  - users left unchecked are denied; unchecking revokes at once, also for the previous owner (the
 *    acting admin takes over `owner`) and for connected sockets;
 *  - invalid ids → 400, non-admins → 403; changes audited; access never grants site edit / delete rights;
 *  - a shared site can be calibrated (calibration API + commands) by operators and engineers, never by
 *    view-only roles, and never by users it is not shared with.
 * Models are in-memory; no database or broker is contacted.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';

process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(64).toString('hex');

import adminRoutes from '../routes/adminRoutes';
import groundMonitoringRoutes from '../routes/groundMonitoringRoutes';
import groundCalibrationRoutes from '../routes/groundCalibrationRoutes';
import reportRoutes from '../routes/reportRoutes';
import { setGroundMonitoringService } from '../controllers/groundMonitoringController';
import { DEFAULT_GROUND_TOPIC_PREFIX, GroundMonitoringService, groundSiteRoom } from '../services/groundMonitoringMqttService';
import { joinGroundOverview, joinGroundSite, registerGroundMonitoringSocketHandlers } from '../sockets/groundMonitoringSocket';
import { canAccessGroundSite } from '../services/groundSiteAccess';
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { SystemConfig } from '../models/SystemConfig';
import { GroundSite } from '../models/GroundSite';
import { GroundTelemetry } from '../models/GroundTelemetry';
import { GroundSensorCalibration } from '../models/GroundSensorCalibration';
import { signAccessToken } from '../utils/tokens';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const P = DEFAULT_GROUND_TOPIC_PREFIX;
const A = `${P}/vis-a`;
const B = `${P}/vis-b`;
const C = `${P}/vis-c`;

const users = memoryCollection();
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const groundSites = memoryCollection([['siteTopic']]);
const telemetry = memoryCollection();
const calibrations = memoryCollection([['owner', 'siteTopic']]);
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let base = '';

const mkUser = (role: string, extra: Record<string, unknown> = {}) =>
  seed(users, {
    name: `${role} ${crypto.randomBytes(2).toString('hex')}`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`,
    role, isActive: true, authProvider: 'google', permissions: ['dashboard', 'scada', 'reports'], subpagePermissions: [], ...extra,
  });

async function call(method: string, url: string, user?: any, body?: unknown) {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) h.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${url}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

const svc = new GroundMonitoringService({} as NodeJS.ProcessEnv, (() => { throw new Error('no broker'); }) as any);
svc.start({ emit: () => undefined, persist: async () => undefined, now: () => Date.now() });

const fakeSocket = (userId: string) => {
  const rooms = new Set<string>();
  const socket = {
    data: { userId } as { userId?: string; groundSite?: string; groundOverview?: string[] },
    rooms, join: (r: string) => { rooms.add(r); }, leave: (r: string) => { rooms.delete(r); }, on: () => undefined,
  };
  registerGroundMonitoringSocketHandlers(socket, svc);
  return socket;
};

const siteDoc = (topic: string) => groundSites.docs.find((d) => d.siteTopic === topic);
const siteIdOf = (topic: string) => String(siteDoc(topic)._id);

/** Everything a viewer of `topic` gets: live status, site list, socket watch, report list and export. */
async function access(user: any, topic: string) {
  const status = await call('GET', `/api/ground-monitoring/status?topic=${encodeURIComponent(topic)}`, user);
  const list = await call('GET', '/api/ground-monitoring/sites', user);
  const reportSites = await call('GET', '/api/reports/ground-monitoring/sites', user);
  const report = await call('GET', `/api/reports/ground-monitoring/telemetry?topic=${encodeURIComponent(topic)}`, user);
  const join = await joinGroundSite(fakeSocket(String(user._id)), topic, svc);
  return {
    status: status.status === 200,
    list: (list.json?.sites ?? []).some((s: any) => s.siteTopic === topic),
    reportList: (reportSites.json?.sites ?? []).some((s: any) => s.siteTopic === topic),
    report: report.status !== 404,
    socket: join.ok,
  };
}
const ALL = { status: true, list: true, reportList: true, report: true, socket: true };
const NONE = { status: false, list: false, reportList: false, report: false, socket: false };

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {};
  restores.push(
    installStubs(User, users), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs),
    installStubs(GroundSite, groundSites), installStubs(GroundTelemetry, telemetry), installStubs(GroundSensorCalibration, calibrations),
  );
  setGroundMonitoringService(svc);
  for (const t of [A, B, C]) svc.handleMessage(t, JSON.stringify({ water_level_bgl_m: 10.5, temperature_c: 25, level_status: 'OK' }), false);
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
  app.use('/api/ground-monitoring/calibration', groundCalibrationRoutes);
  app.use('/api/ground-monitoring', groundMonitoringRoutes);
  app.use('/api/reports', reportRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.reverse().forEach((r) => r());
  Object.assign(console, savedConsole);
});

describe('Ground site visibility (allowedUsers, Admin Panel only)', () => {
  let admin: any, engineer: any, viewers: any[], outsider: any;

  before(async () => {
    admin = await mkUser('admin');
    engineer = await mkUser('engineer');
    viewers = [];
    for (let i = 0; i < 5; i++) viewers.push(await mkUser('operator'));
    outsider = await mkUser('operator');
    await seed(groundSites, { siteTopic: A, siteId: 'vis-a', owner: engineer._id, allowedUsers: [], enabled: true });
    await seed(groundSites, { siteTopic: B, siteId: 'vis-b', owner: admin._id, allowedUsers: [], enabled: true });
    await seed(groundSites, { siteTopic: C, siteId: 'vis-c', owner: engineer._id, allowedUsers: [], enabled: true });
  });

  test('before any grant: only the owner and admins see a site', async () => {
    assert.deepEqual(await access(engineer, A), ALL, 'owner');
    assert.deepEqual(await access(admin, A), ALL, 'admin sees every site');
    assert.deepEqual(await access(viewers[0], A), NONE, 'not granted');
  });

  test('per site: granting 1 user gives live data, site list, socket watch and reports; others stay denied', async () => {
    logs.docs.length = 0;
    const r = await call('PUT', `/api/admin/ground-sites/${siteIdOf(A)}/access`, admin, { allowedUsers: [String(engineer._id), String(viewers[0]._id)] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.site.allowedUsers.map((u: any) => u.id), [String(viewers[0]._id)], 'the owner is not duplicated');
    assert.equal(r.json.site.allowedUsers[0].email, viewers[0].email, 'populated: name, email, role');
    assert.equal(r.json.site.allowedUsers[0].role, 'operator');
    assert.equal(r.json.site.owner.id, String(engineer._id), 'owner kept while still checked');
    assert.deepEqual(r.json.granted, [String(viewers[0]._id)]);
    assert.deepEqual(await access(viewers[0], A), ALL);
    assert.deepEqual(await access(viewers[1], A), NONE);
    assert.deepEqual(await access(outsider, A), NONE);
    const log = logs.docs.find((l) => l.action === 'GROUND_SITE_ACCESS_UPDATED');
    assert.ok(log, 'audited');
  });

  test('per site: granting 4 users at once; the 5th and outsiders are denied; duplicates collapse', async () => {
    const four = viewers.slice(0, 4).map((u) => String(u._id));
    const r = await call('PUT', `/api/admin/ground-sites/${siteIdOf(A)}/access`, admin, { allowedUsers: [String(engineer._id), ...four, four[0]] });
    assert.equal(r.status, 200);
    assert.equal(r.json.site.allowedUsers.length, 4);
    for (const u of viewers.slice(0, 4)) assert.deepEqual(await access(u, A), ALL, u.email);
    assert.deepEqual(await access(viewers[4], A), NONE);
    assert.deepEqual(await access(outsider, A), NONE);
    const overview: any = await joinGroundOverview(fakeSocket(String(viewers[2]._id)), svc);
    assert.deepEqual(overview.sites.map((s: any) => s.siteTopic), [A], 'SLD / GIS overview: the granted site only');
  });

  test('a viewer gets view access only: listed as shared, no owner disclosed, no edit / delete', async () => {
    const engViewer = await mkUser('engineer');
    await call('PUT', `/api/admin/ground-sites/${siteIdOf(B)}/access`, admin, { allowedUsers: [String(engViewer._id)] });
    const list = await call('GET', '/api/ground-monitoring/sites', engViewer);
    const b = list.json.sites.find((s: any) => s.siteTopic === B);
    assert.equal(b.shared, true);
    assert.equal(b.owner, null);
    assert.equal(b.ownerEmail, null);
    assert.equal((await call('PATCH', `/api/ground-monitoring/sites/${siteIdOf(B)}`, engViewer, { displayName: 'mine now' })).status, 404);
    assert.equal((await call('DELETE', `/api/ground-monitoring/sites/${siteIdOf(B)}`, engViewer)).status, 404);
    assert.equal((await call('PATCH', `/api/ground-monitoring/sites/${siteIdOf(B)}`, viewers[0], { displayName: 'x' })).status, 403, 'operator: no site management');
    const cmd = await call('POST', '/api/ground-monitoring/command', viewers[0], { topic: B, command: 'WIRE', value: 52 });
    assert.equal(cmd.status, 404, 'operator: no commands to a site not shared with them');
    assert.equal(cmd.json.code, 'SITE_NOT_FOUND');
  });

  test('a shared site: operators and engineers in allowedUsers calibrate it; view-only roles and unassigned users cannot; nobody shared edits or deletes it', async () => {
    const D = `${P}/vis-d`;
    const cal = (u: any, method: string, suffix = '', body?: unknown) => call(method, `/api/ground-monitoring/calibration/${encodeURIComponent(D)}${suffix}`, u, body);
    const owner = await mkUser('engineer');
    const op = await mkUser('operator');
    const eng = await mkUser('engineer');
    const ows = await mkUser('ows');
    const viewer = await mkUser('viewer');
    const strangers = [await mkUser('operator'), await mkUser('engineer')];
    await seed(groundSites, { siteTopic: D, siteId: 'vis-d', owner: owner._id, allowedUsers: [], enabled: true });
    const grant = await call('PUT', `/api/admin/ground-sites/${siteIdOf(D)}/access`, admin, { allowedUsers: [String(owner._id), String(op._id), String(eng._id), String(ows._id), String(viewer._id)] });
    assert.equal(grant.status, 200);

    for (const u of [op, eng]) {
      const list = (await call('GET', '/api/ground-monitoring/sites', u)).json.sites.find((s: any) => s.siteTopic === D);
      assert.equal(list.shared, true, 'still listed as shared');
      assert.equal((await cal(u, 'GET')).json.canEdit, true, `${u.role}: calibration unlocked on a shared site`);
      assert.equal((await cal(u, 'PUT', '', { wireLengthM: 45, casingHeightM: 0.5 })).status, 200);
      assert.equal((await cal(u, 'POST', '/air-calibration', { airZeroVoltageV: 0.81, levelStatus: 'ok' })).status, 200);
      assert.equal((await cal(u, 'POST', '/restore-factory', {})).status, 200);
      assert.equal((await call('POST', '/api/ground-monitoring/command', u, { topic: D, command: 'CASING', value: 0.5 })).status, 503, 'passes role and scope; no broker in this test');
    }
    assert.equal(calibrations.docs.filter((d) => d.siteTopic === D).length, 1, 'one shared record');
    assert.equal(String(calibrations.docs.find((d) => d.siteTopic === D).owner), String(owner._id));

    for (const u of [ows, viewer]) {
      assert.equal((await cal(u, 'GET')).json.canEdit, false, `${u.role}: view only`);
      assert.equal((await cal(u, 'PUT', '', { wireLengthM: 45 })).status, 403);
      assert.equal((await cal(u, 'POST', '/air-calibration', { airZeroVoltageV: 0.81 })).status, 403);
      assert.equal((await cal(u, 'POST', '/restore-factory', {})).status, 403);
      assert.equal((await call('POST', '/api/ground-monitoring/command', u, { topic: D, command: 'WIRE', value: 45 })).status, 403);
    }
    for (const u of strangers) {
      assert.equal((await cal(u, 'GET')).status, 404);
      assert.equal((await cal(u, 'PUT', '', { wireLengthM: 45 })).status, 404);
      assert.equal((await call('POST', '/api/ground-monitoring/command', u, { topic: D, command: 'WIRE', value: 45 })).status, 404);
    }

    // Site records stay with the owner and administrators.
    const before = JSON.stringify(siteDoc(D));
    for (const u of [op, eng, ows, viewer]) {
      assert.notEqual((await call('PATCH', `/api/ground-monitoring/sites/${siteIdOf(D)}`, u, { displayName: 'taken', enabled: false })).status, 200, `${u.role}: no edit`);
      assert.notEqual((await call('DELETE', `/api/ground-monitoring/sites/${siteIdOf(D)}`, u)).status, 200, `${u.role}: no delete`);
      assert.equal((await call('PUT', `/api/admin/ground-sites/${siteIdOf(D)}/access`, u, { allowedUsers: [String(u._id)] })).status, 403, `${u.role}: no access control`);
    }
    assert.equal((await call('PATCH', `/api/ground-monitoring/sites/${siteIdOf(D)}`, op, { displayName: 'x' })).status, 403, 'operators: no site management at all');
    assert.equal((await call('PATCH', `/api/ground-monitoring/sites/${siteIdOf(D)}`, eng, { displayName: 'x' })).status, 404, 'shared engineer: not their site record');
    assert.equal(JSON.stringify(siteDoc(D)), before, 'site record unchanged');
    assert.equal((await call('PATCH', `/api/ground-monitoring/sites/${siteIdOf(D)}`, owner, { displayName: 'Well D' })).status, 200, 'the owner still edits it');
  });

  test('unchecking revokes at once, including the previous owner and connected sockets', async () => {
    const watcher = fakeSocket(String(viewers[0]._id));
    assert.equal((await joinGroundSite(watcher, A, svc)).ok, true);
    const ownerSocket = fakeSocket(String(engineer._id));
    assert.equal(((await joinGroundOverview(ownerSocket, svc)) as any).ok, true);
    assert.ok(ownerSocket.rooms.has(groundSiteRoom(A)));

    const keep = [String(viewers[1]._id), String(viewers[2]._id)];
    const r = await call('PUT', `/api/admin/ground-sites/${siteIdOf(A)}/access`, admin, { allowedUsers: keep });
    assert.equal(r.status, 200);
    assert.equal(r.json.site.owner.id, String(admin._id), 'an unchecked owner is replaced by the acting admin');
    assert.deepEqual(new Set(r.json.revoked), new Set([String(engineer._id), String(viewers[0]._id), String(viewers[3]._id)]));
    assert.equal(watcher.rooms.has(groundSiteRoom(A)), false, 'the revoked watcher left the room at once');
    assert.equal(watcher.data.groundSite, undefined);
    assert.equal(ownerSocket.rooms.has(groundSiteRoom(A)), false, 'the previous owner left the overview room');
    assert.ok(ownerSocket.rooms.has(groundSiteRoom(C)), 'rooms still allowed are kept');
    assert.deepEqual(await access(engineer, A), NONE, 'previous owner');
    assert.deepEqual(await access(viewers[0], A), NONE);
    assert.deepEqual(await access(viewers[3], A), NONE);
    for (const u of [viewers[1], viewers[2]]) assert.deepEqual(await access(u, A), ALL);
    assert.equal((await call('PATCH', `/api/ground-monitoring/sites/${siteIdOf(A)}`, engineer, { displayName: 'x' })).status, 404, 'no edit rights left either');
  });

  test('per user: assign several sites, read them back, uncheck one (owner included) to revoke', async () => {
    const u = viewers[4];
    const set = await call('PUT', `/api/admin/users/${u._id}/ground-sites`, admin, { siteIds: [siteIdOf(A), siteIdOf(B), siteIdOf(A)] });
    assert.equal(set.status, 200);
    assert.deepEqual(new Set(set.json.granted), new Set([A, B]));
    const got = await call('GET', `/api/admin/users/${u._id}/ground-sites`, admin);
    assert.deepEqual(new Set(got.json.siteIds), new Set([siteIdOf(A), siteIdOf(B)]));
    assert.equal(got.json.seesAllSites, false);
    assert.deepEqual(await access(u, A), ALL);
    assert.deepEqual(await access(u, B), ALL);
    assert.deepEqual(await access(u, C), NONE);

    const less = await call('PUT', `/api/admin/users/${u._id}/ground-sites`, admin, { siteIds: [siteIdOf(B)] });
    assert.deepEqual(less.json.revoked, [A]);
    assert.deepEqual(await access(u, A), NONE);
    assert.deepEqual(await access(u, B), ALL);

    // The engineer owns C; unchecking it in their user profile removes their access too.
    assert.equal(await canAccessGroundSite(engineer, C), true);
    const none = await call('PUT', `/api/admin/users/${engineer._id}/ground-sites`, admin, { siteIds: [] });
    assert.deepEqual(none.json.revoked, [C]);
    assert.equal(String(siteDoc(C).owner), String(admin._id), 'owner handed to the acting admin');
    assert.deepEqual(await access(engineer, C), NONE);
    assert.equal(logs.docs.filter((l) => l.action === 'GROUND_SITE_ACCESS_UPDATED').length >= 3, true, 'audited');
  });

  test('admin site list carries owner and allowedUsers; unregistered live sites are offered', async () => {
    svc.handleMessage(`${P}/vis-new`, JSON.stringify({ water_level_bgl_m: 3 }), false);
    const r = await call('GET', '/api/admin/ground-sites', admin);
    assert.equal(r.status, 200);
    const a = r.json.sites.find((s: any) => s.siteTopic === A);
    assert.deepEqual(new Set(a.allowedUsers.map((x: any) => x.id)), new Set([String(viewers[1]._id), String(viewers[2]._id)]));
    assert.ok(r.json.unregistered.some((s: any) => s.siteTopic === `${P}/vis-new`));
    const reg = await call('POST', '/api/admin/ground-sites', admin, { siteTopic: `${P}/vis-new` });
    assert.equal(reg.status, 201);
  });

  test('invalid ids → 400; non-admins → 403', async () => {
    const id = siteIdOf(B);
    assert.equal((await call('PUT', `/api/admin/ground-sites/${id}/access`, admin, { allowedUsers: ['not-an-id'] })).status, 400);
    assert.equal((await call('PUT', `/api/admin/ground-sites/${id}/access`, admin, { allowedUsers: [String(new mongoose.Types.ObjectId())] })).status, 400, 'no such user');
    assert.equal((await call('PUT', `/api/admin/ground-sites/${id}/access`, admin, { allowedUsers: 'x' })).status, 400);
    assert.equal((await call('PUT', `/api/admin/ground-sites/${id}/access`, admin, { allowedUsers: [], extra: 1 })).status, 400, 'strict body');
    assert.equal((await call('PUT', `/api/admin/ground-sites/${new mongoose.Types.ObjectId()}/access`, admin, { allowedUsers: [] })).status, 404);
    assert.equal((await call('PUT', `/api/admin/users/${viewers[0]._id}/ground-sites`, admin, { siteIds: ['bad'] })).status, 400);
    assert.equal((await call('PUT', `/api/admin/users/${viewers[0]._id}/ground-sites`, admin, { siteIds: [String(new mongoose.Types.ObjectId())] })).status, 400, 'no such site');
    assert.equal((await call('PUT', `/api/admin/users/${new mongoose.Types.ObjectId()}/ground-sites`, admin, { siteIds: [] })).status, 404);
    const before = JSON.stringify(siteDoc(B).allowedUsers);
    for (const who of [engineer, viewers[0]]) {
      assert.equal((await call('PUT', `/api/admin/ground-sites/${id}/access`, who, { allowedUsers: [String(who._id)] })).status, 403);
      assert.equal((await call('PUT', `/api/admin/users/${who._id}/ground-sites`, who, { siteIds: [id] })).status, 403);
      assert.equal((await call('GET', '/api/admin/ground-sites', who)).status, 403);
    }
    assert.equal(JSON.stringify(siteDoc(B).allowedUsers), before, 'nothing changed');
  });

  test('deleting a user removes them from every allowedUsers list', async () => {
    const gone = viewers[2];
    assert.equal(await canAccessGroundSite(gone, A), true);
    assert.equal((await call('DELETE', `/api/admin/users/${gone._id}`, admin)).status, 200);
    assert.equal(siteDoc(A).allowedUsers.map(String).includes(String(gone._id)), false);
  });
});

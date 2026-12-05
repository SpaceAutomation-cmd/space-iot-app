/**
 * Phase 2B — Project → Plant → Site hierarchy: CRUD, delete protection (409), RBAC and read scope,
 * audit before/after, rename sync to controller labels, the tree endpoint's counts, controller
 * registration / reassignment through the hierarchy, and projectId / plantId / siteId filters on
 * GET /api/controllers and GET /api/controllers/alarms. In-memory models; nothing is published.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
delete process.env.CONTROLLER_COMMANDS_ENABLED;
process.env.MQTT_MODE = 'local';

import hierarchyRoutes from '../routes/hierarchyRoutes';
import controllerRoutes from '../routes/controllerRoutes';
import { User } from '../models/User';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ActivityLog } from '../models/ActivityLog';
import { Alarm } from '../models/Alarm';
import { Project } from '../models/Project';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import { signAccessToken } from '../utils/tokens';
import { controllerService } from '../services/controllerService';
import { stateTopic } from '../services/controllerProtocol';
import { canManageHierarchy, controllerHierarchyFilter } from '../services/hierarchyScope';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';
import { regBody, TEST_PROJECT } from './helpers/registration';

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId'], ['controller.assetId']]);
const commands = memoryCollection([['commandId']]);
const history = memoryCollection();
const logs = memoryCollection();
const alarms = memoryCollection();
const projects = memoryCollection([['code'], ['nameKey']]);
const plants = memoryCollection([['projectId', 'code']]);
const sites = memoryCollection([['projectId', 'code']]);
const restores: Array<() => void> = [];
let server: http.Server;
let base = '';

const mkUser = (role: string, extra: Record<string, unknown> = {}) =>
  seed(users, { name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });

async function call(method: string, path: string, user?: any, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
const logsFor = (action: string) => logs.docs.filter((l) => l.action === action);
const H = '/api/hierarchy';

let admin: any, engineer: any, otherEngineer: any, supervisor: any, operator: any;

before(async () => {
  restores.push(
    installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands),
    installStubs(ControllerTelemetry, history), installStubs(ActivityLog, logs), installStubs(Alarm, alarms),
    installStubs(Project, projects), installStubs(Plant, plants), installStubs(Site, sites),
  );
  controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined });
  const app = express();
  app.use(express.json());
  app.use('/api/hierarchy', hierarchyRoutes);
  app.use('/api/controllers', controllerRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  admin = await mkUser('admin');
  engineer = await mkUser('engineer', { project: TEST_PROJECT });
  otherEngineer = await mkUser('engineer', { project: 'Beta Project' });
  supervisor = await mkUser('supervisor', { project: TEST_PROJECT });
  operator = await mkUser('operator', { project: TEST_PROJECT });
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  controllerService.reset();
  restores.forEach((r) => r());
  delete process.env.MQTT_MODE;
});

// Shared fixtures built by the CRUD tests.
let alpha: any, beta: any, northPlant: any, southPlant: any, siteA: any, siteB: any;

describe('projects, plants and sites: CRUD + audit', () => {
  test('admin creates projects; codes are normalized; duplicate code or name (any case) → 409; bad input → 400', async () => {
    const r = await call('POST', `${H}/projects`, admin, { code: 'alpha-01', name: TEST_PROJECT, organization: 'Water Board', description: 'Phase 1' });
    assert.equal(r.status, 201);
    alpha = r.json.project;
    assert.equal(alpha.code, 'ALPHA-01');
    assert.equal(alpha.organization, 'Water Board');
    assert.equal(alpha.status, 'active');
    assert.equal(alpha.owner, undefined, 'owner id not exposed');
    beta = (await call('POST', `${H}/projects`, admin, { code: 'BETA', name: 'Beta Project' })).json.project;

    assert.equal((await call('POST', `${H}/projects`, admin, { code: 'ALPHA-01', name: 'Other' })).json.code, 'DUPLICATE_CODE');
    const dupName = await call('POST', `${H}/projects`, admin, { code: 'X1', name: 'alpha PROJECT' });
    assert.equal(dupName.status, 409);
    assert.equal(dupName.json.code, 'DUPLICATE_NAME');
    for (const bad of [{ code: 'a', name: 'n' }, { code: 'bad code', name: 'n' }, { code: 'OK1', name: '' }, { code: 'OK1', name: 'n', status: 'gone' }, { code: 'OK1', name: 'n', owner: 'x' }]) {
      assert.equal((await call('POST', `${H}/projects`, admin, bad)).status, 400, JSON.stringify(bad));
    }
    const log = logsFor('HIERARCHY_PROJECT_CREATED').find((l) => l.targetId === alpha.id);
    assert.equal(log.module, 'hierarchy');
    assert.equal(log.after.code, 'ALPHA-01');
  });

  test('plants: created under a project; code unique per project; projectId is immutable', async () => {
    const r = await call('POST', `${H}/plants`, admin, { projectId: alpha.id, code: 'north', name: 'North Pump House' });
    assert.equal(r.status, 201);
    northPlant = r.json.plant;
    assert.equal(northPlant.projectId, alpha.id);
    southPlant = (await call('POST', `${H}/plants`, admin, { projectId: alpha.id, code: 'SOUTH', name: 'South Pump House' })).json.plant;
    assert.equal((await call('POST', `${H}/plants`, admin, { projectId: alpha.id, code: 'NORTH', name: 'Dup' })).status, 409);
    assert.equal((await call('POST', `${H}/plants`, admin, { projectId: beta.id, code: 'NORTH', name: 'Beta North' })).status, 201, 'same code, other project');
    assert.equal((await call('POST', `${H}/plants`, admin, { projectId: new mongoose.Types.ObjectId().toString(), code: 'P9', name: 'x' })).json.code, 'UNKNOWN_PROJECT');
    assert.equal((await call('PATCH', `${H}/plants/${northPlant.id}`, admin, { projectId: beta.id })).status, 400, 'projectId cannot change');
    const list = await call('GET', `${H}/plants?projectId=${alpha.id}`, admin);
    assert.deepEqual(list.json.plants.map((p: any) => p.code), ['NORTH', 'SOUTH']);
  });

  test('sites: belong to a plant (project derived), GPS both-or-neither and in range, clearable', async () => {
    const r = await call('POST', `${H}/sites`, admin, { plantId: northPlant.id, code: 'VA', name: 'Village A', address: 'Ward 3', latitude: 18.52, longitude: 73.85 });
    assert.equal(r.status, 201);
    siteA = r.json.site;
    assert.equal(siteA.projectId, alpha.id);
    assert.deepEqual(siteA.coordinates, { latitude: 18.52, longitude: 73.85 });
    siteB = (await call('POST', `${H}/sites`, admin, { plantId: southPlant.id, code: 'VB', name: 'Village B' })).json.site;
    assert.equal(siteB.coordinates, null);

    assert.equal((await call('POST', `${H}/sites`, admin, { plantId: northPlant.id, code: 'X2', name: 'x', latitude: 18 })).status, 400);
    assert.equal((await call('POST', `${H}/sites`, admin, { plantId: northPlant.id, code: 'X2', name: 'x', latitude: 91, longitude: 0 })).status, 400);
    assert.equal((await call('POST', `${H}/sites`, admin, { plantId: northPlant.id, projectId: beta.id, code: 'X2', name: 'x' })).json.code, 'HIERARCHY_MISMATCH');
    assert.equal((await call('POST', `${H}/sites`, admin, { plantId: southPlant.id, code: 'VA', name: 'Dup in project' })).status, 409, 'site codes unique per project');
    assert.equal((await call('PATCH', `${H}/sites/${siteA.id}`, admin, { plantId: southPlant.id })).status, 400, 'plantId cannot change');

    const moved = await call('PATCH', `${H}/sites/${siteB.id}`, admin, { latitude: 18.6, longitude: 73.9, address: 'Ring road' });
    assert.deepEqual(moved.json.site.coordinates, { latitude: 18.6, longitude: 73.9 });
    const cleared = await call('PATCH', `${H}/sites/${siteB.id}`, admin, { latitude: null, longitude: null });
    assert.equal(cleared.json.site.coordinates, null);
    const log = logsFor('HIERARCHY_SITE_UPDATED').filter((l) => l.targetId === siteB.id).pop();
    assert.deepEqual(log.before.coordinates, { latitude: 18.6, longitude: 73.9 });
    assert.equal(log.after.coordinates, undefined);
  });
});

describe('RBAC and read scope', () => {
  test('writes need super_admin / admin / engineer; denials are audited; reads are open', async () => {
    assert.equal(canManageHierarchy('engineer'), true);
    for (const u of [supervisor, operator]) {
      const r = await call('POST', `${H}/projects`, u, { code: 'NOPE', name: 'Nope' });
      assert.equal(r.status, 403);
      assert.equal((await call('PATCH', `${H}/projects/${alpha.id}`, u, { name: 'x' })).status, 403);
      assert.equal((await call('DELETE', `${H}/sites/${siteA.id}`, u)).status, 403);
    }
    assert.ok(logsFor('HIERARCHY_ACCESS_DENIED').some((l) => l.details?.action === 'create_project'));
    assert.equal((await call('GET', `${H}/tree`)).status, 401);
    // operator assigned to "Alpha Project" may read it
    const tree = await call('GET', `${H}/tree`, operator);
    assert.deepEqual(tree.json.projects.map((p: any) => p.name), [TEST_PROJECT]);
    assert.equal(tree.json.scope, 'own');
  });

  test('scope: admins see all; others see their assigned project and projects they created', async () => {
    assert.deepEqual((await call('GET', `${H}/projects`, admin)).json.projects.map((p: any) => p.code), ['ALPHA-01', 'BETA']);
    assert.deepEqual((await call('GET', `${H}/projects`, otherEngineer)).json.projects.map((p: any) => p.code), ['BETA'], 'assigned by name');
    const own = await call('POST', `${H}/projects`, otherEngineer, { code: 'GAMMA', name: 'Gamma Works' });
    assert.equal(own.status, 201);
    assert.deepEqual((await call('GET', `${H}/projects`, otherEngineer)).json.projects.map((p: any) => p.code), ['BETA', 'GAMMA']);
    // Outside scope: 404 for reads and writes, no leak in lists.
    assert.equal((await call('GET', `${H}/projects/${own.json.project.id}`, engineer)).status, 404);
    assert.equal((await call('PATCH', `${H}/projects/${own.json.project.id}`, engineer, { name: 'Hijack' })).status, 404);
    assert.equal((await call('DELETE', `${H}/plants/${northPlant.id}`, otherEngineer)).status, 404);
    assert.deepEqual((await call('GET', `${H}/sites?projectId=${alpha.id}`, otherEngineer)).json.sites, []);
    assert.equal((await call('POST', `${H}/plants`, otherEngineer, { projectId: alpha.id, code: 'XX', name: 'x' })).json.code, 'UNKNOWN_PROJECT');
    // Engineer inside scope can manage.
    const p = await call('POST', `${H}/plants`, engineer, { projectId: alpha.id, code: 'EAST', name: 'East Plant' });
    assert.equal(p.status, 201);
    assert.equal((await call('DELETE', `${H}/plants/${p.json.plant.id}`, engineer)).status, 200);
    assert.equal((await call('DELETE', `${H}/projects/${own.json.project.id}`, otherEngineer)).status, 200);
  });
});

// ─── Controllers in the hierarchy ────────────────────────────────────────────

const regIds = (over: Record<string, unknown>) => {
  const b: Record<string, unknown> = regBody(over);
  delete b.project;
  if (over.siteId) delete b.siteName;
  return b;
};
let ctrlA: any, ctrlB: any, ctrlLegacy: any;

describe('controller assignment through the hierarchy', () => {
  test('registering with a site derives plant + project and their names; mismatches and inactive nodes are refused', async () => {
    const r = await call('POST', '/api/controllers', engineer, regIds({ siteId: siteA.id }));
    assert.equal(r.status, 201);
    ctrlA = r.json.controller;
    const reg = ctrlA.controller.registration;
    assert.deepEqual([reg.projectId, reg.plantId, reg.siteId], [alpha.id, northPlant.id, siteA.id]);
    assert.deepEqual([reg.project, reg.plantName, reg.siteName], [TEST_PROJECT, 'North Pump House', 'Village A']);

    // Plant only + typed site name (fallback when no site exists yet).
    const b = await call('POST', '/api/controllers', engineer, regIds({ plantId: southPlant.id, siteName: 'Temporary yard' }));
    assert.equal(b.status, 201);
    ctrlB = b.json.controller;
    assert.equal(ctrlB.controller.registration.projectId, alpha.id);
    assert.equal(ctrlB.controller.registration.siteId, undefined);
    assert.equal(ctrlB.controller.registration.siteName, 'Temporary yard');

    // Legacy free-text project still works (backward compatible).
    const legacy = await call('POST', '/api/controllers', engineer, regBody());
    assert.equal(legacy.status, 201);
    ctrlLegacy = legacy.json.controller;
    assert.equal(ctrlLegacy.controller.registration.project, TEST_PROJECT);
    assert.equal(ctrlLegacy.controller.registration.projectId, undefined);

    const mismatch = await call('POST', '/api/controllers', engineer, regIds({ siteId: siteA.id, plantId: southPlant.id }));
    assert.equal(mismatch.json.code, 'HIERARCHY_MISMATCH');
    const both = await call('POST', '/api/controllers', engineer, { ...regIds({ projectId: alpha.id }), project: TEST_PROJECT });
    assert.equal(both.status, 400);
    const noSite = await call('POST', '/api/controllers', engineer, (() => { const x = regIds({ projectId: alpha.id }); delete x.siteName; return x; })());
    assert.equal(noSite.status, 400, 'site name still required without a site');
    const outOfScope = await call('POST', '/api/controllers', otherEngineer, regIds({ siteId: siteA.id }));
    assert.equal(outOfScope.json.code, 'UNKNOWN_SITE');
    await call('PATCH', `${H}/sites/${siteB.id}`, admin, { status: 'inactive' });
    const inactive = await call('POST', '/api/controllers', engineer, regIds({ siteId: siteB.id }));
    assert.equal(inactive.status, 409);
    assert.equal(inactive.json.code, 'HIERARCHY_INACTIVE');
    await call('PATCH', `${H}/sites/${siteB.id}`, admin, { status: 'active' });
  });

  test('reassignment: a new site moves the controller; clearing a level clears the levels below', async () => {
    const id = ctrlB._id;
    const moved = await call('PATCH', `/api/controllers/${id}`, engineer, { siteId: siteB.id });
    assert.equal(moved.status, 200);
    let reg = moved.json.controller.controller.registration;
    assert.deepEqual([reg.plantId, reg.siteId, reg.siteName, reg.plantName], [southPlant.id, siteB.id, 'Village B', 'South Pump House']);

    const noSite = await call('PATCH', `/api/controllers/${id}`, engineer, { siteId: null, siteName: 'Yard 2' });
    reg = noSite.json.controller.controller.registration;
    assert.equal(reg.siteId, undefined);
    assert.equal(reg.plantId, southPlant.id, 'plant kept');
    assert.equal(reg.siteName, 'Yard 2', 'typed name applies once no site is linked');

    // Linking the legacy controller to a real project replaces its text label.
    const link = await call('PATCH', `/api/controllers/${ctrlLegacy._id}`, engineer, { projectId: alpha.id });
    reg = link.json.controller.controller.registration;
    assert.equal(reg.projectId, alpha.id);
    assert.equal(reg.plantId, undefined);

    const none = await call('PATCH', `/api/controllers/${id}`, engineer, { projectId: null, project: '' });
    reg = none.json.controller.controller.registration;
    assert.deepEqual([reg.projectId, reg.plantId, reg.siteId, reg.project], [undefined, undefined, undefined, undefined]);
    assert.equal(reg.siteName, 'Yard 2', 'site label kept as text');
    // Put it back for the filter tests.
    await call('PATCH', `/api/controllers/${id}`, engineer, { siteId: siteB.id });
  });

  test('renaming a project / plant / site updates linked controllers\' display labels (audited before/after)', async () => {
    const r = await call('PATCH', `${H}/sites/${siteA.id}`, engineer, { name: 'Village A (East)' });
    assert.equal(r.status, 200);
    const stored = devices.docs.find((d) => String(d._id) === ctrlA._id);
    assert.equal(stored.controller.registration.siteName, 'Village A (East)');
    await call('PATCH', `${H}/plants/${northPlant.id}`, engineer, { name: 'North PH' });
    assert.equal(stored.controller.registration.plantName, 'North PH');
    const log = logsFor('HIERARCHY_SITE_UPDATED').filter((l) => l.targetId === siteA.id).pop();
    assert.equal(log.before.name, 'Village A');
    assert.equal(log.after.name, 'Village A (East)');
  });
});

describe('delete protection (409)', () => {
  test('a node with children or assigned controllers cannot be deleted; an empty one can', async () => {
    const site = await call('DELETE', `${H}/sites/${siteA.id}`, admin);
    assert.equal(site.status, 409);
    assert.equal(site.json.code, 'HAS_DEPENDENTS');
    assert.match(site.json.message, /1 assigned controller/);
    const plant = await call('DELETE', `${H}/plants/${northPlant.id}`, admin);
    assert.equal(plant.status, 409);
    assert.deepEqual(plant.json.dependents, { sites: 1, controllers: 1 });
    const project = await call('DELETE', `${H}/projects/${alpha.id}`, admin);
    assert.equal(project.status, 409);
    assert.match(project.json.message, /2 plants, 2 sites, 3 assigned controllers/);

    const empty = (await call('POST', `${H}/sites`, admin, { plantId: northPlant.id, code: 'TMP', name: 'Temp' })).json.site;
    const del = await call('DELETE', `${H}/sites/${empty.id}`, admin);
    assert.equal(del.status, 200);
    const log = logsFor('HIERARCHY_SITE_DELETED').find((l) => l.targetId === empty.id);
    assert.equal(log.before.code, 'TMP');
    assert.equal((await call('GET', `${H}/sites/${empty.id}`, admin)).status, 404);
  });
});

describe('tree and filters', () => {
  test('tree nests Project → Plant → Site with the caller\'s controller and alarm counts', async () => {
    // Make ctrlA live (telemetry) and give it an active alarm; ctrlB gets a cleared, unacknowledged one.
    const a = devices.docs.find((d) => String(d._id) === ctrlA._id);
    a.controller.credentialsIssuedAt = new Date();
    await controllerService.handleMessage(stateTopic(a.controller.controllerId), Buffer.from(JSON.stringify({ di: [0, 0, 0, 0], do: [0, 0, 0, 0], ai_v: [1, 1], ao_v: [0, 0], uptime_s: 10 })));
    const alarm = (sourceId: string, active: boolean, acknowledged: boolean) => seed(alarms, {
      owner: engineer._id, sourceType: 'controller', sourceId, code: 'CONTROLLER_DI_ALARM', channel: 'DI1', fingerprint: crypto.randomUUID(),
      severity: 'HIGH', category: 'process', message: 'x', active, acknowledged, open: true, status: active ? 'ACTIVE_UNACK' : 'CLEARED_UNACK',
      occurrenceCount: 1, raisedAt: new Date(), lastOccurredAt: new Date(),
    });
    await alarm(ctrlA._id, true, false);
    await alarm(ctrlB._id, false, false);

    const tree = (await call('GET', `${H}/tree`, engineer)).json;
    const p = tree.projects.find((x: any) => x.id === alpha.id);
    assert.equal(p.counts.controllers, 3);
    assert.equal(p.counts.online, 1);
    assert.equal(p.counts.awaiting, 2);
    assert.equal(p.counts.activeAlarms, 1);
    assert.equal(p.counts.unacknowledgedAlarms, 2);
    const north = p.plants.find((x: any) => x.id === northPlant.id);
    assert.equal(north.counts.controllers, 1);
    assert.equal(north.sites[0].counts.online, 1);
    assert.equal(north.sites[0].counts.activeAlarms, 1);
    const south = p.plants.find((x: any) => x.id === southPlant.id);
    assert.equal(south.sites.find((s: any) => s.id === siteB.id).counts.activeAlarms, 0);
    assert.equal(south.sites.find((s: any) => s.id === siteB.id).counts.unacknowledgedAlarms, 1);
    assert.deepEqual(north.sites[0].coordinates, { latitude: 18.52, longitude: 73.85 });
    // Counts are owner-scoped: the admin owns no controllers.
    const adminAlpha = (await call('GET', `${H}/tree`, admin)).json.projects.find((x: any) => x.id === alpha.id);
    assert.equal(adminAlpha.counts.controllers, 0);
  });

  test('GET /api/controllers and /alarms filter by projectId / plantId / siteId (and projectId=none)', async () => {
    // One unlinked controller for the "none" filter.
    const loose = await call('POST', '/api/controllers', engineer, regBody({ project: undefined }));
    assert.equal(loose.status, 201);
    const ids = async (qs: string) => (await call('GET', `/api/controllers?${qs}`, engineer)).json.controllers.map((c: any) => c.device._id).sort();
    assert.deepEqual(await ids(`projectId=${alpha.id}`), [ctrlA._id, ctrlB._id, ctrlLegacy._id].sort());
    assert.deepEqual(await ids(`plantId=${northPlant.id}`), [ctrlA._id]);
    assert.deepEqual(await ids(`siteId=${siteB.id}`), [ctrlB._id]);
    assert.deepEqual(await ids('projectId=none'), [loose.json.controller._id]);
    assert.deepEqual(await ids(`projectId=${beta.id}`), []);
    assert.equal((await call('GET', '/api/controllers?siteId=not-an-id', engineer)).status, 400);

    const alarmIds = async (qs: string) => (await call('GET', `/api/controllers/alarms?${qs}`, engineer)).json;
    assert.equal((await alarmIds(`projectId=${alpha.id}`)).alarms.length, 2);
    const north = await alarmIds(`plantId=${northPlant.id}`);
    assert.deepEqual(north.alarms.map((a: any) => a.deviceId), [ctrlA._id]);
    assert.equal(north.summary.open, 1);
    assert.equal((await alarmIds(`siteId=${siteB.id}&status=active`)).alarms.length, 0);
    assert.equal((await alarmIds(`siteId=${siteA.id}&deviceId=${ctrlB._id}`)).alarms.length, 0, 'device outside the site');
    assert.equal((await alarmIds('projectId=none')).alarms.length, 0);
    assert.equal((await call('GET', '/api/controllers/alarms?plantId=bad', engineer)).status, 400);
  });

  test('filter helper validates ids', () => {
    const id = new mongoose.Types.ObjectId().toString();
    assert.deepEqual(controllerHierarchyFilter({ projectId: id }), { ok: true, filter: { 'controller.registration.projectId': id } });
    assert.deepEqual(controllerHierarchyFilter({ projectId: 'none' }), { ok: true, filter: { 'controller.registration.projectId': { $exists: false } } });
    assert.equal(controllerHierarchyFilter({ siteId: 'none' }).ok, false);
    assert.equal(controllerHierarchyFilter({ plantId: ['a', 'b'] }).ok, false);
  });
});

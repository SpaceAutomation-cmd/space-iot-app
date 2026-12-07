/**
 * D3.1 — 4G controller registration through the REAL /api/controllers router over HTTP
 * (auth → ownership → role → rate limit → handler). Models are in-memory; nothing is published.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
delete process.env.CONTROLLER_COMMANDS_ENABLED;
process.env.MQTT_MODE = 'local';

import controllerRoutes from '../routes/controllerRoutes';
import { User } from '../models/User';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ActivityLog } from '../models/ActivityLog';
import { signAccessToken } from '../utils/tokens';
import { controllerService } from '../services/controllerService';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';
import { regBody, validImei, TEST_PROJECT } from './helpers/registration';

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId'], ['controller.assetId']]);
const commands = memoryCollection([['commandId']]);
const logs = memoryCollection();
const restores: Array<() => void> = [];
const published: string[] = [];
let server: http.Server;
let base = '';

// Operators have no SCADA page by default (role preset). These tests model an operator an admin
// granted SCADA, so the ROLE (not the module permission) is what refuses writes.
const SCADA_GRANTED = { permissions: ['dashboard', 'reports', 'scada'] };
const mkUser = (role: string, extra: Record<string, unknown> = {}) =>
  seed(users, { name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });

async function call(method: string, path: string, user?: any, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
}

/** Fresh control-role user per test: the registration limiter (10/hour/user) counts every attempt. */
const freshEngineer = () => mkUser('engineer', { project: TEST_PROJECT });
const register = (user: any, over: Record<string, unknown> = {}) => call('POST', '/api/controllers', user, regBody(over));
const stored = (r: { json: any }) => devices.docs.find((d) => String(d._id) === String(r.json.controller._id));

let admin: any, engineer: any, otherEngineer: any, noProjectEngineer: any, operator: any;

before(async () => {
  restores.push(installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands), installStubs(ActivityLog, logs));
  controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async (t) => { published.push(t); } });

  admin = await mkUser('admin');
  engineer = await mkUser('engineer', { project: TEST_PROJECT });
  otherEngineer = await mkUser('engineer', { project: 'Beta Project' });
  noProjectEngineer = await mkUser('engineer');
  operator = await mkUser('operator', { project: TEST_PROJECT, ...SCADA_GRANTED });

  const app = express();
  app.use(express.json());
  app.use('/api/controllers', controllerRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  controllerService.reset();
  restores.forEach((r) => r());
  delete process.env.MQTT_MODE;
});

describe('registration', () => {
  test('valid registration stores all fields; IO comes from the model catalogue', async () => {
    const u = await freshEngineer();
    const r = await register(u, {
      name: 'Pump House Alpha', assetId: 'ph-alpha-01', imei: validImei(), siteName: 'Village A',
      simNumber: '+91 98765 43210', simProvider: 'Jio', description: 'Main pump', latitude: 18.52, longitude: 73.85,
      installationNotes: 'Panel 2', hardwareVersion: 'rev B', firmwareVersion: '1.0.3', communicationType: 'GSM',
    });
    assert.equal(r.status, 201, r.text);
    const d = stored(r);
    assert.equal(d.controller.assetId, 'PH-ALPHA-01', 'asset ID normalized to upper case');
    assert.match(d.controller.controllerId, /^c4g-[0-9a-f]{16}$/, 'MQTT identity stays system-generated');
    assert.notEqual(d.controller.controllerId, d.controller.assetId);
    assert.deepEqual(d.controller.io, { di: 4, do: 4, ai: 2, ao: 2 });
    assert.equal(d.controller.model, 'io-4di4do-2ai2ao');
    assert.equal(d.protocol, 'gsm');
    assert.equal(d.status, 'provisioning');
    assert.deepEqual(d.gsm.location, { lat: 18.52, lng: 73.85 });
    const reg = d.controller.registration;
    assert.equal(reg.project, TEST_PROJECT);
    assert.equal(reg.communicationType, 'GSM');
    assert.equal(reg.siteName, 'Village A');
    assert.equal(reg.firmwareVersion, '1.0.3');
    assert.equal(d.controller.firmwareVersion, undefined, 'declared firmware is not stored as firmware-reported');
    assert.equal(String(reg.registeredBy), String(u._id));
    assert.equal(d.controller.mqttPasswordHash, undefined);
    assert.ok(!/password|credential/i.test(r.text));
    assert.equal(published.length, 0, 'registration never publishes MQTT');
    assert.ok(logs.docs.some((l) => l.action === 'CONTROLLER_REGISTERED'));
  });

  test('missing required fields → 400 for each one', async () => {
    const u = await freshEngineer();
    for (const field of ['name', 'assetId', 'model', 'communicationType', 'imei', 'siteName']) {
      const body: Record<string, unknown> = regBody();
      delete body[field];
      const r = await call('POST', '/api/controllers', u, body);
      assert.equal(r.status, 400, field);
      assert.equal(r.json.code, 'VALIDATION_ERROR', field);
    }
    const blank = await register(u, { siteName: '   ' });
    assert.equal(blank.status, 400);
  });

  test('project is optional: omitted or blank → 201 with no project stored', async () => {
    const u = await freshEngineer();
    const omitted: Record<string, unknown> = regBody();
    delete omitted.project;
    const r1 = await call('POST', '/api/controllers', u, omitted);
    assert.equal(r1.status, 201, r1.text);
    assert.equal(stored(r1).controller.registration.project, undefined);
    assert.equal(stored(r1).controller.registration.siteName, 'Village A', 'other fields unchanged');
    const r2 = await register(u, { project: '   ' });
    assert.equal(r2.status, 201, r2.text);
    assert.equal(stored(r2).controller.registration.project, undefined);
    const r3 = await register(u, { project: null });
    assert.equal(r3.status, 201, r3.text);
    assert.equal(stored(r3).controller.registration.project, undefined);
    const log = logs.docs.filter((l) => l.action === 'CONTROLLER_REGISTERED' && l.targetId === String(stored(r1)._id));
    assert.equal(log.length, 1);
    assert.equal(log[0].details.project, undefined);
  });

  test('a user with no assigned project can register without one; naming a project still follows the rules', async () => {
    const u = await mkUser('engineer');
    const omitted: Record<string, unknown> = regBody();
    delete omitted.project;
    assert.equal((await call('POST', '/api/controllers', u, omitted)).status, 201);
    const named = await register(u, { project: TEST_PROJECT });
    assert.equal(named.status, 403);
    assert.equal(named.json.code, 'NO_PROJECT_ASSIGNED');
    assert.equal((await register(await freshEngineer(), { project: 'x'.repeat(81) })).status, 400, 'length limit still applies');
  });

  test('invalid Controller ID formats are rejected', async () => {
    const u = await freshEngineer();
    for (const assetId of ['P', 'PH ALPHA', '-PH01', 'PH/01', 'PH#01', 'controllers/+', 'X'.repeat(41)]) {
      const r = await register(u, { assetId });
      assert.equal(r.status, 400, assetId);
    }
  });

  test('duplicate Controller ID → 409 (case-insensitive, across all owners)', async () => {
    const u = await freshEngineer();
    assert.equal((await register(u, { assetId: 'DUP-001' })).status, 201);
    const r = await register(admin, { assetId: 'dup-001' });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, 'DUPLICATE_CONTROLLER_ID');
  });

  test('invalid IMEI → 400; duplicate IMEI → 409', async () => {
    const u = await freshEngineer();
    const good = validImei();
    const badCheck = good.slice(0, 14) + String((Number(good[14]) + 1) % 10);
    for (const imei of ['12345678901234', '1234567890123456', '35ABCDEFGHIJKLM', badCheck]) {
      assert.equal((await register(u, { imei })).status, 400, imei);
    }
    assert.equal((await register(u, { imei: good })).status, 201);
    const dup = await register(u, { imei: good });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.code, 'DUPLICATE_IMEI');
  });

  test('unsupported model, client-supplied IO counts and MQTT identity fields are rejected', async () => {
    const u = await freshEngineer();
    assert.equal((await register(u, { model: 'io-8di8do-4ai4ao' })).status, 400);
    assert.equal((await register(u, { io: { di: 8, do: 8, ai: 4, ao: 4 } })).status, 400);
    assert.equal((await register(u, { controllerId: 'c4g-1111111111111111' })).status, 400);
    assert.equal((await register(u, { mqttPassword: 'x' })).status, 400);
    assert.equal((await register(u, { communicationType: 'LoRa' })).status, 400);
    assert.equal((await register(u, { latitude: 18.5 })).status, 400, 'latitude without longitude');
  });
});

describe('project assignment', () => {
  test('admin may assign any existing user project (canonical spelling stored)', async () => {
    const r = await register(admin, { project: 'beta project' });
    assert.equal(r.status, 201, r.text);
    assert.equal(stored(r).controller.registration.project, 'Beta Project');
  });

  test('admin: unknown project → 400 UNKNOWN_PROJECT', async () => {
    const r = await register(admin, { project: 'Gamma Project' });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'UNKNOWN_PROJECT');
  });

  test('non-admin control role: only their own project', async () => {
    const u = await freshEngineer();
    const other = await register(u, { project: 'Beta Project' });
    assert.equal(other.status, 403);
    assert.equal(other.json.code, 'PROJECT_NOT_ALLOWED');
    const none = await register(noProjectEngineer, { project: TEST_PROJECT });
    assert.equal(none.status, 403);
    assert.equal(none.json.code, 'NO_PROJECT_ASSIGNED');
  });

  test('GET /projects: admin sees all user projects, engineer only their own', async () => {
    const a = await call('GET', '/api/controllers/projects', admin);
    assert.equal(a.status, 200);
    assert.deepEqual(a.json.projects, ['Alpha Project', 'Beta Project']);
    assert.equal(a.json.scope, 'all');
    const e = await call('GET', '/api/controllers/projects', otherEngineer);
    assert.deepEqual(e.json.projects, ['Beta Project']);
    assert.equal(e.json.scope, 'own');
  });
});

describe('authorization', () => {
  test('no token → 401; operator → 403 (no record created)', async () => {
    const before = devices.docs.length;
    assert.equal((await call('POST', '/api/controllers', undefined, regBody())).status, 401);
    assert.equal((await register(operator)).status, 403);
    assert.equal(devices.docs.length, before);
  });

  test('GET /catalog lists models with catalogue IO counts', async () => {
    const r = await call('GET', '/api/controllers/catalog', engineer);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.models, [{ id: 'io-4di4do-2ai2ao', label: 'ESP32 + EC200U I/O controller', io: { di: 4, do: 4, ai: 2, ao: 2 } }]);
  });
});

describe('list and detail', () => {
  test('owner sees registration data in list and detail; other users do not see the controller', async () => {
    const r = await register(otherEngineer, { project: 'Beta Project', assetId: 'LIST-001' });
    const id = String(r.json.controller._id);
    const list = await call('GET', '/api/controllers', otherEngineer);
    const entry = list.json.controllers.find((c: any) => c.device._id === id);
    assert.equal(entry.device.controller.assetId, 'LIST-001');
    assert.equal(entry.device.controller.registration.siteName, 'Village A');
    assert.ok(!list.text.includes('mqttPasswordHash'));
    const detail = await call('GET', `/api/controllers/${id}`, otherEngineer);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.controller.controller.assetId, 'LIST-001');
    assert.ok(!(await call('GET', '/api/controllers', engineer)).json.controllers.some((c: any) => c.device._id === id));
    assert.equal((await call('GET', `/api/controllers/${id}`, engineer)).status, 404);
  });

  test('a controller without a project is listed and its detail loads normally', async () => {
    const u = await freshEngineer();
    const body: Record<string, unknown> = regBody({ assetId: 'NOPROJ-001' });
    delete body.project;
    const r = await call('POST', '/api/controllers', u, body);
    const id = String(r.json.controller._id);
    const list = await call('GET', '/api/controllers', u);
    assert.equal(list.status, 200);
    const entry = list.json.controllers.find((c: any) => c.device._id === id);
    assert.ok(entry);
    assert.equal(entry.device.controller.registration.project, undefined);
    assert.equal(entry.device.controller.registration.siteName, 'Village A');
    const detail = await call('GET', `/api/controllers/${id}`, u);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.controller.controller.assetId, 'NOPROJ-001');
  });
});

describe('update (PATCH /:id)', () => {
  let ctrl: any;
  let owner: any;
  before(async () => {
    owner = await freshEngineer();
    const r = await register(owner, { assetId: 'UPD-001', simNumber: '9876543210' });
    ctrl = stored(r);
  });
  const patch = (user: any, body: unknown) => call('PATCH', `/api/controllers/${ctrl._id}`, user, body);

  test('updates metadata and clears optional fields with an empty value', async () => {
    const r = await patch(owner, { siteName: 'Village B', assetId: 'upd-002', simNumber: '', latitude: 19, longitude: 74 });
    assert.equal(r.status, 200, r.text);
    assert.equal(ctrl.controller.registration.siteName, 'Village B');
    assert.equal(ctrl.controller.assetId, 'UPD-002');
    assert.equal(ctrl.controller.registration.simNumber, undefined);
    assert.deepEqual(ctrl.gsm.location, { lat: 19, lng: 74 });
    assert.deepEqual(ctrl.controller.io, { di: 4, do: 4, ai: 2, ao: 2 });
    assert.ok(logs.docs.some((l) => l.action === 'CONTROLLER_REGISTRATION_UPDATED'));
  });

  test('project on edit: omitted keeps it, a valid one sets it, blank or null removes it', async () => {
    const proj = () => ctrl.controller.registration.project;
    assert.equal(proj(), TEST_PROJECT);
    assert.equal((await patch(owner, { siteName: 'Village Z' })).status, 200);
    assert.equal(proj(), TEST_PROJECT, 'editing other fields leaves the project intact');
    assert.equal((await patch(owner, { project: '' })).status, 200);
    assert.equal(proj(), undefined, 'blank clears');
    assert.equal((await patch(owner, { project: TEST_PROJECT })).status, 200);
    assert.equal(proj(), TEST_PROJECT, 'set again');
    assert.equal((await patch(owner, { project: null })).status, 200);
    assert.equal(proj(), undefined, 'null clears');
    assert.equal((await patch(owner, { project: TEST_PROJECT })).status, 200);
    assert.equal(proj(), TEST_PROJECT);
  });

  test('validation: model/IO/identity immutable, empty body, bad values, duplicate ID', async () => {
    assert.equal((await patch(owner, { model: 'io-4di4do-2ai2ao' })).status, 400);
    assert.equal((await patch(owner, { io: { di: 8, do: 8, ai: 2, ao: 2 } })).status, 400);
    assert.equal((await patch(owner, { controllerId: 'c4g-9999999999999999' })).status, 400);
    assert.equal((await patch(owner, {})).status, 400);
    assert.equal((await patch(owner, { imei: '123' })).status, 400);
    assert.equal((await patch(owner, { name: '' })).status, 400, 'required fields cannot be cleared');
    assert.equal((await patch(owner, { latitude: 10 })).status, 400);
    const dup = await patch(owner, { assetId: 'DUP-001' });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.code, 'DUPLICATE_CONTROLLER_ID');
    assert.equal((await patch(owner, { assetId: 'UPD-002' })).status, 200, 'keeping its own ID is not a duplicate');
  });

  test('authorization: operator 403, non-owner 404, foreign project 403', async () => {
    assert.equal((await patch(operator, { siteName: 'X' })).status, 404, 'operator does not own it');
    const opCtrl = await seed(devices, {
      owner: operator._id, name: 'op', protocol: 'gsm', status: 'offline', tags: [],
      controller: { controllerId: 'c4g-5555555555555555', model: 'io-4di4do-2ai2ao', rejectedTelemetryCount: 0 },
    });
    assert.equal((await call('PATCH', `/api/controllers/${opCtrl._id}`, operator, { siteName: 'X' })).status, 403);
    assert.equal((await patch(otherEngineer, { siteName: 'X' })).status, 404);
    const foreign = await patch(owner, { project: 'Beta Project' });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.json.code, 'PROJECT_NOT_ALLOWED');
  });

  test('a pre-registration controller must supply the required registration fields', async () => {
    const legacy = await seed(devices, {
      owner: owner._id, name: 'legacy', protocol: 'gsm', status: 'offline', tags: [],
      controller: { controllerId: 'c4g-6666666666666666', model: 'io-4di4do-2ai2ao', rejectedTelemetryCount: 0 },
    });
    const partial = await call('PATCH', `/api/controllers/${legacy._id}`, owner, { siteName: 'Village C' });
    assert.equal(partial.status, 400);
    assert.equal(partial.json.code, 'REGISTRATION_INCOMPLETE');
    const full = await call('PATCH', `/api/controllers/${legacy._id}`, owner, {
      assetId: 'LEG-001', imei: validImei(), communicationType: '4G', project: TEST_PROJECT, siteName: 'Village C',
    });
    assert.equal(full.status, 200, full.text);
    assert.deepEqual(legacy.controller.io, { di: 4, do: 4, ai: 2, ao: 2 });
    assert.equal(legacy.controller.controllerId, 'c4g-6666666666666666', 'MQTT identity unchanged');
    assert.equal(String(legacy.controller.registration.registeredBy), String(owner._id));
  });

  test('a pre-registration controller can be completed without a project', async () => {
    const legacy = await seed(devices, {
      owner: owner._id, name: 'legacy2', protocol: 'gsm', status: 'offline', tags: [],
      controller: { controllerId: 'c4g-7777777777777777', model: 'io-4di4do-2ai2ao', rejectedTelemetryCount: 0 },
    });
    const full = await call('PATCH', `/api/controllers/${legacy._id}`, owner, {
      assetId: 'LEG-002', imei: validImei(), communicationType: '4G', siteName: 'Village D',
    });
    assert.equal(full.status, 200, full.text);
    assert.equal(legacy.controller.registration.siteName, 'Village D');
    assert.equal(legacy.controller.registration.project, undefined);
  });
});

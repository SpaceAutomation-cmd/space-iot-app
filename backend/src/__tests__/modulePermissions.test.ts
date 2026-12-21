/**
 * Per-user module permissions (Admin Panel › Users › Permissions):
 *   - resolver: parent page + module, explicit lists vs the legacy per-page fallback, admin bypass by
 *     access mode, single-user mode, role presets for new users;
 *   - Admin API: create / edit save any combination (Ground Monitoring ON while Fleet Provisioning
 *     and 4G Controllers stay OFF), unknown keys dropped, an omitted list leaves modules unchanged, a
 *     role change resets modules, every change audited with before / after and granted / revoked;
 *   - API enforcement: 403 MODULE_FORBIDDEN without scada.controllers / scada.provisioning /
 *     scada.hierarchy / reports.controllers (checked before roles), read-only hierarchy and
 *     controller lookups for the screens that need them, legacy users and admins unchanged, device
 *     bootstrap untouched, denials audited at most once per user + route + minute;
 *   - socket rooms (controller telemetry, pending inbox) refuse users without the module.
 * In-memory models; no database, no broker.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
process.env.MQTT_MODE = 'local';

import adminRoutes from '../routes/adminRoutes';
import controllerRoutes from '../routes/controllerRoutes';
import bootstrapRoutes from '../routes/bootstrapRoutes';
import hierarchyRoutes from '../routes/hierarchyRoutes';
import boardProfileRoutes from '../routes/boardProfileRoutes';
import provisioningTokenRoutes from '../routes/provisioningTokenRoutes';
import reportRoutes from '../routes/reportRoutes';
import { auth } from '../middleware/auth';
import { resetModuleDenialAudit, shouldAuditDenial } from '../middleware/modulePermission';
import { getMe } from '../controllers/authController';
import { ADMIN_EMAIL_CONST, User } from '../models/User';
import {
  ALL_SUBPAGES, SUBPAGE_DEFINITIONS, canAccessSubpage, defaultSubpagesForRole, effectiveSubpages, moduleAccessChanges, sanitizeSubpages,
} from '../models/modulePermissions';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ActivityLog } from '../models/ActivityLog';
import { Alarm } from '../models/Alarm';
import { BoardProfile } from '../models/BoardProfile';
import { ProvisioningToken } from '../models/ProvisioningToken';
import { PendingController } from '../models/PendingController';
import { Project } from '../models/Project';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import { signAccessToken } from '../utils/tokens';
import { controllerService } from '../services/controllerService';
import { joinControllerRoom } from '../sockets/controllerSocket';
import { joinProvisioningInbox } from '../sockets/provisioningSocket';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const PASSWORD = 'Str0ngPassw0rd';
const SCADA = ['scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'scada.ground_monitoring', 'scada.ground_calibration'];
/** SCADA modules with a screen of their own (scada.ground_calibration is an action inside Ground Monitoring). */
const SCADA_SCREENS = SCADA.filter((k) => k !== 'scada.ground_calibration');

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId']]);
const commands = memoryCollection([['commandId']]);
const history = memoryCollection();
const logs = memoryCollection();
const alarms = memoryCollection();
const profiles = memoryCollection([['code', 'hardwareRevision']]);
const tokens = memoryCollection([['tokenHash']]);
const pendings = memoryCollection([['imei']]);
const projects = memoryCollection([['code']]);
const plants = memoryCollection();
const sites = memoryCollection();
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, error: console.error };
let server: http.Server;
let base = '';

/** Run the real User pre-save middleware (defaults, password hashing) without a database. */
// Mongoose 9 (Kareem 3): execPre returns a promise; the old callback form is never called.
const runPreSave = async (doc: any): Promise<void> => { await (User.schema as any).s.hooks.execPre('save', doc, [{}]); };

const mkUser = async (role: string, extra: Record<string, unknown> = {}) => {
  const doc = await seed(users, {
    name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra,
  });
  return Object.assign(doc, { save: async () => doc });
};
/** A user saved from the Admin Panel: explicit page and module lists. */
const explicitUser = (role: string, pages: string[], modules: string[]) =>
  mkUser(role, { permissions: pages, subpagePermissions: modules, subpagePermissionsExplicit: true });

async function call(method: string, path: string, user?: any, body?: unknown) {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) h.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
const logsFor = (action: string) => logs.docs.filter((l) => l.action === action);
const lastLog = (action: string) => logsFor(action).at(-1);
const userDoc = (id: unknown) => users.docs.find((u) => String(u._id) === String(id));
const randomId = () => String(new mongoose.Types.ObjectId());
const socketFor = (user: any) => ({ data: { userId: String(user._id) }, join: async () => undefined, leave: async () => undefined, on: () => undefined });

function assertModuleForbidden(r: { status: number; json: any }, module: string, what: string) {
  assert.equal(r.status, 403, `${what}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, 'MODULE_FORBIDDEN', what);
  assert.ok(r.json.requiredModules.includes(module), `${what}: requires ${module}`);
}

let admin: any;

before(async () => {
  console.log = () => undefined;
  console.error = (...a: unknown[]) => { if (process.env.DEBUG_MODULES) savedConsole.error(...a); };
  restores.push(
    installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands),
    installStubs(ControllerTelemetry, history), installStubs(ActivityLog, logs), installStubs(Alarm, alarms),
    installStubs(BoardProfile, profiles), installStubs(ProvisioningToken, tokens), installStubs(PendingController, pendings),
    installStubs(Project, projects), installStubs(Plant, plants), installStubs(Site, sites),
  );
  // Documents built with `new User()` (createUser) run the real pre-save hook and are kept in memory.
  const originalSave = User.prototype.save;
  User.prototype.save = async function save(this: any) {
    await runPreSave(this);
    if (!users.docs.includes(this)) users.docs.push(this);
    this.isNew = false;
    return this;
  } as any;
  restores.push(() => { User.prototype.save = originalSave; });
  controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined });

  const app = express();
  app.set('trust proxy', false);
  app.use('/api/controllers/bootstrap', bootstrapRoutes);   // mounted first, exactly as in server.ts
  app.use(express.json());
  app.get('/api/auth/me', auth, getMe);
  app.use('/api/admin', adminRoutes);
  app.use('/api/controllers', controllerRoutes);
  app.use('/api/hierarchy', hierarchyRoutes);
  app.use('/api/board-profiles', boardProfileRoutes);
  app.use('/api/provisioning-tokens', provisioningTokenRoutes);
  app.use('/api/reports', reportRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  admin = await mkUser('admin');
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  controllerService.reset();
  restores.forEach((r) => r());
  console.log = savedConsole.log;
  console.error = savedConsole.error;
  delete process.env.MQTT_MODE;
});

beforeEach(() => resetModuleDenialAudit());

// ─── Resolver ──────────────────────────────────────────────────────────────────

describe('resolver (models/modulePermissions.ts)', () => {
  test('catalogue: the five SCADA modules use the reports.controllers naming style', () => {
    assert.deepEqual([...SUBPAGE_DEFINITIONS.scada], SCADA);
    assert.ok(SUBPAGE_DEFINITIONS.reports.includes('reports.controllers'));
    for (const k of ALL_SUBPAGES) assert.match(k, /^[a-z_]+\.[a-z_0-9]+$/);
  });

  test('explicit list: only listed modules, and only while the parent page is on', () => {
    const u = { role: 'ews', permissions: ['dashboard', 'scada'], subpagePermissions: ['scada.ground_monitoring'], subpagePermissionsExplicit: true };
    assert.equal(canAccessSubpage(u, 'scada.ground_monitoring'), true);
    for (const k of ['scada.controllers', 'scada.provisioning', 'scada.hierarchy', 'reports.controllers']) assert.equal(canAccessSubpage(u, k), false, k);
    assert.equal(canAccessSubpage({ ...u, permissions: ['dashboard', 'devices'] }, 'scada.ground_monitoring'), false, 'SCADA page off');
    assert.equal(canAccessSubpage(u, 'scada.unknown'), false, 'unknown key');
  });

  test('legacy documents: per page, the stored keys of that page or else every module (SCADA users keep every SCADA screen)', () => {
    const legacy = { role: 'ews', permissions: ['dashboard', 'devices', 'scada', 'reports'], subpagePermissions: ['reports.pump'] };
    for (const k of SCADA_SCREENS) assert.equal(canAccessSubpage(legacy, k), true, k);
    assert.equal(canAccessSubpage(legacy, 'scada.ground_calibration'), false, 'a module added later follows the role default (ews: off)');
    assert.equal(canAccessSubpage(legacy, 'reports.pump'), true);
    assert.equal(canAccessSubpage(legacy, 'reports.controllers'), false, 'reports were restricted explicitly');
    assert.equal(canAccessSubpage(legacy, 'devices.gsm'), true, 'no device keys → all device tabs');
    assert.deepEqual(effectiveSubpages({ subpagePermissions: [] }), ALL_SUBPAGES.filter((k) => k !== 'scada.ground_calibration'), 'no role: no default for the newer module');
    // empty / ['dashboard']-only page lists fall back to the role preset (as before)
    assert.equal(canAccessSubpage({ role: 'engineer' }, 'scada.provisioning'), true);
    assert.equal(canAccessSubpage({ role: 'operator' }, 'scada.controllers'), false, 'operator preset has no SCADA page');
    assert.equal(canAccessSubpage({ role: 'operator' }, 'reports.controllers'), true);
  });

  test('admin / super_admin bypass in "super" access mode only; single-user mode opens everything', () => {
    const lockedAdmin = { role: 'admin', permissions: ['dashboard', 'admin'], subpagePermissions: [], subpagePermissionsExplicit: true };
    const lockedSuper = { ...lockedAdmin, role: 'super_admin' };
    for (const k of SCADA) {
      assert.equal(canAccessSubpage(lockedAdmin, k), true, 'default mode is super');
      assert.equal(canAccessSubpage(lockedSuper, k, { adminAccessMode: 'super' }), true);
      assert.equal(canAccessSubpage(lockedAdmin, k, { adminAccessMode: 'rbac' }), false, 'rbac: own permissions');
      assert.equal(canAccessSubpage(lockedSuper, k, { adminAccessMode: 'rbac' }), false);
    }
    const nothing = { role: 'operator', permissions: ['dashboard', 'devices'], subpagePermissions: [], subpagePermissionsExplicit: true };
    assert.equal(canAccessSubpage(nothing, 'scada.controllers', { systemMode: 'single' }), true);
  });

  test('role presets for new users: admins and engineers get every SCADA module, operators view + calibration, everyone else 4G Controllers + Ground Monitoring', () => {
    const scadaOf = (role: string) => defaultSubpagesForRole(role).filter((k) => k.startsWith('scada.'));
    for (const role of ['super_admin', 'admin', 'engineer']) assert.deepEqual(scadaOf(role), SCADA, role);
    assert.deepEqual(scadaOf('operator'), ['scada.controllers', 'scada.ground_monitoring', 'scada.ground_calibration']);
    for (const role of ['ews', 'ows', 'supervisor', 'wua', 'survey', 'quality_assurance', 'executive_civil', 'unknown-role']) {
      assert.deepEqual(scadaOf(role), ['scada.controllers', 'scada.ground_monitoring'], role);
    }
    // non-SCADA modules stay all-on for new users (as when the list was empty), except the
    // engineering-only Groundwater Monitoring Reports, which only super_admin / admin / engineer get.
    const nonScada = ALL_SUBPAGES.filter((k) => !k.startsWith('scada.'));
    assert.deepEqual(defaultSubpagesForRole('operator').filter((k) => !k.startsWith('scada.')), nonScada.filter((k) => k !== 'reports.ground_monitoring'));
    assert.deepEqual(defaultSubpagesForRole('engineer').filter((k) => !k.startsWith('scada.')), nonScada);
    assert.ok(defaultSubpagesForRole('engineer').includes('reports.controllers'));
  });

  test('sanitizeSubpages keeps known keys once, in catalogue order; moduleAccessChanges diffs effective access', () => {
    assert.deepEqual(sanitizeSubpages(['scada.ground_monitoring', 'x.y', 7, 'scada.controllers', 'scada.controllers']), ['scada.controllers', 'scada.ground_monitoring']);
    assert.deepEqual(sanitizeSubpages('scada.controllers'), []);
    const before = { role: 'ews', permissions: ['dashboard', 'scada'] };   // legacy: every SCADA module
    const after = { ...before, subpagePermissions: ['scada.ground_monitoring'], subpagePermissionsExplicit: true };
    assert.deepEqual(moduleAccessChanges(before, after), { granted: [], revoked: ['scada.controllers', 'scada.hierarchy', 'scada.provisioning'] });
  });

  test('new accounts are explicit from the start with their role preset (pre-save hook); legacy reads stay legacy', async () => {
    const signup = new User({ name: 'Self signup', email: `self-${crypto.randomBytes(3).toString('hex')}@example.com`, password: PASSWORD, authProvider: 'local' });
    await runPreSave(signup);
    assert.equal(signup.role, 'operator');
    assert.equal(signup.subpagePermissionsExplicit, true);
    assert.deepEqual([...signup.subpagePermissions], defaultSubpagesForRole('operator'));
    assert.equal(canAccessSubpage(signup, 'scada.controllers'), false, 'operator: SCADA modules wait for the SCADA page');

    const owner = new User({ name: 'Owner', email: ADMIN_EMAIL_CONST, authProvider: 'google' });
    await runPreSave(owner);
    assert.equal(owner.role, 'super_admin');
    assert.deepEqual([...owner.subpagePermissions].filter((k) => k.startsWith('scada.')), SCADA);

    const chosen = new User({ name: 'Chosen', email: 'chosen@example.com', authProvider: 'google', role: 'ews', subpagePermissions: [], subpagePermissionsExplicit: true });
    await runPreSave(chosen);
    assert.deepEqual([...chosen.subpagePermissions], [], 'an explicit empty list is kept');

    const legacy = User.hydrate({ _id: new mongoose.Types.ObjectId(), email: 'old@example.com', name: 'Old', role: 'ews', permissions: ['dashboard', 'scada'] });
    assert.notEqual(legacy.subpagePermissionsExplicit, true);
    assert.equal(canAccessSubpage(legacy, 'scada.provisioning'), true);
  });
});

// ─── Admin API ─────────────────────────────────────────────────────────────────

describe('Admin Panel API: saving module permissions', () => {
  test('create: a custom combination is stored explicitly (unknown keys dropped), returned by /me and audited', async () => {
    const email = `gm-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const r = await call('POST', '/api/admin/users', admin, {
      name: 'Ground Watcher', email, password: PASSWORD, role: 'ews', permissions: ['dashboard', 'scada'],
      subpagePermissions: ['scada.ground_monitoring', 'not.a_module', 'scada.ground_monitoring'],
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const stored = users.docs.find((u) => u.email === email);
    assert.deepEqual([...stored.subpagePermissions], ['scada.ground_monitoring']);
    assert.equal(stored.subpagePermissionsExplicit, true);
    assert.equal(r.json.user.subpagePermissionsExplicit, true);

    const me = await call('GET', '/api/auth/me', stored);
    assert.equal(me.status, 200, JSON.stringify(me.json));
    assert.deepEqual(me.json.user.subpagePermissions, ['scada.ground_monitoring']);
    assert.equal(me.json.user.subpagePermissionsExplicit, true);

    const log = logsFor('CREATE_USER').find((l) => l.target === email);
    assert.deepEqual(log.after.subpagePermissions, ['scada.ground_monitoring']);
    assert.equal(log.after.subpagePermissionsExplicit, true);
    assert.ok(!JSON.stringify(log).includes(PASSWORD), 'no password in the audit entry');

    // enforcement for the new account: Ground Monitoring only
    assertModuleForbidden(await call('GET', '/api/controllers', stored), 'scada.controllers', 'controllers list');
    assertModuleForbidden(await call('GET', '/api/hierarchy/tree', stored), 'scada.hierarchy', 'hierarchy');
  });

  test('create without a module list: the role preset, explicit', async () => {
    const email = `preset-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const r = await call('POST', '/api/admin/users', admin, { name: 'Preset', email, password: PASSWORD, role: 'supervisor' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const stored = users.docs.find((u) => u.email === email);
    assert.deepEqual([...stored.subpagePermissions], defaultSubpagesForRole('supervisor'));
    assert.equal(stored.subpagePermissionsExplicit, true);
    assert.equal((await call('POST', '/api/admin/users', admin, { name: 'Bad', email: `bad-${email}`, password: PASSWORD, role: 'ews', subpagePermissions: 'scada.controllers' })).status, 400);
  });

  test('edit: Ground Monitoring ON while 4G Controllers and Fleet Provisioning stay OFF; before / after and granted / revoked audited', async () => {
    const target = await mkUser('engineer', { permissions: ['dashboard', 'scada', 'reports'] });   // legacy: every module
    assert.equal((await call('GET', '/api/controllers', target)).status, 200, 'legacy engineer still has 4G Controllers');

    const r = await call('PATCH', `/api/admin/users/${target._id}/permissions`, admin, {
      permissions: ['dashboard', 'scada', 'reports'],
      subpagePermissions: ['scada.ground_monitoring', 'reports.pump'],
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const stored = userDoc(target._id);
    assert.deepEqual(stored.subpagePermissions, ['scada.ground_monitoring', 'reports.pump']);
    assert.equal(stored.subpagePermissionsExplicit, true);
    assert.equal(r.json.user.subpagePermissionsExplicit, true);

    const log = lastLog('UPDATE_USER_PERMISSIONS');
    assert.equal(log.targetId, String(target._id));
    assert.equal(log.before.subpagePermissionsExplicit, undefined, 'legacy document before the save');
    assert.deepEqual(log.after.subpagePermissions, ['scada.ground_monitoring', 'reports.pump']);
    assert.equal(log.after.subpagePermissionsExplicit, true);
    assert.deepEqual(log.details.modulesGranted, []);
    for (const k of ['scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'reports.controllers']) {
      assert.ok(log.details.modulesRevoked.includes(k), `revoked ${k}`);
    }
    assert.ok(!log.details.modulesRevoked.includes('scada.ground_monitoring'));

    // the API follows immediately, even though the SCADA page is still on
    assertModuleForbidden(await call('GET', '/api/controllers', target), 'scada.controllers', 'controllers');
    assertModuleForbidden(await call('GET', '/api/provisioning-tokens', target), 'scada.provisioning', 'tokens');
    assertModuleForbidden(await call('GET', '/api/controllers/pending', target), 'scada.provisioning', 'pending inbox');
    assertModuleForbidden(await call('GET', '/api/reports/controllers/telemetry', target), 'reports.controllers', 'controller reports');

    // turning a module back on is audited as granted
    const back = await call('PATCH', `/api/admin/users/${target._id}/permissions`, admin, {
      permissions: ['dashboard', 'scada', 'reports'], subpagePermissions: ['scada.ground_monitoring', 'scada.controllers', 'reports.pump'],
    });
    assert.equal(back.status, 200);
    assert.deepEqual(lastLog('UPDATE_USER_PERMISSIONS').details.modulesGranted, ['scada.controllers']);
    assert.equal((await call('GET', '/api/controllers', target)).status, 200);
  });

  test('an omitted module list leaves stored modules unchanged; a non-array list is rejected', async () => {
    const target = await explicitUser('ews', ['dashboard', 'scada'], ['scada.ground_monitoring']);
    const r = await call('PATCH', `/api/admin/users/${target._id}/permissions`, admin, { permissions: ['dashboard', 'scada', 'devices'] });
    assert.equal(r.status, 200);
    assert.deepEqual(userDoc(target._id).subpagePermissions, ['scada.ground_monitoring']);
    assert.deepEqual(userDoc(target._id).permissions, ['dashboard', 'scada', 'devices']);
    const bad = await call('PATCH', `/api/admin/users/${target._id}/permissions`, admin, { permissions: ['dashboard'], subpagePermissions: 'scada.controllers' });
    assert.equal(bad.status, 400);
    assert.deepEqual(userDoc(target._id).subpagePermissions, ['scada.ground_monitoring']);
  });

  test('a role change resets pages and modules to the new role preset (audited)', async () => {
    const target = await explicitUser('ews', ['dashboard', 'scada'], ['scada.ground_monitoring']);
    const r = await call('PATCH', `/api/admin/users/${target._id}/role`, admin, { role: 'supervisor' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(userDoc(target._id).subpagePermissions, defaultSubpagesForRole('supervisor'));
    const log = lastLog('UPDATE_USER_ROLE');
    assert.deepEqual(log.before.subpagePermissions, ['scada.ground_monitoring']);
    assert.deepEqual(log.after.subpagePermissions, defaultSubpagesForRole('supervisor'));
    assert.deepEqual(log.details.modulesGranted.filter((k: string) => k.startsWith('scada.')), ['scada.controllers']);
  });

  test('only admins may change permissions', async () => {
    const engineer = await mkUser('engineer');
    const target = await mkUser('ews');
    const r = await call('PATCH', `/api/admin/users/${target._id}/permissions`, engineer, { permissions: ['dashboard'], subpagePermissions: [] });
    assert.equal(r.status, 403);
  });
});

// ─── API enforcement ───────────────────────────────────────────────────────────

describe('API enforcement', () => {
  const pages = ['dashboard', 'devices', 'scada', 'oms', 'reports', 'console'];

  test('without 4G Controllers: every controller route is refused before role / ownership checks', async () => {
    const u = await explicitUser('engineer', pages, ['scada.ground_monitoring', 'scada.provisioning']);
    const id = randomId();
    for (const [method, path] of [
      ['GET', '/api/controllers'], ['GET', '/api/controllers/catalog'], ['GET', '/api/controllers/projects'],
      ['GET', '/api/controllers/activity'], ['GET', '/api/controllers/alarms'], ['POST', `/api/controllers/alarms/${id}/acknowledge`],
      ['POST', '/api/controllers'], ['GET', `/api/controllers/${id}`], ['PATCH', `/api/controllers/${id}`],
      ['PUT', `/api/controllers/${id}/channels`], ['PUT', `/api/controllers/${id}/interlocks`], ['GET', `/api/controllers/${id}/telemetry`],
      ['GET', `/api/controllers/${id}/commands`], ['POST', `/api/controllers/${id}/commands`], ['POST', `/api/controllers/${id}/arm-provisioning`],
      ['POST', `/api/controllers/${id}/credentials/rotate`], ['DELETE', `/api/controllers/${id}`],
    ] as const) {
      assertModuleForbidden(await call(method, path, u, method === 'GET' ? undefined : {}), 'scada.controllers', `${method} ${path}`);
    }
  });

  test('without Fleet Provisioning: board-profile edits, batch tokens, pending inbox and bulk import are refused; reads for the 4G Controllers dialogs stay open', async () => {
    const u = await explicitUser('engineer', pages, ['scada.controllers', 'scada.ground_monitoring']);
    assertModuleForbidden(await call('GET', '/api/provisioning-tokens', u), 'scada.provisioning', 'list tokens');
    assertModuleForbidden(await call('POST', '/api/provisioning-tokens', u, { name: 'x' }), 'scada.provisioning', 'create token');
    assertModuleForbidden(await call('GET', '/api/controllers/pending', u), 'scada.provisioning', 'pending inbox');
    assertModuleForbidden(await call('POST', `/api/controllers/pending/${randomId()}/approve`, u, {}), 'scada.provisioning', 'approve');
    assertModuleForbidden(await call('POST', '/api/controllers/bulk-import', u, { rows: [] }), 'scada.provisioning', 'bulk import');
    assertModuleForbidden(await call('POST', '/api/board-profiles', u, {}), 'scada.provisioning', 'create board profile');
    assertModuleForbidden(await call('DELETE', `/api/board-profiles/${randomId()}`, u), 'scada.provisioning', 'delete board profile');
    assert.equal((await call('GET', '/api/board-profiles', u)).status, 200, 'register / credentials dialogs read board profiles');
    assert.equal((await call('GET', '/api/controllers', u)).status, 200);
  });

  test('Fleet Provisioning users: tokens, board profiles and the pending inbox open; 4G Controllers closed', async () => {
    const u = await explicitUser('engineer', pages, ['scada.provisioning']);
    assert.equal((await call('GET', '/api/provisioning-tokens', u)).status, 200);
    assert.equal((await call('GET', '/api/board-profiles', u)).status, 200);
    assert.equal((await call('GET', '/api/controllers/pending', u)).status, 200);
    assert.equal((await call('GET', '/api/hierarchy/tree', u)).status, 200, 'token / approve scope dropdowns');
    assertModuleForbidden(await call('GET', '/api/controllers', u), 'scada.controllers', 'controllers');
  });

  test('hierarchy: read-only lookups for 4G Controllers, Fleet Provisioning and 4G Controller Reports; management needs Projects & Sites', async () => {
    const ctrl = await explicitUser('engineer', pages, ['scada.controllers']);
    for (const path of ['/api/hierarchy/tree', '/api/hierarchy/projects', '/api/hierarchy/plants', '/api/hierarchy/sites']) {
      assert.equal((await call('GET', path, ctrl)).status, 200, path);
    }
    assertModuleForbidden(await call('POST', '/api/hierarchy/projects', ctrl, { code: 'NOPE', name: 'Nope' }), 'scada.hierarchy', 'create project');
    assertModuleForbidden(await call('DELETE', `/api/hierarchy/sites/${randomId()}`, ctrl), 'scada.hierarchy', 'delete site');

    const reportsOnly = await explicitUser('operator', ['dashboard', 'reports'], ['reports.controllers']);
    assert.equal((await call('GET', '/api/hierarchy/tree', reportsOnly)).status, 200, 'report filters');
    assert.equal((await call('GET', '/api/controllers', reportsOnly)).status, 200, 'report controller picker');
    assertModuleForbidden(await call('GET', '/api/controllers/alarms', reportsOnly), 'scada.controllers', 'alarms are a 4G Controllers screen');

    const ground = await explicitUser('engineer', pages, ['scada.ground_monitoring']);
    const denied = await call('GET', '/api/hierarchy/tree', ground);
    assertModuleForbidden(denied, 'scada.hierarchy', 'no lookup module');
    assert.deepEqual(denied.json.requiredModules, ['scada.hierarchy', 'scada.controllers', 'scada.provisioning', 'reports.controllers']);

    const manager = await explicitUser('engineer', pages, ['scada.hierarchy']);
    const created = await call('POST', '/api/hierarchy/projects', manager, { code: 'MODX', name: 'Module X' });
    assert.equal(created.status, 201, JSON.stringify(created.json));
  });

  test('4G Controller Reports guards /api/reports/controllers/*', async () => {
    const without = await explicitUser('engineer', pages, ['scada.controllers']);
    assertModuleForbidden(await call('GET', '/api/reports/controllers/telemetry', without), 'reports.controllers', 'export');
    const withReports = await explicitUser('operator', ['dashboard', 'reports'], ['reports.controllers']);
    const r = await call('GET', '/api/reports/controllers/no-such-report', withReports);
    assert.equal(r.status, 404, 'reached the report handler');
    const pageOff = await explicitUser('engineer', ['dashboard', 'scada'], ['reports.controllers']);
    assertModuleForbidden(await call('GET', '/api/reports/controllers/telemetry', pageOff), 'reports.controllers', 'Reports page off');
  });

  test('a module stays closed while its parent page is off', async () => {
    const u = await explicitUser('engineer', ['dashboard', 'devices'], [...SCADA]);
    assertModuleForbidden(await call('GET', '/api/controllers', u), 'scada.controllers', 'SCADA page off');
    assertModuleForbidden(await call('GET', '/api/provisioning-tokens', u), 'scada.provisioning', 'SCADA page off');
  });

  test('no breakage: legacy accounts keep every SCADA module; admins bypass (super access mode)', async () => {
    const legacy = await mkUser('engineer');   // no stored permissions at all → role preset, legacy modules
    for (const path of ['/api/controllers', '/api/provisioning-tokens', '/api/controllers/pending', '/api/hierarchy/tree', '/api/board-profiles']) {
      assert.equal((await call('GET', path, legacy)).status, 200, path);
    }
    const lockedAdmin = await explicitUser('admin', ['dashboard', 'admin'], []);
    assert.equal((await call('GET', '/api/controllers', lockedAdmin)).status, 200);
    assert.equal((await call('GET', '/api/provisioning-tokens', lockedAdmin)).status, 200);
  });

  test('roles still apply after the module check', async () => {
    const supervisor = await explicitUser('supervisor', pages, [...SCADA]);
    const r = await call('GET', '/api/provisioning-tokens', supervisor);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'FORBIDDEN', 'role refusal, not a module refusal');
  });

  test('the device-facing bootstrap is not behind auth or module checks', async () => {
    const r = await call('POST', '/api/controllers/bootstrap', undefined, {});
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'VALIDATION_ERROR', 'reached the bootstrap handler');
  });

  test('denials are audited (MODULE_ACCESS_DENIED) once per user, route and minute', async () => {
    const u = await explicitUser('engineer', pages, ['scada.ground_monitoring']);
    const mine = () => logsFor('MODULE_ACCESS_DENIED').filter((l) => String(l.user) === String(u._id));
    await call('GET', '/api/controllers', u);
    await call('GET', '/api/controllers', u);
    assert.equal(mine().length, 1, 'repeat within the window is not logged again');
    await call('GET', '/api/provisioning-tokens', u);
    assert.equal(mine().length, 2, 'another route is logged');
    const entry = mine()[0];
    assert.equal(entry.module, 'scada');
    assert.deepEqual(entry.details.modules, ['scada.controllers', 'reports.controllers']);
    assert.equal(entry.details.route, 'GET /api/controllers/');
    assert.equal(shouldAuditDenial('k', 0), true);
    assert.equal(shouldAuditDenial('k', 59_999), false);
    assert.equal(shouldAuditDenial('k', 60_000), true);
  });
});

// ─── Socket rooms ──────────────────────────────────────────────────────────────

describe('socket rooms', () => {
  test('controller telemetry rooms need 4G Controllers', async () => {
    const without = await explicitUser('engineer', ['dashboard', 'scada'], ['scada.ground_monitoring']);
    assert.deepEqual(await joinControllerRoom(socketFor(without), randomId()), { ok: false, error: 'forbidden' });
    const withIt = await explicitUser('engineer', ['dashboard', 'scada'], ['scada.controllers']);
    assert.deepEqual(await joinControllerRoom(socketFor(withIt), randomId()), { ok: false, error: 'not_found' }, 'passes the module check, then ownership');
  });

  test('the pending-inbox room needs Fleet Provisioning', async () => {
    const without = await explicitUser('engineer', ['dashboard', 'scada'], ['scada.controllers']);
    assert.deepEqual(await joinProvisioningInbox(socketFor(without)), { ok: false, error: 'forbidden' });
    const withIt = await explicitUser('engineer', ['dashboard', 'scada'], ['scada.provisioning']);
    assert.deepEqual(await joinProvisioningInbox(socketFor(withIt)), { ok: true });
  });
});

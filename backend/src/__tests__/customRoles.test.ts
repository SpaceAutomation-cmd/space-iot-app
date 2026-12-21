/**
 * Custom roles and the role permission matrix (Admin Panel › Roles):
 *   - matrix catalogue: the seven module rows (4G Controllers, Projects & Sites, Fleet Provisioning,
 *     Ground Monitoring, Ground Monitoring Calibration, 4G Controller Reports, Groundwater Monitoring Reports) under their SCADA / Reports rows; sanitising (unknown
 *     rows / actions dropped, a module's View turns its page row on); storage without '.' in keys;
 *   - applyRoleMatrix: custom roles decide every module row, built-in roles only the rows they set,
 *     pages without a row (console) are kept;
 *   - API: create / update a custom role with only Ground Monitoring, assign it to a user (pages and
 *     modules follow the role, 403 MODULE_FORBIDDEN for the modules it leaves off), role updates
 *     reach members but not users an admin overrode by hand, rename / delete / unassign, built-in
 *     role edits, and before / after audit entries for every change.
 * In-memory models; no database, no broker.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
process.env.MQTT_MODE = 'local';

import adminRoutes from '../routes/adminRoutes';
import roleRoutes from '../routes/roleRoutes';
import controllerRoutes from '../routes/controllerRoutes';
import hierarchyRoutes from '../routes/hierarchyRoutes';
import provisioningTokenRoutes from '../routes/provisioningTokenRoutes';
import reportRoutes from '../routes/reportRoutes';
import { auth } from '../middleware/auth';
import { resetModuleDenialAudit } from '../middleware/modulePermission';
import { getMe } from '../controllers/authController';
import { ADMIN_EMAIL_CONST, ROLE_DEFAULT_PERMISSIONS, User } from '../models/User';
import { ALL_MODULES, DEFAULT_ROLES, Role, roleMatrixFromStored, roleMatrixToStored } from '../models/Role';
import {
  ROLE_MATRIX_KEYS, ROLE_MATRIX_SUBPAGES, ROLE_ROW_PAGES, applyRoleMatrix, canAccessSubpage, defaultSubpagesForRole, parentPageOf, sanitizeRoleMatrix,
} from '../models/modulePermissions';
import { ActivityLog } from '../models/ActivityLog';
import { NetworkDevice } from '../models/NetworkDevice';
import { signAccessToken } from '../utils/tokens';
import { controllerService } from '../services/controllerService';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const NEW_MODULES = ['scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'scada.ground_monitoring', 'scada.ground_calibration', 'reports.controllers', 'reports.ground_monitoring'];
const RBAC = { adminAccessMode: 'rbac', systemMode: 'team' };

const users = memoryCollection();
const roles = memoryCollection([['slug']]);
const logs = memoryCollection();
const devices = memoryCollection([['controller.controllerId']]);
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, error: console.error };
let server: http.Server;
let base = '';
let admin: any;

/** Role documents need save / markModified / toObject like Mongoose documents. */
const withDocMethods = (doc: any) => {
  const methods = { save: async () => doc, markModified: () => undefined, toObject: () => JSON.parse(JSON.stringify(doc)) };
  for (const [k, fn] of Object.entries(methods)) Object.defineProperty(doc, k, { value: fn, enumerable: false, configurable: true });
  return doc;
};
const rawRoleCreate = roles.stubs.create;
roles.stubs.create = async (input: any) => withDocMethods(await rawRoleCreate(input));

const mkUser = async (role: string, extra: Record<string, unknown> = {}) => {
  const doc = await seed(users, {
    name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google',
    permissions: [...(ROLE_DEFAULT_PERMISSIONS as any)[role] ?? ['dashboard']], subpagePermissions: defaultSubpagesForRole(role),
    subpagePermissionsExplicit: true, customRole: null, permissionsOverride: false, ...extra,
  });
  return Object.assign(doc, { save: async () => doc });
};

async function call(method: string, path: string, user?: any, body?: unknown) {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) h.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
const lastLog = (action: string) => logs.docs.filter((l) => l.action === action).at(-1);
const userDoc = (id: unknown) => users.docs.find((u) => String(u._id) === String(id));
const roleDoc = (slug: string) => roles.docs.find((r) => r.slug === slug);
const can = (u: any, key: string) => canAccessSubpage(u, key, RBAC);

function assertModuleForbidden(r: { status: number; json: any }, module: string, what: string) {
  assert.equal(r.status, 403, `${what}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, 'MODULE_FORBIDDEN', what);
  assert.ok(r.json.requiredModules.includes(module), `${what}: requires ${module}`);
}

/** Only Ground Monitoring among the new modules (plus the Dashboard). */
const GROUND_ONLY = {
  dashboard: { view: true },
  'scada.controllers': { view: false },
  'scada.hierarchy': { view: false },
  'scada.provisioning': { view: false },
  'scada.ground_monitoring': { view: true },
  'reports.controllers': { view: false },
};

before(async () => {
  console.log = () => undefined;
  console.error = (...a: unknown[]) => { if (process.env.DEBUG_ROLES) savedConsole.error(...a); };
  restores.push(installStubs(User, users), installStubs(Role, roles), installStubs(ActivityLog, logs), installStubs(NetworkDevice, devices));
  controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined });

  const app = express();
  app.use(express.json());
  app.get('/api/auth/me', auth, getMe);
  app.use('/api/admin', adminRoutes);
  app.use('/api/roles', roleRoutes);
  app.use('/api/controllers', controllerRoutes);
  app.use('/api/hierarchy', hierarchyRoutes);
  app.use('/api/provisioning-tokens', provisioningTokenRoutes);
  app.use('/api/reports', reportRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  admin = await mkUser('admin');
  // Built-in roles as seeded on first boot (their matrices predate module rows).
  for (const def of DEFAULT_ROLES) await Role.create({ ...def });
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

// ─── Matrix catalogue and resolver ─────────────────────────────────────────────

describe('role matrix (models/modulePermissions.ts, models/Role.ts)', () => {
  test('the seven module rows sit under their SCADA / Reports rows; Role.ALL_MODULES is the same list', () => {
    assert.deepEqual([...ROLE_MATRIX_SUBPAGES], NEW_MODULES);
    assert.deepEqual([...ALL_MODULES], [...ROLE_MATRIX_KEYS]);
    for (const k of ROLE_MATRIX_SUBPAGES) assert.ok(parentPageOf(k) in ROLE_ROW_PAGES, `${k} has a parent row`);
  });

  test('sanitize: unknown rows / actions and non-boolean values dropped; a module View turns its page row on', () => {
    const m = sanitizeRoleMatrix({
      'scada.ground_monitoring': { view: true, fly: true }, 'reports.controllers': { view: 'yes', edit: true },
      bogus: { view: true }, oms: 'all', dashboard: { view: true, create: false },
    });
    assert.deepEqual(m, {
      dashboard: { view: true, create: false },
      'scada.ground_monitoring': { view: true },
      'reports.controllers': { edit: true },
      scada: { view: true },
    });
    assert.deepEqual(sanitizeRoleMatrix(null), {});
    assert.deepEqual(sanitizeRoleMatrix(['view']), {});
  });

  test('storage: no "." in stored keys (MongoDB < 5.0), and the round trip is lossless', () => {
    const m = sanitizeRoleMatrix({ ...GROUND_ONLY, reports: { view: true, create: true } });
    const stored = roleMatrixToStored(m);
    assert.ok(Object.keys(stored).every((k) => !k.includes('.')), JSON.stringify(Object.keys(stored)));
    assert.ok('scada:ground_monitoring' in stored);
    assert.deepEqual(roleMatrixFromStored(stored), m);
    assert.deepEqual(roleMatrixFromStored(m), m, 'dotted (legacy API) keys are read too');
  });

  test('custom role: every module row decides (unset = off); pages without a row (console) stay', () => {
    const user = { role: 'ows', permissions: ['dashboard', 'devices', 'scada', 'oms', 'console'], subpagePermissions: defaultSubpagesForRole('ows'), subpagePermissionsExplicit: true };
    const next = applyRoleMatrix(user, sanitizeRoleMatrix({ dashboard: { view: true }, 'scada.ground_monitoring': { view: true } }), 'off');
    assert.deepEqual(next.pages, ['dashboard', 'scada', 'console']);
    assert.deepEqual(next.subpages, ['scada.ground_monitoring']);
    const after = { ...user, permissions: next.pages, subpagePermissions: next.subpages, subpagePermissionsExplicit: true };
    assert.equal(can(after, 'scada.ground_monitoring'), true);
    for (const k of ['scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'reports.controllers']) assert.equal(can(after, k), false, k);
  });

  test('a page the role newly opens gets the role preset for its other tabs; a page it closes loses its modules', () => {
    const user = { role: 'operator', permissions: ['dashboard', 'reports'], subpagePermissions: defaultSubpagesForRole('operator'), subpagePermissionsExplicit: true };
    const next = applyRoleMatrix(user, sanitizeRoleMatrix({ devices: { view: true }, 'reports.controllers': { view: true } }), 'off');
    assert.deepEqual(next.pages, ['devices', 'reports']);
    assert.ok(['devices.lorawan', 'devices.wifi', 'devices.gsm', 'devices.bluetooth', 'devices.esp32'].every((k) => next.subpages.includes(k)), 'device tabs from the preset');
    assert.ok(next.subpages.includes('reports.controllers') && next.subpages.includes('reports.pump'));
    assert.ok(!next.subpages.some((k) => k.startsWith('scada.')));
  });

  test('built-in role: unset module rows keep each user\'s access; set rows decide', () => {
    const user = { role: 'ews', permissions: ['dashboard', 'scada'], subpagePermissions: ['scada.controllers', 'scada.provisioning'], subpagePermissionsExplicit: true };
    const seeded = sanitizeRoleMatrix({ dashboard: { view: true }, scada: { view: true } });
    assert.deepEqual(applyRoleMatrix(user, seeded, 'keep').subpages, ['scada.controllers', 'scada.provisioning']);
    const set = sanitizeRoleMatrix({ dashboard: { view: true }, scada: { view: true }, 'scada.provisioning': { view: false }, 'scada.hierarchy': { view: true } });
    assert.deepEqual(applyRoleMatrix(user, set, 'keep').subpages, ['scada.controllers', 'scada.hierarchy']);
    // Legacy documents keep their per-page fallback for the rows a built-in role leaves unset.
    const legacy = { role: 'ews', permissions: ['dashboard', 'scada'] };
    assert.deepEqual(applyRoleMatrix(legacy, seeded, 'keep').subpages, ['scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'scada.ground_monitoring']);
  });
});

// ─── API: custom roles end to end ──────────────────────────────────────────────

describe('custom roles: create, assign, enforce, update, audit', () => {
  let member: any;
  let overridden: any;

  test('create a role with only Ground Monitoring: stored sanitised, audited with after', async () => {
    const r = await call('POST', '/api/roles', admin, { name: 'Ground Watch', description: 'Groundwater only', permissions: { ...GROUND_ONLY, junk: { view: true } } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(r.json.role.slug, 'ground_watch');
    assert.equal(r.json.role.isSystem, false);
    assert.equal(r.json.role.permissions['scada.ground_monitoring'].view, true);
    assert.equal(r.json.role.permissions.scada.view, true, 'the module turned its SCADA row on');
    assert.equal(r.json.role.permissions['scada.controllers'].view, false);
    assert.ok(!('junk' in r.json.role.permissions));
    const stored = roleDoc('ground_watch');
    assert.ok(Object.keys(stored.permissions).every((k: string) => !k.includes('.')), 'stored without dotted keys');

    const log = lastLog('CREATE_ROLE');
    assert.ok(log, 'CREATE_ROLE audited');
    assert.equal(log.target, 'Ground Watch');
    assert.equal(log.before, undefined);
    assert.ok(log.after.grants.includes('scada.ground_monitoring: view'));
    assert.ok(!log.after.grants.some((g: string) => g.startsWith('scada.controllers')));
    assert.deepEqual(log.details.viewGranted, ['dashboard', 'scada', 'scada.ground_monitoring']);
  });

  test('role names that collide with a built-in role, or a non-admin caller, are refused', async () => {
    assert.equal((await call('POST', '/api/roles', admin, { name: 'Operator', permissions: {} })).status, 409);
    assert.equal((await call('POST', '/api/roles', admin, { name: 'ground watch', permissions: {} })).status, 409, 'same slug');
    const op = await mkUser('operator');
    assert.equal((await call('POST', '/api/roles', op, { name: 'Sneaky', permissions: {} })).status, 403);
    assert.equal((await call('PATCH', '/api/admin/users/x/custom-role', op, { customRole: 'ground_watch' })).status, 403);
  });

  test('assigning the role: pages and modules follow the matrix; the base role is kept; audited before / after', async () => {
    member = await mkUser('ows');
    const r = await call('PATCH', `/api/admin/users/${member._id}/custom-role`, admin, { customRole: 'ground_watch' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const u = userDoc(member._id);
    assert.equal(u.role, 'ows', 'base role unchanged (still decides what the user may do)');
    assert.equal(u.customRole, 'ground_watch');
    assert.equal(u.permissionsOverride, false);
    assert.deepEqual(u.permissions, ['dashboard', 'scada', 'console'], 'console has no matrix row and stays');
    assert.deepEqual(u.subpagePermissions, ['scada.ground_monitoring']);

    const me = await call('GET', '/api/auth/me', member);
    assert.equal(me.json.user.customRole, 'ground_watch');
    assert.deepEqual(me.json.user.subpagePermissions, ['scada.ground_monitoring']);
    assert.equal(can(me.json.user, 'scada.ground_monitoring'), true, 'Ground Monitoring screen');

    const log = lastLog('UPDATE_USER_CUSTOM_ROLE');
    assert.equal(log.targetId, String(member._id));
    assert.equal(log.before.customRole, null);
    assert.equal(log.after.customRole, 'ground_watch');
    assert.ok(log.before.subpagePermissions.includes('scada.controllers'));
    assert.deepEqual(log.after.subpagePermissions, ['scada.ground_monitoring']);
    assert.ok(log.details.modulesRevoked.includes('scada.controllers'));
    assert.equal(log.details.customRoleAfter, 'ground_watch');
  });

  test('modules the role leaves off are refused with 403 MODULE_FORBIDDEN', async () => {
    assertModuleForbidden(await call('GET', '/api/controllers/catalog', member), 'scada.controllers', '4G Controllers');
    assertModuleForbidden(await call('GET', '/api/controllers', member), 'scada.controllers', 'controller list');
    assertModuleForbidden(await call('GET', '/api/hierarchy/tree', member), 'scada.hierarchy', 'Projects & Sites');
    assertModuleForbidden(await call('GET', '/api/provisioning-tokens', member), 'scada.provisioning', 'Fleet Provisioning');
    assertModuleForbidden(await call('GET', '/api/reports/controllers/telemetry', member), 'reports.controllers', '4G Controller Reports');
  });

  test('a per-user edit is an override: later role changes leave that user alone', async () => {
    overridden = await mkUser('ows');
    await call('PATCH', `/api/admin/users/${overridden._id}/custom-role`, admin, { customRole: 'ground_watch' });
    const r = await call('PATCH', `/api/admin/users/${overridden._id}/permissions`, admin, {
      permissions: ['dashboard', 'scada'], subpagePermissions: ['scada.ground_monitoring', 'scada.hierarchy'],
    });
    assert.equal(r.status, 200);
    assert.equal(userDoc(overridden._id).permissionsOverride, true);
    assert.equal(lastLog('UPDATE_USER_PERMISSIONS').after.permissionsOverride, true);
  });

  test('updating the role reaches its members (API opens / closes at once) and is audited before / after', async () => {
    const r = await call('PATCH', '/api/roles/ground_watch', admin, {
      permissions: { ...GROUND_ONLY, 'scada.controllers': { view: true }, 'scada.ground_monitoring': { view: false } },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.usersSynced, 1, 'the member; not the overridden user');

    assert.deepEqual(userDoc(member._id).subpagePermissions, ['scada.controllers']);
    assert.equal((await call('GET', '/api/controllers/catalog', member)).status, 200, '4G Controllers now open');
    assertModuleForbidden(await call('GET', '/api/provisioning-tokens', member), 'scada.provisioning', 'still off');
    assert.equal(can(userDoc(member._id), 'scada.ground_monitoring'), false, 'Ground Monitoring now off');
    assert.deepEqual(userDoc(overridden._id).subpagePermissions, ['scada.hierarchy', 'scada.ground_monitoring'], 'override untouched (catalogue order)');

    const log = lastLog('UPDATE_ROLE');
    assert.ok(log.before.grants.includes('scada.ground_monitoring: view'));
    assert.ok(!log.before.grants.some((g: string) => g.startsWith('scada.controllers: view')));
    assert.ok(log.after.grants.includes('scada.controllers: view'));
    assert.ok(!log.after.grants.some((g: string) => g.startsWith('scada.ground_monitoring: view')));
    assert.deepEqual(log.details.viewGranted, ['scada.controllers']);
    assert.deepEqual(log.details.viewRevoked, ['scada.ground_monitoring']);
    assert.equal(log.details.usersSynced, 1);
    assert.deepEqual(log.details.syncedUserIds, [String(member._id)]);
  });

  test('a name / description-only update leaves members alone', async () => {
    userDoc(member._id).subpagePermissions = ['scada.controllers', 'scada.hierarchy'];   // drift on purpose
    const r = await call('PATCH', '/api/roles/ground_watch', admin, { description: 'Groundwater and controllers' });
    assert.equal(r.status, 200);
    assert.equal(r.json.usersSynced, 0);
    assert.deepEqual(userDoc(member._id).subpagePermissions, ['scada.controllers', 'scada.hierarchy']);
    userDoc(member._id).subpagePermissions = ['scada.controllers'];
  });

  test('re-applying the role drops a per-user override', async () => {
    const r = await call('PATCH', `/api/admin/users/${overridden._id}/custom-role`, admin, { customRole: 'ground_watch' });
    assert.equal(r.status, 200);
    const u = userDoc(overridden._id);
    assert.equal(u.permissionsOverride, false);
    assert.deepEqual(u.subpagePermissions, ['scada.controllers']);
  });

  test('changing the base role with a reset keeps following the custom role', async () => {
    const r = await call('PATCH', `/api/admin/users/${member._id}/role`, admin, { role: 'supervisor', resetPermissions: true });
    assert.equal(r.status, 200);
    const u = userDoc(member._id);
    assert.equal(u.role, 'supervisor');
    assert.equal(u.customRole, 'ground_watch');
    assert.deepEqual(u.subpagePermissions, ['scada.controllers'], 'custom role matrix, not the supervisor preset');
  });

  test('renaming moves the members; the members count; delete is refused while it has members', async () => {
    const r = await call('PATCH', '/api/roles/ground_watch', admin, { name: 'Field Watch' });
    assert.equal(r.status, 200);
    assert.equal(r.json.role.slug, 'field_watch');
    assert.equal(userDoc(member._id).customRole, 'field_watch');
    assert.equal(lastLog('UPDATE_ROLE').details.renamedFrom, 'ground_watch');

    const list = await call('GET', '/api/roles', admin);
    const listed = list.json.roles.find((x: any) => x.slug === 'field_watch');
    assert.equal(listed.memberCount, 2);
    assert.equal(listed.permissions['scada.controllers'].view, true, 'API form (dotted keys)');

    assert.equal((await call('DELETE', '/api/roles/field_watch', admin)).status, 409);
  });

  test('removing the custom role returns the user to the base role preset; then the role can be deleted', async () => {
    for (const u of [member, overridden]) {
      const r = await call('PATCH', `/api/admin/users/${u._id}/custom-role`, admin, { customRole: null });
      assert.equal(r.status, 200);
    }
    const u = userDoc(member._id);
    assert.equal(u.customRole, null);
    assert.deepEqual(u.permissions, [...ROLE_DEFAULT_PERMISSIONS.supervisor]);
    assert.deepEqual(u.subpagePermissions, defaultSubpagesForRole('supervisor'));
    assert.equal(lastLog('UPDATE_USER_CUSTOM_ROLE').details.customRoleBefore, 'field_watch');

    const del = await call('DELETE', '/api/roles/field_watch', admin);
    assert.equal(del.status, 200);
    assert.equal(lastLog('DELETE_ROLE').before.slug, 'field_watch');
  });

  test('bad requests: unknown or built-in role, wrong type, the super admin account', async () => {
    const u = await mkUser('ows');
    assert.equal((await call('PATCH', `/api/admin/users/${u._id}/custom-role`, admin, { customRole: 'nope' })).status, 404);
    assert.equal((await call('PATCH', `/api/admin/users/${u._id}/custom-role`, admin, { customRole: 'ews' })).status, 404, 'built-in roles are assigned as the base role');
    assert.equal((await call('PATCH', `/api/admin/users/${u._id}/custom-role`, admin, { customRole: 7 })).status, 400);
    const sa = await mkUser('super_admin', { email: ADMIN_EMAIL_CONST });
    const superAdmin = await mkUser('super_admin');
    assert.equal((await call('PATCH', `/api/admin/users/${sa._id}/custom-role`, superAdmin, { customRole: null })).status, 403);
  });
});

// ─── Built-in roles ────────────────────────────────────────────────────────────

describe('built-in roles: module rows apply to members without a custom role or override', () => {
  test('setting a module row on a built-in role reaches its plain members only; unset rows and console stay', async () => {
    const plain = await mkUser('ews', { permissions: ['dashboard', 'devices', 'scada', 'console'] });
    const legacy = await mkUser('ews', { permissions: ['dashboard', 'scada'], subpagePermissions: [], subpagePermissionsExplicit: false });
    const handEdited = await mkUser('ews', { permissionsOverride: true, subpagePermissions: ['scada.controllers'] });
    await call('POST', '/api/roles', admin, { name: 'Pump Crew', permissions: { dashboard: { view: true }, 'scada.controllers': { view: true } } });
    const crew = await mkUser('ews');
    await call('PATCH', `/api/admin/users/${crew._id}/custom-role`, admin, { customRole: 'pump_crew' });
    const crewBefore = [...userDoc(crew._id).subpagePermissions];

    const ews = roleMatrixFromStored(roleDoc('ews').permissions);
    const r = await call('PATCH', '/api/roles/ews', admin, { permissions: { ...ews, 'scada.hierarchy': { view: true } } });
    assert.equal(r.status, 200, JSON.stringify(r.json));

    const p = userDoc(plain._id);
    assert.ok(p.permissions.includes('console'), 'console has no row: kept');
    assert.ok(p.subpagePermissions.includes('scada.hierarchy'), 'row set on the role');
    assert.ok(p.subpagePermissions.includes('scada.controllers') && p.subpagePermissions.includes('scada.ground_monitoring'), 'unset rows: kept');
    assert.ok(!p.subpagePermissions.includes('scada.provisioning'));
    const l = userDoc(legacy._id);
    assert.equal(l.subpagePermissionsExplicit, true);
    for (const k of ['scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'scada.ground_monitoring']) assert.ok(l.subpagePermissions.includes(k), `legacy keeps ${k}`);
    assert.deepEqual(userDoc(handEdited._id).subpagePermissions, ['scada.controllers'], 'override untouched');
    assert.deepEqual(userDoc(crew._id).subpagePermissions, crewBefore, 'custom-role member untouched');
    assert.ok(r.json.usersSynced >= 2);
    assert.equal(roleDoc('ews').permissions['scada:hierarchy'].view, true);
  });
});

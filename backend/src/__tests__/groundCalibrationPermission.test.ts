/**
 * Ground Monitoring Calibration permission (module scada.ground_calibration, Admin Panel):
 *  - defaults: admins always; engineer and operator on, every other role off; accounts saved before the
 *    module existed follow those defaults until an admin saves them, then the saved ON / OFF is obeyed;
 *  - granting it per user (Edit User › Permissions) lets ANY role (e.g. ows) run Save, Air Calibration,
 *    Reset to Factory and the calibration commands on the sites they can access, still 404 on the others
 *    and still no site edit / delete; revoking it (ows, operator, engineer) gives 403 on all of them at once;
 *  - granting / revoking through a custom role reaches its members;
 *  - every grant / revoke is audited (UPDATE_USER_PERMISSIONS modulesGranted / modulesRevoked,
 *    UPDATE_ROLE viewGranted / viewRevoked).
 * In-memory models, real routers over HTTP; no database or broker.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';

process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(64).toString('hex');

import adminRoutes from '../routes/adminRoutes';
import roleRoutes from '../routes/roleRoutes';
import groundMonitoringRoutes from '../routes/groundMonitoringRoutes';
import groundCalibrationRoutes from '../routes/groundCalibrationRoutes';
import { setGroundMonitoringService } from '../controllers/groundMonitoringController';
import { DEFAULT_GROUND_TOPIC_PREFIX, GroundMonitoringService } from '../services/groundMonitoringMqttService';
import { canCalibrateWithContext, GROUND_CALIBRATION_FORBIDDEN_MESSAGE } from '../services/groundSiteAccess';
import { ROLE_DEFAULT_PERMISSIONS, User } from '../models/User';
import { DEFAULT_ROLES, Role } from '../models/Role';
import { SUBPAGE_CATALOGUE_VERSION, defaultSubpagesForRole, effectiveSubpages } from '../models/modulePermissions';
import { ActivityLog } from '../models/ActivityLog';
import { SystemConfig } from '../models/SystemConfig';
import { GroundSite } from '../models/GroundSite';
import { GroundSensorCalibration } from '../models/GroundSensorCalibration';
import { signAccessToken } from '../utils/tokens';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const P = DEFAULT_GROUND_TOPIC_PREFIX;
const SITE = `${P}/perm-a`;          // shared with every test user
const OTHER = `${P}/perm-b`;         // shared with nobody
const CAL = 'scada.ground_calibration';

const users = memoryCollection();
const roles = memoryCollection([['slug']]);
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const groundSites = memoryCollection([['siteTopic']]);
const calibrations = memoryCollection([['owner', 'siteTopic']]);
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let base = '';
let admin: any, siteOwner: any;

const withDocMethods = (doc: any) => {
  const methods = { save: async () => doc, markModified: () => undefined, toObject: () => JSON.parse(JSON.stringify(doc)) };
  for (const [k, fn] of Object.entries(methods)) Object.defineProperty(doc, k, { value: fn, enumerable: false, configurable: true });
  return doc;
};
const rawRoleCreate = roles.stubs.create;
roles.stubs.create = async (input: any) => withDocMethods(await rawRoleCreate(input));

/** A user with the SCADA page; `extra` overrides the lists (default: the role preset, saved today). */
async function mkUser(role: string, extra: Record<string, unknown> = {}) {
  const pages = [...new Set([...((ROLE_DEFAULT_PERMISSIONS as any)[role] ?? ['dashboard']), 'scada'])];
  const doc = await seed(users, {
    name: `${role} ${crypto.randomBytes(2).toString('hex')}`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role,
    isActive: true, authProvider: 'google', permissions: pages, subpagePermissions: defaultSubpagesForRole(role),
    subpagePermissionsExplicit: true, subpagePermissionsVersion: SUBPAGE_CATALOGUE_VERSION, customRole: null, permissionsOverride: false, ...extra,
  });
  Object.assign(doc, { save: async () => doc });
  groundSites.docs.find((s) => s.siteTopic === SITE).allowedUsers.push(doc._id);
  return doc;
}

async function call(method: string, path: string, user?: any, body?: unknown) {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) h.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
const calUrl = (site: string, suffix = '') => `/api/ground-monitoring/calibration/${encodeURIComponent(site)}${suffix}`;
const userDoc = (id: unknown) => users.docs.find((u) => String(u._id) === String(id));
const siteIdOf = (topic: string) => String(groundSites.docs.find((s) => s.siteTopic === topic)._id);
const lastLog = (action: string) => logs.docs.filter((l) => l.action === action).at(-1);

/** Status of every calibration endpoint for `user` on `site`. Commands reach the (absent) broker only past role and scope: 503. */
async function calibrationStatuses(user: any, site = SITE) {
  return {
    canEdit: (await call('GET', calUrl(site), user)).json?.canEdit,
    save: (await call('PUT', calUrl(site), user, { wireLengthM: 45, casingHeightM: 0.5 })).status,
    air: (await call('POST', calUrl(site, '/air-calibration'), user, { airZeroVoltageV: 0.81, levelStatus: 'ok' })).status,
    reset: (await call('POST', calUrl(site, '/restore-factory'), user, {})).status,
    commands: await Promise.all(['AIR_CAL', 'WIRE', 'CASING', 'CORRECTION', 'DENSITY'].map(async (command) => {
      const value = { AIR_CAL: 0.81, WIRE: 45, CASING: 0.5, CORRECTION: 0.1, DENSITY: 1000 }[command];
      return (await call('POST', '/api/ground-monitoring/command', user, { topic: site, command, value })).status;
    })),
  };
}
const ALLOWED = { canEdit: true, save: 200, air: 200, reset: 200, commands: [503, 503, 503, 503, 503] };
const FORBIDDEN = { canEdit: false, save: 403, air: 403, reset: 403, commands: [403, 403, 403, 403, 403] };

/** Edit User › Permissions: the user's current effective lists with the calibration module on or off. */
async function setCalibration(user: any, on: boolean) {
  const u = userDoc(user._id);
  const subpages = effectiveSubpages(u).filter((k) => k !== CAL).concat(on ? [CAL] : []);
  const r = await call('PATCH', `/api/admin/users/${user._id}/permissions`, admin, { permissions: u.permissions, subpagePermissions: subpages });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return lastLog('UPDATE_USER_PERMISSIONS');
}

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {};
  restores.push(
    installStubs(User, users), installStubs(Role, roles), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs),
    installStubs(GroundSite, groundSites), installStubs(GroundSensorCalibration, calibrations),
  );
  const svc = new GroundMonitoringService({} as NodeJS.ProcessEnv, (() => { throw new Error('no broker'); }) as any);
  svc.start({ emit: () => undefined, persist: async () => undefined, now: () => Date.now() });
  setGroundMonitoringService(svc);

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
  app.use('/api/roles', roleRoutes);
  app.use('/api/ground-monitoring/calibration', groundCalibrationRoutes);
  app.use('/api/ground-monitoring', groundMonitoringRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  const adminDoc = await seed(users, {
    name: 'Admin', email: `admin-${crypto.randomBytes(3).toString('hex')}@example.com`, role: 'admin', isActive: true, authProvider: 'google',
    permissions: [...(ROLE_DEFAULT_PERMISSIONS as any).admin], subpagePermissions: defaultSubpagesForRole('admin'), subpagePermissionsExplicit: true,
    subpagePermissionsVersion: SUBPAGE_CATALOGUE_VERSION, customRole: null, permissionsOverride: false,
  });
  admin = Object.assign(adminDoc, { save: async () => adminDoc });
  siteOwner = admin;
  await seed(groundSites, { siteTopic: SITE, siteId: 'perm-a', owner: siteOwner._id, allowedUsers: [], enabled: true });
  await seed(groundSites, { siteTopic: OTHER, siteId: 'perm-b', owner: siteOwner._id, allowedUsers: [], enabled: true });
  for (const def of DEFAULT_ROLES) await Role.create({ ...def });
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.reverse().forEach((r) => r());
  Object.assign(console, savedConsole);
});

describe('Ground Monitoring Calibration permission (scada.ground_calibration)', () => {
  test('defaults: engineer and operator on, every other role off; admins always (even with the module unticked)', async () => {
    for (const role of ['engineer', 'operator']) assert.deepEqual(await calibrationStatuses(await mkUser(role)), ALLOWED, role);
    for (const role of ['ows', 'ews', 'wua', 'survey', 'supervisor', 'quality_assurance']) {
      assert.deepEqual(await calibrationStatuses(await mkUser(role)), FORBIDDEN, role);
    }
    const r = await call('PUT', calUrl(SITE), await mkUser('ows'), { wireLengthM: 45 });
    assert.equal(r.json.message, GROUND_CALIBRATION_FORBIDDEN_MESSAGE);
    assert.deepEqual(r.json.requiredModules, [CAL]);

    const lockedAdmin = await mkUser('admin', { subpagePermissions: ['scada.ground_monitoring'] });
    assert.deepEqual(await calibrationStatuses(lockedAdmin), ALLOWED, 'admin bypass');
    assert.equal(canCalibrateWithContext({ role: 'super_admin', permissions: [], subpagePermissions: [], subpagePermissionsExplicit: true }, {}), true);
  });

  test('accounts saved before the module existed follow the role default until an admin saves them; then the saved choice is obeyed', async () => {
    const old = { subpagePermissions: ['scada.controllers', 'scada.ground_monitoring'], subpagePermissionsVersion: undefined };
    const oldOperator = await mkUser('operator', old);
    const oldEngineer = await mkUser('engineer', { ...old, subpagePermissionsExplicit: false, subpagePermissions: [] });
    const oldOws = await mkUser('ows', old);
    assert.deepEqual(await calibrationStatuses(oldOperator), ALLOWED, 'operator default on');
    assert.deepEqual(await calibrationStatuses(oldEngineer), ALLOWED, 'legacy engineer default on');
    assert.deepEqual(await calibrationStatuses(oldOws), FORBIDDEN, 'ows default off');

    await setCalibration(oldOperator, false);
    assert.equal(userDoc(oldOperator._id).subpagePermissionsVersion, SUBPAGE_CATALOGUE_VERSION);
    assert.deepEqual(await calibrationStatuses(oldOperator), FORBIDDEN, 'explicit OFF obeyed');
    await setCalibration(oldOws, true);
    assert.deepEqual(await calibrationStatuses(oldOws), ALLOWED, 'explicit ON obeyed');
  });

  test('granted to an ows user: Save, Air Calibration, Reset and every command on their site; 404 elsewhere; no site edit / delete; audited', async () => {
    const ows = await mkUser('ows');
    assert.deepEqual(await calibrationStatuses(ows), FORBIDDEN);
    const log = await setCalibration(ows, true);
    assert.ok(log.details.modulesGranted.includes(CAL), 'grant audited');
    assert.deepEqual(log.details.modulesRevoked, []);
    assert.equal(String(log.user), String(admin._id));
    assert.ok(log.after.subpagePermissions.includes(CAL));

    assert.deepEqual(await calibrationStatuses(ows), ALLOWED);
    const doc = calibrations.docs.find((d) => d.siteTopic === SITE);
    assert.ok(doc.history.some((h: any) => String(h.by) === String(ows._id)), 'calibration attributed to the ows user');
    assert.ok(logs.docs.some((l) => l.action === 'GROUND_AIR_CALIBRATION' && String(l.user) === String(ows._id)), 'calibration audited');

    // The permission never widens visibility ...
    const elsewhere = await calibrationStatuses(ows, OTHER);
    assert.deepEqual({ ...elsewhere, canEdit: undefined }, { canEdit: undefined, save: 404, air: 404, reset: 404, commands: [404, 404, 404, 404, 404] });
    assert.equal(calibrations.docs.some((d) => d.siteTopic === OTHER), false);
    // ... and never grants site management.
    const siteBefore = JSON.stringify(groundSites.docs.find((s) => s.siteTopic === SITE));
    assert.equal((await call('PATCH', `/api/ground-monitoring/sites/${siteIdOf(SITE)}`, ows, { displayName: 'mine' })).status, 403);
    assert.equal((await call('DELETE', `/api/ground-monitoring/sites/${siteIdOf(SITE)}`, ows)).status, 403);
    assert.equal((await call('PUT', `/api/admin/ground-sites/${siteIdOf(SITE)}/access`, ows, { allowedUsers: [String(ows._id)] })).status, 403);
    assert.equal(JSON.stringify(groundSites.docs.find((s) => s.siteTopic === SITE)), siteBefore);
  });

  test('revoked from ows, operator and engineer: 403 on every calibration and command endpoint at once; viewing still works; audited', async () => {
    const ows = await mkUser('ows');
    await setCalibration(ows, true);
    for (const user of [ows, await mkUser('operator'), await mkUser('engineer')]) {
      assert.deepEqual(await calibrationStatuses(user), ALLOWED, `${user.role} before`);
      const log = await setCalibration(user, false);
      assert.deepEqual(log.details.modulesRevoked, [CAL], `${user.role}: revoke audited`);
      assert.deepEqual(await calibrationStatuses(user), FORBIDDEN, `${user.role} after`);
      assert.equal((await call('GET', calUrl(SITE), user)).status, 200, 'still views the calibration');
      assert.equal((await call('GET', `/api/ground-monitoring/status?topic=${encodeURIComponent(SITE)}`, user)).status, 200, 'still views live data');
    }
    assert.ok(logs.docs.some((l) => l.action === 'GROUND_CALIBRATION_DENIED' && l.details?.reason === 'calibration_not_permitted'));
    assert.ok(logs.docs.some((l) => l.action === 'GROUND_COMMAND_DENIED' && l.details?.reason === 'calibration_not_permitted'));
  });

  test('custom role: granting and revoking Ground Monitoring Calibration reaches its members; audited', async () => {
    const matrix = (cal: boolean) => ({ dashboard: { view: true }, scada: { view: true }, 'scada.ground_monitoring': { view: true }, [CAL]: { view: cal } });
    const created = await call('POST', '/api/roles', admin, { name: 'Well Calibrators', permissions: matrix(true) });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const slug = created.json.role.slug;
    const stored = roles.docs.find((r) => r.slug === slug).permissions;
    assert.deepEqual(stored['scada:ground_calibration'], { view: true }, "stored without '.' in the key");

    const ews = await mkUser('ews');
    const survey = await mkUser('survey');
    assert.deepEqual(await calibrationStatuses(ews), FORBIDDEN);
    for (const u of [ews, survey]) assert.equal((await call('PATCH', `/api/admin/users/${u._id}/custom-role`, admin, { customRole: slug })).status, 200);
    assert.deepEqual(await calibrationStatuses(ews), ALLOWED, 'granted through the role');
    assert.deepEqual(await calibrationStatuses(survey), ALLOWED);

    const off = await call('PATCH', `/api/roles/${slug}`, admin, { permissions: matrix(false) });
    assert.equal(off.status, 200);
    assert.equal(off.json.usersSynced, 2);
    assert.deepEqual(lastLog('UPDATE_ROLE').details.viewRevoked, [CAL]);
    assert.deepEqual(await calibrationStatuses(ews), FORBIDDEN, 'revoked through the role');
    assert.deepEqual(await calibrationStatuses(survey), FORBIDDEN);

    await call('PATCH', `/api/roles/${slug}`, admin, { permissions: matrix(true) });
    assert.deepEqual(lastLog('UPDATE_ROLE').details.viewGranted, [CAL]);
    assert.deepEqual(await calibrationStatuses(ews), ALLOWED, 'granted again');
    assert.equal(userDoc(ews._id).subpagePermissionsVersion, SUBPAGE_CATALOGUE_VERSION);
  });

  test('the permission also needs the SCADA page and the Ground Monitoring module', () => {
    const base = { role: 'ows', permissions: ['dashboard', 'scada'], subpagePermissions: ['scada.ground_monitoring', CAL], subpagePermissionsExplicit: true, subpagePermissionsVersion: SUBPAGE_CATALOGUE_VERSION };
    assert.equal(canCalibrateWithContext(base, {}), true);
    assert.equal(canCalibrateWithContext({ ...base, permissions: ['dashboard', 'devices'] }, {}), false, 'no SCADA page');
    assert.equal(canCalibrateWithContext({ ...base, subpagePermissions: [CAL] }, {}), false, 'no Ground Monitoring');
    assert.equal(canCalibrateWithContext({ ...base, isActive: false } as any, {}), false, 'inactive');
  });
});

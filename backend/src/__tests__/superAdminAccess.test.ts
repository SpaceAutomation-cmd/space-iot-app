/**
 * super_admin can do everything admin can.
 * Regression: a super_admin clicking Create Role got 403 "This action requires one of the following
 * roles: admin", because routes/roleRoutes.ts used authorize('admin') and authorize() compared roles
 * strictly. Same for teams and the activity log, and for the ticket workflow (canActAtStage).
 *   - authorize(): a route that allows 'admin' also allows 'super_admin' (no other role is implied);
 *   - every authorize() call in routes/ that lists 'admin' also lists 'super_admin' explicitly;
 *   - API: super_admin creates / updates / deletes custom roles, creates a team and reads the activity
 *     log; admin still can; operator still cannot;
 *   - tickets: super_admin may advance / reject at every stage admin may.
 * In-memory models; no database.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import fs from 'fs';
import path from 'path';
import express from 'express';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');

import roleRoutes from '../routes/roleRoutes';
import teamRoutes from '../routes/teamRoutes';
import activityLogRoutes from '../routes/activityLogRoutes';
import { authorize, roleAllowed, withSuperAdmin } from '../middleware/authorize';
import { canActAtStage } from '../controllers/ticketController';
import { User } from '../models/User';
import { Role } from '../models/Role';
import { Team } from '../models/Team';
import { ActivityLog } from '../models/ActivityLog';
import { signAccessToken } from '../utils/tokens';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const users = memoryCollection();
const roles = memoryCollection([['slug']]);
const teams = memoryCollection();
const logs = memoryCollection();
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, error: console.error };
let server: http.Server;
let base = '';
let superAdmin: any;
let admin: any;
let operator: any;

// Mongoose-document methods the controllers call on memory documents.
const define = (doc: any, methods: Record<string, unknown>) => {
  for (const [k, fn] of Object.entries(methods)) Object.defineProperty(doc, k, { value: fn, enumerable: false, configurable: true });
  return doc;
};
const rawRoleCreate = roles.stubs.create;
roles.stubs.create = async (input: any) => {
  const doc = await rawRoleCreate(input);
  return define(doc, { save: async () => doc, markModified: () => undefined, toObject: () => JSON.parse(JSON.stringify(doc)) });
};
const rawTeamCreate = teams.stubs.create;
teams.stubs.create = async (input: any) => {
  const doc = await rawTeamCreate(input);
  return define(doc, { populate: async () => doc });
};
teams.stubs.findOne = async () => null;   // createTeam's case-insensitive name check ($regex)
const rawLogFind = logs.stubs.find;
logs.stubs.find = (filter: any) => Object.assign(rawLogFind(filter), { skip() { return this; } });

const mkUser = async (role: string, extra: Record<string, unknown> = {}) => {
  const doc = await seed(users, {
    name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google',
    permissions: ['dashboard'], subpagePermissions: [], subpagePermissionsExplicit: true, ...extra,
  });
  return Object.assign(doc, { save: async () => doc });
};

async function call(method: string, p: string, user?: any, body?: unknown) {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) h.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${p}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

/** Run an authorize() middleware against a fake request. */
function runAuthorize(mw: ReturnType<typeof authorize>, user: any) {
  let status = 200;
  let body: any;
  let passed = false;
  const res: any = { status(c: number) { status = c; return res; }, json(b: unknown) { body = b; return res; } };
  mw({ user } as any, res, () => { passed = true; });
  return { passed, status, body };
}

before(async () => {
  console.log = () => undefined;
  console.error = (...a: unknown[]) => { if (process.env.DEBUG_SUPER) savedConsole.error(...a); };
  restores.push(installStubs(User, users), installStubs(Role, roles), installStubs(Team, teams), installStubs(ActivityLog, logs));
  const app = express();
  app.use(express.json());
  app.use('/api/roles', roleRoutes);
  app.use('/api/teams', teamRoutes);
  app.use('/api/activity-logs', activityLogRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  superAdmin = await mkUser('super_admin');
  admin = await mkUser('admin');
  operator = await mkUser('operator');
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.forEach((r) => r());
  console.log = savedConsole.log;
  console.error = savedConsole.error;
});

describe('authorize(): super_admin passes wherever admin does', () => {
  test("authorize('admin') lets admin and super_admin through, refuses others without naming roles (L-03)", () => {
    const mw = authorize('admin');
    assert.equal(runAuthorize(mw, { role: 'super_admin', isActive: true }).passed, true);
    assert.equal(runAuthorize(mw, { role: 'admin', isActive: true }).passed, true);
    const refused = runAuthorize(mw, { role: 'operator', isActive: true });
    assert.equal(refused.passed, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'FORBIDDEN');
    assert.equal(refused.body.message, 'You do not have permission to perform this action');
    assert.equal(refused.body.requiredRoles, undefined, 'the RBAC layout is not disclosed');
    assert.equal(refused.body.currentRole, undefined);
  });

  test('no other implication: admin is not super_admin, super_admin is not engineer; disabled accounts stay refused', () => {
    assert.equal(runAuthorize(authorize('super_admin'), { role: 'admin', isActive: true }).passed, false);
    assert.equal(runAuthorize(authorize('engineer'), { role: 'super_admin', isActive: true }).passed, false);
    const disabled = runAuthorize(authorize('admin'), { role: 'super_admin', isActive: false });
    assert.equal(disabled.passed, false);
    assert.equal(disabled.body.code, 'ACCOUNT_DISABLED');
    assert.equal(runAuthorize(authorize('admin'), undefined).status, 401);
  });

  test('withSuperAdmin / roleAllowed', () => {
    assert.deepEqual(withSuperAdmin(['admin']), ['admin', 'super_admin']);
    assert.deepEqual(withSuperAdmin(['admin', 'super_admin']), ['admin', 'super_admin']);
    assert.deepEqual(withSuperAdmin(['supervisor']), ['supervisor']);
    assert.equal(roleAllowed('super_admin', ['admin', 'billing']), true);
    assert.equal(roleAllowed('super_admin', []), false);
    assert.equal(roleAllowed(undefined, ['admin']), false);
  });

  test("every authorize() in routes/ that lists 'admin' lists 'super_admin' too", () => {
    const dir = path.join(__dirname, '..', 'routes');
    const calls: string[] = [];
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const m of src.matchAll(/\bauthorize\(([^)]*)\)/g)) {
        calls.push(`${f}: authorize(${m[1]})`);
        const listed = [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
        assert.ok(listed.length > 0, `${f}: authorize() needs roles`);
        if (listed.includes('admin')) assert.ok(listed.includes('super_admin'), `${f}: authorize(${m[1]}) leaves out super_admin`);
      }
    }
    assert.ok(calls.length >= 10, `found the authorize() calls: ${calls.length}`);
  });
});

describe('API: super_admin manages roles, teams and reads the activity log', () => {
  test('super_admin creates, updates and deletes a custom role (no 403)', async () => {
    const created = await call('POST', '/api/roles', superAdmin, { name: 'Night Shift', permissions: { dashboard: { view: true }, 'scada.ground_monitoring': { view: true } } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.role.slug, 'night_shift');

    const updated = await call('PATCH', '/api/roles/night_shift', superAdmin, { description: 'Overnight crew', permissions: { dashboard: { view: true }, 'scada.controllers': { view: true } } });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(updated.json.role.permissions['scada.controllers'].view, true);

    const deleted = await call('DELETE', '/api/roles/night_shift', superAdmin);
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
    assert.equal(roles.docs.some((r) => r.slug === 'night_shift'), false);

    const audited = logs.docs.filter((l) => ['CREATE_ROLE', 'UPDATE_ROLE', 'DELETE_ROLE'].includes(l.action));
    assert.deepEqual(audited.map((l) => l.action), ['CREATE_ROLE', 'UPDATE_ROLE', 'DELETE_ROLE']);
    assert.ok(audited.every((l) => l.userRole === 'super_admin' && String(l.user) === String(superAdmin._id)), 'attributed to the super admin');
  });

  test('admin still can; operator still cannot', async () => {
    assert.equal((await call('POST', '/api/roles', admin, { name: 'Day Shift', permissions: {} })).status, 201);
    assert.equal((await call('PATCH', '/api/roles/day_shift', admin, { description: 'x' })).status, 200);
    const refused = await call('POST', '/api/roles', operator, { name: 'Nope', permissions: {} });
    assert.equal(refused.status, 403);
    assert.equal(refused.json.code, 'FORBIDDEN');
    assert.equal(refused.json.requiredRoles, undefined);
    assert.equal((await call('DELETE', '/api/roles/day_shift', operator)).status, 403);
    assert.equal((await call('DELETE', '/api/roles/day_shift', admin)).status, 200);
  });

  test('super_admin creates a team and reads the activity log', async () => {
    const team = await call('POST', '/api/teams', superAdmin, { name: 'Pump Crew' });
    assert.equal(team.status, 201, JSON.stringify(team.json));
    const log = await call('GET', '/api/activity-logs', superAdmin);
    assert.equal(log.status, 200, JSON.stringify(log.json));
    assert.equal(log.json.success, true);
    assert.equal((await call('GET', '/api/activity-logs', operator)).status, 403);
    assert.equal((await call('POST', '/api/teams', operator, { name: 'X' })).status, 403);
  });
});

describe('ticket workflow: super_admin acts wherever admin does', () => {
  const STAGES = ['draft', 'manager', 'executive', 'supervisor', 'billing', 'final_review', 'completed', 'rejected'] as const;
  test('same stages as admin; other roles unchanged', () => {
    for (const s of STAGES) assert.equal(canActAtStage('super_admin', s), canActAtStage('admin', s), s);
    assert.equal(canActAtStage('super_admin', 'draft'), true);
    assert.equal(canActAtStage('super_admin', 'completed'), false);
    assert.equal(canActAtStage('supervisor', 'supervisor'), true);
    assert.equal(canActAtStage('supervisor', 'draft'), false);
  });
});

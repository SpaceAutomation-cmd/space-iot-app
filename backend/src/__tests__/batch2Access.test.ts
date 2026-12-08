/**
 * Batch 2 — backend access control and security (audit P1-2 … P2-9), through the real routers:
 *   - P1-2 ticket IDOR: a ticket outside the caller's visibility is 404 on detail, comments,
 *     documents, notes, advance, reject (and never changed); creator / assignee / visible-stage roles
 *     / admins still reach it;
 *   - P1-3 one stage → role matrix (models/ticketWorkflow.ts) behind canActAtStage and the API;
 *   - P1-4 TTN webhooks: mounted before auth and CORS; missing / wrong secret 401, no secret
 *     configured 503, the right secret accepted without a JWT;
 *   - P1-5 POST /api/devices/register: one route, rate-limited (6th request 429);
 *   - P2-1 POST /api/admin/users with customRoleId applies the custom role's pages and SCADA modules
 *     exactly (same applyRoleMatrix path as Edit User) and audits it;
 *   - P2-2 requirePage: 403 PAGE_FORBIDDEN per API, admin bypass; 4G controllers hidden from
 *     GET /api/network-devices without the 4G Controllers module;
 *   - P2-8 regex characters ("Crew (") in searches and team names, limits clamped;
 *   - P2-9 ticket document URLs: http / https only.
 * In-memory models; no database, no broker.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import mongoose from 'mongoose';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
process.env.MQTT_MODE = 'local';
delete process.env.REGISTER_RATE_LIMIT_MAX;

import adminRoutes from '../routes/adminRoutes';
import activityLogRoutes from '../routes/activityLogRoutes';
import componentRoutes from '../routes/componentRoutes';
import consoleDashboardRoutes from '../routes/consoleDashboardRoutes';
import deviceRoutes, { deviceRegistrationRouter } from '../routes/deviceRoutes';
import manifoldRoutes from '../routes/manifoldRoutes';
import networkDeviceRoutes from '../routes/networkDeviceRoutes';
import teamRoutes from '../routes/teamRoutes';
import ticketRoutes from '../routes/ticketRoutes';
import ttnRoutes from '../routes/ttnRoutes';
import ttnWebhookRoutes, { webhookSecretMatches } from '../routes/ttnWebhookRoutes';
import valveRoutes from '../routes/valveRoutes';
import { API_PAGE_ACCESS, requirePage, userHasPage } from '../middleware/pagePermission';
import { ROLE_DEFAULT_PERMISSIONS, User } from '../models/User';
import { Role, roleMatrixFromStored, roleMatrixToStored } from '../models/Role';
import { Ticket } from '../models/Ticket';
import { Team } from '../models/Team';
import { ActivityLog } from '../models/ActivityLog';
import { NetworkDevice } from '../models/NetworkDevice';
import { TTNApplication } from '../models/TTNApplication';
import { TTNDownlink } from '../models/TTNDownlink';
import { TTNDevice } from '../models/TTNDevice';
import { applyRoleMatrix, canAccessSubpage, defaultSubpagesForRole } from '../models/modulePermissions';
import {
  STAGE_ACTION_ROLES, TICKET_STAGES, canActAtStage, isSafeDocumentUrl, visibleStagesFor,
} from '../models/ticketWorkflow';
import { canActAtStage as controllerCanActAtStage } from '../controllers/ticketController';
import { escapeRegex, pageParams, queryText } from '../utils/queryParams';
import { signAccessToken } from '../utils/tokens';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const RBAC = { adminAccessMode: 'rbac', systemMode: 'team' };

const users = memoryCollection();
const tickets = memoryCollection();
const roles = memoryCollection([['slug']]);
const teams = memoryCollection();
const logs = memoryCollection();
const netDevices = memoryCollection([['controller.controllerId']]);
const ttnApps = memoryCollection([['applicationId']]);
const downlinks = memoryCollection();
const ttnDevices = memoryCollection();
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let base = '';

/** Mongoose-document methods the controllers call on loaded / created documents. */
const withDocMethods = (doc: any) => {
  const methods = { save: async () => doc, populate: async () => doc, markModified: () => undefined };
  for (const [k, fn] of Object.entries(methods)) Object.defineProperty(doc, k, { value: fn, enumerable: false, configurable: true, writable: true });
  return doc;
};
for (const col of [tickets, teams, roles]) {
  const rawCreate = col.stubs.create;
  col.stubs.create = async (input: any) => withDocMethods(await rawCreate(input));
}

const mkUser = async (role: string, extra: Record<string, unknown> = {}) => {
  const doc = await seed(users, {
    name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google',
    ...extra,
  });
  return withDocMethods(doc);
};

async function call(method: string, urlPath: string, user?: any, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (user) h.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${urlPath}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
  return { status: res.status, json };
}

const ticketDoc = (id: unknown) => tickets.docs.find((t) => String(t._id) === String(id));
const newTicket = (extra: Record<string, unknown>) => seed(tickets, {
  ticketNumber: `TKT-${crypto.randomBytes(3).toString('hex')}`, title: 'Ticket', description: 'd', priority: 'medium', category: 'maintenance',
  stage: 'draft', workflowHistory: [], comments: [], documents: [], notes: [], ...extra,
});

let admin: any, creator: any, outsider: any, surveyor: any, assignee: any, watcher: any;

before(async () => {
  console.log = () => undefined;
  console.warn = () => undefined;
  console.error = (...a: unknown[]) => { if (process.env.DEBUG_BATCH2) savedConsole.error(...a); };
  restores.push(
    installStubs(User, users), installStubs(Ticket, tickets), installStubs(Role, roles), installStubs(Team, teams),
    installStubs(ActivityLog, logs), installStubs(NetworkDevice, netDevices), installStubs(TTNApplication, ttnApps),
    installStubs(TTNDownlink, downlinks), installStubs(TTNDevice, ttnDevices),
  );
  // Documents built with `new User()` (createUser) are kept in memory.
  const originalSave = User.prototype.save;
  User.prototype.save = async function save(this: any) {
    if (!users.docs.includes(this)) users.docs.push(this);
    this.isNew = false;
    return this;
  } as any;
  restores.push(() => { User.prototype.save = originalSave; });

  // Mounted as server.ts mounts them: device-facing routes first, then the authenticated routers.
  const app = express();
  app.use('/api/devices/register', deviceRegistrationRouter);
  app.use('/api/ttn/webhook', express.json(), ttnWebhookRoutes);
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
  app.use('/api/devices', deviceRoutes);
  app.use('/api/manifolds', manifoldRoutes);
  app.use('/api/valves', valveRoutes);
  app.use('/api/components', componentRoutes);
  app.use('/api/ttn', ttnRoutes);
  app.use('/api/network-devices', networkDeviceRoutes);
  app.use('/api/tickets', ticketRoutes);
  app.use('/api/teams', teamRoutes);
  app.use('/api/activity-logs', activityLogRoutes);
  app.use('/api/console/dashboards', consoleDashboardRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  admin = await mkUser('admin');
  creator = await mkUser('quality_assurance');       // sees supervisor+ stages only
  outsider = await mkUser('executive_mechanic');     // sees executive+ stages only
  surveyor = await mkUser('survey');                 // sees draft / manager
  assignee = await mkUser('executive_civil');        // sees executive+ stages only
  watcher = await mkUser('communication', { permissions: ['dashboard', 'tickets'] });   // sees every stage, acts at none
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.reverse().forEach((r) => r());
  Object.assign(console, savedConsole);
});

// ─── P1-2 ticket IDOR ────────────────────────────────────────────────────────

describe('P1-2 — a ticket outside the caller\'s visibility is not found on any route', () => {
  let draft: any;
  before(async () => {
    draft = await newTicket({ title: 'Draft by QA', stage: 'draft', createdBy: creator._id });
  });

  test('detail, comments, documents, notes, advance and reject → 404; the ticket is unchanged', async () => {
    const id = String(draft._id);
    const attempts: Array<[string, string, unknown]> = [
      ['GET', `/api/tickets/${id}`, undefined],
      ['POST', `/api/tickets/${id}/comments`, { text: 'peek' }],
      ['POST', `/api/tickets/${id}/documents`, { name: 'x', url: 'https://example.com/x.pdf' }],
      ['POST', `/api/tickets/${id}/notes`, { content: 'note' }],
      ['POST', `/api/tickets/${id}/advance`, { note: 'go' }],
      ['POST', `/api/tickets/${id}/reject`, { reason: 'no' }],
    ];
    for (const [method, url, body] of attempts) {
      const r = await call(method, url, outsider, body);
      assert.equal(r.status, 404, `${method} ${url}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.error, 'Ticket not found');
    }
    for (const [method, url, body] of [['PATCH', `/api/tickets/${id}`, { title: 'mine' }], ['PATCH', `/api/tickets/${id}/assign`, { userId: String(outsider._id) }]] as const) {
      const r = await call(method, url, outsider, body);
      assert.ok([403, 404].includes(r.status), `${method} ${url}: ${r.status}`);
    }
    const t = ticketDoc(id);
    assert.equal(t.stage, 'draft');
    assert.equal(t.title, 'Draft by QA');
    assert.equal(t.comments.length, 0);
    assert.equal(t.documents.length, 0);
    assert.equal(t.notes.length, 0);
    assert.equal(t.workflowHistory.length, 0);
  });

  test('the list does not include it either, and a malformed id is 404 (not 500)', async () => {
    const list = await call('GET', '/api/tickets', outsider);
    assert.equal(list.status, 200);
    assert.ok(!list.json.tickets.some((t: any) => String(t._id) === String(draft._id)));
    assert.equal((await call('GET', '/api/tickets/not-an-id', outsider)).status, 404);
    assert.equal((await call('GET', `/api/tickets/${new mongoose.Types.ObjectId()}`, admin)).status, 404);
  });

  test('creator, assignee, a role that sees the stage, and admins still reach it', async () => {
    const id = String(draft._id);
    assert.equal((await call('GET', `/api/tickets/${id}`, creator)).status, 200, 'creator');
    assert.equal((await call('GET', `/api/tickets/${id}`, surveyor)).status, 200, 'draft is a survey stage');
    assert.equal((await call('GET', `/api/tickets/${id}`, admin)).status, 200, 'admin');
    assert.equal((await call('GET', `/api/tickets/${id}`, assignee)).status, 404, 'not yet assigned');
    ticketDoc(id).assignedTo = assignee._id;
    assert.equal((await call('GET', `/api/tickets/${id}`, assignee)).status, 200, 'assignee');
    const c = await call('POST', `/api/tickets/${id}/comments`, creator, { text: 'creator comment' });
    assert.equal(c.status, 200);
    assert.equal(ticketDoc(id).comments.length, 1);
  });
});

// ─── P1-3 one workflow matrix ────────────────────────────────────────────────

describe('P1-3 — one stage → role matrix for the UI and the API', () => {
  test('the matrix: manager / ews / ows at manager, billing at billing, admin everywhere open', () => {
    assert.deepEqual([...STAGE_ACTION_ROLES.manager].sort(), ['admin', 'ews', 'manager', 'ows']);
    assert.deepEqual([...STAGE_ACTION_ROLES.billing].sort(), ['admin', 'billing']);
    assert.deepEqual([...STAGE_ACTION_ROLES.completed], []);
    assert.deepEqual([...STAGE_ACTION_ROLES.rejected], []);
    for (const role of ['manager', 'ews', 'ows']) assert.equal(canActAtStage(role, 'manager'), true, role);
    assert.equal(canActAtStage('supervisor', 'manager'), false);
    assert.equal(canActAtStage('billing', 'billing'), true);
    assert.equal(canActAtStage('billing', 'supervisor'), false);
  });

  test('super_admin acts wherever admin does; nobody acts on a closed ticket', () => {
    for (const stage of TICKET_STAGES) {
      assert.equal(canActAtStage('super_admin', stage), canActAtStage('admin', stage), stage);
      assert.equal(controllerCanActAtStage, canActAtStage, 'the controller uses the shared rule');
    }
    for (const role of ['admin', 'super_admin', 'manager', 'billing']) {
      assert.equal(canActAtStage(role, 'completed'), false);
      assert.equal(canActAtStage(role, 'rejected'), false);
    }
    assert.deepEqual([...visibleStagesFor('super_admin')], [...TICKET_STAGES]);
  });

  test('API: ows advances a manager-stage ticket; a role that only sees it gets 403', async () => {
    const t = await newTicket({ title: 'At manager', stage: 'manager', createdBy: admin._id });
    const ows = await mkUser('ows', { permissions: ['dashboard', 'devices', 'scada', 'oms', 'console', 'tickets'] });
    const denied = await call('POST', `/api/tickets/${t._id}/advance`, watcher, { note: 'try' });
    assert.equal(denied.status, 403);
    assert.equal(ticketDoc(t._id).stage, 'manager');
    const ok = await call('POST', `/api/tickets/${t._id}/advance`, ows, { note: 'approved by OWS' });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ticketDoc(t._id).stage, 'executive');
  });
});

// ─── P1-4 TTN webhooks ───────────────────────────────────────────────────────

describe('P1-4 — TTN webhooks need the application\'s secret (and no JWT)', () => {
  const SECRET = 'whsec-test-0123456789abcdef';
  const sent = (appId: string) => ({
    end_device_ids: { device_id: 'dev-1', application_ids: { application_id: appId } },
    downlink_sent: { correlation_ids: ['corr-1'] },
  });
  before(async () => {
    await seed(ttnApps, { applicationId: 'app-signed', name: 'Signed', owner: admin._id, webhookSecret: SECRET, isActive: true });
    await seed(ttnApps, { applicationId: 'app-unsigned', name: 'Unsigned', owner: admin._id, isActive: true });
    await seed(downlinks, { correlationId: 'corr-1', status: 'PENDING', applicationId: 'app-signed', deviceId: 'dev-1' });
  });

  test('missing secret → 401 WEBHOOK_SECRET_MISSING', async () => {
    const r = await call('POST', '/api/ttn/webhook/app-signed/downlink/sent', undefined, sent('app-signed'));
    assert.equal(r.status, 401);
    assert.equal(r.json.code, 'WEBHOOK_SECRET_MISSING');
  });

  test('wrong secret or unknown application → 401 WEBHOOK_SECRET_INVALID', async () => {
    for (const [appId, secret] of [['app-signed', 'wrong'], ['app-signed', `${SECRET}x`], ['no-such-app', SECRET]]) {
      const r = await call('POST', `/api/ttn/webhook/${appId}/downlink/sent`, undefined, sent(appId), { 'X-Webhook-Secret': secret });
      assert.equal(r.status, 401, `${appId} / ${secret}`);
      assert.equal(r.json.code, 'WEBHOOK_SECRET_INVALID');
    }
    assert.equal(downlinks.docs[0].status, 'PENDING');
  });

  test('application without a configured secret → 503 WEBHOOK_NOT_CONFIGURED (never accepted unsigned)', async () => {
    const r = await call('POST', '/api/ttn/webhook/app-unsigned/uplink', undefined, {}, { 'X-Webhook-Secret': 'anything' });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, 'WEBHOOK_NOT_CONFIGURED');
  });

  test('the right secret is accepted without a JWT and the event is processed', async () => {
    const r = await call('POST', '/api/ttn/webhook/app-signed/downlink/sent', undefined, sent('app-signed'), { 'X-Webhook-Secret': SECRET });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(downlinks.docs[0].status, 'SENT');
  });

  test('constant-time comparison helper', () => {
    assert.equal(webhookSecretMatches(SECRET, SECRET), true);
    assert.equal(webhookSecretMatches('short', SECRET), false);
    assert.equal(webhookSecretMatches('', SECRET), false);
  });

  test('server.ts mounts the webhooks once, before CORS and before the authenticated /api/ttn router', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8');
    const webhook = src.indexOf("app.use('/api/ttn/webhook'");
    assert.ok(webhook > 0, 'webhook mount');
    assert.equal(src.indexOf("app.use('/api/ttn/webhook'", webhook + 1), -1, 'mounted once');
    assert.ok(webhook < src.indexOf('app.use(cors('), 'before CORS');
    assert.ok(webhook < src.indexOf("app.use('/api/ttn', ttnRoutes)"), 'before /api/ttn');
  });
});

// ─── P1-5 device registration ────────────────────────────────────────────────

describe('P1-5 — POST /api/devices/register is one rate-limited route', () => {
  test('the 6th request from one address within 10 minutes is 429', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await call('POST', '/api/devices/register', undefined, {})).status);
    assert.deepEqual(statuses.slice(0, 5), [400, 400, 400, 400, 400]);   // handler validation (no MAC)
    assert.equal(statuses[5], 429);
  });

  test('the authenticated devices router has no /register route; server.ts mounts the limited one before CORS', () => {
    const paths = (deviceRoutes as any).stack.filter((l: any) => l.route).map((l: any) => l.route.path);
    assert.ok(!paths.includes('/register'), paths.join(', '));
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8');
    const mount = src.indexOf("app.use('/api/devices/register', deviceRegistrationRouter)");
    assert.ok(mount > 0 && mount < src.indexOf('app.use(cors('));
    assert.ok(!/registerDevice/.test(src), 'no second registration handler in server.ts');
    const routes = fs.readFileSync(path.join(__dirname, '..', 'routes', 'deviceRoutes.ts'), 'utf8');
    assert.match(routes, /deviceRegistrationRouter\.post\('\/', express\.json\(\), registerLimiter, registerDevice\)/);
  });
});

// ─── P2-1 Create User with a custom role ─────────────────────────────────────

describe('P2-1 — POST /api/admin/users with customRoleId', () => {
  const GROUND_ONLY = {
    dashboard: { view: true },
    scada: { view: true },
    'scada.controllers': { view: false },
    'scada.hierarchy': { view: false },
    'scada.provisioning': { view: false },
    'scada.ground_monitoring': { view: true },
    'reports.controllers': { view: false },
  };
  let ground: any;
  const expected = () => applyRoleMatrix(
    { role: 'ews', permissions: [...(ROLE_DEFAULT_PERMISSIONS as any).ews], subpagePermissions: defaultSubpagesForRole('ews'), subpagePermissionsExplicit: true },
    roleMatrixFromStored(ground.permissions), 'off',
  );
  const stored = (email: string) => users.docs.find((u) => u.email === email);
  const scadaModules = (u: any) => [...u.subpagePermissions].filter((k: string) => k.startsWith('scada.')).sort();

  before(async () => {
    ground = await seed(roles, { name: 'Ground Crew', slug: 'ground_crew', isSystem: false, permissions: roleMatrixToStored(GROUND_ONLY) });
    await seed(roles, { name: 'Engineer', slug: 'ews', isSystem: true, permissions: { dashboard: { view: true } } });
  });

  test('by _id: the role\'s pages and SCADA modules exactly, following the role, audited', async () => {
    const email = `crew-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const r = await call('POST', '/api/admin/users', admin, { name: 'Crew One', email, password: 'Str0ng!Pass', role: 'ews', customRoleId: String(ground._id) });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const u = stored(email);
    const want = expected();
    assert.equal(u.customRole, 'ground_crew');
    assert.deepEqual([...u.permissions], want.pages);
    assert.deepEqual([...u.subpagePermissions], want.subpages);
    assert.deepEqual(scadaModules(u), ['scada.ground_monitoring']);
    assert.equal(u.subpagePermissionsExplicit, true);
    assert.equal(u.permissionsOverride, false);
    assert.equal(canAccessSubpage(u, 'scada.ground_monitoring', RBAC), true);
    assert.equal(canAccessSubpage(u, 'scada.controllers', RBAC), false);
    const log = logs.docs.filter((l) => l.action === 'CREATE_USER').at(-1);
    assert.equal(log.details.customRole, 'ground_crew');
    assert.equal(log.details.followsCustomRole, true);
    assert.equal(log.after.customRole, 'ground_crew');
  });

  test('by slug, and with the toggles the form fills in (unchanged) → still follows the role', async () => {
    const want = expected();
    for (const body of [{ customRoleId: 'ground_crew' }, { customRoleId: String(ground._id), permissions: want.pages, subpagePermissions: want.subpages }]) {
      const email = `crew-${crypto.randomBytes(3).toString('hex')}@example.com`;
      const r = await call('POST', '/api/admin/users', admin, { name: 'Crew', email, password: 'Str0ng!Pass', role: 'ews', ...body });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      assert.equal(stored(email).customRole, 'ground_crew');
      assert.deepEqual(scadaModules(stored(email)), ['scada.ground_monitoring']);
      assert.equal(stored(email).permissionsOverride, false);
    }
  });

  test('toggles edited by hand after choosing the role are kept and marked as an override', async () => {
    const want = expected();
    const email = `crew-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const r = await call('POST', '/api/admin/users', admin, {
      name: 'Crew Plus', email, password: 'Str0ng!Pass', role: 'ews', customRoleId: String(ground._id),
      permissions: want.pages, subpagePermissions: [...want.subpages, 'scada.controllers'],
    });
    assert.equal(r.status, 201);
    assert.equal(stored(email).customRole, 'ground_crew');
    assert.deepEqual(scadaModules(stored(email)), ['scada.controllers', 'scada.ground_monitoring']);
    assert.equal(stored(email).permissionsOverride, true);
  });

  test('unknown, system or malformed custom role → 400 and no user is created', async () => {
    for (const ref of [String(new mongoose.Types.ObjectId()), 'no_such_role', 'ews', 5, { $ne: null }]) {
      const email = `bad-${crypto.randomBytes(3).toString('hex')}@example.com`;
      const r = await call('POST', '/api/admin/users', admin, { name: 'Bad', email, password: 'Str0ng!Pass', role: 'ews', customRoleId: ref });
      assert.equal(r.status, 400, `${JSON.stringify(ref)}: ${JSON.stringify(r.json)}`);
      assert.equal(stored(email), undefined);
    }
  });

  test('without a custom role nothing changes: the base role preset, no customRole', async () => {
    const email = `plain-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const r = await call('POST', '/api/admin/users', admin, { name: 'Plain', email, password: 'Str0ng!Pass', role: 'ews' });
    assert.equal(r.status, 201);
    assert.equal(stored(email).customRole, null);
    assert.deepEqual([...stored(email).subpagePermissions], defaultSubpagesForRole('ews'));
    assert.equal(stored(email).permissionsOverride, false);
  });
});

// ─── P2-2 page permissions on the API ────────────────────────────────────────

describe('P2-2 — requirePage on the equipment, ticket and console APIs', () => {
  const someId = String(new mongoose.Types.ObjectId());
  const guarded: Array<[keyof typeof API_PAGE_ACCESS, string]> = [
    ['devices', '/api/devices'],
    ['manifolds', '/api/manifolds'],
    ['valves', `/api/valves/${someId}`],
    ['components', '/api/components'],
    ['ttn', '/api/ttn/applications'],
    ['networkDevices', '/api/network-devices'],
    ['console', '/api/console/dashboards'],
  ];

  test('a user without the pages gets 403 PAGE_FORBIDDEN on every API, and it is audited', async () => {
    for (const [key, url] of guarded) {
      const r = await call('GET', url, surveyor);   // survey: dashboard + tickets only
      assert.equal(r.status, 403, `${url}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.code, 'PAGE_FORBIDDEN', url);
      assert.deepEqual(r.json.requiredPages, [...API_PAGE_ACCESS[key]], url);
    }
    assert.ok(logs.docs.some((l) => l.action === 'PAGE_ACCESS_DENIED' && String(l.userId ?? l.user) === String(surveyor._id)));
    // ... and the page it has still works.
    assert.equal((await call('GET', '/api/tickets', surveyor)).status, 200);
  });

  test('turning a page off closes its API; tickets need the Tickets page', async () => {
    const ews = await mkUser('ews', { permissions: ['dashboard', 'oms'] });
    const r = await call('GET', '/api/devices', ews);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'PAGE_FORBIDDEN');
    const t = await call('GET', '/api/tickets', ews);
    assert.equal(t.status, 403);
    assert.deepEqual(t.json.requiredPages, ['tickets']);
  });

  test('any one of the pages that use an API opens it; admins bypass', async () => {
    const omsOnly = { role: 'ews', permissions: ['dashboard', 'oms'] };
    assert.equal(await userHasPage(omsOnly, ...API_PAGE_ACCESS.valves), true, 'OMS uses the valve API');
    assert.equal(await userHasPage(omsOnly, ...API_PAGE_ACCESS.devices), false);
    assert.equal(await userHasPage({ role: 'wua', permissions: ['dashboard', 'reports'] }, ...API_PAGE_ACCESS.manifolds), true, 'Reports reads manifolds');
    assert.equal(await userHasPage({ role: 'admin', permissions: ['dashboard'] }, 'console'), true, 'admin bypass');
    assert.equal(await userHasPage(null, 'devices'), false);
    assert.equal((await call('GET', '/api/network-devices', admin)).status, 200);
  });

  test('requirePage refuses unknown page keys when the route is defined', () => {
    assert.throws(() => requirePage(['devices', 'nope']), /unknown page key/);
    assert.throws(() => requirePage([]), /unknown page key/);
  });

  test('GET /api/network-devices hides 4G controllers without the 4G Controllers module', async () => {
    const pages = ['dashboard', 'devices', 'scada', 'oms', 'console'];
    const withoutModule = await mkUser('ows', { permissions: pages, subpagePermissions: ['devices.wifi', 'devices.gsm', 'scada.hierarchy'], subpagePermissionsExplicit: true });
    const withModule = await mkUser('ows', { permissions: pages, subpagePermissions: ['devices.wifi', 'devices.gsm', 'scada.controllers'], subpagePermissionsExplicit: true });
    for (const owner of [withoutModule, withModule]) {
      await seed(netDevices, { name: '4G controller', owner: owner._id, protocol: 'gsm', status: 'online', tags: [], controller: { controllerId: `c4g-${crypto.randomBytes(8).toString('hex')}` } });
      await seed(netDevices, { name: 'Wi-Fi sensor', owner: owner._id, protocol: 'wifi', status: 'online', tags: [] });
    }
    const hidden = await call('GET', '/api/network-devices', withoutModule);
    assert.equal(hidden.status, 200);
    assert.deepEqual(hidden.json.map((d: any) => d.name), ['Wi-Fi sensor']);
    const ctrl = netDevices.docs.find((d) => d.controller && String(d.owner) === String(withoutModule._id));
    assert.equal((await call('GET', `/api/network-devices/${ctrl._id}`, withoutModule)).status, 404);

    const shown = await call('GET', '/api/network-devices', withModule);
    assert.deepEqual(shown.json.map((d: any) => d.name).sort(), ['4G controller', 'Wi-Fi sensor']);
  });
});

// ─── P2-8 regex input and limits ─────────────────────────────────────────────

describe('P2-8 — regex characters are literal text; limits are clamped', () => {
  test('helpers', () => {
    assert.equal(escapeRegex('Crew ('), 'Crew \\(');
    assert.doesNotThrow(() => new RegExp(escapeRegex('a(b[c{d*+?.^$|\\')));
    assert.equal(queryText({ $ne: '' }), undefined);
    assert.equal(queryText(['a', 'b']), undefined);
    assert.equal(queryText('  x  '), 'x');
    assert.deepEqual(pageParams({ page: '2', limit: '100000' }, 50), { page: 2, limit: 200, skip: 200 });
    assert.deepEqual(pageParams({ page: '-1', limit: 'abc' }, 50), { page: 1, limit: 50, skip: 0 });
  });

  test('ticket search "Pump (" finds the literal text and does not crash', async () => {
    await newTicket({ title: 'Pump (north) repair', stage: 'manager', createdBy: admin._id });
    const r = await call('GET', `/api/tickets?search=${encodeURIComponent('Pump (')}`, admin);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.tickets.map((t: any) => t.title), ['Pump (north) repair']);
    assert.equal((await call('GET', `/api/tickets?search=${encodeURIComponent('Crew (')}`, admin)).status, 200);
    assert.equal((await call('GET', '/api/tickets?search[$ne]=x', admin)).status, 200);
  });

  test('admin user search "Crew (" and activity-log action "CREATE_(" do not crash', async () => {
    await mkUser('ows', { name: 'Crew (Night shift)' });
    const u = await call('GET', `/api/admin/users?search=${encodeURIComponent('Crew (')}`, admin);
    assert.equal(u.status, 200, JSON.stringify(u.json));
    assert.deepEqual(u.json.users.map((x: any) => x.name), ['Crew (Night shift)']);
    const l = await call('GET', `/api/activity-logs?action=${encodeURIComponent('CREATE_(')}`, admin);
    assert.equal(l.status, 200, JSON.stringify(l.json));
    assert.equal((await call('GET', '/api/activity-logs?userId=not-an-id', admin)).status, 400);
  });

  test('limits are clamped to 200', async () => {
    assert.equal((await call('GET', '/api/admin/users?limit=5000', admin)).json.pagination.limit, 200);
    assert.equal((await call('GET', '/api/activity-logs?limit=100000', admin)).json.pagination.limit, 200);
    assert.equal((await call('GET', '/api/tickets?limit=999', admin)).json.pagination.limit, 200);
    assert.equal((await call('GET', '/api/tickets', admin)).json.pagination.limit, 100);
  });

  test('team names with regex characters: created, duplicates found case-insensitively, renames checked', async () => {
    const a = await call('POST', '/api/teams', admin, { name: 'Crew (' });
    assert.equal(a.status, 201, JSON.stringify(a.json));
    assert.equal((await call('POST', '/api/teams', admin, { name: 'crew (' })).status, 409);
    const b = await call('POST', '/api/teams', admin, { name: 'Crew [B' });
    assert.equal(b.status, 201);
    assert.equal((await call('POST', '/api/teams', admin, { name: '.*' })).status, 201, '".*" is not a wildcard');
    assert.equal((await call('PATCH', `/api/teams/${b.json.team._id}`, admin, { name: 'CREW (' })).status, 409);
    assert.equal((await call('PATCH', `/api/teams/${b.json.team._id}`, admin, { name: 'Crew [B] renamed' })).status, 200);
    assert.equal((await call('POST', '/api/teams', admin, { name: { $ne: '' } })).status, 400);
  });
});

// ─── P2-9 document URLs ──────────────────────────────────────────────────────

describe('P2-9 — ticket document links are http / https only', () => {
  let t: any;
  before(async () => { t = await newTicket({ title: 'Docs', stage: 'manager', createdBy: admin._id }); });

  test('isSafeDocumentUrl', () => {
    for (const ok of ['https://files.example.com/report.pdf', 'http://10.0.0.5/a?b=c', '  https://x.y/z  ']) assert.equal(isSafeDocumentUrl(ok), true, ok);
    for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'java\nscript:alert(1)', 'data:text/html;base64,PHNjcmlwdD4=', 'vbscript:msgbox', 'file:///etc/passwd',
      '/relative/path', '//evil.example.com/x', 'ftp://x.y/z', 'http://', '', 42, null, `https://x.y/${'a'.repeat(2100)}`]) {
      assert.equal(isSafeDocumentUrl(bad), false, JSON.stringify(bad));
    }
  });

  test('POST documents: javascript: / data: / relative URLs → 400; https accepted', async () => {
    for (const url of ['javascript:alert(document.cookie)', ' JavaScript:alert(1)', 'data:text/html,<script>alert(1)</script>', '/uploads/x.pdf']) {
      const r = await call('POST', `/api/tickets/${t._id}/documents`, admin, { name: 'Report', url });
      assert.equal(r.status, 400, url);
      assert.equal(r.json.code, 'INVALID_DOCUMENT_URL', url);
    }
    assert.equal(ticketDoc(t._id).documents.length, 0);
    const ok = await call('POST', `/api/tickets/${t._id}/documents`, admin, { name: 'Report', url: 'https://files.example.com/report.pdf' });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ticketDoc(t._id).documents[0].url, 'https://files.example.com/report.pdf');
  });

  test('POST comments: a javascript: attachment link → 400; https or none accepted', async () => {
    const bad = await call('POST', `/api/tickets/${t._id}/comments`, admin, { text: 'see link', documentName: 'x', documentUrl: 'javascript:alert(1)' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, 'INVALID_DOCUMENT_URL');
    assert.equal((await call('POST', `/api/tickets/${t._id}/comments`, admin, { text: 'with link', documentUrl: 'https://x.example.com/a.pdf' })).status, 200);
    assert.equal((await call('POST', `/api/tickets/${t._id}/comments`, admin, { text: 'no link' })).status, 200);
    assert.deepEqual(ticketDoc(t._id).comments.map((c: any) => c.documentUrl), ['https://x.example.com/a.pdf', undefined]);
  });
});

/**
 * Plug & Approve onboarding for 4G controllers:
 *   - an unregistered device with a valid scoped batch token lands in the pending inbox (no token
 *     use, no credentials); invalid / expired / revoked / exhausted tokens never create an entry;
 *     a board-scoped token refuses other revisions; the inbox is flood-capped per token;
 *   - list / approve / reject: RBAC, project scope, token scope, pinout check, atomic claim, audit;
 *     approval creates an ARMED controller with the reported identity and the very next bootstrap
 *     succeeds end-to-end; a rejected device is ignored;
 *   - trust on first use: MAC / ICCID captured and locked by the first bootstrap, duplicate MAC
 *     refused before any token use;
 *   - single-device registration with armMinutes (engineering roles only, default profile);
 *   - the inbox socket room is engineering-only.
 * In-memory models; nothing reaches a broker.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
process.env.MQTT_MODE = 'local';
process.env.BOOTSTRAP_RATE_LIMIT_PER_IMEI = '1000';

import controllerRoutes from '../routes/controllerRoutes';
import bootstrapRoutes from '../routes/bootstrapRoutes';
import provisioningTokenRoutes from '../routes/provisioningTokenRoutes';
import { User } from '../models/User';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ActivityLog } from '../models/ActivityLog';
import { BoardProfile } from '../models/BoardProfile';
import { ProvisioningToken } from '../models/ProvisioningToken';
import { PendingController } from '../models/PendingController';
import { Project } from '../models/Project';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import { signAccessToken } from '../utils/tokens';
import { controllerService } from '../services/controllerService';
import { verifySecret } from '../services/controllerCredentials';
import { PENDING_INBOX_EVENT, PENDING_INBOX_ROOM, derivedAssetId } from '../services/provisioning';
import { provisioningInbox } from '../services/provisioningInbox';
import { ensureDefaultBoardProfile } from '../controllers/boardProfileController';
import { joinProvisioningInbox } from '../sockets/provisioningSocket';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';
import { validImei } from './helpers/registration';

const V1_HASH = '5d4564064bd056788ff18dbda326465205b467c0f47e901d108afb6504c70106';

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId'], ['controller.assetId'], ['controller.macAddress']]);
const commands = memoryCollection([['commandId']]);
const logs = memoryCollection();
const profiles = memoryCollection([['code', 'hardwareRevision']]);
const tokens = memoryCollection([['tokenHash']]);
const pendings = memoryCollection([['imei']]);
const projects = memoryCollection([['code']]);
const plants = memoryCollection();
const sites = memoryCollection();
const restores: Array<() => void> = [];
const inboxEvents: Array<{ room: string; event: string; data: any }> = [];
let server: http.Server;
let base = '';
let admin: any, engineer: any, supervisor: any;
let alpha: any, beta: any, northPlant: any, siteA: any;
let v1: any;

const mkUser = (role: string, extra: Record<string, unknown> = {}) =>
  seed(users, { name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });
async function call(method: string, path: string, user?: any, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (user) h.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined, headers: res.headers };
}
const logsFor = (a: string) => logs.docs.filter((l) => l.action === a);
const dev = (id: string) => devices.docs.find((d) => String(d._id) === id);
const tok = (id: string) => tokens.docs.find((t) => String(t._id) === id);
const pendingByImei = (imei: string) => pendings.docs.find((p) => p.imei === imei);
const randomMac = () => `02:${crypto.randomBytes(5).toString('hex').toUpperCase().match(/../g)!.join(':')}`;
const randomIccid = () => `8991${String(crypto.randomInt(1e9)).padStart(9, '0')}${String(crypto.randomInt(1e7)).padStart(7, '0')}`;
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

async function mkToken(user: any, over: Record<string, unknown> = {}) {
  const r = await call('POST', '/api/provisioning-tokens', user, { name: `batch ${crypto.randomBytes(2).toString('hex')}`, expiresAt: inHours(24), maxUses: 20, ...over });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { secret: r.json.secret as string, id: r.json.token.id as string };
}
const body = (imei: string, over: Record<string, unknown> = {}) => ({
  imei, macAddress: randomMac(), iccid: randomIccid(), boardProfileCode: 'SPACEIOT_4G_IO', hardwareRevision: 'v1.0', pinoutHash: V1_HASH, firmwareVersion: 'spaceiot-4gio-3.0.0', ...over,
});
const bootstrap = (b: unknown, secret: string) => call('POST', '/api/controllers/bootstrap', undefined, b, secret ? { 'X-Provisioning-Token': secret } : {});

before(async () => {
  restores.push(
    installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands), installStubs(ActivityLog, logs),
    installStubs(BoardProfile, profiles), installStubs(ProvisioningToken, tokens), installStubs(PendingController, pendings),
    installStubs(Project, projects), installStubs(Plant, plants), installStubs(Site, sites),
  );
  controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined });
  provisioningInbox.init((room, event, data) => { inboxEvents.push({ room, event, data }); });
  const app = express();
  app.set('trust proxy', false);
  app.use('/api/controllers/bootstrap', bootstrapRoutes);
  app.use(express.json());
  app.use('/api/controllers', controllerRoutes);
  app.use('/api/provisioning-tokens', provisioningTokenRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  admin = await mkUser('admin');
  engineer = await mkUser('engineer', { project: 'Alpha Project' });
  supervisor = await mkUser('supervisor', { project: 'Alpha Project' });
  alpha = await seed(projects, { code: 'ALPHA', name: 'Alpha Project', nameKey: 'alpha project', owner: admin._id, status: 'active' });
  beta = await seed(projects, { code: 'BETA', name: 'Beta Project', nameKey: 'beta project', owner: admin._id, status: 'active' });
  northPlant = await seed(plants, { projectId: alpha._id, code: 'NORTH', name: 'North PH', status: 'active' });
  siteA = await seed(sites, { projectId: alpha._id, plantId: northPlant._id, code: 'VA', name: 'Village A', status: 'active' });
  assert.equal(await ensureDefaultBoardProfile(), 'created');
  v1 = profiles.docs.find((p) => p.code === 'SPACEIOT_4G_IO');
  assert.equal(v1.pinoutHash, V1_HASH);
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  controllerService.reset();
  provisioningInbox.init(null);
  restores.forEach((r) => r());
  for (const k of ['MQTT_MODE', 'BOOTSTRAP_RATE_LIMIT_PER_IMEI']) delete process.env[k];
});

// ─── Bootstrap → pending inbox ────────────────────────────────────────────────

describe('unregistered devices land in the pending inbox', () => {
  test('valid scoped token: entry created then refreshed; no token use, no credentials, no controller; detection audited once', async () => {
    const t = await mkToken(engineer, { projectId: String(alpha._id), maxUses: 5 });
    const imei = validImei();
    const b = body(imei);
    const devicesBefore = devices.docs.length;
    const eventsBefore = inboxEvents.length;

    const first = await bootstrap(b, t.secret);
    assert.equal(first.status, 404);
    assert.equal(first.json.code, 'CONTROLLER_PENDING_APPROVAL');
    assert.equal(first.json.mqttPassword, undefined);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    const p = pendingByImei(imei);
    assert.equal(p.status, 'PENDING');
    assert.equal(p.macAddress, b.macAddress);
    assert.equal(p.simIccid, b.iccid);
    assert.equal(p.pinoutValid, true);
    assert.equal(String(p.boardProfileId), String(v1._id));
    assert.equal(String(p.tokenId), t.id);
    assert.equal(String(p.tokenOwner), String(engineer._id));
    assert.equal(String(p.tokenScope.projectId), String(alpha._id));
    assert.equal(p.attemptCount, 1);
    const firstSeen = p.lastSeenAt;

    await new Promise((r) => setTimeout(r, 5));
    const again = await bootstrap({ ...b, firmwareVersion: 'spaceiot-4gio-3.0.1' }, t.secret);
    assert.equal(again.json.code, 'CONTROLLER_PENDING_APPROVAL');
    const p2 = pendingByImei(imei);
    assert.equal(p2.attemptCount, 2);
    assert.ok(p2.lastSeenAt > firstSeen);
    assert.equal(p2.firmwareVersion, 'spaceiot-4gio-3.0.1');
    assert.equal(pendings.docs.filter((x) => x.imei === imei).length, 1, 'one entry per IMEI');

    assert.equal(tok(t.id).usedCount, 0, 'pending never consumes a token use');
    assert.equal(tok(t.id).remainingUses, 5);
    assert.equal(devices.docs.length, devicesBefore, 'no controller created');
    assert.equal(logsFor('CONTROLLER_PENDING_DETECTED').filter((l) => l.details.imei === imei).length, 1, 'audited once, not on every retry');
    assert.equal(inboxEvents.length - eventsBefore, 1);
    assert.equal(inboxEvents.at(-1)!.room, PENDING_INBOX_ROOM);
    assert.equal(inboxEvents.at(-1)!.event, PENDING_INBOX_EVENT);
    assert.deepEqual(Object.keys(inboxEvents.at(-1)!.data).sort(), ['at', 'kind'], 'socket event carries no device data');
    assert.ok(!JSON.stringify(logs.docs).includes(t.secret), 'token never logged');
  });

  test('missing / unknown / revoked / expired / exhausted tokens never create an entry', async () => {
    const before = pendings.docs.length;
    const imei = validImei();
    assert.equal((await bootstrap(body(imei), '')).status, 401);
    assert.equal((await bootstrap(body(imei), `spt_${'B'.repeat(43)}`)).status, 401);
    const revoked = await mkToken(engineer, { projectId: String(alpha._id) });
    await call('POST', `/api/provisioning-tokens/${revoked.id}/revoke`, engineer);
    assert.equal((await bootstrap(body(imei), revoked.secret)).json.code, 'INVALID_PROVISIONING_TOKEN');
    const expired = await mkToken(engineer, { projectId: String(alpha._id) });
    tok(expired.id).expiresAt = new Date(Date.now() - 1000);
    assert.equal((await bootstrap(body(imei), expired.secret)).status, 401);
    const exhausted = await mkToken(engineer, { projectId: String(alpha._id), maxUses: 1 });
    tok(exhausted.id).remainingUses = 0;
    assert.equal((await bootstrap(body(imei), exhausted.secret)).status, 401);
    assert.equal(pendings.docs.length, before);
    assert.equal(pendingByImei(imei), undefined);
  });

  test('a token limited to one board revision refuses other hardware (403, no entry); unknown revisions are recorded as invalid', async () => {
    const scoped = await mkToken(admin, { boardProfileId: String(v1._id) });
    const other = validImei();
    const r = await bootstrap(body(other, { hardwareRevision: 'v9.9', pinoutHash: 'c'.repeat(64) }), scoped.secret);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'TOKEN_SCOPE_MISMATCH');
    assert.equal(pendingByImei(other), undefined);

    const fleet = await mkToken(admin);
    const odd = validImei();
    assert.equal((await bootstrap(body(odd, { hardwareRevision: 'v9.9', pinoutHash: 'c'.repeat(64) }), fleet.secret)).json.code, 'CONTROLLER_PENDING_APPROVAL');
    assert.equal(pendingByImei(odd).pinoutValid, false);
    assert.equal(pendingByImei(odd).pinoutIssue, 'PROFILE_UNKNOWN');
    const wrongPins = validImei();
    await bootstrap(body(wrongPins, { pinoutHash: 'd'.repeat(64) }), fleet.secret);
    assert.equal(pendingByImei(wrongPins).pinoutIssue, 'PINOUT_MISMATCH');
  });

  test('flood cap: open entries per token are limited (by the remaining uses); the next new IMEI is simply not recorded', async () => {
    const small = await mkToken(engineer, { projectId: String(alpha._id), maxUses: 2 });
    for (let i = 0; i < 2; i++) assert.equal((await bootstrap(body(validImei()), small.secret)).json.code, 'CONTROLLER_PENDING_APPROVAL');
    const extra = validImei();
    const r = await bootstrap(body(extra), small.secret);
    assert.equal(r.status, 404);
    assert.equal(r.json.code, 'CONTROLLER_NOT_REGISTERED');
    assert.equal(pendingByImei(extra), undefined);
    assert.ok(logsFor('CONTROLLER_BOOTSTRAP_DENIED').some((l) => l.details.reason === 'pending_inbox_full' && l.details.imei === extra));
  });
});

// ─── Inbox API ────────────────────────────────────────────────────────────────

describe('pending inbox API: RBAC, scope, approve, reject', () => {
  let alphaToken: { secret: string; id: string };
  let betaToken: { secret: string; id: string };
  let imeiA = '', imeiB = '', imeiFleet = '', imeiReject = '';
  let bodyA: any;

  before(async () => {
    alphaToken = await mkToken(engineer, { projectId: String(alpha._id) });
    betaToken = await mkToken(admin, { projectId: String(beta._id) });
    const fleetToken = await mkToken(admin);
    imeiA = validImei(); imeiB = validImei(); imeiFleet = validImei(); imeiReject = validImei();
    bodyA = body(imeiA);
    await bootstrap(bodyA, alphaToken.secret);
    await bootstrap(body(imeiB), betaToken.secret);
    await bootstrap(body(imeiFleet), fleetToken.secret);
    await bootstrap(body(imeiReject), alphaToken.secret);
  });

  test('list: engineering roles only; engineers see their projects and their own tokens; admins see everything', async () => {
    assert.equal((await call('GET', '/api/controllers/pending')).status, 401);
    const sup = await call('GET', '/api/controllers/pending', supervisor);
    assert.equal(sup.status, 403);
    assert.ok(logsFor('ACCESS_DENIED').some((l) => l.details?.action === 'pending_list'));

    const eng = await call('GET', '/api/controllers/pending', engineer);
    assert.equal(eng.status, 200);
    const engImeis = eng.json.pending.map((p: any) => p.imei);
    assert.ok(engImeis.includes(imeiA) && engImeis.includes(imeiReject));
    assert.ok(!engImeis.includes(imeiB), 'beta-scoped entry hidden from an alpha engineer');
    assert.ok(!engImeis.includes(imeiFleet), 'fleet-wide admin token entries hidden from engineers');
    const a = eng.json.pending.find((p: any) => p.imei === imeiA);
    assert.equal(a.macAddress, bodyA.macAddress);
    assert.equal(a.board.valid, true);
    assert.equal(a.board.profileId, String(v1._id));
    assert.equal(a.token.state, 'active');
    assert.equal(a.scope.names.project, 'Alpha Project');
    assert.ok(!JSON.stringify(eng.json).includes('sha256:'), 'token hash never exposed');
    const times = eng.json.pending.map((p: any) => Date.parse(p.lastSeenAt));
    assert.deepEqual(times, [...times].sort((x, y) => y - x), 'newest activity first');

    const adm = await call('GET', '/api/controllers/pending', admin);
    const admImeis = adm.json.pending.map((p: any) => p.imei);
    assert.ok([imeiA, imeiB, imeiFleet].every((i) => admImeis.includes(i)));
    assert.equal(adm.json.count, adm.json.pending.length);
  });

  test('approve: RBAC and visibility; pinout must match an active profile; location must stay inside the token scope', async () => {
    const id = (imei: string) => String(pendingByImei(imei)._id);
    assert.equal((await call('POST', `/api/controllers/pending/${id(imeiA)}/approve`, supervisor, { name: 'x' })).status, 403);
    assert.equal((await call('POST', `/api/controllers/pending/${id(imeiB)}/approve`, engineer, { name: 'x' })).status, 404, 'out of scope looks like not found');
    assert.equal((await call('POST', '/api/controllers/pending/not-an-id/approve', engineer, { name: 'x' })).status, 404);
    assert.equal((await call('POST', `/api/controllers/pending/${id(imeiA)}/approve`, engineer, {})).status, 400, 'name required');
    assert.equal((await call('POST', `/api/controllers/pending/${id(imeiA)}/approve`, engineer, { name: 'x', imei: '1' })).status, 400, 'identity cannot be supplied');
    assert.equal((await call('POST', `/api/controllers/pending/${id(imeiA)}/approve`, engineer, { name: 'x', armMinutes: 1441 })).status, 400);
    const outside = await call('POST', `/api/controllers/pending/${id(imeiA)}/approve`, admin, { name: 'x', projectId: String(beta._id) });
    assert.equal(outside.status, 409);
    assert.equal(outside.json.code, 'TOKEN_SCOPE_MISMATCH');
    const invisible = await call('POST', `/api/controllers/pending/${id(imeiA)}/approve`, engineer, { name: 'x', projectId: String(beta._id) });
    assert.equal(invisible.status, 400, 'projects outside the engineer scope are unknown');

    // A device whose compiled pinout differs from the library revision cannot be approved.
    const fleet = await mkToken(admin);
    const bad = validImei();
    await bootstrap(body(bad, { pinoutHash: 'e'.repeat(64) }), fleet.secret);
    const r = await call('POST', `/api/controllers/pending/${id(bad)}/approve`, admin, { name: 'Wrong pins' });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, 'HARDWARE_PROFILE_MISMATCH');
    assert.equal(pendingByImei(bad).status, 'PENDING');
    assert.equal(devices.docs.filter((d) => d.gsm?.imei === bad).length, 0);
    // A revoked token makes approval pointless (the device could never finish bootstrap).
    await call('POST', `/api/provisioning-tokens/${fleet.id}/revoke`, admin);
    const good = pendingByImei(imeiFleet);
    good.tokenId = tok(fleet.id)._id;
    assert.equal((await call('POST', `/api/controllers/pending/${good._id}/approve`, admin, { name: 'x' })).json.code, 'PROVISIONING_TOKEN_UNUSABLE');
  });

  test('approve: ARMED controller with the reported identity, audited; the next bootstrap succeeds end-to-end', async () => {
    const p = pendingByImei(imeiA);
    const eventsBefore = inboxEvents.length;
    const r = await call('POST', `/api/controllers/pending/${p._id}/approve`, engineer, { name: 'Pump House 21', siteId: String(siteA._id) });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const c = dev(r.json.controller._id);
    assert.equal(c.name, 'Pump House 21');
    assert.equal(c.gsm.imei, imeiA);
    assert.equal(c.controller.macAddress, bodyA.macAddress, 'MAC locked from the report');
    assert.equal(c.controller.simIccid, bodyA.iccid, 'ICCID locked from the report');
    assert.equal(String(c.controller.boardProfileId), String(v1._id));
    assert.equal(c.controller.expectedPinoutHash, V1_HASH);
    assert.equal(c.controller.assetId, derivedAssetId(imeiA), 'Controller ID derived from the IMEI when left blank');
    assert.equal(c.controller.provisioningStatus, 'ARMED');
    assert.ok(Math.abs(new Date(c.controller.provisioningArmedUntil).getTime() - (Date.now() + 1440 * 60_000)) < 60_000, 'armed 24 h by default');
    assert.equal(String(c.controller.registration.siteId), String(siteA._id));
    assert.equal(c.controller.registration.plantName, 'North PH');
    assert.equal(String(c.owner), String(engineer._id), 'owned by the approver');
    assert.equal(c.controller.mqttPasswordHash, undefined, 'no credentials at approval');
    assert.equal(pendingByImei(imeiA).status, 'APPROVED');
    assert.equal(String(pendingByImei(imeiA).approvedDeviceId), String(c._id));
    const log = logsFor('CONTROLLER_PENDING_APPROVED').pop();
    assert.equal(log.details.imei, imeiA);
    assert.equal(log.details.macAddress, bodyA.macAddress);
    assert.equal(log.after.provisioningStatus, 'ARMED');
    assert.equal(log.userRole, 'engineer');
    assert.equal(inboxEvents.length - eventsBefore, 1);
    assert.equal(inboxEvents.at(-1)!.data.kind, 'approved');

    const twice = await call('POST', `/api/controllers/pending/${p._id}/approve`, engineer, { name: 'again' });
    assert.equal(twice.status, 409);
    assert.equal(twice.json.code, 'PENDING_ALREADY_DECIDED');
    assert.equal(devices.docs.filter((d) => d.gsm?.imei === imeiA).length, 1, 'one controller only');
    assert.ok(!(await call('GET', '/api/controllers/pending', engineer)).json.pending.some((x: any) => x.imei === imeiA), 'no longer listed');

    // The device's next 60-second retry: same token, same report → credentials.
    const boot = await bootstrap(bodyA, alphaToken.secret);
    assert.equal(boot.status, 200, JSON.stringify(boot.json));
    assert.equal(boot.json.ctrlId, c.controller.controllerId);
    assert.ok(await verifySecret(boot.json.mqttPassword, dev(String(c._id)).controller.mqttPasswordHash));
    assert.equal(dev(String(c._id)).controller.provisioningStatus, 'PROVISIONED');
    assert.equal(tok(alphaToken.id).usedCount, 1, 'exactly one token use, at bootstrap');
    // A different board claiming the same IMEI is refused (identity locked at approval).
    await call('POST', `/api/controllers/${c._id}/reset-provisioning`, engineer, { reason: 'Identity lock check' });
    const clone = await bootstrap({ ...bodyA, macAddress: randomMac() }, alphaToken.secret);
    assert.equal(clone.json.code, 'HARDWARE_IDENTITY_MISMATCH');
  });

  test('reject: audited with reason; the device is then ignored (no refresh, plain 404); deleted controller re-opens its entry', async () => {
    const p = pendingByImei(imeiReject);
    assert.equal((await call('POST', `/api/controllers/pending/${p._id}/reject`, supervisor, {})).status, 403);
    assert.equal((await call('POST', `/api/controllers/pending/${p._id}/reject`, engineer, { reason: 'x'.repeat(301) })).status, 400);
    const r = await call('POST', `/api/controllers/pending/${p._id}/reject`, engineer, { reason: 'Unknown unit on the bench' });
    assert.equal(r.status, 200);
    assert.equal(r.json.pending.status, 'REJECTED');
    const log = logsFor('CONTROLLER_PENDING_REJECTED').pop();
    assert.equal(log.details.reason, 'Unknown unit on the bench');
    assert.equal(log.details.imei, imeiReject);
    assert.equal(log.after.pendingStatus, 'REJECTED');
    assert.equal(inboxEvents.at(-1)!.data.kind, 'rejected');
    assert.equal((await call('POST', `/api/controllers/pending/${p._id}/approve`, engineer, { name: 'late' })).json.code, 'PENDING_ALREADY_DECIDED');

    const attempts = pendingByImei(imeiReject).attemptCount;
    const again = await bootstrap(body(imeiReject), alphaToken.secret);
    assert.equal(again.status, 404);
    assert.equal(again.json.code, 'CONTROLLER_NOT_REGISTERED');
    assert.equal(pendingByImei(imeiReject).attemptCount, attempts, 'rejected entries are not refreshed');
    assert.ok(logsFor('CONTROLLER_BOOTSTRAP_DENIED').some((l) => l.details.reason === 'pending_rejected'));

    // Approved, then the controller was deleted: the device shows up again as pending.
    const fleet = await mkToken(admin);
    const imei = validImei();
    await bootstrap(body(imei), fleet.secret);
    const ok = await call('POST', `/api/controllers/pending/${pendingByImei(imei)._id}/approve`, admin, { name: 'Short-lived', controllerId: 'tmp-01' });
    assert.equal(ok.status, 201);
    assert.equal(dev(ok.json.controller._id).controller.assetId, 'TMP-01');
    devices.docs.splice(devices.docs.findIndex((d) => String(d._id) === ok.json.controller._id), 1);
    assert.equal((await bootstrap(body(imei), fleet.secret)).json.code, 'CONTROLLER_PENDING_APPROVAL');
    assert.equal(pendingByImei(imei).status, 'PENDING');
    assert.equal(pendingByImei(imei).attemptCount, 1);
  });
});

// ─── Trust on first use ───────────────────────────────────────────────────────

describe('trust on first use (MAC / ICCID) and auto-arm at registration', () => {
  let token: { secret: string; id: string };
  before(async () => { token = await mkToken(engineer, { projectId: String(alpha._id) }); });
  const register = (user: any, over: Record<string, unknown> = {}) => call('POST', '/api/controllers', user, {
    name: 'TOFU unit', assetId: `TOFU-${crypto.randomBytes(3).toString('hex').toUpperCase()}`, model: 'io-4di4do-2ai2ao', communicationType: '4G',
    imei: validImei(), projectId: String(alpha._id), siteName: 'Bench', ...over,
  });

  test('registration with armMinutes: engineering roles only, ARMED for that long, default board profile, audited', async () => {
    const r = await register(engineer, { armMinutes: 90 });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const c = dev(r.json.controller._id).controller;
    assert.equal(c.provisioningStatus, 'ARMED');
    assert.ok(Math.abs(new Date(c.provisioningArmedUntil).getTime() - (Date.now() + 90 * 60_000)) < 60_000);
    assert.equal(String(c.boardProfileId), String(v1._id), 'default profile assigned so the pinout is always checked');
    assert.equal(c.expectedPinoutHash, V1_HASH);
    assert.equal(c.macAddress, undefined);
    const armed = logsFor('CONTROLLER_PROVISIONING_ARMED').pop();
    assert.equal(armed.details.via, 'registration');
    assert.equal(armed.details.minutes, 90);
    assert.equal(logsFor('CONTROLLER_REGISTERED').pop().details.armMinutes, 90);

    const sup = await register(supervisor, { armMinutes: 1440 });
    assert.equal(sup.status, 403);
    assert.equal(sup.json.code, 'ARMING_NOT_PERMITTED');
    assert.equal((await register(supervisor, { projectId: undefined })).status, 201, 'supervisors can still register without arming');
    assert.equal((await register(engineer, { armMinutes: 1441 })).status, 400);
    const plain = await register(engineer, { armMinutes: 0 });
    assert.equal(dev(plain.json.controller._id).controller.provisioningStatus, 'UNPROVISIONED');
  });

  test('first bootstrap captures and locks MAC + ICCID (audited); later boots must match', async () => {
    const reg = await register(engineer, { armMinutes: 60 });
    const imei = dev(reg.json.controller._id).gsm.imei;
    const b = body(imei);
    const ok = await bootstrap(b, token.secret);
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const c = dev(reg.json.controller._id).controller;
    assert.equal(c.macAddress, b.macAddress);
    assert.equal(c.simIccid, b.iccid);
    const log = logsFor('CONTROLLER_HARDWARE_IDENTITY_CAPTURED').pop();
    assert.deepEqual(log.details.captured, ['macAddress', 'simIccid']);
    assert.equal(log.before.macAddress, null);
    assert.equal(log.after.macAddress, b.macAddress);
    assert.deepEqual(logsFor('CONTROLLER_BOOTSTRAPPED').pop().details.captured, ['macAddress', 'simIccid']);

    await call('POST', `/api/controllers/${reg.json.controller._id}/reset-provisioning`, engineer, { reason: 'Lock check after capture' });
    const otherMac = await bootstrap({ ...b, macAddress: randomMac() }, token.secret);
    assert.equal(otherMac.json.code, 'HARDWARE_IDENTITY_MISMATCH');
    assert.deepEqual(otherMac.json.mismatched, ['macAddress']);
    const noIccid = await bootstrap({ ...b, iccid: undefined }, token.secret);
    assert.equal(noIccid.json.code, 'HARDWARE_IDENTITY_MISMATCH', 'captured ICCID is now required');
    assert.equal((await bootstrap(b, token.secret)).status, 200, 'the original board still works');
  });

  test('a MAC already owned by another controller is refused before any token use and is not captured', async () => {
    const owner = await register(engineer, { macAddress: 'A4:CF:12:AA:BB:01' });
    assert.equal(owner.status, 201);
    const reg = await register(engineer, { armMinutes: 60 });
    const imei = dev(reg.json.controller._id).gsm.imei;
    const used = tok(token.id).usedCount;
    const r = await bootstrap(body(imei, { macAddress: 'a4cf12aabb01' }), token.secret);
    assert.equal(r.status, 409);
    assert.equal(r.json.code, 'HARDWARE_IDENTITY_MISMATCH');
    assert.equal(r.json.reason, 'MAC_ALREADY_REGISTERED');
    assert.equal(tok(token.id).usedCount, used, 'no token use consumed');
    const c = dev(reg.json.controller._id).controller;
    assert.equal(c.macAddress, undefined, 'nothing captured');
    assert.equal(c.provisioningStatus, 'ARMED', 'still armed for the right board');
    assert.equal(c.mqttPasswordHash, undefined);
    assert.ok(logsFor('CONTROLLER_BOOTSTRAP_IDENTITY_MISMATCH').some((l) => l.details.reason === 'mac_registered_to_another_controller'));
  });

  test('a unique-index race on the captured MAC refunds the token use', async () => {
    const reg = await register(engineer, { armMinutes: 60 });
    const imei = dev(reg.json.controller._id).gsm.imei;
    const used = tok(token.id).usedCount;
    const orig = NetworkDevice.findOneAndUpdate;
    (NetworkDevice as any).findOneAndUpdate = async () => { throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 }); };
    try {
      const r = await bootstrap(body(imei), token.secret);
      assert.equal(r.status, 409);
      assert.equal(r.json.reason, 'MAC_ALREADY_REGISTERED');
    } finally { (NetworkDevice as any).findOneAndUpdate = orig; }
    assert.equal(tok(token.id).usedCount, used);
  });
});

// ─── Socket room ──────────────────────────────────────────────────────────────

describe('pending inbox socket room', () => {
  const fakeSocket = (userId: string) => {
    const rooms: string[] = [];
    return { rooms, socket: { data: { userId }, join: (r: string) => { rooms.push(r); }, leave: () => undefined, on: () => undefined } };
  };
  test('engineering roles join; others and disabled accounts are refused', async () => {
    const e = fakeSocket(String(engineer._id));
    assert.deepEqual(await joinProvisioningInbox(e.socket), { ok: true });
    assert.deepEqual(e.rooms, [PENDING_INBOX_ROOM]);
    const s = fakeSocket(String(supervisor._id));
    assert.deepEqual(await joinProvisioningInbox(s.socket), { ok: false, error: 'forbidden' });
    assert.deepEqual(s.rooms, []);
    const disabled = await mkUser('admin', { isActive: false });
    assert.deepEqual(await joinProvisioningInbox(fakeSocket(String(disabled._id)).socket), { ok: false, error: 'unauthorized' });
    assert.deepEqual(await joinProvisioningInbox(fakeSocket('nope').socket), { ok: false, error: 'unauthorized' });
  });
});

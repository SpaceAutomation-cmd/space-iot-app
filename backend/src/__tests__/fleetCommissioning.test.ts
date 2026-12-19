/**
 * Fleet commissioning — versioned board profiles (CRUD, clone, immutability, unsafe GPIO rules,
 * audit), scoped provisioning batch tokens (expiry, max uses, revocation, hash-only storage),
 * zero-touch bootstrap (happy path, hardware identity / pinout mismatch, arming window,
 * already-provisioned recovery flag, token refund, scope), Reset Provisioning (reason, MQTT
 * disconnect, re-bootstrap, hardware swap) and bulk CSV import (dry run, import, RBAC, audit).
 * In-memory models; nothing reaches a broker.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
process.env.MQTT_MODE = 'local';
process.env.CONTROLLER_MQTT_PUBLIC_HOST = 'mqtt.example.test';
process.env.CONTROLLER_MQTT_PUBLIC_PORT = '8883';
process.env.BOOTSTRAP_RATE_LIMIT_PER_IMEI = '1000';   // the rate-limit test lowers it

import controllerRoutes from '../routes/controllerRoutes';
import bootstrapRoutes from '../routes/bootstrapRoutes';
import boardProfileRoutes from '../routes/boardProfileRoutes';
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
import {
  DEFAULT_PROFILE, canonicalPins, normalizeIccid, normalizeMac, pinoutHash, validatePins, BoardPins,
} from '../services/boardProfiles';
import { effectiveProvisioningStatus, hashProvisioningToken } from '../services/provisioning';
import { ensureDefaultBoardProfile } from '../controllers/boardProfileController';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';
import { validImei } from './helpers/registration';

/** The firmware's own pin map — also pinned in frontend/tests/fleet.test.mjs (same canonical form). */
const V1_HASH = '5d4564064bd056788ff18dbda326465205b467c0f47e901d108afb6504c70106';
const clonePins = (): BoardPins => JSON.parse(JSON.stringify(DEFAULT_PROFILE.pins));

describe('board pin rules and pinout hash (pure)', () => {
  test('the seeded v1.0 map matches the firmware and is valid', () => {
    assert.deepEqual(validatePins(DEFAULT_PROFILE.pins), { errors: [], warnings: [] });
    assert.equal(pinoutHash(DEFAULT_PROFILE.pins), V1_HASH);
    assert.deepEqual(DEFAULT_PROFILE.pins.do.map((p) => p.gpio), [18, 19, 21, 22]);
  });

  test('unsafe GPIOs are rejected: flash 6–11, input-only 34–39 as outputs, duplicates, non-DAC AO, no internal pulls on 34–39', () => {
    const codes = (mut: (p: BoardPins) => void) => { const p = clonePins(); mut(p); return validatePins(p).errors.map((e) => e.code); };
    assert.ok(codes((p) => { p.do[0].gpio = 6; }).includes('GPIO_FLASH_RESERVED'));
    assert.ok(codes((p) => { p.di[0].gpio = 11; }).includes('GPIO_FLASH_RESERVED'));
    assert.ok(codes((p) => { p.do[1].gpio = 34; }).includes('GPIO_INPUT_ONLY'));
    assert.ok(codes((p) => { p.modem.txGpio = 39; }).includes('GPIO_INPUT_ONLY'));
    assert.ok(codes((p) => { p.do[2].gpio = 18; }).includes('GPIO_DUPLICATE'));
    assert.ok(codes((p) => { p.modem.rxGpio = 25; }).includes('GPIO_DUPLICATE'));
    assert.ok(codes((p) => { p.ao[0].gpio = 27; }).includes('AO_REQUIRES_DAC'));
    assert.ok(codes((p) => { p.di[2].pullup = true; }).includes('NO_INTERNAL_PULL'));
    assert.ok(codes((p) => { p.di[0].gpio = 24; }).includes('GPIO_INVALID'));
    assert.ok(codes((p) => { p.do[0].channel = 'DO9'; }).includes('CHANNEL_ORDER'));
    assert.ok(!codes((p) => { p.ai.pop(); }).includes('CHANNEL_COUNT'), '0-to-N I/O: fewer channels than 4/4/2/2 are allowed');
    assert.ok(codes((p) => { p.ao.push({ channel: 'AO3', gpio: 27 }); }).includes('CHANNEL_COUNT'), 'at most 2 AO');
    assert.ok(codes((p) => { p.di = []; p.do = []; p.ai = []; p.ao = []; }).includes('IO_REQUIRED'), 'at least one channel');
    const strap = clonePins(); strap.do[0].gpio = 5;
    assert.equal(validatePins(strap).errors.length, 0);
    assert.equal(validatePins(strap).warnings[0].code, 'GPIO_STRAPPING');
  });

  test('hash depends only on the pin map', () => {
    const p = clonePins();
    p.do[0].gpio = 23;
    assert.notEqual(pinoutHash(p), V1_HASH);
    const same = clonePins();
    (same.do[0] as any).activeLow = false;          // explicit default ≡ omitted
    assert.equal(pinoutHash(same), V1_HASH);
    assert.equal(canonicalPins(same), canonicalPins(DEFAULT_PROFILE.pins));
  });

  test('hardware identifiers are normalized', () => {
    assert.equal(normalizeMac('aa-bb-cc-dd-ee-0f'), 'AA:BB:CC:DD:EE:0F');
    assert.equal(normalizeMac('AABBCCDDEE0F'), 'AA:BB:CC:DD:EE:0F');
    assert.equal(normalizeMac('00:00:00:00:00:00'), null);
    assert.equal(normalizeMac('zz:bb:cc:dd:ee:ff'), null);
    assert.equal(normalizeIccid('8991 1012 3456 7890 123F'), '8991101234567890123');
    assert.equal(normalizeIccid('1234'), null);
    assert.equal(effectiveProvisioningStatus({ credentialsIssuedAt: new Date() }), 'PROVISIONED');
    assert.equal(effectiveProvisioningStatus({}), 'UNPROVISIONED');
  });
});

// ─── HTTP ─────────────────────────────────────────────────────────────────────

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
let server: http.Server;
let base = '';
let admin: any, engineer: any, supervisor: any;
let alpha: any, northPlant: any, siteA: any, beta: any;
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

before(async () => {
  restores.push(
    installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands), installStubs(ActivityLog, logs),
    installStubs(BoardProfile, profiles), installStubs(ProvisioningToken, tokens), installStubs(PendingController, pendings),
    installStubs(Project, projects), installStubs(Plant, plants), installStubs(Site, sites),
  );
  controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined });
  const app = express();
  app.set('trust proxy', false);
  app.use('/api/controllers/bootstrap', bootstrapRoutes);
  app.use('/api/controllers/bulk-import', express.json({ limit: '1mb' }));
  app.use(express.json());
  app.use('/api/controllers', controllerRoutes);
  app.use('/api/board-profiles', boardProfileRoutes);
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
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  controllerService.reset();
  restores.forEach((r) => r());
  for (const k of ['MQTT_MODE', 'CONTROLLER_MQTT_PUBLIC_HOST', 'CONTROLLER_MQTT_PUBLIC_PORT', 'BOOTSTRAP_RATE_LIMIT_PER_IMEI']) delete process.env[k];
});

describe('board profile library API', () => {
  test('default v1.0 is seeded once; everyone can read it', async () => {
    assert.equal(await ensureDefaultBoardProfile(), 'created');
    assert.equal(await ensureDefaultBoardProfile(), 'exists');
    const list = await call('GET', '/api/board-profiles', supervisor);
    assert.equal(list.status, 200);
    v1 = list.json.profiles[0];
    assert.equal(v1.code, 'SPACEIOT_4G_IO');
    assert.equal(v1.hardwareRevision, 'v1.0');
    assert.equal(v1.pinoutHash, V1_HASH);
    assert.equal(v1.isDefault, true);
    assert.equal(v1.controllers, 0);
  });

  test('create: engineers only, pins validated, hash computed server-side, duplicates refused, audited', async () => {
    const pins = clonePins();
    pins.do = [{ channel: 'DO1', gpio: 23 }, { channel: 'DO2', gpio: 27 }, { channel: 'DO3', gpio: 4 }, { channel: 'DO4', gpio: 13 }];
    const body = { code: 'acme_io', hardwareRevision: 'v1.0', name: 'ACME board', pins };
    assert.equal((await call('POST', '/api/board-profiles', supervisor, body)).status, 403);
    assert.ok(logsFor('ACCESS_DENIED').some((l) => l.module === 'board_profiles'));
    const r = await call('POST', '/api/board-profiles', engineer, { ...body, pinoutHash: 'f'.repeat(64) });
    assert.equal(r.status, 400, 'client-supplied hash is not accepted');
    const ok = await call('POST', '/api/board-profiles', engineer, body);
    assert.equal(ok.status, 201);
    assert.equal(ok.json.profile.code, 'ACME_IO');
    assert.equal(ok.json.profile.pinoutHash, pinoutHash(pins));
    assert.equal((await call('POST', '/api/board-profiles', engineer, body)).json.code, 'DUPLICATE_REVISION');
    const unsafe = await call('POST', '/api/board-profiles', engineer, { ...body, hardwareRevision: 'v9.0', pins: { ...pins, do: [{ channel: 'DO1', gpio: 7 }, { channel: 'DO2', gpio: 37 }, { channel: 'DO3', gpio: 4 }, { channel: 'DO4', gpio: 13 }] } });
    assert.equal(unsafe.status, 400);
    assert.equal(unsafe.json.code, 'PIN_VALIDATION_FAILED');
    assert.deepEqual(unsafe.json.errors.map((e: any) => e.code).sort(), ['GPIO_FLASH_RESERVED', 'GPIO_INPUT_ONLY']);
    assert.equal(logsFor('BOARD_PROFILE_CREATED').pop().after.code, 'ACME_IO');
  });

  test('pins are frozen once a controller uses the revision; clone creates a new revision; delete is guarded', async () => {
    const acme = (await call('GET', '/api/board-profiles', engineer)).json.profiles.find((p: any) => p.code === 'ACME_IO');
    // Unused: pins may change (hash recomputed, audited before/after).
    const pins = acme.pins;
    pins.do[3].gpio = 14;
    const edit = await call('PATCH', `/api/board-profiles/${acme.id}`, engineer, { pins });
    assert.equal(edit.status, 200);
    assert.notEqual(edit.json.profile.pinoutHash, acme.pinoutHash);
    assert.equal(logsFor('BOARD_PROFILE_UPDATED').pop().before.pinoutHash, acme.pinoutHash);
    assert.equal((await call('PATCH', `/api/board-profiles/${acme.id}`, engineer, { hardwareRevision: 'v3' })).status, 400, 'revision label immutable');

    // In use → frozen.
    await seed(devices, { owner: engineer._id, name: 'uses acme', protocol: 'gsm', controller: { controllerId: 'c4g-acacacacacacacac', model: 'io-4di4do-2ai2ao', rejectedTelemetryCount: 0, boardProfileId: new mongoose.Types.ObjectId(acme.id) } });
    pins.do[3].gpio = 15;
    const frozen = await call('PATCH', `/api/board-profiles/${acme.id}`, engineer, { pins });
    assert.equal(frozen.status, 409);
    assert.equal(frozen.json.code, 'PROFILE_IN_USE_CLONE_REQUIRED');
    assert.equal((await call('PATCH', `/api/board-profiles/${acme.id}`, engineer, { name: 'ACME board (field units)' })).status, 200, 'metadata still editable');
    assert.equal((await call('DELETE', `/api/board-profiles/${acme.id}`, admin)).json.code, 'PROFILE_IN_USE');

    const clone = await call('POST', `/api/board-profiles/${acme.id}/clone`, engineer, { hardwareRevision: 'v2.0', pins });
    assert.equal(clone.status, 201);
    assert.equal(clone.json.profile.hardwareRevision, 'v2.0');
    assert.equal(clone.json.profile.clonedFrom, acme.id);
    assert.equal(clone.json.profile.pinoutHash, pinoutHash(pins));
    assert.equal(logsFor('BOARD_PROFILE_CLONED').pop().details.pinsChanged, true);
    assert.equal((await call('POST', `/api/board-profiles/${acme.id}/clone`, engineer, { hardwareRevision: 'v2.0' })).json.code, 'DUPLICATE_REVISION');

    const unused = await call('DELETE', `/api/board-profiles/${clone.json.profile.id}`, engineer);
    assert.equal(unused.status, 200);
    assert.equal(logsFor('BOARD_PROFILE_DELETED').pop().before.hardwareRevision, 'v2.0');
    // Archiving clears "default"; an archived profile cannot become default.
    const arch = await call('PATCH', `/api/board-profiles/${acme.id}`, engineer, { status: 'archived', isDefault: true });
    assert.equal(arch.status, 400);
  });
});

describe('provisioning batch tokens', () => {
  const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

  test('created once (raw token never stored), scoped, bounded expiry and uses; engineers must scope', async () => {
    const r = await call('POST', '/api/provisioning-tokens', engineer, { name: 'Alpha batch 1', expiresAt: inHours(24), maxUses: 50, projectId: String(alpha._id) });
    assert.equal(r.status, 201);
    assert.match(r.json.secret, /^spt_[A-Za-z0-9_-]{43}$/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const stored = tok(r.json.token.id);
    assert.equal(stored.tokenHash, hashProvisioningToken(r.json.secret));
    assert.ok(!JSON.stringify(stored).includes(r.json.secret), 'raw token not stored');
    assert.ok(!JSON.stringify(logsFor('PROVISIONING_TOKEN_CREATED')).includes(r.json.secret), 'raw token not logged');
    assert.equal(r.json.token.scope.names.project, 'Alpha Project');
    const list = await call('GET', '/api/provisioning-tokens', engineer);
    assert.ok(!JSON.stringify(list.json).includes('sha256:'), 'hash not exposed');
    assert.equal(list.json.tokens[0].usedCount, 0);

    assert.equal((await call('POST', '/api/provisioning-tokens', engineer, { name: 'fleet', expiresAt: inHours(1), maxUses: 5 })).json.code, 'SCOPE_REQUIRED');
    assert.equal((await call('POST', '/api/provisioning-tokens', admin, { name: 'fleet', expiresAt: inHours(1), maxUses: 5 })).status, 201, 'admins may create fleet-wide tokens');
    for (const bad of [
      { name: 'x', expiresAt: inHours(24 * 8), maxUses: 5, projectId: String(alpha._id) },
      { name: 'x', expiresAt: new Date(Date.now() + 60_000).toISOString(), maxUses: 5, projectId: String(alpha._id) },
      { name: 'x', expiresAt: inHours(1), maxUses: 1001, projectId: String(alpha._id) },
      { name: 'x', expiresAt: inHours(1), maxUses: 0, projectId: String(alpha._id) },
    ]) assert.equal((await call('POST', '/api/provisioning-tokens', engineer, bad)).status, 400, JSON.stringify(bad));
    assert.equal((await call('POST', '/api/provisioning-tokens', supervisor, { name: 'x', expiresAt: inHours(1), maxUses: 1, projectId: String(alpha._id) })).status, 403);
  });

  test('revocation is immediate and audited', async () => {
    const r = await call('POST', '/api/provisioning-tokens', admin, { name: 'to revoke', expiresAt: inHours(2), maxUses: 3 });
    const rv = await call('POST', `/api/provisioning-tokens/${r.json.token.id}/revoke`, admin);
    assert.equal(rv.json.token.state, 'revoked');
    assert.equal(logsFor('PROVISIONING_TOKEN_REVOKED').pop().after.state, 'revoked');
    assert.equal((await call('POST', `/api/provisioning-tokens/${r.json.token.id}/revoke`, engineer)).status, 404, 'engineers only see their own tokens');
  });
});

// ─── Bootstrap / reset ─────────────────────────────────────────────────────────

const MAC = 'A4:CF:12:34:56:78';
const ICCID = '89911012345678901234';
let fleetToken = '';
let fleetTokenId = '';
let ctrl: any;
let imei = '';
const bootstrapBody = (over: Record<string, unknown> = {}) => ({
  imei, macAddress: 'a4cf12345678', iccid: ICCID, boardProfileCode: 'SPACEIOT_4G_IO', hardwareRevision: 'v1.0', pinoutHash: V1_HASH, firmwareVersion: 'spaceiot-4gio-3.0.0', ...over,
});
const bootstrap = (body: unknown, token = fleetToken) => call('POST', '/api/controllers/bootstrap', undefined, body, token ? { 'X-Provisioning-Token': token } : {});

describe('zero-touch bootstrap', () => {
  before(async () => {
    const t = await call('POST', '/api/provisioning-tokens', engineer, { name: 'Alpha field batch', expiresAt: new Date(Date.now() + 86_400_000).toISOString(), maxUses: 10, projectId: String(alpha._id) });
    fleetToken = t.json.secret;
    fleetTokenId = t.json.token.id;
    imei = validImei();
    const reg = await call('POST', '/api/controllers', engineer, {
      name: 'Pump House 7', assetId: 'PH-007', model: 'io-4di4do-2ai2ao', communicationType: '4G', imei, siteId: String(siteA._id),
      boardProfileId: v1.id, macAddress: MAC, simIccid: ICCID, apn: 'iot.example',
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.json));
    ctrl = reg.json.controller;
    assert.equal(ctrl.controller.expectedPinoutHash, V1_HASH);
    assert.equal(ctrl.controller.macAddress, MAC);
    assert.equal(ctrl.controller.provisioningStatus, 'UNPROVISIONED');
  });

  test('refused while not armed; arming is engineer-only and time-bound', async () => {
    const r = await bootstrap(bootstrapBody());
    assert.equal(r.status, 409);
    assert.equal(r.json.code, 'PROVISIONING_NOT_ARMED');
    assert.equal(tok(fleetTokenId).usedCount, 0, 'no token use consumed');
    assert.equal((await call('POST', `/api/controllers/${ctrl._id}/arm-provisioning`, supervisor, {})).status, 404, 'not the owner');
    const own = await seed(devices, { owner: supervisor._id, name: 'sup', protocol: 'gsm', controller: { controllerId: 'c4g-5050505050505050', model: 'io-4di4do-2ai2ao', rejectedTelemetryCount: 0 } });
    assert.equal((await call('POST', `/api/controllers/${own._id}/arm-provisioning`, supervisor, {})).status, 403, 'owner without an engineering role');
    assert.equal((await call('POST', `/api/controllers/${ctrl._id}/arm-provisioning`, engineer, { minutes: 1441 })).status, 400);
    const arm = await call('POST', `/api/controllers/${ctrl._id}/arm-provisioning`, engineer, { minutes: 15 });
    assert.equal(arm.status, 200);
    assert.equal(arm.json.provisioningStatus, 'ARMED');
    assert.equal(logsFor('CONTROLLER_PROVISIONING_ARMED').pop().after.provisioningStatus, 'ARMED');
    // Expired window → refused.
    dev(ctrl._id).controller.provisioningArmedUntil = new Date(Date.now() - 1000);
    assert.equal((await bootstrap(bootstrapBody())).json.code, 'PROVISIONING_NOT_ARMED');
    await call('POST', `/api/controllers/${ctrl._id}/arm-provisioning`, engineer, { minutes: 15 });
  });

  test('bad / missing tokens, unknown IMEI, wrong MAC and a different PCB revision are refused (mismatch audited)', async () => {
    assert.equal((await bootstrap(bootstrapBody(), '')).json.code, 'INVALID_PROVISIONING_TOKEN');
    assert.equal((await bootstrap(bootstrapBody(), `spt_${'A'.repeat(43)}`)).status, 401);
    const unknown = await bootstrap(bootstrapBody({ imei: validImei() }));
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.code, 'CONTROLLER_PENDING_APPROVAL', 'unregistered IMEI + valid token → Plug & Approve inbox');
    const mac = await bootstrap(bootstrapBody({ macAddress: 'A4:CF:12:00:00:01' }));
    assert.equal(mac.json.code, 'HARDWARE_IDENTITY_MISMATCH');
    assert.deepEqual(mac.json.mismatched, ['macAddress']);
    assert.equal((await bootstrap(bootstrapBody({ iccid: undefined }))).json.code, 'HARDWARE_IDENTITY_MISMATCH', 'stored ICCID must be reported');
    const pcb = await bootstrap(bootstrapBody({ hardwareRevision: 'v2.0', pinoutHash: 'a'.repeat(64) }));
    assert.equal(pcb.status, 409);
    assert.equal(pcb.json.code, 'HARDWARE_PROFILE_MISMATCH');
    assert.equal(pcb.json.expected.hardwareRevision, 'v1.0');
    const hashOnly = await bootstrap(bootstrapBody({ pinoutHash: 'b'.repeat(64) }));
    assert.equal(hashOnly.json.code, 'HARDWARE_PROFILE_MISMATCH', 'same label, different pins');
    const log = logsFor('CONTROLLER_BOOTSTRAP_PROFILE_MISMATCH').pop();
    assert.equal(log.details.expected.pinoutHash, V1_HASH.slice(0, 12));
    assert.equal(log.userRole, 'system');
    assert.equal(dev(ctrl._id).controller.lastReportedPinoutHash, 'b'.repeat(64));
    assert.equal(tok(fleetTokenId).usedCount, 0, 'refusals never consume a token use');
    assert.equal((await bootstrap({ ...bootstrapBody(), extra: 1 })).status, 400);
  });

  test('a token scoped to another project cannot provision this controller', async () => {
    const other = await call('POST', '/api/provisioning-tokens', admin, { name: 'beta only', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), maxUses: 5, projectId: String(beta._id) });
    const r = await bootstrap(bootstrapBody(), other.json.secret);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'TOKEN_SCOPE_MISMATCH');
  });

  test('a failed claim refunds the token use', async () => {
    const orig = NetworkDevice.findOneAndUpdate;
    (NetworkDevice as any).findOneAndUpdate = async () => null;   // e.g. the window closed concurrently
    try {
      const r = await bootstrap(bootstrapBody());
      assert.equal(r.json.code, 'PROVISIONING_NOT_ARMED');
    } finally { (NetworkDevice as any).findOneAndUpdate = orig; }
    assert.equal(tok(fleetTokenId).usedCount, 0);
    assert.equal(tok(fleetTokenId).remainingUses, 10);
  });

  test('happy path: unique credentials, PROVISIONED, token use consumed, audited, no secrets logged', async () => {
    const r = await bootstrap(bootstrapBody());
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.json.ctrlId, ctrl.controller.controllerId);
    assert.equal(r.json.mqttHost, 'mqtt.example.test');
    assert.equal(r.json.mqttPort, 8883);
    assert.equal(r.json.apn, 'iot.example');
    assert.deepEqual(r.json.topics, { state: `controllers/${r.json.ctrlId}/state`, cmd: `controllers/${r.json.ctrlId}/cmd`, ack: `controllers/${r.json.ctrlId}/ack` });
    const c = dev(ctrl._id).controller;
    assert.ok(await verifySecret(r.json.mqttPassword, c.mqttPasswordHash), 'stored hash matches the issued password');
    assert.equal(c.provisioningStatus, 'PROVISIONED');
    assert.equal(c.provisioningArmedUntil, null);
    assert.equal(c.bootstrapCount, 1);
    assert.equal(c.lastReportedFirmwareVersion, 'spaceiot-4gio-3.0.0');
    assert.equal(tok(fleetTokenId).usedCount, 1);
    const log = logsFor('CONTROLLER_BOOTSTRAPPED').pop();
    assert.equal(log.after.provisioningStatus, 'PROVISIONED');
    assert.ok(!JSON.stringify(logs.docs).includes(r.json.mqttPassword), 'password never logged');
    assert.ok(!JSON.stringify(logs.docs).includes(fleetToken), 'token never logged');
  });

  test('already provisioned: NO credentials, recovery flag set and audited', async () => {
    const before = dev(ctrl._id).controller.mqttPasswordHash;
    const r = await bootstrap(bootstrapBody());
    assert.equal(r.status, 409);
    assert.equal(r.json.code, 'ALREADY_PROVISIONED');
    assert.equal(r.json.mqttPassword, undefined);
    assert.equal(dev(ctrl._id).controller.mqttPasswordHash, before, 'credential unchanged');
    assert.ok(dev(ctrl._id).controller.recoveryRequestedAt instanceof Date);
    assert.ok(logsFor('BOOTSTRAP_RECOVERY_REQUESTED').length >= 1);
    assert.equal(tok(fleetTokenId).usedCount, 1, 'no token use consumed');
    assert.equal((await call('POST', `/api/controllers/${ctrl._id}/arm-provisioning`, engineer, {})).json.code, 'USE_RESET_PROVISIONING');
    const detail = await call('GET', `/api/controllers/${ctrl._id}`, engineer);
    assert.ok(detail.json.controller.controller.recoveryRequestedAt, 'recovery flag visible to the UI');
    assert.equal(detail.json.controller.controller.mqttPasswordHash, undefined);
  });

  test('Reset Provisioning: reason required, credentials revoked, live session closed, re-bootstrap issues a new password', async () => {
    assert.equal((await call('POST', `/api/controllers/${ctrl._id}/reset-provisioning`, engineer, {})).status, 400);
    const own = devices.docs.find((d) => d.controller?.controllerId === 'c4g-5050505050505050');
    assert.equal((await call('POST', `/api/controllers/${own._id}/reset-provisioning`, supervisor, { reason: 'NVS lost' })).status, 403);
    const closed: string[] = [];
    const orig = controllerService.disconnectSession.bind(controllerService);
    controllerService.disconnectSession = (id: string) => { closed.push(id); return true; };
    let r;
    try {
      r = await call('POST', `/api/controllers/${ctrl._id}/reset-provisioning`, engineer, { reason: 'Field unit lost NVS after brown-out', armMinutes: 20 });
    } finally { controllerService.disconnectSession = orig; }
    assert.equal(r.status, 200);
    assert.equal(r.json.sessionClosed, true);
    assert.deepEqual(closed, [ctrl.controller.controllerId]);
    const c = dev(ctrl._id).controller;
    assert.equal(c.mqttPasswordHash, undefined, 'old credential revoked');
    assert.equal(c.provisioningStatus, 'REPROVISION_ARMED');
    assert.equal(c.recoveryRequestedAt, null);
    const log = logsFor('CONTROLLER_PROVISIONING_RESET').pop();
    assert.equal(log.details.reason, 'Field unit lost NVS after brown-out');
    assert.equal(log.before.provisioningStatus, 'PROVISIONED');
    assert.equal(log.after.provisioningStatus, 'REPROVISION_ARMED');

    const again = await bootstrap(bootstrapBody());
    assert.equal(again.status, 200);
    assert.ok(await verifySecret(again.json.mqttPassword, dev(ctrl._id).controller.mqttPasswordHash));
    assert.equal(dev(ctrl._id).controller.bootstrapCount, 2);
    assert.equal(logsFor('CONTROLLER_BOOTSTRAPPED').pop().details.reprovision, true);
  });

  test('hardware swap: reset records the new MAC; the old board is then refused', async () => {
    const r = await call('POST', `/api/controllers/${ctrl._id}/reset-provisioning`, engineer, { reason: 'Board replaced after lightning damage', macAddress: 'a4-cf-12-99-99-99' });
    assert.equal(r.status, 200);
    assert.equal(dev(ctrl._id).controller.macAddress, 'A4:CF:12:99:99:99');
    assert.deepEqual(logsFor('CONTROLLER_PROVISIONING_RESET').pop().details.hardwareSwap, ['macAddress']);
    assert.equal((await bootstrap(bootstrapBody())).json.code, 'HARDWARE_IDENTITY_MISMATCH');
    assert.equal((await bootstrap(bootstrapBody({ macAddress: 'A4:CF:12:99:99:99' }))).status, 200);
  });

  test('revoked / exhausted / expired tokens; cloud broker mode; per-IMEI rate limit', async () => {
    const one = await call('POST', '/api/provisioning-tokens', engineer, { name: 'single', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), maxUses: 1, projectId: String(alpha._id) });
    await call('POST', `/api/controllers/${ctrl._id}/reset-provisioning`, engineer, { reason: 'Exhaustion test run' });
    assert.equal((await bootstrap(bootstrapBody({ macAddress: 'A4:CF:12:99:99:99' }), one.json.secret)).status, 200);
    await call('POST', `/api/controllers/${ctrl._id}/reset-provisioning`, engineer, { reason: 'Exhaustion test run 2' });
    assert.equal((await bootstrap(bootstrapBody({ macAddress: 'A4:CF:12:99:99:99' }), one.json.secret)).json.code, 'INVALID_PROVISIONING_TOKEN', 'max uses reached');
    await call('POST', `/api/provisioning-tokens/${fleetTokenId}/revoke`, engineer);
    assert.equal((await bootstrap(bootstrapBody({ macAddress: 'A4:CF:12:99:99:99' }))).status, 401, 'revoked');
    const exp = await call('POST', '/api/provisioning-tokens', engineer, { name: 'expiring', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), maxUses: 5, projectId: String(alpha._id) });
    tok(exp.json.token.id).expiresAt = new Date(Date.now() - 1000);
    assert.equal((await bootstrap(bootstrapBody({ macAddress: 'A4:CF:12:99:99:99' }), exp.json.secret)).status, 401, 'expired');
    assert.ok(logsFor('CONTROLLER_BOOTSTRAP_DENIED').some((l) => l.details.reason === 'token_expired'));

    process.env.MQTT_MODE = 'cloud';
    try { assert.equal((await bootstrap(bootstrapBody())).json.code, 'BOOTSTRAP_REQUIRES_LOCAL_BROKER'); } finally { process.env.MQTT_MODE = 'local'; }

    process.env.BOOTSTRAP_RATE_LIMIT_PER_IMEI = '3';
    const flood = validImei();
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await bootstrap(bootstrapBody({ imei: flood }))).status);
    assert.deepEqual(codes.slice(-2), [429, 429]);
  });
});

// ─── Bulk import ──────────────────────────────────────────────────────────────

describe('bulk CSV import', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    controllerId: `BLK-${crypto.randomBytes(3).toString('hex').toUpperCase()}`, name: 'Bulk unit', imei: validImei(),
    macAddress: `02:00:00:${crypto.randomBytes(3).toString('hex').match(/../g)!.join(':')}`, simIccid: '',
    projectCode: 'ALPHA', plantCode: 'NORTH', siteCode: 'VA', boardProfileCode: 'SPACEIOT_4G_IO', hardwareRevision: 'v1.0', apn: 'iot.example', armMinutes: '60',
    ...over,
  });

  test('dry run validates every row and creates nothing; real import creates only valid rows; audited', async () => {
    const dupImei = validImei();
    const rows = [
      row(), row({ armMinutes: '' }),
      row({ imei: '123' }),                                     // bad IMEI
      row({ imei: dupImei }), row({ imei: dupImei }),           // duplicate in file (second fails)
      row({ projectCode: 'NOPE' }),                             // unknown project
      row({ hardwareRevision: 'v7.7' }),                        // unknown revision
      row({ controllerId: 'PH-007' }),                          // already registered
      row({ macAddress: 'not-a-mac' }),
      row({ siteCode: 'VA', plantCode: '', armMinutes: '0' }),  // plant derived from site; 0 = not armed
    ];
    const before = devices.docs.length;
    const dry = await call('POST', '/api/controllers/bulk-import', engineer, { dryRun: true, rows });
    assert.equal(dry.status, 200);
    assert.equal(dry.json.total, 10);
    assert.equal(dry.json.valid, 4);
    assert.equal(dry.json.invalid, 6);
    assert.equal(dry.json.created, 0);
    assert.equal(devices.docs.length, before, 'dry run creates nothing');
    const byRow = new Map(dry.json.rows.map((r: any) => [r.row, r]));
    assert.match((byRow.get(3) as any).errors.join(), /imei/);
    assert.match((byRow.get(5) as any).errors.join(), /duplicated in this file/);
    assert.match((byRow.get(6) as any).errors.join(), /unknown project NOPE/);
    assert.match((byRow.get(7) as any).errors.join(), /v7\.7 not found/);
    assert.match((byRow.get(8) as any).errors.join(), /already registered/);
    assert.equal(logsFor('CONTROLLER_BULK_IMPORT_VALIDATED').pop().details.invalid, 6);

    const real = await call('POST', '/api/controllers/bulk-import', engineer, { rows });
    assert.equal(real.status, 201);
    assert.equal(real.json.created, 4);
    assert.equal(devices.docs.length, before + 4);
    const first = dev(real.json.rows[0].deviceId);
    assert.equal(first.controller.provisioningStatus, 'ARMED');
    assert.ok(first.controller.provisioningArmedUntil > new Date());
    assert.equal(first.controller.expectedPinoutHash, V1_HASH);
    assert.equal(String(first.controller.registration.siteId), String(siteA._id));
    assert.equal(first.controller.registration.plantName, 'North PH');
    assert.equal(String(first.owner), String(engineer._id));
    // armMinutes blank → auto-armed for 24 h; 0 → registered without arming.
    const auto = dev(real.json.rows[1].deviceId).controller;
    assert.equal(auto.provisioningStatus, 'ARMED');
    assert.ok(Math.abs(new Date(auto.provisioningArmedUntil).getTime() - (Date.now() + 1440 * 60_000)) < 60_000);
    assert.equal(dev(real.json.rows[9].deviceId).controller.provisioningStatus, 'UNPROVISIONED');
    assert.equal(logsFor('CONTROLLER_BULK_IMPORT').pop().details.created, 4);
    // Re-importing the same file creates nothing (all duplicates now).
    assert.equal((await call('POST', '/api/controllers/bulk-import', engineer, { rows: rows.slice(0, 2) })).json.created, 0);
  });

  test('RBAC, batch size and unknown columns', async () => {
    assert.equal((await call('POST', '/api/controllers/bulk-import', supervisor, { dryRun: true, rows: [row()] })).status, 403);
    assert.equal((await call('POST', '/api/controllers/bulk-import', undefined, { dryRun: true, rows: [row()] })).status, 401);
    assert.equal((await call('POST', '/api/controllers/bulk-import', engineer, { dryRun: true, rows: Array.from({ length: 1001 }, () => row()) })).status, 400);
    assert.equal((await call('POST', '/api/controllers/bulk-import', engineer, { dryRun: true, rows: [{ ...row(), password: 'x' }] })).status, 400);
    // A project outside the engineer's scope is "unknown".
    const r = await call('POST', '/api/controllers/bulk-import', engineer, { dryRun: true, rows: [row({ projectCode: 'BETA', plantCode: '', siteCode: '' })] });
    assert.match(r.json.rows[0].errors.join(), /unknown project BETA/);
  });
});

/**
 * 0-to-N I/O for 4G controllers: board profiles with Only AI / Only DI / Only DO / custom mixes,
 * per-controller I/O counts (controller.io) at registration, telemetry with empty arrays for the
 * types a controller does not have, DO commands refused on a controller without DOs, and channel
 * configuration for 0..N channels. Legacy controllers (no controller.io) keep 4 DI / 4 DO / 2 AI / 2 AO.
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

import controllerRoutes from '../routes/controllerRoutes';
import boardProfileRoutes from '../routes/boardProfileRoutes';
import { User } from '../models/User';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ActivityLog } from '../models/ActivityLog';
import { BoardProfile } from '../models/BoardProfile';
import { ProvisioningToken } from '../models/ProvisioningToken';
import { signAccessToken } from '../utils/tokens';
import { ControllerService, ControllerServiceError, controllerService } from '../services/controllerService';
import {
  AVR_REFERENCE_PROFILE, BoardPins, CHANNEL_LIMITS, DEFAULT_PROFILE, pinoutHash, validatePins,
} from '../services/boardProfiles';
import {
  DEFAULT_IO, IO_LIMITS, effectiveIo, ioCountsOfPins, ioForProfile, normalizeIoCounts, parseTelemetry, stateTopic, validateCommand,
} from '../services/controllerProtocol';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';
import { regBody, TEST_PROJECT } from './helpers/registration';

/** Seeded reference profiles: their pinoutHash must never change. */
const V1_HASH = '5d4564064bd056788ff18dbda326465205b467c0f47e901d108afb6504c70106';
const AVR_HASH = '0916c883cf4952fe3040ef04b610713d69b7a9fa3d981691d42e4597ea5c3a12';

const MODEM = { rxGpio: 16, txGpio: 17 };
const ch = (prefix: string, gpios: number[]) => gpios.map((gpio, i) => ({ channel: `${prefix}${i + 1}`, gpio }));
/** ESP32 pin maps for the presets (all pass the ESP32 rules). */
const ONLY_AI: BoardPins = { di: [], do: [], ai: ch('AI', [32, 33, 34, 35]), ao: [], modem: MODEM };
const ONLY_DI: BoardPins = { di: [{ channel: 'DI1', gpio: 32, pulldown: true }, { channel: 'DI2', gpio: 33, pulldown: true }, { channel: 'DI3', gpio: 36 }, { channel: 'DI4', gpio: 39 }], do: [], ai: [], ao: [], modem: MODEM };
const ONLY_DO: BoardPins = { di: [], do: ch('DO', [18, 19, 21, 22]), ai: [], ao: [], modem: MODEM };
const CUSTOM: BoardPins = { di: [{ channel: 'DI1', gpio: 32, pulldown: true }, { channel: 'DI2', gpio: 33, pulldown: true }], do: ch('DO', [18, 19]), ai: ch('AI', [34]), ao: [], modem: MODEM };
const NONE: BoardPins = { di: [], do: [], ai: [], ao: [], modem: MODEM };

describe('board profiles: 0-to-N I/O (pure)', () => {
  test('Only AI (0/0/4/0), Only DI (4/0/0/0), Only DO (0/4/0/0) and Custom (2/2/1/0) pass the ESP32 pin rules', () => {
    for (const [name, pins] of [['Only AI', ONLY_AI], ['Only DI', ONLY_DI], ['Only DO', ONLY_DO], ['Custom', CUSTOM]] as const) {
      assert.deepEqual(validatePins(pins).errors, [], name);
    }
    assert.deepEqual(ioCountsOfPins(ONLY_AI), { di: 0, do: 0, ai: 4, ao: 0 });
    assert.deepEqual(ioCountsOfPins(ONLY_DI), { di: 4, do: 0, ai: 0, ao: 0 });
    assert.deepEqual(ioCountsOfPins(ONLY_DO), { di: 0, do: 4, ai: 0, ao: 0 });
    assert.deepEqual(ioCountsOfPins(CUSTOM), { di: 2, do: 2, ai: 1, ao: 0 });
  });

  test('all-zero I/O (0/0/0/0) is refused with IO_REQUIRED; more than the limit with CHANNEL_COUNT', () => {
    assert.deepEqual(validatePins(NONE).errors.map((e) => e.code), ['IO_REQUIRED']);
    const many = { ...NONE, ao: ch('AO', [25, 26, 27]) };
    assert.ok(validatePins(many).errors.some((e) => e.code === 'CHANNEL_COUNT'));
    assert.deepEqual(CHANNEL_LIMITS, { di: 16, do: 16, ai: 8, ao: 2 });
    assert.deepEqual({ ...IO_LIMITS }, { ...CHANNEL_LIMITS }, 'controller and board profile limits agree');
  });

  test('MCU rules still apply with fewer channels: input-only DO, non-ADC AI, duplicate with the modem UART', () => {
    const codes = (pins: BoardPins) => validatePins(pins).errors.map((e) => e.code);
    assert.ok(codes({ ...ONLY_DO, do: ch('DO', [34]) }).includes('GPIO_INPUT_ONLY'));
    assert.ok(codes({ ...ONLY_AI, ai: ch('AI', [18]) }).includes('AI_REQUIRES_ADC'));
    assert.ok(codes({ ...ONLY_AI, ai: ch('AI', [32, 16]) }).includes('GPIO_DUPLICATE'));
    assert.ok(codes({ ...ONLY_DO, do: ch('DO', [6]) }).includes('GPIO_FLASH_RESERVED'));
  });

  test('pinoutHash of the seeded reference profiles is unchanged; a new map hashes deterministically', () => {
    assert.equal(pinoutHash(DEFAULT_PROFILE.pins), V1_HASH);
    assert.equal(pinoutHash(AVR_REFERENCE_PROFILE.pins), AVR_HASH);
    assert.equal(pinoutHash(JSON.parse(JSON.stringify(ONLY_AI))), pinoutHash(ONLY_AI));
    assert.notEqual(pinoutHash(ONLY_AI), V1_HASH);
  });
});

describe('controller I/O counts and telemetry (pure)', () => {
  const ONLY_AI_IO = { di: 0, do: 0, ai: 4, ao: 0 };
  test('normalizeIoCounts: 0..limit per type, at least one channel', () => {
    assert.deepEqual(normalizeIoCounts(ONLY_AI_IO), ONLY_AI_IO);
    assert.equal(normalizeIoCounts({ di: 0, do: 0, ai: 0, ao: 0 }), null);
    assert.equal(normalizeIoCounts({ di: 1, do: 0, ai: 0, ao: 3 }), null);
    assert.equal(normalizeIoCounts({ di: 1.5, do: 0, ai: 0, ao: 0 }), null);
    assert.equal(normalizeIoCounts(undefined), null);
  });

  test('effectiveIo: stored counts when valid, the model 4/4/2/2 for legacy controllers', () => {
    assert.deepEqual(effectiveIo({ model: 'io-4di4do-2ai2ao' }), { di: 4, do: 4, ai: 2, ao: 2 });
    assert.deepEqual(effectiveIo({ model: 'io-4di4do-2ai2ao', io: { di: 0, do: 0, ai: 0, ao: 0 } }), { ...DEFAULT_IO }, 'invalid stored counts fall back');
    assert.deepEqual(effectiveIo({ model: 'io-4di4do-2ai2ao', io: ONLY_AI_IO }), ONLY_AI_IO);
    assert.deepEqual(ioForProfile({ pins: ONLY_DO }), { di: 0, do: 4, ai: 0, ao: 0 });
    assert.deepEqual(ioForProfile({ pins: DEFAULT_PROFILE.pins }), { di: 4, do: 4, ai: 2, ao: 2 });
  });

  test('Only-AI telemetry: empty or absent DI/DO/AO arrays are accepted; wrong AI length is refused', () => {
    const ok = parseTelemetry(JSON.stringify({ di: [], do: [], ai_v: [1.2, 2.4, 0.8, 1.9], ao_v: [], uptime_s: 5 }), ONLY_AI_IO);
    assert.ok(ok.ok);
    if (ok.ok) assert.deepEqual([ok.telemetry.di, ok.telemetry.do, ok.telemetry.aiV, ok.telemetry.aoV], [[], [], [1.2, 2.4, 0.8, 1.9], []]);
    assert.ok(parseTelemetry(JSON.stringify({ ai_v: [1, 2, 3, 4], uptime_s: 5 }), ONLY_AI_IO).ok, 'absent arrays for 0-count types');
    const short = parseTelemetry(JSON.stringify({ di: [], do: [], ai_v: [1.2, 2.4], ao_v: [], uptime_s: 5 }), ONLY_AI_IO);
    assert.deepEqual(short, { ok: false, reason: 'ai_v must be an array of 4' });
    assert.equal(parseTelemetry(JSON.stringify({ di: [1], do: [], ai_v: [1, 2, 3, 4], ao_v: [], uptime_s: 5 }), ONLY_AI_IO).ok, false, 'a DI value on a board without DIs');
  });

  test('legacy telemetry (no counts) still needs exactly 4 DI / 4 DO / 2 AI / 2 AO', () => {
    assert.ok(parseTelemetry(JSON.stringify({ di: [0, 0, 0, 0], do: [0, 0, 0, 0], ai_v: [1, 2], ao_v: [0, 0], uptime_s: 1 })).ok);
    assert.deepEqual(parseTelemetry(JSON.stringify({ di: [], do: [0, 0, 0, 0], ai_v: [1, 2], ao_v: [0, 0], uptime_s: 1 })), { ok: false, reason: 'di must be an array of 4' });
  });

  test('DO commands: refused when do === 0 and beyond the controller\'s DO count; AO likewise', () => {
    const noDo = validateCommand({ channel: 'DO1', value: 1 }, { di: 0, do: 0, ai: 4, ao: 0 });
    assert.deepEqual(noDo, { ok: false, code: 'NO_DIGITAL_OUTPUTS', error: 'this controller has no digital outputs' });
    assert.deepEqual(validateCommand({ channel: 'AO1', value: 1 }, { di: 0, do: 2, ai: 0, ao: 0 }), { ok: false, code: 'NO_ANALOG_OUTPUTS', error: 'this controller has no analog outputs' });
    assert.deepEqual(validateCommand({ channel: 'DO3', value: 1 }, { di: 2, do: 2, ai: 1, ao: 0 }), { ok: false, error: 'channel must be one of DO1–DO2' });
    const sixth = validateCommand({ channel: 'DO6', value: 1 }, { di: 0, do: 8, ai: 0, ao: 0 });
    assert.ok(sixth.ok && sixth.command.index === 5 && sixth.command.payload === 'DO6=1');
    // Legacy (default 4/4/2/2): unchanged message and rules.
    assert.deepEqual(validateCommand({ channel: 'DO5', value: 1 }), { ok: false, error: 'channel must be one of DO1–DO4, AO1, AO2' });
    assert.ok(validateCommand({ channel: 'AO2', value: 1.5 }).ok);
    assert.equal(validateCommand({ channel: 'DO01', value: 1 }, { di: 0, do: 16, ai: 0, ao: 0 }).ok, false, 'no leading zero');
  });
});

describe('controller service with an Only-AI controller', () => {
  const ID = 'c4g-0a0a0a0a0a0a0a0a';
  let svc: ControllerService;
  let restores: Array<() => void> = [];
  let device: any;
  const published: string[] = [];
  const emitted: Array<{ event: string; data: any }> = [];
  before(async () => {
    const devices = memoryCollection([['controller.controllerId']]);
    restores = [installStubs(NetworkDevice, devices), installStubs(ControllerCommand, memoryCollection([['commandId']])), installStubs(ControllerTelemetry, memoryCollection())];
    device = await seed(devices, {
      owner: new mongoose.Types.ObjectId(), name: 'Tank levels', protocol: 'gsm', status: 'provisioning',
      controller: { controllerId: ID, model: 'io-4di4do-2ai2ao', io: { di: 0, do: 0, ai: 4, ao: 0 }, credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0 },
    });
    process.env.CONTROLLER_COMMANDS_ENABLED = 'true';
    svc = new ControllerService();
    svc.init({ isBrokerConnected: () => true, emit: (_room, event, data) => emitted.push({ event, data }), publish: async (t) => { published.push(t); } });
  });
  after(() => { svc.reset(); restores.forEach((r) => r()); delete process.env.CONTROLLER_COMMANDS_ENABLED; });

  test('telemetry with empty DI/DO/AO arrays is ingested; a 4/4/2/2 payload is rejected', async () => {
    await svc.handleMessage(stateTopic(ID), Buffer.from(JSON.stringify({ di: [], do: [], ai_v: [1.2, 2.4, 0.8, 1.9], ao_v: [], uptime_s: 10 })));
    const t = emitted.find((e) => e.event === 'controllerTelemetry');
    assert.deepEqual(t?.data.state.aiV, [1.2, 2.4, 0.8, 1.9]);
    assert.deepEqual(t?.data.state.di, []);
    emitted.length = 0;
    await svc.handleMessage(stateTopic(ID), Buffer.from(JSON.stringify({ di: [0, 0, 0, 0], do: [0, 0, 0, 0], ai_v: [1, 2], ao_v: [0, 0], uptime_s: 11 })));
    assert.ok(!emitted.some((e) => e.event === 'controllerTelemetry'), 'a payload of another shape is not telemetry for this board');
  });

  test('a DO command is refused (400 NO_DIGITAL_OUTPUTS) and nothing is published', async () => {
    await assert.rejects(
      () => svc.issueCommand({ device, issuedBy: 'u', channel: 'DO1', value: 1, clientRequestId: 'req-only-ai-1' }),
      (err: unknown) => err instanceof ControllerServiceError && err.status === 400 && err.code === 'NO_DIGITAL_OUTPUTS',
    );
    assert.deepEqual(published, []);
  });
});

describe('registration and channels over HTTP', () => {
  const users = memoryCollection();
  const devices = memoryCollection([['controller.controllerId'], ['controller.assetId']]);
  const profiles = memoryCollection([['code', 'hardwareRevision']]);
  const restores: Array<() => void> = [];
  let server: http.Server;
  let base = '';
  let admin: any;
  let onlyAiProfile: any, standardProfile: any;
  const mkUser = (role: string, extra: Record<string, unknown> = {}) =>
    seed(users, { name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });
  async function call(method: string, path: string, user: any, body?: unknown) {
    const res = await fetch(`${base}${path}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${signAccessToken(String(user._id))}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  }
  const engineer = () => mkUser('engineer', { project: TEST_PROJECT });   // fresh per test: registration is rate limited per user
  const stored = (id: string) => devices.docs.find((d) => String(d._id) === id);

  before(async () => {
    restores.push(
      installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, memoryCollection([['commandId']])),
      installStubs(ActivityLog, memoryCollection()), installStubs(BoardProfile, profiles), installStubs(ProvisioningToken, memoryCollection()),
    );
    controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined });
    const app = express();
    app.use(express.json());
    app.use('/api/controllers', controllerRoutes);
    app.use('/api/board-profiles', boardProfileRoutes);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
    admin = await mkUser('admin');
    const a = await call('POST', '/api/board-profiles', admin, { code: 'TANK_AI', hardwareRevision: 'v1.0', name: 'Tank level board', pins: ONLY_AI });
    assert.equal(a.status, 201, JSON.stringify(a.json));
    onlyAiProfile = a.json.profile;
    const s = await call('POST', '/api/board-profiles', admin, { code: 'STD_IO', hardwareRevision: 'v1.0', name: 'Standard board', pins: DEFAULT_PROFILE.pins });
    assert.equal(s.status, 201, JSON.stringify(s.json));
    standardProfile = s.json.profile;
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    controllerService.reset();
    restores.forEach((r) => r());
    delete process.env.MQTT_MODE;
  });

  test('board profile API: Only-AI, Only-DI, Only-DO and Custom save; all-zero is refused', async () => {
    assert.equal(onlyAiProfile.pins.ai.length, 4);
    assert.equal(standardProfile.pinoutHash, V1_HASH, 'a 4/4/2/2 map keeps its hash');
    for (const [code, pins] of [['ONLY_DI', ONLY_DI], ['ONLY_DO', ONLY_DO], ['CUSTOM_MIX', CUSTOM]] as const) {
      const r = await call('POST', '/api/board-profiles', admin, { code, hardwareRevision: 'v1.0', name: code, pins });
      assert.equal(r.status, 201, `${code}: ${JSON.stringify(r.json)}`);
    }
    const none = await call('POST', '/api/board-profiles', admin, { code: 'EMPTY_IO', hardwareRevision: 'v1.0', name: 'none', pins: NONE });
    assert.equal(none.status, 400);
    assert.equal(none.json.code, 'PIN_VALIDATION_FAILED');
    assert.equal(none.json.errors[0].code, 'IO_REQUIRED');
  });

  test('registration without a profile or ioCounts keeps the model 4/4/2/2', async () => {
    const r = await call('POST', '/api/controllers', await engineer(), regBody());
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.deepEqual({ ...stored(r.json.controller._id).controller.io }, { di: 4, do: 4, ai: 2, ao: 2 });
  });

  test('registration with an Only-AI board profile takes 0/0/4/0 from it; mismatching ioCounts are refused', async () => {
    const r = await call('POST', '/api/controllers', await engineer(), regBody({ boardProfileId: onlyAiProfile.id }));
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.deepEqual({ ...stored(r.json.controller._id).controller.io }, { di: 0, do: 0, ai: 4, ao: 0 });
    const same = await call('POST', '/api/controllers', await engineer(), regBody({ boardProfileId: onlyAiProfile.id, ioCounts: { di: 0, do: 0, ai: 4, ao: 0 } }));
    assert.equal(same.status, 201, JSON.stringify(same.json));
    const bad = await call('POST', '/api/controllers', await engineer(), regBody({ boardProfileId: onlyAiProfile.id, ioCounts: { di: 4, do: 4, ai: 2, ao: 2 } }));
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, 'IO_COUNTS_MISMATCH');
  });

  test('registration with ioCounts (quick-setup preset) stores them; 0/0/0/0 and out-of-range are refused', async () => {
    const r = await call('POST', '/api/controllers', await engineer(), regBody({ ioCounts: { di: 2, do: 2, ai: 1, ao: 0 } }));
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.deepEqual({ ...stored(r.json.controller._id).controller.io }, { di: 2, do: 2, ai: 1, ao: 0 });
    for (const ioCounts of [{ di: 0, do: 0, ai: 0, ao: 0 }, { di: 0, do: 0, ai: 0, ao: 3 }, { di: 17, do: 0, ai: 0, ao: 0 }, { di: 1, do: 0, ai: 0 }]) {
      const x = await call('POST', '/api/controllers', await engineer(), regBody({ ioCounts }));
      assert.equal(x.status, 400, JSON.stringify(ioCounts));
      assert.equal(x.json.code, 'VALIDATION_ERROR');
    }
  });

  test('PUT /channels saves 0..N channels for an Only-AI controller; wrong lengths are refused', async () => {
    const u = await engineer();
    const r = await call('POST', '/api/controllers', u, regBody({ boardProfileId: onlyAiProfile.id }));
    const id = r.json.controller._id;
    const ai = [{ tag: 'Tank 1', unit: 'm' }, { tag: 'Tank 2' }, {}, { unit: 'bar' }];
    const ok = await call('PUT', `/api/controllers/${id}/channels`, u, { di: [], do: [], ai });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(stored(id).controller.channels.ai[0].tag, 'Tank 1');
    const wrong = await call('PUT', `/api/controllers/${id}/channels`, u, { di: [{}], do: [], ai });
    assert.equal(wrong.status, 400);
    assert.match(wrong.json.message, /has 0 DI channels/);
  });

  test('a DO command on a controller without DOs is refused over HTTP (400 NO_DIGITAL_OUTPUTS)', async () => {
    process.env.CONTROLLER_COMMANDS_ENABLED = 'true';
    try {
      const u = await engineer();
      const r = await call('POST', '/api/controllers', u, regBody({ boardProfileId: onlyAiProfile.id }));
      const c = await call('POST', `/api/controllers/${r.json.controller._id}/commands`, u, { channel: 'DO1', value: 1, clientRequestId: 'req-only-ai-http' });
      assert.equal(c.status, 400);
      assert.equal(c.json.code, 'NO_DIGITAL_OUTPUTS');
    } finally {
      delete process.env.CONTROLLER_COMMANDS_ENABLED;
    }
  });

  test('PATCH to a board profile with other I/O is refused (409 IO_COUNTS_MISMATCH); a matching one is accepted', async () => {
    const u = await engineer();
    const r = await call('POST', '/api/controllers', u, regBody({ boardProfileId: onlyAiProfile.id }));
    const id = r.json.controller._id;
    const bad = await call('PATCH', `/api/controllers/${id}`, u, { boardProfileId: standardProfile.id });
    assert.equal(bad.status, 409);
    assert.equal(bad.json.code, 'IO_COUNTS_MISMATCH');
    const legacy = await call('POST', '/api/controllers', u, regBody());
    const ok = await call('PATCH', `/api/controllers/${legacy.json.controller._id}`, u, { boardProfileId: standardProfile.id });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
  });

  test('catalog reports the I/O limits', async () => {
    const r = await call('GET', '/api/controllers/catalog', admin);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.ioLimits, { di: 16, do: 16, ai: 8, ao: 2 });
  });
});

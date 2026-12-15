/**
 * Firmware Library Phase 1 — the 10 MCU × 10 4G-module hardware catalog, MCU-aware pin rules
 * (ATmega328P, ATmega2560, STM32 …), the ATmega328P + EC200U-CN reference profile seed, board
 * profile CRUD with mcu / modem, and zero-touch bootstrap without a MAC address for MCUs that have
 * no Wi-Fi MAC (IMEI + ICCID). In-memory models; nothing reaches a broker.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
process.env.MQTT_MODE = 'local';
process.env.CONTROLLER_MQTT_PUBLIC_HOST = 'mqtt.example.test';
process.env.CONTROLLER_MQTT_PUBLIC_PORT = '8883';
process.env.BOOTSTRAP_RATE_LIMIT_PER_IMEI = '1000';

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
import { AVR_REFERENCE_PROFILE, BoardPins, DEFAULT_PROFILE, pinoutHash, validatePins } from '../services/boardProfiles';
import {
  MCU_CATALOG, MCU_IDS, MODEM_CATALOG, MODEM_IDS, NON_WIFI_MCUS, catalogMacro, parsePin, pinLabel, pinMacroValue,
} from '../services/hardwareCatalog';
import { ensureDefaultBoardProfile } from '../controllers/boardProfileController';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';
import { validImei } from './helpers/registration';

const V1_HASH = '5d4564064bd056788ff18dbda326465205b467c0f47e901d108afb6504c70106';
/** ATmega328P reference map — also pinned in frontend/tests/firmwareCatalog.test.mjs. */
const AVR_HASH = pinoutHash(AVR_REFERENCE_PROFILE.pins);
const avrPins = (): BoardPins => JSON.parse(JSON.stringify(AVR_REFERENCE_PROFILE.pins));
const codes = (pins: BoardPins, mcu: string) => validatePins(pins, mcu).errors.map((e) => e.code);

describe('hardware catalog (pure)', () => {
  test('10 MCUs and 10 4G modules with complete metadata', () => {
    assert.deepEqual([...MCU_IDS], ['ESP32', 'ESP32-S3', 'ESP32-C3', 'ESP8266', 'ATmega328P', 'ATmega2560', 'STM32F103C8', 'STM32F407', 'RP2040', 'RA4M1']);
    assert.deepEqual([...MODEM_IDS], ['EC200U-CN', 'EC200A', 'EC25', 'EG25-G', 'SIM7600G-H', 'SIM7600E-H', 'A7670E', 'A7672S', 'L610', 'NL668']);
    for (const id of MCU_IDS) {
      const m = MCU_CATALOG[id];
      assert.equal(m.id, id);
      assert.ok(['esp32', 'esp8266', 'avr', 'stm32', 'rp2040', 'renesas'].includes(m.family), id);
      assert.ok(['nvs', 'eeprom', 'flash'].includes(m.storage), id);
      assert.match(m.fqbn, /^[A-Za-z0-9_]+:[A-Za-z0-9_]+:[A-Za-z0-9_]+(:.+)?$/, id);
      assert.ok(m.pins.length > 0 && m.adc.every((p) => m.pins.includes(p)) && m.ao.pins.every((p) => m.pins.includes(p)), `${id} pin sets`);
    }
    assert.deepEqual(NON_WIFI_MCUS, ['ATmega328P', 'ATmega2560', 'STM32F103C8', 'STM32F407', 'RP2040', 'RA4M1']);
    assert.deepEqual(['ESP32', 'ESP32-S3', 'ESP32-C3', 'ESP8266'].map((id) => MCU_CATALOG[id as 'ESP32'].hasWifiMac), [true, true, true, true]);
    assert.equal(MCU_CATALOG.ESP32.storage, 'nvs');
    assert.equal(MCU_CATALOG.ATmega328P.storage, 'eeprom');
    assert.equal(MCU_CATALOG.ATmega328P.fqbn, 'arduino:avr:uno');
    const quectel = MODEM_IDS.filter((id) => MODEM_CATALOG[id].vendor === 'Quectel');
    assert.deepEqual(quectel, ['EC200U-CN', 'EC200A', 'EC25', 'EG25-G']);
    // Every catalogued module has a full SpaceIoT driver (Quectel, SIMCom, Fibocom, Neoway).
    assert.ok(MODEM_IDS.every((id) => MODEM_CATALOG[id].driver === 'supported'));
    assert.ok(MODEM_IDS.every((id) => !MODEM_CATALOG[id].notes.some((n) => /planned|stub/i.test(n))));
    assert.deepEqual(['SIMCom', 'Fibocom', 'Neoway'].map((v) => MODEM_IDS.filter((id) => MODEM_CATALOG[id].vendor === v).length), [4, 1, 1]);
  });

  test('config.h macro names, pin labels and pin parsing', () => {
    assert.equal(catalogMacro('MODEM', 'EC200U-CN'), 'SPACEIOT_MODEM_EC200U_CN');
    assert.equal(catalogMacro('MCU', 'ESP32-S3'), 'SPACEIOT_MCU_ESP32_S3');
    assert.equal(catalogMacro('MCU', 'ATmega328P'), 'SPACEIOT_MCU_ATMEGA328P');
    assert.equal(catalogMacro('MODEM', 'SIM7600G-H'), 'SPACEIOT_MODEM_SIM7600G_H');
    assert.equal(pinLabel('ATmega328P', 7), 'D7');
    assert.equal(pinLabel('ATmega328P', 14), 'A0');
    assert.equal(pinLabel('ATmega2560', 69), 'A15');
    assert.equal(pinLabel('STM32F103C8', 9), 'PA9');
    assert.equal(pinLabel('STM32F407', 45), 'PC13');
    assert.equal(pinLabel('ESP32', 25), 'GPIO 25');
    assert.equal(pinMacroValue('ATmega328P', 15), 'A1');
    assert.equal(pinMacroValue('ATmega328P', 9), '9');
    assert.equal(pinMacroValue('STM32F103C8', 26), 'PB10');
    assert.equal(pinMacroValue('ESP32', 25), '25');
    assert.equal(parsePin('ATmega328P', 'a0'), 14);
    assert.equal(parsePin('ATmega328P', 'D13'), 13);
    assert.equal(parsePin('ATmega328P', 'A6'), NaN);
    assert.equal(parsePin('STM32F103C8', 'pb10'), 26);
    assert.equal(parsePin('ESP32', 'GPIO25'), 25);
    assert.equal(parsePin('ESP32', 'PA0'), NaN);
  });

  test('ESP32 rules are unchanged (v1.0 still valid, same hash)', () => {
    assert.deepEqual(validatePins(DEFAULT_PROFILE.pins), { errors: [], warnings: [] });
    assert.deepEqual(validatePins(DEFAULT_PROFILE.pins, 'ESP32'), { errors: [], warnings: [] });
    assert.equal(pinoutHash(DEFAULT_PROFILE.pins), V1_HASH);
    // The ESP32 map is not an ATmega328P map.
    assert.ok(codes(DEFAULT_PROFILE.pins, 'ATmega328P').includes('GPIO_INVALID'));
    assert.deepEqual(codes(DEFAULT_PROFILE.pins, 'Z80'), ['MCU_UNKNOWN']);
  });

  test('ATmega328P: D2–D13 / A0–A5 only, D0/D1 reserved for Serial, PWM AO, ADC AI, no pull-down', () => {
    assert.deepEqual(validatePins(AVR_REFERENCE_PROFILE.pins, 'ATmega328P'), { errors: [], warnings: [] });
    const mut = (fn: (p: BoardPins) => void) => { const p = avrPins(); fn(p); return codes(p, 'ATmega328P'); };
    assert.ok(mut((p) => { p.do[0].gpio = 0; }).includes('GPIO_SERIAL_RESERVED'), 'D0 is HardwareSerial RX');
    assert.ok(mut((p) => { p.modem.txGpio = 1; }).includes('GPIO_SERIAL_RESERVED'), 'D1 is HardwareSerial TX');
    assert.ok(mut((p) => { p.di[0].gpio = 20; }).includes('GPIO_INVALID'), 'A6/A7 do not exist on the DIP part');
    assert.ok(mut((p) => { p.di[0].gpio = 32; }).includes('GPIO_INVALID'));
    assert.ok(mut((p) => { p.ao[0].gpio = 4; }).includes('AO_REQUIRES_PWM'));
    assert.ok(mut((p) => { p.ai[0].gpio = 4; }).includes('AI_REQUIRES_ADC'));
    assert.ok(mut((p) => { p.di[0].pullup = undefined; p.di[0].pulldown = true; }).includes('NO_INTERNAL_PULL'));
    assert.ok(mut((p) => { p.do[1].gpio = 9; }).includes('GPIO_DUPLICATE'));
    const msg = validatePins((() => { const p = avrPins(); p.do[0].gpio = 0; return p; })(), 'ATmega328P').errors[0].message;
    assert.match(msg, /D0 is the hardware Serial/);
  });

  test('other MCUs: Mega hardware UARTs, STM32 SWD/USB, ESP8266 single ADC, RA4M1 Serial1', () => {
    const mega = avrPins();
    mega.ai = [{ channel: 'AI1', gpio: 54 }, { channel: 'AI2', gpio: 55 }];   // A0 / A1 on the Mega
    mega.modem = { rxGpio: 7, txGpio: 8 };
    assert.ok(codes(mega, 'ATmega2560').includes('UART_PINS_INVALID'), 'SoftwareSerial pins are not a Mega hardware UART');
    mega.modem = { rxGpio: 19, txGpio: 18 };
    assert.deepEqual(validatePins(mega, 'ATmega2560').errors, []);
    mega.modem = { rxGpio: 19, txGpio: 16 };
    assert.ok(codes(mega, 'ATmega2560').includes('UART_PINS_INVALID'), 'RX and TX must be the same unit');

    const stm: BoardPins = {
      di: [{ channel: 'DI1', gpio: 16 + 12 }, { channel: 'DI2', gpio: 16 + 13 }, { channel: 'DI3', gpio: 16 + 14 }, { channel: 'DI4', gpio: 16 + 15 }],
      do: [{ channel: 'DO1', gpio: 16 + 3 }, { channel: 'DO2', gpio: 16 + 4 }, { channel: 'DO3', gpio: 16 + 5 }, { channel: 'DO4', gpio: 15 }],
      ai: [{ channel: 'AI1', gpio: 0 }, { channel: 'AI2', gpio: 1 }],
      ao: [{ channel: 'AO1', gpio: 6 }, { channel: 'AO2', gpio: 7 }],
      modem: { rxGpio: 10, txGpio: 9 },
    };
    assert.deepEqual(validatePins(stm, 'STM32F103C8').errors, []);
    stm.do[3].gpio = 13;
    assert.ok(codes(stm, 'STM32F103C8').includes('GPIO_DEBUG_RESERVED'), 'PA13 is SWDIO');
    stm.do[3].gpio = 12;
    assert.ok(codes(stm, 'STM32F103C8').includes('GPIO_USB_RESERVED'), 'PA12 is USB D+');

    const esp8266: BoardPins = {
      di: [{ channel: 'DI1', gpio: 4 }, { channel: 'DI2', gpio: 5 }, { channel: 'DI3', gpio: 12 }, { channel: 'DI4', gpio: 13 }],
      do: [{ channel: 'DO1', gpio: 14 }, { channel: 'DO2', gpio: 16 }, { channel: 'DO3', gpio: 0 }, { channel: 'DO4', gpio: 2 }],
      ai: [{ channel: 'AI1', gpio: 17 }, { channel: 'AI2', gpio: 15 }],
      ao: [{ channel: 'AO1', gpio: 1 }, { channel: 'AO2', gpio: 3 }],
      modem: { rxGpio: 16, txGpio: 15 },
    };
    const e = codes(esp8266, 'ESP8266');
    assert.ok(e.includes('AI_REQUIRES_ADC'), 'one ADC (A0) only');
    assert.ok(e.includes('UART_PINS_INVALID'), 'GPIO16 cannot be a SoftwareSerial RX');

    const r4 = avrPins();
    assert.ok(codes(r4, 'RA4M1').includes('UART_PINS_INVALID'), 'the modem uses Serial1 on D0/D1');
    r4.modem = { rxGpio: 0, txGpio: 1 };
    assert.deepEqual(validatePins(r4, 'RA4M1').errors, []);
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
let admin: any, engineer: any;
let siteA: any;
let fleetToken = '';

const mkUser = (role: string, extra: Record<string, unknown> = {}) =>
  seed(users, { name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', ...extra });
async function call(method: string, path: string, user?: any, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (user) h.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
const bootstrap = (body: Record<string, unknown>) => call('POST', '/api/controllers/bootstrap', undefined, body, { 'X-Provisioning-Token': fleetToken });
const logsFor = (a: string) => logs.docs.filter((l) => l.action === a);
const dev = (id: string) => devices.docs.find((d) => String(d._id) === id);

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
  app.use(express.json());
  app.use('/api/controllers', controllerRoutes);
  app.use('/api/board-profiles', boardProfileRoutes);
  app.use('/api/provisioning-tokens', provisioningTokenRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  admin = await mkUser('admin');
  engineer = await mkUser('engineer', { project: 'Alpha Project' });
  const alpha = await seed(projects, { code: 'ALPHA', name: 'Alpha Project', nameKey: 'alpha project', owner: admin._id, status: 'active' });
  const plant = await seed(plants, { projectId: alpha._id, code: 'NORTH', name: 'North PH', status: 'active' });
  siteA = await seed(sites, { projectId: alpha._id, plantId: plant._id, code: 'VA', name: 'Village A', status: 'active' });
  const t = await call('POST', '/api/provisioning-tokens', admin, { name: 'catalog batch', expiresAt: new Date(Date.now() + 86_400_000).toISOString(), maxUses: 50 });
  fleetToken = t.json.secret;
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  controllerService.reset();
  restores.forEach((r) => r());
  for (const k of ['MQTT_MODE', 'CONTROLLER_MQTT_PUBLIC_HOST', 'CONTROLLER_MQTT_PUBLIC_PORT', 'BOOTSTRAP_RATE_LIMIT_PER_IMEI']) delete process.env[k];
});

let esp: any, avr: any;

describe('board profiles with MCU + 4G module', () => {
  test('seed: ESP32 + EC200U-CN default and the ATmega328P + EC200U-CN reference', async () => {
    assert.equal(await ensureDefaultBoardProfile(), 'created');
    assert.equal(await ensureDefaultBoardProfile(), 'exists');
    const list = (await call('GET', '/api/board-profiles', engineer)).json.profiles;
    esp = list.find((p: any) => p.code === 'SPACEIOT_4G_IO');
    avr = list.find((p: any) => p.code === 'SPACEIOT_4G_IO_AVR');
    assert.deepEqual([esp.mcu, esp.modem, esp.isDefault, esp.hasWifiMac, esp.pinoutHash], ['ESP32', 'EC200U-CN', true, true, V1_HASH]);
    assert.deepEqual([avr.mcu, avr.modem, avr.isDefault, avr.hasWifiMac, avr.pinoutHash], ['ATmega328P', 'EC200U-CN', false, false, AVR_HASH]);
    assert.deepEqual(avr.warnings, []);
  });

  test('legacy profiles without mcu / modem read as ESP32 + EC200U-CN', async () => {
    const legacy = await seed(profiles, { code: 'OLD_BOARD', hardwareRevision: 'v0.9', name: 'old', status: 'active', isDefault: false, pins: DEFAULT_PROFILE.pins, pinoutHash: V1_HASH });
    const r = await call('GET', `/api/board-profiles/${legacy._id}`, engineer);
    assert.deepEqual([r.json.profile.mcu, r.json.profile.modem, r.json.profile.hasWifiMac], ['ESP32', 'EC200U-CN', true]);
  });

  test('create validates pins with the chosen MCU; unknown MCU / modem refused', async () => {
    const body = { code: 'MEGA_IO', hardwareRevision: 'v1.0', name: 'Mega board', mcu: 'ATmega2560', modem: 'EG25-G', pins: { ...avrPins(), ai: [{ channel: 'AI1', gpio: 54 }, { channel: 'AI2', gpio: 55 }], modem: { rxGpio: 19, txGpio: 18 } } };
    assert.equal((await call('POST', '/api/board-profiles', engineer, { ...body, mcu: 'Z80' })).status, 400);
    assert.equal((await call('POST', '/api/board-profiles', engineer, { ...body, modem: 'SIM800L' })).status, 400);
    const wrongUart = await call('POST', '/api/board-profiles', engineer, { ...body, pins: { ...body.pins, modem: { rxGpio: 7, txGpio: 8 } } });
    assert.equal(wrongUart.json.code, 'PIN_VALIDATION_FAILED');
    assert.ok(wrongUart.json.errors.some((e: any) => e.code === 'UART_PINS_INVALID'));
    const ok = await call('POST', '/api/board-profiles', engineer, body);
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.deepEqual([ok.json.profile.mcu, ok.json.profile.modem], ['ATmega2560', 'EG25-G']);
    assert.equal(logsFor('BOARD_PROFILE_CREATED').pop().details.mcu, 'ATmega2560');
    // ESP32 pins under an ATmega328P label are refused.
    const esp32Pins = await call('POST', '/api/board-profiles', engineer, { code: 'BAD_AVR', hardwareRevision: 'v1.0', name: 'x', mcu: 'ATmega328P', pins: DEFAULT_PROFILE.pins });
    assert.equal(esp32Pins.json.code, 'PIN_VALIDATION_FAILED');
    // Changing the MCU re-validates the pins; the modem may change while unused.
    assert.equal((await call('PATCH', `/api/board-profiles/${ok.json.profile.id}`, engineer, { mcu: 'ESP32' })).json.code, 'PIN_VALIDATION_FAILED');
    const modem = await call('PATCH', `/api/board-profiles/${ok.json.profile.id}`, engineer, { modem: 'EC25' });
    assert.equal(modem.json.profile.modem, 'EC25');
    // Clone may move a revision to another module.
    const clone = await call('POST', `/api/board-profiles/${avr.id}/clone`, engineer, { hardwareRevision: 'v1.1', modem: 'EC200A' });
    assert.equal(clone.status, 201);
    assert.deepEqual([clone.json.profile.mcu, clone.json.profile.modem, clone.json.profile.pinoutHash], ['ATmega328P', 'EC200A', AVR_HASH]);
  });
});

describe('bootstrap without a MAC (IMEI + ICCID) for non-Wi-Fi MCUs', () => {
  const ICCID = '89911012345678909876';
  let avrCtrl: any;
  let avrImei = '';
  const body = (over: Record<string, unknown> = {}) => ({
    imei: avrImei, iccid: ICCID, boardProfileCode: 'SPACEIOT_4G_IO_AVR', hardwareRevision: 'v1.0', pinoutHash: AVR_HASH, firmwareVersion: 'spaceiot-lib-1.0.0', ...over,
  });

  before(async () => {
    avrImei = validImei();
    // Registration accepts an ATmega328P controller without a MAC.
    const reg = await call('POST', '/api/controllers', engineer, {
      name: 'Tank AVR', assetId: 'AVR-001', model: 'io-4di4do-2ai2ao', communicationType: '4G', imei: avrImei, siteId: String(siteA._id),
      boardProfileId: avr.id, simIccid: ICCID, armMinutes: 30,
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.json));
    avrCtrl = reg.json.controller;
    assert.equal(avrCtrl.controller.macAddress ?? null, null);
  });

  test('missing both MAC and ICCID is a validation error', async () => {
    const r = await bootstrap(body({ iccid: undefined }));
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'VALIDATION_ERROR');
  });

  test('a different ICCID is refused (identity mismatch), no token use', async () => {
    const r = await bootstrap(body({ iccid: '89911012345678900000' }));
    assert.equal(r.status, 409);
    assert.equal(r.json.code, 'HARDWARE_IDENTITY_MISMATCH');
    assert.deepEqual(r.json.mismatched, ['iccid']);
  });

  test('IMEI + ICCID without a MAC bootstraps the ATmega328P controller', async () => {
    const r = await bootstrap(body());
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.ctrlId, avrCtrl.controller.controllerId);
    assert.match(r.json.mqttPassword, /.{16,}/);
    const stored = dev(avrCtrl._id).controller;
    assert.equal(stored.provisioningStatus, 'PROVISIONED');
    assert.equal(stored.macAddress ?? null, null, 'no MAC invented');
  });

  test('a MAC stored for the controller must still be reported (strict when present)', async () => {
    const imei = validImei();
    const reg = await call('POST', '/api/controllers', engineer, {
      name: 'AVR with W5500', assetId: 'AVR-002', model: 'io-4di4do-2ai2ao', communicationType: '4G', imei, siteId: String(siteA._id),
      boardProfileId: avr.id, macAddress: 'DE:AD:BE:EF:00:02', simIccid: '89911012345678901111', armMinutes: 30,
    });
    assert.equal(reg.status, 201);
    const noMac = await bootstrap(body({ imei, iccid: '89911012345678901111' }));
    assert.equal(noMac.json.code, 'HARDWARE_IDENTITY_MISMATCH');
    assert.deepEqual(noMac.json.mismatched, ['macAddress']);
    const wrongMac = await bootstrap(body({ imei, iccid: '89911012345678901111', macAddress: 'DE:AD:BE:EF:00:03' }));
    assert.equal(wrongMac.json.code, 'HARDWARE_IDENTITY_MISMATCH');
    const ok = await bootstrap(body({ imei, iccid: '89911012345678901111', macAddress: 'de-ad-be-ef-00-02' }));
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
  });

  test('an ESP32 board must report its MAC', async () => {
    const imei = validImei();
    await call('POST', '/api/controllers', engineer, {
      name: 'ESP board', assetId: 'ESP-009', model: 'io-4di4do-2ai2ao', communicationType: '4G', imei, siteId: String(siteA._id),
      boardProfileId: esp.id, simIccid: '89911012345678902222', armMinutes: 30,
    });
    const r = await bootstrap({ imei, iccid: '89911012345678902222', boardProfileCode: 'SPACEIOT_4G_IO', hardwareRevision: 'v1.0', pinoutHash: V1_HASH });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'MAC_REQUIRED');
    assert.match(r.json.message, /ESP32/);
    assert.ok(logsFor('CONTROLLER_BOOTSTRAP_DENIED').some((l) => l.details.reason === 'mac_required'));
  });

  test('unregistered IMEI without a MAC: Plug & Approve inbox for a non-Wi-Fi profile, refused for an unknown one', async () => {
    const imei = validImei();
    const pending = await bootstrap(body({ imei, iccid: '89911012345678903333' }));
    assert.equal(pending.status, 404);
    assert.equal(pending.json.code, 'CONTROLLER_PENDING_APPROVAL');
    const entry = pendings.docs.find((p) => p.imei === imei);
    assert.equal(entry.macAddress ?? null, null);
    assert.equal(entry.simIccid, '89911012345678903333');
    assert.equal(entry.pinoutValid, true);
    const unknown = await bootstrap(body({ imei: validImei(), boardProfileCode: 'NOPE', hardwareRevision: 'v1.0' }));
    assert.equal(unknown.json.code, 'MAC_REQUIRED');
  });
});

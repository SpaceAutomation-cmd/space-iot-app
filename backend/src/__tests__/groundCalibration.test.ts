/**
 * GLT500T field calibration (Ground Monitoring), simplified field workflow:
 *  - maths: BGL = (wire − casing) − ((V − airZero) / 2.0 V × 60 m) + correction, exact for ± correction and
 *    a non-zero casing; 0.81 V in air → 0.00 m of water; under/over range → no level (null);
 *  - single source of truth: the dashboard module (frontend/public/ground-monitoring/glt500t-calibration.js)
 *    gives the same results as services/glt500tCalibration.ts on the same vectors, and the ESP32 header's
 *    constants and formula equal the spec;
 *  - API: /api/ground-monitoring/calibration over HTTP through the real router (auth → page → module →
 *    role → limiter): defaults, Step 2 dimensions, Step 1 Air Calibration (refused on a sensor fault, by
 *    the request or by the backend's own live cache), restore-factory, legacy two-point records,
 *    audit log, owner scoping, RBAC, capped history.
 * In-memory models; no database or network.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import vm from 'vm';
import { readFileSync } from 'fs';
import express from 'express';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');

import groundCalibrationRoutes from '../routes/groundCalibrationRoutes';
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { SystemConfig } from '../models/SystemConfig';
import { GroundSensorCalibration } from '../models/GroundSensorCalibration';
import { signAccessToken } from '../utils/tokens';
import * as G from '../services/glt500tCalibration';
import { normalizeSiteKey } from '../controllers/groundCalibrationController';
import { getGroundMonitoringService, setGroundMonitoringService } from '../controllers/groundMonitoringController';
import { GroundMonitoringService, TELEMETRY_NUMBER_FIELDS, TELEMETRY_TEXT_FIELDS, parseAck } from '../services/groundMonitoringMqttService';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const ROOT = path.resolve(__dirname, '../../..');
const S = G.GLT500T_SPEC;
const close = (a: number | null | undefined, b: number, eps = 1e-9) => {
  assert.ok(a != null && Math.abs(a - b) < eps, `${a} ≈ ${b}`);
};

/** The dashboard's module, run as the browser would (a global GLT500T). */
function loadDashboardModule(): any {
  const ctx: any = {};
  vm.createContext(ctx);
  vm.runInContext(readFileSync(path.join(ROOT, 'frontend/public/ground-monitoring/glt500t-calibration.js'), 'utf8'), ctx);
  return ctx.GLT500T;
}
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

/** Air zero 0.500 V, wire 52 m, casing 0.60 m, correction +0.15 m. */
const SITE_CAL = (o: Partial<G.Glt500tCalibration> = {}): G.Glt500tCalibration => ({
  ...G.factoryDefaults(), airZeroVoltageV: 0.5, airCalibratedAt: '2026-12-13T10:00:00.000Z', wireLengthM: 52, casingHeightM: 0.6, correctionM: 0.15,
  calibrationStatus: 'VALID', ...o,
});
const level = (v: number | null, cal: Partial<G.Glt500tCalibration>, status: unknown = 'ok') =>
  G.evaluateLevel({ levelVoltageV: v, levelStatus: status, calibration: cal as G.Glt500tCalibration });

// ─── Maths ───────────────────────────────────────────────────────────────────

describe('GLT500T field formula', () => {
  test('spec: 0.5–2.5 V output, span 2.0 V over 60 m; factory air zero 0.500 V, casing 0, correction 0', () => {
    assert.equal(S.SPAN_V, 2);
    assert.equal(S.SENSOR_RANGE_M, 60);
    assert.equal(S.FACTORY_ZERO_V, 0.5);
    const f = G.factoryDefaults();
    assert.deepEqual([f.airZeroVoltageV, f.casingHeightM, f.correctionM, f.calibrationStatus, f.airCalibratedAt], [0.5, 0, 0, 'REQUIRED', null]);
  });

  test('exact BGL with a non-zero casing and a positive correction: (52 − 0.6) − 30 + 0.15 = 21.55 m', () => {
    const r = level(1.5, SITE_CAL());
    assert.equal(r.state, 'ok');
    assert.equal(r.valid, true);
    close(r.sensorDepthM, 51.4);
    close(r.waterDepthM, 30);
    close(r.waterLevelBglM, 21.55);
    close(G.sensorDepthBelowGround(52, 0.6), 51.4);
    close(G.waterDepthFromVoltage(1.5, 0.5), 30);
    close(G.waterLevelBgl({ wireLengthM: 52, casingHeightM: 0.6, correctionM: 0.15 }, 30), 21.55);
  });

  test('negative correction: (52 − 0.6) − 30 − 0.20 = 21.20 m; zero casing: 52 − 30 = 22.00 m', () => {
    close(level(1.5, SITE_CAL({ correctionM: -0.2 })).waterLevelBglM, 21.2);
    close(level(1.5, SITE_CAL({ casingHeightM: 0, correctionM: 0 })).waterLevelBglM, 22);
    close(level(2.5, SITE_CAL({ casingHeightM: 0, correctionM: 0, wireLengthM: 60 })).waterLevelBglM, 0, 1e-9);
  });

  test('air zero 0.81 V: a 0.81 V reading is 0.00 m of water; below the air zero clamps to 0 (never negative)', () => {
    const cal = SITE_CAL({ airZeroVoltageV: 0.81, correctionM: 0 });
    const r = level(0.81, cal);
    assert.equal(r.waterDepthM, 0);
    close(r.waterLevelBglM, 51.4);
    assert.equal(level(0.7, cal).waterDepthM, 0);
    close(level(1.81, cal).waterDepthM, 30);
  });

  test('water above ground: negative BGL is returned as is (not clamped)', () => {
    const r = level(2.5, SITE_CAL({ wireLengthM: 10, casingHeightM: 0, correctionM: 0 }));
    close(r.waterLevelBglM, -50);
    assert.equal(r.aboveGround, true);
  });

  test('under_range / over_range (by status or by voltage) → fault, null level and null depth', () => {
    for (const [v, status] of [[0.2, 'under_range'], [2.75, 'over_range'], [1.5, 'over_range'], [1.5, 'SENSOR_FAULT'], [0.34, 'ok'], [2.61, 'ok'], [0.2, undefined]] as Array<[number, unknown]>) {
      const r = level(v, SITE_CAL(), status);
      assert.equal(r.state, 'fault', `${v} V ${String(status)}`);
      assert.equal(r.valid, false);
      assert.equal(r.waterLevelBglM, null);
      assert.equal(r.waterDepthM, null);
      assert.equal(r.faultLabel, G.LEVEL_FAULT_LABEL);
    }
    assert.equal(G.LEVEL_FAULT_LABEL, 'Sensor Disconnected / Out of Range');
    assert.equal(level(null, SITE_CAL()).state, 'no_data');
    for (const s of ['ok', 'OK', 'valid', 'normal', 'good', '', null, undefined]) assert.equal(G.isSensorFaultStatus(s), false, String(s));
    assert.deepEqual([G.levelStatusFromVoltage(0.3), G.levelStatusFromVoltage(2.7), G.levelStatusFromVoltage(1), G.levelStatusFromVoltage(null)], ['under_range', 'over_range', 'ok', 'no_data']);
    const t = G.evaluateTemperature({ temperatureC: 85, temperatureStatus: 'fault' });
    assert.deepEqual([t.state, t.valueC, t.faultLabel], ['fault', null, 'Sensor Disconnected / Fault']);
    assert.deepEqual(plain(G.evaluateTemperature({ temperatureC: 24.3, temperatureStatus: 'ok' })).valueC, 24.3);
  });

  test('Air Calibration is blocked by a fault status or an out-of-range voltage', () => {
    for (const input of [{ airZeroVoltageV: 0.2, levelStatus: 'under_range' }, { airZeroVoltageV: 0.81, levelStatus: 'over_range' }, { airZeroVoltageV: 0.3, levelStatus: 'ok' }, { airZeroVoltageV: 2.7 }]) {
      const r = G.validateAirCalibration(input);
      assert.equal(r.ok, false, JSON.stringify(input));
      assert.equal(r.errors[0].code, 'SENSOR_FAULT');
      assert.equal(r.errors[0].message, G.AIR_CAL_SENSOR_FAULT_MESSAGE);
    }
    assert.equal(G.AIR_CAL_SENSOR_FAULT_MESSAGE, 'Connect sensor in open air before running Air Calibration.');
    assert.equal(G.validateAirCalibration({ airZeroVoltageV: 2.0, levelStatus: 'ok' }).errors[0].code, 'AIR_ZERO_OUT_OF_RANGE', 'in the sensor band but not plausible in air');
    assert.equal(G.validateAirCalibration({ airZeroVoltageV: null }).errors[0].code, 'AIR_ZERO_MISSING');
    const ok = G.validateAirCalibration({ airZeroVoltageV: 0.81049, levelStatus: 'OK' });
    assert.equal(ok.ok, true);
    assert.equal(ok.value, 0.81);
  });

  test('site dimensions: rounded to the millimetre; wire, casing (< wire) and signed correction validated', () => {
    assert.deepEqual(plain(G.validateSiteDimensions({ wireLengthM: 52.0004, casingHeightM: 0.6, correctionM: -0.2 }).value), { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2, notes: '' });
    assert.deepEqual(plain(G.validateSiteDimensions({ wireLengthM: 52 }).value), { wireLengthM: 52, casingHeightM: 0, correctionM: 0, notes: '' }, 'casing and correction default to 0');
    const codes = (o: Record<string, unknown>) => G.validateSiteDimensions(o).errors.map((e) => e.code);
    assert.deepEqual(codes({ wireLengthM: 0 }), ['WIRE_INVALID']);
    assert.deepEqual(codes({ wireLengthM: '52' }), ['WIRE_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 52, casingHeightM: -0.1 }), ['CASING_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 52, casingHeightM: 21 }), ['CASING_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 5, casingHeightM: 5 }), ['CASING_NOT_BELOW_WIRE']);
    assert.deepEqual(codes({ wireLengthM: 52, correctionM: 60.5 }), ['CORRECTION_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 52, correctionM: -60.5 }), ['CORRECTION_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 52, notes: 'x'.repeat(1001) }), ['NOTES_INVALID']);
  });

  test('device commands and config: AIR_CAL / WIRE / CASING / CORRECTION with the firmware NVS keys', () => {
    assert.deepEqual(Object.keys(G.DEVICE_COMMANDS), ['AIR_CAL', 'WIRE', 'CASING', 'CORRECTION']);
    assert.deepEqual(plain(G.dimensionCommands(SITE_CAL({ correctionM: -0.2 }))), [{ key: 'WIRE', value: 52 }, { key: 'CASING', value: 0.6 }, { key: 'CORRECTION', value: -0.2 }]);
    assert.deepEqual(plain(G.toDeviceConfig(SITE_CAL({ airZeroVoltageV: 0.81 }))), { air_zero_v: 0.81, wire_length_m: 52, casing_height_m: 0.6, correction_m: 0.15 });
  });

  test('legacy two-point records map onto the field model (missing casing → 0, zero point → air zero)', () => {
    const legacy = { activeProfile: 'field', actualZeroV: 0.82, actualSpanV: 1.5, spanReferenceHeadM: 20, installationDepthM: 48, cableLengthM: 55, calibrationStatus: 'VALID', lastCalibrationDate: new Date('2026-12-01T00:00:00Z') };
    const n = G.normalizeStoredCalibration(legacy);
    assert.equal(n.airZeroVoltageV, 0.82);
    assert.equal(n.airCalibratedAt, '2026-12-01T00:00:00.000Z');
    assert.equal(n.wireLengthM, 48);
    assert.equal(n.casingHeightM, 0);
    assert.equal(n.correctionM, 0);
    assert.equal(n.calibrationStatus, 'VALID');
    const factory = G.normalizeStoredCalibration({ activeProfile: 'factory', actualZeroV: null, installationDepthM: 40 });
    assert.deepEqual([factory.airZeroVoltageV, factory.airCalibratedAt, factory.wireLengthM, factory.calibrationStatus], [0.5, null, 40, 'REQUIRED']);
    assert.deepEqual(plain(G.normalizeStoredCalibration(null)), plain(G.factoryDefaults()));
  });
});

describe('GLT500T rules are identical in the API, the dashboard and the ESP32 module', () => {
  const D = loadDashboardModule();

  test('same constants, labels, commands and factory defaults', () => {
    assert.deepEqual(plain(D.SPEC), plain(S));
    assert.deepEqual(plain(D.factoryDefaults()), plain(G.factoryDefaults()));
    assert.deepEqual(plain(D.DEVICE_COMMANDS), plain(G.DEVICE_COMMANDS));
    assert.equal(D.AIR_CAL_SENSOR_FAULT_MESSAGE, G.AIR_CAL_SENSOR_FAULT_MESSAGE);
    assert.equal(D.LEVEL_FAULT_LABEL, G.LEVEL_FAULT_LABEL);
    assert.equal(D.TEMPERATURE_FAULT_LABEL, G.TEMPERATURE_FAULT_LABEL);
  });

  test('same results on the same vectors', () => {
    const cals = [
      G.factoryDefaults(), SITE_CAL(), SITE_CAL({ correctionM: -0.2 }), SITE_CAL({ airZeroVoltageV: 0.81 }), SITE_CAL({ casingHeightM: 0 }),
      SITE_CAL({ wireLengthM: 10, casingHeightM: 1.5 }), { wireLengthM: 30 } as any, {} as any, null as any,
    ];
    const volts = [null, 0, 0.2, 0.34, 0.35, 0.5, 0.7, 0.81, 1.0, 1.234, 1.5, 2.5, 2.6, 2.61, 3.1];
    const statuses = [undefined, 'ok', 'OK', 'under_range', 'over_range', 'SENSOR_FAULT', ''];
    let n = 0;
    for (const cal of cals) for (const v of volts) for (const status of statuses) {
      const input = { levelVoltageV: v, levelStatus: status, calibration: cal };
      assert.deepEqual(plain(D.evaluateLevel(input)), plain(G.evaluateLevel(input)), JSON.stringify(input));
      n++;
    }
    assert.ok(n > 900);
    for (const input of [{ temperatureC: 24.3, temperatureStatus: 'ok' }, { temperatureC: -127, temperatureStatus: 'fault' }, { temperatureC: null }, { temperatureC: 20 }]) {
      assert.deepEqual(plain(D.evaluateTemperature(input)), plain(G.evaluateTemperature(input)));
    }
    const dims: Record<string, unknown>[] = [
      { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2 }, { wireLengthM: 52.0004 }, { wireLengthM: 5, casingHeightM: 5 }, { wireLengthM: 0 },
      { wireLengthM: '52' }, { wireLengthM: 52, correctionM: 61 }, { wireLengthM: 52, casingHeightM: 21 }, { wireLengthM: 52, notes: 'n' }, {},
    ];
    for (const d of dims) assert.deepEqual(plain(D.validateSiteDimensions(d)), plain(G.validateSiteDimensions(d)), JSON.stringify(d));
    for (const a of [{ airZeroVoltageV: 0.81, levelStatus: 'ok' }, { airZeroVoltageV: 0.2, levelStatus: 'under_range' }, { airZeroVoltageV: 2 }, { airZeroVoltageV: null }, { airZeroVoltageV: 0.81049 }]) {
      assert.deepEqual(plain(D.validateAirCalibration(a)), plain(G.validateAirCalibration(a)), JSON.stringify(a));
    }
    for (const c of cals) {
      assert.deepEqual(plain(D.dimensionCommands(c)), plain(G.dimensionCommands(c)));
      assert.deepEqual(plain(D.toDeviceConfig(c)), plain(G.toDeviceConfig(c)));
      assert.equal(D.calibrationStatusOf(c), G.calibrationStatusOf(c));
    }
  });

  test('ESP32 header: constants equal the spec, the same formula, and no pin / ADC / relay code', () => {
    const h = readFileSync(path.join(ROOT, 'firmware/groundwater_glt500t/glt500t_calibration.h'), 'utf8');
    const consts = new Map([...h.matchAll(/GLT500T_([A-Z_]+)\s*=\s*([0-9.]+)f?;/g)].map((m) => [m[1], Number(m[2])]));
    const shared = Object.entries(S).filter(([k, v]) => k !== 'HISTORY_LIMIT' && typeof v === 'number');
    assert.ok(shared.length >= 14);
    for (const [k, v] of shared) assert.equal(consts.get(k), v, `GLT500T_${k}`);
    assert.match(h, /GLT500T_SENSOR_MODEL = "GLT500T"/);
    const code = h.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(code, /\(\(v - airZeroV\) \/ GLT500T_SPAN_V\) \* GLT500T_SENSOR_RANGE_M/);
    assert.match(code, /\(c\.wireLengthM - c\.casingHeightM\) - waterDepthM \+ c\.correctionM/);
    for (const key of ['air_zero_v', 'wire_length_m', 'casing_height_m', 'correction_m']) assert.match(code, new RegExp(`"${key}"`));
    for (const cmd of ['AIR_CAL', 'WIRE', 'CASING', 'CORRECTION']) assert.match(code, new RegExp(`"${cmd}`));
    assert.doesNotMatch(code, /pinMode|digitalWrite|digitalRead|analogRead|ledc|relay|gpio/i);
  });
});

describe('ESP32 + EC200U-CN 4G sketch (firmware/groundwater_glt500t/glt500t_ec200u)', () => {
  const dir = path.join(ROOT, 'firmware/groundwater_glt500t');
  const ino = readFileSync(path.join(dir, 'glt500t_ec200u/glt500t_ec200u.ino'), 'utf8');

  test('its copy of glt500t_calibration.h (Arduino IDE needs it in the sketch folder) is identical to the shared one', () => {
    assert.equal(readFileSync(path.join(dir, 'glt500t_ec200u/glt500t_calibration.h'), 'utf8'), readFileSync(path.join(dir, 'glt500t_calibration.h'), 'utf8'));
    assert.match(ino, /#include "glt500t_calibration\.h"/);
    assert.match(ino, /glt500t::applyCommand\(msg, cal, liveV, /, 'every SCADA command (AIR_CAL / WIRE / CASING / CORRECTION / JSON) goes through the shared header');
    assert.match(ino, /glt500t::evaluate\(levelV, cal\)/, 'BGL from the shared formula');
  });

  test('credentials are placeholders the compiler refuses; TLS on 8883; no secrets in the file', () => {
    for (const [name, value] of [['CELL_APN', 'YOUR_SIM_APN'], ['MQTT_HOST', 'YOUR_HIVEMQ_CLUSTER_HOST'], ['MQTT_USER', 'YOUR_HIVEMQ_USERNAME'], ['MQTT_PASS', 'YOUR_HIVEMQ_PASSWORD'], ['MQTT_TOPIC_ROOT', 'capuf/glt500t/replace-with-unique-site-id']]) {
      assert.match(ino, new RegExp(`#define ${name}\\s+"${value}"`), name);
      assert.match(ino, new RegExp(`static_assert\\(!placeholder\\(${name}\\)`), `${name} guarded`);
    }
    assert.match(ino, /#define MQTT_PORT\s+8883/);
    assert.match(ino, /AT\+QMTCFG=\\"ssl\\",%u,1,%u/);
    assert.match(ino, /AT\+QMTCFG=\\"will\\",%u,1,1,1,\\"%s\\",\\"offline\\"/, 'retained QoS 1 Last Will "offline"');
    assert.doesNotMatch(ino, /[0-9a-f]{32}\.s\d\.[a-z]{2}\.hivemq\.cloud/i);
  });

  test('telemetry carries every field the SCADA reads, and only those', () => {
    const known = new Set<string>([...TELEMETRY_NUMBER_FIELDS, ...TELEMETRY_TEXT_FIELDS]);
    const body = ino.slice(ino.indexOf('void publishTelemetry()'), ino.indexOf('// ---------------------------------------------------------------- Arduino'));
    const keys = new Set([...body.matchAll(/\\"([a-z_]+)\\":(?:%|\\")/g)].map((m) => m[1]));
    assert.ok(keys.size >= 16, [...keys].join(','));
    for (const k of keys) assert.ok(known.has(k), `unknown telemetry key ${k}`);
    for (const k of known) assert.ok(keys.has(k), `telemetry key ${k} missing`);
  });

  test('ACKs: "applied" is accepted by the backend, "rejected" is not; AIR_CAL is refused on a sensor fault', () => {
    assert.match(ino, /\\"result\\":\\"applied\\"/);
    const applied = parseAck('{"key":"AIR_CAL","value":0.810,"result":"applied","cal_count":1}');
    assert.equal(applied?.accepted, true);
    assert.equal(applied?.value, 0.81);
    const rejected = parseAck('{"key":"AIR_CAL","value":null,"result":"rejected","reason":"sensor under_range: connect sensor in open air","cal_count":1}');
    assert.equal(rejected?.accepted, false);
    assert.match(ino, /isAirCalCommand\(msg\) && strcmp\(lastLevelStatus, "ok"\) != 0/);
    for (const key of Object.keys(G.DEVICE_COMMANDS)) assert.match(readFileSync(path.join(dir, 'glt500t_calibration.h'), 'utf8'), new RegExp(`"${key}`), key);
  });
});

// ─── API ─────────────────────────────────────────────────────────────────────

const users = memoryCollection();
const cals = memoryCollection([['owner', 'siteTopic']]);
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let base = '';
let engineer: any, engineer2: any, operator: any, noScada: any;

const mkUser = (role: string, permissions: string[]) =>
  seed(users, { name: `${role} ${crypto.randomBytes(2).toString('hex')}`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true, authProvider: 'google', permissions, subpagePermissions: [] });

async function call(method: string, site: string, user?: any, body?: unknown, suffix = '') {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}/api/ground-monitoring/calibration/${encodeURIComponent(site)}${suffix}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
const actions = () => logs.docs.map((l) => l.action);

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {};
  restores.push(installStubs(User, users), installStubs(GroundSensorCalibration, cals), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs));
  engineer = await mkUser('engineer', ['dashboard', 'scada']);
  engineer2 = await mkUser('engineer', ['dashboard', 'scada']);
  operator = await mkUser('operator', ['dashboard', 'scada']);
  noScada = await mkUser('operator', ['dashboard', 'reports']);
  const app = express();
  app.use(express.json());
  app.use('/api/ground-monitoring/calibration', groundCalibrationRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.forEach((r) => r());
  Object.assign(console, savedConsole);
});

describe('/api/ground-monitoring/calibration', () => {
  const SITE = 'spaceauto/gw/bw3';
  const DIMS = { wireLengthM: 52, casingHeightM: 0.6, correctionM: 0.15 };

  test('site keys: topic roots only', () => {
    assert.equal(normalizeSiteKey('spaceauto/gw/bw3/'), 'spaceauto/gw/bw3');
    assert.equal(normalizeSiteKey('capuf/demo/esp32-dht22/replace-with-unique-id'), 'capuf/demo/esp32-dht22/replace-with-unique-id');
    for (const bad of ['', 'a/#', 'a/+/b', 'a//b', '../x', 'a/./b', 'a/..', '..', 'a b', 'x'.repeat(129), 5]) assert.equal(normalizeSiteKey(bad), null, String(bad));
  });

  test('auth, page and module are required', async () => {
    assert.equal((await call('GET', SITE)).status, 401);
    const r = await call('GET', SITE, noScada);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'PAGE_FORBIDDEN');
    assert.equal((await call('GET', 'bad#key', engineer)).status, 400);
  });

  test('GET a site never calibrated → factory defaults, not persisted, status REQUIRED', async () => {
    const r = await call('GET', SITE, operator);
    assert.equal(r.status, 200);
    assert.equal(r.json.persisted, false);
    assert.equal(r.json.canEdit, false, 'operators cannot edit');
    assert.deepEqual(r.json.calibration, plain(G.factoryDefaults()));
    assert.equal(r.json.spec.FACTORY_ZERO_V, 0.5);
    assert.equal(r.json.spec.SPAN_V, 2);
    assert.equal((await call('GET', SITE, engineer)).json.canEdit, true);
  });

  test('operators cannot save, air-calibrate or restore (403, audited)', async () => {
    const r = await call('PUT', SITE, operator, DIMS);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'FORBIDDEN');
    assert.equal((await call('POST', SITE, operator, { airZeroVoltageV: 0.81 }, '/air-calibration')).status, 403);
    assert.equal((await call('POST', SITE, operator, {}, '/restore-factory')).status, 403);
    assert.ok(actions().filter((a) => a === 'GROUND_CALIBRATION_DENIED').length >= 3);
    assert.equal(cals.docs.length, 0);
  });

  test('PUT rejects invalid dimensions with every error; nothing stored', async () => {
    const both = await call('PUT', SITE, engineer, { wireLengthM: 0, correctionM: 99 });
    assert.equal(both.status, 400);
    assert.equal(both.json.code, 'CALIBRATION_INVALID');
    assert.deepEqual(both.json.errors.map((e: any) => e.code).sort(), ['CORRECTION_INVALID', 'WIRE_INVALID']);
    const casing = await call('PUT', SITE, engineer, { wireLengthM: 5, casingHeightM: 5 });
    assert.deepEqual(casing.json.errors.map((e: any) => e.code), ['CASING_NOT_BELOW_WIRE']);
    assert.equal((await call('PUT', SITE, engineer, [1, 2])).status, 400);
    assert.equal(cals.docs.length, 0, 'nothing stored');
  });

  test('Step 2: PUT stores wire, casing and a signed correction, keeps the air zero, audited', async () => {
    const r = await call('PUT', SITE, engineer, { ...DIMS, correctionM: -0.2, airZeroVoltageV: 9, calibrationStatus: 'VALID', notes: 'dip meter 21.2 m' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const c = r.json.calibration;
    assert.deepEqual([c.wireLengthM, c.casingHeightM, c.correctionM, c.notes], [52, 0.6, -0.2, 'dip meter 21.2 m']);
    assert.equal(c.airZeroVoltageV, 0.5, 'client-sent air zero is ignored: only Air Calibration changes it');
    assert.equal(c.calibrationStatus, 'REQUIRED', 'no Air Calibration yet');
    assert.equal(c.calibratedBy, engineer.name);
    close(G.evaluateLevel({ levelVoltageV: 1.5, levelStatus: 'ok', calibration: c }).waterLevelBglM, 21.2);
    const log = logs.docs.find((l) => l.action === 'GROUND_CALIBRATION_SAVED');
    assert.ok(log, 'audited');
    assert.equal(log.module, 'ground_monitoring');
    assert.equal(log.details.correctionM, -0.2);
    close(log.details.sensorDepthM, 51.4);
    assert.equal(log.before.wireLengthM, 50);
    assert.equal(log.after.casingHeightM, 0.6);
  });

  test('Step 1: Air Calibration stores the live voltage as the zero (VALID), audited; 0.81 V → 0.00 m of water', async () => {
    const r = await call('POST', SITE, engineer, { airZeroVoltageV: 0.8104, levelStatus: 'ok' }, '/air-calibration');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const c = r.json.calibration;
    assert.equal(c.airZeroVoltageV, 0.81);
    assert.ok(c.airCalibratedAt);
    assert.equal(c.calibrationStatus, 'VALID');
    assert.deepEqual([c.wireLengthM, c.casingHeightM, c.correctionM], [52, 0.6, -0.2], 'site dimensions kept');
    const at = G.evaluateLevel({ levelVoltageV: 0.81, levelStatus: 'ok', calibration: c });
    assert.equal(at.waterDepthM, 0);
    close(at.waterLevelBglM, 51.2);
    const log = logs.docs.find((l) => l.action === 'GROUND_AIR_CALIBRATION');
    assert.ok(log);
    assert.equal(log.details.airZeroVoltageV, 0.81);
    assert.equal(log.details.previousAirZeroVoltageV, 0.5);
    const g = await call('GET', SITE, engineer);
    assert.equal(g.json.persisted, true);
    assert.deepEqual(g.json.history.map((h: any) => h.action), ['air-calibration', 'save']);
  });

  test('Air Calibration is refused (409 SENSOR_FAULT, audited) on an out-of-range sensor', async () => {
    const before = cals.docs.find((d) => d.siteTopic === SITE).airZeroVoltageV;
    for (const body of [{ airZeroVoltageV: 0.2, levelStatus: 'under_range' }, { airZeroVoltageV: 0.81, levelStatus: 'over_range' }, { airZeroVoltageV: 2.8 }]) {
      const r = await call('POST', SITE, engineer, body, '/air-calibration');
      assert.equal(r.status, 409, JSON.stringify(body));
      assert.equal(r.json.code, 'SENSOR_FAULT');
      assert.equal(r.json.message, 'Connect sensor in open air before running Air Calibration.');
    }
    assert.equal((await call('POST', SITE, engineer, { airZeroVoltageV: 2.0 }, '/air-calibration')).json.code, 'CALIBRATION_INVALID');
    assert.equal(cals.docs.find((d) => d.siteTopic === SITE).airZeroVoltageV, before, 'unchanged');
    assert.ok(actions().filter((a) => a === 'GROUND_AIR_CALIBRATION_REFUSED').length >= 3);
  });

  test('Air Calibration is refused when the backend\'s own live data shows a fault, whatever the request says', async () => {
    const previous = getGroundMonitoringService();
    const svc = new GroundMonitoringService({ GROUND_REQUIRE_REGISTERED_SITES: 'false' } as NodeJS.ProcessEnv);
    setGroundMonitoringService(svc);
    try {
      svc.handleMessage('capuf/glt500t/bw9', JSON.stringify({ level_voltage_v: 0.21, level_status: 'under_range' }));
      const r = await call('POST', 'capuf/glt500t/bw9', engineer, { airZeroVoltageV: 0.81, levelStatus: 'ok' }, '/air-calibration');
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'SENSOR_FAULT');
      svc.handleMessage('capuf/glt500t/bw9', JSON.stringify({ level_voltage_v: 0.81, level_status: 'ok' }));
      assert.equal((await call('POST', 'capuf/glt500t/bw9', engineer, { airZeroVoltageV: 0.81, levelStatus: 'ok' }, '/air-calibration')).status, 200);
    } finally {
      setGroundMonitoringService(previous);
    }
  });

  test('owner-scoped: another engineer sees factory defaults for the same topic root', async () => {
    const r = await call('GET', SITE, engineer2);
    assert.equal(r.json.persisted, false);
    assert.equal(r.json.calibration.airZeroVoltageV, 0.5);
  });

  test('restore-factory: air zero 0.500 V and correction 0 (REQUIRED), wire and casing kept, history preserved, audited', async () => {
    const r = await call('POST', SITE, engineer, {}, '/restore-factory');
    assert.equal(r.status, 200);
    const c = r.json.calibration;
    assert.deepEqual([c.airZeroVoltageV, c.airCalibratedAt, c.correctionM, c.calibrationStatus], [0.5, null, 0, 'REQUIRED']);
    assert.deepEqual([c.wireLengthM, c.casingHeightM], [52, 0.6]);
    assert.deepEqual(r.json.history.map((h: any) => h.action), ['restore-factory', 'air-calibration', 'save']);
    assert.equal(r.json.history[1].airZeroVoltageV, 0.81, 'the air calibration stays in the audit history');
    const log = logs.docs.find((l) => l.action === 'GROUND_CALIBRATION_RESTORED');
    assert.ok(log);
    assert.equal(log.details.previousAirZeroVoltageV, 0.81);
  });

  test('a legacy two-point record (no casing) is served in the field model and upgraded on save', async () => {
    seed(cals, {
      owner: engineer._id, siteTopic: 'legacy/site', deviceKey: 'legacy/site', sensorModel: 'GLT500T', activeProfile: 'field',
      actualZeroV: 0.82, actualSpanV: 1.5, spanReferenceHeadM: 20, installationDepthM: 48, cableLengthM: 55,
      calibrationStatus: 'VALID', lastCalibrationDate: new Date('2026-12-01T00:00:00Z'), calibratedBy: 'Old', notes: '',
      history: [{ at: new Date('2026-12-01T00:00:00Z'), action: 'save', byName: 'Old', activeProfile: 'field', actualZeroV: 0.82, installationDepthM: 48, calibrationStatus: 'VALID' }],
    });
    const g = await call('GET', 'legacy/site', engineer);
    assert.equal(g.status, 200);
    const c = g.json.calibration;
    assert.deepEqual([c.airZeroVoltageV, c.wireLengthM, c.casingHeightM, c.correctionM, c.calibrationStatus], [0.82, 48, 0, 0, 'VALID']);
    assert.equal(g.json.history[0].airZeroVoltageV, 0.82);
    const p = await call('PUT', 'legacy/site', engineer, { wireLengthM: 48.5, casingHeightM: 0.5 });
    assert.equal(p.status, 200);
    assert.deepEqual([p.json.calibration.airZeroVoltageV, p.json.calibration.wireLengthM, p.json.calibration.casingHeightM], [0.82, 48.5, 0.5]);
  });

  test('history is capped', async () => {
    for (let i = 0; i < S.HISTORY_LIMIT + 3; i++) {
      const r = await call('PUT', 'site/cap', engineer, { wireLengthM: 40 + i });
      assert.equal(r.status, 200);
    }
    const doc = cals.docs.find((d) => d.siteTopic === 'site/cap');
    assert.equal(doc.history.length, S.HISTORY_LIMIT);
    assert.equal(doc.history[doc.history.length - 1].wireLengthM, 40 + S.HISTORY_LIMIT + 2);
  });
});

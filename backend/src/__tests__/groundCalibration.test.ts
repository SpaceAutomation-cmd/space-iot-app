/**
 * GLT500T sensor calibration (Ground Monitoring):
 *  - maths: factory vs field profile, coefficients, BGL (negative = above ground, never clamped),
 *    the 0.82 V zero-deviation warning, invalid / reversed points, fault detection;
 *  - single source of truth: the dashboard module (frontend/public/ground-monitoring/glt500t-calibration.js)
 *    gives the same results as services/glt500tCalibration.ts on the same vectors, and the ESP32
 *    header's constants equal the spec;
 *  - API: /api/ground-monitoring/calibration over HTTP through the real router (auth → page → module
 *    → role → limiter): defaults, strict validation, server-side coefficients, zero-deviation
 *    confirmation, audit log, owner scoping, restore-factory keeping the history, RBAC.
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

const FIELD_082 = { activeProfile: 'field', actualZeroV: 0.82, actualSpanV: 1.5, spanReferenceHeadM: 20, installationDepthM: 50, cableLengthM: 55 };

// ─── Maths ───────────────────────────────────────────────────────────────────

describe('GLT500T maths', () => {
  test('factory profile: H = ((V − 0.501) / (2.5 − 0.501)) × 60, BGL = depth − H', () => {
    const c = G.computeCoefficients(G.factoryDefaults())!;
    assert.equal(c.profile, 'factory');
    close(G.headFromVoltage(0.501, c), 0);
    close(G.headFromVoltage(2.5, c), 60);
    close(G.headFromVoltage(1.5005, c), 30);
    close(G.FACTORY_GAIN_M_PER_V, 60 / 1.999);
    // V giving 30 m of head with the sensor at 50 m → 20.00 m BGL
    const v = 0.501 + (30 / 60) * (2.5 - 0.501);
    const r = G.evaluateReading({ voltageV: v, calibration: { ...G.factoryDefaults(), calibrationStatus: 'VALID' }, now: 0, online: true });
    assert.equal(r.indicator, 'GREEN');
    close(r.headM, 30, 1e-9);
    assert.equal(G.formatBgl(r), '20.00 m BGL');
  });

  test('field two-point profile: H = ((V − V0) / (V1 − V0)) × H1; offset and gain derived', () => {
    const res = G.validateCalibration({ ...FIELD_082, zeroDeviationAcknowledged: true }, { requireZeroDeviationAck: true });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const cal = res.value!;
    close(cal.calibrationOffsetV, 0.82 - 0.501);
    close(cal.calibrationGain, 20 / (1.5 - 0.82));
    const c = G.computeCoefficients(cal)!;
    assert.equal(c.profile, 'field');
    close(G.headFromVoltage(0.82, c), 0);
    close(G.headFromVoltage(1.5, c), 20);
    close(G.headFromVoltage(1.16, c), 10);
  });

  test('profiles are never mixed: factory ignores stored field points; field never uses factory zero', () => {
    const stored = { ...FIELD_082, activeProfile: 'factory' as const, calibrationStatus: 'VALID' as const };
    const f = G.computeCoefficients(stored)!;
    assert.deepEqual([f.zeroV, f.spanV, f.spanHeadM, f.offsetV], [0.501, 2.5, 60, 0]);
    const fld = G.computeCoefficients({ ...stored, activeProfile: 'field' })!;
    assert.deepEqual([fld.zeroV, fld.spanV, fld.spanHeadM], [0.82, 1.5, 20]);
    assert.equal(G.computeCoefficients({ activeProfile: 'field', actualZeroV: 0.82, calibrationStatus: 'VALID' }), null, 'incomplete field profile is not usable');
  });

  test('0.82 V measured zero: +0.319 V deviation warning, and saving needs explicit confirmation', () => {
    const z = G.zeroDeviation(0.82);
    assert.equal(z.significant, true);
    close(z.deviationV, 0.319, 1e-12);
    assert.match(z.message, /0\.820 V does not match factory zero 0\.501 V \(\+0\.319 V offset\)/);
    assert.equal(G.zeroDeviation(0.53).significant, false);

    const unconfirmed = G.validateCalibration(FIELD_082, { requireZeroDeviationAck: true });
    assert.equal(unconfirmed.ok, false);
    assert.deepEqual(unconfirmed.errors.map((e) => e.code), ['ZERO_DEVIATION_UNCONFIRMED']);
    assert.ok(unconfirmed.warnings.some((w) => w.code === 'ZERO_DEVIATION'));
    // The check alone (Step 8 preview) warns but does not block; a factory switch needs no confirmation.
    assert.equal(G.validateCalibration(FIELD_082).ok, true);
    assert.equal(G.validateCalibration({ ...FIELD_082, activeProfile: 'factory' }, { requireZeroDeviationAck: true }).ok, true);
  });

  test('invalid points are rejected: reversed, equal, tiny span, missing / zero / over-range H1, out of band', () => {
    const codes = (o: Record<string, unknown>) => G.validateCalibration({ ...FIELD_082, zeroDeviationAcknowledged: true, ...o }).errors.map((e) => e.code);
    assert.deepEqual(codes({ actualZeroV: 1.5, actualSpanV: 0.82 }), ['ZERO_SPAN_REVERSED']);
    assert.deepEqual(codes({ actualZeroV: 1.0, actualSpanV: 1.0 }), ['ZERO_SPAN_REVERSED']);
    assert.deepEqual(codes({ actualZeroV: 1.0, actualSpanV: 1.02 }), ['SPAN_TOO_SMALL']);
    assert.deepEqual(codes({ spanReferenceHeadM: null }), ['HEAD_INVALID']);
    assert.deepEqual(codes({ spanReferenceHeadM: 0 }), ['HEAD_INVALID']);
    assert.deepEqual(codes({ spanReferenceHeadM: 61 }), ['HEAD_OUT_OF_RANGE']);
    assert.deepEqual(codes({ actualZeroV: 0.1 }), ['ZERO_OUT_OF_BAND']);
    assert.deepEqual(codes({ actualSpanV: 3.2 }), ['SPAN_OUT_OF_BAND']);
    assert.deepEqual(codes({ actualSpanV: undefined }), ['SPAN_MISSING']);
    assert.deepEqual(codes({ actualZeroV: '0.82' }), ['ZERO_MISSING'], 'strings are not numbers');
    assert.deepEqual(codes({ installationDepthM: 0 }), ['DEPTH_INVALID']);
    assert.deepEqual(codes({ cableLengthM: 40 }), ['CABLE_SHORTER_THAN_DEPTH']);
    assert.deepEqual(codes({ sensorRangeM: 100, factoryZeroV: 0.4 }), ['FACTORY_CONSTANT_CHANGED', 'FACTORY_CONSTANT_CHANGED']);
    assert.deepEqual(codes({ activeProfile: 'mixed' }), ['PROFILE_INVALID']);
  });

  test('water above ground: negative BGL is shown with a warning, never clamped', () => {
    const cal = { ...G.factoryDefaults(), installationDepthM: 10, calibrationStatus: 'VALID' as const };
    const v = 0.501 + (12 / 60) * 1.999; // 12 m head, sensor at 10 m
    const r = G.evaluateReading({ voltageV: v, calibration: cal, now: 0, online: true });
    assert.equal(r.valid, true);
    assert.equal(r.aboveGround, true);
    close(r.bglM, -2, 1e-9);
    assert.equal(G.formatBgl(r), '-2.00 m BGL');
    assert.ok(r.warnings.some((w) => w.code === 'WATER_ABOVE_GROUND'));
  });

  test('fault detection: offline, electrical limits, sustained rail = disconnected, unstable, over-range, dry', () => {
    const valid = { ...G.factoryDefaults(), calibrationStatus: 'VALID' as const };
    const now = 100_000;
    const series = (vs: number[]) => vs.map((v, i) => ({ t: now - (vs.length - 1 - i) * 2000, v }));
    const ev = (v: number, extra: Partial<G.ReadingInput> = {}) => G.evaluateReading({ voltageV: v, calibration: valid, now, online: true, ...extra });
    const codes = (r: ReturnType<typeof ev>) => r.faults.map((f) => f.code);

    const off = ev(1.2, { online: false });
    assert.deepEqual([off.indicator, codes(off)], ['GRAY', ['SENSOR_OFFLINE']]);
    assert.equal(G.formatBgl(off), 'INVALID');
    assert.equal(G.evaluateReading({ voltageV: null, calibration: valid, now }).indicator, 'GRAY');

    // A single low reading is "below the electrical limit"; the same value held at the rail is "disconnected".
    assert.deepEqual(codes(ev(0.01, { samples: series([0.01]) })), ['ADC_BELOW_LIMIT']);
    assert.deepEqual(codes(ev(0.01, { samples: series([0.01, 0.0, 0.01, 0.0, 0.01]) })), ['SENSOR_DISCONNECTED']);
    assert.deepEqual(codes(ev(3.29, { samples: series([3.29, 3.3, 3.29, 3.3, 3.29]) })), ['SENSOR_DISCONNECTED']);
    assert.deepEqual(codes(ev(0.15)), ['ADC_BELOW_LIMIT'], '0.15 V is a fault, not a level and not "dry"');
    assert.deepEqual(codes(ev(3.15)), ['ADC_ABOVE_LIMIT']);
    assert.deepEqual(codes(ev(1.2, { samples: series([1.1, 1.3, 1.1, 1.3, 1.2]) })), ['OUTPUT_UNSTABLE']);
    assert.deepEqual(codes(ev(1.2, { samples: series([1.2, 1.201, 1.199, 1.2, 1.2]) })), [], 'stable');

    // Over range: a field calibration whose full scale sits inside the electrical band.
    const field = { ...G.validateCalibration({ ...FIELD_082, zeroDeviationAcknowledged: true }).value!, calibrationStatus: 'VALID' as const };
    const vOver = 0.82 + 62 / field.calibrationGain!;
    assert.ok(vOver < S.ELECTRICAL_MAX_V);
    assert.deepEqual(codes(G.evaluateReading({ voltageV: vOver, calibration: field, now, online: true })), ['OUT_OF_RANGE_PRESSURE']);

    // Below the calibrated zero: within the noise margin = at zero; beyond it = dry (verified zero only).
    const atZero = G.evaluateReading({ voltageV: 0.81, calibration: field, now, online: true });
    assert.equal(atZero.valid, true);
    assert.equal(atZero.headM, 0);
    assert.ok(atZero.warnings.some((w) => w.code === 'AT_ZERO_WITHIN_NOISE'));
    assert.deepEqual(codes(G.evaluateReading({ voltageV: 0.7, calibration: field, now, online: true })), ['HYDROSTATIC_CONTACT_LOSS']);
    assert.deepEqual(codes(G.evaluateReading({ voltageV: 0.7, calibration: { ...field, calibrationStatus: 'REQUIRED' }, now, online: true })), ['BELOW_ZERO_UNVERIFIED']);
    const invalid = G.evaluateReading({ voltageV: 1.2, calibration: { ...field, actualZeroV: 1.6 }, now, online: true });
    assert.deepEqual([invalid.indicator, codes(invalid)], ['RED', ['ZERO_SPAN_REVERSED']]);
    assert.equal(G.formatBgl(invalid), 'INVALID');
    // Valid reading with an unverified (REQUIRED) calibration is YELLOW.
    assert.equal(G.evaluateReading({ voltageV: 1.2, calibration: G.factoryDefaults(), now, online: true }).indicator, 'YELLOW');
  });

  test('device JSON round trip (ESP32 module keys)', () => {
    const cal = G.validateCalibration({ ...FIELD_082, zeroDeviationAcknowledged: true }).value!;
    const dev = G.toDeviceConfig(cal);
    assert.deepEqual(dev, { model: 'GLT500T', profile: 'field', v0: 0.82, v1: 1.5, h1: 20, depth: 50, range: 60 });
    assert.deepEqual(G.fromDeviceConfig(dev), { activeProfile: 'field', actualZeroV: 0.82, actualSpanV: 1.5, spanReferenceHeadM: 20, installationDepthM: 50 });
    assert.equal(G.fromDeviceConfig({ ...dev, range: 100 }), null);
    assert.equal(G.fromDeviceConfig({ ...dev, model: 'OTHER' }), null);
  });
});

// ─── Single source of truth ──────────────────────────────────────────────────

describe('GLT500T rules are identical in the API, the dashboard and the ESP32 module', () => {
  const D = loadDashboardModule();

  test('same constants and factory defaults', () => {
    assert.deepEqual(plain(D.SPEC), plain(S));
    assert.equal(D.FACTORY_GAIN_M_PER_V, G.FACTORY_GAIN_M_PER_V);
    assert.deepEqual(plain(D.factoryDefaults()), plain(G.factoryDefaults()));
    assert.deepEqual(plain(D.FAULT_LABELS), plain(G.FAULT_LABELS));
  });

  test('same results on the same vectors', () => {
    const now = 500_000;
    const series = (vs: number[]) => vs.map((v, i) => ({ t: now - (vs.length - 1 - i) * 2000, v }));
    const cals: Record<string, unknown>[] = [
      { ...FIELD_082 }, { ...FIELD_082, zeroDeviationAcknowledged: true }, { ...FIELD_082, activeProfile: 'factory' },
      { ...FIELD_082, actualZeroV: 1.5, actualSpanV: 0.8 }, { ...FIELD_082, spanReferenceHeadM: 70 }, { ...FIELD_082, cableLengthM: 10 },
      { activeProfile: 'factory', installationDepthM: 50, cableLengthM: 50 }, { activeProfile: 'field', installationDepthM: 50, cableLengthM: 60 },
      { ...FIELD_082, actualSpanV: 1.0, spanReferenceHeadM: 59 }, { ...FIELD_082, sensorRangeM: 61 }, {},
    ];
    for (const c of cals) {
      for (const opts of [{}, { requireZeroDeviationAck: true }]) {
        assert.deepEqual(plain(D.validateCalibration(c, opts)), plain(G.validateCalibration(c, opts)), JSON.stringify([c, opts]));
      }
    }
    const field = { ...G.validateCalibration({ ...FIELD_082, zeroDeviationAcknowledged: true }).value!, calibrationStatus: 'VALID' };
    const readingCals = [field, G.factoryDefaults(), { ...G.factoryDefaults(), calibrationStatus: 'VALID', installationDepthM: 10 }, { ...field, actualZeroV: 1.6 }, { ...field, calibrationStatus: 'INVALID' }];
    const volts = [null, 0, 0.01, 0.15, 0.2, 0.5, 0.501, 0.7, 0.81, 0.82, 1.16, 1.5, 2.5, 3.1, 3.15, 3.29];
    const sampleSets = [undefined, series([1.2, 1.2, 1.2, 1.2, 1.2]), series([1.1, 1.3, 1.1, 1.3, 1.2]), series([0.01, 0, 0.01, 0, 0.01]), series([3.29, 3.3, 3.29, 3.3, 3.29])];
    let n = 0;
    for (const cal of readingCals) for (const v of volts) for (const samples of sampleSets) for (const online of [true, false, null]) {
      const input = { voltageV: v, calibration: cal, samples, online, now };
      assert.deepEqual(plain(D.evaluateReading(input)), plain(G.evaluateReading(input as G.ReadingInput)), JSON.stringify(input));
      n++;
    }
    assert.ok(n > 1000);
    for (const v of [0.5, 0.501, 0.53, 0.82, 0.3]) assert.deepEqual(plain(D.zeroDeviation(v)), plain(G.zeroDeviation(v)));
    for (const s of [undefined, null, 2.9, 3.0, 5.0, 5.1, 5.2, 12]) assert.deepEqual(plain(D.checkSupply(s)), plain(G.checkSupply(s)));
    for (const set of sampleSets) assert.deepEqual(plain(D.captureStable(set, now)), plain(G.captureStable(set, now)));
  });

  test('same calibration report text', () => {
    const before = G.factoryDefaults();
    const after = { ...G.validateCalibration({ ...FIELD_082, zeroDeviationAcknowledged: true }).value!, lastCalibrationDate: '2026-12-13T10:00:00.000Z' };
    const args = { siteKey: 'spaceauto/gw/bw3', before, after, at: '2026-12-13T10:00:00.000Z', by: 'Field Engineer' };
    const r = G.buildCalibrationReport(args);
    assert.deepEqual(plain(D.buildCalibrationReport(args)), plain(r));
    const text = G.formatCalibrationReport(r);
    assert.equal(D.formatCalibrationReport(D.buildCalibrationReport(args)), text);
    assert.match(text, /GLT500T SENSOR CALIBRATION REPORT/);
    assert.match(text, /Actual zero V0\s+—\s+0\.820 V/);
    assert.match(text, /Calibration offset\s+\+0\.000 V\s+\+0\.319 V/);
    assert.match(text, /\+0\.319 V offset/);
  });

  test('ESP32 header constants equal the spec', () => {
    const h = readFileSync(path.join(ROOT, 'firmware/groundwater_glt500t/glt500t_calibration.h'), 'utf8');
    const consts = new Map([...h.matchAll(/GLT500T_([A-Z_]+)\s*=\s*([0-9.]+)f?;/g)].map((m) => [m[1], Number(m[2])]));
    const shared = Object.entries(S).filter(([k]) => !['MAX_CABLE_LENGTH_M', 'HISTORY_LIMIT'].includes(k) && typeof (S as any)[k] === 'number');
    for (const [k, v] of shared) assert.equal(consts.get(k), v, `GLT500T_${k}`);
    assert.match(h, /GLT500T_SENSOR_MODEL = "GLT500T"/);
    // The module never touches pins, the ADC or relays (code only; comments may mention them).
    const code = h.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(code, /pinMode|digitalWrite|digitalRead|analogRead|ledc|relay|gpio/i);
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
    assert.equal(r.json.spec.FACTORY_ZERO_V, 0.501);
    assert.equal((await call('GET', SITE, engineer)).json.canEdit, true);
  });

  test('operators cannot save or restore (403, audited)', async () => {
    const r = await call('PUT', SITE, operator, { ...FIELD_082, zeroDeviationAcknowledged: true });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'FORBIDDEN');
    assert.equal((await call('POST', SITE, operator, {}, '/restore-factory')).status, 403);
    assert.ok(actions().filter((a) => a === 'GROUND_CALIBRATION_DENIED').length >= 2);
    assert.equal(cals.docs.length, 0);
  });

  test('PUT rejects invalid calibrations with every error', async () => {
    const reversed = await call('PUT', SITE, engineer, { ...FIELD_082, actualZeroV: 1.5, actualSpanV: 0.9, zeroDeviationAcknowledged: true });
    assert.equal(reversed.status, 400);
    assert.equal(reversed.json.code, 'CALIBRATION_INVALID');
    assert.ok(reversed.json.errors.some((e: any) => e.code === 'ZERO_SPAN_REVERSED'));
    const noHead = await call('PUT', SITE, engineer, { ...FIELD_082, spanReferenceHeadM: 0, zeroDeviationAcknowledged: true });
    assert.deepEqual(noHead.json.errors.map((e: any) => e.code), ['HEAD_INVALID']);
    const cable = await call('PUT', SITE, engineer, { ...FIELD_082, cableLengthM: 30, zeroDeviationAcknowledged: true });
    assert.deepEqual(cable.json.errors.map((e: any) => e.code), ['CABLE_SHORTER_THAN_DEPTH']);
    const fixed = await call('PUT', SITE, engineer, { ...FIELD_082, factoryFullScaleV: 5, zeroDeviationAcknowledged: true });
    assert.deepEqual(fixed.json.errors.map((e: any) => e.code), ['FACTORY_CONSTANT_CHANGED']);
    assert.equal((await call('PUT', SITE, engineer, [1, 2])).status, 400);
    assert.equal(cals.docs.length, 0, 'nothing stored');
  });

  test('0.82 V zero: 409 until the operator confirms; then saved with server-side offset and gain, audited', async () => {
    const r1 = await call('PUT', SITE, engineer, FIELD_082);
    assert.equal(r1.status, 409);
    assert.equal(r1.json.code, 'ZERO_DEVIATION_UNCONFIRMED');
    assert.ok(r1.json.warnings.some((w: any) => w.code === 'ZERO_DEVIATION' && /\+0\.319 V offset/.test(w.message)));

    // Client-sent coefficients / status are ignored: the server computes them.
    const r2 = await call('PUT', SITE, engineer, { ...FIELD_082, zeroDeviationAcknowledged: true, calibrationGain: 999, calibrationOffsetV: 5, calibrationStatus: 'INVALID', notes: 'dip meter 20.0 m' });
    assert.equal(r2.status, 200, JSON.stringify(r2.json));
    const c = r2.json.calibration;
    assert.equal(c.activeProfile, 'field');
    assert.equal(c.calibrationStatus, 'VALID');
    close(c.calibrationOffsetV, 0.82 - 0.501);
    close(c.calibrationGain, 20 / 0.68);
    assert.equal(c.calibratedBy, engineer.name);
    assert.ok(c.lastCalibrationDate);
    assert.equal(r2.json.report.title, 'GLT500T SENSOR CALIBRATION REPORT');
    assert.equal(r2.json.report.before.activeProfile, 'factory');
    assert.equal(r2.json.report.after.actualZeroV, 0.82);
    assert.match(r2.json.report.deviationNote, /\+0\.319 V offset/);
    assert.match(r2.json.reportText, /Calibration status\s+REQUIRED\s+VALID/);

    const log = logs.docs.find((l) => l.action === 'GROUND_CALIBRATION_SAVED');
    assert.ok(log, 'audited');
    assert.equal(log.module, 'ground_monitoring');
    assert.equal(log.details.zeroDeviationAcknowledged, true);
    assert.equal(log.after.activeProfile, 'field');
    assert.equal(log.before.activeProfile, 'factory');

    const g = await call('GET', SITE, engineer);
    assert.equal(g.json.persisted, true);
    assert.equal(g.json.calibration.actualZeroV, 0.82);
    assert.equal(g.json.history.length, 1);
    assert.equal(g.json.history[0].zeroDeviationAcknowledged, true);
  });

  test('owner-scoped: another engineer sees factory defaults for the same topic root', async () => {
    const r = await call('GET', SITE, engineer2);
    assert.equal(r.json.persisted, false);
    assert.equal(r.json.calibration.activeProfile, 'factory');
  });

  test('restore-factory: factory profile, field points cleared, depth kept, history preserved, audited', async () => {
    const r = await call('POST', SITE, engineer, {}, '/restore-factory');
    assert.equal(r.status, 200);
    const c = r.json.calibration;
    assert.deepEqual([c.activeProfile, c.actualZeroV, c.actualSpanV, c.spanReferenceHeadM, c.calibrationStatus], ['factory', null, null, null, 'REQUIRED']);
    assert.equal(c.calibrationOffsetV, 0);
    close(c.calibrationGain, 60 / 1.999);
    assert.equal(c.installationDepthM, 50);
    assert.equal(c.cableLengthM, 55);
    assert.equal(r.json.history.length, 2);
    assert.deepEqual(r.json.history.map((h: any) => h.action), ['restore-factory', 'save']);
    assert.equal(r.json.history[1].actualZeroV, 0.82, 'the field calibration stays in the audit history');
    assert.equal(r.json.report.before.activeProfile, 'field');
    assert.ok(actions().includes('GROUND_CALIBRATION_RESTORED'));
    // The live reading now uses the factory curve and is YELLOW (calibration required).
    assert.equal(G.evaluateReading({ voltageV: 1.2, calibration: c, now: 0, online: true }).indicator, 'YELLOW');
  });

  test('history is capped', async () => {
    for (let i = 0; i < S.HISTORY_LIMIT + 3; i++) {
      const r = await call('PUT', 'site/cap', engineer, { activeProfile: 'factory', installationDepthM: 40 + i, cableLengthM: 100 });
      assert.equal(r.status, 200);
    }
    const doc = cals.docs.find((d) => d.siteTopic === 'site/cap');
    assert.equal(doc.history.length, S.HISTORY_LIMIT);
    assert.equal(doc.history[doc.history.length - 1].installationDepthM, 40 + S.HISTORY_LIMIT + 2);
  });
});

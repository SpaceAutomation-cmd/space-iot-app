/**
 * GLT500T field calibration (Ground Monitoring), simplified field workflow:
 *  - maths: head = ((V − airZero) / 2.0 V × 60 m) × 1000 / density, DTW = wire − head, BGL = DTW − casing
 *    + correction, exact for ± correction, a non-zero casing and a density; 0.81 V in air → 0.00 m of
 *    water; the head is not clamped; field status (adc_error, out_of_range, below_air_zero, cable, not
 *    submerged, ok); under/over range → no level (null); the 30 s open-air check; dip meter match;
 *  - single source of truth: the dashboard module (frontend/public/ground-monitoring/glt500t-calibration.js)
 *    gives the same results as services/glt500tCalibration.ts on the same vectors, and the ESP32 header's
 *    constants and formula equal the spec;
 *  - API: /api/ground-monitoring/calibration over HTTP through the real router (auth → page → module →
 *    role → limiter): defaults, Step 2 dimensions, Step 1 Air Calibration (refused on a sensor fault, by
 *    the request or by the backend's own live cache; the controller's / dashboard's 30 s average), water
 *    density, Match to Dip Meter (live or dashboard value, ±2 m), restore-factory, legacy two-point records,
 *    audit log, one record per site (GroundSite owner) shared by everyone who may access it, site scope
 *    (owner / allowedUsers / admin; others 404), RBAC (operator / engineer / admin / super_admin write,
 *    other roles view only), capped history.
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
import { GroundSite } from '../models/GroundSite';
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

  test('air zero 0.81 V: a 0.81 V reading is 0.00 m of water; below the air zero the head goes negative (not clamped)', () => {
    const cal = SITE_CAL({ airZeroVoltageV: 0.81, correctionM: 0 });
    const r = level(0.81, cal);
    assert.equal(r.waterDepthM, 0);
    close(r.waterLevelBglM, 51.4);
    close(level(0.805, cal).headM, -0.15);
    close(level(0.7, cal).headM, -3.3);
    close(level(1.81, cal).waterDepthM, 30);
  });

  test('exact formula with density: head × 1000/density; DTW = wire − head; raw BGL = DTW − casing; BGL = raw + correction', () => {
    const r = level(1.5, SITE_CAL({ waterDensityKgM3: 1250 }));
    close(r.headM, 24);
    close(r.waterDepthM, 24);
    close(r.dtwM, 28);
    close(r.bglRawM, 27.4);
    close(r.waterLevelBglM, 27.55);
    close(G.waterDepthFromVoltage(1.5, 0.5, 900), 30 * 1000 / 900);
    close(G.waterDepthFromVoltage(1.5, 0.5), 30, 1e-12);
    close(level(1.5, SITE_CAL({ waterDensityKgM3: 1000 })).waterLevelBglM, 21.55);
  });

  test('field status: adc_error, out_of_range, below_air_zero (< −0.15 m) hide the level; cable (DTW < −0.05 m), not submerged (< 0.02 m), ok', () => {
    const fs = (v: number | null, status: unknown = 'ok', cal: Partial<G.Glt500tCalibration> = SITE_CAL()) => {
      const r = level(v, cal, status);
      return [r.fieldStatus, r.severity, r.valid, r.waterLevelBglM == null];
    };
    assert.deepEqual(fs(1.5, 'adc_error'), ['adc_error', 'bad', false, true]);
    assert.deepEqual(fs(null, 'adc_error'), ['adc_error', 'bad', false, true]);
    assert.deepEqual(fs(0.2), ['out_of_range', 'bad', false, true]);
    assert.deepEqual(fs(2.7), ['out_of_range', 'bad', false, true]);
    assert.deepEqual(fs(1.5, 'over_range'), ['out_of_range', 'bad', false, true]);
    assert.deepEqual(fs(0.4949), ['below_air_zero', 'bad', false, true], 'head −0.153 m');
    assert.deepEqual(fs(0.4951), ['not_submerged', 'warn', true, false], 'head −0.147 m: within the tolerance');
    assert.deepEqual(fs(0.5006), ['not_submerged', 'warn', true, false], 'head 0.018 m');
    assert.deepEqual(fs(0.5007), ['ok', 'good', true, false], 'head 0.021 m');
    assert.deepEqual(fs(2.2, 'ok', SITE_CAL({ wireLengthM: 51, casingHeightM: 0 })), ['ok', 'good', true, false], 'head 51 m on a 51 m cable: DTW 0 m is within the tolerance');
    assert.deepEqual(fs(2.21, 'ok', SITE_CAL({ wireLengthM: 51, casingHeightM: 0 }))[0], 'check_cable_length', 'dtw −0.3 m');
    assert.deepEqual(fs(1.5, 'ok', SITE_CAL({ airCalibratedAt: null })), ['air_cal_required', 'warn', true, false]);
    assert.deepEqual(fs(null), ['no_data', 'warn', false, true]);
    const below = level(0.44, SITE_CAL());
    assert.equal(below.state, 'fault');
    assert.equal(below.faultLabel, 'Reading is lower than air calibration — redo Step 1 (Air Calibration)');
    close(below.headM, -1.8);
    assert.equal(G.FIELD_STATUS.adc_error.message, 'Sensor ADC (ADS1115) not found — check wiring & power');
    assert.equal(G.FIELD_STATUS.out_of_range.message, 'Sensor Disconnected / Out of Range');
    assert.equal(G.FIELD_STATUS.not_submerged.message, 'Probe is not under water yet (or still in air)');
    assert.equal(G.FIELD_STATUS.check_cable_length.message, 'Check cable length: water above probe exceeds cable length');
    assert.equal(G.FIELD_STATUS.ok.message, 'Reading is valid');
  });

  test('30-second open-air check: ≥ minimum samples, average 0.70–0.88 V, spread ≤ 3 mV, no fault sample', () => {
    const steady = Array.from({ length: 150 }, (_, i) => 0.81 + (i % 3) * 0.001);
    const ok = G.checkAirWindow(steady);
    assert.deepEqual([ok.ok, ok.reason, ok.averageV, ok.spreadV, ok.count], [true, null, 0.811, 0.002, 150]);
    assert.equal(G.checkAirWindow(steady.slice(0, 149)).reason, 'insufficient_samples');
    assert.equal(G.checkAirWindow(steady.slice(0, 5), S.AIR_CAL_MIN_TELEMETRY_SAMPLES).ok, true);
    assert.equal(G.checkAirWindow(steady.map((v) => v - 0.12)).reason, 'out_of_air_window');
    assert.equal(G.checkAirWindow(steady.map((v) => v + 0.08)).reason, 'out_of_air_window');
    assert.equal(G.checkAirWindow(steady.map((v, i) => (i === 70 ? v + 0.004 : v))).reason, 'not_steady');
    assert.equal(G.checkAirWindow(steady.map((v, i) => (i === 70 ? 0.2 : v))).reason, 'sensor_fault');
    assert.equal(G.checkAirWindow(steady.map((v, i) => (i === 70 ? null : v))).reason, 'sensor_fault');
    assert.deepEqual(Object.keys(G.AIR_WINDOW_REASONS).sort(), ['insufficient_samples', 'not_steady', 'out_of_air_window', 'sensor_fault']);
  });

  test('Match to Dip Meter: newCorrection = dip − raw BGL; refused beyond ±2.00 m, on a fault, or not submerged', () => {
    const r = level(1.5, SITE_CAL());
    close(r.bglRawM, 21.4);
    assert.deepEqual(plain(G.dipMeterCorrection({ dipMeterBglM: 21.2, reading: r })), { ok: true, errors: [], correctionM: -0.2 });
    assert.equal(G.dipMeterCorrection({ dipMeterBglM: 23.4, reading: r }).correctionM, 2, 'exactly 2 m is allowed');
    const far = G.dipMeterCorrection({ dipMeterBglM: 23.41, reading: r });
    assert.deepEqual([far.ok, far.errors[0].code, far.errors[0].message], [false, 'DIP_DIFFERENCE_TOO_LARGE', 'Difference exceeds ±2.00 m — check Wire Length, Casing Height, and Air Calibration first']);
    assert.equal(G.dipMeterCorrection({ dipMeterBglM: 19.39, reading: r }).ok, false);
    assert.equal(G.dipMeterCorrection({ dipMeterBglM: 21, reading: level(0.2, SITE_CAL()) }).errors[0].code, 'SENSOR_FAULT');
    assert.equal(G.dipMeterCorrection({ dipMeterBglM: 21, reading: level(0.44, SITE_CAL()) }).errors[0].code, 'SENSOR_FAULT');
    assert.equal(G.dipMeterCorrection({ dipMeterBglM: 51, reading: level(0.5005, SITE_CAL()) }).errors[0].code, 'NOT_SUBMERGED');
    assert.equal(G.dipMeterCorrection({ dipMeterBglM: '21', reading: r }).errors[0].code, 'DIP_INVALID');
    assert.equal(G.dipMeterCorrection({ dipMeterBglM: 21, reading: null }).errors[0].code, 'SENSOR_FAULT');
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
    assert.equal(ok.value, 0.8105, 'kept to 0.1 mV');
  });

  test('site dimensions: rounded to the millimetre; wire, casing (< wire) and signed correction validated', () => {
    assert.deepEqual(plain(G.validateSiteDimensions({ wireLengthM: 52.0004, casingHeightM: 0.6, correctionM: -0.2 }).value), { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2, waterDensityKgM3: 1000, notes: '' });
    assert.deepEqual(plain(G.validateSiteDimensions({ wireLengthM: 52 }).value), { wireLengthM: 52, casingHeightM: 0, correctionM: 0, waterDensityKgM3: 1000, notes: '' }, 'casing and correction default to 0, density to 1000');
    assert.equal(G.validateSiteDimensions({ wireLengthM: 52, waterDensityKgM3: 1025.04 }).value?.waterDensityKgM3, 1025);
    const codes = (o: Record<string, unknown>) => G.validateSiteDimensions(o).errors.map((e) => e.code);
    assert.deepEqual(codes({ wireLengthM: 0 }), ['WIRE_INVALID']);
    assert.deepEqual(codes({ wireLengthM: '52' }), ['WIRE_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 52, casingHeightM: -0.1 }), ['CASING_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 52, casingHeightM: 21 }), ['CASING_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 5, casingHeightM: 5 }), ['CASING_NOT_BELOW_WIRE']);
    assert.deepEqual(codes({ wireLengthM: 52, correctionM: 60.5 }), ['CORRECTION_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 52, correctionM: -60.5 }), ['CORRECTION_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 52, notes: 'x'.repeat(1001) }), ['NOTES_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 52, waterDensityKgM3: 899.9 }), ['DENSITY_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 52, waterDensityKgM3: 1300.1 }), ['DENSITY_INVALID']);
    assert.deepEqual(codes({ wireLengthM: 52, waterDensityKgM3: '1000' }), ['DENSITY_INVALID']);
  });

  test('device commands and config: AIR_CAL (or START) / WIRE / CASING / CORRECTION / DENSITY with the firmware keys', () => {
    assert.deepEqual(Object.keys(G.DEVICE_COMMANDS), ['AIR_CAL', 'WIRE', 'CASING', 'CORRECTION', 'DENSITY']);
    assert.deepEqual([G.DEVICE_COMMANDS.AIR_CAL.decimals, G.DEVICE_COMMANDS.AIR_CAL.word, G.DEVICE_COMMANDS.DENSITY.decimals, G.DEVICE_COMMANDS.WIRE.word], [4, 'START', 1, null]);
    assert.deepEqual([G.DEVICE_COMMANDS.DENSITY.min, G.DEVICE_COMMANDS.DENSITY.max, G.DEVICE_COMMANDS.DENSITY.field], [900, 1300, 'water_density_kg_m3']);
    assert.deepEqual(plain(G.dimensionCommands(SITE_CAL({ correctionM: -0.2 }))), [{ key: 'WIRE', value: 52 }, { key: 'CASING', value: 0.6 }, { key: 'CORRECTION', value: -0.2 }]);
    assert.deepEqual(plain(G.toDeviceConfig(SITE_CAL({ airZeroVoltageV: 0.81 }))), { air_zero_v: 0.81, wire_length_m: 52, casing_height_m: 0.6, correction_m: 0.15, water_density_kg_m3: 1000 });
  });

  test('legacy two-point records map onto the field model (missing casing → 0, zero point → air zero)', () => {
    const legacy = { activeProfile: 'field', actualZeroV: 0.82, actualSpanV: 1.5, spanReferenceHeadM: 20, installationDepthM: 48, cableLengthM: 55, calibrationStatus: 'VALID', lastCalibrationDate: new Date('2026-12-01T00:00:00Z') };
    const n = G.normalizeStoredCalibration(legacy);
    assert.equal(n.airZeroVoltageV, 0.82);
    assert.equal(n.airCalibratedAt, '2026-12-01T00:00:00.000Z');
    assert.equal(n.wireLengthM, 48);
    assert.equal(n.casingHeightM, 0);
    assert.equal(n.correctionM, 0);
    assert.equal(n.waterDensityKgM3, 1000, 'a record without density reads as 1000 kg/m³');
    assert.equal(n.calibrationStatus, 'VALID');
    assert.equal(G.normalizeStoredCalibration({ wireLengthM: 40, waterDensityKgM3: 1100 }).waterDensityKgM3, 1100);
    assert.equal(G.normalizeStoredCalibration({ wireLengthM: 40, waterDensityKgM3: 5 }).waterDensityKgM3, 1000, 'an impossible stored density falls back to 1000');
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
    assert.equal(D.DIP_MATCH_TOO_LARGE_MESSAGE, G.DIP_MATCH_TOO_LARGE_MESSAGE);
    assert.deepEqual(plain(D.FIELD_STATUS), plain(G.FIELD_STATUS));
    assert.deepEqual(plain(D.AIR_WINDOW_REASONS), plain(G.AIR_WINDOW_REASONS));
  });

  test('same results on the same vectors', () => {
    const cals = [
      G.factoryDefaults(), SITE_CAL(), SITE_CAL({ correctionM: -0.2 }), SITE_CAL({ airZeroVoltageV: 0.81 }), SITE_CAL({ casingHeightM: 0 }),
      SITE_CAL({ wireLengthM: 10, casingHeightM: 1.5 }), { wireLengthM: 30 } as any, {} as any, null as any,
      SITE_CAL({ waterDensityKgM3: 1250 }), SITE_CAL({ waterDensityKgM3: 900, airCalibratedAt: null }),
    ];
    const volts = [null, 0, 0.2, 0.34, 0.35, 0.44, 0.4949, 0.5, 0.5006, 0.5007, 0.7, 0.81, 1.0, 1.234, 1.5, 2.5, 2.6, 2.61, 3.1];
    const statuses = [undefined, 'ok', 'OK', 'under_range', 'over_range', 'SENSOR_FAULT', 'adc_error', ''];
    let n = 0;
    for (const cal of cals) for (const v of volts) for (const status of statuses) {
      const input = { levelVoltageV: v, levelStatus: status, calibration: cal };
      assert.deepEqual(plain(D.evaluateLevel(input)), plain(G.evaluateLevel(input)), JSON.stringify(input));
      n++;
    }
    assert.ok(n > 1500);
    const series = [[0.81, 0.811, 0.812, 0.81, 0.811], [0.81, 0.81], [1, 1, 1, 1, 1], [0.8, 0.81, 0.8, 0.81, 0.8], [0.81, null, 0.81, 0.81, 0.81], [0.81, 0.2, 0.81, 0.81, 0.81], []];
    for (const sv of series) for (const min of [undefined, 2, 5, 150]) {
      assert.deepEqual(plain(D.checkAirWindow(sv, min)), plain(G.checkAirWindow(sv, min)), JSON.stringify([sv, min]));
    }
    for (const v of [0.2, 0.44, 0.5005, 1.5, 2.21]) for (const dip of [21.2, 23.41, 19, NaN, '21']) {
      const reading = G.evaluateLevel({ levelVoltageV: v, levelStatus: 'ok', calibration: SITE_CAL({ wireLengthM: 51, casingHeightM: 0 }) });
      assert.deepEqual(plain(D.dipMeterCorrection({ dipMeterBglM: dip, reading })), plain(G.dipMeterCorrection({ dipMeterBglM: dip, reading })), JSON.stringify([v, dip]));
    }
    for (const input of [{ temperatureC: 24.3, temperatureStatus: 'ok' }, { temperatureC: -127, temperatureStatus: 'fault' }, { temperatureC: null }, { temperatureC: 20 }]) {
      assert.deepEqual(plain(D.evaluateTemperature(input)), plain(G.evaluateTemperature(input)));
    }
    const dims: Record<string, unknown>[] = [
      { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2 }, { wireLengthM: 52.0004 }, { wireLengthM: 5, casingHeightM: 5 }, { wireLengthM: 0 },
      { wireLengthM: '52' }, { wireLengthM: 52, correctionM: 61 }, { wireLengthM: 52, casingHeightM: 21 }, { wireLengthM: 52, notes: 'n' }, {},
      { wireLengthM: 52, waterDensityKgM3: 1025.04 }, { wireLengthM: 52, waterDensityKgM3: 850 }, { wireLengthM: 52, waterDensityKgM3: '1000' },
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
    const consts = new Map([...h.matchAll(/GLT500T_([A-Z0-9_]+)\s*=\s*([0-9.]+)f?;/g)].map((m) => [m[1], Number(m[2])]));
    const shared = Object.entries(S).filter(([k, v]) => k !== 'HISTORY_LIMIT' && typeof v === 'number');
    assert.ok(shared.length >= 28);
    for (const [k, v] of shared) assert.equal(consts.get(k), v, `GLT500T_${k}`);
    assert.match(h, /GLT500T_SENSOR_MODEL = "GLT500T"/);
    const code = h.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    // head = ((V − air) / span) × range × (1000 / density); DTW = wire − head; raw = DTW − casing; BGL = raw + correction
    assert.match(code, /\(\(v - airZeroV\) \/ GLT500T_SPAN_V\) \* GLT500T_SENSOR_RANGE_M \* \(GLT500T_DEFAULT_WATER_DENSITY_KG_M3 \/ densityKgM3\)/);
    assert.match(code, /\(c\.wireLengthM - waterDepthM\) - c\.casingHeightM \+ c\.correctionM/);
    assert.match(code, /r\.dtwM = c\.wireLengthM - r\.waterDepthM;\s*r\.bglRawM = r\.dtwM - c\.casingHeightM;/);
    assert.doesNotMatch(code, /d > 0 \? d : 0/, 'the head is no longer clamped');
    for (const key of ['air_zero_v', 'wire_length_m', 'casing_height_m', 'correction_m', 'water_density_kg_m3', 'dens']) assert.match(code, new RegExp(`"${key}"`));
    for (const cmd of ['AIR_CAL', 'WIRE', 'CASING', 'CORRECTION', 'DENSITY', 'START']) assert.match(code, new RegExp(`"${cmd}`));
    // Field status names and the 30 s routine's ACK reasons are the API's codes.
    for (const fs of Object.keys(G.FIELD_STATUS)) assert.match(code, new RegExp(`return "${fs}"`), fs);
    for (const reason of Object.keys(G.AIR_WINDOW_REASONS)) assert.match(code, new RegExp(`"${reason}"`), reason);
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
    assert.match(ino, /glt500t::evaluate\(levelV, cal, adcError\)/, 'BGL and field status from the shared formula');
  });

  test('signal chain: I2C timeout, 64-sample trimmed ring, adc_error after 5 failures, 0–60 °C temperature with an EMA', () => {
    assert.match(ino, /Wire\.setTimeOut\(I2C_TIMEOUT_MS\)/);
    assert.match(ino, /#define I2C_TIMEOUT_MS\s+50\b/);
    assert.match(ino, /#define ADC_FAIL_LIMIT\s+5\b/);
    assert.match(ino, /glt500t::SampleRing ring;/);
    assert.match(ino, /#define TEMP_C_HIGH\s+60(\.0f?)?\b/);
    assert.match(ino, /#define TEMP_AVG_SAMPLES\s+32\b/);
    assert.match(ino, /#define TEMP_EMA_ALPHA\s+0\.15f?\b/);
    const h = readFileSync(path.join(dir, 'glt500t_calibration.h'), 'utf8');
    assert.match(h, /class SampleRing/);
    assert.match(h, /CAPACITY = 64;/);
  });

  test('AIR_CAL=START runs the 30 s routine in the controller; one at a time; refused on a sensor fault', () => {
    assert.match(ino, /airCal\.start\(millis\(\)\)/);
    assert.match(ino, /airCal\.poll\(millis\(\), res\)/);
    assert.match(ino, /publishAck\("AIR_CAL", NAN, false, "busy"\)/);
    assert.match(ino, /isAirCalStart\(msg\)\) snprintf\(reason, sizeof reason, "sensor_fault"\)/);
    const h = readFileSync(path.join(dir, 'glt500t_calibration.h'), 'utf8');
    for (const reason of Object.keys(G.AIR_WINDOW_REASONS)) assert.match(h, new RegExp(`"${reason}"`), reason);
    assert.match(h, /strcmp\(r\.key, "DENSITY"\) == 0/);
    assert.match(h, /"dens"/, 'density kept in NVS');
  });

  test('credentials are placeholders the compiler refuses (real ones go in the git-ignored glt500t_secrets.h); TLS on 8883; no secrets in the file', () => {
    assert.match(ino, /#if __has_include\("glt500t_secrets\.h"\)/);
    assert.match(readFileSync(path.join(ROOT, '.gitignore'), 'utf8'), /^firmware\/\*\*\/glt500t_secrets\.h$/m);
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
    const keys = new Set([...body.matchAll(/\\"([a-z0-9_]+)\\":(?:%|\\")/g)].map((m) => m[1]));
    assert.ok(keys.size >= 16, [...keys].join(','));
    for (const k of keys) assert.ok(known.has(k), `unknown telemetry key ${k}`);
    for (const k of known) assert.ok(keys.has(k), `telemetry key ${k} missing`);
  });

  test('ACKs: "applied" is accepted by the backend, "rejected" is not; AIR_CAL is refused on a sensor fault', () => {
    assert.match(ino, /\\"result\\":\\"applied\\"/);
    const applied = parseAck('{"key":"AIR_CAL","value":0.8100,"result":"applied","cal_count":1}');
    assert.equal(applied?.accepted, true);
    assert.equal(applied?.value, 0.81);
    const rejected = parseAck('{"key":"AIR_CAL","value":null,"result":"rejected","reason":"sensor under_range: connect sensor in open air","cal_count":1}');
    assert.equal(rejected?.accepted, false);
    // Only a LIVE capture (AIR_CAL=START / bare AIR_CAL) needs a healthy probe; restoring a stored zero
    // (AIR_CAL=<V>, e.g. the backend's auto-restore or Reset to Factory) works with the probe out of range.
    assert.match(ino, /isLiveAirCapture\(msg\) && strcmp\(lastLevelStatus, "ok"\) != 0/);
    assert.doesNotMatch(ino, /isAirCalCommand\(msg\) && strcmp\(lastLevelStatus/);
    for (const key of Object.keys(G.DEVICE_COMMANDS)) assert.match(readFileSync(path.join(dir, 'glt500t_calibration.h'), 'utf8'), new RegExp(`"${key}`), key);
  });
});

// ─── API ─────────────────────────────────────────────────────────────────────

const users = memoryCollection();
const cals = memoryCollection([['owner', 'siteTopic']]);
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const groundSites = memoryCollection([['siteTopic']]);
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let base = '';
let engineer: any, engineer2: any, operator: any, ows: any, noScada: any;

/** Every topic root the API tests calibrate: registered, owned by `engineer`. */
const ENGINEER_SITES = ['spaceauto/gw/bw3', 'capuf/glt500t/bw9', 'capuf/glt500t/dip', 'capuf/glt500t/live-air', 'legacy/site', 'site/air30', 'site/cap', 'site/density', 'site/dip-offline'];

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
  restores.push(installStubs(User, users), installStubs(GroundSensorCalibration, cals), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs), installStubs(GroundSite, groundSites));
  engineer = await mkUser('engineer', ['dashboard', 'scada']);
  engineer2 = await mkUser('engineer', ['dashboard', 'scada']);
  operator = await mkUser('operator', ['dashboard', 'scada']);
  ows = await mkUser('ows', ['dashboard', 'scada']);
  noScada = await mkUser('operator', ['dashboard', 'reports']);
  // SITE is shared (Admin Panel › Site Access) with the operator and the OWS user; engineer2 is not assigned.
  for (const siteTopic of ENGINEER_SITES) {
    await seed(groundSites, { siteTopic, siteId: siteTopic.split('/').pop(), owner: engineer._id, allowedUsers: siteTopic === 'spaceauto/gw/bw3' ? [operator._id, ows._id] : [], enabled: true });
  }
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
    assert.equal(r.json.canEdit, true, 'operators may calibrate a site shared with them');
    assert.equal((await call('GET', SITE, ows)).json.canEdit, false, 'OWS is view only');
    assert.deepEqual(r.json.calibration, plain(G.factoryDefaults()));
    assert.equal(r.json.spec.FACTORY_ZERO_V, 0.5);
    assert.equal(r.json.spec.SPAN_V, 2);
    assert.equal((await call('GET', SITE, engineer)).json.canEdit, true);
  });

  test('view-only roles (OWS) cannot save, air-calibrate or restore, even on a site shared with them (403, audited)', async () => {
    const r = await call('PUT', SITE, ows, DIMS);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'FORBIDDEN');
    assert.equal((await call('POST', SITE, ows, { airZeroVoltageV: 0.81 }, '/air-calibration')).status, 403);
    assert.equal((await call('POST', SITE, ows, {}, '/restore-factory')).status, 403);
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

  test('Step 1: Air Calibration stores the live voltage (4 dp) as the zero (VALID), audited; at the zero → 0.00 m of water', async () => {
    const r = await call('POST', SITE, engineer, { airZeroVoltageV: 0.8104, levelStatus: 'ok' }, '/air-calibration');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const c = r.json.calibration;
    assert.equal(c.airZeroVoltageV, 0.8104);
    assert.ok(c.airCalibratedAt);
    assert.equal(c.calibrationStatus, 'VALID');
    assert.deepEqual([c.wireLengthM, c.casingHeightM, c.correctionM], [52, 0.6, -0.2], 'site dimensions kept');
    const at = G.evaluateLevel({ levelVoltageV: 0.8104, levelStatus: 'ok', calibration: c });
    assert.equal(at.waterDepthM, 0);
    close(at.waterLevelBglM, 51.2);
    close(G.evaluateLevel({ levelVoltageV: 0.81, levelStatus: 'ok', calibration: c }).waterDepthM, -0.012, 1e-9);
    const log = logs.docs.find((l) => l.action === 'GROUND_AIR_CALIBRATION');
    assert.ok(log);
    assert.equal(log.details.airZeroVoltageV, 0.8104);
    assert.equal(log.details.source, 'instant');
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

  test('one record per site: a user it is shared with reads the same calibration; an unassigned engineer gets 404', async () => {
    const r = await call('GET', SITE, engineer2);
    assert.equal(r.status, 404);
    assert.equal(r.json.code, 'SITE_NOT_FOUND');
    const own = await call('GET', SITE, engineer);
    const shared = await call('GET', SITE, operator);
    assert.equal(shared.json.persisted, true);
    assert.deepEqual(shared.json.calibration, own.json.calibration);
    assert.equal(cals.docs.filter((d) => d.siteTopic === SITE).length, 1);
  });

  test('restore-factory: air zero 0.500 V and correction 0 (REQUIRED), wire and casing kept, history preserved, audited', async () => {
    const r = await call('POST', SITE, engineer, {}, '/restore-factory');
    assert.equal(r.status, 200);
    const c = r.json.calibration;
    assert.deepEqual([c.airZeroVoltageV, c.airCalibratedAt, c.correctionM, c.calibrationStatus], [0.5, null, 0, 'REQUIRED']);
    assert.deepEqual([c.wireLengthM, c.casingHeightM], [52, 0.6]);
    assert.deepEqual(r.json.history.map((h: any) => h.action), ['restore-factory', 'air-calibration', 'save']);
    assert.equal(r.json.history[1].airZeroVoltageV, 0.8104, 'the air calibration stays in the audit history');
    const log = logs.docs.find((l) => l.action === 'GROUND_CALIBRATION_RESTORED');
    assert.ok(log);
    assert.equal(log.details.previousAirZeroVoltageV, 0.8104);
  });

  test('30 s Air Calibration: the controller\'s average and the dashboard\'s average are saved, audited with their source', async () => {
    const site = 'site/air30';
    const ctl = await call('POST', site, engineer, { airZeroVoltageV: 0.8123, source: 'controller', samples: 1400, spreadMv: 1.2 }, '/air-calibration');
    assert.equal(ctl.status, 200, JSON.stringify(ctl.json));
    assert.equal(ctl.json.calibration.airZeroVoltageV, 0.8123);
    const dash = await call('POST', site, engineer, { airZeroVoltageV: 0.8111, source: 'dashboard', samples: 28, spreadMv: 2.5 }, '/air-calibration');
    assert.equal(dash.status, 200, JSON.stringify(dash.json));
    const audits = logs.docs.filter((l) => l.action === 'GROUND_AIR_CALIBRATION' && l.details.siteKey === site);
    assert.deepEqual(audits.map((l) => [l.details.source, l.details.samples, l.details.spreadMv]), [['controller', 1400, 1.2], ['dashboard', 28, 2.5]]);
  });

  test('30 s Air Calibration refusals: outside the open-air window, too few readings, not steady, unknown source (400, audited)', async () => {
    const site = 'site/air30';
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ airZeroVoltageV: 0.95, source: 'controller' }, 'OUT_OF_AIR_WINDOW'],
      [{ airZeroVoltageV: 0.65, source: 'dashboard', samples: 28, spreadMv: 1 }, 'OUT_OF_AIR_WINDOW'],
      [{ airZeroVoltageV: 0.81, source: 'dashboard', samples: 3, spreadMv: 1 }, 'INSUFFICIENT_SAMPLES'],
      [{ airZeroVoltageV: 0.81, source: 'dashboard', samples: 28, spreadMv: 3.5 }, 'NOT_STEADY'],
      [{ airZeroVoltageV: 0.81, source: 'dashboard', samples: 28 }, 'NOT_STEADY'],
    ];
    const before = cals.docs.find((d) => d.siteTopic === site).airZeroVoltageV;
    for (const [body, code] of cases) {
      const r = await call('POST', site, engineer, body, '/air-calibration');
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.json.code, code, JSON.stringify(body));
      assert.equal(r.json.message, G.AIR_WINDOW_REASONS[code.toLowerCase() as keyof typeof G.AIR_WINDOW_REASONS]);
    }
    const bad = await call('POST', site, engineer, { airZeroVoltageV: 0.81, source: 'guess' }, '/air-calibration');
    assert.equal(bad.status, 400);
    assert.equal(bad.json.errors[0].code, 'SOURCE_INVALID');
    assert.equal(cals.docs.find((d) => d.siteTopic === site).airZeroVoltageV, before, 'unchanged');
    assert.ok(logs.docs.filter((l) => l.action === 'GROUND_AIR_CALIBRATION_REFUSED' && l.details.siteKey === site).length >= cases.length);
  });

  test('instant Air Calibration with no voltage uses the backend\'s live reading', async () => {
    const previous = getGroundMonitoringService();
    const svc = new GroundMonitoringService({ GROUND_REQUIRE_REGISTERED_SITES: 'false' } as NodeJS.ProcessEnv);
    setGroundMonitoringService(svc);
    try {
      const site = 'capuf/glt500t/live-air';
      assert.equal((await call('POST', site, engineer, {}, '/air-calibration')).status, 400, 'no live reading, no voltage');
      svc.handleMessage(site, JSON.stringify({ level_voltage_v: 0.8077, level_status: 'ok' }));
      const r = await call('POST', site, engineer, {}, '/air-calibration');
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.calibration.airZeroVoltageV, 0.8077);
    } finally {
      setGroundMonitoringService(previous);
    }
  });

  test('water density: saved with the dimensions, kept when omitted, refused outside 900–1300 kg/m³', async () => {
    const site = 'site/density';
    const r = await call('PUT', site, engineer, { ...DIMS, waterDensityKgM3: 1025 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.calibration.waterDensityKgM3, 1025);
    assert.equal(logs.docs.filter((l) => l.action === 'GROUND_CALIBRATION_SAVED' && l.details.siteKey === site).pop().details.waterDensityKgM3, 1025);
    const kept = await call('PUT', site, engineer, { ...DIMS, wireLengthM: 53 });
    assert.deepEqual([kept.json.calibration.wireLengthM, kept.json.calibration.waterDensityKgM3], [53, 1025], 'omitted density keeps the stored one');
    for (const bad of [899, 1301, 'x']) {
      const b = await call('PUT', site, engineer, { ...DIMS, waterDensityKgM3: bad });
      assert.equal(b.status, 400, String(bad));
      assert.deepEqual(b.json.errors.map((e: any) => e.code), ['DENSITY_INVALID']);
    }
    assert.equal(cals.docs.find((d) => d.siteTopic === site).waterDensityKgM3, 1025);
  });

  test('Match to Dip Meter with the backend\'s live reading: correction = dip − raw BGL, audited; ±2 m and faults refused', async () => {
    const previous = getGroundMonitoringService();
    const svc = new GroundMonitoringService({ GROUND_REQUIRE_REGISTERED_SITES: 'false' } as NodeJS.ProcessEnv);
    setGroundMonitoringService(svc);
    try {
      const site = 'capuf/glt500t/dip';
      assert.equal((await call('PUT', site, engineer, { wireLengthM: 52, casingHeightM: 0.6, correctionM: 0 })).status, 200);
      // air zero 0.5 V (factory), 1.5 V → head 30 m, DTW 22 m, raw BGL 21.4 m
      svc.handleMessage(site, JSON.stringify({ level_voltage_v: 1.5, level_status: 'ok' }));
      const r = await call('PUT', site, engineer, { wireLengthM: 52, casingHeightM: 0.6, correctionM: 1.9, dipMeterBglM: 21.9 });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      close(r.json.calibration.correctionM, 0.5); // server-side correction wins over the client value
      assert.equal(r.json.history[0].action, 'dip-meter-match');
      const log = logs.docs.filter((l) => l.action === 'GROUND_CALIBRATION_DIP_MATCH' && l.details.siteKey === site).pop();
      assert.ok(log, 'audited');
      assert.equal(log.details.source, 'live');
      close(log.details.bglRawM, 21.4);
      assert.equal(log.details.previousCorrectionM, 0);

      const far = await call('PUT', site, engineer, { wireLengthM: 52, casingHeightM: 0.6, dipMeterBglM: 25 });
      assert.equal(far.status, 400);
      assert.equal(far.json.code, 'DIP_DIFFERENCE_TOO_LARGE');
      assert.equal(far.json.message, G.DIP_MATCH_TOO_LARGE_MESSAGE);

      svc.handleMessage(site, JSON.stringify({ level_voltage_v: 0.21, level_status: 'under_range' }));
      const fault = await call('PUT', site, engineer, { wireLengthM: 52, casingHeightM: 0.6, dipMeterBglM: 21.9 });
      assert.equal(fault.status, 409);
      assert.equal(fault.json.code, 'SENSOR_FAULT');

      svc.handleMessage(site, JSON.stringify({ level_voltage_v: 0.5, level_status: 'ok' }));
      const dry = await call('PUT', site, engineer, { wireLengthM: 52, casingHeightM: 0.6, dipMeterBglM: 51 });
      assert.equal(dry.status, 409);
      assert.equal(dry.json.code, 'NOT_SUBMERGED');
      assert.ok(logs.docs.filter((l) => l.action === 'GROUND_CALIBRATION_DIP_MATCH_REFUSED' && l.details.siteKey === site).length >= 3);
      close(cals.docs.find((d) => d.siteTopic === site).correctionM, 0.5); // refusals change nothing
    } finally {
      setGroundMonitoringService(previous);
    }
  });

  test('Match to Dip Meter without a live reading: the dashboard\'s correction is saved within ±2 m', async () => {
    const site = 'site/dip-offline';
    const ok = await call('PUT', site, engineer, { ...DIMS, correctionM: -1.25, dipMeterBglM: 20 });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.calibration.correctionM, -1.25);
    assert.equal(logs.docs.filter((l) => l.action === 'GROUND_CALIBRATION_DIP_MATCH' && l.details.siteKey === site).pop().details.source, 'dashboard');
    const far = await call('PUT', site, engineer, { ...DIMS, correctionM: 2.5, dipMeterBglM: 20 });
    assert.equal(far.status, 400);
    assert.equal(far.json.code, 'DIP_DIFFERENCE_TOO_LARGE');
    assert.equal((await call('PUT', site, engineer, { ...DIMS, dipMeterBglM: 'x' })).json.errors[0].code, 'DIP_INVALID');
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

describe('Site Calibration: operators and engineers on owned and shared (allowedUsers) sites', () => {
  const OWNED_BY_OPERATOR = 'share/op-owned';
  const SHARED = 'share/eng-owned';
  const DIMS = { wireLengthM: 40, casingHeightM: 0.5, correctionM: 0.1 };
  let opOwner: any, engOwner: any, opShared: any, engShared: any, owsShared: any, viewerShared: any, opOutsider: any, engOutsider: any, admin: any;

  const writes = (site: string, user: any) => [
    () => call('PUT', site, user, DIMS),
    () => call('POST', site, user, { airZeroVoltageV: 0.8, levelStatus: 'ok' }, '/air-calibration'),
    () => call('POST', site, user, {}, '/restore-factory'),
  ];

  before(async () => {
    const scada = ['dashboard', 'scada'];
    opOwner = await mkUser('operator', scada);
    engOwner = await mkUser('engineer', scada);
    opShared = await mkUser('operator', scada);
    engShared = await mkUser('engineer', scada);
    owsShared = await mkUser('ows', scada);
    viewerShared = await mkUser('viewer', scada);
    opOutsider = await mkUser('operator', scada);
    engOutsider = await mkUser('engineer', scada);
    admin = await mkUser('admin', scada);
    await seed(groundSites, { siteTopic: OWNED_BY_OPERATOR, siteId: 'op-owned', owner: opOwner._id, allowedUsers: [], enabled: true });
    await seed(groundSites, {
      siteTopic: SHARED, siteId: 'eng-owned', owner: engOwner._id, enabled: true,
      allowedUsers: [opShared._id, engShared._id, owsShared._id, viewerShared._id],
    });
  });

  test('an operator calibrates a site they own: save, air calibration, reset to factory', async () => {
    for (const w of writes(OWNED_BY_OPERATOR, opOwner)) assert.equal((await w()).status, 200);
    const doc = cals.docs.find((d) => d.siteTopic === OWNED_BY_OPERATOR);
    assert.equal(String(doc.owner), String(opOwner._id));
    assert.deepEqual(doc.history.map((h: any) => h.action), ['save', 'air-calibration', 'restore-factory']);
  });

  test('operators and engineers in allowedUsers calibrate a shared site; one record under the site owner, every change attributed', async () => {
    assert.equal((await call('GET', SHARED, opShared)).json.canEdit, true);
    assert.equal((await call('GET', SHARED, engShared)).json.canEdit, true);
    const saved = await call('PUT', SHARED, opShared, DIMS);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal((await call('POST', SHARED, engShared, { airZeroVoltageV: 0.8123, levelStatus: 'ok' }, '/air-calibration')).status, 200);
    const owner = await call('GET', SHARED, engOwner);
    assert.equal(owner.json.calibration.wireLengthM, 40, "the owner sees the shared operator's dimensions");
    assert.equal(owner.json.calibration.airZeroVoltageV, 0.8123, "and the shared engineer's air zero");
    assert.equal((await call('POST', SHARED, opShared, {}, '/restore-factory')).status, 200);
    const docs = cals.docs.filter((d) => d.siteTopic === SHARED);
    assert.equal(docs.length, 1, 'one record per site');
    assert.equal(String(docs[0].owner), String(engOwner._id), 'kept under the GroundSite owner');
    assert.deepEqual(docs[0].history.map((h: any) => [h.action, String(h.by)]), [
      ['save', String(opShared._id)], ['air-calibration', String(engShared._id)], ['restore-factory', String(opShared._id)],
    ]);
    assert.equal(String(docs[0].calibratedById), String(opShared._id));
    const audit = logs.docs.filter((l) => l.target === SHARED && ['GROUND_CALIBRATION_SAVED', 'GROUND_AIR_CALIBRATION', 'GROUND_CALIBRATION_RESTORED'].includes(l.action));
    assert.deepEqual(audit.map((l) => [l.action, String(l.user), l.userRole]), [
      ['GROUND_CALIBRATION_SAVED', String(opShared._id), 'operator'],
      ['GROUND_AIR_CALIBRATION', String(engShared._id), 'engineer'],
      ['GROUND_CALIBRATION_RESTORED', String(opShared._id), 'operator'],
    ]);
  });

  test('operators and engineers cannot read or calibrate a site they are not assigned to (404, audited, nothing stored)', async () => {
    const before = JSON.stringify(cals.docs.find((d) => d.siteTopic === SHARED));
    for (const user of [opOutsider, engOutsider]) {
      assert.equal((await call('GET', SHARED, user)).status, 404);
      for (const w of writes(SHARED, user)) {
        const r = await w();
        assert.equal(r.status, 404);
        assert.equal(r.json.code, 'SITE_NOT_FOUND');
      }
      for (const w of writes('share/unregistered', user)) assert.equal((await w()).status, 404, 'unregistered topics: administrators only');
    }
    assert.equal(JSON.stringify(cals.docs.find((d) => d.siteTopic === SHARED)), before);
    assert.equal(cals.docs.some((d) => d.siteTopic === 'share/unregistered'), false);
    assert.equal(logs.docs.filter((l) => l.action === 'GROUND_CALIBRATION_DENIED' && l.details?.reason === 'site_not_in_scope' && l.target === SHARED).length, 6);
  });

  test('view-only roles in allowedUsers (OWS, viewer) cannot calibrate (403)', async () => {
    const before = JSON.stringify(cals.docs.find((d) => d.siteTopic === SHARED));
    for (const user of [owsShared, viewerShared]) {
      assert.equal((await call('GET', SHARED, user)).json.canEdit, false);
      for (const w of writes(SHARED, user)) assert.equal((await w()).status, 403);
    }
    assert.equal(JSON.stringify(cals.docs.find((d) => d.siteTopic === SHARED)), before);
  });

  test("administrators calibrate any site into its owner's record; a record kept under the caller's own id is carried over", async () => {
    const site = 'share/legacy';
    await seed(groundSites, { siteTopic: site, siteId: 'legacy', owner: engOwner._id, allowedUsers: [], enabled: true });
    await seed(cals, {
      owner: admin._id, siteTopic: site, deviceKey: site, sensorModel: 'GLT500T', airZeroVoltageV: 0.79, wireLengthM: 30, casingHeightM: 0.4,
      correctionM: 0, calibrationStatus: 'VALID', history: [{ at: new Date('2026-11-01T00:00:00Z'), action: 'save', by: admin._id, byName: 'Admin', calibrationStatus: 'VALID', notes: '' }],
    });
    assert.equal((await call('GET', site, admin)).json.calibration.airZeroVoltageV, 0.79, 'served until the site record exists');
    assert.equal((await call('PUT', site, admin, { wireLengthM: 31, casingHeightM: 0.4 })).status, 200);
    const siteDoc = cals.docs.find((d) => d.siteTopic === site && String(d.owner) === String(engOwner._id));
    assert.ok(siteDoc, "now kept under the site owner");
    assert.equal(siteDoc.airZeroVoltageV, 0.79, 'the air zero is carried over');
    assert.equal(siteDoc.history.length, 2, 'with its history');
    assert.equal((await call('GET', site, engOwner)).json.calibration.wireLengthM, 31, 'the owner sees it');
    // An unregistered topic keeps the administrator's own record, as before.
    assert.equal((await call('PUT', 'share/admin-only', admin, DIMS)).status, 200);
    assert.equal(String(cals.docs.find((d) => d.siteTopic === 'share/admin-only').owner), String(admin._id));
  });
});

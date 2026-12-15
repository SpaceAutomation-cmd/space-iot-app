/**
 * GLT500T submersible level sensor: field calibration model, water level below ground (BGL) and
 * sensor-fault rules for Ground Monitoring.
 *
 * Canonical implementation. The same rules run in three places:
 *   - here (API validation, command limits, stored calibration);
 *   - frontend/public/ground-monitoring/glt500t-calibration.js (the sandboxed SCADA dashboard);
 *   - firmware/groundwater_glt500t/glt500t_calibration.h (ESP32, NVS).
 * backend/src/__tests__/groundCalibration.test.ts runs the dashboard module next to this one on the
 * same test vectors and compares every constant with the firmware header, so the three cannot drift.
 * Change a rule here and in both of the others.
 *
 * Sensor: GLT500T, 0–60 mH2O, 0.5–2.5 V DC output (span 2.0 V), 3–5 V DC supply.
 *
 * Field geometry (one site):
 *   airZeroVoltageV  sensor output hanging in open air (Air Calibration; factory 0.500 V until done)
 *   wireLengthM      total wire length from the top of the casing pipe down to the sensor probe
 *   casingHeightM    casing height above ground level
 *   correctionM      signed fine-tuning offset (m)
 *
 *   sensorDepthBelowGroundM = wireLengthM − casingHeightM
 *   waterDepthM             = max(0, ((levelVoltageV − airZeroVoltageV) / spanV) × rangeM)
 *   waterLevelBglM          = (wireLengthM − casingHeightM) − waterDepthM + correctionM
 *
 * A level_status of under_range / over_range (or any other non-OK status), or a level voltage outside
 * LEVEL_MIN_VALID_V..LEVEL_MAX_VALID_V (sensor unplugged, floating ADC pin), is a sensor fault: no
 * water level is ever computed from it.
 */

export const GLT500T_SPEC = Object.freeze({
  SENSOR_MODEL: 'GLT500T',
  SENSOR_RANGE_M: 60,
  FACTORY_ZERO_V: 0.5,
  SPAN_V: 2.0,
  /** Valid level-signal band. Outside it the sensor is disconnected / out of range: never a level. */
  LEVEL_MIN_VALID_V: 0.35,
  LEVEL_MAX_VALID_V: 2.6,
  /** Air Calibration accepts an open-air zero inside this band. */
  AIR_ZERO_MIN_V: 0.35,
  AIR_ZERO_MAX_V: 1.5,
  DEFAULT_WIRE_LENGTH_M: 50,
  MIN_WIRE_LENGTH_M: 0.1,
  MAX_WIRE_LENGTH_M: 1000,
  DEFAULT_CASING_HEIGHT_M: 0,
  MAX_CASING_HEIGHT_M: 20,
  DEFAULT_CORRECTION_M: 0,
  MAX_ABS_CORRECTION_M: 60,
  HISTORY_LIMIT: 20,
});

export type CalibrationStatus = 'VALID' | 'REQUIRED';
export const CALIBRATION_STATUSES: readonly CalibrationStatus[] = ['VALID', 'REQUIRED'];

export interface Glt500tCalibration {
  sensorModel: string;
  sensorRangeM: number;
  spanV: number;
  factoryZeroV: number;
  airZeroVoltageV: number;
  /** ISO time of the last Air Calibration; null = factory zero in use (calibration REQUIRED). */
  airCalibratedAt: string | null;
  wireLengthM: number;
  casingHeightM: number;
  correctionM: number;
  calibrationStatus: CalibrationStatus;
  lastCalibrationDate: string | null;
  calibratedBy: string | null;
  notes: string;
}

export interface Issue { code: string; field: string | null; message: string }

const S = GLT500T_SPEC;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const round = (v: number, d: number): number => { const f = 10 ** d; return Math.round(v * f) / f; };

/** Messages shown to operators (the dashboard uses the same text). */
export const AIR_CAL_SENSOR_FAULT_MESSAGE = 'Connect sensor in open air before running Air Calibration.';
export const LEVEL_FAULT_LABEL = 'Sensor Disconnected / Out of Range';
export const TEMPERATURE_FAULT_LABEL = 'Sensor Disconnected / Fault';

/** Factory defaults: what GET returns for a site that was never calibrated. */
export function factoryDefaults(): Glt500tCalibration {
  return {
    sensorModel: S.SENSOR_MODEL,
    sensorRangeM: S.SENSOR_RANGE_M,
    spanV: S.SPAN_V,
    factoryZeroV: S.FACTORY_ZERO_V,
    airZeroVoltageV: S.FACTORY_ZERO_V,
    airCalibratedAt: null,
    wireLengthM: S.DEFAULT_WIRE_LENGTH_M,
    casingHeightM: S.DEFAULT_CASING_HEIGHT_M,
    correctionM: S.DEFAULT_CORRECTION_M,
    calibrationStatus: 'REQUIRED',
    lastCalibrationDate: null,
    calibratedBy: null,
    notes: '',
  };
}

/** VALID once an Air Calibration has been captured; REQUIRED while the factory zero is in use. */
export function calibrationStatusOf(cal: { airCalibratedAt?: string | null } | null | undefined): CalibrationStatus {
  return cal && cal.airCalibratedAt ? 'VALID' : 'REQUIRED';
}

/** A controller status that is not OK (under_range, over_range, disconnected, …). Missing = not a fault. */
export function isSensorFaultStatus(status: unknown): boolean {
  return typeof status === 'string' && status.trim() !== '' && !/^(ok|valid|normal|good)$/i.test(status.trim());
}

/** The level status the voltage alone implies: ok, under_range, over_range or no_data. */
export function levelStatusFromVoltage(v: unknown): 'ok' | 'under_range' | 'over_range' | 'no_data' {
  if (!isNum(v)) return 'no_data';
  if (v < S.LEVEL_MIN_VALID_V) return 'under_range';
  if (v > S.LEVEL_MAX_VALID_V) return 'over_range';
  return 'ok';
}

export function sensorDepthBelowGround(wireLengthM: number, casingHeightM: number): number {
  return wireLengthM - casingHeightM;
}

/** Water column above the sensor (m), never negative. */
export function waterDepthFromVoltage(levelVoltageV: number, airZeroVoltageV: number): number {
  return Math.max(0, ((levelVoltageV - airZeroVoltageV) / S.SPAN_V) * S.SENSOR_RANGE_M);
}

/** (wire − casing) − waterDepth + correction. Negative = water above ground level (not clamped). */
export function waterLevelBgl(geo: { wireLengthM: number; casingHeightM: number; correctionM: number }, waterDepthM: number): number {
  return sensorDepthBelowGround(geo.wireLengthM, geo.casingHeightM) - waterDepthM + geo.correctionM;
}

export interface LevelInput {
  levelVoltageV: unknown;
  /** level_status reported by the controller (optional). */
  levelStatus?: unknown;
  calibration: Partial<Glt500tCalibration> | null | undefined;
}

export interface LevelReading {
  valid: boolean;
  /** 'ok' | 'fault' | 'no_data' */
  state: 'ok' | 'fault' | 'no_data';
  status: string;
  faultLabel: string | null;
  waterDepthM: number | null;
  waterLevelBglM: number | null;
  sensorDepthM: number;
  aboveGround: boolean;
}

/** The site geometry of a (possibly partial) calibration, falling back to the factory defaults. */
export function geometryOf(cal: Partial<Glt500tCalibration> | null | undefined) {
  const c = cal ?? {};
  return {
    airZeroVoltageV: isNum(c.airZeroVoltageV) ? c.airZeroVoltageV : S.FACTORY_ZERO_V,
    wireLengthM: isNum(c.wireLengthM) ? c.wireLengthM : S.DEFAULT_WIRE_LENGTH_M,
    casingHeightM: isNum(c.casingHeightM) ? c.casingHeightM : S.DEFAULT_CASING_HEIGHT_M,
    correctionM: isNum(c.correctionM) ? c.correctionM : S.DEFAULT_CORRECTION_M,
  };
}

/** One level reading → water depth and BGL, or a fault (never a number from a faulty sensor). */
export function evaluateLevel(input: LevelInput): LevelReading {
  const g = geometryOf(input.calibration);
  const sensorDepthM = sensorDepthBelowGround(g.wireLengthM, g.casingHeightM);
  const reported = typeof input.levelStatus === 'string' ? input.levelStatus.trim() : '';
  const fromVoltage = levelStatusFromVoltage(input.levelVoltageV);
  const none = { waterDepthM: null, waterLevelBglM: null, sensorDepthM, aboveGround: false };
  if (isSensorFaultStatus(reported)) return { valid: false, state: 'fault', status: reported.toLowerCase(), faultLabel: LEVEL_FAULT_LABEL, ...none };
  if (fromVoltage === 'no_data') return { valid: false, state: 'no_data', status: 'no_data', faultLabel: null, ...none };
  if (fromVoltage !== 'ok') return { valid: false, state: 'fault', status: fromVoltage, faultLabel: LEVEL_FAULT_LABEL, ...none };
  const waterDepthM = waterDepthFromVoltage(input.levelVoltageV as number, g.airZeroVoltageV);
  const bgl = waterLevelBgl(g, waterDepthM);
  return { valid: true, state: 'ok', status: 'ok', faultLabel: null, waterDepthM, waterLevelBglM: bgl, sensorDepthM, aboveGround: bgl < 0 };
}

/** Temperature: the controller's value, or a fault when its status is not OK. */
export function evaluateTemperature(input: { temperatureC: unknown; temperatureStatus?: unknown }) {
  if (isSensorFaultStatus(input.temperatureStatus)) {
    return { valid: false, state: 'fault' as const, valueC: null, faultLabel: TEMPERATURE_FAULT_LABEL };
  }
  if (!isNum(input.temperatureC)) return { valid: false, state: 'no_data' as const, valueC: null, faultLabel: null };
  return { valid: true, state: 'ok' as const, valueC: input.temperatureC, faultLabel: null };
}

/**
 * Step 2 inputs: wire length, casing height, correction (and optional notes). Values are rounded to
 * the millimetre, which is exactly what the controller receives (WIRE / CASING / CORRECTION).
 */
export function validateSiteDimensions(input: Record<string, unknown>) {
  const errors: Issue[] = [];
  const err = (code: string, field: string, message: string) => { errors.push({ code, field, message }); };
  const wire = isNum(input.wireLengthM) ? round(input.wireLengthM, 3) : null;
  // Casing height and correction are optional: omitted (undefined / null) means the default 0 m.
  const casing = input.casingHeightM == null ? S.DEFAULT_CASING_HEIGHT_M : isNum(input.casingHeightM) ? round(input.casingHeightM, 3) : null;
  const corr = input.correctionM == null ? S.DEFAULT_CORRECTION_M : isNum(input.correctionM) ? round(input.correctionM, 3) : null;
  if (wire == null || wire < S.MIN_WIRE_LENGTH_M || wire > S.MAX_WIRE_LENGTH_M) {
    err('WIRE_INVALID', 'wireLengthM', `Total wire length must be between ${S.MIN_WIRE_LENGTH_M} and ${S.MAX_WIRE_LENGTH_M} m.`);
  }
  if (casing == null || casing < 0 || casing > S.MAX_CASING_HEIGHT_M) {
    err('CASING_INVALID', 'casingHeightM', `Casing height above ground must be between 0 and ${S.MAX_CASING_HEIGHT_M} m.`);
  }
  if (corr == null || Math.abs(corr) > S.MAX_ABS_CORRECTION_M) {
    err('CORRECTION_INVALID', 'correctionM', `Correction factor must be between -${S.MAX_ABS_CORRECTION_M} and +${S.MAX_ABS_CORRECTION_M} m.`);
  }
  if (wire != null && casing != null && !errors.length && wire - casing <= 0) {
    err('CASING_NOT_BELOW_WIRE', 'casingHeightM', 'Casing height must be less than the total wire length (the sensor must be below ground level).');
  }
  if (input.notes != null && (typeof input.notes !== 'string' || input.notes.length > 1000)) {
    err('NOTES_INVALID', 'notes', 'Notes must be text of at most 1000 characters.');
  }
  const ok = errors.length === 0;
  return {
    ok,
    errors,
    value: ok ? { wireLengthM: wire as number, casingHeightM: casing as number, correctionM: corr as number, notes: typeof input.notes === 'string' ? input.notes : '' } : null,
  };
}

/**
 * Air Calibration: the live level voltage with the sensor hanging in open air becomes the zero.
 * Refused while the sensor reports a fault or its voltage is outside the valid band.
 */
export function validateAirCalibration(input: { airZeroVoltageV: unknown; levelStatus?: unknown }) {
  const errors: Issue[] = [];
  const v = input.airZeroVoltageV;
  if (isSensorFaultStatus(input.levelStatus) || (isNum(v) && levelStatusFromVoltage(v) !== 'ok')) {
    errors.push({ code: 'SENSOR_FAULT', field: 'airZeroVoltageV', message: AIR_CAL_SENSOR_FAULT_MESSAGE });
  } else if (!isNum(v)) {
    errors.push({ code: 'AIR_ZERO_MISSING', field: 'airZeroVoltageV', message: 'No live sensor voltage to capture: wait for the next reading.' });
  } else if (v < S.AIR_ZERO_MIN_V || v > S.AIR_ZERO_MAX_V) {
    errors.push({ code: 'AIR_ZERO_OUT_OF_RANGE', field: 'airZeroVoltageV', message: `An open-air zero must be between ${S.AIR_ZERO_MIN_V.toFixed(2)} and ${S.AIR_ZERO_MAX_V.toFixed(2)} V: is the sensor out of the water?` });
  }
  const ok = errors.length === 0;
  return { ok, errors, value: ok ? round(v as number, 3) : null };
}

/** The controller commands that carry this calibration (published to …/calibration/cmd). */
export const DEVICE_COMMANDS = Object.freeze({
  AIR_CAL: Object.freeze({ min: S.AIR_ZERO_MIN_V, max: S.AIR_ZERO_MAX_V, unit: 'V', label: 'Air zero voltage', field: 'air_zero_v' }),
  WIRE: Object.freeze({ min: S.MIN_WIRE_LENGTH_M, max: S.MAX_WIRE_LENGTH_M, unit: 'm', label: 'Wire length', field: 'wire_length_m' }),
  CASING: Object.freeze({ min: 0, max: S.MAX_CASING_HEIGHT_M, unit: 'm', label: 'Casing height', field: 'casing_height_m' }),
  CORRECTION: Object.freeze({ min: -S.MAX_ABS_CORRECTION_M, max: S.MAX_ABS_CORRECTION_M, unit: 'm', label: 'Correction', field: 'correction_m' }),
});

/** Step 2 "Save & Send": the three dimension commands, in order. */
export function dimensionCommands(cal: Partial<Glt500tCalibration>): Array<{ key: 'WIRE' | 'CASING' | 'CORRECTION'; value: number }> {
  const g = geometryOf(cal);
  return [
    { key: 'WIRE', value: g.wireLengthM },
    { key: 'CASING', value: g.casingHeightM },
    { key: 'CORRECTION', value: g.correctionM },
  ];
}

/** The combined JSON the ESP32 module accepts on …/calibration/cmd (keys = its NVS / telemetry keys). */
export function toDeviceConfig(cal: Partial<Glt500tCalibration>) {
  const g = geometryOf(cal);
  return { air_zero_v: g.airZeroVoltageV, wire_length_m: g.wireLengthM, casing_height_m: g.casingHeightM, correction_m: g.correctionM };
}

/**
 * A stored record (current or pre-2026-12 two-point schema) → the calibration view.
 * Legacy mapping: a field-profile actualZeroV becomes airZeroVoltageV (air-calibrated at the old
 * calibration date); installationDepthM (sensor depth below ground) becomes wireLengthM with a 0 m
 * casing; missing casingHeightM / correctionM default to 0.
 */
export function normalizeStoredCalibration(doc: Record<string, any> | null | undefined): Glt500tCalibration {
  if (!doc) return factoryDefaults();
  const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : typeof d === 'string' ? d : null);
  const legacyZero = doc.activeProfile === 'field' && isNum(doc.actualZeroV) && doc.actualZeroV >= S.AIR_ZERO_MIN_V && doc.actualZeroV <= S.AIR_ZERO_MAX_V
    ? doc.actualZeroV : null;
  const airZeroVoltageV = isNum(doc.airZeroVoltageV) ? doc.airZeroVoltageV : legacyZero ?? S.FACTORY_ZERO_V;
  const airCalibratedAt = iso(doc.airCalibratedAt) ?? (!isNum(doc.airZeroVoltageV) && legacyZero != null ? iso(doc.lastCalibrationDate) : null);
  const wireLengthM = isNum(doc.wireLengthM) ? doc.wireLengthM
    : isNum(doc.installationDepthM) && doc.installationDepthM >= S.MIN_WIRE_LENGTH_M ? doc.installationDepthM
      : S.DEFAULT_WIRE_LENGTH_M;
  const view: Glt500tCalibration = {
    sensorModel: S.SENSOR_MODEL,
    sensorRangeM: S.SENSOR_RANGE_M,
    spanV: S.SPAN_V,
    factoryZeroV: S.FACTORY_ZERO_V,
    airZeroVoltageV,
    airCalibratedAt,
    wireLengthM,
    casingHeightM: isNum(doc.casingHeightM) ? doc.casingHeightM : S.DEFAULT_CASING_HEIGHT_M,
    correctionM: isNum(doc.correctionM) ? doc.correctionM : S.DEFAULT_CORRECTION_M,
    calibrationStatus: 'REQUIRED',
    lastCalibrationDate: iso(doc.lastCalibrationDate),
    calibratedBy: typeof doc.calibratedBy === 'string' ? doc.calibratedBy : null,
    notes: typeof doc.notes === 'string' ? doc.notes : '',
  };
  view.calibrationStatus = calibrationStatusOf(view);
  return view;
}

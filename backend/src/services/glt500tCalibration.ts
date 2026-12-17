/**
 * GLT500T submersible level sensor: field calibration model, water level below ground (BGL), field
 * status codes and the Air Calibration / dip-meter rules for Ground Monitoring.
 *
 * Canonical implementation. The same rules run in three places:
 *   - here (API validation, command limits, stored calibration);
 *   - frontend/public/ground-monitoring/glt500t-calibration.js (the sandboxed SCADA dashboard);
 *   - firmware/groundwater_glt500t/glt500t_calibration.h (ESP32, NVS; a byte-identical copy sits in
 *     glt500t_ec200u/ for the Arduino IDE).
 * backend/src/__tests__/groundCalibration.test.ts runs the dashboard module next to this one on the
 * same test vectors and compares every constant with the firmware header, so they cannot drift.
 * Change a rule here and in the others.
 *
 * Sensor: GLT500T, 0–60 mH2O, 0.5–2.5 V DC output (span 2.0 V), 3–5 V DC supply.
 *
 * Field geometry (one site):
 *   airZeroVoltageV  sensor output hanging in open air (Air Calibration; factory 0.500 V until done)
 *   wireLengthM      total wire length from the top of the casing pipe down to the sensor probe
 *   casingHeightM    casing height above ground level
 *   correctionM      signed fine-tuning offset (m), e.g. from "Match to Dip Meter"
 *   waterDensityKgM3 water density (1000 = fresh water; 900–1300)
 *
 *   waterDepthM (head)  = ((levelVoltageV − airZeroVoltageV) / 2.0) × 60 × (1000 / waterDensityKgM3)
 *   dtwM                = wireLengthM − waterDepthM          (depth to water from the casing top)
 *   bglRawM             = dtwM − casingHeightM
 *   waterLevelBglM      = bglRawM + correctionM
 *
 * The head is not clamped: a reading below the air zero is reported (field status below_air_zero)
 * instead of being hidden. A level_status of under_range / over_range / adc_error (any non-OK
 * status), or a level voltage outside LEVEL_MIN_VALID_V..LEVEL_MAX_VALID_V, is a sensor fault: no
 * water level is ever shown from it.
 */

export const GLT500T_SPEC = Object.freeze({
  SENSOR_MODEL: 'GLT500T',
  SENSOR_RANGE_M: 60,
  FACTORY_ZERO_V: 0.5,
  SPAN_V: 2.0,
  /** Valid level-signal band. Outside it the sensor is disconnected / out of range: never a level. */
  LEVEL_MIN_VALID_V: 0.35,
  LEVEL_MAX_VALID_V: 2.6,
  /** A stored air zero (any source) must be inside this band. */
  AIR_ZERO_MIN_V: 0.35,
  AIR_ZERO_MAX_V: 1.5,
  DEFAULT_WIRE_LENGTH_M: 50,
  MIN_WIRE_LENGTH_M: 0.1,
  MAX_WIRE_LENGTH_M: 1000,
  DEFAULT_CASING_HEIGHT_M: 0,
  MAX_CASING_HEIGHT_M: 20,
  DEFAULT_CORRECTION_M: 0,
  MAX_ABS_CORRECTION_M: 60,
  /** Water density (kg/m³): the head scales by 1000 / density. */
  DEFAULT_WATER_DENSITY_KG_M3: 1000,
  MIN_WATER_DENSITY_KG_M3: 900,
  MAX_WATER_DENSITY_KG_M3: 1300,
  /** 30-second Air Calibration (AIR_CAL=START): duration, ignored settle time, minimum ADC samples. */
  AIR_CAL_DURATION_S: 30,
  AIR_CAL_SETTLE_S: 2,
  AIR_CAL_MIN_SAMPLES: 150,
  /** The dashboard fallback for older controllers counts telemetry readings instead of ADC samples. */
  AIR_CAL_MIN_TELEMETRY_SAMPLES: 5,
  /** A plausible open-air signal, and the largest spread (V) of its 1-second averages. */
  AIR_WINDOW_MIN_V: 0.7,
  AIR_WINDOW_MAX_V: 0.88,
  AIR_CAL_MAX_SPREAD_V: 0.003,
  /** Field status thresholds (m). */
  BELOW_AIR_ZERO_TOLERANCE_M: 0.15,
  NOT_SUBMERGED_HEAD_M: 0.02,
  CABLE_EXCEEDED_TOLERANCE_M: 0.05,
  /** "Match to Dip Meter" refuses a correction larger than this (m). */
  DIP_MATCH_MAX_CORRECTION_M: 2,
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
  waterDensityKgM3: number;
  calibrationStatus: CalibrationStatus;
  lastCalibrationDate: string | null;
  calibratedBy: string | null;
  notes: string;
}

export interface Issue { code: string; field: string | null; message: string }

const S = GLT500T_SPEC;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const round = (v: number, d: number): number => { const f = 10 ** d; return Math.round(v * f) / f + 0; };

/** Messages shown to operators (the dashboard uses the same text). */
export const AIR_CAL_SENSOR_FAULT_MESSAGE = 'Connect sensor in open air before running Air Calibration.';
export const LEVEL_FAULT_LABEL = 'Sensor Disconnected / Out of Range';
export const TEMPERATURE_FAULT_LABEL = 'Sensor Disconnected / Fault';
export const DIP_MATCH_TOO_LARGE_MESSAGE = 'Difference exceeds ±2.00 m — check Wire Length, Casing Height, and Air Calibration first';

/** Field status of a level reading: the banner on the Live Data hero card (the 4G firmware reports the same code). */
export type FieldStatusCode = 'adc_error' | 'out_of_range' | 'below_air_zero' | 'check_cable_length' | 'not_submerged' | 'air_cal_required' | 'ok' | 'no_data';
export type FieldSeverity = 'good' | 'warn' | 'bad';
export interface FieldStatusInfo { severity: FieldSeverity; message: string; showLevel: boolean }
export const FIELD_STATUS: Readonly<Record<FieldStatusCode, Readonly<FieldStatusInfo>>> = Object.freeze({
  adc_error: Object.freeze({ severity: 'bad' as FieldSeverity, message: 'Sensor ADC (ADS1115) not found — check wiring & power', showLevel: false }),
  out_of_range: Object.freeze({ severity: 'bad' as FieldSeverity, message: LEVEL_FAULT_LABEL, showLevel: false }),
  below_air_zero: Object.freeze({ severity: 'bad' as FieldSeverity, message: 'Reading is lower than air calibration — redo Step 1 (Air Calibration)', showLevel: false }),
  check_cable_length: Object.freeze({ severity: 'bad' as FieldSeverity, message: 'Check cable length: water above probe exceeds cable length', showLevel: true }),
  not_submerged: Object.freeze({ severity: 'warn' as FieldSeverity, message: 'Probe is not under water yet (or still in air)', showLevel: true }),
  air_cal_required: Object.freeze({ severity: 'warn' as FieldSeverity, message: 'Reading is valid — run Air Calibration (Step 1) for best accuracy', showLevel: true }),
  ok: Object.freeze({ severity: 'good' as FieldSeverity, message: 'Reading is valid', showLevel: true }),
  no_data: Object.freeze({ severity: 'warn' as FieldSeverity, message: 'Waiting for the first reading', showLevel: false }),
});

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
    waterDensityKgM3: S.DEFAULT_WATER_DENSITY_KG_M3,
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

/** A controller status that is not OK (under_range, over_range, adc_error, …). Missing = not a fault. */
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

/** Water column above the probe (head, m). Not clamped: negative = the signal is below the air zero. */
export function waterDepthFromVoltage(levelVoltageV: number, airZeroVoltageV: number, waterDensityKgM3: number = S.DEFAULT_WATER_DENSITY_KG_M3): number {
  return ((levelVoltageV - airZeroVoltageV) / S.SPAN_V) * S.SENSOR_RANGE_M * (S.DEFAULT_WATER_DENSITY_KG_M3 / waterDensityKgM3);
}

/** BGL = (wire − head) − casing + correction. Negative = water above ground level (not clamped). */
export function waterLevelBgl(geo: { wireLengthM: number; casingHeightM: number; correctionM: number }, waterDepthM: number): number {
  return (geo.wireLengthM - waterDepthM) - geo.casingHeightM + geo.correctionM;
}

/** The field status of one reading; the first matching rule wins. */
export function fieldStatusOf(input: { levelStatus?: unknown; levelVoltageV?: unknown; headM?: number | null; dtwM?: number | null; airCalibrated?: boolean }): FieldStatusCode {
  const reported = typeof input.levelStatus === 'string' ? input.levelStatus.trim().toLowerCase() : '';
  if (reported === 'adc_error') return 'adc_error';
  if (isSensorFaultStatus(reported)) return 'out_of_range';
  const fromVoltage = levelStatusFromVoltage(input.levelVoltageV);
  if (fromVoltage === 'no_data') return 'no_data';
  if (fromVoltage !== 'ok') return 'out_of_range';
  const head = isNum(input.headM) ? input.headM : 0;
  const dtw = isNum(input.dtwM) ? input.dtwM : 0;
  if (head < -S.BELOW_AIR_ZERO_TOLERANCE_M) return 'below_air_zero';
  if (dtw < -S.CABLE_EXCEEDED_TOLERANCE_M) return 'check_cable_length';
  if (head < S.NOT_SUBMERGED_HEAD_M) return 'not_submerged';
  if (input.airCalibrated === false) return 'air_cal_required';
  return 'ok';
}

export interface LevelInput {
  levelVoltageV: unknown;
  /** level_status reported by the controller (optional). */
  levelStatus?: unknown;
  calibration: Partial<Glt500tCalibration> | null | undefined;
}

export interface LevelReading {
  /** A water level is shown (the field status does not hide it). */
  valid: boolean;
  state: 'ok' | 'fault' | 'no_data';
  status: string;
  fieldStatus: FieldStatusCode;
  severity: FieldSeverity;
  message: string;
  faultLabel: string | null;
  /** Head (water above the probe); a number whenever the voltage is in range. waterDepthM = headM. */
  headM: number | null;
  waterDepthM: number | null;
  dtwM: number | null;
  bglRawM: number | null;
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
    waterDensityKgM3: isNum(c.waterDensityKgM3) && c.waterDensityKgM3 > 0 ? c.waterDensityKgM3 : S.DEFAULT_WATER_DENSITY_KG_M3,
  };
}

/** One level reading → head, DTW, BGL and the field status (a hiding status never yields a level). */
export function evaluateLevel(input: LevelInput): LevelReading {
  const g = geometryOf(input.calibration);
  const sensorDepthM = sensorDepthBelowGround(g.wireLengthM, g.casingHeightM);
  const reported = typeof input.levelStatus === 'string' ? input.levelStatus.trim() : '';
  const fromVoltage = levelStatusFromVoltage(input.levelVoltageV);
  const inRange = !isSensorFaultStatus(reported) && fromVoltage === 'ok';
  const headM = inRange ? waterDepthFromVoltage(input.levelVoltageV as number, g.airZeroVoltageV, g.waterDensityKgM3) : null;
  const dtwM = headM == null ? null : g.wireLengthM - headM;
  const bglRawM = dtwM == null ? null : dtwM - g.casingHeightM;
  const airCalibrated = !!(input.calibration && input.calibration.airCalibratedAt);
  const code = fieldStatusOf({ levelStatus: reported, levelVoltageV: input.levelVoltageV, headM, dtwM, airCalibrated });
  const fs = FIELD_STATUS[code];
  const show = fs.showLevel && bglRawM != null;
  const bgl = show ? (bglRawM as number) + g.correctionM : null;
  const state = show ? 'ok' : code === 'no_data' ? 'no_data' : 'fault';
  const status = isSensorFaultStatus(reported) ? reported.toLowerCase() : fromVoltage;
  return {
    valid: show, state, status, fieldStatus: code, severity: fs.severity, message: fs.message,
    faultLabel: state === 'fault' ? fs.message : null,
    headM, waterDepthM: headM, dtwM, bglRawM, waterLevelBglM: bgl, sensorDepthM, aboveGround: bgl != null && bgl < 0,
  };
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
 * Site dimensions: wire length, casing height, correction, water density (and optional notes).
 * Lengths are rounded to the millimetre and density to 0.1 kg/m³, exactly what the controller
 * receives. Omitted casing, correction or density take their defaults (the API merges a partial
 * update over the stored record before calling this).
 */
export function validateSiteDimensions(input: Record<string, unknown>) {
  const errors: Issue[] = [];
  const err = (code: string, field: string, message: string) => { errors.push({ code, field, message }); };
  const wire = isNum(input.wireLengthM) ? round(input.wireLengthM, 3) : null;
  const casing = input.casingHeightM == null ? S.DEFAULT_CASING_HEIGHT_M : isNum(input.casingHeightM) ? round(input.casingHeightM, 3) : null;
  const corr = input.correctionM == null ? S.DEFAULT_CORRECTION_M : isNum(input.correctionM) ? round(input.correctionM, 3) : null;
  const dens = input.waterDensityKgM3 == null ? S.DEFAULT_WATER_DENSITY_KG_M3 : isNum(input.waterDensityKgM3) ? round(input.waterDensityKgM3, 1) : null;
  if (wire == null || wire < S.MIN_WIRE_LENGTH_M || wire > S.MAX_WIRE_LENGTH_M) {
    err('WIRE_INVALID', 'wireLengthM', `Total wire length must be between ${S.MIN_WIRE_LENGTH_M} and ${S.MAX_WIRE_LENGTH_M} m.`);
  }
  if (casing == null || casing < 0 || casing > S.MAX_CASING_HEIGHT_M) {
    err('CASING_INVALID', 'casingHeightM', `Casing height above ground must be between 0 and ${S.MAX_CASING_HEIGHT_M} m.`);
  }
  if (corr == null || Math.abs(corr) > S.MAX_ABS_CORRECTION_M) {
    err('CORRECTION_INVALID', 'correctionM', `Correction factor must be between -${S.MAX_ABS_CORRECTION_M} and +${S.MAX_ABS_CORRECTION_M} m.`);
  }
  if (dens == null || dens < S.MIN_WATER_DENSITY_KG_M3 || dens > S.MAX_WATER_DENSITY_KG_M3) {
    err('DENSITY_INVALID', 'waterDensityKgM3', `Water density must be between ${S.MIN_WATER_DENSITY_KG_M3} and ${S.MAX_WATER_DENSITY_KG_M3} kg/m³.`);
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
    value: ok ? {
      wireLengthM: wire as number, casingHeightM: casing as number, correctionM: corr as number,
      waterDensityKgM3: dens as number, notes: typeof input.notes === 'string' ? input.notes : '',
    } : null,
  };
}

/**
 * Air Calibration: a voltage measured with the sensor hanging in open air becomes the zero (rounded
 * to 0.1 mV). Refused while the sensor reports a fault or the voltage is outside the valid band.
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
  return { ok, errors, value: ok ? round(v as number, 4) : null };
}

/** Why a 30-second Air Calibration failed: the firmware ACK reasons (the dashboard fallback uses the same). */
export type AirWindowReason = 'sensor_fault' | 'insufficient_samples' | 'out_of_air_window' | 'not_steady';
export const AIR_WINDOW_REASONS: Readonly<Record<AirWindowReason, string>> = Object.freeze({
  sensor_fault: 'The sensor reported a fault during calibration — connect it and keep it in open air.',
  insufficient_samples: 'Not enough readings were collected in 30 seconds — check the controller link and try again.',
  out_of_air_window: 'The average reading is not an open-air value (0.70–0.88 V) — lift the probe fully out of the water.',
  not_steady: 'The reading was not steady (more than 3 mV spread) — keep the probe still and do not touch the cable.',
});

/**
 * The 30-second open-air check on a series of readings (volts). minSamples: AIR_CAL_MIN_SAMPLES for
 * ADC samples (firmware), AIR_CAL_MIN_TELEMETRY_SAMPLES for telemetry readings (dashboard fallback).
 * Spread = highest − lowest reading (the firmware applies it to its 1-second averages).
 */
export function checkAirWindow(samples: readonly unknown[], minSamples: number = S.AIR_CAL_MIN_SAMPLES) {
  const values: number[] = [];
  for (const s of samples) {
    if (!isNum(s) || levelStatusFromVoltage(s) !== 'ok') {
      return { ok: false, reason: 'sensor_fault' as AirWindowReason, averageV: null, spreadV: null, count: samples.length };
    }
    values.push(s);
  }
  const count = values.length;
  if (count < minSamples) return { ok: false, reason: 'insufficient_samples' as AirWindowReason, averageV: null, spreadV: null, count };
  const averageV = round(values.reduce((a, b) => a + b, 0) / count, 4);
  const spreadV = round(Math.max(...values) - Math.min(...values), 4);
  if (averageV < S.AIR_WINDOW_MIN_V || averageV > S.AIR_WINDOW_MAX_V) return { ok: false, reason: 'out_of_air_window' as AirWindowReason, averageV, spreadV, count };
  if (spreadV > S.AIR_CAL_MAX_SPREAD_V + 1e-9) return { ok: false, reason: 'not_steady' as AirWindowReason, averageV, spreadV, count };
  return { ok: true, reason: null, averageV, spreadV, count };
}

/**
 * "Match to Dip Meter": the correction that makes the live BGL equal the dip-meter reading,
 * newCorrectionM = dipMeterBglM − bglRawM. Refused on a sensor fault, a probe that is not under
 * water, or a difference larger than ±DIP_MATCH_MAX_CORRECTION_M.
 */
export function dipMeterCorrection(input: { dipMeterBglM: unknown; reading: Pick<LevelReading, 'bglRawM' | 'headM' | 'fieldStatus'> | null | undefined }) {
  const errors: Issue[] = [];
  const r = input.reading;
  const dip = input.dipMeterBglM;
  if (!isNum(dip) || Math.abs(dip) > S.MAX_WIRE_LENGTH_M) {
    errors.push({ code: 'DIP_INVALID', field: 'dipMeterBglM', message: 'Enter the dip meter reading in metres below ground level.' });
  } else if (!r || r.bglRawM == null || !FIELD_STATUS[r.fieldStatus].showLevel || r.fieldStatus === 'check_cable_length') {
    const why = r ? FIELD_STATUS[r.fieldStatus].message : 'waiting for the first reading';
    errors.push({ code: 'SENSOR_FAULT', field: null, message: `No valid live reading to match (${why}).` });
  } else if (r.fieldStatus === 'not_submerged' || (r.headM ?? 0) < S.NOT_SUBMERGED_HEAD_M) {
    errors.push({ code: 'NOT_SUBMERGED', field: null, message: 'The probe is not under water yet: lower it into the water before matching.' });
  } else {
    const correctionM = round(dip - r.bglRawM, 3);
    if (Math.abs(correctionM) > S.DIP_MATCH_MAX_CORRECTION_M + 1e-9) {
      errors.push({ code: 'DIP_DIFFERENCE_TOO_LARGE', field: 'dipMeterBglM', message: DIP_MATCH_TOO_LARGE_MESSAGE });
    } else {
      return { ok: true, errors, correctionM };
    }
  }
  return { ok: false, errors, correctionM: null as number | null };
}

/**
 * The controller commands that carry this calibration (published to …/calibration/cmd as KEY=value,
 * value printed with `decimals`). AIR_CAL also takes the word START: the 30-second routine.
 */
export const DEVICE_COMMANDS = Object.freeze({
  AIR_CAL: Object.freeze({ min: S.AIR_ZERO_MIN_V, max: S.AIR_ZERO_MAX_V, unit: 'V', label: 'Air zero voltage', field: 'air_zero_v', decimals: 4, word: 'START' as string | null }),
  WIRE: Object.freeze({ min: S.MIN_WIRE_LENGTH_M, max: S.MAX_WIRE_LENGTH_M, unit: 'm', label: 'Wire length', field: 'wire_length_m', decimals: 3, word: null as string | null }),
  CASING: Object.freeze({ min: 0, max: S.MAX_CASING_HEIGHT_M, unit: 'm', label: 'Casing height', field: 'casing_height_m', decimals: 3, word: null as string | null }),
  CORRECTION: Object.freeze({ min: -S.MAX_ABS_CORRECTION_M, max: S.MAX_ABS_CORRECTION_M, unit: 'm', label: 'Correction', field: 'correction_m', decimals: 3, word: null as string | null }),
  DENSITY: Object.freeze({ min: S.MIN_WATER_DENSITY_KG_M3, max: S.MAX_WATER_DENSITY_KG_M3, unit: 'kg/m³', label: 'Water density', field: 'water_density_kg_m3', decimals: 1, word: null as string | null }),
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
  return {
    air_zero_v: g.airZeroVoltageV, wire_length_m: g.wireLengthM, casing_height_m: g.casingHeightM,
    correction_m: g.correctionM, water_density_kg_m3: g.waterDensityKgM3,
  };
}

/**
 * A stored record (current or pre-2026-12 two-point schema) → the calibration view.
 * Legacy mapping: a field-profile actualZeroV becomes airZeroVoltageV (air-calibrated at the old
 * calibration date); installationDepthM (sensor depth below ground) becomes wireLengthM with a 0 m
 * casing; missing casingHeightM / correctionM default to 0 and a missing waterDensityKgM3 to 1000.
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
  const waterDensityKgM3 = isNum(doc.waterDensityKgM3) && doc.waterDensityKgM3 >= S.MIN_WATER_DENSITY_KG_M3 && doc.waterDensityKgM3 <= S.MAX_WATER_DENSITY_KG_M3
    ? doc.waterDensityKgM3 : S.DEFAULT_WATER_DENSITY_KG_M3;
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
    waterDensityKgM3,
    calibrationStatus: 'REQUIRED',
    lastCalibrationDate: iso(doc.lastCalibrationDate),
    calibratedBy: typeof doc.calibratedBy === 'string' ? doc.calibratedBy : null,
    notes: typeof doc.notes === 'string' ? doc.notes : '',
  };
  view.calibrationStatus = calibrationStatusOf(view);
  return view;
}

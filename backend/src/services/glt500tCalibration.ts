/**
 * GLT500T submersible level sensor: specification, calibration maths, BGL and fault detection.
 *
 * Canonical implementation. The same rules run in three places:
 *   - here (API validation, server-side coefficients, calibration reports);
 *   - frontend/public/ground-monitoring/glt500t-calibration.js (the sandboxed SCADA dashboard);
 *   - firmware/groundwater_glt500t/glt500t_calibration.h (ESP32 NVS module).
 * backend/src/__tests__/groundCalibration.test.ts runs the dashboard module next to this one on the
 * same test vectors and compares every constant with the firmware header, so the three cannot drift.
 * Change a rule here and in both of the others.
 *
 * Sensor: GLT500T, 0–60 mH2O, 0.5–2.5 V DC output, 3–5 V DC supply (yellow = signal, green = ground).
 *
 * Two calibration profiles, never mixed:
 *   factory:  H = ((V - 0.501) / (2.5 - 0.501)) * 60
 *   field:    H = ((V - V0) / (V1 - V0)) * H1
 *             V0 = measured zero (open air), V1 = span voltage at the known reference head H1 (m)
 *             offsetV = V0 - factoryZeroV, gainMPerV = H1 / (V1 - V0)
 * Water level below ground: BGL = installationDepthM - H (negative = water above ground level).
 */

export const GLT500T_SPEC = Object.freeze({
  SENSOR_MODEL: 'GLT500T',
  SENSOR_RANGE_M: 60,
  FACTORY_ZERO_V: 0.501,
  FACTORY_FULL_SCALE_V: 2.5,
  SUPPLY_MIN_V: 3.0,
  SUPPLY_MAX_V: 5.0,
  SUPPLY_TOLERANCE_V: 0.1,
  DEFAULT_INSTALLATION_DEPTH_M: 50,
  DEFAULT_CABLE_LENGTH_M: 50,
  MAX_INSTALLATION_DEPTH_M: 1000,
  MAX_CABLE_LENGTH_M: 1500,
  /** Valid electrical band of the signal at the ADC. Outside it the reading is a fault, never a level. */
  ELECTRICAL_MIN_V: 0.2,
  ELECTRICAL_MAX_V: 3.1,
  /** ESP32 ADC full scale (11 dB attenuation); an open or shorted input sits at a rail. */
  ADC_FULL_SCALE_V: 3.3,
  RAIL_MARGIN_V: 0.05,
  /** |V0 - factoryZeroV| above this needs explicit operator verification. */
  ZERO_DEVIATION_WARN_V: 0.05,
  /** Below the calibrated zero by more than this = loss of hydrostatic contact (dry), not noise. */
  DRY_NOISE_MARGIN_V: 0.02,
  /** V1 - V0 must be at least this (guards the division and a span taken without pressure). */
  MIN_SPAN_DELTA_V: 0.05,
  /** Field gain outside factory gain × (1 ± this) is flagged for review. */
  GAIN_TOLERANCE: 0.5,
  /** Rolling window for stability and the disconnected signature. */
  STABILITY_WINDOW_MS: 60000,
  STABILITY_MIN_SAMPLES: 5,
  UNSTABLE_STDDEV_V: 0.01,
  DISCONNECT_MIN_SAMPLES: 5,
  DISCONNECT_FLAT_STDDEV_V: 0.005,
  HISTORY_LIMIT: 20,
});

export type CalibrationProfile = 'factory' | 'field';
export type CalibrationStatus = 'VALID' | 'REQUIRED' | 'INVALID';
export const CALIBRATION_PROFILES: readonly CalibrationProfile[] = ['factory', 'field'];
export const CALIBRATION_STATUSES: readonly CalibrationStatus[] = ['VALID', 'REQUIRED', 'INVALID'];

export interface Glt500tCalibration {
  sensorModel: string;
  sensorRangeM: number;
  factoryZeroV: number;
  factoryFullScaleV: number;
  activeProfile: CalibrationProfile;
  actualZeroV: number | null;
  actualSpanV: number | null;
  spanReferenceHeadM: number | null;
  installationDepthM: number;
  cableLengthM: number;
  calibrationOffsetV: number | null;
  calibrationGain: number | null;
  calibrationStatus: CalibrationStatus;
  lastCalibrationDate: string | null;
  calibratedBy: string | null;
  notes: string;
}

export interface Issue { code: string; field: string | null; message: string; value?: number }

export interface Coefficients {
  profile: CalibrationProfile;
  zeroV: number;
  spanV: number;
  spanHeadM: number;
  gainMPerV: number;
  offsetV: number;
}

export interface Sample { t: number; v: number }

const S = GLT500T_SPEC;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** Number or null; strings are not accepted (the API and the dashboard both send JSON numbers). */
const numOrNull = (v: unknown): number | null => (isNum(v) ? v : null);
const fmt = (v: number, d: number): string => v.toFixed(d);
const signed = (v: number, d: number): string => (v >= 0 ? '+' : '') + v.toFixed(d);

/** Factory gain in m/V: 60 / (2.5 - 0.501). */
export const FACTORY_GAIN_M_PER_V = S.SENSOR_RANGE_M / (S.FACTORY_FULL_SCALE_V - S.FACTORY_ZERO_V);

/** Factory defaults: what GET returns for a site that was never calibrated. */
export function factoryDefaults(): Glt500tCalibration {
  return {
    sensorModel: S.SENSOR_MODEL,
    sensorRangeM: S.SENSOR_RANGE_M,
    factoryZeroV: S.FACTORY_ZERO_V,
    factoryFullScaleV: S.FACTORY_FULL_SCALE_V,
    activeProfile: 'factory',
    actualZeroV: null,
    actualSpanV: null,
    spanReferenceHeadM: null,
    installationDepthM: S.DEFAULT_INSTALLATION_DEPTH_M,
    cableLengthM: S.DEFAULT_CABLE_LENGTH_M,
    calibrationOffsetV: 0,
    calibrationGain: FACTORY_GAIN_M_PER_V,
    calibrationStatus: 'REQUIRED',
    lastCalibrationDate: null,
    calibratedBy: null,
    notes: '',
  };
}

/** Measured zero against the factory zero. 0.82 V gives +0.319 V, significant. */
export function zeroDeviation(actualZeroV: number) {
  const deviationV = actualZeroV - S.FACTORY_ZERO_V;
  const significant = Math.abs(deviationV) > S.ZERO_DEVIATION_WARN_V;
  return {
    deviationV,
    significant,
    message: significant
      ? `Measured zero ${fmt(actualZeroV, 3)} V does not match factory zero ${fmt(S.FACTORY_ZERO_V, 3)} V (${signed(deviationV, 3)} V offset). Verify the sensor is in open air at atmospheric pressure before accepting it as zero.`
      : `Measured zero is within ±${fmt(S.ZERO_DEVIATION_WARN_V, 2)} V of factory zero (${signed(deviationV, 3)} V).`,
  };
}

function inBand(v: number): boolean { return v >= S.ELECTRICAL_MIN_V && v <= S.ELECTRICAL_MAX_V; }

export interface ValidateOptions {
  /** Saving: a significant zero deviation must have been confirmed by the operator. */
  requireZeroDeviationAck?: boolean;
}

/**
 * Validates a calibration (API body or wizard state) and returns it normalised with the derived
 * coefficients. Factory constants cannot be changed. Field points are checked when the field profile
 * is active or any of them is given. Errors block saving; warnings are shown and kept in the report.
 */
export function validateCalibration(input: Record<string, unknown>, opts: ValidateOptions = {}) {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const err = (code: string, field: string | null, message: string) => { errors.push({ code, field, message }); };

  const profile = input.activeProfile;
  if (profile !== 'factory' && profile !== 'field') err('PROFILE_INVALID', 'activeProfile', 'Active profile must be "factory" or "field".');

  if (input.sensorModel != null && input.sensorModel !== S.SENSOR_MODEL) err('SENSOR_MODEL_MISMATCH', 'sensorModel', `Sensor model must be ${S.SENSOR_MODEL}.`);
  const fixed: Array<[string, number]> = [['sensorRangeM', S.SENSOR_RANGE_M], ['factoryZeroV', S.FACTORY_ZERO_V], ['factoryFullScaleV', S.FACTORY_FULL_SCALE_V]];
  for (const [field, value] of fixed) {
    if (input[field] != null && input[field] !== value) err('FACTORY_CONSTANT_CHANGED', field, `${field} is a factory constant (${value}) and cannot be changed.`);
  }

  const depth = numOrNull(input.installationDepthM);
  const cable = numOrNull(input.cableLengthM);
  if (depth == null || depth <= 0 || depth > S.MAX_INSTALLATION_DEPTH_M) {
    err('DEPTH_INVALID', 'installationDepthM', `Installation depth must be greater than 0 and at most ${S.MAX_INSTALLATION_DEPTH_M} m.`);
  }
  if (cable == null || cable <= 0 || cable > S.MAX_CABLE_LENGTH_M) {
    err('CABLE_INVALID', 'cableLengthM', `Cable length must be greater than 0 and at most ${S.MAX_CABLE_LENGTH_M} m.`);
  } else if (depth != null && depth > 0 && cable < depth) {
    err('CABLE_SHORTER_THAN_DEPTH', 'cableLengthM', `Cable length (${fmt(cable, 2)} m) cannot be shorter than the installation depth (${fmt(depth, 2)} m).`);
  }

  const v0 = numOrNull(input.actualZeroV);
  const v1 = numOrNull(input.actualSpanV);
  const h1 = numOrNull(input.spanReferenceHeadM);
  const fieldGiven = profile === 'field' || input.actualZeroV != null || input.actualSpanV != null || input.spanReferenceHeadM != null;
  let fieldOk = false;
  if (fieldGiven) {
    const before = errors.length;
    if (v0 == null) err('ZERO_MISSING', 'actualZeroV', 'Actual zero voltage (V0) is required for field calibration.');
    else if (!inBand(v0)) err('ZERO_OUT_OF_BAND', 'actualZeroV', `Actual zero voltage must be within ${fmt(S.ELECTRICAL_MIN_V, 2)}–${fmt(S.ELECTRICAL_MAX_V, 2)} V.`);
    if (v1 == null) err('SPAN_MISSING', 'actualSpanV', 'Actual span voltage (V1) is required for field calibration.');
    else if (!inBand(v1)) err('SPAN_OUT_OF_BAND', 'actualSpanV', `Actual span voltage must be within ${fmt(S.ELECTRICAL_MIN_V, 2)}–${fmt(S.ELECTRICAL_MAX_V, 2)} V.`);
    if (h1 == null || h1 <= 0) err('HEAD_INVALID', 'spanReferenceHeadM', 'Known reference head H1 must be greater than 0 m.');
    else if (h1 > S.SENSOR_RANGE_M) err('HEAD_OUT_OF_RANGE', 'spanReferenceHeadM', `Reference head H1 cannot exceed the sensor range (${S.SENSOR_RANGE_M} m).`);
    if (v0 != null && v1 != null) {
      if (v0 >= v1) err('ZERO_SPAN_REVERSED', 'actualSpanV', 'Zero and span are reversed: V0 must be lower than V1.');
      else if (v1 - v0 < S.MIN_SPAN_DELTA_V) err('SPAN_TOO_SMALL', 'actualSpanV', `Span voltage must be at least ${fmt(S.MIN_SPAN_DELTA_V, 2)} V above zero: apply the reference head before capturing V1.`);
    }
    fieldOk = errors.length === before;
    if (v0 != null && inBand(v0)) {
      const dev = zeroDeviation(v0);
      if (dev.significant) {
        warnings.push({ code: 'ZERO_DEVIATION', field: 'actualZeroV', message: dev.message, value: dev.deviationV });
        if (opts.requireZeroDeviationAck && profile === 'field' && input.zeroDeviationAcknowledged !== true) {
          err('ZERO_DEVIATION_UNCONFIRMED', 'actualZeroV', 'The measured zero deviates from factory zero. Confirm that the sensor was in open air before saving.');
        }
      }
    }
    if (fieldOk && v0 != null && v1 != null && h1 != null) {
      const gain = h1 / (v1 - v0);
      if (Math.abs(gain - FACTORY_GAIN_M_PER_V) > FACTORY_GAIN_M_PER_V * S.GAIN_TOLERANCE) {
        warnings.push({ code: 'GAIN_DEVIATION', field: 'actualSpanV', value: gain, message: `Field gain ${fmt(gain, 3)} m/V differs from factory gain ${fmt(FACTORY_GAIN_M_PER_V, 3)} m/V by more than ${Math.round(S.GAIN_TOLERANCE * 100)} %. Check the reference head and span voltage.` });
      }
      const fullScaleV = v0 + S.SENSOR_RANGE_M / gain;
      if (fullScaleV > S.ELECTRICAL_MAX_V) {
        warnings.push({ code: 'FULL_SCALE_BEYOND_LIMIT', field: 'actualSpanV', value: fullScaleV, message: `At full range (${S.SENSOR_RANGE_M} m) this calibration predicts ${fmt(fullScaleV, 3)} V, above the ${fmt(S.ELECTRICAL_MAX_V, 2)} V electrical limit; deep readings will be reported as faults.` });
      }
      if (depth != null && depth > 0 && h1 > depth) {
        warnings.push({ code: 'REFERENCE_HEAD_EXCEEDS_DEPTH', field: 'spanReferenceHeadM', value: h1, message: `Reference head ${fmt(h1, 2)} m is greater than the installation depth ${fmt(depth, 2)} m (bench calibration?).` });
      }
    }
  }
  // A factory profile never uses field points, even valid ones kept for later (computeCoefficients).
  const ok = errors.length === 0;
  let value: Glt500tCalibration | null = null;
  if (ok) {
    const field = profile === 'field';
    value = {
      sensorModel: S.SENSOR_MODEL,
      sensorRangeM: S.SENSOR_RANGE_M,
      factoryZeroV: S.FACTORY_ZERO_V,
      factoryFullScaleV: S.FACTORY_FULL_SCALE_V,
      activeProfile: profile as CalibrationProfile,
      actualZeroV: fieldGiven ? v0 : null,
      actualSpanV: fieldGiven ? v1 : null,
      spanReferenceHeadM: fieldGiven ? h1 : null,
      installationDepthM: depth as number,
      cableLengthM: cable as number,
      calibrationOffsetV: field ? (v0 as number) - S.FACTORY_ZERO_V : 0,
      calibrationGain: field ? (h1 as number) / ((v1 as number) - (v0 as number)) : FACTORY_GAIN_M_PER_V,
      calibrationStatus: 'VALID',
      lastCalibrationDate: typeof input.lastCalibrationDate === 'string' ? input.lastCalibrationDate : null,
      calibratedBy: typeof input.calibratedBy === 'string' ? input.calibratedBy : null,
      notes: typeof input.notes === 'string' ? input.notes.slice(0, 1000) : '',
    };
  }
  return { ok, errors, warnings, value };
}

/** Coefficients of the ACTIVE profile only, or null if that profile is not usable. */
export function computeCoefficients(cal: Partial<Glt500tCalibration> | null | undefined): Coefficients | null {
  if (!cal || cal.calibrationStatus === 'INVALID') return null;
  if (cal.activeProfile === 'factory') {
    return { profile: 'factory', zeroV: S.FACTORY_ZERO_V, spanV: S.FACTORY_FULL_SCALE_V, spanHeadM: S.SENSOR_RANGE_M, gainMPerV: FACTORY_GAIN_M_PER_V, offsetV: 0 };
  }
  if (cal.activeProfile === 'field') {
    const v0 = numOrNull(cal.actualZeroV), v1 = numOrNull(cal.actualSpanV), h1 = numOrNull(cal.spanReferenceHeadM);
    if (v0 == null || v1 == null || h1 == null || h1 <= 0 || h1 > S.SENSOR_RANGE_M || v1 - v0 < S.MIN_SPAN_DELTA_V || !inBand(v0) || !inBand(v1)) return null;
    return { profile: 'field', zeroV: v0, spanV: v1, spanHeadM: h1, gainMPerV: h1 / (v1 - v0), offsetV: v0 - S.FACTORY_ZERO_V };
  }
  return null;
}

/** H (m of water above the sensor) from the signal voltage, with the given profile's coefficients. */
export function headFromVoltage(voltageV: number, c: Coefficients): number {
  return ((voltageV - c.zeroV) / (c.spanV - c.zeroV)) * c.spanHeadM;
}

/** Water level below ground. Negative = water above ground level (never clamped). */
export function bglFromHead(installationDepthM: number, headM: number): number {
  return installationDepthM - headM;
}

export function windowStats(samples: readonly Sample[] | null | undefined, now: number) {
  const vs = (samples ?? []).filter((s) => isNum(s.v) && isNum(s.t) && now - s.t <= S.STABILITY_WINDOW_MS && s.t <= now).map((s) => s.v);
  const n = vs.length;
  if (!n) return { n: 0, mean: null as number | null, stddev: null as number | null, values: vs };
  const mean = vs.reduce((a, b) => a + b, 0) / n;
  const stddev = Math.sqrt(vs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / n);
  return { n, mean, stddev, values: vs };
}

/** Capture for Step 4 / Step 6: the mean of a stable rolling window, or why it cannot be taken. */
export function captureStable(samples: readonly Sample[] | null | undefined, now: number) {
  const st = windowStats(samples, now);
  if (st.n < S.STABILITY_MIN_SAMPLES) return { ok: false, reason: 'NOT_ENOUGH_SAMPLES', n: st.n, meanV: st.mean, stddevV: st.stddev };
  if ((st.stddev as number) > S.UNSTABLE_STDDEV_V) return { ok: false, reason: 'UNSTABLE', n: st.n, meanV: st.mean, stddevV: st.stddev };
  if (!inBand(st.mean as number)) return { ok: false, reason: 'OUT_OF_BAND', n: st.n, meanV: st.mean, stddevV: st.stddev };
  return { ok: true, reason: null, n: st.n, meanV: st.mean, stddevV: st.stddev };
}

function atRail(v: number): 'low' | 'high' | null {
  if (v <= S.RAIL_MARGIN_V) return 'low';
  if (v >= S.ADC_FULL_SCALE_V - S.RAIL_MARGIN_V) return 'high';
  return null;
}

/** Supply check (Step 2): 3–5 V DC, with a small measurement tolerance. */
export function checkSupply(supplyV: unknown) {
  if (!isNum(supplyV)) return { ok: false, code: 'SUPPLY_UNKNOWN', message: 'Supply voltage not measured.' };
  const ok = supplyV >= S.SUPPLY_MIN_V - S.SUPPLY_TOLERANCE_V && supplyV <= S.SUPPLY_MAX_V + S.SUPPLY_TOLERANCE_V;
  return {
    ok,
    code: ok ? 'SUPPLY_OK' : 'SUPPLY_OUT_OF_RANGE',
    message: ok ? `Supply ${fmt(supplyV, 2)} V DC is within ${fmt(S.SUPPLY_MIN_V, 0)}–${fmt(S.SUPPLY_MAX_V, 0)} V DC.` : `Supply ${fmt(supplyV, 2)} V DC is outside ${fmt(S.SUPPLY_MIN_V, 0)}–${fmt(S.SUPPLY_MAX_V, 0)} V DC.`,
  };
}

export const FAULT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  SENSOR_OFFLINE: 'Sensor offline (no heartbeat / last will)',
  NO_DATA: 'No sensor voltage received',
  INVALID_CALIBRATION: 'Invalid calibration points',
  ZERO_SPAN_REVERSED: 'Zero and span reversed',
  SENSOR_DISCONNECTED: 'Sensor disconnected (signal held at an ADC rail)',
  ADC_BELOW_LIMIT: 'ADC below electrical limit',
  ADC_ABOVE_LIMIT: 'ADC above electrical limit',
  OUTPUT_UNSTABLE: 'Output unstable',
  OUT_OF_RANGE_PRESSURE: 'Out-of-range pressure (above sensor range)',
  HYDROSTATIC_CONTACT_LOSS: 'Hydrostatic contact loss / dry warning',
  BELOW_ZERO_UNVERIFIED: 'Below calibrated zero (calibration not verified)',
});

export interface ReadingInput {
  voltageV: unknown;
  calibration: Partial<Glt500tCalibration> | null | undefined;
  /** Recent live samples (ms timestamps), newest last; the current one included. */
  samples?: readonly Sample[];
  /** false = offline (stale heartbeat or last will), true = online, null = unknown. */
  online?: boolean | null;
  now: number;
}

/**
 * One reading → head, BGL, faults and the status-card indicator.
 *   GRAY   offline / no data
 *   RED    any fault: the reading is INVALID and has no level
 *   YELLOW valid reading, calibration REQUIRED (factory curve not verified in the field)
 *   GREEN  valid reading, calibration VALID
 */
export function evaluateReading(input: ReadingInput) {
  const cal = input.calibration;
  const faults: Issue[] = [];
  const warnings: Issue[] = [];
  const fault = (code: string) => { faults.push({ code, field: null, message: FAULT_LABELS[code] }); };
  const result = (indicator: 'GREEN' | 'YELLOW' | 'RED' | 'GRAY', health: string, headM: number | null, bglM: number | null) => ({
    valid: indicator === 'GREEN' || indicator === 'YELLOW',
    indicator,
    health,
    headM,
    bglM,
    aboveGround: bglM != null && bglM < 0,
    faults,
    warnings,
    coefficients: computeCoefficients(cal),
  });

  if (input.online === false) { fault('SENSOR_OFFLINE'); return result('GRAY', 'OFFLINE', null, null); }
  const v = input.voltageV;
  if (!isNum(v)) { fault('NO_DATA'); return result('GRAY', 'NO_DATA', null, null); }

  const c = computeCoefficients(cal);
  if (!c) {
    const reversed = cal && cal.activeProfile === 'field' && isNum(cal.actualZeroV) && isNum(cal.actualSpanV) && cal.actualZeroV >= cal.actualSpanV;
    fault(reversed ? 'ZERO_SPAN_REVERSED' : 'INVALID_CALIBRATION');
    return result('RED', 'FAULT', null, null);
  }

  const recent = (input.samples ?? []).filter((s) => isNum(s.v) && isNum(s.t) && input.now - s.t <= S.STABILITY_WINDOW_MS && s.t <= input.now);
  const tail = recent.slice(-S.DISCONNECT_MIN_SAMPLES);
  const rail = atRail(v);
  const sustainedRail = rail != null && tail.length >= S.DISCONNECT_MIN_SAMPLES && tail.every((s) => atRail(s.v) === rail)
    && (windowStats(tail, input.now).stddev as number) <= S.DISCONNECT_FLAT_STDDEV_V;
  if (sustainedRail) fault('SENSOR_DISCONNECTED');
  else if (v < S.ELECTRICAL_MIN_V) fault('ADC_BELOW_LIMIT');
  else if (v > S.ELECTRICAL_MAX_V) fault('ADC_ABOVE_LIMIT');

  const st = windowStats(recent, input.now);
  if (!sustainedRail && st.n >= S.STABILITY_MIN_SAMPLES && (st.stddev as number) > S.UNSTABLE_STDDEV_V) fault('OUTPUT_UNSTABLE');

  let headM: number | null = null;
  let bglM: number | null = null;
  if (!faults.some((f) => ['SENSOR_DISCONNECTED', 'ADC_BELOW_LIMIT', 'ADC_ABOVE_LIMIT'].includes(f.code))) {
    const h = headFromVoltage(v, c);
    if (h > S.SENSOR_RANGE_M) fault('OUT_OF_RANGE_PRESSURE');
    else if (v < c.zeroV - S.DRY_NOISE_MARGIN_V) fault(cal?.calibrationStatus === 'VALID' ? 'HYDROSTATIC_CONTACT_LOSS' : 'BELOW_ZERO_UNVERIFIED');
    else {
      headM = h < 0 ? 0 : h;
      if (h < 0) warnings.push({ code: 'AT_ZERO_WITHIN_NOISE', field: null, value: h, message: 'At the calibrated zero (within the noise margin): sensor just submerged or water at the sensor.' });
      const depth = isNum(cal?.installationDepthM) ? (cal?.installationDepthM as number) : S.DEFAULT_INSTALLATION_DEPTH_M;
      bglM = bglFromHead(depth, headM);
      if (bglM < 0) warnings.push({ code: 'WATER_ABOVE_GROUND', field: null, value: bglM, message: `Water head ${fmt(headM, 2)} m exceeds the installation depth ${fmt(depth, 2)} m: water is ${fmt(-bglM, 2)} m above ground level (artesian / flooded) or the depth is wrong.` });
    }
  }

  if (faults.length) return result('RED', 'FAULT', null, null);
  if (cal?.calibrationStatus === 'VALID') return result('GREEN', 'OK', headM, bglM);
  return result('YELLOW', 'CALIBRATION_REQUIRED', headM, bglM);
}

/** "20.00 m BGL"; "INVALID" for a reading that is not valid; an above-ground level keeps its sign. */
export function formatBgl(reading: { valid: boolean; bglM: number | null }): string {
  return reading.valid && reading.bglM != null ? `${fmt(reading.bglM, 2)} m BGL` : 'INVALID';
}

type ReportSide = Partial<Glt500tCalibration> | null | undefined;

/** The calibration report (Step 10 and the PUT response): before/after, coefficients, deviation. */
export function buildCalibrationReport(args: { siteKey: string; before: ReportSide; after: ReportSide; at: string; by: string | null; action?: string }) {
  const side = (c: ReportSide) => (c ? {
    activeProfile: c.activeProfile ?? null,
    actualZeroV: c.actualZeroV ?? null,
    actualSpanV: c.actualSpanV ?? null,
    spanReferenceHeadM: c.spanReferenceHeadM ?? null,
    installationDepthM: c.installationDepthM ?? null,
    cableLengthM: c.cableLengthM ?? null,
    calibrationOffsetV: c.calibrationOffsetV ?? null,
    calibrationGain: c.calibrationGain ?? null,
    calibrationStatus: c.calibrationStatus ?? null,
    lastCalibrationDate: c.lastCalibrationDate ?? null,
  } : null);
  const after = args.after;
  const zero = after && after.activeProfile === 'field' && isNum(after.actualZeroV) ? zeroDeviation(after.actualZeroV) : null;
  return {
    title: `${S.SENSOR_MODEL} SENSOR CALIBRATION REPORT`,
    sensorModel: S.SENSOR_MODEL,
    sensorRangeM: S.SENSOR_RANGE_M,
    factoryZeroV: S.FACTORY_ZERO_V,
    factoryFullScaleV: S.FACTORY_FULL_SCALE_V,
    siteKey: args.siteKey,
    action: args.action ?? 'save',
    date: args.at,
    calibratedBy: args.by,
    before: side(args.before),
    after: side(after),
    status: after?.calibrationStatus ?? null,
    zeroDeviationV: zero ? zero.deviationV : null,
    deviationNote: zero ? zero.message : 'Factory profile: factory zero and span are used.',
  };
}

const cell = (v: unknown, d: number, unit: string) => (isNum(v) ? `${fmt(v, d)} ${unit}` : '—');

/** Plain-text report (copy / print). Identical output in the dashboard module. */
export function formatCalibrationReport(r: ReturnType<typeof buildCalibrationReport>): string {
  const rows: Array<[string, (c: NonNullable<typeof r.after>) => string]> = [
    ['Active profile', (c) => String(c.activeProfile ?? '—')],
    ['Actual zero V0', (c) => cell(c.actualZeroV, 3, 'V')],
    ['Actual span V1', (c) => cell(c.actualSpanV, 3, 'V')],
    ['Reference head H1', (c) => cell(c.spanReferenceHeadM, 2, 'm')],
    ['Installation depth', (c) => cell(c.installationDepthM, 2, 'm')],
    ['Cable length', (c) => cell(c.cableLengthM, 2, 'm')],
    ['Calibration offset', (c) => (isNum(c.calibrationOffsetV) ? `${signed(c.calibrationOffsetV, 3)} V` : '—')],
    ['Calibration gain', (c) => cell(c.calibrationGain, 4, 'm/V')],
    ['Calibration status', (c) => String(c.calibrationStatus ?? '—')],
  ];
  const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
  const lines = [
    r.title,
    `Site: ${r.siteKey}`,
    `Date: ${r.date}`,
    `Calibrated by: ${r.calibratedBy ?? '—'}`,
    `Action: ${r.action}`,
    `Sensor: ${r.sensorModel} 0–${r.sensorRangeM} mH2O, factory ${fmt(r.factoryZeroV, 3)}–${fmt(r.factoryFullScaleV, 3)} V`,
    '',
    `${pad('Parameter', 22)}${pad('Before', 18)}After`,
  ];
  for (const [label, get] of rows) {
    lines.push(`${pad(label, 22)}${pad(r.before ? get(r.before) : '—', 18)}${r.after ? get(r.after) : '—'}`);
  }
  lines.push('', `Deviation note: ${r.deviationNote}`);
  return lines.join('\n');
}

/**
 * Compact JSON shared with the ESP32 module (glt500t_calibration.h): profile, V0, V1, H1, depth, range.
 * Keys match the firmware's NVS keys.
 */
export function toDeviceConfig(cal: Partial<Glt500tCalibration>) {
  return {
    model: S.SENSOR_MODEL,
    profile: cal.activeProfile === 'field' ? 'field' : 'factory',
    v0: numOrNull(cal.actualZeroV),
    v1: numOrNull(cal.actualSpanV),
    h1: numOrNull(cal.spanReferenceHeadM),
    depth: numOrNull(cal.installationDepthM),
    range: S.SENSOR_RANGE_M,
  };
}

/** Device JSON → calibration input (then validateCalibration). Unknown models are refused. */
export function fromDeviceConfig(json: unknown): Record<string, unknown> | null {
  if (!json || typeof json !== 'object') return null;
  const d = json as Record<string, unknown>;
  if (d.model !== S.SENSOR_MODEL || d.range !== S.SENSOR_RANGE_M) return null;
  return {
    activeProfile: d.profile,
    actualZeroV: numOrNull(d.v0),
    actualSpanV: numOrNull(d.v1),
    spanReferenceHeadM: numOrNull(d.h1),
    installationDepthM: numOrNull(d.depth),
  };
}

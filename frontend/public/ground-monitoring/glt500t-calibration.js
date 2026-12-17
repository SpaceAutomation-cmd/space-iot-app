/*
 * GLT500T submersible level sensor: field calibration model, water level below ground (BGL), field
 * status codes and the Air Calibration / dip-meter rules, for the sandboxed Ground Monitoring
 * dashboard (global `GLT500T`).
 *
 * Mirror of backend/src/services/glt500tCalibration.ts (the canonical implementation) and of
 * firmware/groundwater_glt500t/glt500t_calibration.h. backend/src/__tests__/groundCalibration.test.ts
 * runs this file next to the backend module on the same test vectors and compares the firmware
 * constants, so a change must be made in all three.
 *
 *   waterDepthM (head) = ((levelVoltageV − airZeroVoltageV) / 2.0) × 60 × (1000 / waterDensityKgM3)
 *   dtwM               = wireLengthM − waterDepthM
 *   bglRawM            = dtwM − casingHeightM
 *   waterLevelBglM     = bglRawM + correctionM
 *
 * level_status under_range / over_range / adc_error (any non-OK status) or a voltage outside
 * 0.35–2.6 V is a sensor fault: no water level is shown from it.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  root.GLT500T = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var SPEC = Object.freeze({
    SENSOR_MODEL: 'GLT500T',
    SENSOR_RANGE_M: 60,
    FACTORY_ZERO_V: 0.5,
    SPAN_V: 2.0,
    LEVEL_MIN_VALID_V: 0.35,
    LEVEL_MAX_VALID_V: 2.6,
    AIR_ZERO_MIN_V: 0.35,
    AIR_ZERO_MAX_V: 1.5,
    DEFAULT_WIRE_LENGTH_M: 50,
    MIN_WIRE_LENGTH_M: 0.1,
    MAX_WIRE_LENGTH_M: 1000,
    DEFAULT_CASING_HEIGHT_M: 0,
    MAX_CASING_HEIGHT_M: 20,
    DEFAULT_CORRECTION_M: 0,
    MAX_ABS_CORRECTION_M: 60,
    DEFAULT_WATER_DENSITY_KG_M3: 1000,
    MIN_WATER_DENSITY_KG_M3: 900,
    MAX_WATER_DENSITY_KG_M3: 1300,
    AIR_CAL_DURATION_S: 30,
    AIR_CAL_SETTLE_S: 2,
    AIR_CAL_MIN_SAMPLES: 150,
    AIR_CAL_MIN_TELEMETRY_SAMPLES: 5,
    AIR_WINDOW_MIN_V: 0.7,
    AIR_WINDOW_MAX_V: 0.88,
    AIR_CAL_MAX_SPREAD_V: 0.003,
    BELOW_AIR_ZERO_TOLERANCE_M: 0.15,
    NOT_SUBMERGED_HEAD_M: 0.02,
    CABLE_EXCEEDED_TOLERANCE_M: 0.05,
    DIP_MATCH_MAX_CORRECTION_M: 2,
    HISTORY_LIMIT: 20
  });
  var S = SPEC;
  var STATUSES = Object.freeze(['VALID', 'REQUIRED']);
  var AIR_CAL_SENSOR_FAULT_MESSAGE = 'Connect sensor in open air before running Air Calibration.';
  var LEVEL_FAULT_LABEL = 'Sensor Disconnected / Out of Range';
  var TEMPERATURE_FAULT_LABEL = 'Sensor Disconnected / Fault';
  var DIP_MATCH_TOO_LARGE_MESSAGE = 'Difference exceeds ±2.00 m — check Wire Length, Casing Height, and Air Calibration first';

  var FIELD_STATUS = Object.freeze({
    adc_error: Object.freeze({ severity: 'bad', message: 'Sensor ADC (ADS1115) not found — check wiring & power', showLevel: false }),
    out_of_range: Object.freeze({ severity: 'bad', message: LEVEL_FAULT_LABEL, showLevel: false }),
    below_air_zero: Object.freeze({ severity: 'bad', message: 'Reading is lower than air calibration — redo Step 1 (Air Calibration)', showLevel: false }),
    check_cable_length: Object.freeze({ severity: 'bad', message: 'Check cable length: water above probe exceeds cable length', showLevel: true }),
    not_submerged: Object.freeze({ severity: 'warn', message: 'Probe is not under water yet (or still in air)', showLevel: true }),
    air_cal_required: Object.freeze({ severity: 'warn', message: 'Reading is valid — run Air Calibration (Step 1) for best accuracy', showLevel: true }),
    ok: Object.freeze({ severity: 'good', message: 'Reading is valid', showLevel: true }),
    no_data: Object.freeze({ severity: 'warn', message: 'Waiting for the first reading', showLevel: false })
  });

  var AIR_WINDOW_REASONS = Object.freeze({
    sensor_fault: 'The sensor reported a fault during calibration — connect it and keep it in open air.',
    insufficient_samples: 'Not enough readings were collected in 30 seconds — check the controller link and try again.',
    out_of_air_window: 'The average reading is not an open-air value (0.70–0.88 V) — lift the probe fully out of the water.',
    not_steady: 'The reading was not steady (more than 3 mV spread) — keep the probe still and do not touch the cable.'
  });

  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function round(v, d) { var f = Math.pow(10, d); return Math.round(v * f) / f + 0; }

  function factoryDefaults() {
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
      notes: ''
    };
  }

  function calibrationStatusOf(cal) { return cal && cal.airCalibratedAt ? 'VALID' : 'REQUIRED'; }

  function isSensorFaultStatus(status) {
    return typeof status === 'string' && status.trim() !== '' && !/^(ok|valid|normal|good)$/i.test(status.trim());
  }

  function levelStatusFromVoltage(v) {
    if (!isNum(v)) return 'no_data';
    if (v < S.LEVEL_MIN_VALID_V) return 'under_range';
    if (v > S.LEVEL_MAX_VALID_V) return 'over_range';
    return 'ok';
  }

  function sensorDepthBelowGround(wireLengthM, casingHeightM) { return wireLengthM - casingHeightM; }

  function waterDepthFromVoltage(levelVoltageV, airZeroVoltageV, waterDensityKgM3) {
    var dens = isNum(waterDensityKgM3) ? waterDensityKgM3 : S.DEFAULT_WATER_DENSITY_KG_M3;
    return ((levelVoltageV - airZeroVoltageV) / S.SPAN_V) * S.SENSOR_RANGE_M * (S.DEFAULT_WATER_DENSITY_KG_M3 / dens);
  }

  function waterLevelBgl(geo, waterDepthM) {
    return (geo.wireLengthM - waterDepthM) - geo.casingHeightM + geo.correctionM;
  }

  function fieldStatusOf(input) {
    input = input || {};
    var reported = typeof input.levelStatus === 'string' ? input.levelStatus.trim().toLowerCase() : '';
    if (reported === 'adc_error') return 'adc_error';
    if (isSensorFaultStatus(reported)) return 'out_of_range';
    var fromVoltage = levelStatusFromVoltage(input.levelVoltageV);
    if (fromVoltage === 'no_data') return 'no_data';
    if (fromVoltage !== 'ok') return 'out_of_range';
    var head = isNum(input.headM) ? input.headM : 0;
    var dtw = isNum(input.dtwM) ? input.dtwM : 0;
    if (head < -S.BELOW_AIR_ZERO_TOLERANCE_M) return 'below_air_zero';
    if (dtw < -S.CABLE_EXCEEDED_TOLERANCE_M) return 'check_cable_length';
    if (head < S.NOT_SUBMERGED_HEAD_M) return 'not_submerged';
    if (input.airCalibrated === false) return 'air_cal_required';
    return 'ok';
  }

  function geometryOf(cal) {
    var c = cal || {};
    return {
      airZeroVoltageV: isNum(c.airZeroVoltageV) ? c.airZeroVoltageV : S.FACTORY_ZERO_V,
      wireLengthM: isNum(c.wireLengthM) ? c.wireLengthM : S.DEFAULT_WIRE_LENGTH_M,
      casingHeightM: isNum(c.casingHeightM) ? c.casingHeightM : S.DEFAULT_CASING_HEIGHT_M,
      correctionM: isNum(c.correctionM) ? c.correctionM : S.DEFAULT_CORRECTION_M,
      waterDensityKgM3: isNum(c.waterDensityKgM3) && c.waterDensityKgM3 > 0 ? c.waterDensityKgM3 : S.DEFAULT_WATER_DENSITY_KG_M3
    };
  }

  function evaluateLevel(input) {
    var g = geometryOf(input.calibration);
    var sensorDepthM = sensorDepthBelowGround(g.wireLengthM, g.casingHeightM);
    var reported = typeof input.levelStatus === 'string' ? input.levelStatus.trim() : '';
    var fromVoltage = levelStatusFromVoltage(input.levelVoltageV);
    var inRange = !isSensorFaultStatus(reported) && fromVoltage === 'ok';
    var headM = inRange ? waterDepthFromVoltage(input.levelVoltageV, g.airZeroVoltageV, g.waterDensityKgM3) : null;
    var dtwM = headM == null ? null : g.wireLengthM - headM;
    var bglRawM = dtwM == null ? null : dtwM - g.casingHeightM;
    var airCalibrated = !!(input.calibration && input.calibration.airCalibratedAt);
    var code = fieldStatusOf({ levelStatus: reported, levelVoltageV: input.levelVoltageV, headM: headM, dtwM: dtwM, airCalibrated: airCalibrated });
    var fs = FIELD_STATUS[code];
    var show = fs.showLevel && bglRawM != null;
    var bgl = show ? bglRawM + g.correctionM : null;
    var state = show ? 'ok' : code === 'no_data' ? 'no_data' : 'fault';
    var status = isSensorFaultStatus(reported) ? reported.toLowerCase() : fromVoltage;
    return {
      valid: show, state: state, status: status, fieldStatus: code, severity: fs.severity, message: fs.message,
      faultLabel: state === 'fault' ? fs.message : null,
      headM: headM, waterDepthM: headM, dtwM: dtwM, bglRawM: bglRawM, waterLevelBglM: bgl, sensorDepthM: sensorDepthM,
      aboveGround: bgl != null && bgl < 0
    };
  }

  function evaluateTemperature(input) {
    if (isSensorFaultStatus(input.temperatureStatus)) return { valid: false, state: 'fault', valueC: null, faultLabel: TEMPERATURE_FAULT_LABEL };
    if (!isNum(input.temperatureC)) return { valid: false, state: 'no_data', valueC: null, faultLabel: null };
    return { valid: true, state: 'ok', valueC: input.temperatureC, faultLabel: null };
  }

  function validateSiteDimensions(input) {
    input = input || {};
    var errors = [];
    function err(code, field, message) { errors.push({ code: code, field: field, message: message }); }
    var wire = isNum(input.wireLengthM) ? round(input.wireLengthM, 3) : null;
    var casing = input.casingHeightM == null ? S.DEFAULT_CASING_HEIGHT_M : isNum(input.casingHeightM) ? round(input.casingHeightM, 3) : null;
    var corr = input.correctionM == null ? S.DEFAULT_CORRECTION_M : isNum(input.correctionM) ? round(input.correctionM, 3) : null;
    var dens = input.waterDensityKgM3 == null ? S.DEFAULT_WATER_DENSITY_KG_M3 : isNum(input.waterDensityKgM3) ? round(input.waterDensityKgM3, 1) : null;
    if (wire == null || wire < S.MIN_WIRE_LENGTH_M || wire > S.MAX_WIRE_LENGTH_M) {
      err('WIRE_INVALID', 'wireLengthM', 'Total wire length must be between ' + S.MIN_WIRE_LENGTH_M + ' and ' + S.MAX_WIRE_LENGTH_M + ' m.');
    }
    if (casing == null || casing < 0 || casing > S.MAX_CASING_HEIGHT_M) {
      err('CASING_INVALID', 'casingHeightM', 'Casing height above ground must be between 0 and ' + S.MAX_CASING_HEIGHT_M + ' m.');
    }
    if (corr == null || Math.abs(corr) > S.MAX_ABS_CORRECTION_M) {
      err('CORRECTION_INVALID', 'correctionM', 'Correction factor must be between -' + S.MAX_ABS_CORRECTION_M + ' and +' + S.MAX_ABS_CORRECTION_M + ' m.');
    }
    if (dens == null || dens < S.MIN_WATER_DENSITY_KG_M3 || dens > S.MAX_WATER_DENSITY_KG_M3) {
      err('DENSITY_INVALID', 'waterDensityKgM3', 'Water density must be between ' + S.MIN_WATER_DENSITY_KG_M3 + ' and ' + S.MAX_WATER_DENSITY_KG_M3 + ' kg/m³.');
    }
    if (wire != null && casing != null && !errors.length && wire - casing <= 0) {
      err('CASING_NOT_BELOW_WIRE', 'casingHeightM', 'Casing height must be less than the total wire length (the sensor must be below ground level).');
    }
    if (input.notes != null && (typeof input.notes !== 'string' || input.notes.length > 1000)) {
      err('NOTES_INVALID', 'notes', 'Notes must be text of at most 1000 characters.');
    }
    var ok = errors.length === 0;
    return {
      ok: ok,
      errors: errors,
      value: ok ? {
        wireLengthM: wire, casingHeightM: casing, correctionM: corr, waterDensityKgM3: dens,
        notes: typeof input.notes === 'string' ? input.notes : ''
      } : null
    };
  }

  function validateAirCalibration(input) {
    input = input || {};
    var errors = [];
    var v = input.airZeroVoltageV;
    if (isSensorFaultStatus(input.levelStatus) || (isNum(v) && levelStatusFromVoltage(v) !== 'ok')) {
      errors.push({ code: 'SENSOR_FAULT', field: 'airZeroVoltageV', message: AIR_CAL_SENSOR_FAULT_MESSAGE });
    } else if (!isNum(v)) {
      errors.push({ code: 'AIR_ZERO_MISSING', field: 'airZeroVoltageV', message: 'No live sensor voltage to capture: wait for the next reading.' });
    } else if (v < S.AIR_ZERO_MIN_V || v > S.AIR_ZERO_MAX_V) {
      errors.push({ code: 'AIR_ZERO_OUT_OF_RANGE', field: 'airZeroVoltageV', message: 'An open-air zero must be between ' + S.AIR_ZERO_MIN_V.toFixed(2) + ' and ' + S.AIR_ZERO_MAX_V.toFixed(2) + ' V: is the sensor out of the water?' });
    }
    var ok = errors.length === 0;
    return { ok: ok, errors: errors, value: ok ? round(v, 4) : null };
  }

  function checkAirWindow(samples, minSamples) {
    var min = isNum(minSamples) ? minSamples : S.AIR_CAL_MIN_SAMPLES;
    var values = [];
    for (var i = 0; i < samples.length; i++) {
      var s = samples[i];
      if (!isNum(s) || levelStatusFromVoltage(s) !== 'ok') return { ok: false, reason: 'sensor_fault', averageV: null, spreadV: null, count: samples.length };
      values.push(s);
    }
    var count = values.length;
    if (count < min) return { ok: false, reason: 'insufficient_samples', averageV: null, spreadV: null, count: count };
    var sum = 0;
    for (var j = 0; j < count; j++) sum += values[j];
    var averageV = round(sum / count, 4);
    var spreadV = round(Math.max.apply(null, values) - Math.min.apply(null, values), 4);
    if (averageV < S.AIR_WINDOW_MIN_V || averageV > S.AIR_WINDOW_MAX_V) return { ok: false, reason: 'out_of_air_window', averageV: averageV, spreadV: spreadV, count: count };
    if (spreadV > S.AIR_CAL_MAX_SPREAD_V + 1e-9) return { ok: false, reason: 'not_steady', averageV: averageV, spreadV: spreadV, count: count };
    return { ok: true, reason: null, averageV: averageV, spreadV: spreadV, count: count };
  }

  function dipMeterCorrection(input) {
    input = input || {};
    var errors = [];
    var r = input.reading;
    var dip = input.dipMeterBglM;
    if (!isNum(dip) || Math.abs(dip) > S.MAX_WIRE_LENGTH_M) {
      errors.push({ code: 'DIP_INVALID', field: 'dipMeterBglM', message: 'Enter the dip meter reading in metres below ground level.' });
    } else if (!r || r.bglRawM == null || !FIELD_STATUS[r.fieldStatus].showLevel || r.fieldStatus === 'check_cable_length') {
      var why = r ? FIELD_STATUS[r.fieldStatus].message : 'waiting for the first reading';
      errors.push({ code: 'SENSOR_FAULT', field: null, message: 'No valid live reading to match (' + why + ').' });
    } else if (r.fieldStatus === 'not_submerged' || (r.headM == null ? 0 : r.headM) < S.NOT_SUBMERGED_HEAD_M) {
      errors.push({ code: 'NOT_SUBMERGED', field: null, message: 'The probe is not under water yet: lower it into the water before matching.' });
    } else {
      var correctionM = round(dip - r.bglRawM, 3);
      if (Math.abs(correctionM) > S.DIP_MATCH_MAX_CORRECTION_M + 1e-9) {
        errors.push({ code: 'DIP_DIFFERENCE_TOO_LARGE', field: 'dipMeterBglM', message: DIP_MATCH_TOO_LARGE_MESSAGE });
      } else {
        return { ok: true, errors: errors, correctionM: correctionM };
      }
    }
    return { ok: false, errors: errors, correctionM: null };
  }

  var DEVICE_COMMANDS = Object.freeze({
    AIR_CAL: Object.freeze({ min: S.AIR_ZERO_MIN_V, max: S.AIR_ZERO_MAX_V, unit: 'V', label: 'Air zero voltage', field: 'air_zero_v', decimals: 4, word: 'START' }),
    WIRE: Object.freeze({ min: S.MIN_WIRE_LENGTH_M, max: S.MAX_WIRE_LENGTH_M, unit: 'm', label: 'Wire length', field: 'wire_length_m', decimals: 3, word: null }),
    CASING: Object.freeze({ min: 0, max: S.MAX_CASING_HEIGHT_M, unit: 'm', label: 'Casing height', field: 'casing_height_m', decimals: 3, word: null }),
    CORRECTION: Object.freeze({ min: -S.MAX_ABS_CORRECTION_M, max: S.MAX_ABS_CORRECTION_M, unit: 'm', label: 'Correction', field: 'correction_m', decimals: 3, word: null }),
    DENSITY: Object.freeze({ min: S.MIN_WATER_DENSITY_KG_M3, max: S.MAX_WATER_DENSITY_KG_M3, unit: 'kg/m³', label: 'Water density', field: 'water_density_kg_m3', decimals: 1, word: null })
  });

  function dimensionCommands(cal) {
    var g = geometryOf(cal);
    return [
      { key: 'WIRE', value: g.wireLengthM },
      { key: 'CASING', value: g.casingHeightM },
      { key: 'CORRECTION', value: g.correctionM }
    ];
  }

  function toDeviceConfig(cal) {
    var g = geometryOf(cal);
    return {
      air_zero_v: g.airZeroVoltageV, wire_length_m: g.wireLengthM, casing_height_m: g.casingHeightM,
      correction_m: g.correctionM, water_density_kg_m3: g.waterDensityKgM3
    };
  }

  return Object.freeze({
    SPEC: SPEC,
    STATUSES: STATUSES,
    AIR_CAL_SENSOR_FAULT_MESSAGE: AIR_CAL_SENSOR_FAULT_MESSAGE,
    LEVEL_FAULT_LABEL: LEVEL_FAULT_LABEL,
    TEMPERATURE_FAULT_LABEL: TEMPERATURE_FAULT_LABEL,
    DIP_MATCH_TOO_LARGE_MESSAGE: DIP_MATCH_TOO_LARGE_MESSAGE,
    FIELD_STATUS: FIELD_STATUS,
    AIR_WINDOW_REASONS: AIR_WINDOW_REASONS,
    DEVICE_COMMANDS: DEVICE_COMMANDS,
    factoryDefaults: factoryDefaults,
    calibrationStatusOf: calibrationStatusOf,
    isSensorFaultStatus: isSensorFaultStatus,
    levelStatusFromVoltage: levelStatusFromVoltage,
    sensorDepthBelowGround: sensorDepthBelowGround,
    waterDepthFromVoltage: waterDepthFromVoltage,
    waterLevelBgl: waterLevelBgl,
    fieldStatusOf: fieldStatusOf,
    geometryOf: geometryOf,
    evaluateLevel: evaluateLevel,
    evaluateTemperature: evaluateTemperature,
    validateSiteDimensions: validateSiteDimensions,
    validateAirCalibration: validateAirCalibration,
    checkAirWindow: checkAirWindow,
    dipMeterCorrection: dipMeterCorrection,
    dimensionCommands: dimensionCommands,
    toDeviceConfig: toDeviceConfig
  });
});

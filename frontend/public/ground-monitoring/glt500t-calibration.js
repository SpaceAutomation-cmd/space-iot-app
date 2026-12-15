/*
 * GLT500T submersible level sensor: field calibration model, water level below ground (BGL) and
 * sensor-fault rules, for the sandboxed Ground Monitoring dashboard (global `GLT500T`).
 *
 * Mirror of backend/src/services/glt500tCalibration.ts (the canonical implementation) and of
 * firmware/groundwater_glt500t/glt500t_calibration.h. backend/src/__tests__/groundCalibration.test.ts
 * runs this file next to the backend module on the same test vectors and compares the firmware
 * constants, so a change must be made in all three.
 *
 *   sensorDepthBelowGroundM = wireLengthM − casingHeightM
 *   waterDepthM             = max(0, ((levelVoltageV − airZeroVoltageV) / spanV) × rangeM)
 *   waterLevelBglM          = (wireLengthM − casingHeightM) − waterDepthM + correctionM
 *
 * level_status under_range / over_range (any non-OK status) or a voltage outside 0.35–2.6 V is a
 * sensor fault: no water level is computed from it.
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
    HISTORY_LIMIT: 20
  });
  var S = SPEC;
  var STATUSES = Object.freeze(['VALID', 'REQUIRED']);
  var AIR_CAL_SENSOR_FAULT_MESSAGE = 'Connect sensor in open air before running Air Calibration.';
  var LEVEL_FAULT_LABEL = 'Sensor Disconnected / Out of Range';
  var TEMPERATURE_FAULT_LABEL = 'Sensor Disconnected / Fault';

  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function round(v, d) { var f = Math.pow(10, d); return Math.round(v * f) / f; }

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

  function waterDepthFromVoltage(levelVoltageV, airZeroVoltageV) {
    return Math.max(0, ((levelVoltageV - airZeroVoltageV) / S.SPAN_V) * S.SENSOR_RANGE_M);
  }

  function waterLevelBgl(geo, waterDepthM) {
    return sensorDepthBelowGround(geo.wireLengthM, geo.casingHeightM) - waterDepthM + geo.correctionM;
  }

  function geometryOf(cal) {
    var c = cal || {};
    return {
      airZeroVoltageV: isNum(c.airZeroVoltageV) ? c.airZeroVoltageV : S.FACTORY_ZERO_V,
      wireLengthM: isNum(c.wireLengthM) ? c.wireLengthM : S.DEFAULT_WIRE_LENGTH_M,
      casingHeightM: isNum(c.casingHeightM) ? c.casingHeightM : S.DEFAULT_CASING_HEIGHT_M,
      correctionM: isNum(c.correctionM) ? c.correctionM : S.DEFAULT_CORRECTION_M
    };
  }

  function evaluateLevel(input) {
    var g = geometryOf(input.calibration);
    var sensorDepthM = sensorDepthBelowGround(g.wireLengthM, g.casingHeightM);
    var reported = typeof input.levelStatus === 'string' ? input.levelStatus.trim() : '';
    var fromVoltage = levelStatusFromVoltage(input.levelVoltageV);
    function none(state, status, label) {
      return { valid: false, state: state, status: status, faultLabel: label, waterDepthM: null, waterLevelBglM: null, sensorDepthM: sensorDepthM, aboveGround: false };
    }
    if (isSensorFaultStatus(reported)) return none('fault', reported.toLowerCase(), LEVEL_FAULT_LABEL);
    if (fromVoltage === 'no_data') return none('no_data', 'no_data', null);
    if (fromVoltage !== 'ok') return none('fault', fromVoltage, LEVEL_FAULT_LABEL);
    var waterDepthM = waterDepthFromVoltage(input.levelVoltageV, g.airZeroVoltageV);
    var bgl = waterLevelBgl(g, waterDepthM);
    return { valid: true, state: 'ok', status: 'ok', faultLabel: null, waterDepthM: waterDepthM, waterLevelBglM: bgl, sensorDepthM: sensorDepthM, aboveGround: bgl < 0 };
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
    // Casing height and correction are optional: omitted (undefined / null) means the default 0 m.
    var casing = input.casingHeightM == null ? S.DEFAULT_CASING_HEIGHT_M : isNum(input.casingHeightM) ? round(input.casingHeightM, 3) : null;
    var corr = input.correctionM == null ? S.DEFAULT_CORRECTION_M : isNum(input.correctionM) ? round(input.correctionM, 3) : null;
    if (wire == null || wire < S.MIN_WIRE_LENGTH_M || wire > S.MAX_WIRE_LENGTH_M) {
      err('WIRE_INVALID', 'wireLengthM', 'Total wire length must be between ' + S.MIN_WIRE_LENGTH_M + ' and ' + S.MAX_WIRE_LENGTH_M + ' m.');
    }
    if (casing == null || casing < 0 || casing > S.MAX_CASING_HEIGHT_M) {
      err('CASING_INVALID', 'casingHeightM', 'Casing height above ground must be between 0 and ' + S.MAX_CASING_HEIGHT_M + ' m.');
    }
    if (corr == null || Math.abs(corr) > S.MAX_ABS_CORRECTION_M) {
      err('CORRECTION_INVALID', 'correctionM', 'Correction factor must be between -' + S.MAX_ABS_CORRECTION_M + ' and +' + S.MAX_ABS_CORRECTION_M + ' m.');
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
      value: ok ? { wireLengthM: wire, casingHeightM: casing, correctionM: corr, notes: typeof input.notes === 'string' ? input.notes : '' } : null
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
    return { ok: ok, errors: errors, value: ok ? round(v, 3) : null };
  }

  var DEVICE_COMMANDS = Object.freeze({
    AIR_CAL: Object.freeze({ min: S.AIR_ZERO_MIN_V, max: S.AIR_ZERO_MAX_V, unit: 'V', label: 'Air zero voltage', field: 'air_zero_v' }),
    WIRE: Object.freeze({ min: S.MIN_WIRE_LENGTH_M, max: S.MAX_WIRE_LENGTH_M, unit: 'm', label: 'Wire length', field: 'wire_length_m' }),
    CASING: Object.freeze({ min: 0, max: S.MAX_CASING_HEIGHT_M, unit: 'm', label: 'Casing height', field: 'casing_height_m' }),
    CORRECTION: Object.freeze({ min: -S.MAX_ABS_CORRECTION_M, max: S.MAX_ABS_CORRECTION_M, unit: 'm', label: 'Correction', field: 'correction_m' })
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
    return { air_zero_v: g.airZeroVoltageV, wire_length_m: g.wireLengthM, casing_height_m: g.casingHeightM, correction_m: g.correctionM };
  }

  return Object.freeze({
    SPEC: SPEC,
    STATUSES: STATUSES,
    AIR_CAL_SENSOR_FAULT_MESSAGE: AIR_CAL_SENSOR_FAULT_MESSAGE,
    LEVEL_FAULT_LABEL: LEVEL_FAULT_LABEL,
    TEMPERATURE_FAULT_LABEL: TEMPERATURE_FAULT_LABEL,
    DEVICE_COMMANDS: DEVICE_COMMANDS,
    factoryDefaults: factoryDefaults,
    calibrationStatusOf: calibrationStatusOf,
    isSensorFaultStatus: isSensorFaultStatus,
    levelStatusFromVoltage: levelStatusFromVoltage,
    sensorDepthBelowGround: sensorDepthBelowGround,
    waterDepthFromVoltage: waterDepthFromVoltage,
    waterLevelBgl: waterLevelBgl,
    geometryOf: geometryOf,
    evaluateLevel: evaluateLevel,
    evaluateTemperature: evaluateTemperature,
    validateSiteDimensions: validateSiteDimensions,
    validateAirCalibration: validateAirCalibration,
    dimensionCommands: dimensionCommands,
    toDeviceConfig: toDeviceConfig
  });
});

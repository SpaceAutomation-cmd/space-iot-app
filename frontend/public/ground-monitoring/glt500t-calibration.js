/*
 * GLT500T submersible level sensor: specification, calibration maths, BGL and fault detection,
 * for the sandboxed Ground Monitoring dashboard (global `GLT500T`).
 *
 * Mirror of backend/src/services/glt500tCalibration.ts (the canonical implementation) and of
 * firmware/groundwater_glt500t/glt500t_calibration.h. backend/src/__tests__/groundCalibration.test.ts
 * runs this file next to the backend module on the same test vectors (constants, coefficients, faults,
 * report text) and compares the firmware constants, so a change must be made in all three.
 *
 *   factory:  H = ((V - 0.501) / (2.5 - 0.501)) * 60
 *   field:    H = ((V - V0) / (V1 - V0)) * H1      offsetV = V0 - 0.501, gainMPerV = H1 / (V1 - V0)
 *   BGL = installationDepthM - H                   (negative = water above ground level, not clamped)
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
    FACTORY_ZERO_V: 0.501,
    FACTORY_FULL_SCALE_V: 2.5,
    SUPPLY_MIN_V: 3.0,
    SUPPLY_MAX_V: 5.0,
    SUPPLY_TOLERANCE_V: 0.1,
    DEFAULT_INSTALLATION_DEPTH_M: 50,
    DEFAULT_CABLE_LENGTH_M: 50,
    MAX_INSTALLATION_DEPTH_M: 1000,
    MAX_CABLE_LENGTH_M: 1500,
    ELECTRICAL_MIN_V: 0.2,
    ELECTRICAL_MAX_V: 3.1,
    ADC_FULL_SCALE_V: 3.3,
    RAIL_MARGIN_V: 0.05,
    ZERO_DEVIATION_WARN_V: 0.05,
    DRY_NOISE_MARGIN_V: 0.02,
    MIN_SPAN_DELTA_V: 0.05,
    GAIN_TOLERANCE: 0.5,
    STABILITY_WINDOW_MS: 60000,
    STABILITY_MIN_SAMPLES: 5,
    UNSTABLE_STDDEV_V: 0.01,
    DISCONNECT_MIN_SAMPLES: 5,
    DISCONNECT_FLAT_STDDEV_V: 0.005,
    HISTORY_LIMIT: 20
  });
  var S = SPEC;
  var PROFILES = Object.freeze(['factory', 'field']);
  var STATUSES = Object.freeze(['VALID', 'REQUIRED', 'INVALID']);

  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function numOrNull(v) { return isNum(v) ? v : null; }
  function fmt(v, d) { return v.toFixed(d); }
  function signed(v, d) { return (v >= 0 ? '+' : '') + v.toFixed(d); }
  function inBand(v) { return v >= S.ELECTRICAL_MIN_V && v <= S.ELECTRICAL_MAX_V; }

  var FACTORY_GAIN_M_PER_V = S.SENSOR_RANGE_M / (S.FACTORY_FULL_SCALE_V - S.FACTORY_ZERO_V);

  function factoryDefaults() {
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
      notes: ''
    };
  }

  function zeroDeviation(actualZeroV) {
    var deviationV = actualZeroV - S.FACTORY_ZERO_V;
    var significant = Math.abs(deviationV) > S.ZERO_DEVIATION_WARN_V;
    return {
      deviationV: deviationV,
      significant: significant,
      message: significant
        ? 'Measured zero ' + fmt(actualZeroV, 3) + ' V does not match factory zero ' + fmt(S.FACTORY_ZERO_V, 3) + ' V (' + signed(deviationV, 3) + ' V offset). Verify the sensor is in open air at atmospheric pressure before accepting it as zero.'
        : 'Measured zero is within ±' + fmt(S.ZERO_DEVIATION_WARN_V, 2) + ' V of factory zero (' + signed(deviationV, 3) + ' V).'
    };
  }

  function validateCalibration(input, opts) {
    input = input || {};
    opts = opts || {};
    var errors = [];
    var warnings = [];
    function err(code, field, message) { errors.push({ code: code, field: field, message: message }); }

    var profile = input.activeProfile;
    if (profile !== 'factory' && profile !== 'field') err('PROFILE_INVALID', 'activeProfile', 'Active profile must be "factory" or "field".');

    if (input.sensorModel != null && input.sensorModel !== S.SENSOR_MODEL) err('SENSOR_MODEL_MISMATCH', 'sensorModel', 'Sensor model must be ' + S.SENSOR_MODEL + '.');
    var fixed = [['sensorRangeM', S.SENSOR_RANGE_M], ['factoryZeroV', S.FACTORY_ZERO_V], ['factoryFullScaleV', S.FACTORY_FULL_SCALE_V]];
    for (var i = 0; i < fixed.length; i++) {
      var f = fixed[i][0], val = fixed[i][1];
      if (input[f] != null && input[f] !== val) err('FACTORY_CONSTANT_CHANGED', f, f + ' is a factory constant (' + val + ') and cannot be changed.');
    }

    var depth = numOrNull(input.installationDepthM);
    var cable = numOrNull(input.cableLengthM);
    if (depth == null || depth <= 0 || depth > S.MAX_INSTALLATION_DEPTH_M) {
      err('DEPTH_INVALID', 'installationDepthM', 'Installation depth must be greater than 0 and at most ' + S.MAX_INSTALLATION_DEPTH_M + ' m.');
    }
    if (cable == null || cable <= 0 || cable > S.MAX_CABLE_LENGTH_M) {
      err('CABLE_INVALID', 'cableLengthM', 'Cable length must be greater than 0 and at most ' + S.MAX_CABLE_LENGTH_M + ' m.');
    } else if (depth != null && depth > 0 && cable < depth) {
      err('CABLE_SHORTER_THAN_DEPTH', 'cableLengthM', 'Cable length (' + fmt(cable, 2) + ' m) cannot be shorter than the installation depth (' + fmt(depth, 2) + ' m).');
    }

    var v0 = numOrNull(input.actualZeroV);
    var v1 = numOrNull(input.actualSpanV);
    var h1 = numOrNull(input.spanReferenceHeadM);
    var fieldGiven = profile === 'field' || input.actualZeroV != null || input.actualSpanV != null || input.spanReferenceHeadM != null;
    var fieldOk = false;
    if (fieldGiven) {
      var before = errors.length;
      if (v0 == null) err('ZERO_MISSING', 'actualZeroV', 'Actual zero voltage (V0) is required for field calibration.');
      else if (!inBand(v0)) err('ZERO_OUT_OF_BAND', 'actualZeroV', 'Actual zero voltage must be within ' + fmt(S.ELECTRICAL_MIN_V, 2) + '–' + fmt(S.ELECTRICAL_MAX_V, 2) + ' V.');
      if (v1 == null) err('SPAN_MISSING', 'actualSpanV', 'Actual span voltage (V1) is required for field calibration.');
      else if (!inBand(v1)) err('SPAN_OUT_OF_BAND', 'actualSpanV', 'Actual span voltage must be within ' + fmt(S.ELECTRICAL_MIN_V, 2) + '–' + fmt(S.ELECTRICAL_MAX_V, 2) + ' V.');
      if (h1 == null || h1 <= 0) err('HEAD_INVALID', 'spanReferenceHeadM', 'Known reference head H1 must be greater than 0 m.');
      else if (h1 > S.SENSOR_RANGE_M) err('HEAD_OUT_OF_RANGE', 'spanReferenceHeadM', 'Reference head H1 cannot exceed the sensor range (' + S.SENSOR_RANGE_M + ' m).');
      if (v0 != null && v1 != null) {
        if (v0 >= v1) err('ZERO_SPAN_REVERSED', 'actualSpanV', 'Zero and span are reversed: V0 must be lower than V1.');
        else if (v1 - v0 < S.MIN_SPAN_DELTA_V) err('SPAN_TOO_SMALL', 'actualSpanV', 'Span voltage must be at least ' + fmt(S.MIN_SPAN_DELTA_V, 2) + ' V above zero: apply the reference head before capturing V1.');
      }
      fieldOk = errors.length === before;
      if (v0 != null && inBand(v0)) {
        var dev = zeroDeviation(v0);
        if (dev.significant) {
          warnings.push({ code: 'ZERO_DEVIATION', field: 'actualZeroV', message: dev.message, value: dev.deviationV });
          if (opts.requireZeroDeviationAck && profile === 'field' && input.zeroDeviationAcknowledged !== true) {
            err('ZERO_DEVIATION_UNCONFIRMED', 'actualZeroV', 'The measured zero deviates from factory zero. Confirm that the sensor was in open air before saving.');
          }
        }
      }
      if (fieldOk && v0 != null && v1 != null && h1 != null) {
        var gain = h1 / (v1 - v0);
        if (Math.abs(gain - FACTORY_GAIN_M_PER_V) > FACTORY_GAIN_M_PER_V * S.GAIN_TOLERANCE) {
          warnings.push({ code: 'GAIN_DEVIATION', field: 'actualSpanV', value: gain, message: 'Field gain ' + fmt(gain, 3) + ' m/V differs from factory gain ' + fmt(FACTORY_GAIN_M_PER_V, 3) + ' m/V by more than ' + Math.round(S.GAIN_TOLERANCE * 100) + ' %. Check the reference head and span voltage.' });
        }
        var fullScaleV = v0 + S.SENSOR_RANGE_M / gain;
        if (fullScaleV > S.ELECTRICAL_MAX_V) {
          warnings.push({ code: 'FULL_SCALE_BEYOND_LIMIT', field: 'actualSpanV', value: fullScaleV, message: 'At full range (' + S.SENSOR_RANGE_M + ' m) this calibration predicts ' + fmt(fullScaleV, 3) + ' V, above the ' + fmt(S.ELECTRICAL_MAX_V, 2) + ' V electrical limit; deep readings will be reported as faults.' });
        }
        if (depth != null && depth > 0 && h1 > depth) {
          warnings.push({ code: 'REFERENCE_HEAD_EXCEEDS_DEPTH', field: 'spanReferenceHeadM', value: h1, message: 'Reference head ' + fmt(h1, 2) + ' m is greater than the installation depth ' + fmt(depth, 2) + ' m (bench calibration?).' });
        }
      }
    }

    var ok = errors.length === 0;
    var value = null;
    if (ok) {
      var field = profile === 'field';
      value = {
        sensorModel: S.SENSOR_MODEL,
        sensorRangeM: S.SENSOR_RANGE_M,
        factoryZeroV: S.FACTORY_ZERO_V,
        factoryFullScaleV: S.FACTORY_FULL_SCALE_V,
        activeProfile: profile,
        actualZeroV: fieldGiven ? v0 : null,
        actualSpanV: fieldGiven ? v1 : null,
        spanReferenceHeadM: fieldGiven ? h1 : null,
        installationDepthM: depth,
        cableLengthM: cable,
        calibrationOffsetV: field ? v0 - S.FACTORY_ZERO_V : 0,
        calibrationGain: field ? h1 / (v1 - v0) : FACTORY_GAIN_M_PER_V,
        calibrationStatus: 'VALID',
        lastCalibrationDate: typeof input.lastCalibrationDate === 'string' ? input.lastCalibrationDate : null,
        calibratedBy: typeof input.calibratedBy === 'string' ? input.calibratedBy : null,
        notes: typeof input.notes === 'string' ? input.notes.slice(0, 1000) : ''
      };
    }
    return { ok: ok, errors: errors, warnings: warnings, value: value };
  }

  function computeCoefficients(cal) {
    if (!cal || cal.calibrationStatus === 'INVALID') return null;
    if (cal.activeProfile === 'factory') {
      return { profile: 'factory', zeroV: S.FACTORY_ZERO_V, spanV: S.FACTORY_FULL_SCALE_V, spanHeadM: S.SENSOR_RANGE_M, gainMPerV: FACTORY_GAIN_M_PER_V, offsetV: 0 };
    }
    if (cal.activeProfile === 'field') {
      var v0 = numOrNull(cal.actualZeroV), v1 = numOrNull(cal.actualSpanV), h1 = numOrNull(cal.spanReferenceHeadM);
      if (v0 == null || v1 == null || h1 == null || h1 <= 0 || h1 > S.SENSOR_RANGE_M || v1 - v0 < S.MIN_SPAN_DELTA_V || !inBand(v0) || !inBand(v1)) return null;
      return { profile: 'field', zeroV: v0, spanV: v1, spanHeadM: h1, gainMPerV: h1 / (v1 - v0), offsetV: v0 - S.FACTORY_ZERO_V };
    }
    return null;
  }

  function headFromVoltage(voltageV, c) { return ((voltageV - c.zeroV) / (c.spanV - c.zeroV)) * c.spanHeadM; }
  function bglFromHead(installationDepthM, headM) { return installationDepthM - headM; }

  function recentSamples(samples, now) {
    return (samples || []).filter(function (s) { return s && isNum(s.v) && isNum(s.t) && now - s.t <= S.STABILITY_WINDOW_MS && s.t <= now; });
  }

  function windowStats(samples, now) {
    var vs = recentSamples(samples, now).map(function (s) { return s.v; });
    var n = vs.length;
    if (!n) return { n: 0, mean: null, stddev: null, values: vs };
    var mean = vs.reduce(function (a, b) { return a + b; }, 0) / n;
    var stddev = Math.sqrt(vs.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0) / n);
    return { n: n, mean: mean, stddev: stddev, values: vs };
  }

  function captureStable(samples, now) {
    var st = windowStats(samples, now);
    if (st.n < S.STABILITY_MIN_SAMPLES) return { ok: false, reason: 'NOT_ENOUGH_SAMPLES', n: st.n, meanV: st.mean, stddevV: st.stddev };
    if (st.stddev > S.UNSTABLE_STDDEV_V) return { ok: false, reason: 'UNSTABLE', n: st.n, meanV: st.mean, stddevV: st.stddev };
    if (!inBand(st.mean)) return { ok: false, reason: 'OUT_OF_BAND', n: st.n, meanV: st.mean, stddevV: st.stddev };
    return { ok: true, reason: null, n: st.n, meanV: st.mean, stddevV: st.stddev };
  }

  function atRail(v) {
    if (v <= S.RAIL_MARGIN_V) return 'low';
    if (v >= S.ADC_FULL_SCALE_V - S.RAIL_MARGIN_V) return 'high';
    return null;
  }

  function checkSupply(supplyV) {
    if (!isNum(supplyV)) return { ok: false, code: 'SUPPLY_UNKNOWN', message: 'Supply voltage not measured.' };
    var ok = supplyV >= S.SUPPLY_MIN_V - S.SUPPLY_TOLERANCE_V && supplyV <= S.SUPPLY_MAX_V + S.SUPPLY_TOLERANCE_V;
    return {
      ok: ok,
      code: ok ? 'SUPPLY_OK' : 'SUPPLY_OUT_OF_RANGE',
      message: ok
        ? 'Supply ' + fmt(supplyV, 2) + ' V DC is within ' + fmt(S.SUPPLY_MIN_V, 0) + '–' + fmt(S.SUPPLY_MAX_V, 0) + ' V DC.'
        : 'Supply ' + fmt(supplyV, 2) + ' V DC is outside ' + fmt(S.SUPPLY_MIN_V, 0) + '–' + fmt(S.SUPPLY_MAX_V, 0) + ' V DC.'
    };
  }

  var FAULT_LABELS = Object.freeze({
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
    BELOW_ZERO_UNVERIFIED: 'Below calibrated zero (calibration not verified)'
  });

  function evaluateReading(input) {
    var cal = input.calibration;
    var faults = [];
    var warnings = [];
    function fault(code) { faults.push({ code: code, field: null, message: FAULT_LABELS[code] }); }
    function result(indicator, health, headM, bglM) {
      return {
        valid: indicator === 'GREEN' || indicator === 'YELLOW',
        indicator: indicator,
        health: health,
        headM: headM,
        bglM: bglM,
        aboveGround: bglM != null && bglM < 0,
        faults: faults,
        warnings: warnings,
        coefficients: computeCoefficients(cal)
      };
    }

    if (input.online === false) { fault('SENSOR_OFFLINE'); return result('GRAY', 'OFFLINE', null, null); }
    var v = input.voltageV;
    if (!isNum(v)) { fault('NO_DATA'); return result('GRAY', 'NO_DATA', null, null); }

    var c = computeCoefficients(cal);
    if (!c) {
      var reversed = !!(cal && cal.activeProfile === 'field' && isNum(cal.actualZeroV) && isNum(cal.actualSpanV) && cal.actualZeroV >= cal.actualSpanV);
      fault(reversed ? 'ZERO_SPAN_REVERSED' : 'INVALID_CALIBRATION');
      return result('RED', 'FAULT', null, null);
    }

    var recent = recentSamples(input.samples, input.now);
    var tail = recent.slice(-S.DISCONNECT_MIN_SAMPLES);
    var rail = atRail(v);
    var sustainedRail = rail != null && tail.length >= S.DISCONNECT_MIN_SAMPLES && tail.every(function (s) { return atRail(s.v) === rail; })
      && windowStats(tail, input.now).stddev <= S.DISCONNECT_FLAT_STDDEV_V;
    if (sustainedRail) fault('SENSOR_DISCONNECTED');
    else if (v < S.ELECTRICAL_MIN_V) fault('ADC_BELOW_LIMIT');
    else if (v > S.ELECTRICAL_MAX_V) fault('ADC_ABOVE_LIMIT');

    var st = windowStats(recent, input.now);
    if (!sustainedRail && st.n >= S.STABILITY_MIN_SAMPLES && st.stddev > S.UNSTABLE_STDDEV_V) fault('OUTPUT_UNSTABLE');

    var headM = null;
    var bglM = null;
    var electrical = faults.some(function (f) { return f.code === 'SENSOR_DISCONNECTED' || f.code === 'ADC_BELOW_LIMIT' || f.code === 'ADC_ABOVE_LIMIT'; });
    if (!electrical) {
      var h = headFromVoltage(v, c);
      if (h > S.SENSOR_RANGE_M) fault('OUT_OF_RANGE_PRESSURE');
      else if (v < c.zeroV - S.DRY_NOISE_MARGIN_V) fault(cal && cal.calibrationStatus === 'VALID' ? 'HYDROSTATIC_CONTACT_LOSS' : 'BELOW_ZERO_UNVERIFIED');
      else {
        headM = h < 0 ? 0 : h;
        if (h < 0) warnings.push({ code: 'AT_ZERO_WITHIN_NOISE', field: null, value: h, message: 'At the calibrated zero (within the noise margin): sensor just submerged or water at the sensor.' });
        var depth = cal && isNum(cal.installationDepthM) ? cal.installationDepthM : S.DEFAULT_INSTALLATION_DEPTH_M;
        bglM = bglFromHead(depth, headM);
        if (bglM < 0) warnings.push({ code: 'WATER_ABOVE_GROUND', field: null, value: bglM, message: 'Water head ' + fmt(headM, 2) + ' m exceeds the installation depth ' + fmt(depth, 2) + ' m: water is ' + fmt(-bglM, 2) + ' m above ground level (artesian / flooded) or the depth is wrong.' });
      }
    }

    if (faults.length) return result('RED', 'FAULT', null, null);
    if (cal && cal.calibrationStatus === 'VALID') return result('GREEN', 'OK', headM, bglM);
    return result('YELLOW', 'CALIBRATION_REQUIRED', headM, bglM);
  }

  function formatBgl(reading) {
    return reading.valid && reading.bglM != null ? fmt(reading.bglM, 2) + ' m BGL' : 'INVALID';
  }

  function reportSide(c) {
    if (!c) return null;
    function v(k) { return c[k] == null ? null : c[k]; }
    return {
      activeProfile: v('activeProfile'),
      actualZeroV: v('actualZeroV'),
      actualSpanV: v('actualSpanV'),
      spanReferenceHeadM: v('spanReferenceHeadM'),
      installationDepthM: v('installationDepthM'),
      cableLengthM: v('cableLengthM'),
      calibrationOffsetV: v('calibrationOffsetV'),
      calibrationGain: v('calibrationGain'),
      calibrationStatus: v('calibrationStatus'),
      lastCalibrationDate: v('lastCalibrationDate')
    };
  }

  function buildCalibrationReport(args) {
    var after = args.after;
    var zero = after && after.activeProfile === 'field' && isNum(after.actualZeroV) ? zeroDeviation(after.actualZeroV) : null;
    return {
      title: S.SENSOR_MODEL + ' SENSOR CALIBRATION REPORT',
      sensorModel: S.SENSOR_MODEL,
      sensorRangeM: S.SENSOR_RANGE_M,
      factoryZeroV: S.FACTORY_ZERO_V,
      factoryFullScaleV: S.FACTORY_FULL_SCALE_V,
      siteKey: args.siteKey,
      action: args.action == null ? 'save' : args.action,
      date: args.at,
      calibratedBy: args.by,
      before: reportSide(args.before),
      after: reportSide(after),
      status: after && after.calibrationStatus != null ? after.calibrationStatus : null,
      zeroDeviationV: zero ? zero.deviationV : null,
      deviationNote: zero ? zero.message : 'Factory profile: factory zero and span are used.'
    };
  }

  function cell(v, d, unit) { return isNum(v) ? fmt(v, d) + ' ' + unit : '—'; }
  function pad(s, n) { return s.length >= n ? s : s + new Array(n - s.length + 1).join(' '); }

  function formatCalibrationReport(r) {
    var rows = [
      ['Active profile', function (c) { return String(c.activeProfile == null ? '—' : c.activeProfile); }],
      ['Actual zero V0', function (c) { return cell(c.actualZeroV, 3, 'V'); }],
      ['Actual span V1', function (c) { return cell(c.actualSpanV, 3, 'V'); }],
      ['Reference head H1', function (c) { return cell(c.spanReferenceHeadM, 2, 'm'); }],
      ['Installation depth', function (c) { return cell(c.installationDepthM, 2, 'm'); }],
      ['Cable length', function (c) { return cell(c.cableLengthM, 2, 'm'); }],
      ['Calibration offset', function (c) { return isNum(c.calibrationOffsetV) ? signed(c.calibrationOffsetV, 3) + ' V' : '—'; }],
      ['Calibration gain', function (c) { return cell(c.calibrationGain, 4, 'm/V'); }],
      ['Calibration status', function (c) { return String(c.calibrationStatus == null ? '—' : c.calibrationStatus); }]
    ];
    var lines = [
      r.title,
      'Site: ' + r.siteKey,
      'Date: ' + r.date,
      'Calibrated by: ' + (r.calibratedBy == null ? '—' : r.calibratedBy),
      'Action: ' + r.action,
      'Sensor: ' + r.sensorModel + ' 0–' + r.sensorRangeM + ' mH2O, factory ' + fmt(r.factoryZeroV, 3) + '–' + fmt(r.factoryFullScaleV, 3) + ' V',
      '',
      pad('Parameter', 22) + pad('Before', 18) + 'After'
    ];
    rows.forEach(function (row) {
      lines.push(pad(row[0], 22) + pad(r.before ? row[1](r.before) : '—', 18) + (r.after ? row[1](r.after) : '—'));
    });
    lines.push('', 'Deviation note: ' + r.deviationNote);
    return lines.join('\n');
  }

  function toDeviceConfig(cal) {
    return {
      model: S.SENSOR_MODEL,
      profile: cal.activeProfile === 'field' ? 'field' : 'factory',
      v0: numOrNull(cal.actualZeroV),
      v1: numOrNull(cal.actualSpanV),
      h1: numOrNull(cal.spanReferenceHeadM),
      depth: numOrNull(cal.installationDepthM),
      range: S.SENSOR_RANGE_M
    };
  }

  function fromDeviceConfig(json) {
    if (!json || typeof json !== 'object') return null;
    if (json.model !== S.SENSOR_MODEL || json.range !== S.SENSOR_RANGE_M) return null;
    return {
      activeProfile: json.profile,
      actualZeroV: numOrNull(json.v0),
      actualSpanV: numOrNull(json.v1),
      spanReferenceHeadM: numOrNull(json.h1),
      installationDepthM: numOrNull(json.depth)
    };
  }

  return Object.freeze({
    SPEC: SPEC,
    PROFILES: PROFILES,
    STATUSES: STATUSES,
    FACTORY_GAIN_M_PER_V: FACTORY_GAIN_M_PER_V,
    FAULT_LABELS: FAULT_LABELS,
    factoryDefaults: factoryDefaults,
    zeroDeviation: zeroDeviation,
    validateCalibration: validateCalibration,
    computeCoefficients: computeCoefficients,
    headFromVoltage: headFromVoltage,
    bglFromHead: bglFromHead,
    windowStats: windowStats,
    captureStable: captureStable,
    checkSupply: checkSupply,
    evaluateReading: evaluateReading,
    formatBgl: formatBgl,
    buildCalibrationReport: buildCalibrationReport,
    formatCalibrationReport: formatCalibrationReport,
    toDeviceConfig: toDeviceConfig,
    fromDeviceConfig: fromDeviceConfig
  });
});

// GLT500T field calibration in SCADA › Ground Monitoring (simplified field workflow):
//  - the formula, shared by the backend, the dashboard module (public/ground-monitoring/glt500t-calibration.js)
//    and the firmware: head = ((V − airZero) / 2.0 V × 60 m) × 1000 / density, DTW = wire − head,
//    BGL = DTW − casing + correction; and the field status banners on the Live card;
//  - the 30-second Air Calibration (AIR_CAL=START, with the dashboard fallback for older firmware), the
//    Advanced "Match to Dip Meter" and "Water Density" actions;
//  - the dashboard (public/ground-monitoring/index.html, run in a vm with the real module): two primary cards
//    (Water Level m BGL, Water Temperature °C) with fault states, the well schematic, the collapsible Sensor
//    Diagnostics strip, and the Site Calibration tab (Step 1 Air Calibration, Step 2 Site Dimensions &
//    Correction, Reset to Factory), each saved through the app and sent to the controller with ACK feedback;
//  - the postMessage channel: the dashboard talks only to its parent window, pins the app origin and never
//    holds a token; the wrapper (lib/groundCalibrationBridge.ts) schema-checks every message and calls the
//    API with apiFetch;
//  - sandbox integrity: still no allow-same-origin.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import './helpers/tsResolve.mjs';
import { loadDashboard, fakeParent, dashboardHtml, inlineScript, gltModuleSource, connectApp, PREFIX } from './helpers/groundMonitoringPage.mjs';

const CH = 'spaceiot.gm.calibration';
const SITE = `${PREFIX}/bw3`;
const APP = 'https://iot.spaceautotech.com';
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

/** The dashboard's calibration module on its own (UMD → global GLT500T). */
function gltModule() {
  const ctx = vm.createContext({});
  vm.runInContext(gltModuleSource(), ctx);
  return ctx.GLT500T;
}
const GLT = gltModule();

const FACTORY = () => JSON.parse(JSON.stringify(GLT.factoryDefaults()));
/** A site after Air Calibration (air zero 0.500 V) and Step 2: wire 52 m, casing 0.60 m, correction +0.15 m. */
const SITE_CAL = (o = {}) => ({
  ...FACTORY(), airZeroVoltageV: 0.5, airCalibratedAt: '2026-12-13T10:00:00.000Z', wireLengthM: 52, casingHeightM: 0.6, correctionM: 0.15,
  calibrationStatus: 'VALID', lastCalibrationDate: '2026-12-13T10:05:00.000Z', calibratedBy: 'Eng', ...o,
});

const parents = new WeakMap();
async function inApp({ calibration, persisted = false, canEdit = true, canCommand = true } = {}) {
  const parent = fakeParent(APP);
  const page = loadDashboard({ parent });
  await connectApp(page, parent, { canEdit, canCommand, calibration, persisted, snapshot: { status: 'online' } });
  parents.set(page, parent);
  return { page, parent };
}
const reading = (o = {}) => ({
  level_voltage_v: 1.5, level_status: 'ok', temperature_c: 24.3, temperature_voltage_v: 0.743, temperature_status: 'ok',
  water_level_bgl_m: 20, signal_csq: 20, uptime_s: 100, ...o,
});
function telemetry(page, o = {}, { gapMs = 2000 } = {}) {
  parents.get(page).live(page, 'telemetry', { siteTopic: SITE, retained: false, telemetry: reading(o) });
  page.advance(gapMs);
}
const type = (page, id, value) => { page.$(id).value = String(value); page.$(id).dispatch('input'); };
const respond = (parent, page, req, data, { ok = true, status = ok ? 200 : 400 } = {}) => {
  parent.answered.add(req.message.requestId);
  parent.reply(page, { channel: CH, v: 1, type: 'response', requestId: req.message.requestId, action: req.message.action, ok, status, data });
};

// ─── Formula (dashboard module) ──────────────────────────────────────────────

describe('GLT500T field formula (glt500t-calibration.js)', () => {
  const level = (v, cal, status = 'ok') => GLT.evaluateLevel({ levelVoltageV: v, levelStatus: status, calibration: cal });

  test('spec: 0.5–2.5 V span 2.0 V over 60 m; factory air zero 0.500 V, casing 0, correction 0', () => {
    assert.equal(GLT.SPEC.SPAN_V, 2);
    assert.equal(GLT.SPEC.SENSOR_RANGE_M, 60);
    assert.equal(GLT.SPEC.FACTORY_ZERO_V, 0.5);
    const f = GLT.factoryDefaults();
    assert.equal(f.airZeroVoltageV, 0.5);
    assert.equal(f.casingHeightM, 0);
    assert.equal(f.correctionM, 0);
    assert.equal(f.calibrationStatus, 'REQUIRED');
  });

  test('exact BGL with a non-zero casing and a positive correction: (52 − 0.6) − 30 + 0.15 = 21.55 m', () => {
    const r = level(1.5, SITE_CAL());
    assert.equal(r.state, 'ok');
    assert.equal(r.sensorDepthM, 51.4);
    assert.ok(Math.abs(r.waterDepthM - 30) < 1e-9);
    assert.ok(Math.abs(r.waterLevelBglM - 21.55) < 1e-9);
  });

  test('negative correction subtracts: (52 − 0.6) − 30 − 0.20 = 21.20 m', () => {
    const r = level(1.5, SITE_CAL({ correctionM: -0.2 }));
    assert.ok(Math.abs(r.waterLevelBglM - 21.2) < 1e-9);
  });

  test('air zero 0.81 V: 0.81 V reads 0.00 m of water (sensor depth + correction); the head is not clamped', () => {
    const cal = SITE_CAL({ airZeroVoltageV: 0.81, correctionM: 0 });
    const r = level(0.81, cal);
    assert.equal(r.waterDepthM, 0);
    assert.ok(Math.abs(r.waterLevelBglM - 51.4) < 1e-9);
    assert.equal(r.fieldStatus, 'not_submerged');
    const below = level(0.8, cal);
    assert.ok(Math.abs(below.headM + 0.3) < 1e-9, 'below the air zero the head is negative');
    assert.equal(below.fieldStatus, 'below_air_zero');
    assert.equal(below.waterLevelBglM, null, 'and no level is shown');
    assert.equal(below.message, 'Reading is lower than air calibration — redo Step 1 (Air Calibration)');
  });

  test('water density scales the head (× 1000 / density); DTW and raw BGL', () => {
    const r = level(1.5, SITE_CAL({ waterDensityKgM3: 1250 }));
    assert.ok(Math.abs(r.headM - 24) < 1e-9);
    assert.ok(Math.abs(r.dtwM - 28) < 1e-9);
    assert.ok(Math.abs(r.bglRawM - 27.4) < 1e-9);
    assert.ok(Math.abs(r.waterLevelBglM - 27.55) < 1e-9);
    assert.equal(GLT.factoryDefaults().waterDensityKgM3, 1000);
    assert.equal(GLT.validateSiteDimensions({ wireLengthM: 52, waterDensityKgM3: 899 }).ok, false);
    assert.equal(GLT.validateSiteDimensions({ wireLengthM: 52, waterDensityKgM3: 1301 }).ok, false);
  });

  test('field status: one banner per condition, first match wins', () => {
    const cal = SITE_CAL();
    const fs = (v, status = 'ok', c = cal) => { const r = level(v, c, status); return [r.fieldStatus, r.severity, r.valid]; };
    assert.deepEqual(fs(1.5, 'adc_error'), ['adc_error', 'bad', false]);
    assert.deepEqual(fs(0.2), ['out_of_range', 'bad', false]);
    assert.deepEqual(fs(1.5, 'over_range'), ['out_of_range', 'bad', false]);
    assert.deepEqual(fs(0.44), ['below_air_zero', 'bad', false]);
    assert.deepEqual(fs(0.5005), ['not_submerged', 'warn', true]);
    assert.deepEqual(fs(2.5, 'ok', SITE_CAL({ wireLengthM: 50, casingHeightM: 0 })), ['check_cable_length', 'bad', true], '60 m of water on a 50 m cable');
    assert.deepEqual(fs(1.5), ['ok', 'good', true]);
    assert.deepEqual(fs(1.5, 'ok', SITE_CAL({ airCalibratedAt: null })), ['air_cal_required', 'warn', true]);
    assert.equal(GLT.FIELD_STATUS.adc_error.message, 'Sensor ADC (ADS1115) not found — check wiring & power');
    assert.equal(GLT.FIELD_STATUS.ok.message, 'Reading is valid');
  });

  test('30-second open-air check: average 0.70–0.88 V, spread ≤ 3 mV, enough samples, no fault', () => {
    const ok = GLT.checkAirWindow([0.8101, 0.8112, 0.8095, 0.8104, 0.8108], 5);
    assert.equal(ok.ok, true);
    assert.equal(ok.averageV, 0.8104);
    assert.equal(ok.spreadV, 0.0017);
    assert.equal(GLT.checkAirWindow([0.81, 0.81, 0.81, 0.81], 5).reason, 'insufficient_samples');
    assert.equal(GLT.checkAirWindow([1, 1, 1, 1, 1], 5).reason, 'out_of_air_window');
    assert.equal(GLT.checkAirWindow([0.80, 0.81, 0.80, 0.81, 0.80], 5).reason, 'not_steady');
    assert.equal(GLT.checkAirWindow([0.81, null, 0.81, 0.81, 0.81], 5).reason, 'sensor_fault');
    assert.equal(GLT.checkAirWindow([0.81, 0.2, 0.81, 0.81, 0.81], 5).reason, 'sensor_fault');
  });

  test('Match to Dip Meter: correction = dip − raw BGL, at most ±2 m, only with the probe under water', () => {
    const r = level(1.5, SITE_CAL());
    const m = GLT.dipMeterCorrection({ dipMeterBglM: 22.1, reading: r });
    assert.equal(m.ok, true);
    assert.equal(m.correctionM, 0.7);
    const far = GLT.dipMeterCorrection({ dipMeterBglM: 24, reading: r });
    assert.equal(far.ok, false);
    assert.equal(far.errors[0].message, 'Difference exceeds ±2.00 m — check Wire Length, Casing Height, and Air Calibration first');
    assert.equal(GLT.dipMeterCorrection({ dipMeterBglM: 21, reading: level(0.2, SITE_CAL()) }).errors[0].code, 'SENSOR_FAULT');
    assert.equal(GLT.dipMeterCorrection({ dipMeterBglM: 51, reading: level(0.5005, SITE_CAL()) }).errors[0].code, 'NOT_SUBMERGED');
    assert.equal(GLT.dipMeterCorrection({ dipMeterBglM: NaN, reading: r }).errors[0].code, 'DIP_INVALID');
  });

  test('under_range / over_range (status or voltage) is a fault: no water level, "Sensor Disconnected / Out of Range"', () => {
    for (const [v, status] of [[0.2, 'under_range'], [2.8, 'over_range'], [1.5, 'over_range'], [0.2, 'ok'], [2.7, 'ok']]) {
      const r = level(v, SITE_CAL(), status);
      assert.equal(r.state, 'fault', `${v} V ${status}`);
      assert.equal(r.valid, false);
      assert.equal(r.waterLevelBglM, null);
      assert.equal(r.waterDepthM, null);
      assert.equal(r.faultLabel, 'Sensor Disconnected / Out of Range');
    }
    const t = GLT.evaluateTemperature({ temperatureC: 85, temperatureStatus: 'fault' });
    assert.equal(t.state, 'fault');
    assert.equal(t.valueC, null);
    assert.equal(t.faultLabel, 'Sensor Disconnected / Fault');
  });

  test('Air Calibration is blocked on a sensor fault; site dimensions are validated', () => {
    const bad = GLT.validateAirCalibration({ airZeroVoltageV: 0.2, levelStatus: 'under_range' });
    assert.equal(bad.ok, false);
    assert.equal(bad.errors[0].message, 'Connect sensor in open air before running Air Calibration.');
    assert.equal(GLT.validateAirCalibration({ airZeroVoltageV: 2.9, levelStatus: 'ok' }).ok, false);
    const good = GLT.validateAirCalibration({ airZeroVoltageV: 0.81044, levelStatus: 'ok' });
    assert.equal(good.ok, true);
    assert.equal(good.value, 0.8104, 'air zero kept to 0.1 mV');
    assert.equal(GLT.validateSiteDimensions({ wireLengthM: 5, casingHeightM: 5, correctionM: 0 }).ok, false, 'casing must be below the wire length');
    assert.equal(GLT.validateSiteDimensions({ wireLengthM: null, casingHeightM: 0, correctionM: 0 }).ok, false);
    assert.deepEqual(JSON.parse(JSON.stringify(GLT.validateSiteDimensions({ wireLengthM: 52.0004, casingHeightM: 0.6, correctionM: -0.2 }).value)), { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2, waterDensityKgM3: 1000, notes: '' });
  });
});

// ─── Markup ──────────────────────────────────────────────────────────────────

describe('simplified dashboard markup', () => {
  const html = dashboardHtml();
  const script = inlineScript(html);

  test('Live tab: two primary cards, the well schematic and a collapsed Sensor Diagnostics strip', () => {
    assert.match(html, /Water Level \(m BGL\)/);
    assert.match(html, /Water Temperature \(°C\)/);
    for (const id of ['kBgl', 'kBglFault', 'kFieldStatus', 'kTemp', 'kTempFault', 'wellCasing', 'wellWire', 'wellBglArrow', 'wellSensor']) assert.match(html, new RegExp(`id="${id}"`), id);
    const details = html.match(/<details[^>]*id="diag"[^>]*>/);
    assert.ok(details, 'diagnostics is a <details> element');
    assert.doesNotMatch(details[0], /\sopen/, 'collapsed by default');
    assert.match(html, /<summary><b>Sensor Diagnostics<\/b>/);
    for (const id of ['dDtw', 'dHead', 'dLevelV', 'dAirZero', 'dDiffMv', 'dNoise', 'dTempV', 'dCsq']) assert.match(html, new RegExp(`<td id="${id}">`), id);
    for (const label of ['Water depth from casing top (DTW)', 'Water above probe (Head)', 'Pressure signal (ADS1115)', 'Saved Air Zero signal',
      'Signal difference (Vp − Vair)', 'Reading noise', 'Temperature signal', 'Signal CSQ']) assert.match(html, new RegExp(`<th scope="row">${label.replace(/[()]/g, '\\$&')}</th>`), label);
    // Colours of the schematic: casing green, wire yellow, BGL arrow orange.
    assert.match(html, /id="wellCasing"[^>]*fill="#16a34a"/);
    assert.match(html, /id="wellWire"[^>]*stroke="#facc15"/);
    assert.match(html, /id="wellBglArrow"[^>]*stroke="#f97316"/);
  });

  test('Site Calibration: Step 1 Air Calibration, Step 2 three inputs, Reset to Factory; the old wizard is gone', () => {
    const steps = [...html.matchAll(/<h3>Step (\d) — ([^<]+)<\/h3>/g)].map((m) => [Number(m[1]), m[2]]);
    assert.deepEqual(steps, [[1, 'Air Calibration'], [2, 'Site Dimensions &amp; Correction']]);
    assert.match(html, /<label for="calWire"><i class="dot yellow"><\/i>Total Wire Length \(m\)/);
    assert.match(html, /<label for="calCasing"><i class="dot green"><\/i>Casing Height Above Ground \(m\)/);
    assert.match(html, /<label for="calCorr"><i class="dot orange"><\/i>Correction Factor \(m\)/);
    assert.match(html, /id="calCorr"[^>]*min="-60"/, 'the correction is signed');
    assert.match(html, />Run Air Calibration</);
    assert.match(html, />Save &amp; Send to Controller</);
    assert.match(html, /<button id="calReset" class="subtle">Reset to Factory<\/button>/);
    assert.equal((html.match(/<input id="cal/g) || []).length, 5, 'three dimensions + dip meter + density');
    const adv = html.match(/<details[^>]*id="calAdvanced"[^>]*>\s*<summary><b>([^<]+)<\/b>/);
    assert.ok(adv, 'Advanced is a <details> at the bottom of the Site Calibration tab');
    assert.equal(adv[1], 'Advanced (Dip Meter Match &amp; Water Density)');
    assert.doesNotMatch(adv[0], /\sopen/, 'collapsed by default');
    assert.match(html, /<label for="calDip">Dip meter reading \(m BGL\)<\/label>/);
    assert.match(html, /<button id="calDipMatch" class="primary">Match<\/button>/);
    assert.match(html, /<label for="calDensity">Water Density \(kg\/m³\)<\/label><input id="calDensity"[^>]*min="900" max="1300"/);
    assert.match(html, /<button id="calDensitySave" class="primary">Save Density<\/button>/);
    assert.ok(html.indexOf('id="calAdvanced"') > html.indexOf('id="calStep2"'));
    assert.doesNotMatch(html, /id="(gltWz\w*|gltp\w+|wireSend|corrSend|calTabGlt|gltW\d\w*)"/);
    assert.doesNotMatch(html, /Span Voltage|two-point|reference hydrostatic/i);
  });

  test('the page has no hard-coded formula: the maths comes from glt500t-calibration.js', () => {
    assert.doesNotMatch(script, /\/\s*2(?:\.0)?\s*\)?\s*\*\s*60|\*\s*60\s*\/\s*2|\/\s*1\.999/);
    for (const fn of ['evaluateLevel', 'evaluateTemperature', 'validateAirCalibration', 'validateSiteDimensions', 'dimensionCommands', 'geometryOf', 'checkAirWindow', 'dipMeterCorrection']) {
      assert.match(script, new RegExp(`GLT\\.${fn}\\(`), fn);
    }
    assert.doesNotMatch(script, /fetch\(|WebSocket|localStorage|Authorization|Bearer|password/i);
  });
});

// ─── Live tab ────────────────────────────────────────────────────────────────

describe('Live tab: water level and temperature', () => {
  test('saved site calibration: BGL from the live voltage with the shared formula; temperature in °C', async () => {
    const { page } = await inApp({ calibration: SITE_CAL(), persisted: true });
    telemetry(page, { level_voltage_v: 1.5, water_level_bgl_m: 99 });
    assert.equal(page.$('kBgl').textContent, '21.55 m');
    assert.equal(page.$('kBglFault').classList.contains('hidden'), true);
    assert.equal(page.$('kBglCal').textContent, 'Air calibrated');
    assert.match(page.$('kBglSub').textContent, /saved site calibration/);
    assert.equal(page.$('kTemp').textContent, '24.3 °C');
    assert.equal(page.$('kTempFault').classList.contains('hidden'), true);
    assert.equal(page.$('wellBglLabel').textContent, '21.55 m BGL');
    assert.equal(page.$('wellCasingLabel').textContent, 'Casing 0.60 m');
    assert.equal(page.$('wellWireLabel').textContent, 'Wire 52.00 m');
    assert.equal(page.$('wellSensorLabel').textContent, 'Sensor 51.40 m BGL');
    assert.ok(Number(page.$('wellCasing').getAttribute('height')) > 0, 'casing drawn above ground');
  });

  test('no saved calibration: the controller-reported level is shown', async () => {
    const { page } = await inApp();
    telemetry(page, { water_level_bgl_m: 18.25 });
    assert.equal(page.$('kBgl').textContent, '18.25 m');
    assert.equal(page.$('kBglCal').textContent, 'Not calibrated in SCADA');
    assert.match(page.$('kBglSub').textContent, /Reported by the controller/);
  });

  test('level fault: "—" and the Sensor Disconnected / Out of Range badge, never a number', async () => {
    for (const o of [{ level_status: 'under_range', level_voltage_v: 0.21 }, { level_status: 'over_range', level_voltage_v: 2.75 }, { level_status: 'ok', level_voltage_v: 2.9 }]) {
      const { page } = await inApp({ calibration: SITE_CAL(), persisted: true });
      telemetry(page, o);
      assert.equal(page.$('kBgl').textContent, '—', JSON.stringify(o));
      assert.equal(page.$('kBglFault').classList.contains('hidden'), false);
      assert.equal(page.$('kBglFault').textContent, 'Sensor Disconnected / Out of Range');
      assert.equal(page.$('kpiBgl').classList.contains('faulted'), true);
      assert.equal(page.$('wellBglLabel').textContent, '—');
      assert.match(page.$('alarmList').innerHTML, /Level sensor: Sensor Disconnected \/ Out of Range/);
    }
  });

  test('temperature fault: "—" and the Sensor Disconnected / Fault badge', async () => {
    const { page } = await inApp({ calibration: SITE_CAL(), persisted: true });
    telemetry(page, { temperature_status: 'fault', temperature_c: -127 });
    assert.equal(page.$('kTemp').textContent, '—');
    assert.equal(page.$('kTempFault').classList.contains('hidden'), false);
    assert.equal(page.$('kTempFault').textContent, 'Sensor Disconnected / Fault');
    assert.equal(page.$('kBgl').textContent, '21.55 m', 'the level card is unaffected');
  });

  test('Sensor Diagnostics table: DTW, head, signals, signal difference, noise, CSQ', async () => {
    const { page } = await inApp({ calibration: SITE_CAL({ airZeroVoltageV: 0.812 }), persisted: true });
    telemetry(page, { level_voltage_v: 1.5, temperature_voltage_v: 0.743, signal_csq: 20, air_zero_v: 0.812, noise_mv: 0.42 });
    assert.equal(page.$('dDtw').textContent, '31.360 m');
    assert.equal(page.$('dHead').textContent, '20.640 m');
    assert.equal(page.$('dLevelV').textContent, '1.5000 V');
    assert.equal(page.$('dAirZero').textContent, '0.8120 V saved · controller 0.8120 V');
    assert.equal(page.$('dDiffMv').textContent, '688.0 mV');
    assert.equal(page.$('dNoise').textContent, '± 0.42 mV');
    assert.equal(page.$('dTempV').textContent, '0.743 V');
    assert.equal(page.$('dCsq').textContent, '20 (-73 dBm)');
    assert.equal(page.$('dFieldStatus').textContent, 'ok');
    assert.match(page.$('diagSummary').textContent, /Level 1\.5000 V · Temp 0\.743 V · CSQ 20 · Air zero 0\.8120 V/);
  });

  test('field status banner on the Water Level card: good / warn / bad', async () => {
    const { page } = await inApp({ calibration: SITE_CAL(), persisted: true });
    const banner = () => [page.$('kFieldStatus').className, page.$('kFieldStatus').textContent];
    telemetry(page, { level_voltage_v: 1.5 });
    assert.deepEqual(banner(), ['field-status good', 'Reading is valid']);
    telemetry(page, { level_voltage_v: 0.5005 });
    assert.deepEqual(banner(), ['field-status warn', 'Probe is not under water yet (or still in air)']);
    assert.equal(page.$('kBgl').textContent, '51.53 m');
    telemetry(page, { level_voltage_v: 2.4 });
    assert.deepEqual(banner(), ['field-status bad', 'Check cable length: water above probe exceeds cable length']);
    assert.match(page.$('alarmList').innerHTML, /Check cable length/);
    // Hiding states: the red fault badge carries the message and no level is shown.
    for (const [o, msg] of [[{ level_status: 'adc_error', level_voltage_v: undefined }, 'Sensor ADC (ADS1115) not found — check wiring & power'],
      [{ level_voltage_v: 0.3 }, 'Sensor Disconnected / Out of Range'], [{ level_voltage_v: 0.44 }, 'Reading is lower than air calibration — redo Step 1 (Air Calibration)']]) {
      telemetry(page, o);
      assert.equal(page.$('kBgl').textContent, '—', msg);
      assert.equal(page.$('kBglFault').classList.contains('hidden'), false);
      assert.equal(page.$('kBglFault').textContent, msg);
      assert.equal(page.$('kFieldStatus').classList.contains('hidden'), true);
    }
    assert.match(page.$('kBglSub').textContent, /Head -1\.80 m/);
  });
});

// ─── Site Calibration tab ────────────────────────────────────────────────────

describe('Site Calibration — Step 1 Air Calibration (30 seconds)', () => {
  const SAVED = (v) => ({ siteKey: SITE, persisted: true, canEdit: true, history: [], calibration: { ...FACTORY(), airZeroVoltageV: v, airCalibratedAt: '2026-12-15T09:00:00.000Z', calibrationStatus: 'VALID' } });
  /** Clicks Run Air Calibration; the app accepts AIR_CAL=START with commandId c-start. */
  async function start(page, parent) {
    page.$('calAirRun').click();
    await flush();
    const cmd = parent.pendingRequest('command');
    assert.deepEqual(cmd.message.command, { key: 'AIR_CAL', value: 'START' });
    respond(parent, page, cmd, { ok: true, commandId: 'c-start', payload: 'AIR_CAL=START' });
    await flush();
  }
  const ack = (page, parent, a) => parent.live(page, 'ack', { siteTopic: SITE, commandId: 'c-start', ack: { key: 'AIR_CAL', ...a } });

  test('AIR_CAL=START: 30 s countdown overlay, then the controller\'s average is saved in SpaceIoT', async () => {
    const { page, parent } = await inApp({ calibration: FACTORY(), persisted: false });
    telemetry(page, { level_voltage_v: 0.8124 });
    assert.equal(page.$('calLiveV').textContent, '0.812 V');
    assert.equal(page.$('airOverlay').classList.contains('hidden'), true);
    await start(page, parent);
    assert.equal(page.$('airOverlay').classList.contains('hidden'), false);
    assert.equal(page.$('airOverlayMsg').textContent, 'Keep the probe still in open air and do not touch the cable');
    assert.match(page.$('airOverlayTitle').textContent, /^Calibrating\.\.\. (30|29) s$/);
    assert.equal(parent.pendingRequest('airCal'), undefined, 'nothing saved before the result');
    for (let i = 0; i < 5; i++) telemetry(page, { level_voltage_v: 0.8124 }, { gapMs: 2000 });
    assert.equal(page.$('airOverlayTitle').textContent, 'Calibrating... 20 s');
    assert.equal(page.$('airOverlayBar').style.width, '33.33333333333333%');
    assert.equal(page.$('calAirRun').disabled, true, 'one run at a time');
    page.advance(20_000);
    assert.equal(page.$('airOverlayTitle').textContent, 'Waiting for the controller...');
    ack(page, parent, { value: 0.8124, result: 'applied', accepted: true, cal_count: 3 });
    await flush();
    const air = parent.pendingRequest('airCal');
    assert.deepEqual(air.message.calibration, { airZeroVoltageV: 0.8124, levelStatus: 'ok', source: 'controller' });
    respond(parent, page, air, SAVED(0.8124));
    await flush();
    assert.equal(page.$('airOverlayTitle').textContent, '✓ Calibration complete');
    assert.equal(page.$('airOverlayTitle').className, 'good');
    assert.match(page.$('airOverlayMsg').textContent, /0\.8124 V saved in SpaceIoT and in the controller/);
    assert.equal(parent.pendingRequest('command'), undefined, 'the controller already stored it: no second AIR_CAL');
    assert.match(page.$('calAirState').textContent, /0\.8124 V saved and acknowledged by the controller/);
    assert.match(page.$('calAirZero').textContent, /^0\.8124 V · captured/);
    assert.equal(page.$('calProg1').className, 'done');
    assert.equal(page.$('airOverlayClose').classList.contains('hidden'), false);
    page.$('airOverlayClose').click();
    assert.equal(page.$('airOverlay').classList.contains('hidden'), true);
    telemetry(page, { level_voltage_v: 0.8124, air_zero_v: 0.8124 });
    assert.match(page.$('calCmdAIR_CAL').textContent, /verified/);
  });

  test('a controller refusal (not_steady, out_of_air_window, sensor_fault, insufficient_samples) fails with the reason; nothing saved', async () => {
    for (const [reason, text] of [['not_steady', /not steady/], ['out_of_air_window', /0\.70–0\.88 V/], ['sensor_fault', /fault during calibration/], ['insufficient_samples', /Not enough readings/]]) {
      const { page, parent } = await inApp();
      telemetry(page, { level_voltage_v: 0.81 });
      await start(page, parent);
      page.advance(30_000);
      ack(page, parent, { value: null, result: 'rejected', accepted: false, reason });
      await flush();
      assert.equal(page.$('airOverlayTitle').textContent, '✗ Calibration failed', reason);
      assert.equal(page.$('airOverlayTitle').className, 'bad');
      assert.match(page.$('airOverlayMsg').textContent, text);
      assert.equal(parent.pendingRequest('airCal'), undefined);
      assert.match(page.$('calAirState').textContent, /^Air Calibration failed:/);
      assert.equal(page.$('calAirRun').disabled, false, 'can run again');
    }
  });

  test('older firmware (unknown_key / invalid_number / not a number): the dashboard averages 30 s of telemetry, saves it and sends AIR_CAL=<average>', async () => {
    for (const reason of ['unknown_key', 'invalid_number', 'not a number']) {
      const { page, parent } = await inApp();
      telemetry(page, { level_voltage_v: 0.81 });
      await start(page, parent);
      ack(page, parent, { value: null, result: 'rejected', accepted: false, reason });
      await flush();
      assert.equal(page.$('airOverlay').classList.contains('hidden'), false, 'still calibrating');
      assert.equal(page.$('calCmdAIR_CAL').textContent, 'Controller', 'the START rejection is not shown as a failure');
      page.advance(2_500); // past the 2 s settle
      for (const v of [0.8101, 0.8112, 0.8095, 0.8104, 0.8108, 0.8104]) telemetry(page, { level_voltage_v: v }, { gapMs: 4_800 });
      page.advance(1_000);
      await flush();
      const air = parent.pendingRequest('airCal');
      assert.ok(air, reason);
      assert.deepEqual(air.message.calibration, { airZeroVoltageV: 0.8104, levelStatus: 'ok', source: 'dashboard', samples: 6, spreadMv: 1.7 });
      respond(parent, page, air, SAVED(0.8104));
      await flush();
      const cmd = parent.pendingRequest('command');
      assert.deepEqual(cmd.message.command, { key: 'AIR_CAL', value: 0.8104 });
      assert.equal(page.$('airOverlayTitle').textContent, '✓ Calibration complete');
    }
  });

  test('the dashboard fallback refuses an unsteady or non-open-air window', async () => {
    for (const [values, text] of [[[0.80, 0.81, 0.80, 0.81, 0.80, 0.81], /not steady/], [[1.0, 1.0, 1.0, 1.0, 1.0, 1.0], /not an open-air value/], [[0.81, 0.81], /Not enough readings/]]) {
      const { page, parent } = await inApp();
      telemetry(page, { level_voltage_v: values[0] });
      await start(page, parent);
      ack(page, parent, { value: null, result: 'rejected', accepted: false, reason: 'unknown_key' });
      await flush();
      page.advance(2_500);
      for (const v of values) telemetry(page, { level_voltage_v: v }, { gapMs: 4_800 });
      page.advance(30_000);
      await flush();
      assert.equal(page.$('airOverlayTitle').textContent, '✗ Calibration failed');
      assert.match(page.$('airOverlayMsg').textContent, text);
      assert.equal(parent.pendingRequest('airCal'), undefined);
    }
  });

  test('no result from the controller within 55 s: failed', async () => {
    const { page, parent } = await inApp();
    telemetry(page, { level_voltage_v: 0.81 });
    await start(page, parent);
    page.advance(56_000);
    assert.equal(page.$('airOverlayTitle').textContent, '✗ Calibration failed');
    assert.match(page.$('airOverlayMsg').textContent, /No result from the controller within 55 s/);
  });

  test('refused on a sensor fault: "Connect sensor in open air before running Air Calibration."', async () => {
    for (const o of [{ level_status: 'under_range', level_voltage_v: 0.2 }, { level_status: 'ok', level_voltage_v: 2.8 }]) {
      const { page, parent } = await inApp();
      telemetry(page, o);
      const n = parent.requests.length;
      page.$('calAirRun').click();
      await flush();
      assert.equal(parent.requests.length, n, 'nothing sent');
      assert.match(page.$('calAirState').textContent, /Connect sensor in open air before running Air Calibration\./);
      assert.equal(page.$('airOverlay').classList.contains('hidden'), true);
    }
  });

  test('refused without a fresh reading, and without a controller link', async () => {
    const { page, parent } = await inApp();
    const n = parent.requests.length;
    page.$('calAirRun').click();
    await flush();
    assert.equal(parent.requests.length, n);
    assert.match(page.$('calAirState').textContent, /No fresh live reading/);
    const op = await inApp({ canCommand: false });
    telemetry(op.page, { level_voltage_v: 0.81 });
    op.page.$('calAirRun').click();
    await flush();
    assert.match(op.page.$('calAirState').textContent, /Air Calibration runs on the controller: Calibration access is not enabled for your account\. Ask an administrator to grant Ground Monitoring Calibration permission\./);
  });

  test('a server refusal (409 SENSOR_FAULT) of the controller\'s value is shown as a failure', async () => {
    const { page, parent } = await inApp();
    telemetry(page, { level_voltage_v: 0.8 });
    await start(page, parent);
    page.advance(30_000);
    ack(page, parent, { value: 0.8, result: 'applied', accepted: true });
    await flush();
    respond(parent, page, parent.pendingRequest('airCal'), { code: 'SENSOR_FAULT', message: 'Connect sensor in open air before running Air Calibration.' }, { ok: false, status: 409 });
    await flush();
    assert.equal(page.$('airOverlayTitle').textContent, '✗ Calibration failed');
    assert.match(page.$('calAirState').textContent, /^Air Calibration failed: Not saved in SpaceIoT: Connect sensor in open air/);
    assert.equal(parent.pendingRequest('command'), undefined);
  });
});

describe('Site Calibration — Advanced (Dip Meter Match & Water Density)', () => {
  test('Match: correction = dip − raw BGL, saved through the app (audited), sent as CORRECTION, Step 2 input updated', async () => {
    const { page, parent } = await inApp({ calibration: SITE_CAL(), persisted: true });
    telemetry(page, { level_voltage_v: 1.5 });
    assert.equal(page.$('calDipRaw').textContent, '21.400 m BGL');
    type(page, 'calDip', '22.1');
    page.$('calDipMatch').click();
    await flush();
    const save = parent.pendingRequest('save');
    assert.deepEqual(save.message.calibration, { wireLengthM: 52, casingHeightM: 0.6, correctionM: 0.7, waterDensityKgM3: 1000, dipMeterBglM: 22.1 });
    respond(parent, page, save, { siteKey: SITE, persisted: true, canEdit: true, history: [{ action: 'dip-meter-match' }], calibration: SITE_CAL({ correctionM: 0.7 }) });
    await flush();
    assert.equal(page.$('calCorr').value, '0.70', 'Step 2 correction follows');
    const cmd = parent.pendingRequest('command');
    assert.deepEqual(cmd.message.command, { key: 'CORRECTION', value: 0.7 });
    respond(parent, page, cmd, { ok: true, commandId: 'c-dip' });
    await flush();
    parent.live(page, 'ack', { siteTopic: SITE, commandId: 'c-dip', ack: { key: 'CORRECTION', value: 0.7, result: 'applied', accepted: true } });
    assert.match(page.$('calDipState').textContent, /Matched: correction \+0\.700 m saved and acknowledged/);
    assert.equal(page.$('kBgl').textContent, '22.10 m', 'the live level now equals the dip meter');
  });

  test('Match is refused beyond ±2 m, on a fault or with the probe out of the water; nothing is sent', async () => {
    for (const [o, dip, text] of [[{ level_voltage_v: 1.5 }, '24', /Difference exceeds ±2\.00 m — check Wire Length, Casing Height, and Air Calibration first/],
      [{ level_voltage_v: 0.2, level_status: 'under_range' }, '21', /No valid live reading/], [{ level_voltage_v: 0.5005 }, '51', /not under water/]]) {
      const { page, parent } = await inApp({ calibration: SITE_CAL(), persisted: true });
      telemetry(page, o);
      type(page, 'calDip', dip);
      const n = parent.requests.length;
      page.$('calDipMatch').click();
      await flush();
      assert.equal(parent.requests.length, n, dip);
      assert.match(page.$('calDipState').textContent, text);
    }
  });

  test('Save Density: persisted through the app, then DENSITY sent; out-of-range refused', async () => {
    const { page, parent } = await inApp({ calibration: SITE_CAL(), persisted: true });
    assert.equal(page.$('calDensity').value, '1000');
    type(page, 'calDensity', '1400');
    page.$('calDensitySave').click();
    await flush();
    assert.equal(parent.pendingRequest('save'), undefined);
    assert.match(page.$('calDensityState').textContent, /between 900 and 1300/);
    type(page, 'calDensity', '1025');
    page.$('calDensitySave').click();
    await flush();
    const save = parent.pendingRequest('save');
    assert.deepEqual(save.message.calibration, { wireLengthM: 52, casingHeightM: 0.6, correctionM: 0.15, waterDensityKgM3: 1025 });
    respond(parent, page, save, { siteKey: SITE, persisted: true, canEdit: true, history: [], calibration: SITE_CAL({ waterDensityKgM3: 1025 }) });
    await flush();
    const cmd = parent.pendingRequest('command');
    assert.deepEqual(cmd.message.command, { key: 'DENSITY', value: 1025 });
    respond(parent, page, cmd, { ok: true, commandId: 'c-dens' });
    await flush();
    parent.live(page, 'ack', { siteTopic: SITE, commandId: 'c-dens', ack: { key: 'DENSITY', value: 1025, result: 'applied', accepted: true } });
    assert.match(page.$('calDensityState').textContent, /1025\.0 kg\/m³ saved and acknowledged/);
    assert.equal(page.$('calDensitySaved').textContent, '1025.0 kg/m³');
    telemetry(page, { level_voltage_v: 1.5 });
    assert.equal(page.$('dHead').textContent, '29.268 m', 'head × 1000 / 1025');
  });
});

describe('Site Calibration — Step 2 Site Dimensions & Correction', () => {
  test('live formula preview, then Save & Send: PUT through the app, then WIRE, CASING, CORRECTION in turn', async () => {
    const { page, parent } = await inApp({ calibration: SITE_CAL({ wireLengthM: 50, casingHeightM: 0, correctionM: 0 }), persisted: true });
    assert.equal(page.$('calWire').value, '50.00', 'prefilled from the saved calibration');
    telemetry(page, { level_voltage_v: 1.5 });
    type(page, 'calWire', '52');
    type(page, 'calCasing', '0.6');
    type(page, 'calCorr', '-0.2');
    assert.equal(page.$('calSensorDepth').textContent, '52.00 − 0.60 = 51.40 m');
    assert.equal(page.$('calPreviewDepth').textContent, '30.00 m');
    assert.equal(page.$('calPreviewBgl').textContent, '21.20 m BGL');
    assert.equal(page.$('calDimErrors').classList.contains('hidden'), true);

    page.$('calSave').click();
    await flush();
    const save = parent.pendingRequest('save');
    assert.deepEqual(save.message.calibration, { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2 });
    respond(parent, page, save, { siteKey: SITE, persisted: true, canEdit: true, history: [{ action: 'save' }], calibration: SITE_CAL({ correctionM: -0.2 }) });
    await flush();
    const sent = [];
    for (const [key, value] of [['WIRE', 52], ['CASING', 0.6], ['CORRECTION', -0.2]]) {
      const cmd = parent.pendingRequest('command');
      assert.ok(cmd, `${key} sent`);
      assert.deepEqual(cmd.message.command, { key, value });
      respond(parent, page, cmd, { ok: true, commandId: `c-${key}`, payload: `${key}=${value.toFixed(3)}` });
      await flush();
      sent.push(key);
    }
    assert.deepEqual(sent, ['WIRE', 'CASING', 'CORRECTION']);
    for (const [key, value] of [['WIRE', 52], ['CASING', 0.6], ['CORRECTION', -0.2]]) {
      parent.live(page, 'ack', { siteTopic: SITE, commandId: `c-${key}`, ack: { key, value, result: 'ok', accepted: true } });
    }
    assert.match(page.$('calSaveState').textContent, /acknowledged by the controller: wire 52\.000 m, casing 0\.600 m, correction −0\.200 m/);
    assert.equal(page.$('calProg2').className, 'done');
    assert.equal(page.$('kBgl').textContent, '21.20 m', 'the live card follows the saved calibration');
  });

  test('invalid dimensions are refused before anything is sent', async () => {
    const { page, parent } = await inApp();
    type(page, 'calWire', '5');
    type(page, 'calCasing', '5');
    assert.equal(page.$('calDimErrors').classList.contains('hidden'), false);
    const n = parent.requests.length;
    page.$('calSave').click();
    await flush();
    assert.equal(parent.requests.length, n);
    assert.match(page.$('calSaveState').textContent, /^Not saved:/);
    type(page, 'calWire', '');
    assert.equal(page.$('calSensorDepth').textContent, '—');
  });

  test('a controller rejection is shown next to the saved values', async () => {
    const { page, parent } = await inApp();
    type(page, 'calWire', '40');
    page.$('calSave').click();
    await flush();
    respond(parent, page, parent.pendingRequest('save'), { siteKey: SITE, persisted: true, history: [{ action: 'save' }], calibration: { ...FACTORY(), wireLengthM: 40 } });
    await flush();
    respond(parent, page, parent.pendingRequest('command'), { ok: true, commandId: 'w1' });
    await flush();
    parent.live(page, 'ack', { siteTopic: SITE, commandId: 'w1', ack: { key: 'WIRE', value: 40, result: 'rejected', accepted: false, reason: 'busy' } });
    assert.match(page.$('calSaveState').textContent, /Saved in SpaceIoT\. Controller WIRE: Rejected by the controller: busy\./);
    assert.equal(page.$('calCmdWIRE').className, 'bad');
  });

  test('Reset to Factory: restore through the app, then AIR_CAL 0.500 and CORRECTION 0 to the controller', async () => {
    const { page, parent } = await inApp({ calibration: SITE_CAL(), persisted: true });
    page.$('calReset').click();
    await flush();
    const restore = parent.pendingRequest('restore');
    assert.equal(restore.message.siteKey, SITE);
    assert.equal(restore.message.calibration, undefined);
    respond(parent, page, restore, { siteKey: SITE, persisted: true, history: [], calibration: { ...FACTORY(), wireLengthM: 52, casingHeightM: 0.6 } });
    await flush();
    const a = parent.pendingRequest('command');
    assert.deepEqual(a.message.command, { key: 'AIR_CAL', value: 0.5 });
    respond(parent, page, a, { ok: true, commandId: 'r1' });
    await flush();
    assert.deepEqual(parent.pendingRequest('command').message.command, { key: 'CORRECTION', value: 0 });
    assert.equal(page.$('calWire').value, '52.00', 'wire length and casing are kept');
    assert.equal(page.$('calCorr').value, '0.00');
  });

  test('without the Ground Monitoring Calibration permission (canEdit false): every calibration action is disabled, with the read-only notice', async () => {
    const { page } = await inApp({ canEdit: false, canCommand: false });
    for (const id of ['calAirRun', 'calSave', 'calReset', 'calDipMatch', 'calDensitySave']) {
      assert.equal(page.$(id).disabled, true, id);
      assert.equal(page.$(id).title, 'Calibration access is not enabled for your account. Ask an administrator to grant Ground Monitoring Calibration permission.');
    }
  });

  test('calibration roles (canEdit true): Air Calibration, Save & Send, Reset to Factory, Dip Meter and Density are enabled', async () => {
    const { page } = await inApp({ canEdit: true, canCommand: true });
    for (const id of ['calAirRun', 'calSave', 'calReset', 'calDipMatch', 'calDensitySave']) assert.equal(page.$(id).disabled, false, id);
  });
});

// ─── Bridge (dashboard side) ─────────────────────────────────────────────────

describe('postMessage channel — dashboard side', () => {
  test('announces itself with no data, then loads the active site through the app', async () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent });
    assert.deepEqual(parent.posted[0], { message: { channel: CH, v: 1, type: 'ready' }, targetOrigin: '*' });
    assert.equal(parent.requests.length, 0, 'no request before the app says hello');
    parent.reply(page, { channel: CH, v: 1, type: 'hello', canEdit: true, canCommand: true });
    await flush();
    parent.answer(page, 'status', { broker: { configured: true, connected: true, state: 'connected', prefix: PREFIX }, sites: [{ siteTopic: SITE, siteId: 'bw3', status: 'online' }] });
    await flush();
    const load = parent.pendingRequest('load');
    assert.equal(load.targetOrigin, APP, 'requests go only to the pinned app origin');
    assert.deepEqual(Object.keys(load.message).sort(), ['action', 'channel', 'requestId', 'siteKey', 'type', 'v']);
    respond(parent, page, load, { siteKey: SITE, persisted: true, canEdit: true, history: [{ action: 'save' }], calibration: SITE_CAL({ airZeroVoltageV: 0.81 }) });
    await flush();
    assert.equal(page.$('calBridgeState').textContent, 'Calibrated');
    assert.match(page.$('calAirZero').textContent, /^0\.8100 V · captured/);
    assert.equal(page.$('calWire').value, '52.00');
    assert.equal(page.$('calCasing').value, '0.60');
    assert.equal(page.$('calCorr').value, '0.15');
    assert.match(page.$('calMeta').textContent, /BGL = \(Wire − Head\) − Casing \+ Correction/);
  });

  test('ignores messages that are not from its parent, from another origin, or off-channel; standalone says so', async () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent, location: { hostname: 'iot.spaceautotech.com', search: '', origin: APP } });
    const stranger = { postMessage() {} };
    parent.reply(page, { channel: CH, v: 1, type: 'hello', canEdit: true }, { from: stranger });
    parent.reply(page, { channel: CH, v: 1, type: 'hello', canEdit: true }, { fromOrigin: 'https://evil.example' });
    parent.reply(page, { channel: 'other', v: 1, type: 'hello', canEdit: true });
    parent.reply(page, { channel: CH, v: 2, type: 'hello', canEdit: true });
    await flush();
    assert.equal(parent.requests.length, 0);
    page.advance(6000);
    assert.match(page.$('calBridgeState').textContent, /Not available/);
    assert.equal(page.$('calAirRun').disabled, true);
    parent.reply(page, { channel: CH, v: 1, type: 'hello', canEdit: true });
    await flush();
    assert.equal(parent.requests.length, 1, 'a late hello from the app still connects');
  });
});

// ─── Bridge (wrapper side) ───────────────────────────────────────────────────

describe('postMessage channel — SCADA wrapper (lib/groundCalibrationBridge.ts)', async () => {
  const B = await import('../src/lib/groundCalibrationBridge.ts');
  const req = (o = {}) => ({ channel: B.BRIDGE_CHANNEL, v: 1, type: 'request', requestId: 'r1_x', action: 'load', siteKey: SITE, ...o });

  test('schema: save carries the dimensions (+ density, dip meter), airCal the air zero (+ source, samples, spread); old two-point fields are refused', () => {
    assert.deepEqual(B.parseBridgeMessage({ channel: B.BRIDGE_CHANNEL, v: 1, type: 'ready' }), { type: 'ready' });
    assert.deepEqual(B.parseBridgeMessage(req()), { type: 'request', requestId: 'r1_x', action: 'load', siteKey: SITE });
    const bad = [
      null, 'x', [], req({ channel: 'x' }), req({ v: 2 }), req({ type: 'hello' }), req({ action: 'delete' }), req({ requestId: 'a b' }),
      req({ siteKey: '../etc' }), req({ siteKey: 'a/#' }), req({ extra: 1 }), req({ calibration: {} }),
      req({ action: 'save', calibration: { wireLengthM: '52' } }), req({ action: 'save', calibration: { token: 'x' } }),
      req({ action: 'save', calibration: { actualZeroV: 0.8 } }), req({ action: 'save', calibration: { activeProfile: 'field' } }),
      req({ action: 'save', calibration: { notes: 'x'.repeat(1001) } }), req({ action: 'save', calibration: { correctionM: Infinity } }),
      req({ action: 'save', calibration: { airZeroVoltageV: 0.8 } }), req({ action: 'airCal', calibration: { wireLengthM: 52 } }),
      req({ action: 'airCal', calibration: { airZeroVoltageV: null } }), req({ action: 'airCal', calibration: { airZeroVoltageV: 0.8, levelStatus: 'x'.repeat(25) } }),
      req({ action: 'airCal', calibration: { airZeroVoltageV: 0.8 }, command: { key: 'AIR_CAL', value: 0.8 } }),
      req({ action: 'airCal', calibration: { airZeroVoltageV: 0.8, source: 'manual' } }), req({ action: 'airCal', calibration: { airZeroVoltageV: 0.8, samples: '6' } }),
      req({ action: 'save', calibration: { wireLengthM: 52, waterDensityKgM3: '1000' } }), req({ action: 'save', calibration: { wireLengthM: 52, source: 'controller' } }),
      { channel: B.BRIDGE_CHANNEL, v: 1, type: 'ready', x: 1 },
    ];
    for (const m of bad) assert.equal(B.parseBridgeMessage(m), null, JSON.stringify(m)?.slice(0, 80));
    assert.deepEqual(B.parseBridgeMessage(req({ action: 'save', calibration: { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2, notes: 'n' } })).calibration,
      { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2, notes: 'n' });
    assert.deepEqual(B.parseBridgeMessage(req({ action: 'airCal', calibration: { airZeroVoltageV: 0.81, levelStatus: 'ok' } })).calibration, { airZeroVoltageV: 0.81, levelStatus: 'ok' });
    assert.deepEqual(B.parseBridgeMessage(req({ action: 'save', calibration: { wireLengthM: 52, casingHeightM: 0.6, correctionM: 0.7, waterDensityKgM3: 1000, dipMeterBglM: 22.1 } })).calibration,
      { wireLengthM: 52, casingHeightM: 0.6, correctionM: 0.7, waterDensityKgM3: 1000, dipMeterBglM: 22.1 });
    assert.deepEqual(B.parseBridgeMessage(req({ action: 'airCal', calibration: { airZeroVoltageV: 0.8104, levelStatus: 'ok', source: 'dashboard', samples: 6, spreadMv: 1.7 } })).calibration,
      { airZeroVoltageV: 0.8104, levelStatus: 'ok', source: 'dashboard', samples: 6, spreadMv: 1.7 });
  });

  test('commands: AIR_CAL (or START), WIRE, CASING, a signed CORRECTION and DENSITY, each within the firmware limits', () => {
    const cmd = (key, value) => B.parseBridgeMessage(req({ action: 'command', command: { key, value } }));
    for (const [k, v] of [['AIR_CAL', 0.81], ['AIR_CAL', 'START'], ['WIRE', 52], ['CASING', 0], ['CASING', 0.6], ['CORRECTION', -0.2], ['CORRECTION', 0.15], ['DENSITY', 900], ['DENSITY', 1300]]) {
      assert.deepEqual(cmd(k, v).command, { key: k, value: v }, `${k}=${v}`);
    }
    for (const [k, v] of [['AIR_CAL', 0.2], ['AIR_CAL', 2], ['AIR_CAL', 'STOP'], ['CASING', 21], ['CASING', -1], ['CORRECTION', 61], ['CORRECTION', -61], ['WIRE', 0], ['DENSITY', 899], ['DENSITY', 'START'], ['GLT500T_CAL', 1]]) {
      assert.equal(cmd(k, v), null, `${k}=${v}`);
    }
  });

  function harness({ role = true } = {}) {
    const frame = { posted: [], postMessage(m, o) { this.posted.push({ m, o }); } };
    const calls = [];
    const bridge = B.createCalibrationBridge({
      getFrameWindow: () => frame,
      apiFetch: async (url, init) => {
        calls.push({ url, init });
        return { status: 200, json: async () => ({ siteKey: SITE, persisted: false, calibration: { airZeroVoltageV: 0.5 }, canEdit: role, token: 'SECRET', user: { email: 'x' } }) };
      },
      endpoints: {
        calibration: (k) => `https://api.example/api/ground-monitoring/calibration/${encodeURIComponent(k)}`,
        restore: (k) => `https://api.example/api/ground-monitoring/calibration/${encodeURIComponent(k)}/restore-factory`,
        airCalibration: (k) => `https://api.example/api/ground-monitoring/calibration/${encodeURIComponent(k)}/air-calibration`,
      },
      canEdit: () => role,
    });
    return { frame, calls, bridge };
  }

  test('only the iframe window with the opaque sandbox origin is heard', async () => {
    const { frame, calls, bridge } = harness();
    bridge.onMessage({ source: {}, origin: 'null', data: req() });
    bridge.onMessage({ source: frame, origin: APP, data: req() });
    bridge.onMessage({ source: frame, origin: 'https://evil.example', data: req() });
    await flush();
    assert.equal(calls.length, 0);
    bridge.onMessage({ source: frame, origin: 'null', data: { channel: B.BRIDGE_CHANNEL, v: 1, type: 'ready' } });
    assert.deepEqual(frame.posted.at(-1), { m: { channel: B.BRIDGE_CHANNEL, v: 1, type: 'hello', canEdit: true, canCommand: false }, o: '*' });
  });

  test('load / save / airCal / restore map to GET / PUT / POST / POST via apiFetch; replies carry only API data', async () => {
    const { frame, calls, bridge } = harness();
    bridge.onMessage({ source: frame, origin: 'null', data: req() });
    bridge.onMessage({ source: frame, origin: 'null', data: req({ requestId: 'r2', action: 'save', calibration: { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2 } }) });
    bridge.onMessage({ source: frame, origin: 'null', data: req({ requestId: 'r3', action: 'airCal', calibration: { airZeroVoltageV: 0.81, levelStatus: 'ok' } }) });
    bridge.onMessage({ source: frame, origin: 'null', data: req({ requestId: 'r4', action: 'restore' }) });
    await flush();
    const base = 'https://api.example/api/ground-monitoring/calibration/capuf%2Fglt500t%2Fbw3';
    assert.deepEqual(calls.map((c) => [c.init.method, c.url]), [['GET', base], ['PUT', base], ['POST', `${base}/air-calibration`], ['POST', `${base}/restore-factory`]]);
    assert.deepEqual(JSON.parse(calls[1].init.body), { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2 });
    assert.deepEqual(JSON.parse(calls[2].init.body), { airZeroVoltageV: 0.81, levelStatus: 'ok' });
    for (const c of calls) assert.equal(c.init.headers?.Authorization, undefined, 'apiFetch adds the token, not the bridge');
    const replies = frame.posted.filter((p) => p.m.type === 'response');
    assert.equal(replies.length, 4);
    for (const r of replies) {
      assert.equal(r.m.ok, true);
      assert.equal(r.m.data.token, undefined);
      assert.equal(r.m.data.user, undefined);
      assert.doesNotMatch(JSON.stringify(r.m), /SECRET/);
    }
  });

  test('permission gate: admins always; anyone else needs Ground Monitoring + Ground Monitoring Calibration, whatever the role', async () => {
    const P = await import('../src/lib/modulePermissions.ts');
    const access = (user) => ({
      isAdminRole: user.role === 'admin' || user.role === 'super_admin',
      canAccessModule: (k) => P.canAccessSubpage(user, k, { adminAccessMode: 'super', systemMode: 'team' }),
    });
    const lists = (role, subpages) => ({ role, permissions: ['dashboard', 'scada'], subpagePermissions: subpages, subpagePermissionsExplicit: true, subpagePermissionsVersion: 2 });
    const GM = 'scada.ground_monitoring';
    assert.equal(B.GROUND_CALIBRATION_MODULE, 'scada.ground_calibration');
    for (const role of ['ows', 'ews', 'operator', 'engineer', 'viewer']) {
      assert.equal(B.canCalibrateGroundSite(access(lists(role, [GM, B.GROUND_CALIBRATION_MODULE]))), true, `${role} granted`);
      assert.equal(B.canCalibrateGroundSite(access(lists(role, [GM]))), false, `${role} revoked`);
      assert.equal(B.canCalibrateGroundSite(access(lists(role, [B.GROUND_CALIBRATION_MODULE]))), false, `${role}: needs Ground Monitoring too`);
    }
    for (const role of ['admin', 'super_admin']) assert.equal(B.canCalibrateGroundSite(access(lists(role, []))), true, role);
    const page = src('../src/app/scada/ground-monitoring/page.tsx');
    assert.match(page, /calibrateRef\.current = canCalibrateGroundSite\(access\);/);
    assert.match(page, /canEdit: \(\) => calibrateRef\.current,/);
    assert.match(page, /canCommand: \(\) => calibrateRef\.current,/);
    assert.doesNotMatch(page, /CALIBRATION_EDIT_ROLES|\['super_admin', 'admin', 'engineer'/, 'no role list');
    const backend = src('../../backend/src/services/groundSiteAccess.ts');
    assert.match(backend, /export const GROUND_CALIBRATION_MODULE = 'scada\.ground_calibration';/, 'same module as the API');
    assert.match(backend, /&& canAccessSubpage\(user, 'scada\.ground_monitoring', ctx\)\r?\n\s+&& canAccessSubpage\(user, GROUND_CALIBRATION_MODULE, ctx\);/, 'same rule as the API');
  });

  test('the wrapper page uses the bridge with apiFetch and keeps the sandbox without allow-same-origin', () => {
    const page = src('../src/app/scada/ground-monitoring/page.tsx');
    assert.match(page, /createGroundMonitoringBridge\(/);
    assert.match(page, /apiFetch\(input, init\)/);
    assert.match(page, /API_ENDPOINTS\.GROUND_CALIBRATION/);
    assert.match(page, /airCalibration: API_ENDPOINTS\.GROUND_CALIBRATION_AIR/);
    assert.match(page, /window\.addEventListener\('message'/);
    assert.match(page, /const GROUND_MONITORING_SANDBOX = 'allow-scripts allow-forms allow-modals allow-downloads';/);
    assert.doesNotMatch(page, /['"`][^'"`\n]*allow-same-origin/);
    assert.match(src('../src/lib/config.ts'), /GROUND_CALIBRATION_AIR: \(siteKey: string\) => `\$\{API_BASE_URL\}\/api\/ground-monitoring\/calibration\/\$\{encodeURIComponent\(siteKey\)\}\/air-calibration`/);
    const code = (page + src('../src/lib/groundCalibrationBridge.ts')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /getAccessToken|localStorage|Bearer|Authorization/, 'no token handling outside apiFetch');
  });
});

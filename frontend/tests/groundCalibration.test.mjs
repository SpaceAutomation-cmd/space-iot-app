// GLT500T field calibration in SCADA › Ground Monitoring (simplified field workflow):
//  - the formula, shared by the backend, the dashboard module (public/ground-monitoring/glt500t-calibration.js)
//    and the firmware: BGL = (wire − casing) − ((V − airZero) / 2.0 V × 60 m) + correction;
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

  test('air zero 0.81 V: 0.81 V reads 0.00 m of water (sensor depth + correction), never negative', () => {
    const cal = SITE_CAL({ airZeroVoltageV: 0.81, correctionM: 0 });
    const r = level(0.81, cal);
    assert.equal(r.waterDepthM, 0);
    assert.ok(Math.abs(r.waterLevelBglM - 51.4) < 1e-9);
    assert.equal(level(0.6, cal).waterDepthM, 0, 'below the air zero clamps to 0 m of water');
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
    const good = GLT.validateAirCalibration({ airZeroVoltageV: 0.8104, levelStatus: 'ok' });
    assert.equal(good.ok, true);
    assert.equal(good.value, 0.81);
    assert.equal(GLT.validateSiteDimensions({ wireLengthM: 5, casingHeightM: 5, correctionM: 0 }).ok, false, 'casing must be below the wire length');
    assert.equal(GLT.validateSiteDimensions({ wireLengthM: null, casingHeightM: 0, correctionM: 0 }).ok, false);
    assert.deepEqual(JSON.parse(JSON.stringify(GLT.validateSiteDimensions({ wireLengthM: 52.0004, casingHeightM: 0.6, correctionM: -0.2 }).value)), { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2, notes: '' });
  });
});

// ─── Markup ──────────────────────────────────────────────────────────────────

describe('simplified dashboard markup', () => {
  const html = dashboardHtml();
  const script = inlineScript(html);

  test('Live tab: two primary cards, the well schematic and a collapsed Sensor Diagnostics strip', () => {
    assert.match(html, /Water Level \(m BGL\)/);
    assert.match(html, /Water Temperature \(°C\)/);
    for (const id of ['kBgl', 'kBglFault', 'kTemp', 'kTempFault', 'wellCasing', 'wellWire', 'wellBglArrow', 'wellSensor']) assert.match(html, new RegExp(`id="${id}"`), id);
    const details = html.match(/<details[^>]*id="diag"[^>]*>/);
    assert.ok(details, 'diagnostics is a <details> element');
    assert.doesNotMatch(details[0], /\sopen/, 'collapsed by default');
    assert.match(html, /<summary><b>Sensor Diagnostics<\/b>/);
    for (const id of ['dLevelV', 'dTempV', 'dCsq', 'dAirZero']) assert.match(html, new RegExp(`id="${id}"`), id);
    assert.match(html, /Level Voltage · ADS1115/);
    assert.match(html, /Temperature Voltage · GPIO25/);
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
    assert.equal((html.match(/<input id="cal/g) || []).length, 3, 'four inputs in all: the one-click Air Calibration + three numbers');
    assert.doesNotMatch(html, /id="(gltWz\w*|gltp\w+|wireSend|corrSend|calTabGlt|gltW\d\w*)"/);
    assert.doesNotMatch(html, /Span Voltage|two-point|reference hydrostatic/i);
  });

  test('the page has no hard-coded formula: the maths comes from glt500t-calibration.js', () => {
    assert.doesNotMatch(script, /\/\s*2(?:\.0)?\s*\)?\s*\*\s*60|\*\s*60\s*\/\s*2|\/\s*1\.999/);
    for (const fn of ['evaluateLevel', 'evaluateTemperature', 'validateAirCalibration', 'validateSiteDimensions', 'dimensionCommands', 'geometryOf']) {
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

  test('Sensor Diagnostics: raw voltages, CSQ and air zero', async () => {
    const { page } = await inApp({ calibration: SITE_CAL({ airZeroVoltageV: 0.812 }), persisted: true });
    telemetry(page, { level_voltage_v: 1.5, temperature_voltage_v: 0.743, signal_csq: 20, air_zero_v: 0.812 });
    assert.equal(page.$('dLevelV').textContent, '1.500 V');
    assert.equal(page.$('dTempV').textContent, '0.743 V');
    assert.equal(page.$('dCsq').textContent, '20 (-73 dBm)');
    assert.equal(page.$('dAirZero').textContent, '0.812 V saved · controller 0.812 V');
    assert.match(page.$('diagSummary').textContent, /Level 1\.500 V · Temp 0\.743 V · CSQ 20 · Air zero 0\.812 V/);
  });
});

// ─── Site Calibration tab ────────────────────────────────────────────────────

describe('Site Calibration — Step 1 Air Calibration', () => {
  test('saves the live voltage through the app, then sends AIR_CAL and shows the ACK', async () => {
    const { page, parent } = await inApp({ calibration: FACTORY(), persisted: false });
    telemetry(page, { level_voltage_v: 0.81 });
    assert.equal(page.$('calLiveV').textContent, '0.810 V');
    page.$('calAirRun').click();
    await flush();
    const air = parent.pendingRequest('airCal');
    assert.equal(air.targetOrigin, APP);
    assert.equal(air.message.siteKey, SITE);
    assert.deepEqual(air.message.calibration, { airZeroVoltageV: 0.81, levelStatus: 'ok' });
    respond(parent, page, air, { siteKey: SITE, persisted: true, canEdit: true, history: [], calibration: { ...FACTORY(), airZeroVoltageV: 0.81, airCalibratedAt: '2026-12-15T09:00:00.000Z', calibrationStatus: 'VALID' } });
    await flush();
    const cmd = parent.pendingRequest('command');
    assert.deepEqual(cmd.message.command, { key: 'AIR_CAL', value: 0.81 });
    respond(parent, page, cmd, { ok: true, commandId: 'c-air', payload: 'AIR_CAL=0.810' });
    await flush();
    assert.match(page.$('calCmdAIR_CAL').textContent, /awaiting ACK/);
    parent.live(page, 'ack', { siteTopic: SITE, commandId: 'c-air', ack: { key: 'AIR_CAL', value: 0.81, result: 'ok', accepted: true } });
    assert.equal(page.$('calCmdAIR_CAL').className, 'good');
    assert.match(page.$('calAirState').textContent, /0\.810 V saved and acknowledged by the controller/);
    assert.match(page.$('calAirZero').textContent, /^0\.810 V · captured/);
    assert.equal(page.$('calProg1').className, 'done');
    telemetry(page, { level_voltage_v: 0.81, air_zero_v: 0.81 });
    assert.match(page.$('calCmdAIR_CAL').textContent, /verified/);
    assert.equal(page.$('kBglCal').textContent, 'Air calibrated');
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
    }
  });

  test('refused without a fresh reading', async () => {
    const { page, parent } = await inApp();
    const n = parent.requests.length;
    page.$('calAirRun').click();
    await flush();
    assert.equal(parent.requests.length, n);
    assert.match(page.$('calAirState').textContent, /No fresh live reading/);
  });

  test('a server refusal (409 SENSOR_FAULT) is shown and nothing is sent to the controller', async () => {
    const { page, parent } = await inApp();
    telemetry(page, { level_voltage_v: 0.8 });
    page.$('calAirRun').click();
    await flush();
    respond(parent, page, parent.pendingRequest('airCal'), { code: 'SENSOR_FAULT', message: 'Connect sensor in open air before running Air Calibration.' }, { ok: false, status: 409 });
    await flush();
    assert.match(page.$('calAirState').textContent, /^Not saved: Connect sensor in open air/);
    assert.equal(parent.pendingRequest('command'), undefined);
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

  test('operators: every calibration action is disabled (the API refuses them anyway)', async () => {
    const { page } = await inApp({ canEdit: false, canCommand: false });
    for (const id of ['calAirRun', 'calSave', 'calReset']) {
      assert.equal(page.$(id).disabled, true, id);
      assert.match(page.$(id).title, /engineers and administrators/);
    }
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
    assert.match(page.$('calAirZero').textContent, /^0\.810 V · captured/);
    assert.equal(page.$('calWire').value, '52.00');
    assert.equal(page.$('calCasing').value, '0.60');
    assert.equal(page.$('calCorr').value, '0.15');
    assert.match(page.$('calMeta').textContent, /BGL = \(Wire − Casing\) − Water depth \+ Correction/);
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

  test('schema: save carries the three dimensions, airCal the air zero; old two-point fields are refused', () => {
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
      { channel: B.BRIDGE_CHANNEL, v: 1, type: 'ready', x: 1 },
    ];
    for (const m of bad) assert.equal(B.parseBridgeMessage(m), null, JSON.stringify(m)?.slice(0, 80));
    assert.deepEqual(B.parseBridgeMessage(req({ action: 'save', calibration: { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2, notes: 'n' } })).calibration,
      { wireLengthM: 52, casingHeightM: 0.6, correctionM: -0.2, notes: 'n' });
    assert.deepEqual(B.parseBridgeMessage(req({ action: 'airCal', calibration: { airZeroVoltageV: 0.81, levelStatus: 'ok' } })).calibration, { airZeroVoltageV: 0.81, levelStatus: 'ok' });
  });

  test('commands: AIR_CAL, WIRE, CASING and a signed CORRECTION, each within the firmware limits', () => {
    const cmd = (key, value) => B.parseBridgeMessage(req({ action: 'command', command: { key, value } }));
    for (const [k, v] of [['AIR_CAL', 0.81], ['WIRE', 52], ['CASING', 0], ['CASING', 0.6], ['CORRECTION', -0.2], ['CORRECTION', 0.15]]) {
      assert.deepEqual(cmd(k, v).command, { key: k, value: v }, `${k}=${v}`);
    }
    for (const [k, v] of [['AIR_CAL', 0.2], ['AIR_CAL', 2], ['CASING', 21], ['CASING', -1], ['CORRECTION', 61], ['CORRECTION', -61], ['WIRE', 0], ['GLT500T_CAL', 1]]) {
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

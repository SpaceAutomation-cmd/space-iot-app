// GLT500T sensor calibration in SCADA › Ground Monitoring:
//  - the dashboard (public/ground-monitoring/index.html, run in a vm with the real glt500t-calibration.js):
//    sensor status card GREEN / YELLOW / RED / GRAY, "XX.XX m BGL" or INVALID, the GLT500T SENSOR
//    CALIBRATION panel (12 parameters, profile switch, restore factory), the 10-step wizard (0.82 V
//    zero-deviation confirmation, H1 gate, save, report) and the fault display;
//  - the postMessage channel: the dashboard talks only to its parent window, pins the app origin and
//    never holds a token; the wrapper (lib/groundCalibrationBridge.ts) schema-checks every message and
//    calls the API with apiFetch;
//  - sandbox integrity: still no allow-same-origin.
// Live voltages reach the dashboard as 'live' telemetry events from the app (private HiveMQ broker via the
// backend), not from a broker connection of its own.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';
import { loadDashboard, fakeParent, dashboardHtml, connectApp, PREFIX } from './helpers/groundMonitoringPage.mjs';

const CH = 'spaceiot.gm.calibration';
const SITE = `${PREFIX}/bw3`;
const APP = 'https://iot.spaceautotech.com';
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const FACTORY_V = (headM) => 0.501 + (headM / 60) * (2.5 - 0.501);

const factoryDefaults = () => ({
  sensorModel: 'GLT500T', sensorRangeM: 60, factoryZeroV: 0.501, factoryFullScaleV: 2.5, activeProfile: 'factory',
  actualZeroV: null, actualSpanV: null, spanReferenceHeadM: null, installationDepthM: 50, cableLengthM: 50,
  calibrationOffsetV: 0, calibrationGain: 60 / 1.999, calibrationStatus: 'REQUIRED', lastCalibrationDate: null, calibratedBy: null, notes: '',
});

const parents = new WeakMap();

/** Dashboard inside the app: hello, site status + watch answered (controller online), load answered with `calibration`. */
async function inApp({ calibration = factoryDefaults(), persisted = false, canEdit = true, location } = {}) {
  const parent = fakeParent(APP);
  const page = loadDashboard({ parent, ...(location ? { location } : {}) });
  await connectApp(page, parent, { canEdit, calibration, persisted, snapshot: { status: 'online' } });
  parents.set(page, parent);
  const load = parent.requests.find((r) => r.message.action === 'load');
  return { page, parent, load };
}

/** Live telemetry for the watched site, forwarded by the app as Socket.IO delivers it. */
function liveTelemetry(page, voltages, { gapMs = 2000 } = {}) {
  const parent = parents.get(page);
  for (const v of voltages) {
    parent.live(page, 'telemetry', { siteTopic: SITE, retained: false, telemetry: { level_voltage_v: v, water_level_bgl_m: 20, level_status: 'OK', signal_csq: 20, uptime_s: 100 } });
    page.advance(gapMs);
  }
  return parent;
}

// ─── Markup ──────────────────────────────────────────────────────────────────

describe('GLT500T markup', () => {
  const html = dashboardHtml();

  test('sensor status card with every required field, and the colour legend', () => {
    for (const id of ['gltSensorCard', 'gltIndicator', 'gltLiveV', 'gltRawAdcV', 'gltHead', 'gltBgl', 'gltDepth', 'gltRange', 'gltCalStatus', 'gltHealth', 'gltLastCal', 'gltFaults', 'gltBglBadge']) {
      assert.match(html, new RegExp(`id="${id}"`), id);
    }
    assert.match(html, />Water Level</);
    for (const c of ['green', 'yellow', 'red', 'gray']) assert.match(html, new RegExp(`\\.sensor-ind\\.${c}\\{`));
  });

  test('GLT500T SENSOR CALIBRATION panel: 12 parameters, profile switch, restore factory', () => {
    assert.match(html, /<h3>GLT500T SENSOR CALIBRATION<\/h3>/);
    const params = ['gltpModel', 'gltpRange', 'gltpFactoryZero', 'gltpFactoryFs', 'gltpZero', 'gltpSpan', 'gltpDepth', 'gltpCable', 'gltpOffset', 'gltpGain', 'gltpStatus', 'gltpDate'];
    for (const id of params) assert.match(html, new RegExp(`id="${id}"`), id);
    for (const id of ['gltProfileFactory', 'gltProfileField', 'gltRestore']) assert.match(html, new RegExp(`id="${id}"`));
    assert.match(html, />Restore Factory Calibration</);
  });

  test('10-step wizard', () => {
    const steps = [...html.matchAll(/<h4>Step (\d+) · ([^<]+)<\/h4>/g)].map((m) => [Number(m[1]), m[2]]);
    assert.deepEqual(steps.map(([n]) => n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.match(steps[0][1], /Verify sensor connection/);
    assert.match(steps[1][1], /supply voltage \(3–5 V DC\)/);
    assert.match(steps[2][1], /open-air/);
    assert.match(steps[3][1], /Actual Zero Voltage/);
    assert.match(steps[4][1], /reference hydrostatic pressure/);
    assert.match(steps[5][1], /Span Voltage/);
    assert.match(steps[6][1], /coefficients/);
    assert.match(steps[7][1], /Validate/);
    assert.match(steps[8][1], /confirmation &amp; save/);
    assert.match(steps[9][1], /report/i);
    for (let i = 1; i <= 10; i++) assert.match(html, new RegExp(`id="gltWzNav${i}"`));
  });

  test('the dashboard has no hard-coded GLT500T coefficients: the maths comes from glt500t-calibration.js', () => {
    const script = html.slice(html.indexOf('<script>'), html.lastIndexOf('</script>'));
    const glt = script.slice(script.indexOf('/* ---------- GLT500T two-point calibration'), script.indexOf('/* ---------- Init ---------- */'));
    assert.ok(glt.length > 1000);
    assert.doesNotMatch(glt, /0\.501\s*\)|\/\s*1\.999|\*\s*60\b/, 'no factory formula in the page');
    assert.match(glt, /GLT\.evaluateReading/);
    assert.match(glt, /GLT\.validateCalibration/);
  });
});

// ─── Status card ─────────────────────────────────────────────────────────────

describe('sensor status card', () => {
  test('GRAY before any telemetry (offline), and the dashboard opened in its own tab is standalone', () => {
    const page = loadDashboard();
    assert.equal(page.$('gltIndicator').className, 'sensor-ind gray');
    assert.equal(page.$('gltIndicator').textContent, 'Sensor offline');
    assert.equal(page.$('gltBgl').textContent, '—');
    assert.match(page.$('gltBridgeState').textContent, /Not available/);
    assert.equal(page.$('gltW9Save').disabled, true, 'nothing can be saved without the app');
  });

  test('YELLOW: valid reading with factory defaults (calibration required) — 30 m head at 50 m = 20.00 m BGL', async () => {
    const { page } = await inApp();
    liveTelemetry(page, [FACTORY_V(30)]);
    assert.equal(page.$('gltIndicator').className, 'sensor-ind yellow');
    assert.equal(page.$('gltIndicator').textContent, 'Calibration required');
    assert.equal(page.$('gltBgl').textContent, '20.00 m BGL');
    assert.equal(page.$('gltHead').textContent, '30.00 m');
    assert.equal(page.$('gltLiveV').textContent, '1.501 V');
    assert.equal(page.$('gltRawAdcV').textContent, 'Not reported (= sensor V)');
    assert.equal(page.$('gltDepth').textContent, '50.00 m');
    assert.equal(page.$('gltRange').textContent, '0–60 m (GLT500T)');
    assert.match(page.$('gltCalStatus').textContent, /REQUIRED · Factory profile/);
  });

  test('GREEN: verified calibration', async () => {
    const { page } = await inApp({ calibration: { ...factoryDefaults(), calibrationStatus: 'VALID', lastCalibrationDate: '2026-12-13T10:00:00.000Z', calibratedBy: 'Eng' }, persisted: true });
    liveTelemetry(page, [FACTORY_V(30), FACTORY_V(30), FACTORY_V(30)]);
    assert.equal(page.$('gltIndicator').className, 'sensor-ind green');
    assert.equal(page.$('gltIndicator').textContent, 'Calibration valid');
    assert.equal(page.$('gltHealth').textContent, 'Healthy');
    assert.notEqual(page.$('gltLastCal').textContent, 'Never');
  });

  test('RED: sensor fault — the reading is INVALID, never a water level', async () => {
    const { page } = await inApp({ calibration: { ...factoryDefaults(), calibrationStatus: 'VALID' }, persisted: true });
    liveTelemetry(page, [0.15]);
    assert.equal(page.$('gltIndicator').className, 'sensor-ind red');
    assert.equal(page.$('gltIndicator').textContent, 'Sensor fault');
    assert.equal(page.$('gltBgl').textContent, 'INVALID');
    assert.equal(page.$('gltHead').textContent, 'INVALID');
    assert.match(page.$('gltFaults').innerHTML, /ADC below electrical limit/);
  });

  test('fault engine in the page: sustained rail = disconnected, unstable output, dry contact loss', async () => {
    const field = { ...factoryDefaults(), activeProfile: 'field', actualZeroV: 0.82, actualSpanV: 1.5, spanReferenceHeadM: 20, calibrationOffsetV: 0.319, calibrationGain: 20 / 0.68, calibrationStatus: 'VALID' };
    const a = await inApp({ calibration: field, persisted: true });
    liveTelemetry(a.page, [0.01, 0.0, 0.01, 0.0, 0.01]);
    assert.match(a.page.$('gltFaults').innerHTML, /Sensor disconnected/);
    const b = await inApp({ calibration: field, persisted: true });
    liveTelemetry(b.page, [1.1, 1.3, 1.1, 1.3, 1.2]);
    assert.match(b.page.$('gltFaults').innerHTML, /Output unstable/);
    const c = await inApp({ calibration: field, persisted: true });
    liveTelemetry(c.page, [0.7]);
    assert.match(c.page.$('gltFaults').innerHTML, /Hydrostatic contact loss \/ dry warning/);
    assert.equal(c.page.$('gltBgl').textContent, 'INVALID');
    assert.match(c.page.$('gltFaults').innerHTML, /\+0\.319 V offset/, 'accepted zero deviation stays visible');
  });

  test('water above ground: negative BGL shown with a warning badge, not clamped', async () => {
    const { page } = await inApp({ calibration: { ...factoryDefaults(), installationDepthM: 10, calibrationStatus: 'VALID' }, persisted: true });
    liveTelemetry(page, [FACTORY_V(12)]);
    assert.equal(page.$('gltBgl').textContent, '-2.00 m BGL');
    assert.equal(page.$('gltBglBadge').classList.contains('hidden'), false);
    assert.match(page.$('gltBglBadge').textContent, /above ground level by 2\.00 m/);
  });

  test('GRAY again when the live link to the backend drops, or the controller goes offline', async () => {
    const { page, parent } = await inApp({ calibration: { ...factoryDefaults(), calibrationStatus: 'VALID' }, persisted: true });
    liveTelemetry(page, [FACTORY_V(30)]);
    assert.equal(page.$('gltIndicator').textContent, 'Calibration valid');
    parent.live(page, 'status', { siteTopic: SITE, status: 'offline', retained: false });
    assert.equal(page.$('gltIndicator').className, 'sensor-ind gray');
    parent.live(page, 'status', { siteTopic: SITE, status: 'online', retained: false });
    assert.equal(page.$('gltIndicator').textContent, 'Calibration valid');
    parent.live(page, 'link', { connected: false });
    page.advance(5000);
    assert.equal(page.$('gltIndicator').className, 'sensor-ind gray');
    assert.equal(page.$('gltBgl').textContent, '—');
  });
});

// ─── Bridge (dashboard side) ─────────────────────────────────────────────────

describe('postMessage channel — dashboard side', () => {
  test('announces itself with no data, then loads the active site through the app', async () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent });
    assert.deepEqual(parent.posted[0], { message: { channel: CH, v: 1, type: 'ready' }, targetOrigin: '*' });
    assert.equal(parent.requests.length, 0, 'no request before the app says hello');
    parent.reply(page, { channel: CH, v: 1, type: 'hello', canEdit: true });
    await flush();
    parent.answer(page, 'status', { broker: { configured: true, connected: true, state: 'connected', prefix: PREFIX }, sites: [{ siteTopic: SITE, siteId: 'bw3', status: 'online' }] });
    await flush();
    const load = parent.pendingRequest('load');
    assert.equal(load.targetOrigin, APP, 'requests go only to the pinned app origin');
    assert.deepEqual(Object.keys(load.message).sort(), ['action', 'channel', 'requestId', 'siteKey', 'type', 'v']);
    assert.equal(load.message.action, 'load');
    assert.equal(load.message.siteKey, SITE);
    parent.reply(page, { channel: CH, v: 1, type: 'response', requestId: load.message.requestId, action: 'load', ok: true, status: 200,
      data: { siteKey: SITE, persisted: true, canEdit: true, calibration: { ...factoryDefaults(), activeProfile: 'field', actualZeroV: 0.82, actualSpanV: 1.5, spanReferenceHeadM: 20, calibrationOffsetV: 0.319, calibrationGain: 29.4118, calibrationStatus: 'VALID', lastCalibrationDate: '2026-12-13T10:00:00.000Z', calibratedBy: 'Eng' } } });
    await flush();
    assert.equal(page.$('gltpZero').textContent, '0.820 V');
    assert.equal(page.$('gltpSpan').textContent, '1.500 V');
    assert.equal(page.$('gltpOffset').textContent, '+0.319 V');
    assert.equal(page.$('gltpGain').textContent, '29.4118 m/V');
    assert.equal(page.$('gltpStatus').textContent, 'VALID');
    assert.equal(page.$('gltpFactoryZero').textContent, '0.501 V');
    assert.equal(page.$('gltpFactoryFs').textContent, '2.500 V');
    assert.equal(page.$('gltProfileField').className, 'active');
    assert.equal(page.$('gltBridgeState').textContent, 'Saved calibration loaded');
    const js = dashboardHtml();
    assert.doesNotMatch(js.slice(js.indexOf('<script>')), /localStorage\.setItem\([^)]*glt|Authorization|Bearer|getAccessToken/, 'no token, no storage of calibration');
  });

  test('ignores messages that are not from its parent, from another origin, or off-channel', async () => {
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
    assert.match(page.$('gltBridgeState').textContent, /Not available/);
    parent.reply(page, { channel: CH, v: 1, type: 'hello', canEdit: true });
    await flush();
    assert.equal(parent.requests.length, 1, 'a late hello from the app still connects');
  });

  test('operators: save, restore and profile switch are disabled (the API refuses them anyway)', async () => {
    const { page } = await inApp({ canEdit: false });
    for (const id of ['gltW9Save', 'gltRestore', 'gltProfileFactory', 'gltProfileField']) {
      assert.equal(page.$(id).disabled, true, id);
      assert.match(page.$(id).title, /engineers and administrators/);
    }
  });
});

// ─── Wizard ──────────────────────────────────────────────────────────────────

describe('10-step calibration wizard', () => {
  const type = (page, id, value) => { page.$(id).value = String(value); page.$(id).dispatch('input'); };
  const tick = (page, id, on = true) => { page.$(id).checked = on; page.$(id).dispatch('change'); };

  test('navigation is free (non-blocking)', async () => {
    const { page } = await inApp();
    assert.equal(page.$('gltWz1').classList.contains('hidden'), false);
    page.$('gltWzNav7').click();
    assert.equal(page.$('gltWz7').classList.contains('hidden'), false);
    assert.equal(page.$('gltWz1').classList.contains('hidden'), true);
    assert.equal(page.$('gltWzState').textContent, 'Step 7 of 10');
    page.$('gltWzNext').click();
    assert.equal(page.$('gltWzState').textContent, 'Step 8 of 10');
    page.$('gltWzBack').click(); page.$('gltWzBack').click();
    assert.equal(page.$('gltWzState').textContent, 'Step 6 of 10');
  });

  test('Step 2 supply check: 5.00 V DC passes, 2.5 V fails', async () => {
    const { page } = await inApp();
    type(page, 'gltW2Supply', '5.00');
    assert.match(page.$('gltW2Result').textContent, /5\.00 V DC is within 3–5 V DC/);
    type(page, 'gltW2Supply', '2.5');
    assert.match(page.$('gltW2Result').textContent, /outside 3–5 V DC/);
  });

  test('Step 4: stable capture, and a 0.82 V zero shows the +0.319 V factory-deviation warning', async () => {
    const { page } = await inApp();
    liveTelemetry(page, [0.82, 0.821, 0.82, 0.819, 0.82]);
    page.$('gltW4Capture').click();
    assert.equal(page.$('gltW4Zero').value, '0.820');
    assert.match(page.$('gltW4State').textContent, /Captured zero V0 = 0\.820 V \(mean of 5 samples/);
    assert.equal(page.$('gltW4Deviation').classList.contains('hidden'), false);
    assert.match(page.$('gltW4DeviationText').textContent, /0\.820 V does not match factory zero 0\.501 V \(\+0\.319 V offset\)/);
  });

  test('Step 4 refuses to capture an unstable zero', async () => {
    const { page } = await inApp();
    liveTelemetry(page, [0.8, 0.9, 0.8, 0.9, 0.85]);
    page.$('gltW4Capture').click();
    assert.equal(page.$('gltW4Zero').value, '');
    assert.match(page.$('gltW4State').textContent, /unstable/);
  });

  test('Step 5 gates Step 6: span capture is blocked without a valid H1', async () => {
    const { page } = await inApp();
    assert.equal(page.$('gltW6Capture').disabled, true);
    assert.match(page.$('gltW6State').textContent, /blocked until a valid reference head/);
    type(page, 'gltW5Head', '0');
    assert.equal(page.$('gltW6Capture').disabled, true);
    type(page, 'gltW5Head', '75');
    assert.equal(page.$('gltW6Capture').disabled, true);
    type(page, 'gltW5Head', '20');
    assert.equal(page.$('gltW6Capture').disabled, false);
  });

  test('Steps 7–10: coefficients, validation, confirmed save through the app, report', async () => {
    const { page, parent } = await inApp();
    liveTelemetry(page, [1.16, 1.16, 1.16]);
    type(page, 'gltW4Zero', '0.82');
    type(page, 'gltW5Head', '20');
    type(page, 'gltW6Span', '1.5');
    type(page, 'gltW7Cable', '55');
    assert.equal(page.$('gltW7Offset').textContent, '+0.319 V');
    assert.equal(page.$('gltW7Gain').textContent, '29.4118 m/V');
    assert.equal(page.$('gltW7Head').textContent, '10.00 m');
    assert.equal(page.$('gltW7Preview').textContent, '40.00 m BGL');

    page.$('gltWzNav8').click();
    assert.match(page.$('gltW8Results').innerHTML, /Confirm that the sensor was in open air/);

    // Save without the deviation acknowledgement and the operator confirmation: refused locally.
    const before = parent.requests.length;
    page.$('gltW9Save').click();
    await flush();
    assert.equal(parent.requests.length, before, 'nothing sent');
    assert.match(page.$('gltW9Errors').innerHTML, /Tick the operator confirmation/);
    assert.match(page.$('gltW9Errors').innerHTML, /deviates from factory zero/);

    tick(page, 'gltW4Ack');
    tick(page, 'gltW9Confirm');
    page.$('gltWzNav8').click();
    assert.match(page.$('gltW8Results').innerHTML, /All calibration checks passed/);
    page.$('gltW9Save').click();
    await flush();
    const save = parent.requests.at(-1);
    assert.equal(save.message.action, 'save');
    assert.equal(save.targetOrigin, APP);
    assert.deepEqual(save.message.calibration, {
      activeProfile: 'field', actualZeroV: 0.82, actualSpanV: 1.5, spanReferenceHeadM: 20, installationDepthM: 50, cableLengthM: 55, notes: '', zeroDeviationAcknowledged: true,
    });
    const saved = { ...factoryDefaults(), ...save.message.calibration, calibrationOffsetV: 0.319, calibrationGain: 20 / 0.68, calibrationStatus: 'VALID', lastCalibrationDate: '2026-12-13T10:00:00.000Z', calibratedBy: 'Eng' };
    delete saved.zeroDeviationAcknowledged;
    parent.reply(page, { channel: CH, v: 1, type: 'response', requestId: save.message.requestId, action: 'save', ok: true, status: 200,
      data: { siteKey: SITE, persisted: true, canEdit: true, calibration: saved, reportText: 'GLT500T SENSOR CALIBRATION REPORT\nSite: spaceauto/gw/bw3' } });
    await flush();
    assert.equal(page.$('gltW9State').textContent, 'Saved · VALID');
    assert.equal(page.$('gltWzState').textContent, 'Step 10 of 10');
    assert.match(page.$('gltReport').textContent, /GLT500T SENSOR CALIBRATION REPORT/);
    assert.equal(page.$('gltpStatus').textContent, 'VALID');
    assert.equal(page.$('gltIndicator').className, 'sensor-ind green');
    assert.equal(page.$('gltBgl').textContent, '40.00 m BGL');
  });

  test('a server refusal is shown, not hidden', async () => {
    const { page, parent } = await inApp();
    page.$('gltW4Zero').value = '0.5'; page.$('gltW4Zero').dispatch('input');
    page.$('gltW5Head').value = '20'; page.$('gltW5Head').dispatch('input');
    page.$('gltW6Span').value = '1.2'; page.$('gltW6Span').dispatch('input');
    page.$('gltW9Confirm').checked = true;
    page.$('gltW9Save').click();
    await flush();
    const save = parent.requests.at(-1);
    parent.reply(page, { channel: CH, v: 1, type: 'response', requestId: save.message.requestId, action: 'save', ok: false, status: 403, data: { code: 'FORBIDDEN', error: 'Insufficient permissions', message: 'Only engineers and administrators can change sensor calibration.' } });
    await flush();
    assert.equal(page.$('gltW9State').textContent, 'Not saved');
    assert.match(page.$('gltW9Errors').innerHTML, /Only engineers and administrators/);
  });

  test('pressing Factory on an unverified factory profile saves it as verified; a verified one is left alone', async () => {
    const { page, parent } = await inApp({ calibration: { ...factoryDefaults(), installationDepthM: 42, cableLengthM: 60 }, persisted: true });
    const n = parent.requests.length;
    page.$('gltProfileFactory').onclick();
    await flush();
    const save = parent.requests.at(-1);
    assert.equal(parent.requests.length, n + 1);
    assert.equal(save.message.action, 'save');
    assert.deepEqual(save.message.calibration, { activeProfile: 'factory', installationDepthM: 42, cableLengthM: 60, notes: '' });
    const verified = await inApp({ calibration: { ...factoryDefaults(), calibrationStatus: 'VALID' }, persisted: true });
    const m = verified.parent.requests.length;
    verified.page.$('gltProfileFactory').onclick();
    await flush();
    assert.equal(verified.parent.requests.length, m, 'no request');
  });

  test('restore factory asks first, then calls the app; there is no device-sync command (v2.0.1 has only WIRE / CORRECTION)', async () => {
    const { page, parent } = await inApp({ calibration: { ...factoryDefaults(), activeProfile: 'field', actualZeroV: 0.6, actualSpanV: 1.4, spanReferenceHeadM: 20, calibrationStatus: 'VALID' }, persisted: true });
    page.$('gltRestore').onclick();
    await flush();
    const restore = parent.requests.at(-1);
    assert.equal(restore.message.action, 'restore');
    assert.equal(restore.message.siteKey, SITE);
    assert.equal(restore.message.calibration, undefined);
    assert.equal(page.run("document.getElementById('gltSync')"), null);
    assert.doesNotMatch(dashboardHtml(), /GLT500T_CAL=/);
  });
});

// ─── Bridge (wrapper side) ───────────────────────────────────────────────────

describe('postMessage channel — SCADA wrapper (lib/groundCalibrationBridge.ts)', async () => {
  const B = await import('../src/lib/groundCalibrationBridge.ts');
  const req = (o = {}) => ({ channel: B.BRIDGE_CHANNEL, v: 1, type: 'request', requestId: 'r1_x', action: 'load', siteKey: SITE, ...o });

  test('schema: only exact, typed messages are accepted', () => {
    assert.deepEqual(B.parseBridgeMessage({ channel: B.BRIDGE_CHANNEL, v: 1, type: 'ready' }), { type: 'ready' });
    assert.deepEqual(B.parseBridgeMessage(req()), { type: 'request', requestId: 'r1_x', action: 'load', siteKey: SITE });
    const bad = [
      null, 'x', [], req({ channel: 'x' }), req({ v: 2 }), req({ type: 'hello' }), req({ action: 'delete' }), req({ requestId: 'a b' }),
      req({ siteKey: '../etc' }), req({ siteKey: 'a/#' }), req({ extra: 1 }), req({ calibration: {} }),
      req({ action: 'save', calibration: { actualZeroV: '0.8' } }), req({ action: 'save', calibration: { token: 'x' } }),
      req({ action: 'save', calibration: { activeProfile: 'mixed' } }), req({ action: 'save', calibration: { notes: 'x'.repeat(1001) } }),
      req({ action: 'save', calibration: { actualZeroV: Infinity } }), req({ action: 'save', calibration: { notes: 'x'.repeat(9000) } }),
      { channel: B.BRIDGE_CHANNEL, v: 1, type: 'ready', x: 1 },
    ];
    for (const m of bad) assert.equal(B.parseBridgeMessage(m), null, JSON.stringify(m)?.slice(0, 80));
    const ok = B.parseBridgeMessage(req({ action: 'save', calibration: { activeProfile: 'field', actualZeroV: 0.82, actualSpanV: 1.5, spanReferenceHeadM: 20, installationDepthM: 50, cableLengthM: 55, notes: 'n', zeroDeviationAcknowledged: true } }));
    assert.equal(ok.calibration.actualZeroV, 0.82);
  });

  function harness({ role = true } = {}) {
    const frame = { posted: [], postMessage(m, o) { this.posted.push({ m, o }); } };
    const calls = [];
    const bridge = B.createCalibrationBridge({
      getFrameWindow: () => frame,
      apiFetch: async (url, init) => {
        calls.push({ url, init });
        return { status: 200, json: async () => ({ siteKey: SITE, persisted: false, calibration: { activeProfile: 'factory' }, canEdit: role, token: 'SECRET', user: { email: 'x' } }) };
      },
      endpoints: { calibration: (k) => `https://api.example/api/ground-monitoring/calibration/${encodeURIComponent(k)}`, restore: (k) => `https://api.example/api/ground-monitoring/calibration/${encodeURIComponent(k)}/restore-factory` },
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

  test('load / save / restore map to GET / PUT / POST via apiFetch; replies carry only API data', async () => {
    const { frame, calls, bridge } = harness();
    bridge.onMessage({ source: frame, origin: 'null', data: req() });
    bridge.onMessage({ source: frame, origin: 'null', data: req({ requestId: 'r2', action: 'save', calibration: { activeProfile: 'factory', installationDepthM: 40, cableLengthM: 50 } }) });
    bridge.onMessage({ source: frame, origin: 'null', data: req({ requestId: 'r3', action: 'restore' }) });
    await flush();
    assert.deepEqual(calls.map((c) => [c.init.method, c.url]), [
      ['GET', 'https://api.example/api/ground-monitoring/calibration/capuf%2Fglt500t%2Fbw3'],
      ['PUT', 'https://api.example/api/ground-monitoring/calibration/capuf%2Fglt500t%2Fbw3'],
      ['POST', 'https://api.example/api/ground-monitoring/calibration/capuf%2Fglt500t%2Fbw3/restore-factory'],
    ]);
    assert.deepEqual(JSON.parse(calls[1].init.body), { activeProfile: 'factory', installationDepthM: 40, cableLengthM: 50 });
    for (const c of calls) assert.equal(c.init.headers?.Authorization, undefined, 'apiFetch adds the token, not the bridge');
    const replies = frame.posted.filter((p) => p.m.type === 'response');
    assert.equal(replies.length, 3);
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
    assert.match(page, /window\.addEventListener\('message'/);
    assert.match(page, /const GROUND_MONITORING_SANDBOX = 'allow-scripts allow-forms allow-modals allow-downloads';/);
    assert.doesNotMatch(page, /['"`][^'"`\n]*allow-same-origin/);
    const code = (page + src('../src/lib/groundCalibrationBridge.ts')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /getAccessToken|localStorage|Bearer|Authorization/, 'no token handling outside apiFetch');
  });
});

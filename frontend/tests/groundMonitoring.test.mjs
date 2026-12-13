// SCADA › Ground Monitoring: the GLT500T groundwater SCADA dashboard in public/ground-monitoring/, the
// authenticated wrapper page and its bridge (lib/groundCalibrationBridge.ts), navigation / breadcrumb,
// the frame headers (only /ground-monitoring/* may be framed, and only by this origin) and the dashboard
// sandbox: no allow-same-origin, no network access (connect-src 'none'), no third-party scripts.
// The dashboard runs in a vm with the real page script; the SpaceIoT app's side of the postMessage
// channel is played by fakeParent() (status / watch / command answers, Socket.IO 'live' events).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import './helpers/tsResolve.mjs';
import {
  loadDashboard, fakeParent, connectApp, flush, dashboardHtml, inlineScript, PREFIX, BROKER_UP,
} from './helpers/groundMonitoringPage.mjs';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const require = createRequire(import.meta.url);
const CH = 'spaceiot.gm.calibration';
const APP = 'https://iot.spaceautotech.com';

describe('Ground Monitoring', () => {
  test('the dashboard is served from its own public folder', () => {
    const file = new URL('../public/ground-monitoring/index.html', import.meta.url);
    assert.ok(existsSync(file), 'public/ground-monitoring/index.html exists');
    const html = readFileSync(file, 'utf8');
    assert.match(html, /^<!doctype html>/i);
    assert.match(html, /<title>[^<]+<\/title>/);
  });

  test('authenticated wrapper page: Ground Monitoring module, titled iframe, fullscreen (no bare new-tab link)', () => {
    const page = src('../src/app/scada/ground-monitoring/page.tsx');
    assert.match(page, /const GROUND_MONITORING_SRC = '\/ground-monitoring\/index\.html';/);
    assert.match(page, /<RoleGuard permission="scada" subpage="ground_monitoring" showDenied>/);
    assert.match(page, /<iframe\s+src=\{GROUND_MONITORING_SRC\}\s+title="Ground Monitoring"/);
    assert.match(page, /requestFullscreen/);
    assert.doesNotMatch(page, /target="_blank"/, 'a new tab would have no app bridge and show no data');
    assert.doesNotMatch(page, /NEXT_PUBLIC_GROUND_MONITORING_CONTROLS|controls=demo/, 'the public-broker demo switch is gone');
  });

  test('sidebar item under SCADA and SCADA › Ground Monitoring breadcrumb', () => {
    const sidebar = src('../src/components/AppSidebar.tsx');
    assert.match(sidebar, /\{ label: 'Ground Monitoring', href: '\/scada\/ground-monitoring', icon: Droplets, permission: 'scada', module: 'scada\.ground_monitoring' \}/);
    const topbar = src('../src/components/AppTopBar.tsx');
    const entry = topbar.indexOf("{ prefix: '/scada/ground-monitoring', label: 'Ground Monitoring', icon: Droplets, parent: { label: 'SCADA', href: '/scada' } }");
    assert.ok(entry > 0, 'route meta entry');
    assert.ok(entry < topbar.indexOf("{ prefix: '/scada',"), "must come before the generic '/scada' entry (first match wins)");
  });

  test('next.config.js: everything stays DENY except /ground-monitoring/*, which only this origin may frame', async () => {
    // next.config.js exports the function form (phase-aware API URL check); dev phase = plain config.
    const config = require('../next.config.js')('phase-development-server');
    const rules = await config.headers();
    const valueFor = (source, key) => rules.find((r) => r.source === source)?.headers.find((h) => h.key === key)?.value;
    assert.equal(valueFor('/:path((?!ground-monitoring/).*)', 'X-Frame-Options'), 'DENY');
    assert.equal(valueFor('/ground-monitoring/:path*', 'X-Frame-Options'), 'SAMEORIGIN');
    const gmCsp = valueFor('/ground-monitoring/:path*', 'Content-Security-Policy');
    assert.match(gmCsp, /(^|; )frame-ancestors 'self'(;|$)/);
    assert.equal(gmCsp, require('../next.config.js').GROUND_MONITORING_CSP);
    const frameRules = rules.filter((r) => r.headers.some((h) => h.key === 'X-Frame-Options'));
    assert.equal(frameRules.length, 2, 'no other X-Frame-Options rule');
    assert.ok(valueFor('/:path*', 'X-Content-Type-Options'), 'nosniff still applies everywhere');
  });

  test('vercel.json mirrors the same frame rules', () => {
    const vercel = JSON.parse(src('../vercel.json'));
    const valueFor = (source, key) => vercel.headers.find((r) => r.source === source)?.headers.find((h) => h.key === key)?.value;
    assert.equal(valueFor('/((?!ground-monitoring/).*)', 'X-Frame-Options'), 'DENY');
    assert.equal(valueFor('/ground-monitoring/(.*)', 'X-Frame-Options'), 'SAMEORIGIN');
    assert.equal(valueFor('/ground-monitoring/(.*)', 'Content-Security-Policy'), require('../next.config.js').GROUND_MONITORING_CSP, 'same dashboard CSP as next.config.js');
    assert.equal(vercel.headers.filter((r) => r.headers.some((h) => h.key === 'X-Frame-Options')).length, 2);
    // Same path semantics as path-to-regexp's compiled form.
    const deny = /^\/((?!ground-monitoring\/).*)$/;
    for (const p of ['/', '/scada', '/scada/ground-monitoring', '/login', '/ground-monitoringX']) assert.ok(deny.test(p), p);
    assert.equal(deny.test('/ground-monitoring/index.html'), false);
  });
});

// The dashboard's own inline script runs in node:vm (tests/helpers/groundMonitoringPage.mjs) with a
// fake Paho client: the tests play the broker and the controller. No broker or device is contacted.

describe('GM-02 — the dashboard never shares the app origin', () => {
  const page = src('../src/app/scada/ground-monitoring/page.tsx');
  const sandboxValue = () => (page.match(/const GROUND_MONITORING_SANDBOX = '([^']*)'/) || [])[1];

  test('the iframe is sandboxed: scripts and forms, never allow-same-origin', () => {
    assert.match(page, /sandbox=\{GROUND_MONITORING_SANDBOX\}/);
    const tokens = sandboxValue().split(/\s+/);
    assert.ok(tokens.includes('allow-scripts') && tokens.includes('allow-forms'), tokens.join(' '));
    for (const forbidden of ['allow-same-origin', 'allow-top-navigation', 'allow-popups-to-escape-sandbox']) {
      assert.equal(tokens.includes(forbidden), false, forbidden);
    }
    assert.doesNotMatch(page, /['"`][^'"`\n]*allow-same-origin/, 'not in any string literal of the page');
  });

  test('opened in its own tab it is sandboxed too (CSP sandbox header, same tokens as the iframe)', () => {
    const { GROUND_MONITORING_CSP } = require('../next.config.js');
    const directive = GROUND_MONITORING_CSP.split('; ').find((d) => d.startsWith('sandbox '));
    assert.ok(directive, 'sandbox directive');
    assert.deepEqual(directive.split(' ').slice(1).sort(), sandboxValue().split(' ').sort());
    assert.doesNotMatch(GROUND_MONITORING_CSP, /allow-same-origin/);
  });

  test('dashboard CSP: self-hosted scripts only and no network access at all (connect-src none)', () => {
    const { GROUND_MONITORING_CSP } = require('../next.config.js');
    const d = Object.fromEntries(GROUND_MONITORING_CSP.split('; ').map((x) => { const [k, ...v] = x.split(' '); return [k, v]; }));
    assert.deepEqual(d['default-src'], ["'none'"]);
    assert.deepEqual(d['script-src'], ["'self'", "'unsafe-inline'"]);
    assert.deepEqual(d['object-src'], ["'none'"]);
    assert.deepEqual(d['connect-src'], ["'none'"]);
    assert.doesNotMatch(GROUND_MONITORING_CSP, /emqx|script\.google|open-meteo/);
  });

  test('only the self-hosted calibration module is loaded: no CDN, no MQTT client, no vendor bundle', () => {
    const html = dashboardHtml();
    const srcs = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(srcs, ['/ground-monitoring/glt500t-calibration.js']);
    for (const s of srcs) assert.ok(existsSync(new URL(`../public${s}`, import.meta.url)), s);
    assert.doesNotMatch(html, /cdnjs|jsdelivr|unpkg|googleapis|gstatic/);
    assert.doesNotMatch(html, /createElement\(['"]script['"]\)/);
    assert.equal(existsSync(new URL('../public/ground-monitoring/vendor', import.meta.url)), false, 'Paho / Chart.js bundles removed');
  });

  test('the page has no network code and no public broker: no fetch, WebSocket, XHR, EventSource, Paho or emqx', () => {
    const html = dashboardHtml();
    const code = inlineScript(html).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /\bfetch\(|WebSocket|XMLHttpRequest|EventSource|sendBeacon|Paho|importScripts/);
    assert.doesNotMatch(html, /broker\.emqx\.io|brokerWarning|controls=demo/);
    assert.doesNotMatch(code, /localStorage|sessionStorage|getAccessToken|Authorization|Bearer|password/i);
  });
});

// ─── The dashboard (vm) ──────────────────────────────────────────────────────

const SITE = `${PREFIX}/bw3`;
const T = (extra = {}) => ({
  water_level_bgl_m: 18.42, temperature_c: 27.1, level_voltage_v: 1.234, temperature_voltage_v: 0.745, depth_m: 50,
  wire_length_m: 52, correction_m: 0.15, uptime_s: 3600, level_status: 'OK', temperature_status: 'OK',
  cal_count: 3, seq: 120, signal_csq: 21, fw: '2.0.1', ...extra,
});
async function inApp(opts = {}) {
  const parent = fakeParent(APP);
  const page = loadDashboard({ parent });
  await connectApp(page, parent, { snapshot: { status: 'online', telemetry: T(), telemetryAt: new Date(page.now()).toISOString() }, ...opts });
  return { page, parent };
}
const tele = (page, parent, extra = {}, site = SITE) => parent.live(page, 'telemetry', { siteTopic: site, retained: false, telemetry: T(extra) });

describe('dashboard ↔ app bridge', () => {
  test('in its own tab (no app around it) it says so and shows no data', () => {
    const page = loadDashboard();
    assert.equal(page.$('standalone').classList.contains('hidden'), false);
    assert.equal(page.$('lampBrokerText').textContent, 'No app');
    assert.equal(page.$('kBgl').textContent, '—');
    assert.equal(page.requests.length, 0);
  });

  test('inside the app: ready (no data) → hello → status → watch + calibration load, all to the pinned origin', async () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent });
    assert.deepEqual(parent.posted, [{ message: { channel: CH, v: 1, type: 'ready' }, targetOrigin: '*' }]);
    page.advance(6000);
    assert.equal(page.$('standalone').classList.contains('hidden'), false, 'no hello yet');
    await connectApp(page, parent);
    const actions = parent.requests.map((r) => `${r.message.action}:${r.message.siteKey ?? ''}`);
    assert.deepEqual(actions.sort(), ['load:capuf/glt500t/bw3', 'status:', 'watch:capuf/glt500t/bw3']);
    assert.ok(parent.requests.every((r) => r.targetOrigin === APP));
    assert.equal(page.$('siteSelect').value, SITE);
    assert.equal(page.$('lampBrokerText').textContent, 'Connected');
    assert.equal(page.requests.length, 0, 'the page itself never used the network');
  });

  test('messages from another window or origin, off-channel, or before hello are ignored', async () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent, location: { hostname: 'iot.spaceautotech.com', search: '', origin: APP } });
    parent.live(page, 'telemetry', { siteTopic: SITE, telemetry: T() });
    parent.reply(page, { channel: CH, v: 1, type: 'hello', canEdit: true, canCommand: true }, { from: { postMessage() {} } });
    parent.reply(page, { channel: CH, v: 1, type: 'hello', canEdit: true, canCommand: true }, { fromOrigin: 'https://evil.example' });
    parent.reply(page, { channel: 'x', v: 1, type: 'hello' });
    await flush();
    assert.equal(parent.requests.length, 0);
    assert.equal(page.$('kBgl').textContent, '—');
  });
});

describe('Live Data tab', () => {
  test('lamps, KPIs, ADS1115 / GPIO25 voltages, controller facts and the well schematic', async () => {
    const { page } = await inApp();
    assert.equal(page.$('lampController').className, 'lamp good');
    assert.equal(page.$('lampData').className, 'lamp good');
    assert.equal(page.$('kBgl').textContent, '18.42 m');
    assert.equal(page.$('kTemp').textContent, '27.1 °C');
    assert.equal(page.$('kLevelV').textContent, '1.234 V');
    assert.equal(page.$('kTempV').textContent, '0.745 V');
    assert.equal(page.$('fWire').textContent, '52.000 m');
    assert.equal(page.$('fCorr').textContent, '0.150 m');
    assert.equal(page.$('fCalCount').textContent, '3');
    assert.equal(page.$('fCsq').textContent, '21 (-71 dBm)');
    assert.equal(page.$('fFw').textContent, '2.0.1');
    assert.equal(page.$('wellBglLabel').textContent, '18.42 m BGL');
    assert.match(page.$('wellNote').textContent, /31\.58 m of water above it/);
    assert.equal(page.$('alarmBanner').classList.contains('hidden'), true);
  });

  test('the 15-minute trend keeps live readings only inside its window', async () => {
    const { page, parent } = await inApp();
    for (let i = 0; i < 5; i++) { page.advance(60_000); tele(page, parent, { water_level_bgl_m: 18 + i / 10, seq: 121 + i }); }
    assert.match(page.$('trendRange').textContent, /^6 readings · 18\.00–18\.42 m BGL$/);
    assert.equal(page.$('trendEmpty').classList.contains('hidden'), true);
    page.advance(20 * 60_000);
    tele(page, parent, { water_level_bgl_m: 19, seq: 200 });
    assert.match(page.$('trendRange').textContent, /^1 readings/);
  });

  test('alarms: LWT offline, sensor status, negative BGL (shown, not clamped), stale data; cleared and logged', async () => {
    const { page, parent } = await inApp();
    parent.live(page, 'status', { siteTopic: SITE, status: 'offline', retained: false });
    assert.equal(page.$('lampControllerText').textContent, 'Offline');
    assert.match(page.$('alarmList').innerHTML, /OFFLINE \(last will\)/);
    tele(page, parent, { level_status: 'SENSOR_FAULT', water_level_bgl_m: -1.25 });
    parent.live(page, 'status', { siteTopic: SITE, status: 'online', retained: false });
    assert.equal(page.$('alarmCount').textContent, '2');
    assert.match(page.$('alarmList').innerHTML, /Level sensor status: SENSOR_FAULT/);
    assert.match(page.$('alarmList').innerHTML, /above ground level by 1\.25 m/);
    assert.equal(page.$('kBgl').textContent, '-1.25 m', 'negative BGL is shown as is');
    tele(page, parent);
    assert.equal(page.$('alarmBanner').classList.contains('hidden'), true);
    page.advance(16 * 60_000);
    assert.match(page.$('alarmList').innerHTML, /data is stale/);
    assert.equal(page.$('lampData').className, 'lamp bad');
    const log = page.run('logRows.map((r) => r.type + ": " + r.text).join("\\n")');
    assert.match(log, /alarm: ALARM: Controller bw3 is OFFLINE/);
    assert.match(log, /alarm: Cleared: Level sensor status: SENSOR_FAULT/);
  });

  test('broker and app-link state: backend broker down and live link lost are alarms', async () => {
    const { page, parent } = await inApp();
    parent.live(page, 'broker', { configured: true, connected: false, state: 'reconnecting', prefix: PREFIX });
    assert.equal(page.$('lampBrokerText').textContent, 'Reconnecting');
    assert.match(page.$('alarmList').innerHTML, /disconnected from the Ground Monitoring broker/);
    parent.live(page, 'broker', BROKER_UP);
    parent.live(page, 'link', { connected: false });
    assert.equal(page.$('lampBrokerText').textContent, 'App link lost');
    assert.match(page.$('alarmList').innerHTML, /Live link to the SpaceIoT backend lost/);
  });

  test('events for other sites are ignored; switching sites clears the view and watches the new one', async () => {
    const { page, parent } = await inApp({ sites: [{ siteTopic: SITE, siteId: 'bw3' }, { siteTopic: `${PREFIX}/bw7`, siteId: 'bw7' }] });
    tele(page, parent, { water_level_bgl_m: 99 }, `${PREFIX}/bw7`);
    assert.equal(page.$('kBgl').textContent, '18.42 m');
    page.$('siteSelect').value = `${PREFIX}/bw7`;
    page.$('siteSelect').dispatch('change');
    await flush();
    assert.equal(page.$('kBgl').textContent, '—');
    assert.equal(parent.pendingRequest('watch').message.siteKey, `${PREFIX}/bw7`);
    page.$('siteIdInput').value = 'new-well_1';
    page.$('siteGo').click();
    await flush();
    assert.equal(parent.requests.at(-1).message.siteKey, `${PREFIX}/new-well_1`);
    page.$('siteIdInput').value = '../x';
    page.$('siteGo').click();
    assert.match(page.alerts.at(-1), /Site ID/);
  });
});

describe('Calibration tab — WIRE / CORRECTION', () => {
  test('two clicks: Send arms, Confirm sends through the app; ACK, then telemetry verifies', async () => {
    const { page, parent } = await inApp();
    assert.equal(page.$('wireInput').value, '52.000', 'prefilled from telemetry');
    assert.equal(page.$('curCorr').textContent, '0.150 m');
    page.$('wireInput').value = '55.5';
    page.$('wireSend').click();
    assert.match(page.$('wireSend').innerHTML, /Confirm WIRE=55\.500/);
    assert.equal(parent.pendingRequest('command'), undefined, 'one click sends nothing');
    page.$('wireSend').click();
    await flush();
    const req = parent.pendingRequest('command');
    assert.deepEqual(req.message.command, { key: 'WIRE', value: 55.5 });
    assert.equal(req.message.siteKey, SITE);
    assert.equal(req.targetOrigin, APP);
    parent.answer(page, 'command', { ok: true, commandId: 'cmd-1', payload: 'WIRE=55.500', topic: `${SITE}/calibration/cmd` }, { status: 202 });
    await flush();
    assert.equal(page.$('wireStepSent').className, 'good');
    assert.equal(page.$('wireSend').disabled, true, 'one command at a time');
    parent.live(page, 'ack', { siteTopic: SITE, commandId: 'cmd-1', ack: { key: 'WIRE', value: 55.5, result: 'ok', accepted: true, cal_count: 4 } });
    assert.equal(page.$('wireStepAck').className, 'good');
    assert.equal(page.$('wireStepVerify').className, 'on', 'the ACK alone is not verification');
    tele(page, parent, { wire_length_m: 55.5, cal_count: 4 });
    assert.equal(page.$('wireStepVerify').className, 'good');
    assert.match(page.$('wireState').textContent, /Verified: telemetry reports wire_length_m = 55\.500 m · cal_count 3 → 4/);
    assert.equal(page.$('wireSend').disabled, false);
  });

  test('out-of-range or non-numeric values are refused before anything is sent', async () => {
    const { page, parent } = await inApp();
    for (const [id, btn, v] of [['wireInput', 'wireSend', '0.05'], ['wireInput', 'wireSend', '1000.5'], ['corrInput', 'corrSend', '-1'], ['corrInput', 'corrSend', '60.01'], ['corrInput', 'corrSend', 'abc']]) {
      page.$(id).value = v;
      page.$(btn).click(); page.$(btn).click();
    }
    await flush();
    assert.equal(parent.pendingRequest('command'), undefined);
    assert.match(page.$('corrState').textContent, /must be a number/);
  });

  test('the confirmation expires after 10 s; changing the value disarms it', async () => {
    const { page, parent } = await inApp();
    page.$('corrInput').value = '0.2';
    page.$('corrSend').click();
    page.advance(10_001);
    assert.match(page.$('corrState').textContent, /not confirmed within 10 s/);
    page.$('corrSend').click();
    page.$('corrInput').value = '0.3';
    page.$('corrInput').dispatch('input');
    page.$('corrSend').click();
    await flush();
    assert.equal(parent.pendingRequest('command'), undefined);
  });

  test('rejected ACK, missing ACK and API refusals are shown', async () => {
    const { page, parent } = await inApp();
    const send = async (key, id, btn, value) => { page.$(id).value = String(value); page.$(btn).click(); page.$(btn).click(); await flush(); };
    await send('CORRECTION', 'corrInput', 'corrSend', 1);
    parent.answer(page, 'command', { ok: true, commandId: 'c2', payload: 'CORRECTION=1.000' });
    await flush();
    parent.live(page, 'ack', { siteTopic: SITE, commandId: 'c2', ack: { key: 'CORRECTION', value: 1, result: 'rejected', accepted: false, reason: 'busy' } });
    assert.equal(page.$('corrStepAck').className, 'bad');
    assert.match(page.$('corrState').textContent, /Rejected by the controller: busy/);

    await send('WIRE', 'wireInput', 'wireSend', 60);
    parent.answer(page, 'command', { ok: true, commandId: 'c3', payload: 'WIRE=60.000' });
    await flush();
    page.advance(60_001);
    assert.match(page.$('wireState').textContent, /No ACK within 60 s/);

    await send('WIRE', 'wireInput', 'wireSend', 61);
    parent.answer(page, 'command', { code: 'RATE_LIMITED', message: 'Too many calibration commands.' }, { ok: false, status: 429 });
    await flush();
    assert.match(page.$('wireState').textContent, /Not sent: Too many calibration commands\./);
  });

  test('operators (canCommand false) and a disconnected backend broker cannot send', async () => {
    const op = await inApp({ canCommand: false, canEdit: false });
    assert.equal(op.page.$('wireSend').disabled, true);
    assert.match(op.page.$('wireSend').title, /engineers and administrators/);
    const down = await inApp({ broker: { configured: true, connected: false, state: 'offline', prefix: PREFIX } });
    assert.equal(down.page.$('corrSend').disabled, true);
    assert.match(down.page.$('cmdAccess').textContent, /not connected to the Ground Monitoring broker/);
  });

  test('the GLT500T two-point calibration panel and 10-step wizard sit alongside, in their own sub-tab', async () => {
    const { page } = await inApp();
    page.$('tabCal').click();
    assert.equal(page.$('calFw').classList.contains('hidden'), false);
    assert.equal(page.$('calGlt').classList.contains('hidden'), true);
    page.$('calTabGlt').click();
    assert.equal(page.$('calGlt').classList.contains('hidden'), false);
    assert.ok(page.$('gltSettingsCard') && page.$('gltWizardCard') && page.$('gltWzNav10'));
    const html = dashboardHtml();
    assert.ok(html.indexOf('id="calGlt"') < html.indexOf('id="gltSettingsCard"') && html.indexOf('id="gltWizardCard"') < html.indexOf('id="log"'));
  });
});

describe('Event Log tab', () => {
  test('records link, status and command events newest first, exports CSV', async () => {
    const { page, parent } = await inApp();
    parent.live(page, 'status', { siteTopic: SITE, status: 'offline', retained: false });
    const rows = page.run('logRows');
    assert.equal(rows[0].type, 'alarm');
    assert.match(page.$('logBody').innerHTML, /Controller bw3 is OFFLINE/);
    const csv = page.run('logCsv()');
    assert.match(csv, /^time,type,event\n/);
    assert.match(csv, /,link,Connected to the SpaceIoT app\./);
    page.$('logClear').click();
    assert.equal(page.$('logCount').textContent, '0 events');
  });
});

// ─── Wrapper side of the bridge (lib/groundCalibrationBridge.ts) ─────────────

describe('SCADA wrapper bridge: live data, status and commands', async () => {
  const B = await import('../src/lib/groundCalibrationBridge.ts');
  const req = (o = {}) => ({ channel: B.BRIDGE_CHANNEL, v: 1, type: 'request', requestId: 'r1', action: 'watch', siteKey: SITE, ...o });

  function harness({ joinResult = { ok: true, siteTopic: SITE, snapshot: { telemetry: T({ secret: 'x' }), status: 'online', lastAck: { token: 'x' } }, broker: { ...BROKER_UP, password: 'p' } } } = {}) {
    const frame = { posted: [], postMessage(m, o) { this.posted.push({ m: JSON.parse(JSON.stringify(m)), o }); } };
    const calls = [];
    const joins = [];
    let left = 0;
    const bridge = B.createGroundMonitoringBridge({
      getFrameWindow: () => frame,
      apiFetch: async (url, init) => { calls.push({ url, init }); return { status: 202, json: async () => ({ ok: true, commandId: 'c1', payload: 'WIRE=52.000', token: 'SECRET' }) }; },
      endpoints: { calibration: (k) => `/cal/${k}`, restore: (k) => `/cal/${k}/r`, status: (t) => `/api/ground-monitoring/status${t ? `?topic=${encodeURIComponent(t)}` : ''}`, command: '/api/ground-monitoring/command' },
      canEdit: () => true,
      canCommand: () => true,
      live: { join: async (t) => { joins.push(t); return joinResult; }, leave: () => { left++; } },
    });
    const send = (data) => bridge.onMessage({ source: frame, origin: 'null', data });
    return { frame, calls, joins, bridge, send, left: () => left };
  }

  test('schema: status (with or without a site), watch and command; commands only WIRE / CORRECTION in range', () => {
    assert.deepEqual(B.parseBridgeMessage(req({ action: 'status', siteKey: undefined })), { type: 'request', requestId: 'r1', action: 'status' });
    assert.deepEqual(B.parseBridgeMessage(req({ action: 'command', command: { key: 'WIRE', value: 52 } })).command, { key: 'WIRE', value: 52 });
    const bad = [
      req({ siteKey: undefined }), req({ action: 'command' }), req({ action: 'command', command: { key: 'REBOOT', value: 1 } }),
      req({ action: 'command', command: { key: 'WIRE', value: '52' } }), req({ action: 'command', command: { key: 'WIRE', value: 0.01 } }),
      req({ action: 'command', command: { key: 'CORRECTION', value: 61 } }), req({ action: 'command', command: { key: 'WIRE', value: 5, retain: true } }),
      req({ action: 'watch', command: { key: 'WIRE', value: 5 } }), req({ action: 'status', siteKey: undefined, calibration: {} }), req({ siteKey: 'capuf/#' }),
    ];
    for (const m of bad) assert.equal(B.parseBridgeMessage(m), null, JSON.stringify(m));
  });

  test('watch joins the socket room and replies with a filtered snapshot; live events only for the watched site', async () => {
    const { frame, joins, bridge, send } = harness();
    bridge.pushLive('telemetry', { siteTopic: SITE, telemetry: T() });
    assert.equal(frame.posted.length, 0, 'nothing before a watch');
    send(req());
    await flush();
    assert.deepEqual(joins, [SITE]);
    const reply = frame.posted.at(-1);
    assert.equal(reply.o, '*');
    assert.equal(reply.m.ok, true);
    assert.equal(reply.m.data.snapshot.telemetry.water_level_bgl_m, 18.42);
    assert.doesNotMatch(JSON.stringify(reply.m), /secret|token|password/);
    bridge.pushLive('telemetry', { siteTopic: `${PREFIX}/other`, telemetry: T() });
    bridge.pushLive('status', { siteTopic: SITE, status: 'maybe' });
    const n = frame.posted.length;
    bridge.pushLive('telemetry', { siteTopic: SITE, retained: false, telemetry: T({ evil: '<script>' }) });
    bridge.pushLive('ack', { siteTopic: SITE, commandId: 'c1', ack: { key: 'WIRE', value: 52, result: 'ok', accepted: true, extra: 1 } });
    bridge.pushLive('broker', { ...BROKER_UP, password: 'p' });
    const live = frame.posted.slice(n).map((p) => p.m);
    assert.deepEqual(live.map((m) => m.event), ['telemetry', 'ack', 'broker']);
    assert.equal(live[0].data.telemetry.evil, undefined);
    assert.deepEqual(live[1].data.ack, { key: 'WIRE', result: 'ok', accepted: true, value: 52 });
    assert.deepEqual(live[2].data, BROKER_UP);
  });

  test('status and command go through apiFetch (GET / POST); replies are filtered', async () => {
    const { calls, frame, send } = harness();
    send(req({ requestId: 's1', action: 'status', siteKey: undefined }));
    send(req({ requestId: 's2', action: 'status' }));
    send(req({ requestId: 'c1', action: 'command', command: { key: 'CORRECTION', value: 0.15 } }));
    await flush();
    assert.deepEqual(calls.map((c) => [c.init.method, c.url]), [
      ['GET', '/api/ground-monitoring/status'], ['GET', '/api/ground-monitoring/status?topic=capuf%2Fglt500t%2Fbw3'], ['POST', '/api/ground-monitoring/command'],
    ]);
    assert.deepEqual(JSON.parse(calls[2].init.body), { topic: SITE, command: 'CORRECTION', value: 0.15 });
    for (const c of calls) assert.equal(c.init.headers?.Authorization, undefined);
    assert.doesNotMatch(JSON.stringify(frame.posted), /SECRET/);
  });

  test('a refused join is reported; after a reconnect the watched site is re-joined and a snapshot pushed', async () => {
    const refused = harness({ joinResult: { ok: false, error: 'forbidden' } });
    refused.send(req());
    await flush();
    assert.equal(refused.frame.posted.at(-1).m.status, 403);
    assert.match(refused.frame.posted.at(-1).m.data.error, /not enabled for your account/);

    const h = harness();
    h.send(req());
    await flush();
    h.bridge.onLinkChange(false);
    h.bridge.onLinkChange(true);
    await flush();
    assert.deepEqual(h.joins, [SITE, SITE]);
    const events = h.frame.posted.filter((p) => p.m.type === 'live').map((p) => [p.m.event, p.m.data.connected ?? p.m.data.siteTopic]);
    assert.deepEqual(events, [['link', false], ['link', true], ['snapshot', SITE]]);
    h.bridge.dispose();
    assert.equal(h.left(), 1);
  });

  test('the wrapper page owns the socket, forwards the four ground events and never hands the iframe a token', () => {
    const page = src('../src/app/scada/ground-monitoring/page.tsx');
    assert.match(page, /createAuthenticatedSocket\(\)/);
    for (const ev of ['groundTelemetry', 'groundStatus', 'groundAck', 'groundBroker']) assert.match(page, new RegExp(`socket\\.on\\('${ev}'`));
    assert.match(page, /socket\.emit\('joinGroundSite', t, ack\)/);
    assert.match(page, /status: API_ENDPOINTS\.GROUND_STATUS/);
    assert.match(page, /command: API_ENDPOINTS\.GROUND_COMMAND/);
    const code = page.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /getAccessToken|localStorage|Bearer|Authorization|GROUND_MQTT/);
  });
});

describe('docs', () => {
  test('the migration plan describes the backend bridge and the private broker', () => {
    const doc = readFileSync(new URL('../../docs/ground-monitoring-broker-migration.md', import.meta.url), 'utf8');
    assert.match(doc, /HiveMQ/);
    assert.match(doc, /GROUND_MQTT_URL/);
    assert.match(doc, /connect-src 'none'/);
  });
});

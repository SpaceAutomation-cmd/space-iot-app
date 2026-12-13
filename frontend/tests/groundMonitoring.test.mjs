// SCADA › Ground Monitoring: the static Groundwater Monitor V2 dashboard in
// public/ground-monitoring/, the authenticated iframe wrapper page, navigation / breadcrumb, and
// the frame headers (only /ground-monitoring/* may be framed, and only by this origin).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { loadDashboard, siteProfiles } from './helpers/groundMonitoringPage.mjs';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const require = createRequire(import.meta.url);
const MIN = 60_000;
const SITES = [
  { name: 'Borewell 3 — Plant North', topic: 'spaceauto/gw/bw3' },
  { name: 'Borewell 7 — Field East', topic: 'spaceauto/gw/bw7' },
];
const telemetry = (extra = {}) => ({
  csq: 18, uptime_s: 3600, firmware: '2.3.1', interval_minutes: 60, schedule_mode: 'interval',
  config_committed: true, wire_length_m: 30, correction_m: 0.25, level_voltage_v: 1.2,
  measurement_valid: true, water_level_bgl_m: 12.5, ...extra,
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('Ground Monitoring', () => {
  test('the dashboard is served from its own public folder', () => {
    const file = new URL('../public/ground-monitoring/index.html', import.meta.url);
    assert.ok(existsSync(file), 'public/ground-monitoring/index.html exists');
    const html = readFileSync(file, 'utf8');
    assert.match(html, /^<!doctype html>/i);
    assert.match(html, /<title>[^<]+<\/title>/);
  });

  test('authenticated wrapper page: Ground Monitoring module, titled iframe, open-in-new-tab action', () => {
    const page = src('../src/app/scada/ground-monitoring/page.tsx');
    assert.match(page, /const GROUND_MONITORING_SRC = `\/ground-monitoring\/index\.html\$\{CONTROLS_DEMO \? '\?controls=demo' : ''\}`/);
    assert.match(page, /const CONTROLS_DEMO = process\.env\.NEXT_PUBLIC_GROUND_MONITORING_CONTROLS === 'true'/);
    assert.match(page, /<RoleGuard permission="scada" subpage="ground_monitoring" showDenied>/);
    assert.match(page, /<iframe\s+src=\{GROUND_MONITORING_SRC\}\s+title="Ground Monitoring"/);
    assert.match(page, /href=\{GROUND_MONITORING_SRC\}\s+target="_blank"\s+rel="noopener noreferrer"/);
    assert.match(page, /Open Fullscreen \/ New Tab/);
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
describe('Ground Monitoring dashboard: MQTT auto-connect', () => {
  test('page load connects to the active saved site profile without any click', () => {
    const page = loadDashboard({ localStorage: siteProfiles(SITES, 1) });
    assert.equal(page.run('typeof WebSocket'), 'undefined', 'the test context has no real socket');
    assert.equal(page.clients.length, 1, 'one MQTT client created on load');
    const client = page.client;
    assert.equal(client.host, 'broker.emqx.io');
    assert.equal(client.port, 8084);
    assert.equal(client.path, '/mqtt');
    assert.equal(client.connectOptions.useSSL, true);
    assert.equal(page.header, 'Connecting…', 'header shows the broker state while it connects');
    assert.equal(page.$('connCal').textContent, 'Connecting…');
    assert.match(page.$('connect').innerHTML, /Disconnect$/, 'Field Calibration offers Disconnect');

    client.acceptConnection();
    assert.deepEqual(client.subscriptions.map((s) => s.filter), ['spaceauto/gw/bw7/#'], "the saved site's topic root");
    client.acceptSubscription();
    assert.equal(page.header, 'Checking device…', 'broker connected, device not heard yet');
    assert.equal(page.$('connCal').textContent, 'Connected to broker');

    // What the broker replays on subscribe: retained status (with the active config) and telemetry.
    client.deliver('spaceauto/gw/bw7/status', { state: 'online', config: { interval_minutes: 60, wire_length_m: 30, correction_m: 0.25 } }, { retained: true });
    client.deliver('spaceauto/gw/bw7/telemetry', telemetry(), { retained: true });
    assert.equal(page.header, 'Device Online');
    assert.equal(page.$('conn').className, 'status good');
    assert.equal(page.$('csqText').textContent, 'CSQ 18 · -77 dBm', 'signal (dBm) filled in from the retained telemetry');
    assert.equal(page.$('sig').classList.contains('stale'), false);
    assert.equal(page.$('active').textContent, 'Every 60 minute(s) · Wire 30.000 m · Correction 0.250 m', 'active field configuration filled in');
    assert.deepEqual(page.alerts, [], 'automatic connection never raises an alert');
  });

  test('the active configuration also fills in from telemetry alone', () => {
    const page = loadDashboard({ localStorage: siteProfiles(SITES, 0) });
    page.brokerAccepts().deliver('spaceauto/gw/bw3/telemetry', telemetry({ csq: 25 }));
    assert.equal(page.$('csqText').textContent, 'CSQ 25 · -63 dBm');
    assert.equal(page.$('active').textContent, 'Every 60 min · Wire 30.000 m · Correction 0.250 m');
    assert.equal(page.header, 'Device Online');
  });

  test('refresh, returning to the page and a new tab connect again; Disconnect pauses that for its own tab only', () => {
    const local = siteProfiles(SITES, 0);
    const first = loadDashboard({ localStorage: local });
    first.brokerAccepts();
    first.$('connect').click();
    assert.equal(first.client.connected, false, 'Disconnect closes the session');
    assert.equal(first.header, 'Disconnected');
    assert.equal(first.session.dump()['gwm.manualDisconnect'], '1');
    assert.match(first.$('connect').innerHTML, /Connect$/);
    first.advance(10 * MIN);
    assert.equal(first.clients.length, 1, 'no automatic reconnect after a manual Disconnect');

    // Same tab reloaded (sessionStorage survives): stays disconnected, and so does a site switch.
    const reloaded = loadDashboard({ localStorage: local, sessionStorage: first.session.dump() });
    assert.equal(reloaded.clients.length, 0);
    assert.equal(reloaded.header, 'Disconnected');
    assert.match(reloaded.$('deviceStatus').textContent, /paused in this browser tab/);
    reloaded.$('siteSelect').value = '1';
    reloaded.$('siteSelect').dispatch('change');
    assert.equal(reloaded.clients.length, 0);
    reloaded.$('connect').click();
    assert.equal(reloaded.clients.length, 1, 'Connect resumes');
    assert.equal(reloaded.session.dump()['gwm.manualDisconnect'], undefined, 'and clears the pause');

    // A new tab (fresh sessionStorage), or the page opened again later, connects on its own.
    const newTab = loadDashboard({ localStorage: local });
    assert.equal(newTab.clients.length, 1);
  });

  test('switching the site in the header connects to that site and clears the previous controller', () => {
    const page = loadDashboard({ localStorage: siteProfiles(SITES, 0) });
    const bw3 = page.brokerAccepts();
    bw3.deliver('spaceauto/gw/bw3/telemetry', telemetry({ csq: 20 }));
    assert.equal(page.header, 'Device Online');

    page.$('siteSelect').value = '1';
    page.$('siteSelect').dispatch('change');
    assert.equal(bw3.disconnects, 1, 'previous session closed');
    assert.equal(page.clients.length, 2);
    assert.equal(page.header, 'Connecting…');
    assert.equal(page.$('csqText').textContent, 'Signal —', "previous site's signal cleared");
    assert.equal(page.$('active').textContent, 'Waiting for device confirmation');
    assert.equal(page.local.dump()['gwm.activeSite'], '1');
    page.brokerAccepts();
    assert.deepEqual(page.client.subscriptions.map((s) => s.filter), ['spaceauto/gw/bw7/#']);
    assert.equal(page.header, 'Checking device…', 'device state starts again for the new site');
  });

  test('a connection that completes after a site switch is closed and ignored', () => {
    const page = loadDashboard({ localStorage: siteProfiles(SITES, 0) });
    const stale = page.client;
    page.$('siteSelect').value = '1';
    page.$('siteSelect').dispatch('change');
    stale.acceptConnection();
    assert.equal(stale.connected, false, 'late session disconnected');
    assert.equal(stale.subscriptions.length, 0, 'and never subscribed');
    assert.equal(page.header, 'Connecting…', 'the new site is still connecting');
  });

  test('saving a site profile connects to its topic; deleting one falls back to the first site', () => {
    const page = loadDashboard({ localStorage: siteProfiles(SITES, 1) });
    page.brokerAccepts();
    page.$('siteName').value = 'Borewell 9';
    page.$('topic').value = 'spaceauto/gw/bw9/';
    page.$('topic').dispatch('input');
    assert.match(page.$('connect').innerHTML, /Connect$/, 'an edited topic offers Connect to it');
    page.$('saveSite').click();
    assert.equal(JSON.parse(page.local.dump()['gwm.sites']).at(-1).topic, 'spaceauto/gw/bw9');
    page.brokerAccepts();
    assert.deepEqual(page.client.subscriptions.map((s) => s.filter), ['spaceauto/gw/bw9/#']);
    page.$('deleteSite').click();
    page.brokerAccepts();
    assert.deepEqual(page.client.subscriptions.map((s) => s.filter), ['spaceauto/gw/bw3/#']);
    assert.equal(page.$('siteNameHdr').textContent, SITES[0].name);
  });

  test('a dropped WebSocket reconnects with exponential backoff (2 s doubling to a 60 s cap), without alerts', () => {
    const page = loadDashboard({ localStorage: siteProfiles(SITES, 0) });
    page.brokerAccepts().drop();
    assert.equal(page.header, 'Reconnecting…');
    assert.equal(page.$('connCal').textContent, 'Reconnecting in 2 s');
    page.advance(1999);
    assert.equal(page.clients.length, 1);
    page.advance(1);
    assert.equal(page.clients.length, 2, 'retried after 2 s');

    for (const seconds of [4, 8, 16, 32, 60, 60]) {
      page.client.refuseConnection();
      assert.equal(page.$('connCal').textContent, `Reconnecting in ${seconds} s`);
      const before = page.clients.length;
      page.advance(seconds * 1000);
      assert.equal(page.clients.length, before + 1);
    }
    page.brokerAccepts();
    assert.deepEqual(page.client.subscriptions.map((s) => s.filter), ['spaceauto/gw/bw3/#'], 'same topic after reconnecting');
    page.client.drop();
    assert.equal(page.$('connCal').textContent, 'Reconnecting in 2 s', 'backoff resets after a good connection');
    page.fireWindow('online');
    assert.equal(page.clients.length, 9, 'browser back online: retry at once');
    assert.deepEqual(page.alerts, []);
  });

  test('backoffDelay doubles from 2 s, is capped at 60 s and has ±15 % jitter', () => {
    const page = loadDashboard();
    assert.equal(page.run('backoffDelay(0,0.5)'), 2000);
    assert.equal(page.run('backoffDelay(1,0.5)'), 4000);
    assert.equal(page.run('backoffDelay(4,0.5)'), 32000);
    assert.equal(page.run('backoffDelay(5,0.5)'), 60000);
    assert.equal(page.run('backoffDelay(0,0)'), 1700);
    assert.equal(page.run('backoffDelay(0,1)'), 2300);
    assert.equal(page.run('backoffDelay(50,1)'), 60000);
  });

  test('a missing MQTT library is reported in the header, without an alert on page load', () => {
    const page = loadDashboard({ paho: false });
    assert.equal(page.header, 'MQTT unavailable');
    assert.equal(page.$('conn').className, 'status bad');
    assert.deepEqual(page.alerts, []);
  });
});

describe('Ground Monitoring dashboard: controller online / offline', () => {
  const connected = (opts = {}) => {
    const page = loadDashboard({ localStorage: siteProfiles(SITES, 0), ...opts });
    return { page, client: page.brokerAccepts() };
  };
  const T = (s) => `spaceauto/gw/bw3${s}`;

  test('the MQTT last will ("offline" on the status topic) marks the controller Offline at once', () => {
    const { page, client } = connected();
    client.deliver(T('/telemetry'), telemetry());
    assert.equal(page.header, 'Device Online');
    assert.match(page.$('conn').title, /^Live telemetry received/);

    client.deliver(T('/status'), 'offline');
    assert.equal(page.header, 'Device Offline');
    assert.equal(page.$('conn').className, 'status bad');
    assert.equal(page.$('sig').classList.contains('stale'), true, 'signal dimmed');
    assert.equal(page.$('connCal').textContent, 'Connected to broker', 'the broker link itself is fine');
    assert.match(page.$('deviceStatus').textContent, /Field controller is offline/);

    client.deliver(T('/telemetry'), telemetry());
    assert.equal(page.header, 'Device Online', 'live telemetry after the last will: back online');
  });

  test('a broker reconnect replaying the retained last will does not undo a live "offline"', () => {
    const { page, client } = connected();
    client.deliver(T('/telemetry'), telemetry());
    page.advance(5 * MIN);
    client.deliver(T('/status'), 'offline');
    client.drop();
    page.advance(2000);
    const again = page.brokerAccepts();
    again.deliver(T('/status'), 'offline', { retained: true });
    assert.equal(page.header, 'Device Offline');
  });

  test('status payloads: plain text, JSON strings/booleans and JSON objects', () => {
    const { page, client } = connected();
    const cases = [
      ['online', 'Device Online'], ['OFFLINE', 'Device Offline'], ['"online"', 'Device Online'],
      ['{"online":false}', 'Device Offline'], ['{"connected":true}', 'Device Online'],
      ['{"status":"disconnected"}', 'Device Offline'], ['{"state":"online","rssi":-70}', 'Device Online'],
      ['false', 'Device Offline'], ['1', 'Device Online'],
    ];
    for (const [payload, expected] of cases) {
      client.deliver(T('/status'), payload);
      assert.equal(page.header, expected, payload);
    }
    client.deliver(T('/online'), 'offline');
    assert.equal(page.header, 'Device Offline', 'ROOT/online is read as a status topic too');
  });

  test('a retained "offline" (controller stopped before the page opened) wins over retained telemetry', () => {
    const { page, client } = connected();
    client.deliver(T('/status'), 'offline', { retained: true });
    client.deliver(T('/telemetry'), telemetry({ level_voltage_v: 2.9 }), { retained: true });
    assert.equal(page.header, 'Device Offline');
    assert.equal(page.$('csqText').textContent, 'CSQ 18 · -77 dBm', 'last known signal still shown');
    assert.equal(page.$('sig').classList.contains('stale'), true, 'but dimmed');
    assert.match(page.$('active').textContent, /^Every 60 min/, 'last known configuration still shown');
    assert.doesNotMatch(page.$('alarmList').innerHTML, /Live probe voltage/, 'retained data never raises a live alarm');
    assert.match(page.$('devLast').textContent, /retained/);
  });

  test('an hourly controller stays Online between readings and goes Offline once the window passes', () => {
    const { page, client } = connected();
    client.deliver(T('/telemetry'), telemetry({ interval_minutes: 60 }));
    page.advance(45 * MIN);
    assert.equal(page.header, 'Device Online', 'sleeping between scheduled readings is not offline');
    assert.match(page.$('conn').title, /^Between scheduled reports: last controller message 45 min ago \(limit 75 min\)/);
    page.advance(29 * MIN);
    assert.equal(page.header, 'Device Online', '74 min');
    page.advance(2 * MIN);
    assert.equal(page.header, 'Device Offline', '76 min: past the 60 min + 15 min window');
    assert.match(page.$('conn').title, /^No controller message for 76 min \(limit 75 min\)/);
    assert.equal(page.$('connCal').textContent, 'Connected to broker');

    client.deliver(T('/telemetry'), telemetry({ interval_minutes: 60 }));
    assert.equal(page.header, 'Device Online');
  });

  test('a short schedule uses a short window (5 min interval → 10 min limit)', () => {
    const { page, client } = connected();
    client.deliver(T('/telemetry'), telemetry({ interval_minutes: 5 }));
    page.advance(9 * MIN);
    assert.equal(page.header, 'Device Online');
    page.advance(2 * MIN);
    assert.equal(page.header, 'Device Offline');
  });

  test('nothing heard: Checking device… for one reporting window, then Offline', () => {
    const { page } = connected();
    assert.equal(page.header, 'Checking device…');
    page.advance(74 * MIN);
    assert.equal(page.header, 'Checking device…');
    page.advance(2 * MIN);
    assert.equal(page.header, 'Device Offline');
    assert.match(page.$('conn').title, /^No controller message during 76 min of listening/);
  });

  test('a retained "online" alone holds only until the window passes without a single message', () => {
    const { page, client } = connected();
    client.deliver(T('/status'), 'online', { retained: true });
    assert.equal(page.header, 'Device Online');
    page.advance(76 * MIN);
    assert.equal(page.header, 'Device Offline');
  });

  test('while the broker link is down the header shows Reconnecting…, then the device again', () => {
    const { page, client } = connected();
    client.deliver(T('/telemetry'), telemetry());
    client.drop();
    assert.equal(page.header, 'Reconnecting…', 'not "Device Offline": the dashboard cannot see the device');
    page.advance(2000);
    page.brokerAccepts();
    assert.equal(page.header, 'Device Online', 'recent evidence still holds after reconnecting');
  });

  test('echoes of our own commands are not controller activity; commands use the auto-connected session', () => {
    const { page, client } = connected();
    page.$('readNow').click();
    assert.deepEqual(client.sent, [{ topic: T('/calibration/cmd'), payload: 'READ_NOW=1' }]);
    client.deliver(T('/calibration/cmd'), 'READ_NOW=1');
    assert.equal(page.header, 'Checking device…');
    assert.doesNotMatch(page.$('deviceStatus').textContent, /non-JSON/);
  });

  test('retained command replies are shown but not acted on', () => {
    const { page, client } = connected();
    client.deliver(T('/calibration/ack'), { state: 'rebooting' }, { retained: true });
    assert.equal(page.$('controlState').textContent, 'No action sent');
    client.deliver(T('/calibration/ack'), { state: 'rebooting' });
    assert.match(page.$('controlState').textContent, /restarting/);
  });

  test('pure helpers: reporting window, status parsing, device timestamps and the liveness decision', () => {
    const page = loadDashboard();
    const now = page.now();
    assert.equal(page.run('expectedGapMs(60)'), 75 * MIN);
    assert.equal(page.run('expectedGapMs(1)'), 6 * MIN);
    assert.equal(page.run('expectedGapMs(1440)'), 30 * 60 * MIN);
    assert.equal(page.run('expectedGapMs(undefined)'), 75 * MIN);

    const status = (p) => page.run(`(r => [r.state, r.data === null ? null : typeof r.data])(readStatusPayload(${JSON.stringify(p)}))`).join('|');
    assert.equal(status('online'), 'online|');
    assert.equal(status(' Offline \n'), 'offline|');
    assert.equal(status('{"state":"offline"}'), 'offline|object');
    assert.equal(status('{"config":{"interval_minutes":30}}'), '|object');
    assert.equal(status('rebooting'), '|');

    assert.equal(page.run(`deviceTimestamp({ts:${Math.floor(now / 1000) - 60}}, ${now})`), (Math.floor(now / 1000) - 60) * 1000);
    assert.equal(page.run(`deviceTimestamp({timestamp:'2026-12-08T04:00:00Z'}, ${now})`), Date.UTC(2026, 11, 8, 4, 0));
    assert.equal(page.run(`deviceTimestamp({uptime_s:50, ts:50}, ${now})`), null, 'uptime-like numbers are not times');
    assert.equal(page.run(`deviceTimestamp({ts:${now + 60 * MIN}}, ${now})`), null, 'far-future clocks are ignored');

    const decide = (s) => page.run(`(r => r.state + '/' + r.reason)(deviceLiveness(${JSON.stringify(s)}, ${now}))`);
    const iv = { intervalMin: 60 };
    assert.equal(decide({ ...iv, status: 'offline', statusAt: 0 }), 'offline/lwt', 'retained last will');
    assert.equal(decide({ ...iv, status: 'offline', statusAt: 0, lastLiveAt: now - 1000 }), 'online/live', 'live message after a retained last will');
    assert.equal(decide({ ...iv, status: 'offline', statusAt: now - 1000, lastLiveAt: now - 5000 }), 'offline/lwt', 'last will after the last message');
    assert.equal(decide({ ...iv, lastLiveAt: now - 10_000 }), 'online/live');
    assert.equal(decide({ ...iv, lastLiveAt: now - 20 * MIN }), 'online/idle');
    assert.equal(decide({ ...iv, lastLiveAt: now - 80 * MIN }), 'offline/stale');
    assert.equal(decide({ ...iv, status: 'online', statusAt: 0, watchSince: now - 10 * MIN }), 'online/status');
    assert.equal(decide({ ...iv, status: 'online', statusAt: 0, watchSince: now - 80 * MIN }), 'offline/silent');
    assert.equal(decide({ ...iv, retainedTs: now - 10 * MIN, watchSince: now }), 'online/retained');
    assert.equal(decide({ ...iv, retainedTs: now - 3 * 60 * MIN, watchSince: now }), 'offline/stale');
    assert.equal(decide({ ...iv, watchSince: now - MIN }), 'unknown/waiting');
    assert.equal(decide({ ...iv, watchSince: now - 80 * MIN }), 'offline/silent');
    assert.equal(decide({ intervalMin: 1440, lastLiveAt: now - 20 * 60 * MIN }), 'online/idle', 'daily schedule');
  });
});

describe('Ground Monitoring dashboard: existing features still work', () => {
  test('Google Sheets history loads on start and drives the period stats and the dry-run alarm', async () => {
    const page = loadDashboard({ localStorage: siteProfiles(SITES, 0) });
    // GM-02: a plain fetch (no <script> injected), without credentials.
    assert.equal(page.body.children.filter((el) => el.tagName === 'SCRIPT').length, 0, 'no remote <script> tag');
    const sheet = page.requests.find((r) => r.url.startsWith('https://script.google.com/macros/s/'));
    assert.ok(sheet, 'fetch to the Apps Script endpoint');
    assert.equal(new URL(sheet.url).searchParams.get('callback'), null, 'no JSONP callback');
    assert.equal(sheet.init.credentials, 'omit');
    sheet.respond({
      ok: true,
      readings: [
        { timestamp: '2026-12-08T02:30:00Z', date: '08/12/2026', time: '08:00', level_voltage_v: '1.21', water_level_bgl_m: '12.100', temperature_voltage_v: '0.5', temperature_c: '26.0', status: 'valid' },
        { timestamp: '2026-12-08T03:30:00Z', date: '08/12/2026', time: '09:00', level_voltage_v: '1.20', water_level_bgl_m: '12.500', temperature_voltage_v: '0.5', temperature_c: '26.4', status: 'valid' },
      ],
    });
    await flush();
    await flush();
    await flush();
    assert.equal(page.$('historyCount').textContent, 'Showing 2 of 2 records');
    assert.equal(page.$('bgl').textContent, '12.500 m');
    assert.equal(page.$('statMax').textContent, '12.500 m');

    page.$('threshold').value = '12.2';
    page.$('threshold').dispatch('change');
    assert.equal(page.$('alarmBanner').classList.contains('hidden'), false, 'dry-run alarm raised');
    assert.match(page.$('alarmList').innerHTML, /Latest saved BGL 12\.500 m exceeds the 12\.2 m dry-run limit/);
    assert.equal(page.local.dump()['gwm.threshold'], '"12.2"');

    page.brokerAccepts().deliver('spaceauto/gw/bw3/telemetry', telemetry({ water_level_bgl_m: 13 }));
    assert.match(page.$('alarmList').innerHTML, /Live BGL 13\.000 m exceeds the 12\.2 m dry-run limit/, 'live telemetry still feeds the alarm');
  });

  test('report, export and site controls are still on the page', () => {
    const page = loadDashboard();
    for (const id of ['presetChips', 'applyCustom', 'applyDays', 'csv', 'pdf', 'refresh', 'threshold', 'alarmMute', 'saveSite', 'deleteSite', 'siteSelect']) {
      assert.ok(page.$(id), id);
    }
    assert.equal(typeof page.$('csv').onclick, 'function');
    assert.equal(typeof page.$('pdf').onclick, 'function');
  });
});

// ─── Audit Fix Batch B: GM-01 / GM-02 ─────────────────────────────────────────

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

  test('dashboard CSP: self-hosted scripts only, network limited to the broker, Apps Script and Open-Meteo', () => {
    const { GROUND_MONITORING_CSP } = require('../next.config.js');
    const d = Object.fromEntries(GROUND_MONITORING_CSP.split('; ').map((x) => { const [k, ...v] = x.split(' '); return [k, v]; }));
    assert.deepEqual(d['default-src'], ["'none'"]);
    assert.deepEqual(d['script-src'], ["'self'", "'unsafe-inline'"]);
    assert.deepEqual(d['object-src'], ["'none'"]);
    assert.deepEqual(d['connect-src'].sort(), [
      'https://api.open-meteo.com', 'https://geocoding-api.open-meteo.com', 'https://script.google.com',
      'https://script.googleusercontent.com', 'wss://broker.emqx.io:8084',
    ]);
  });

  test('Paho and Chart.js are self-hosted; no third-party <script src>, no JSONP', () => {
    const html = src('../public/ground-monitoring/index.html');
    const srcs = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(srcs, ['/ground-monitoring/vendor/paho-mqtt-1.1.0.min.js', '/ground-monitoring/vendor/chart-4.4.1.umd.js']);
    for (const s of srcs) assert.ok(existsSync(new URL(`../public${s}`, import.meta.url)), s);
    assert.doesNotMatch(html, /cdnjs|jsdelivr|unpkg/);
    assert.doesNotMatch(html, /createElement\(['"]script['"]\)/);
    assert.doesNotMatch(html, /callback=/);
  });

  test('a JSONP-wrapped Sheets answer is parsed as data, never executed', () => {
    const page = loadDashboard();
    assert.equal(page.run(`parseSheetResponse('{"ok":true,"readings":[]}').ok`), true);
    assert.equal(page.run(`parseSheetResponse('gwmcb_1({"ok":true,"readings":[1]});').readings.length`), 1);
    page.run('globalThis.__ran = false');
    assert.throws(() => page.run(`parseSheetResponse('__ran = true')`), /Unexpected response/);
    assert.equal(page.run('globalThis.__ran'), false);
  });

  test('a failed Sheets request is shown in the history table', async () => {
    const page = loadDashboard({ localStorage: siteProfiles(SITES, 0) });
    page.requests.find((r) => r.url.startsWith('https://script.google.com/')).respond('oops', { status: 500 });
    await flush(); await flush();
    assert.match(page.$('history').innerHTML, /Could not load Google Sheets: Google Sheets answered 500/);
  });
});

describe('GM-01 — public broker: warning and locked controls', () => {
  const GATED = ['air', 'applyWire', 'applyCorrection', 'commit', 'pressure', 'syncPressure', 'reboot', 'otaStart'];

  test('a warning banner names the unauthenticated public broker', () => {
    const page = loadDashboard();
    assert.match(src('../public/ground-monitoring/index.html'), /<div class="broker-warning" id="brokerWarning" role="alert">[\s\S]*Unauthenticated public MQTT broker/);
    assert.match(page.$('controlsNote').textContent, /disabled/);
  });

  test('by default calibration, configuration, restart and OTA buttons are locked and send() refuses them', () => {
    const page = loadDashboard({ localStorage: siteProfiles(SITES, 0) });
    const client = page.brokerAccepts();
    for (const id of GATED) assert.equal(page.$(id).disabled, true, id);
    for (const cmd of ['AIR_CAL=1', 'REBOOT=1', 'OTA_REQUEST=1', 'OTA_BEGIN=1,abc,mac', 'INTERVAL=60,30.000,0.000', 'ATM_PA=101325.0', 'WIRE=30.000']) {
      assert.equal(page.run(`send(${JSON.stringify(cmd)})`), false, cmd);
    }
    assert.deepEqual(client.sent, [], 'nothing published to the public broker');
    assert.ok(page.alerts.every((a) => /disabled/.test(a)));
    page.$('readNow').click();
    assert.deepEqual(client.sent.map((m) => m.payload), ['READ_NOW=1'], 'a reading request is still allowed');
  });

  test('dev/demo mode (?controls=demo or a localhost dev server) enables them, with the banner saying so', () => {
    for (const location of [{ hostname: 'iot.spaceautotech.com', search: '?controls=demo' }, { hostname: 'localhost', search: '' }]) {
      const page = loadDashboard({ localStorage: siteProfiles(SITES, 0), location });
      const client = page.brokerAccepts();
      assert.equal(page.$('reboot').disabled, false, JSON.stringify(location));
      assert.equal(page.run(`send('REBOOT=1')`), true);
      assert.deepEqual(client.sent.map((m) => m.payload), ['REBOOT=1']);
      assert.match(page.$('controlsNote').textContent, /ENABLED/);
    }
    const other = loadDashboard({ location: { hostname: 'iot.spaceautotech.com', search: '?controls=1' } });
    assert.equal(other.$('reboot').disabled, true, 'only the exact flag');
  });

  test('the migration plan exists', () => {
    const doc = readFileSync(new URL('../../docs/ground-monitoring-broker-migration.md', import.meta.url), 'utf8');
    assert.match(doc, /broker\.emqx\.io/);
    assert.match(doc, /SpaceIoT broker/);
  });
});

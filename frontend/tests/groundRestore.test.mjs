// Ground Monitoring: a page refresh repaints the last known view at once (no "No site selected" /
// "Checking" / "Waiting for telemetry" flash), then live data takes over. Covers the wrapper's restore
// cache (lib/groundCalibrationBridge.ts + lib/groundRestoreStore.ts) and the dashboard's side
// (public/ground-monitoring/index.html gmRestore), with the sandbox and CSP unchanged.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';
import { loadDashboard, fakeParent, connectApp, flush, PREFIX, BROKER_UP, START } from './helpers/groundMonitoringPage.mjs';

const B = await import('../src/lib/groundCalibrationBridge.ts');
const S = await import('../src/lib/groundRestoreStore.ts');

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const APP = 'https://iot.spaceautotech.com';
const CH = 'spaceiot.gm.calibration';
const SITE = `${PREFIX}/bw3`;
const SITE2 = `${PREFIX}/bw4`;
const T = (extra = {}) => ({
  water_level_bgl_m: 18.42, temperature_c: 27.1, level_voltage_v: 1.234, depth_m: 50,
  wire_length_m: 52, correction_m: 0.15, level_status: 'OK', temperature_status: 'OK', seq: 120, ...extra,
});
const iso = (ms) => new Date(ms).toISOString();

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

/** A wrapper bridge with a fake frame, socket link and API. */
function bridgeHarness({ store, join, now = () => START } = {}) {
  const frame = { posted: [], postMessage(m) { this.posted.push(JSON.parse(JSON.stringify(m))); } };
  const joins = [];
  const answers = {
    status: { broker: BROKER_UP, sites: [{ siteTopic: SITE, siteId: 'bw3', status: 'online', token: 'x' }, { siteTopic: 'bad/#' }] },
    load: { siteKey: SITE, persisted: true, calibration: { airZeroVoltageV: 0.512, wireLengthM: 60, casingHeightM: 0.4, correctionM: 0, waterDensityKgM3: 1000, calibrationStatus: 'VALID', nested: { x: 1 } }, history: [{ action: 'save' }], canEdit: true },
  };
  const bridge = B.createGroundMonitoringBridge({
    getFrameWindow: () => frame,
    apiFetch: async (url) => ({ status: 200, json: async () => (url.includes('status') ? answers.status : answers.load) }),
    endpoints: { calibration: (k) => `/cal/${k}`, restore: (k) => `/cal/${k}/r`, status: (t) => `/status${t ? `?t=${t}` : ''}` },
    canEdit: () => true,
    canCommand: () => true,
    live: {
      join: async (t) => {
        joins.push(t);
        return join ? join(t, joins.length) : { ok: true, siteTopic: t, snapshot: { telemetry: T(), telemetryAt: iso(START - 5000), status: 'online', statusAt: iso(START - 5000), statusReason: 'telemetry' }, broker: BROKER_UP };
      },
      leave() {},
    },
    store,
    now,
  });
  let n = 0;
  const send = (action, extra = {}) => bridge.onMessage({ source: frame, origin: 'null', data: { channel: CH, v: 1, type: 'request', requestId: `q${++n}`, action, ...extra } });
  return { bridge, frame, joins, send };
}

describe('restore state: sanitising and storage', () => {
  test('sanitizeRestoreState keeps whitelisted fields only and drops old readings (the site stays)', () => {
    const state = {
      siteTopic: SITE, savedAt: iso(START - 1000), evil: '<script>',
      sites: [{ siteTopic: SITE, siteId: 'bw3', status: 'online', token: 't' }, { siteTopic: '../x' }, 'junk'],
      broker: { ...BROKER_UP, password: 'p' },
      snapshot: { telemetry: T({ secret: 'x' }), telemetryAt: iso(START - 1000), status: 'online', statusAt: iso(START - 1000), statusReason: 'telemetry', extra: 1 },
      calibration: { siteKey: SITE, persisted: true, calibration: { wireLengthM: 60, notes: 'ok', obj: { a: 1 }, 'bad key': 1 }, dimsSaved: true, canEdit: false, token: 'x' },
    };
    const r = B.sanitizeRestoreState(state, START);
    assert.deepEqual(r.sites, [{ siteTopic: SITE, siteId: 'bw3', status: 'online' }]);
    assert.deepEqual(r.broker, BROKER_UP);
    assert.equal(r.snapshot.telemetry.secret, undefined);
    assert.equal(r.snapshot.extra, undefined);
    assert.deepEqual(r.calibration, { siteKey: SITE, persisted: true, calibration: { wireLengthM: 60, notes: 'ok' }, dimsSaved: true, canEdit: false });
    assert.doesNotMatch(JSON.stringify(r), /script|secret|password|token/);

    const old = B.sanitizeRestoreState({ ...state, savedAt: iso(START - B.RESTORE_MAX_AGE_MS - 1) }, START);
    assert.equal(old.siteTopic, SITE);
    assert.deepEqual([old.snapshot, old.broker, old.calibration], [null, null, null]);
    assert.equal(B.sanitizeRestoreState({ ...state, savedAt: iso(START + 3_600_000) }, START).snapshot, null, 'a future time is not trusted');
    assert.equal(B.sanitizeRestoreState({ siteTopic: 'capuf/#' }, START), null);
    assert.equal(B.sanitizeRestoreState({ ...state, calibration: { ...state.calibration, siteKey: SITE2 } }, START).calibration, null, 'calibration of another site');
  });

  test('the store is tied to the signed-in user and writes only its two keys', () => {
    const local = memoryStorage({ token: 'access-token-value' });
    const session = memoryStorage();
    let user = 'u1';
    const store = S.createGroundRestoreStore({ userId: () => user, local, session });
    store.save({ siteTopic: SITE, sites: [], broker: null, snapshot: null, calibration: null, savedAt: iso(START) });
    assert.deepEqual([...local.map.keys()].sort(), [S.RESTORE_SITE_KEY, 'token']);
    assert.deepEqual([...session.map.keys()], [S.RESTORE_STATE_KEY]);
    assert.equal(local.getItem('token'), 'access-token-value', 'the token entry is never touched');
    assert.equal(store.load().siteTopic, SITE);
    user = 'u2';
    assert.equal(store.load(), null, 'another account gets nothing');
    user = null;
    assert.equal(store.load(), null, 'signed out: nothing');

    user = 'u1';
    session.map.clear();
    assert.deepEqual(store.load(), { siteTopic: SITE }, 'new tab: the selected site only');
    session.setItem(S.RESTORE_STATE_KEY, '{not json');
    assert.deepEqual(store.load(), { siteTopic: SITE });

    const broken = S.createGroundRestoreStore({ userId: 'u1', local: () => { throw new Error('denied'); }, session: { getItem() { throw new Error('x'); }, setItem() { throw new Error('quota'); } } });
    assert.equal(broken.load(), null);
    broken.save({ siteTopic: SITE, sites: [], broker: null, snapshot: null, calibration: null, savedAt: null });
  });

  test('storage code stays out of the page and the bridge (no token handling there)', () => {
    const strip = (c) => c.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const store = strip(src('../src/lib/groundRestoreStore.ts'));
    assert.doesNotMatch(store, /getAccessToken|Bearer|Authorization|['"]token['"]/);
    const keys = [...store.matchAll(/\.(?:getItem|setItem|removeItem)\(([^,)]+)/g)].map((m) => m[1].trim());
    assert.deepEqual([...new Set(keys)], ['key'], 'only the keys passed in (RESTORE_SITE_KEY / RESTORE_STATE_KEY)');
    const page = strip(src('../src/app/scada/ground-monitoring/page.tsx'));
    assert.match(page, /store: browserGroundRestoreStore\(\(\) => userIdRef\.current\)/);
    assert.match(page, /window\.addEventListener\('pagehide', onPageHide\)/);
    assert.doesNotMatch(page + strip(src('../src/lib/groundCalibrationBridge.ts')), /localStorage|sessionStorage/);
  });
});

describe('wrapper bridge: remembers the last view and hands it over after a reload', () => {
  test('status, watch, calibration and live events are remembered; the next page gets them in hello', async () => {
    const local = memoryStorage();
    const session = memoryStorage();
    const store = S.createGroundRestoreStore({ userId: 'u1', local, session });
    const first = bridgeHarness({ store });
    first.bridge.hello();
    assert.equal(first.frame.posted[0].restore, undefined, 'nothing to restore on the first visit');
    first.send('status');
    first.send('load', { siteKey: SITE });
    first.send('watch', { siteKey: SITE });
    await flush();
    first.bridge.pushLive('telemetry', { siteTopic: SITE, retained: false, telemetry: T({ water_level_bgl_m: 19.01 }) });
    first.bridge.pushLive('status', { siteTopic: SITE, status: 'online', reason: 'telemetry' });
    first.bridge.pushLive('telemetry', { siteTopic: SITE2, telemetry: T({ water_level_bgl_m: 1 }) });
    first.bridge.dispose(); // unmount / pagehide writes at once

    const saved = JSON.parse(session.getItem(S.RESTORE_STATE_KEY));
    assert.equal(saved.userId, 'u1');
    assert.equal(JSON.parse(local.getItem(S.RESTORE_SITE_KEY)).siteTopic, SITE);

    const reloaded = bridgeHarness({ store });
    reloaded.bridge.hello();
    const hello = reloaded.frame.posted[0];
    assert.equal(hello.type, 'hello');
    const r = hello.restore;
    assert.equal(r.siteTopic, SITE);
    assert.deepEqual(r.sites, [{ siteTopic: SITE, siteId: 'bw3', status: 'online' }]);
    assert.deepEqual(r.broker, BROKER_UP);
    assert.equal(r.snapshot.telemetry.water_level_bgl_m, 19.01, 'the latest live reading, not the other site');
    assert.equal(r.snapshot.telemetryAt, iso(START));
    assert.equal(r.snapshot.status, 'online');
    assert.equal(r.calibration.persisted, true);
    assert.equal(r.calibration.dimsSaved, true);
    assert.equal(r.calibration.calibration.wireLengthM, 60);
    assert.equal(r.calibration.calibration.nested, undefined);
    assert.doesNotMatch(JSON.stringify(hello), /token|password|userId/);
  });

  test('a retained replay does not count as a fresh reading; switching site starts a new record', async () => {
    const session = memoryStorage();
    const store = S.createGroundRestoreStore({ userId: 'u1', session });
    const h = bridgeHarness({ store, join: (t) => ({ ok: true, siteTopic: t, snapshot: {}, broker: BROKER_UP }) });
    h.send('watch', { siteKey: SITE });
    await flush();
    h.bridge.pushLive('telemetry', { siteTopic: SITE, retained: true, telemetry: T() });
    assert.equal(h.bridge.restoreState.snapshot.telemetryAt, undefined);
    h.send('watch', { siteKey: SITE2 });
    await flush();
    assert.equal(h.bridge.restoreState.siteTopic, SITE2);
    assert.equal(h.bridge.restoreState.snapshot.telemetry, undefined, 'readings of the previous site are not carried over');
  });

  test('a watch sent before the socket connects joins on connect and pushes the snapshot', async () => {
    let connected = false;
    const h = bridgeHarness({
      join: (t) => (connected ? { ok: true, siteTopic: t, snapshot: { telemetry: T(), status: 'online' }, broker: BROKER_UP } : { ok: false, error: 'not_connected' }),
    });
    h.send('watch', { siteKey: SITE });
    await flush();
    assert.equal(h.frame.posted.at(-1).data.code, 'NOT_CONNECTED');
    assert.equal(h.bridge.watchedTopic, SITE, 'kept, to join on connect');
    connected = true;
    h.bridge.onLinkChange(true);
    await flush();
    assert.deepEqual(h.joins, [SITE, SITE]);
    const snap = h.frame.posted.at(-1);
    assert.deepEqual([snap.type, snap.event, snap.data.siteTopic, snap.data.snapshot.telemetry.water_level_bgl_m], ['live', 'snapshot', SITE, 18.42]);
  });

  test('a refusal on reconnect stops watching the site', async () => {
    const h = bridgeHarness({ join: (t, n) => (n === 1 ? { ok: true, siteTopic: t, snapshot: {}, broker: BROKER_UP } : { ok: false, error: 'not_found' }) });
    h.send('watch', { siteKey: SITE });
    await flush();
    h.bridge.onLinkChange(true);
    await flush();
    assert.equal(h.bridge.watchedTopic, null);
    assert.equal(h.frame.posted.filter((p) => p.event === 'snapshot').length, 0);
  });
});

describe('dashboard: a reload repaints the last state at once', () => {
  const restore = (over = {}) => ({
    siteTopic: SITE,
    sites: [{ siteTopic: SITE, siteId: 'bw3', status: 'online' }, { siteTopic: SITE2, siteId: 'bw4' }],
    broker: BROKER_UP,
    snapshot: { telemetry: T(), telemetryAt: iso(START - 4000), status: 'online', statusAt: iso(START - 4000), statusReason: 'telemetry' },
    calibration: null,
    savedAt: iso(START - 4000),
    ...over,
  });
  const hello = (page, parent, r) => parent.reply(page, { channel: CH, v: 1, type: 'hello', canEdit: true, canCommand: true, restore: r });

  test('before the app answers it says Connecting, never "No site selected"', () => {
    const page = loadDashboard({ parent: fakeParent(APP) });
    assert.equal(page.$('siteNameHdr').textContent, 'Connecting…');
    const standalone = loadDashboard();
    assert.equal(standalone.$('siteNameHdr').textContent, 'No site selected');
  });

  test('hello with restore: site, reading, broker and controller lamps are shown before any API answer', async () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent });
    hello(page, parent, restore());
    // Nothing answered yet: no status, no watch, no live event.
    assert.equal(page.$('siteNameHdr').textContent, `bw3 · ${SITE}`);
    assert.equal(page.$('siteSelect').value, SITE);
    assert.equal(page.$('kBgl').textContent, '18.42 m');
    assert.notEqual(page.$('kBglSub').textContent, 'Waiting for telemetry');
    assert.equal(page.$('lampBrokerText').textContent, 'Connected');
    assert.equal(page.$('lampControllerText').textContent, 'Online');
    assert.match(page.$('lampDataText').textContent, /^Live · /);

    // The live answers then arrive; the view is never cleared in between.
    await flush();
    parent.answer(page, 'status', { broker: BROKER_UP, sites: restore().sites });
    await flush();
    assert.equal(page.$('kBgl').textContent, '18.42 m');
    parent.answer(page, 'watch', { siteTopic: SITE, broker: BROKER_UP, snapshot: { telemetry: T({ water_level_bgl_m: 18.5 }), telemetryAt: iso(START), status: 'online', statusAt: iso(START) } });
    await flush();
    assert.equal(page.$('kBgl').textContent, '18.50 m');
    parent.live(page, 'telemetry', { siteTopic: SITE, retained: false, telemetry: T({ water_level_bgl_m: 18.61 }) });
    page.advance(300);
    assert.equal(page.$('kBgl').textContent, '18.61 m');
    assert.equal(parent.requests.filter((r) => r.message.action === 'watch').length, 1);
    assert.equal(page.requests.length, 0, 'still no network from the dashboard');
  });

  test('a restored calibration is shown at once and refreshed quietly (no factory-default flash)', async () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent });
    const calibration = { ...page.run('GLT500T.factoryDefaults()'), wireLengthM: 61.5, airZeroVoltageV: 0.5, airCalibratedAt: iso(START - 86400000), calibrationStatus: 'VALID' };
    hello(page, parent, restore({ calibration: { siteKey: SITE, persisted: true, calibration, dimsSaved: true } }));
    assert.equal(page.$('calWire').value, '61.50');
    assert.equal(page.$('kBglCal').textContent, 'Air calibrated');
    const states = [];
    await flush();
    parent.answer(page, 'status', { broker: BROKER_UP, sites: restore().sites });
    await flush();
    states.push(page.run('cal.state'), page.$('calWire').value);
    assert.ok(parent.pendingRequest('load'), 'the saved calibration is re-read');
    parent.answer(page, 'load', { siteKey: SITE, persisted: true, calibration: { ...calibration, wireLengthM: 62 }, history: [{ action: 'save' }], canEdit: true });
    await flush();
    assert.deepEqual(states, ['loaded', '61.50'], 'never back to factory defaults or "loading" while refreshing');
    assert.equal(page.run('cal.data.wireLengthM'), 62);
  });

  test('a restored site that left the site list falls back to the first listed site', async () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent });
    hello(page, parent, restore({ siteTopic: `${PREFIX}/gone` }));
    await flush();
    parent.answer(page, 'status', { broker: BROKER_UP, sites: [{ siteTopic: SITE2, siteId: 'bw4' }] });
    await flush();
    assert.equal(page.run('gm.topic'), SITE2);
    assert.ok(parent.pendingRequest('watch'));
    assert.equal(parent.pendingRequest('watch').message.siteKey, SITE2);
    assert.equal(page.$('kBgl').textContent, '—', 'readings of the old site are cleared');
  });

  test('watch while the app socket is still connecting keeps the view; the pushed snapshot updates it', async () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent });
    hello(page, parent, restore());
    await flush();
    parent.answer(page, 'status', { broker: BROKER_UP, sites: restore().sites });
    await flush();
    parent.answer(page, 'watch', { code: 'NOT_CONNECTED', error: 'The live link to the SpaceIoT backend is down.' }, { ok: false, status: 503 });
    await flush();
    assert.equal(page.$('kBgl').textContent, '18.42 m');
    parent.live(page, 'snapshot', { siteTopic: SITE, broker: BROKER_UP, snapshot: { telemetry: T({ water_level_bgl_m: 17.9 }), telemetryAt: iso(START), status: 'online' } });
    assert.equal(page.$('kBgl').textContent, '17.90 m');
  });

  test('a restored site this account may no longer watch drops the remembered readings', async () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent });
    hello(page, parent, restore());
    await flush();
    parent.answer(page, 'status', { broker: BROKER_UP, sites: [] });
    await flush();
    parent.answer(page, 'watch', { code: 'NOT_FOUND', error: 'not registered' }, { ok: false, status: 404 });
    await flush();
    assert.equal(page.$('kBgl').textContent, '—');
    assert.equal(page.$('lampDataText').textContent, 'No data');
  });

  test('without restore the first visit behaves as before (first listed site)', async () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent });
    await connectApp(page, parent);
    assert.equal(page.$('siteSelect').value, SITE);
  });

  test('a malformed restore is ignored', () => {
    const parent = fakeParent(APP);
    const page = loadDashboard({ parent });
    hello(page, parent, { siteTopic: 'capuf/#', snapshot: { telemetry: T() } });
    assert.equal(page.run('gm.topic'), '');
    assert.equal(page.$('kBgl').textContent, '—');
  });
});

describe('sandbox unchanged', () => {
  test('the iframe keeps its sandbox without allow-same-origin and the dashboard still has no storage or network', () => {
    const page = src('../src/app/scada/ground-monitoring/page.tsx');
    assert.match(page, /const GROUND_MONITORING_SANDBOX = 'allow-scripts allow-forms allow-modals allow-downloads';/);
    assert.doesNotMatch(page, /['"`][^'"`\n]*allow-same-origin/);
    const html = src('../public/ground-monitoring/index.html');
    const script = html.slice(html.indexOf('<script>'), html.lastIndexOf('</script>'));
    assert.doesNotMatch(script, /localStorage|sessionStorage|indexedDB|document\.cookie|\bfetch\(|WebSocket/);
    assert.match(src('../next.config.js'), /"connect-src 'none'"/);
    assert.match(src('../vercel.json'), /sandbox allow-scripts allow-forms allow-modals allow-downloads;[^"]*connect-src 'none'/);
  });
});

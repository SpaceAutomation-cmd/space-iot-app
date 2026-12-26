// SpaceIoT Command Center (/dashboard): the pure model (lib/commandCenter.ts), the Groundwater broker
// parsing (hooks/useGroundOverview.ts) and the role / security rules of the page and its hook.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';
import { loadComponent, cleanupComponents } from './helpers/componentHarness.mjs';

const C = await import('../src/lib/commandCenter.ts');
const { parseGroundBroker } = await loadComponent('hooks/useGroundOverview.ts');
after(cleanupComponents);
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const T0 = Date.UTC(2026, 11, 25, 6, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const base = { loading: false, error: null };

const ground = (over = {}) => ({
  key: `capuf/glt500t/${over.siteId ?? 'bw1'}`, id: 'g1', name: 'Well 1', siteId: 'bw1', enabled: true,
  freshness: 'LIVE', health: 'online', fault: false, reading: { water_level_bgl_m: 12, level_status: 'OK' }, telemetryAt: iso(T0),
  coordinates: null, projectId: null, plantId: null, hierarchySiteId: null, ...over,
});
const ctrl = (over = {}) => ({
  id: 'c1', name: 'Pump House', assetId: 'PH-1', link: 'live', ageMs: 1000, lastTelemetryAt: iso(T0), activeAlarms: 0, health: 'online',
  channels: [], projectId: null, plantId: null, siteId: null, projectLabel: null, plantLabel: null, siteLabel: null, ...over,
});
const fact = (m, label) => m.facts.find((f) => f.label === label)?.value;
const seg = (m, key) => m.segments.find((s) => s.key === key).count;

describe('module summaries: real counts, never invented', () => {
  test('Groundwater: live, faults, not reporting, disabled; broker down is critical', () => {
    const sites = [
      ground(), ground({ key: 'a', health: 'alarm', fault: true }), ground({ key: 'b', freshness: 'OFFLINE', health: 'offline' }),
      ground({ key: 'c', freshness: 'NO DATA', health: 'nodata', telemetryAt: null }), ground({ key: 'd', enabled: false, health: 'offline' }),
    ];
    const m = C.groundSummary({ ...base, sites, broker: { configured: true, connected: true, state: 'connected' } });
    assert.deepEqual([m.state, m.online, m.total, m.alarms, m.down], ['attention', 2, 4, 1, 2]);
    assert.deepEqual([seg(m, 'online'), seg(m, 'alarm'), seg(m, 'offline'), seg(m, 'nodata')], [1, 1, 1, 1]);
    assert.equal(fact(m, 'Disabled'), '1');
    assert.equal(fact(m, 'Broker'), 'Connected');
    const down = C.groundSummary({ ...base, sites: [ground()], broker: { configured: true, connected: false, state: 'reconnecting' } });
    assert.equal(down.state, 'critical');
    assert.equal(fact(down, 'Broker'), 'Reconnecting');
  });

  test('nothing registered is an empty state, not "healthy"; loading and errors have no numbers', () => {
    const empty = C.groundSummary({ ...base, sites: [], broker: null });
    assert.deepEqual([empty.state, empty.online, empty.total], ['empty', 0, 0]);
    assert.match(empty.note, /No groundwater sites/);
    const loading = C.controllerSummary({ loading: true, error: null, controllers: null, unackedAlarms: null, criticalAlarms: null, brokerConnected: null });
    assert.deepEqual([loading.state, loading.online, loading.total], ['loading', null, null]);
    const failed = C.manifoldSummary({ loading: false, error: 'Manifolds could not be loaded', manifolds: null, capped: false });
    assert.deepEqual([failed.state, failed.total, failed.note], ['error', null, 'Manifolds could not be loaded']);
  });

  test('4G controllers: awaiting first telemetry is not "offline"; unknown alarms are "—"; broker down is critical', () => {
    const list = [ctrl(), ctrl({ id: 'c2', link: 'stale', health: 'stale' }), ctrl({ id: 'c3', link: 'offline', health: 'offline' }), ctrl({ id: 'c4', link: 'provisioning', health: 'nodata', lastTelemetryAt: null })];
    const m = C.controllerSummary({ ...base, controllers: list, unackedAlarms: null, criticalAlarms: null, brokerConnected: true });
    assert.deepEqual([m.state, m.online, m.total, m.down], ['attention', 1, 4, 3]);
    assert.equal(fact(m, 'Unacknowledged alarms'), '—');
    assert.equal(fact(m, 'Offline / delayed'), '1 / 1');
    assert.equal(fact(m, 'Awaiting first telemetry'), '1');
    assert.equal(C.controllerSummary({ ...base, controllers: [ctrl()], unackedAlarms: 0, criticalAlarms: 0, brokerConnected: false }).state, 'critical');
    assert.equal(C.controllerSummary({ ...base, controllers: [ctrl()], unackedAlarms: 2, criticalAlarms: 1, brokerConnected: true }).state, 'critical');
    assert.equal(C.controllerSummary({ ...base, controllers: [ctrl()], unackedAlarms: 0, criticalAlarms: 0, brokerConnected: true }).state, 'ok');
    assert.equal(C.controllerSummary({ ...base, controllers: [ctrl({ link: 'provisioning', health: 'nodata' })], unackedAlarms: 0, criticalAlarms: 0, brokerConnected: true }).state, 'ok', 'only awaiting: not critical');
  });

  test('valve manifolds: fault is critical; valve and alarm totals only when every manifold reports them', () => {
    const list = [
      { id: 'm1', name: 'North', status: 'Active', valvesOn: 2, valvesTotal: 4, alarms: 0 },
      { id: 'm 2', name: 'South', status: 'Fault', valvesOn: 0, valvesTotal: 4, alarms: 1 },
    ];
    const m = C.manifoldSummary({ ...base, manifolds: list, capped: false });
    assert.deepEqual([m.state, m.online, m.total], ['critical', 1, 2]);
    assert.equal(fact(m, 'Valves on'), '2 / 8');
    assert.equal(fact(m, 'Unacknowledged alarms'), '1');
    const partial = C.manifoldSummary({ ...base, manifolds: [{ ...list[0], valvesOn: null, alarms: null }], capped: true });
    assert.equal(fact(partial, 'Valves on'), '—');
    assert.equal(fact(partial, 'Unacknowledged alarms'), '—');
    assert.match(partial.note, /first 1 manifolds/);
  });

  test('legacy and network devices: only permitted protocols count; last heard is a time', () => {
    const legacy = C.legacySummary({ ...base, devices: [{ status: 'online', lastSeen: iso(T0) }, { status: 'offline', lastSeen: iso(T0 - 60_000) }, { status: 'offline', lastSeen: null }] });
    assert.deepEqual([legacy.state, legacy.online, legacy.total, seg(legacy, 'nodata')], ['attention', 1, 3, 1]);
    assert.equal(legacy.facts.find((f) => f.label === 'Last heard').time, iso(T0));
    const net = C.networkSummary({ ...base, protocols: ['wifi', 'gsm'], devices: [
      { protocol: 'wifi', status: 'online' }, { protocol: 'gsm', status: 'error' }, { protocol: 'bluetooth', status: 'online' },
    ] });
    assert.deepEqual([net.total, net.online, net.alarms], [2, 1, 1], 'Bluetooth is not a permitted protocol here');
    assert.deepEqual(net.facts.map((f) => [f.label, f.value]), [['Wi-Fi', '1 / 1'], ['GSM', '0 / 1']]);
  });

  test('LoRaWAN / TTN: summed application statistics; malformed statistics are dropped; partial coverage is said', () => {
    assert.equal(C.parseTtnStats({ summary: { totalDevices: 3 } }), null);
    assert.equal(C.parseTtnStats({ summary: { totalDevices: -1, onlineDevices: 0, totalGateways: 0, onlineGateways: 0, recentUplinks: 0 } }), null);
    const a = C.parseTtnStats({ summary: { totalDevices: 4, onlineDevices: 3, totalGateways: 2, onlineGateways: 2, recentUplinks: 40, extra: 1 } });
    const b = { totalDevices: 1, onlineDevices: 0, totalGateways: 1, onlineGateways: 0, recentUplinks: 0 };
    const sum = C.sumTtnStats([a, null, b]);
    assert.deepEqual(sum, { totalDevices: 5, onlineDevices: 3, totalGateways: 3, onlineGateways: 2, recentUplinks: 40 });
    assert.equal(C.sumTtnStats([null]), null);
    const apps = [{ applicationId: 'a', name: 'A', isActive: true }, { applicationId: 'b', name: 'B', isActive: false }];
    const m = C.lorawanSummary({ ...base, apps, stats: sum, statsOf: 1, capped: true });
    assert.deepEqual([m.state, m.online, m.total], ['attention', 3, 5]);
    assert.equal(fact(m, 'Applications'), '1 active / 2');
    assert.equal(fact(m, 'Gateways online'), '2 / 3');
    assert.match(m.note, /first 1 of 1 active/);
    const noStats = C.lorawanSummary({ ...base, apps, stats: null, statsOf: 1, capped: false });
    assert.deepEqual([noStats.online, noStats.total, fact(noStats, 'Uplinks (1 h)')], [null, null, '—']);
    assert.equal(C.lorawanSummary({ ...base, apps: [], stats: null, statsOf: 0, capped: false }).state, 'empty');
  });
});

describe('platform roll-up', () => {
  test('totals cover modules with known counts only; null when none are known', () => {
    const g = C.groundSummary({ ...base, sites: [ground(), ground({ key: 'x', health: 'offline', freshness: 'OFFLINE' })], broker: null });
    const loading = C.manifoldSummary({ loading: true, error: null, manifolds: null, capped: false });
    assert.deepEqual(C.platformTotals([g, loading]), { online: 1, total: 2, alarms: 0, down: 1 });
    assert.deepEqual(C.platformTotals([loading]), { online: null, total: null, alarms: null, down: null });
  });

  test('health: loading, nothing to monitor, every reason listed, worst wins', () => {
    const loading = C.groundSummary({ loading: true, error: null, sites: null, broker: null });
    assert.equal(C.assessPlatform([loading], []).level, 'loading');
    const empty = C.groundSummary({ ...base, sites: [], broker: null });
    assert.equal(C.assessPlatform([empty], []).level, 'unknown');
    assert.equal(C.assessPlatform([], []).label, 'No modules enabled');
    const ok = C.groundSummary({ ...base, sites: [ground()], broker: null });
    assert.deepEqual(C.assessPlatform([ok], []), { level: 'healthy', label: 'All systems normal', reasons: ['Every monitored asset is reporting'] });
    const svc = C.serviceStatuses({ controllerBroker: false, groundBroker: null, liveLink: null });
    const bad = C.controllerSummary({ ...base, controllers: [ctrl(), ctrl({ id: 'c2', link: 'offline', health: 'offline' })], unackedAlarms: 0, criticalAlarms: 0, brokerConnected: true });
    const h = C.assessPlatform([ok, bad], svc);
    assert.equal(h.level, 'critical');
    assert.ok(h.reasons.some((r) => /Controller MQTT broker/.test(r)));
    assert.ok(h.reasons.some((r) => /4G Controllers: 1 of 2 controllers not reporting/.test(r)));
  });

  test('service chips: omitted when not applicable; broker states mapped', () => {
    assert.deepEqual(C.serviceStatuses({ controllerBroker: null, groundBroker: null, liveLink: null }), []);
    const s = C.serviceStatuses({ controllerBroker: true, groundBroker: { configured: false, connected: false, state: 'disabled' }, liveLink: false });
    assert.deepEqual(s.map((x) => [x.key, x.state, x.detail]), [['ctrl-broker', 'up', 'Connected'], ['ground-broker', 'down', 'Not configured'], ['live', 'degraded', 'Reconnecting']]);
    assert.equal(C.serviceStatuses({ controllerBroker: null, groundBroker: { configured: true, connected: false, state: 'connecting' }, liveLink: null })[0].state, 'degraded');
  });
});

describe('needs attention', () => {
  test('critical first, bounded per module, links stay inside the app', () => {
    const controllers = [1, 2, 3, 4, 5, 6].map((i) => ctrl({ id: `c${i}`, name: `C${i}`, link: i === 6 ? 'stale' : 'offline', health: 'offline', lastTelemetryAt: iso(T0 - i * 1000) }));
    const services = C.serviceStatuses({ controllerBroker: null, groundBroker: { configured: true, connected: false, state: 'disconnected' }, liveLink: null });
    const { items, more } = C.attentionItems({
      controllers, unackedAlarms: 2, criticalAlarms: 0,
      grounds: [ground({ key: 'f', name: 'Faulty', fault: true, health: 'alarm', reading: { level_status: 'ADC_MISSING' } }), ground({ key: 'o', name: 'Quiet', freshness: 'OFFLINE', health: 'offline' })],
      manifolds: [{ id: 'm/1', name: 'North', status: 'Active', valvesOn: 0, valvesTotal: 4, alarms: 2 }],
      modules: [], services,
    });
    assert.equal(more, 2, 'six controllers, four shown');
    assert.equal(items[0].severity, 'critical');
    assert.ok(items.findIndex((i) => i.severity === 'warning') > items.findLastIndex((i) => i.severity === 'critical'), 'critical before warnings');
    assert.ok(items.some((i) => i.key === 'svc:ground-broker'));
    assert.equal(items.find((i) => i.key === 'ground:f').detail, 'ADC_MISSING');
    assert.equal(items.find((i) => i.key === 'manifold:m/1').href, '/manifolds/m%2F1');
    assert.equal(items.find((i) => i.key === 'ctrl-alarms').href, '#dash-controller-alarms');
    for (const i of items) assert.match(i.href, /^(\/(?!\/)|#)/);
  });

  test('fleet-level problems and load errors of modules without per-asset detail', () => {
    const legacy = C.legacySummary({ ...base, devices: [{ status: 'offline', lastSeen: iso(T0) }] });
    const failed = C.manifoldSummary({ loading: false, error: 'Manifolds could not be loaded', manifolds: null, capped: false });
    const { items } = C.attentionItems({ modules: [legacy, failed], services: [] });
    assert.deepEqual(items.map((i) => i.key).sort(), ['err:manifolds', 'mod:legacy']);
  });
});

describe('Groundwater activity', () => {
  test('the first observation is the baseline; only real changes are events', () => {
    const first = C.groundTransitions(new Map(), [ground()], iso(T0));
    assert.equal(first.events.length, 0);
    const a = C.groundTransitions(first.next, [ground({ health: 'offline', freshness: 'OFFLINE' })], iso(T0 + 1));
    assert.deepEqual(a.events.map((e) => e.kind), ['offline']);
    const b = C.groundTransitions(a.next, [ground({ health: 'online' })], iso(T0 + 2));
    assert.deepEqual(b.events.map((e) => e.kind), ['online']);
    const c = C.groundTransitions(b.next, [ground({ health: 'alarm', fault: true })], iso(T0 + 3));
    const d = C.groundTransitions(c.next, [ground({ health: 'online' })], iso(T0 + 4));
    assert.deepEqual([c.events[0].kind, d.events[0].kind], ['fault', 'fault_cleared']);
    assert.equal(C.groundTransitions(d.next, [ground()], iso(T0 + 5)).events.length, 0);
    const item = C.groundActivity(c.events[0]);
    assert.deepEqual([item.severity, item.subject, item.href, item.source], ['critical', 'Well 1', '/scada/ground-monitoring', 'live']);
  });

  test('broker payloads are reduced to booleans and a short state word', () => {
    assert.deepEqual(parseGroundBroker({ configured: true, connected: false, state: 'reconnecting', prefix: 'x', url: 'mqtts://secret' }), { configured: true, connected: false, state: 'reconnecting' });
    assert.equal(parseGroundBroker({ configured: 'yes' }), null);
    assert.equal(parseGroundBroker({ configured: true, connected: true, state: '<b>' }).state, 'connected');
  });
});

describe('role-aware and safe by construction', () => {
  const page = src('../src/app/dashboard/page.tsx');
  const view = src('../src/components/dashboard/CommandCenter.tsx');
  const hook = src('../src/hooks/useCommandCenter.ts');
  const dir = ['CommandCenter', 'CommandCenterPanels', 'CommandCenterWidgets', 'CommandCenterCharts', 'ModuleCard', 'ActivityFeed', 'DashboardPanels', 'KpiTile'].map((f) => src(`../src/components/dashboard/${f}.tsx`)).join('\n');

  test('every module card is built only with its permission', () => {
    for (const [gate, builder] of [['canGround', 'groundSummary'], ['canControllers', 'controllerSummary'], ['canScada', 'manifoldSummary'], ['canLegacy', 'legacySummary'], ['canNetwork', 'networkSummary'], ['canTtn', 'lorawanSummary']]) {
      assert.match(view, new RegExp(`if \\(access\\.${gate}\\)[^;]*?out\\.push\\(${builder}\\(`, 's'), `${builder} behind ${gate}`);
    }
    assert.match(hook, /const canGround = overview\.canGround;/);
    assert.match(src('../src/hooks/useAssetOverview.ts'), /const canGround = canAccessModule\('scada\.ground_monitoring'\);/);
    assert.match(view, /\{\(access\.canControllers \|\| access\.canGround\) && \(\n\s+<ActivityFeed/);
    assert.match(view, /\{access\.canTickets && <TicketsPanel/);
    assert.match(view, /canAcknowledge=\{canAcknowledgeAlarms\(cc\.role\)\}/);
  });

  test('requests go through apiFetch only; no hand-built auth, no inline handlers, no HTML injection, no invented numbers', () => {
    const code = [page, hook, dir].join('\n');
    assert.doesNotMatch(code, /Authorization|Bearer|getAccessToken|localStorage/);
    assert.doesNotMatch(code, /dangerouslySetInnerHTML|innerHTML|javascript:/);
    assert.doesNotMatch(code, /\son[a-z]+="/, 'no inline event-handler attributes');
    assert.doesNotMatch(code, /Math\.random/);
    assert.doesNotMatch(hook, /\bfetch\(/);
    assert.match(hook, /apiFetch\(API_ENDPOINTS\.TTN_APPLICATIONS\)/);
    assert.match(hook, /\?period=1h/);
    assert.match(hook, /sample = active\.slice\(0, TTN_STATS_APP_LIMIT\)/);
  });

  test('the old dashboard parts and the unused 2.0 components are gone', () => {
    for (const f of ['DashboardLiveSection', 'ControllerOverview', 'AlertsPanel', 'AnalyticsChart', 'DeviceStatusGrid', 'StatsCard', 'SystemHealthMonitor', 'RecentActivity', 'ManifoldOverview', 'index']) {
      assert.throws(() => src(`../src/components/dashboard/${f}.${f === 'index' ? 'ts' : 'tsx'}`), /ENOENT/, f);
    }
    assert.match(page, /<CommandCenter \/>/);
  });
});

// ─── Regression: "Maximum update depth exceeded" on /dashboard ────────────────
// useRole() and (before the fix) useAssetOverview().retry returned new functions on every render.
// loadAll listed retry as a dependency, so each render made a new loadAll; the mount effect then ran
// again and its setRefreshing / setLastRefreshed re-rendered: an endless loop. The harness renders the
// real hooks (state, effects, Redux store) and throws when renders do not settle.
describe('Command Center hooks settle (no render loop)', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const { configureStore } = await import('@reduxjs/toolkit');
  const { mount } = await import('./helpers/hookRuntime.mjs');
  const RUNTIME = new URL('./helpers/hookRuntime.mjs', import.meta.url).href;

  const dir = mkdtempSync(join(tmpdir(), 'spaceiot-cc-'));
  const fake = (name, code) => { const f = join(dir, `${name}.mjs`); writeFileSync(f, code); return pathToFileURL(f).href; };
  globalThis.__cc = { apiCalls: 0 };
  const fakes = {
    // Like the real hook: new functions on every call, every page and module granted.
    '@/hooks/useRole': fake('useRole', 'export const useRole = () => ({ role: "admin", hasPermission: () => true, canAccessModule: () => true });'),
    '@/hooks/useMonotonicNow': fake('useMonotonicNow', 'export const useMonotonicNow = () => 1000;'),
    '@/hooks/useGroundOverview': fake('useGroundOverview', `import { useCallback, useState } from ${JSON.stringify(RUNTIME)};
      const LIVE = new Map();
      export function useGroundOverview() {
        const [, setK] = useState(0);
        const reload = useCallback(() => setK((k) => k + 1), []);
        return { sites: [], loading: false, error: null, live: LIVE, connected: true, lastEventAt: null, broker: null, truncated: false, reload };
      }`),
    '@/hooks/useAssetOverview': fake('useAssetOverview', 'export const useAssetOverview = (...a) => globalThis.__cc.useAssetOverview(...a);'),
    '@/lib/apiFetch': fake('apiFetch', 'export const apiFetch = async () => { globalThis.__cc.apiCalls++; return { ok: false, json: async () => ({}) }; };'),
  };
  const real = ['@/lib/assetOverview', '@/lib/commandCenter'];
  const overview = (transform) => loadComponent('hooks/useAssetOverview.ts', { real, fakes, transform });
  const commandCenter = (transform) => loadComponent('hooks/useCommandCenter.ts', { real, fakes, transform });

  const STATE = {
    controllers: { entries: [], alarms: { items: [], error: null }, thresholds: {}, loaded: true, loading: false, error: null, lastLoadedAt: null, brokerConnected: true, activity: { items: [] } },
    hierarchy: { tree: [], scope: {} },
    manifolds: { manifolds: [], error: null },
    networkDevices: { devices: [], error: null },
    devices: { devices: [], error: null },
  };
  const newStore = () => configureStore({ reducer: (s = STATE) => s });
  after(() => { rmSync(dir, { recursive: true, force: true }); delete globalThis.__cc; });

  test('useCommandCenter loads once and stops re-rendering', async () => {
    globalThis.__cc.useAssetOverview = (await overview()).useAssetOverview;
    const { useCommandCenter } = await commandCenter();
    globalThis.__cc.apiCalls = 0;
    const h = mount(useCommandCenter, newStore());
    const out = await h.settle();
    assert.ok(h.renders < 10, `settled after ${h.renders} renders`);
    assert.equal(globalThis.__cc.apiCalls, 3, 'one load: ticket stats + ticket list + TTN applications');
    assert.equal(out.refreshing, false);
    assert.ok(out.lastRefreshed instanceof Date);
    h.unmount();
  });

  test('useAssetOverview().retry keeps its identity across renders', async () => {
    const { useAssetOverview } = await overview();
    const seen = new Set();
    const h = mount(() => { const o = useAssetOverview(); seen.add(o.retry); return o; }, newStore());
    await h.settle();
    h.tree.retry();            // reloads the ground overview → re-render
    await h.settle();
    assert.ok(h.renders >= 2);
    assert.equal(seen.size, 1);
    h.unmount();
  });

  test('the pre-fix dependencies are caught as a render loop', async () => {
    globalThis.__cc.useAssetOverview = (await overview((s) => s
      .replace(/const retry = useCallback\(\(\) => \{([\s\S]*?)\}, \[canControllers, canGround, dispatch, reloadGround\]\);/, 'const retry = () => {$1};'))).useAssetOverview;
    const { useCommandCenter } = await commandCenter((s) => s
      .replace('if (withOverview) retryOverviewRef.current();', 'if (withOverview) overview.retry();')
      .replace('loadTtnState, loadTickets]);', 'loadTtnState, loadTickets, overview.retry]);'));
    const h = mount(useCommandCenter, newStore());
    await assert.rejects(h.settle(), /still re-rendering/);
    h.unmount();
  });
});

// ─── Dark SaaS refinement: breakdown, live trend, live table, quick actions, locations ──────────
describe('online vs offline breakdown', () => {
  test('sums real segments only; loading, failed and empty modules are left out', () => {
    const g = C.groundSummary({ ...base, sites: [ground(), ground({ key: 'x', health: 'offline', freshness: 'OFFLINE' })], broker: null });
    const c = C.controllerSummary({ ...base, controllers: [ctrl(), ctrl({ id: 'c2', link: 'stale', health: 'stale' })], unackedAlarms: 0, criticalAlarms: 0, brokerConnected: true });
    const loading = C.manifoldSummary({ loading: true, error: null, manifolds: null, capped: false });
    const failed = C.legacySummary({ loading: false, error: 'x', devices: null });
    const empty = C.networkSummary({ ...base, devices: [], protocols: ['wifi'] });
    const b = C.statusBreakdown([g, c, loading, failed, empty]);
    assert.equal(b.total, 4);
    assert.deepEqual(b.slices.map((s) => [s.key, s.count]), [['online', 2], ['alarm', 0], ['stale', 1], ['offline', 1], ['nodata', 0]]);
    assert.deepEqual(b.modules.map((m) => [m.key, m.online, m.total]), [['ground', 1, 2], ['controllers', 1, 2]]);
    assert.equal(C.statusBreakdown([loading, empty]).total, 0);
  });
});

describe('device activity trend (sampled, never invented)', () => {
  const s = (t, online, down = 0, alarms = 0) => ({ t, online, down, alarms });
  test('one point per minute: same minute replaces, a new minute appends, unchanged returns the same array', () => {
    let list = C.appendTrendSample([], s(T0, 5));
    assert.equal(list.length, 1);
    const same = C.appendTrendSample(list, s(T0 + 5_000, 5));
    assert.equal(same, list, 'no change → same reference (React bails out, no extra render)');
    list = C.appendTrendSample(list, s(T0 + 10_000, 4, 1));
    assert.deepEqual(list, [s(T0 + 10_000, 4, 1)], 'same minute, new value → replaced');
    list = C.appendTrendSample(list, s(T0 + 70_000, 4, 1));
    assert.equal(list.length, 2);
    assert.equal(C.appendTrendSample(list, s(T0, 9)), list, 'a sample from the past is ignored');
    const old = C.appendTrendSample([s(T0 - C.TREND_MAX_AGE_MS - 60_000, 1)], s(T0, 2));
    assert.deepEqual(old, [s(T0, 2)], 'points older than the window are dropped');
  });

  test('stored data: only valid counts, sorted, deduplicated per minute, within the window', () => {
    const raw = [s(T0 + 60_000, 3), { t: 'x', online: 1, down: 0, alarms: 0 }, s(T0, 2), s(T0 + 1_000, -1), s(T0 + 2_000, 2.5), s(T0 + 3_000, 4), s(T0 + 9e9, 1), null, { ...s(T0 + 120_000, 1), extra: '<b>' }];
    assert.deepEqual(C.parseTrend(raw, T0 + 120_000), [s(T0 + 3_000, 4), s(T0 + 60_000, 3), s(T0 + 120_000, 1)]);
    assert.deepEqual(C.parseTrend('nope', T0), []);
  });

  test('a different scope or module set is a different series', () => {
    const g = C.groundSummary({ ...base, sites: [ground()], broker: null });
    const c = C.controllerSummary({ ...base, controllers: [ctrl()], unackedAlarms: 0, criticalAlarms: 0, brokerConnected: true });
    assert.notEqual(C.trendSeriesKey('{}', [g]), C.trendSeriesKey('{}', [g, c]));
    assert.notEqual(C.trendSeriesKey('{}', [g]), C.trendSeriesKey('{"siteId":"s1"}', [g]));
  });

  test('session store: per user, per series, counts only; bad ids and broken storage are harmless', async () => {
    const { trendStore } = await import('../src/lib/commandCenterTrendStore.ts');
    const mem = new Map();
    const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
    let user = 'u1';
    const st = trendStore(storage, () => user);
    st.save('a', [s(T0, 3)]);
    assert.deepEqual([...mem.keys()], ['spaceiot.cc.trend.u1']);
    assert.deepEqual(st.load('a', T0 + 1), [s(T0, 3)]);
    assert.deepEqual(st.load('b', T0 + 1), [], 'another series starts empty');
    user = 'u2';
    assert.deepEqual(st.load('a', T0 + 1), [], 'another user sees nothing');
    user = '../x';
    st.save('a', [s(T0, 1)]);
    assert.equal(mem.size, 1, 'unsafe ids are never used as a key');
    mem.set('spaceiot.cc.trend.u1', '{not json');
    user = 'u1';
    assert.deepEqual(st.load('a', T0), []);
    const throwing = trendStore({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('quota'); }, removeItem() {} }, () => 'u1');
    assert.deepEqual(throwing.load('a', T0), []);
    assert.doesNotThrow(() => throwing.save('a', [s(T0, 1)]));
    assert.deepEqual(trendStore(null, () => 'u1').load('a', T0), []);
  });
});

describe('live monitoring rows', () => {
  test('alarm, offline and delayed first, then most recently heard; bounded; encoded links', () => {
    const { rows, total } = C.liveRows({
      controllers: [ctrl({ id: 'ok', name: 'OK', lastTelemetryAt: iso(T0) }), ctrl({ id: 'a/b', name: 'Down', link: 'offline', health: 'offline', activeAlarms: 0 }), ctrl({ id: 'al', name: 'Hot', health: 'alarm', activeAlarms: 2 })],
      grounds: [ground({ name: 'Well', reading: { water_level_bgl_m: 12.345 }, telemetryAt: iso(T0 + 1000) }), ground({ key: 'off', enabled: false })],
      manifolds: [{ id: 'm1', name: 'North', status: 'Maintenance', valvesOn: 1, valvesTotal: 4, alarms: 0 }],
    }, 4);
    assert.equal(total, 5, 'disabled sites are not monitored');
    assert.deepEqual(rows.map((r) => r.name), ['Hot', 'Down', 'North', 'Well']);
    assert.equal(rows[0].metric, '2 alarms');
    assert.equal(rows[1].href, '/scada/controllers/a%2Fb');
    assert.equal(rows[2].status, 'Maintenance');
    assert.equal(rows[2].metric, '1 / 4 valves on');
    assert.equal(rows[3].metric, '12.35 m bgl');
    assert.deepEqual(C.liveRows({}), { rows: [], total: 0 });
  });
});

describe('quick actions: shown only to roles that may finish them', () => {
  const all = { hasPage: () => true, hasModule: () => true, canControllers: true, canDeviceModule: true };
  const keys = (a) => C.quickActions(a).map((x) => x.key);
  test('admin / engineer / operator', () => {
    assert.deepEqual(keys({ ...all, role: 'admin' }), ['add_device', 'register_controller', 'alert_rule', 'report', 'remote_control']);
    assert.deepEqual(keys({ ...all, role: 'engineer' }), ['add_device', 'register_controller', 'alert_rule', 'report', 'remote_control']);
    assert.deepEqual(keys({ ...all, role: 'operator' }), ['add_device', 'report'], 'operators cannot register, configure alarms or operate');
    assert.deepEqual(keys({ ...all, role: null }), ['add_device', 'report']);
  });
  test('pages and modules gate each action; remote control falls back to valve control', () => {
    assert.deepEqual(keys({ ...all, role: 'admin', canControllers: false }), ['add_device', 'report', 'valve_control']);
    assert.deepEqual(keys({ ...all, role: 'admin', canControllers: false, hasPage: (p) => p !== 'scada' && p !== 'reports' }), ['add_device']);
    assert.deepEqual(keys({ ...all, role: 'admin', canDeviceModule: false, hasModule: () => false }), ['register_controller', 'alert_rule', 'remote_control']);
    assert.deepEqual(keys({ ...all, role: 'supervisor' }), ['add_device', 'register_controller', 'report', 'remote_control'], 'supervisors operate but do not edit alarm rules');
  });
  test('operational actions confirm first; every target stays inside the app', () => {
    for (const a of C.quickActions({ ...all, role: 'admin' })) {
      assert.match(a.href, /^\/(?!\/)/);
      if (a.key === 'remote_control' || a.key === 'alert_rule') { assert.equal(a.picker, 'controller'); assert.ok(a.confirm); }
    }
    assert.ok(C.quickActions({ ...all, role: 'admin', canControllers: false }).find((a) => a.key === 'valve_control').confirm);
  });
  test('remote control offers reporting controllers only; alarm rules any controller', () => {
    const list = [ctrl({ id: 'z', name: 'Zeta' }), ctrl({ id: 'off', name: 'Alpha', link: 'offline', health: 'offline' }), ctrl({ id: 'p', name: 'Beta', link: 'provisioning', health: 'nodata' })];
    const rc = C.controllerTargets(list, 'remote_control');
    assert.deepEqual(rc.map((t) => [t.id, t.eligible]), [['z', true], ['off', false], ['p', false]]);
    assert.match(rc[1].reason, /commands would expire/);
    assert.equal(rc[2].reason, 'Has not reported yet');
    assert.ok(C.controllerTargets(list, 'alert_rule').every((t) => t.eligible));
  });
});

describe('CommandCenter renders and settles (no render loop) with the new widgets', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const { configureStore } = await import('@reduxjs/toolkit');
  const { mount, findAll } = await import('./helpers/hookRuntime.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'spaceiot-ccv-'));
  const fake = (name, code) => { const f = join(dir, `${name}.mjs`); writeFileSync(f, code); return pathToFileURL(f).href; };
  after(() => { rmSync(dir, { recursive: true, force: true }); delete globalThis.__ccv; });
  const widgets = ['QuickActionsBar', 'ActivityTrendPanel', 'StatusBreakdownPanel', 'LiveMonitoringPanel', 'DeviceLocationsPanel'];
  const { CommandCenter } = await loadComponent('components/dashboard/CommandCenter.tsx', {
    real: ['@/lib/commandCenter', '@/lib/commandCenterTrendStore', '@/lib/hierarchy', '@/lib/controllerAlarms'],
    fakes: {
      '@/hooks/useCommandCenter': fake('useCommandCenter', 'export const useCommandCenter = () => globalThis.__ccv();'),
      './CommandCenterWidgets': fake('widgets', widgets.map((w) => `export function ${w}() { return null; }`).join('\n')),
    },
  });

  // Stable data, but (like the real hook) a NEW outer object and new functions on every render.
  const CONTROLLERS = [ctrl(), ctrl({ id: 'c2', name: 'Well House', link: 'offline', health: 'offline' })];
  const GROUNDS = [ground()];
  const MANIFOLDS = [{ id: 'm1', name: 'North', status: 'Active', valvesOn: 1, valvesTotal: 4, alarms: 0 }];
  const ALARMS = { items: [], loaded: true, loading: false, error: null };
  const EMPTY = [];
  const SCOPE = {};
  const TTN = { apps: EMPTY, stats: null, statsOf: 0, capped: false, loading: false, error: null };
  const ACTIVITY = { items: EMPTY, loading: false, error: null };
  const MAN = { list: MANIFOLDS, capped: false, loading: false, error: null };
  const LIST = { list: EMPTY, loading: false, error: null };
  const TICKETS = { list: EMPTY, stats: null, open: 0, urgent: 0, loading: false, error: null };
  globalThis.__ccv = () => ({
    role: 'admin',
    access: { canScada: true, canControllers: true, canGround: true, canTickets: true, canNetwork: true, canLegacy: true, canTtn: true, networkProtocols: ['wifi'], hasPermission: () => true, canAccessModule: () => true },
    overview: {
      canControllers: true, canGround: true, tree: null, scope: SCOPE, controllers: CONTROLLERS, grounds: GROUNDS, loading: false, errors: EMPTY,
      retry: () => {}, lastUpdate: null, groundLinked: true, groundBroker: { configured: true, connected: true, state: 'connected' }, groundTruncated: false,
      controllersLoaded: true, groundLoaded: true, controllerError: null, groundError: null, alarms: ALARMS, brokerConnected: true, entryCount: 2,
    },
    manifolds: MAN, network: LIST, legacy: LIST, ttn: TTN, activity: ACTIVITY, tickets: TICKETS,
    refresh: () => {}, refreshing: false, lastRefreshed: null,
  });
  const store = configureStore({ reducer: (s = { auth: { user: { _id: 'u1', name: 'Test User' } } }) => s });

  test('settles, takes the first trend sample, and passes real counts and gated actions to the widgets', async () => {
    const h = mount(CommandCenter, store);
    try {
    const tree = await h.settle();
    assert.ok(h.renders < 10, `settled after ${h.renders} renders`);
    const el = (name) => findAll(tree, (n) => typeof n.type === 'function' && n.type.name === name)[0];
    assert.deepEqual(el('QuickActionsBar').props.actions.map((a) => a.key), ['add_device', 'register_controller', 'alert_rule', 'report', 'remote_control']);
    const samples = el('ActivityTrendPanel').props.samples;
    assert.equal(samples.length, 1);
    assert.deepEqual({ online: samples[0].online, down: samples[0].down }, { online: 3, down: 1 }, '2 controllers (1 live) + 1 well + 1 manifold');
    assert.equal(el('StatusBreakdownPanel').props.breakdown.total, 4);
    assert.deepEqual(el('LiveMonitoringPanel').props.rows.map((r) => r.name), ['Well House', 'Pump House', 'Well 1', 'North'], 'problems first; equal report times by name');
    assert.equal(el('DeviceLocationsPanel').props.canOpenMap, true);
    } finally { h.unmount(); }
  });
});

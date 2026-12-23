// Super Admin Overview (Admin Panel): super_admin-only gating (tab, component and API request),
// storage bar formatting and thresholds, alert severity grouping and IST timestamps.
// The component runs for real under tests/helpers/hookRuntime.mjs with a stubbed fetch.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import './helpers/tsResolve.mjs';

// ─── Browser globals (before the modules load) ─────────────────────────────────
const mem = new Map();
globalThis.window = globalThis;
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
  clear: () => mem.clear(),
};

const { loadComponent, cleanupComponents } = await import('./helpers/componentHarness.mjs');
const { mount, findAll, textOf } = await import('./helpers/hookRuntime.mjs');
const { configureStore } = await import('@reduxjs/toolkit');
const lib = await import('../src/lib/superAdminOverview.ts');

const read = (rel) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const newStore = () => configureStore({ reducer: { noop: (s = null) => s } });

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push(String(input));
    await new Promise((r) => setTimeout(r, 2));
    return handler(String(input), init);
  };
  return calls;
}

const OVERVIEW = {
  success: true,
  generatedAt: '2026-12-23T05:00:00.000Z',
  accounts: { total: 6, active: 5, inactive: 1, byRole: { super_admin: 1, operator: 2 }, recentSignups: [] },
  recentLogins: [{ userId: 'u1', name: 'Asha', email: 'asha@example.com', role: 'admin', timestamp: '2026-12-23T03:30:00.000Z',
    ip: '203.0.113.7', location: 'Raipur, IN', userAgent: 'Chrome 126 on Windows', method: 'google' }],
  mongoStorage: { available: true, dbName: 'iot-space', collections: 12, objects: 59043, dataSizeBytes: 300 * 1024 * 1024,
    storageSizeBytes: 120 * 1024 * 1024, indexSizeBytes: 100 * 1024 * 1024, totalUsedBytes: 400 * 1024 * 1024,
    totalOnDiskBytes: 220 * 1024 * 1024, limitMb: 512, percentUsed: 78.1,
    topCollections: [{ name: 'groundtelemetries', count: 50000, sizeBytes: 30 * 1024 * 1024, storageBytes: 10 * 1024 * 1024, indexBytes: 2 * 1024 * 1024 }] },
  controllers: {
    fourG: { total: 3, online: 1, offline: 2, disconnected: [{ id: 'n2', name: 'PH-BETA', deviceId: 'PH-BETA-01', status: 'offline', lastSeen: '2026-12-22T09:00:00.000Z' }] },
    iot: { total: 2, online: 1, offline: 1 },
    groundwater: { total: 3, online: 2, offline: 1, offlineSites: [{ siteId: 'GW-DOWN', name: 'Durg Well', status: 'offline', lastSeen: null }] },
    totalRegistered: 8, totalOnline: 4, totalDisconnected: 4,
  },
  scadaAlerts: {
    controllerAlarms: [], scadaEngineAlarms: [], groundwaterAlerts: [],
    all: [
      { source: 'Groundwater', severity: 'HIGH', name: 'Durg Well', message: 'Site offline', status: 'OFFLINE', createdAt: '2026-12-22T10:00:00.000Z' },
      { source: 'SCADA Engine', severity: 'CRITICAL', name: 'VIDC.Sump.Level', message: 'Sump level HIHI', status: 'ACTIVE_UNACK', createdAt: '2026-12-23T04:00:00.000Z' },
      { source: '4G Controller', severity: 'MEDIUM', name: 'PH-BETA', message: 'AI1 high', status: 'ACTIVE_ACK', createdAt: '2026-12-23T01:00:00.000Z' },
    ],
    summary: { totalActive: 3, critical: 1, high: 1, medium: 1, low: 0 },
  },
  warnings: [],
};

after(() => cleanupComponents());

// ─── Gating ──────────────────────────────────────────────────────────────────

describe('super_admin-only visibility', () => {
  test('only the exact super_admin role may view', () => {
    assert.equal(lib.canViewSuperOverview('super_admin'), true);
    for (const r of ['admin', 'engineer', 'operator', 'viewer', 'Super_Admin', '', null, undefined]) {
      assert.equal(lib.canViewSuperOverview(r), false, String(r));
    }
  });

  test('fetchSuperOverview never sends the request for other roles', async () => {
    const sent = [];
    const fetcher = async (url) => { sent.push(String(url)); return json(200, OVERVIEW); };
    for (const r of ['admin', 'engineer', 'operator', 'viewer', undefined]) {
      await assert.rejects(lib.fetchSuperOverview(r, fetcher), (e) => e.status === 403);
    }
    assert.deepEqual(sent, []);
    const data = await lib.fetchSuperOverview('super_admin', fetcher);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /\/api\/admin\/super-overview$/);
    assert.equal(data.accounts.total, 6);
  });

  test('a 403 from the API surfaces as an error', async () => {
    await assert.rejects(lib.fetchSuperOverview('super_admin', async () => json(403, { error: 'Insufficient permissions' })),
      (e) => e.status === 403 && /Insufficient permissions/.test(e.message));
  });

  test('admin page: the single Overview tab shows SuperAdminOverview for super_admin only, and is the default', async () => {
    // Mounted for real (tests/helpers/adminPageHarness.mjs); SuperAdminOverview is a stand-in there.
    const page = await import('./helpers/adminPageHarness.mjs');
    const AdminPage = await page.loadAdminPage();
    const user = (role) => ({ _id: `u-${role}`, name: role, email: `${role}@example.com`, role });
    for (const role of ['super_admin', 'admin', 'engineer', 'operator', 'viewer', null]) {
      const calls = page.stubAdminApi();
      const h = mount(AdminPage, page.adminStore(role ? user(role) : null));
      const tree = await h.settle();
      const overview = page.byType(tree, page.fakes.SuperAdminOverview);
      const tabs = page.tabIds(tree);
      assert.equal(tabs.filter((t) => t === 'overview').length, role === 'super_admin' || role === 'admin' ? 1 : 0, `${role}: one Overview tab`);
      assert.ok(!tabs.includes('superOverview'), 'no separate Super Admin Overview tab');
      if (role === 'super_admin') {
        assert.deepEqual(page.selectedTab(tree), ['overview'], 'default tab');
        assert.equal(overview.length, 1);
        assert.equal(overview[0].props.role, 'super_admin');
      } else {
        assert.equal(overview.length, 0, `${role}: never rendered`);
      }
      assert.ok(!calls.some((c) => c.path.endsWith('/super-overview')), `${role}: the page never calls it itself`);
      h.unmount();
    }
    assert.equal(read('src/lib/config.ts').includes('SUPER_OVERVIEW: `${API_BASE_URL}/api/admin/super-overview`'), true);
    assert.ok(!/isSuperAdmin\b[^\n]*SuperAdminOverview/.test(read('src/app/admin/page.tsx')), 'gated on the stored role, not on useRole / access mode');
  });
});

describe('SuperAdminOverview component', () => {
  let Overview;
  before(async () => {
    ({ SuperAdminOverview: Overview } = await loadComponent('components/admin/SuperAdminOverview.tsx', {
      real: ['@/lib/superAdminOverview', '@/lib/config', '@/lib/apiFetch'],
    }));
  });

  for (const role of ['admin', 'engineer', 'operator', 'viewer']) {
    test(`${role}: renders nothing and requests nothing`, async () => {
      const calls = stubFetch(() => json(200, OVERVIEW));
      const h = mount(Overview, newStore(), { role });
      const tree = await h.settle();
      assert.equal(tree, null);
      assert.deepEqual(calls, []);
      h.unmount();
    });
  }

  test('super_admin: fetches once and renders KPIs, alerts, controllers, storage and logins', async () => {
    mem.set('token', 'tok');
    const calls = stubFetch(() => json(200, OVERVIEW));
    const h = mount(Overview, newStore(), { role: 'super_admin' });
    const tree = await h.settle();
    assert.equal(calls.filter((u) => u.endsWith('/api/admin/super-overview')).length, 1);
    const byId = (id) => findAll(tree, (n) => n.props?.['data-testid'] === id);
    assert.match(textOf(byId('kpi-accounts')[0]), /6.*5 active.*1 inactive/s);
    assert.match(textOf(byId('kpi-online')[0]), /Online 4/);
    assert.match(textOf(byId('kpi-disconnected')[0]), /Disconnected 4/);
    assert.equal(byId('kpi-storage')[0].props['data-level'], 'warn', '78.1 % → amber');
    assert.match(textOf(byId('kpi-storage')[0]), /400\.0 MB.*78\.1% of 512 MB/s);
    const rows = byId('sao-alert-row');
    assert.deepEqual(rows.map((r) => r.props['data-severity']), ['CRITICAL', 'HIGH', 'MEDIUM']);
    assert.match(textOf(rows[0]), /SCADA Engine.*CRITICAL.*VIDC\.Sump\.Level.*Sump level HIHI.*23\/12\/2026 09:30:00/s);
    assert.equal(byId('sao-disconnected').length, 2);
    assert.match(textOf(byId('sao-collection')[0]), /groundtelemetries.*50,000.*30\.0 MB.*2\.0 MB/s);
    const login = textOf(byId('sao-login-row')[0]);
    for (const part of ['Asha', 'asha@example.com', 'admin', '23/12/2026 09:00:00', '203.0.113.7', 'Raipur, IN', 'Chrome 126 on Windows']) {
      assert.ok(login.includes(part), `login row shows ${part}`);
    }
    h.unmount();
  });

  test('super_admin: an API error is shown, not a crash', async () => {
    stubFetch(() => json(500, { error: 'Failed to build the overview' }));
    const h = mount(Overview, newStore(), { role: 'super_admin' });
    const tree = await h.settle();
    const err = findAll(tree, (n) => n.props?.['data-testid'] === 'sao-error');
    assert.equal(err.length, 1);
    assert.match(textOf(err[0]), /Failed to build the overview/);
    h.unmount();
  });
});

// ─── Formatting ──────────────────────────────────────────────────────────────

describe('storage bar formatting', () => {
  test('thresholds: amber above 75 %, red above 90 %', () => {
    assert.equal(lib.storageLevel(10), 'ok');
    assert.equal(lib.storageLevel(75), 'ok');
    assert.equal(lib.storageLevel(75.1), 'warn');
    assert.equal(lib.storageLevel(90), 'warn');
    assert.equal(lib.storageLevel(90.5), 'critical');
    assert.equal(lib.storageLevel(null), 'unknown');
    assert.equal(lib.STORAGE_BAR_CLASS.warn, 'bg-amber-500');
    assert.equal(lib.STORAGE_BAR_CLASS.critical, 'bg-red-500');
  });

  test('bar width is clamped; bytes and limits read as MB / GB', () => {
    assert.equal(lib.storageBarWidth(42.5), '42.5%');
    assert.equal(lib.storageBarWidth(140), '100%');
    assert.equal(lib.storageBarWidth(-3), '0%');
    assert.equal(lib.storageBarWidth(null), '0%');
    assert.equal(lib.formatBytes(0), '0 B');
    assert.equal(lib.formatBytes(512), '512 B');
    assert.equal(lib.formatBytes(1536), '1.5 KB');
    assert.equal(lib.formatBytes(84 * 1024 * 1024), '84.0 MB');
    assert.equal(lib.formatBytes(1.25 * 1024 ** 3), '1.25 GB');
    assert.equal(lib.formatBytes(undefined), '0 B');
    assert.equal(lib.formatLimitMb(512), '512 MB');
    assert.equal(lib.formatLimitMb(2048), '2 GB');
  });
});

describe('alert severity grouping', () => {
  test('every group present, most severe first, newest first within a group', () => {
    const a = (severity, createdAt, name = severity) => ({ source: 'SCADA Engine', severity, name, message: '', status: 'ACTIVE_UNACK', createdAt });
    const list = [a('LOW', '2026-12-23T01:00:00Z'), a('CRITICAL', '2026-12-22T01:00:00Z', 'old'), a('CRITICAL', '2026-12-23T01:00:00Z', 'new'), a('MEDIUM', null)];
    const g = lib.groupAlertsBySeverity(list);
    assert.deepEqual(Object.keys(g), ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);
    assert.deepEqual(g.CRITICAL.map((x) => x.name), ['new', 'old']);
    assert.deepEqual(g.HIGH, []);
    assert.deepEqual(lib.orderedAlerts(list).map((x) => x.severity), ['CRITICAL', 'CRITICAL', 'MEDIUM', 'LOW']);
  });
});

describe('IST timestamps', () => {
  test('DD/MM/YYYY HH:mm:ss at UTC+05:30, across midnight and year end', () => {
    assert.equal(lib.formatIst('2026-12-23T03:30:00.000Z'), '23/12/2026 09:00:00');
    assert.equal(lib.formatIst('2026-12-31T18:30:00Z'), '01/01/2027 00:00:00');
    assert.equal(lib.formatIst('2026-03-05T20:15:09Z'), '06/03/2026 01:45:09');
    assert.equal(lib.formatIst(new Date('2026-07-01T00:00:00Z')), '01/07/2026 05:30:00');
    assert.equal(lib.formatIst(null), '—');
    assert.equal(lib.formatIst(''), '—');
    assert.equal(lib.formatIst('not a date'), '—');
  });
});

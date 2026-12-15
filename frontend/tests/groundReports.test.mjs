// Reports › Groundwater Monitoring: the reports.ground_monitoring module permission (catalogue,
// defaults, legacy users, Admin Panel grid), the pure request / response helpers, the
// network helpers (auth header, query, server errors, file download) with a stubbed fetch, and the
// Reports page tab wiring.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';

// Browser globals apiFetch reads (before the modules load).
const mem = new Map([['token', 'test-token']]);
globalThis.window = globalThis;
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
  clear: () => mem.clear(),
};

// The project's TypeScript loader (type-only imports such as ReportRequest are elided), as batch3 does.
const { cleanupComponents } = await import('./helpers/componentHarness.mjs');
after(() => cleanupComponents());

const gr = await import('../src/lib/groundReports.ts');
const fe = await import('../src/lib/modulePermissions.ts');
const dl = await import('../src/lib/reportDownload.ts');
const { API_ENDPOINTS } = await import('../src/lib/config.ts');
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const KEY = 'reports.ground_monitoring';
const TOPIC = 'capuf/glt500t/bw3';

describe('reports.ground_monitoring permission', () => {
  const can = (u, k = KEY, ctx = { adminAccessMode: 'super', systemMode: 'team' }) => fe.canAccessSubpage(u, k, ctx);

  test('catalogue: under Reports, next to 4G Controller Reports, with label and Admin Panel description', () => {
    assert.deepEqual([...fe.SUBPAGE_DEFINITIONS.reports].slice(0, 2), ['reports.controllers', KEY]);
    assert.equal(fe.SUBPAGE_LABELS[KEY], 'Groundwater Monitoring Reports');
    assert.match(fe.MODULE_DESCRIPTIONS[KEY], /Groundwater/);
    assert.ok(fe.PERMISSION_CATEGORIES.find((c) => c.id === 'reports').pages.includes('reports'), 'shown in the Reports group of the grid');
    assert.ok(fe.ROLE_MATRIX_SUBPAGES.includes(KEY), 'role matrix row');
    assert.deepEqual(fe.roleMatrixChildren('reports'), ['reports.controllers', KEY]);
    const backendRole = src('../../backend/src/models/Role.ts');
    assert.match(backendRole, /'reports\.ground_monitoring',\n\] as const;/, 'the Role model accepts the row');
  });

  test('new users: on by default for super_admin, admin and engineer only', () => {
    for (const role of ['super_admin', 'admin', 'engineer']) assert.ok(fe.defaultSubpagesForRole(role).includes(KEY), role);
    for (const role of ['operator', 'viewer', 'supervisor', 'wua', 'quality_assurance', 'ews', 'ows']) {
      assert.ok(!fe.defaultSubpagesForRole(role).includes(KEY), role);
      assert.ok(fe.defaultSubpagesForRole(role).includes('reports.controllers'), `${role}: other report tabs unchanged`);
    }
    const preset = fe.roleDefaultSelection('engineer');
    const engineer = { role: 'engineer', permissions: preset.pages, subpagePermissions: preset.subpages, subpagePermissionsExplicit: true };
    assert.equal(can(engineer), true);
    const op = fe.roleDefaultSelection('operator');
    assert.equal(can({ role: 'operator', permissions: op.pages, subpagePermissions: op.subpages, subpagePermissionsExplicit: true }), false);
    // Turning Reports on for an operator in the grid selects the operator preset (without this module).
    const sel = fe.togglePageSelection({ pages: ['dashboard'], subpages: [] }, 'reports', 'operator');
    assert.ok(!sel.subpages.includes(KEY));
    assert.ok(fe.toggleModuleSelection(sel, KEY).subpages.includes(KEY), 'an admin can grant it');
  });

  test('legacy users keep access with the Reports page (per-page rule); explicit lists and the page switch are enforced', () => {
    assert.equal(can({ role: 'operator', permissions: ['dashboard', 'reports'], subpagePermissions: [] }), true, 'legacy, no report keys');
    assert.equal(can({ role: 'operator', permissions: ['dashboard', 'reports'], subpagePermissions: ['reports.pump'] }), false, 'legacy with stored report keys');
    assert.equal(can({ role: 'engineer', permissions: ['dashboard', 'scada'], subpagePermissions: [KEY], subpagePermissionsExplicit: true }), false, 'Reports page off');
    assert.equal(can({ role: 'operator', permissions: ['dashboard', 'reports'], subpagePermissions: [KEY], subpagePermissionsExplicit: true }), true, 'granted explicitly');
    assert.equal(can({ role: 'admin', permissions: ['dashboard'], subpagePermissions: [], subpagePermissionsExplicit: true }), true, 'admin bypass');
    assert.equal(can({ role: 'admin', permissions: ['dashboard'], subpagePermissions: [], subpagePermissionsExplicit: true }, KEY, { adminAccessMode: 'rbac', systemMode: 'team' }), false, 'rbac mode');
  });
});

describe('groundwater report helpers', () => {
  test('periods: Today from local midnight; 7 / 30 days; custom validated against the 31-day limit', () => {
    const now = new Date(2026, 11, 13, 15, 45);
    assert.deepEqual(gr.GROUND_PERIODS.map((p) => p.label), ['Today', 'Last 7 Days', 'Last 30 Days', 'Custom']);
    assert.equal(gr.groundPeriodRange('today', now).from.getTime(), new Date(2026, 11, 13).getTime());
    assert.equal(gr.groundPeriodRange('today', now).to, now);
    assert.equal(now.getTime() - gr.groundPeriodRange('7d', now).from.getTime(), 7 * 86_400_000);
    assert.equal(now.getTime() - gr.groundPeriodRange('30d', now).from.getTime(), 30 * 86_400_000);
    const back = (d) => new Date(now.getTime() - d * 86_400_000);
    assert.equal(gr.validateGroundRange(back(31), now), null);
    assert.match(gr.validateGroundRange(back(32), now), /31 days/);
    assert.match(gr.validateGroundRange(now, back(1)), /before/);
    assert.match(gr.validateGroundRange(null, now), /Choose/);
    const backend = src('../../backend/src/services/reports/groundReports.ts');
    assert.match(backend, /export const GROUND_REPORT_MAX_DAYS = 31;/, 'same limit as the backend');
    assert.match(backend, /export const DEFAULT_REPORT_TZ = 'Asia\/Kolkata';/);
  });

  test('query: topic, format, ISO range and time zone', () => {
    const q = new URLSearchParams(gr.groundReportQuery({ topic: TOPIC, format: 'xlsx', from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-02T00:00:00Z'), tz: 'Asia/Kolkata' }));
    assert.deepEqual(Object.fromEntries(q), { topic: TOPIC, format: 'xlsx', from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z', tz: 'Asia/Kolkata' });
    assert.match(gr.browserTimeZone(), /^[A-Za-z]/);
  });

  test('sites and preview bodies are sanitised; KPI cards', () => {
    const sites = gr.parseGroundSites({ sites: [
      { siteTopic: TOPIC, siteId: 'bw3', displayName: ' Village Well 3 ', lastSeenAt: '2026-12-13T06:00:00.000Z', live: true, hasHistory: true },
      { siteTopic: 'capuf/glt500t/old', siteId: 'old', displayName: 7, lastSeenAt: 'not a date', live: false },
      { siteTopic: 'capuf/glt500t/#', siteId: 'x' }, null, 'junk', { siteId: 'no-topic' },
    ] });
    assert.deepEqual(sites, [
      { siteTopic: TOPIC, siteId: 'bw3', displayName: 'Village Well 3', lastSeenAt: '2026-12-13T06:00:00.000Z', live: true, hasHistory: true },
      { siteTopic: 'capuf/glt500t/old', siteId: 'old', displayName: '', lastSeenAt: null, live: false, hasHistory: true },
    ]);
    assert.deepEqual(gr.parseGroundSites({ sites: 'x' }), []);
    assert.equal(gr.groundSiteLabel(sites[0]), 'Village Well 3 (bw3) · live', 'registered name leads, siteId kept');
    assert.equal(gr.groundSiteLabel({ ...sites[0], live: false }, () => 'yesterday'), 'Village Well 3 (bw3) · last seen yesterday');
    assert.equal(gr.groundSiteLabel({ ...sites[0], displayName: '' }), 'bw3 · live');
    assert.equal(gr.groundSiteLabel({ ...sites[0], displayName: 'bw3' }), 'bw3 · live', 'no "bw3 (bw3)"');
    assert.equal(gr.groundSiteLabel(sites[1]), 'old');

    assert.equal(gr.parseGroundPreview({ rows: [] }), null);
    const p = gr.parseGroundPreview({
      title: 'Groundwater Monitoring Report', tz: 'Asia/Kolkata',
      summary: { count: 1200, minBglM: 12, maxBglM: 13.25, avgBglM: 12.5, minTempC: 25, maxTempC: 27, avgTempC: 26.123, avgCsq: 21, faultCount: 3, firstTimestamp: 'a', lastTimestamp: 'b' },
      meta: [['Site', 'bw3'], ['bad']], columns: [{ label: 'Timestamp' }, { label: 'Water Level (m BGL)', kind: 'number' }],
      rows: [['2026-12-13 11:30:00', 12, { x: 1 }], 'junk'], notes: ['n', 4], previewLimit: 100,
    });
    assert.deepEqual(p.meta, [['Site', 'bw3']]);
    assert.deepEqual(p.rows, [['2026-12-13 11:30:00', 12, null]]);
    assert.deepEqual(p.notes, ['n']);
    assert.deepEqual(gr.groundKpis(p.summary).map((k) => [k.label, k.value, k.tone]), [
      ['Min BGL', '12.000 m', 'neutral'], ['Max BGL', '13.250 m', 'neutral'], ['Avg BGL', '12.500 m', 'neutral'],
      ['Avg Temp', '26.12 °C', 'neutral'], ['Total Readings', '1,200', 'neutral'], ['Faults', '3', 'warn'],
    ]);
    const empty = gr.parseGroundPreview({ summary: {}, columns: [], rows: [] });
    assert.deepEqual(gr.groundKpis(empty.summary).map((k) => k.value), ['—', '—', '—', '—', '0', '0']);
  });
});

describe('groundwater report requests', () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const realDocument = globalThis.document;
  const realUrl = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  let calls = [];
  let saved = [];
  const answer = (handler) => {
    calls = [];
    globalThis.fetch = async (input, init) => { calls.push({ url: String(input), init }); return handler(String(input)); };
  };
  const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

  before(() => {
    globalThis.setTimeout = (fn, ms, ...a) => (ms >= 10_000 ? 0 : realTimeout(fn, ms, ...a));
    globalThis.document = {
      createElement: () => { const a = { click() { saved.push(a.download); }, remove() {} }; return a; },
      body: { appendChild() {} },
    };
    URL.createObjectURL = () => 'blob:test';
    URL.revokeObjectURL = () => {};
  });
  after(() => {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    globalThis.document = realDocument;
    URL.createObjectURL = realUrl.create;
    URL.revokeObjectURL = realUrl.revoke;
  });

  test('sites: GET with the Bearer header, sanitised list; server errors are shown as sent', async () => {
    answer(() => json(200, { sites: [{ siteTopic: TOPIC, siteId: 'bw3', lastSeenAt: null, live: true }] }));
    let r = await dl.fetchGroundSites();
    assert.equal(r.ok, true);
    assert.equal(r.data[0].siteId, 'bw3');
    assert.equal(calls[0].url, API_ENDPOINTS.REPORT_GROUND_SITES);
    assert.match(calls[0].url, /\/api\/reports\/ground-monitoring\/sites$/);
    assert.equal(new Headers(calls[0].init.headers).get('Authorization'), 'Bearer test-token');
    answer(() => json(403, { error: 'Forbidden', message: 'You do not have access to Groundwater Monitoring Reports.', code: 'MODULE_FORBIDDEN' }));
    r = await dl.fetchGroundSites();
    assert.deepEqual(r, { ok: false, message: 'You do not have access to Groundwater Monitoring Reports.' });
  });

  test('preview: format=json, parsed summary; a malformed body is an error', async () => {
    answer(() => json(200, { title: 'T', tz: 'UTC', summary: { count: 2, faultCount: 0 }, meta: [], columns: [{ label: 'Timestamp' }], rows: [['x']], notes: [] }));
    const req = { topic: TOPIC, from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-02T00:00:00Z'), tz: 'UTC' };
    let r = await dl.previewGroundReport(req);
    assert.equal(r.ok, true);
    assert.equal(r.data.summary.count, 2);
    const q = new URL(calls[0].url).searchParams;
    assert.equal(q.get('format'), 'json');
    assert.equal(q.get('topic'), TOPIC);
    assert.ok(calls[0].url.startsWith(API_ENDPOINTS.REPORT_GROUND_TELEMETRY));
    answer(() => json(200, { nope: true }));
    r = await dl.previewGroundReport(req);
    assert.equal(r.ok, false);
    answer(() => json(400, { error: 'Invalid request', message: 'The Groundwater Monitoring report covers at most 31 days. Choose a shorter period.' }));
    r = await dl.previewGroundReport(req);
    assert.match(r.message, /at most 31 days/);
  });

  test('download: file name from Content-Disposition (made safe), row count, fallback name', async () => {
    const req = { topic: TOPIC, format: 'pdf', from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-02T00:00:00Z'), tz: 'Asia/Kolkata' };
    saved = [];
    answer(() => new Response('%PDF-1.4', { status: 200, headers: { 'Content-Disposition': 'attachment; filename="groundwater-bw3_20261213_1130.pdf"', 'X-Report-Rows': '42' } }));
    let r = await dl.downloadGroundReport(req);
    assert.deepEqual(r, { ok: true, data: { filename: 'groundwater-bw3_20261213_1130.pdf', rows: 42 } });
    assert.equal(new URL(calls[0].url).searchParams.get('format'), 'pdf');
    answer(() => new Response('x', { status: 200, headers: { 'Content-Disposition': 'attachment; filename="../../evil.exe"' } }));
    r = await dl.downloadGroundReport({ ...req, format: 'csv' });
    assert.equal(r.data.filename, 'groundwater-report.csv');
    assert.deepEqual(saved, ['groundwater-bw3_20261213_1130.pdf', 'groundwater-report.csv']);
  });
});

describe('Reports page: Groundwater Monitoring tab', () => {
  const page = src('../src/app/reports/page.tsx');

  test('the tab is listed and shown only with reports.ground_monitoring (canAccessSubpage("reports", id))', () => {
    assert.match(page, /\{ id: 'ground_monitoring', label: 'Groundwater Monitoring'/);
    assert.match(page, /const visibleTabs = REPORT_TABS\.filter\(t => canAccessSubpage\('reports', t\.id\)\);/);
    assert.match(page, /\{activeTab === 'ground_monitoring' && \(/);
    assert.match(page, /<GroundwaterReportsPanel \/>/);
    // Existing tabs are kept.
    for (const id of ['controllers', 'pump', 'electrical', 'oms', 'rssi']) assert.match(page, new RegExp(`\\{ id: '${id}'`), id);
    assert.match(page, /<ControllerReportsPanel \/>/);
  });

  test('controls: site dropdown from /sites, period presets, Preview and the three downloads; KPI cards and table', () => {
    assert.match(page, /^function GroundwaterReportsPanel\(\) \{/m, 'top-level component (not nested in the page)');
    assert.match(page, /fetchGroundSites\(\)/);
    assert.match(page, /GROUND_PERIODS\.map/);
    assert.match(page, /previewGroundReport\(r\)/);
    assert.match(page, /downloadGroundReport\(\{ \.\.\.r, format \}\)/);
    assert.match(page, /GROUND_FORMATS\.map/);
    assert.deepEqual(Object.values(gr.GROUND_FORMAT_LABELS), ['Download CSV', 'Download Excel (.xlsx)', 'Download PDF']);
    assert.match(page, /groundKpis\(preview\.summary\)\.map/);
    assert.match(page, /preview\.columns\.map/);
    assert.ok(!/SAMPLE|mock|Math\.random/i.test(page.slice(page.indexOf('function GroundwaterReportsPanel'), page.indexOf('// ─── Page'))), 'real data only');
  });
});

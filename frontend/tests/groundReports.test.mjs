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
const { cleanupComponents, loadComponent } = await import('./helpers/componentHarness.mjs');
const { mount, findAll, textOf } = await import('./helpers/hookRuntime.mjs');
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
  // 22/12/2026 08.56.00 IST.
  const NOW = new Date(Date.UTC(2026, 11, 22, 3, 26, 0));
  const istMidnight = (y, m, d) => Date.UTC(y, m - 1, d) - 330 * 60_000;

  test('report time format: DD/MM/YYYY HH.MM.SS, 24-hour, zero-padded, in the report time zone', () => {
    assert.equal(gr.formatGroundTime(NOW, 'Asia/Kolkata'), '22/12/2026 08.56.00');
    assert.equal(gr.formatGroundTime(NOW.toISOString()), '22/12/2026 08.56.00', 'default zone Asia/Kolkata; ISO strings');
    assert.equal(gr.formatGroundTime(NOW.getTime(), 'UTC'), '22/12/2026 03.26.00');
    assert.equal(gr.formatGroundTime(new Date(istMidnight(2026, 1, 5)), 'Asia/Kolkata'), '05/01/2026 00.00.00', 'midnight is 00');
    assert.equal(gr.formatGroundTime(new Date(istMidnight(2027, 1, 1) - 1), 'Asia/Kolkata'), '31/12/2026 23.59.59');
    assert.equal(gr.formatGroundTime(new Date(Date.UTC(2026, 5, 1, 13, 5, 9)), 'Asia/Kolkata'), '01/06/2026 18.35.09', '24-hour');
    for (let h = 0; h < 24; h++) assert.match(gr.formatGroundTime(new Date(Date.UTC(2026, 11, 22, h, 7, 3)), 'Asia/Kolkata'), /^\d{2}\/\d{2}\/\d{4} \d{2}\.\d{2}\.\d{2}$/);
    for (const bad of [null, undefined, '', 'not a date']) assert.equal(gr.formatGroundTime(bad), '', String(bad));
    assert.equal(gr.formatGroundTime(NOW, 'Mars/Base'), '22/12/2026 08.56.00', 'an unknown zone falls back to Asia/Kolkata');
    // Same output as the backend formatter used by the preview rows and the files.
    const backend = src('../../backend/src/services/reports/groundReports.ts');
    assert.match(backend, /return `\$\{p\.day\}\/\$\{p\.month\}\/\$\{p\.year\} \$\{hour24\(p\.hour\)\}\.\$\{p\.minute\}\.\$\{p\.second\}`;/);
    // The site dropdown's "last seen" uses it too.
    const site = { siteTopic: TOPIC, siteId: 'bw3', displayName: '', lastSeenAt: NOW.toISOString(), live: false, hasHistory: true };
    assert.equal(gr.groundSiteLabel(site), 'bw3 · last seen 22/12/2026 08.56.00');
  });

  test('presets in the report zone: Today from 00.00.00; Last 7 / 30 Days are whole calendar days up to now', () => {
    assert.deepEqual(gr.GROUND_PERIODS.map((p) => p.label), ['Today', 'Last 7 Days', 'Last 30 Days', 'Custom']);
    const range = (k, tz = 'Asia/Kolkata', now = NOW) => gr.groundPeriodRange(k, now, tz);
    assert.equal(range('today').from.getTime(), istMidnight(2026, 12, 22));
    assert.equal(range('today').to, NOW);
    assert.equal(range('7d').from.getTime(), istMidnight(2026, 12, 16), '16/12 00.00.00: 7 days with today');
    assert.equal(range('30d').from.getTime(), istMidnight(2026, 11, 23), '23/11 00.00.00: 30 days with today, across the month');
    for (const k of ['today', '7d', '30d']) {
      assert.match(gr.formatGroundTime(range(k).from), / 00\.00\.00$/, `${k} starts at midnight`);
      assert.equal(gr.validateGroundRange(range(k).from, range(k).to), null, `${k} is within the 31-day limit`);
    }
    assert.equal(gr.formatGroundTime(range('7d').from), '16/12/2026 00.00.00');
    assert.equal(gr.formatGroundTime(range('30d').from), '23/11/2026 00.00.00');
    // Just after midnight IST (still the previous day in UTC), "Today" is the IST day.
    const early = new Date(istMidnight(2026, 12, 22) + 60_000);
    assert.equal(range('today', 'Asia/Kolkata', early).from.getTime(), istMidnight(2026, 12, 22));
    assert.equal(range('today', 'UTC', early).from.getTime(), Date.UTC(2026, 11, 21), 'another zone: its own midnight');
    // Across the year boundary and in a zone with daylight saving.
    assert.equal(range('7d', 'Asia/Kolkata', new Date(istMidnight(2027, 1, 3) + 3_600_000)).from.getTime(), istMidnight(2026, 12, 28));
    const ny = range('7d', 'America/New_York', new Date(Date.UTC(2026, 2, 10, 15)));   // DST began 08/03/2026
    assert.equal(gr.formatGroundTime(ny.from, 'America/New_York'), '04/03/2026 00.00.00');
  });

  test('Custom: both dates in full, 00.00.00.000 to 23.59.59.999 in the report zone; malformed days rejected', () => {
    const r = gr.groundCustomRange('2026-12-20', '2026-12-21', 'Asia/Kolkata');
    assert.equal(r.from.getTime(), istMidnight(2026, 12, 20));
    assert.equal(r.to.getTime(), istMidnight(2026, 12, 22) - 1, 'end of the To date, to the millisecond');
    assert.equal(gr.formatGroundTime(r.from), '20/12/2026 00.00.00');
    assert.equal(gr.formatGroundTime(r.to), '21/12/2026 23.59.59');
    const one = gr.groundCustomRange('2026-12-22', '2026-12-22', 'Asia/Kolkata');
    assert.equal(one.to.getTime() - one.from.getTime(), 86_400_000 - 1, 'a single day is the whole day');
    assert.equal(gr.validateGroundRange(one.from, one.to), null);
    const month = gr.groundCustomRange('2026-12-01', '2026-12-31', 'Asia/Kolkata');
    assert.equal(gr.validateGroundRange(month.from, month.to), null, '31 whole days allowed');
    const tooLong = gr.groundCustomRange('2026-11-30', '2026-12-31', 'Asia/Kolkata');
    assert.match(gr.validateGroundRange(tooLong.from, tooLong.to), /31 days/);
    const reversed = gr.groundCustomRange('2026-12-22', '2026-12-21', 'Asia/Kolkata');
    assert.match(gr.validateGroundRange(reversed.from, reversed.to), /before/);
    const utc = gr.groundCustomRange('2026-12-20', '2026-12-20', 'UTC');
    assert.deepEqual([utc.from.toISOString(), utc.to.toISOString()], ['2026-12-20T00:00:00.000Z', '2026-12-20T23:59:59.999Z']);
    for (const bad of ['', '2026-13-01', '2026-02-30', '20/12/2026', '2026-12-1']) assert.equal(gr.groundCustomRange(bad, '2026-12-21').from, null, bad);
    assert.match(gr.validateGroundRange(gr.groundCustomRange('', '2026-12-21').from, NOW), /Choose/);
    assert.equal(gr.zonedDayInput(NOW, 'Asia/Kolkata'), '2026-12-22');
    assert.equal(gr.zonedDayInput(new Date(istMidnight(2026, 12, 22) + 1000), 'Asia/Kolkata'), '2026-12-22');
    assert.equal(gr.zonedDayInput(new Date(istMidnight(2026, 12, 22) + 1000), 'UTC'), '2026-12-21');
  });

  test('periods: custom validated against the 31-day limit', () => {
    const now = new Date(2026, 11, 13, 15, 45);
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
    const base = { topic: TOPIC, from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-02T00:00:00Z'), tz: 'Asia/Kolkata' };
    const pq = new URLSearchParams(gr.groundReportQuery({ ...base, format: 'json', page: 3, pageSize: 250 }));
    assert.equal(pq.get('page'), '3');
    assert.equal(pq.get('pageSize'), '250');
    const fq = new URLSearchParams(gr.groundReportQuery({ ...base, format: 'csv', page: 3, pageSize: 250 }));
    assert.equal(fq.get('page'), null, 'files never carry paging: they cover the whole period');
    assert.equal(fq.get('pageSize'), null);
    const bad = new URLSearchParams(gr.groundReportQuery({ ...base, format: 'json', page: 0, pageSize: 1.5 }));
    assert.equal(bad.get('page'), null);
    assert.equal(bad.get('pageSize'), null);
    assert.equal(new URLSearchParams(gr.groundReportQuery({ ...base, format: 'json', pageSize: 9000 })).get('pageSize'), '500');
    assert.deepEqual([...gr.GROUND_PAGE_SIZES], [100, 250, 500]);
    assert.equal(gr.GROUND_DEFAULT_PAGE_SIZE, 100);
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
      rows: [['13/12/2026 11.30.00', 12, { x: 1 }], 'junk'], notes: ['n', 4], previewLimit: 100,
      from: '2026-12-13T00:00:00.000Z', to: '2026-12-13T12:00:00.000Z',
      pagination: { page: 2, pageSize: 100, totalRows: 1200, totalPages: 12 }, exportLimits: { csv: 100000, xlsx: 100000, pdf: 12000 },
    });
    assert.deepEqual(p.meta, [['Site', 'bw3']]);
    assert.deepEqual(p.rows, [['13/12/2026 11.30.00', 12, null]]);
    assert.deepEqual(p.pagination, { page: 2, pageSize: 100, totalRows: 1200, totalPages: 12 });
    assert.deepEqual(p.exportLimits, { csv: 100000, xlsx: 100000, pdf: 12000 });
    assert.deepEqual([p.from, p.to], ['2026-12-13T00:00:00.000Z', '2026-12-13T12:00:00.000Z']);
    assert.deepEqual(p.notes, ['n']);
    assert.deepEqual(gr.groundKpis(p.summary).map((k) => [k.label, k.value, k.tone]), [
      ['Min BGL', '12.000 m', 'neutral'], ['Max BGL', '13.250 m', 'neutral'], ['Avg BGL', '12.500 m', 'neutral'],
      ['Avg Temp', '26.12 °C', 'neutral'], ['Total Readings', '1,200', 'neutral'], ['Faults', '3', 'warn'],
    ]);
    const empty = gr.parseGroundPreview({ summary: {}, columns: [], rows: [] });
    assert.deepEqual(gr.groundKpis(empty.summary).map((k) => k.value), ['—', '—', '—', '—', '0', '0']);
    assert.deepEqual(empty.pagination, { page: 1, pageSize: 100, totalRows: 0, totalPages: 1 }, 'no pagination block: one page');
    assert.equal(empty.exportLimits, null);
    // Hostile / inconsistent pagination is made safe.
    const odd = gr.parseGroundPreview({ summary: { count: 50 }, columns: [], rows: [], pagination: { page: 99, pageSize: -4, totalRows: 'x', totalPages: 0 }, exportLimits: { csv: 1 } });
    assert.deepEqual(odd.pagination, { page: 1, pageSize: 100, totalRows: 50, totalPages: 1 });
    assert.equal(odd.exportLimits, null);
  });

  test('pager text and buttons: "Showing X–Y of N readings", "Page P of T"', () => {
    const st = (page, totalRows, pageSize, rows) => gr.groundPagerState({ page, pageSize, totalRows, totalPages: Math.max(1, Math.ceil(totalRows / pageSize)) }, rows);
    assert.deepEqual(st(1, 1441, 500, 500), { showing: 'Showing 1–500 of 1,441 readings', pageLabel: 'Page 1 of 3', first: 1, last: 500, canPrev: false, canNext: true });
    assert.deepEqual(st(2, 1441, 500, 500), { showing: 'Showing 501–1,000 of 1,441 readings', pageLabel: 'Page 2 of 3', first: 501, last: 1000, canPrev: true, canNext: true });
    assert.deepEqual(st(3, 1441, 500, 441), { showing: 'Showing 1,001–1,441 of 1,441 readings', pageLabel: 'Page 3 of 3', first: 1001, last: 1441, canPrev: true, canNext: false });
    assert.deepEqual(st(1, 1, 100, 1), { showing: 'Showing 1–1 of 1 reading', pageLabel: 'Page 1 of 1', first: 1, last: 1, canPrev: false, canNext: false });
    assert.deepEqual(st(1, 0, 100, 0), { showing: 'No readings', pageLabel: 'Page 1 of 1', first: 0, last: 0, canPrev: false, canNext: false });
  });

  test('download coverage: CSV / Excel list every reading; PDF says when it is downsampled', () => {
    const limits = { csv: 100_000, xlsx: 100_000, pdf: 12_000 };
    assert.deepEqual(gr.groundExportCoverage(1_441, limits).map((c) => [c.format, c.complete, c.text]), [
      ['csv', true, 'CSV: all 1,441 readings'], ['xlsx', true, 'Excel: all 1,441 readings'], ['pdf', true, 'PDF: all 1,441 readings'],
    ]);
    assert.deepEqual(gr.groundExportCoverage(21_000, limits).map((c) => [c.format, c.complete, c.text]), [
      ['csv', true, 'CSV: all 21,000 readings'], ['xlsx', true, 'Excel: all 21,000 readings'], ['pdf', false, 'PDF: 1 of every 2 readings (up to 12,000 rows)'],
    ]);
    assert.ok(gr.groundExportCoverage(5, null).every((c) => c.complete));
    const backend = src('../../backend/src/services/reports/groundReports.ts');
    assert.match(backend, /export const GROUND_EXPORT_MAX_ROWS = 100_000;/);
    assert.match(backend, /export const GROUND_PDF_MAX_ROWS = 12_000;/);
  });
});

describe('Groundwater preview pager (component)', () => {
  const store = { subscribe: () => () => {}, getState: () => ({}), dispatch: () => undefined };
  let GroundPreviewPager;
  before(async () => {
    ({ GroundPreviewPager } = await loadComponent('components/reports/GroundPreviewPager.tsx', { real: ['@/lib/groundReports'] }));
  });
  const render = async (pagination, rowsOnPage, busy = false) => {
    const calls = { page: [], size: [] };
    const h = mount(GroundPreviewPager, store, { pagination, rowsOnPage, busy, onPage: (p) => calls.page.push(p), onPageSize: (n) => calls.size.push(n) });
    const tree = await h.settle();
    const buttons = Object.fromEntries(findAll(tree, (n) => n.type === 'button').map((b) => [textOf(b), b]));
    const select = findAll(tree, (n) => n.type === 'select')[0];
    h.unmount();
    return { tree, buttons, select, calls };
  };

  test('middle page: count, page label, First / Previous / Next / Last go to 1, P-1, P+1, T', async () => {
    const { tree, buttons, calls } = await render({ page: 2, pageSize: 500, totalRows: 1441, totalPages: 3 }, 500);
    assert.match(textOf(tree), /Showing 501–1,000 of 1,441 readings/);
    assert.match(textOf(tree), /Page 2 of 3/);
    assert.deepEqual(Object.keys(buttons), ['First', 'Previous', 'Next', 'Last']);
    for (const b of Object.values(buttons)) assert.equal(b.props.disabled, false);
    for (const name of ['First', 'Previous', 'Next', 'Last']) buttons[name].props.onClick();
    assert.deepEqual(calls.page, [1, 1, 3, 3]);
  });

  test('first / last page and busy disable the right buttons; page size selector offers 100 / 250 / 500', async () => {
    const first = await render({ page: 1, pageSize: 100, totalRows: 1441, totalPages: 15 }, 100);
    assert.deepEqual(['First', 'Previous', 'Next', 'Last'].map((n) => first.buttons[n].props.disabled), [true, true, false, false]);
    assert.deepEqual(findAll(first.select, (n) => n.type === 'option').map((o) => o.props.value), [100, 250, 500]);
    assert.equal(first.select.props.value, 100);
    first.select.props.onChange({ target: { value: '250' } });
    assert.deepEqual(first.calls.size, [250]);
    const last = await render({ page: 15, pageSize: 100, totalRows: 1441, totalPages: 15 }, 41);
    assert.match(textOf(last.tree), /Showing 1,401–1,441 of 1,441 readings/);
    assert.deepEqual(['First', 'Previous', 'Next', 'Last'].map((n) => last.buttons[n].props.disabled), [false, false, true, true]);
    const busy = await render({ page: 2, pageSize: 100, totalRows: 1441, totalPages: 15 }, 100, true);
    assert.ok(Object.values(busy.buttons).every((b) => b.props.disabled === true));
    assert.equal(busy.select.props.disabled, true);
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
    assert.equal(q.get('page'), null);
    await dl.previewGroundReport({ ...req, page: 4, pageSize: 250 });
    const q2 = new URL(calls.at(-1).url).searchParams;
    assert.deepEqual([q2.get('page'), q2.get('pageSize'), q2.get('format')], ['4', '250', 'json'], 'page requests carry page + pageSize');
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
    // The other tabs are kept; Pump, Electrical and OMS went with the manifold feature.
    assert.doesNotMatch(page, /id: '(pump|electrical|oms)'/);
    for (const id of ['controllers', 'rssi']) assert.match(page, new RegExp(`\\{ id: '${id}'`), id);
    assert.match(page, /<ControllerReportsPanel \/>/);
  });

  test('controls: site dropdown from /sites, period presets, Preview and the three downloads; KPI cards and table', () => {
    assert.match(page, /^function GroundwaterReportsPanel\(\) \{/m, 'top-level component (not nested in the page)');
    assert.match(page, /fetchGroundSites\(\)/);
    assert.match(page, /GROUND_PERIODS\.map/);
    assert.match(page, /previewGroundReport\(\{ \.\.\.r, page, pageSize: size \}\)/);
    assert.match(page, /downloadGroundReport\(\{ \.\.\.r, format \}\)/);
    assert.match(page, /GROUND_FORMATS\.map/);
    assert.deepEqual(Object.values(gr.GROUND_FORMAT_LABELS), ['Download CSV', 'Download Excel (.xlsx)', 'Download PDF']);
    assert.match(page, /groundKpis\(preview\.summary\)\.map/);
    assert.match(page, /preview\.columns\.map/);
    // Pagination over the whole period; page changes and downloads reuse the previewed period.
    assert.match(page, /<GroundPreviewPager pagination=\{preview\.pagination\} rowsOnPage=\{preview\.rows\.length\} busy=\{!!busy\} onPage=\{gotoPage\} onPageSize=\{changePageSize\} \/>/);
    assert.match(page, /const gotoPage = \(page: number\) => \{ if \(previewReq\) void loadPage\(previewReq, page, pageSize\); \};/);
    assert.match(page, /const r = preview && previewReq \? previewReq : request\(\);/, 'downloads cover the previewed period');
    assert.match(page, /groundCustomRange\(customFrom, customTo, tz\)/);
    assert.match(page, /groundPeriodRange\(period, new Date\(\), tz\)/);
    assert.match(page, /<input type="date" value=\{customFrom\}/);
    assert.match(page, /<input type="date" value=\{customTo\}/);
    assert.ok(!/previewLimit|preview; the download contains/.test(page), 'no silent 100-row cap message');
    assert.ok(!/SAMPLE|mock|Math\.random/i.test(page.slice(page.indexOf('function GroundwaterReportsPanel'), page.indexOf('// ─── Page'))), 'real data only');
  });
});

// Phase 2B: Trends tab (multi-tag SVG chart), Reports tab (run-hours, shift report, CSV export) and
// the App tab navigation.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { MultiTrendChart } from '../src/components/MultiTrendChart';
import { dayIn, fmtReportTime, ReportsView } from '../src/components/ReportsView';
import { TrendsView } from '../src/components/TrendsView';
import { EngineApi } from '../src/lib/api';
import { A } from '../src/lib/pumpHouse';
import { clearToken, setToken } from '../src/lib/session';
import { chooseScale, MAX_TREND_SERIES, nearestBucket, rangeWindow } from '../src/lib/trends';
import type { ShiftReport, TrendBucket, TrendSeries } from '../src/lib/types';
import { DEVICE, FakeSocket, PROJECT, registryOf } from './fixtures';

const NOW_MS = Date.parse('2026-12-20T08:00:00Z');
const now = () => NOW_MS;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearToken();
});

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

const reg = registryOf();
const idOf = (alias: string) => reg[alias].tagId;
const aliasOf = (tagId: string) => Object.values(reg).find((t) => t.tagId === tagId)!.alias;

function bucket(ts: string, v: number, patch: Partial<TrendBucket> = {}): TrendBucket {
  return { ts, min: v - 1, max: v + 1, avg: v, last: v, count: 4, goodCount: 4, uncertainCount: 0, badCount: 0, ...patch };
}

function seriesFor(tagId: string, buckets: TrendBucket[]): TrendSeries {
  const t = reg[aliasOf(tagId)];
  return {
    tagId, name: t.alias, description: t.description, unit: t.engineeringUnit, dataType: t.dataType,
    euMin: t.scaling?.euMin ?? null, euMax: t.scaling?.euMax ?? null, truncated: false, buckets,
    summary: { min: 1, max: 9, avg: 5, last: 5, samples: buckets.length * 4, goodSamples: buckets.length * 4, uncertainSamples: 0, badSamples: 0 },
  };
}

/** A fake engine for /trends: series with three buckets, or none when `empty`. */
function trendsApi(opts: { empty?: boolean } = {}) {
  const urls: URL[] = [];
  const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
    const u = new URL(String(url));
    urls.push(u);
    if (!u.pathname.endsWith('/trends')) return json({ detail: { code: 'NOT_MOCKED', message: u.pathname } }, 404);
    const ids = (u.searchParams.get('tagIds') ?? '').split(',');
    const from = u.searchParams.get('from')!;
    const to = u.searchParams.get('to')!;
    const bs = Math.max(5, Math.ceil((Date.parse(to) - Date.parse(from)) / 1000 / 300));
    const start = Date.parse(from);
    return json({
      projectId: PROJECT, from, to, bucketSeconds: bs, autoBucket: true, targetBuckets: 300,
      series: ids.map((id, i) => seriesFor(id, opts.empty ? [] : [0, 1, 2].map((k) => bucket(new Date(start + k * bs * 1000).toISOString(), 3 + i + k)))),
    });
  });
  return { api: new EngineApi(() => 'tok', 'http://127.0.0.1:8001', fetchImpl as unknown as typeof fetch), urls, fetchImpl };
}

// ─── Trends ──────────────────────────────────────────────────────────────────

describe('TrendsView', () => {
  it('draws one coloured series per selected tag and switches presets', async () => {
    const { api, urls } = trendsApi();
    render(<TrendsView api={api} projectId={PROJECT} registry={reg} now={now} />);
    // Default selection: the "Sump Level & Flow" preset.
    await waitFor(() => expect(screen.getByTestId('multi-trend-chart')).toBeTruthy());
    expect(urls[0].pathname).toBe(`/api/v1/scada/projects/${PROJECT}/trends`);
    expect(urls[0].searchParams.get('tagIds')).toBe([idOf(A.sumpLevel), idOf(A.flow)].join(','));
    expect(screen.getByTestId(`series-${idOf(A.sumpLevel)}`)).toBeTruthy();
    expect(screen.getByTestId(`series-${idOf(A.flow)}`)).toBeTruthy();
    const strokes = [A.sumpLevel, A.flow].map((a) => screen.getByTestId(`series-${idOf(a)}`).querySelector('path.mtrend-line')!.getAttribute('stroke'));
    expect(new Set(strokes).size).toBe(2);
    expect(screen.getByTestId('trends-summary').querySelectorAll('tbody tr').length).toBe(2);

    fireEvent.click(screen.getByTestId('preset-pressure-currents'));
    await waitFor(() => expect(screen.getByTestId(`series-${idOf(A.p3Current)}`)).toBeTruthy());
    expect(urls.at(-1)!.searchParams.get('tagIds')!.split(',')).toEqual([A.pressure, A.p1Current, A.p2Current, A.p3Current].map(idOf));
    expect(screen.queryByTestId(`series-${idOf(A.sumpLevel)}`)).toBeNull();
    // Mixed units (bar + A): normalised axis.
    expect(screen.getByTestId('trends-view').textContent).toContain('Mixed units');
  });

  it('caps the picker at 6 tags and refetches when a chip is toggled', async () => {
    const { api, urls } = trendsApi();
    render(<TrendsView api={api} projectId={PROJECT} registry={reg} now={now} initialAliases={[]} />);
    expect(screen.getByTestId('trends-none')).toBeTruthy();
    const numbers = Object.values(reg).map((t) => t.alias);
    expect(numbers.length).toBeGreaterThan(MAX_TREND_SERIES);
    for (const a of numbers.slice(0, MAX_TREND_SERIES)) fireEvent.click(screen.getByTestId(`chip-${a}`));
    const seventh = screen.getByTestId(`chip-${numbers[MAX_TREND_SERIES]}`) as HTMLInputElement;
    expect(seventh.disabled).toBe(true);
    await waitFor(() => expect(urls.at(-1)!.searchParams.get('tagIds')!.split(',').length).toBe(MAX_TREND_SERIES));
    fireEvent.click(screen.getByTestId(`chip-${numbers[0]}`));
    expect((screen.getByTestId(`chip-${numbers[MAX_TREND_SERIES]}`) as HTMLInputElement).disabled).toBe(false);
    await waitFor(() => expect(urls.at(-1)!.searchParams.get('tagIds')!.split(',').length).toBe(MAX_TREND_SERIES - 1));
  });

  it('range buttons change the requested window; Refresh and Auto-refresh refetch', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { api, urls } = trendsApi();
    render(<TrendsView api={api} projectId={PROJECT} registry={reg} now={now} autoRefreshMs={1000} />);
    await waitFor(() => expect(urls.length).toBe(1));
    const span = (u: URL) => Date.parse(u.searchParams.get('to')!) - Date.parse(u.searchParams.get('from')!);
    expect(span(urls[0])).toBe(3_600_000);
    expect(urls[0].searchParams.get('to')).toBe('2026-12-20T08:00:00.000Z');

    fireEvent.click(screen.getByTestId('range-7d'));
    await waitFor(() => expect(urls.length).toBe(2));
    expect(span(urls[1])).toBe(7 * 24 * 3_600_000);
    expect(screen.getByTestId('range-7d').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('range-15m'));
    await waitFor(() => expect(urls.length).toBe(3));
    expect(span(urls[2])).toBe(15 * 60_000);

    fireEvent.click(screen.getByTestId('trends-refresh'));
    await waitFor(() => expect(urls.length).toBe(4));

    fireEvent.click(screen.getByTestId('trends-auto'));
    await act(async () => { vi.advanceTimersByTime(2100); });
    await waitFor(() => expect(urls.length).toBeGreaterThanOrEqual(6));
    fireEvent.click(screen.getByTestId('trends-auto'));
    const n = urls.length;
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(urls.length).toBe(n);
  });

  it('shows an empty state when there is no stored history, and errors from the engine', async () => {
    const { api } = trendsApi({ empty: true });
    render(<TrendsView api={api} projectId={PROJECT} registry={reg} now={now} />);
    await waitFor(() => expect(screen.getByTestId('trends-empty')).toBeTruthy());
    expect(screen.queryByTestId('multi-trend-chart')).toBeNull();
    cleanup();

    const failing = new EngineApi(() => 'tok', 'http://e', (async () => json({ detail: { code: 'RANGE_TOO_LARGE', message: 'too long' } }, 422)) as unknown as typeof fetch);
    render(<TrendsView api={failing} projectId={PROJECT} registry={reg} now={now} />);
    await waitFor(() => expect(screen.getByTestId('trends-error').textContent).toContain('too long'));
  });
});

describe('MultiTrendChart', () => {
  const from = NOW_MS - 3_600_000;
  const pressure = seriesFor(idOf(A.pressure), [
    bucket('2026-12-20T07:10:00.000Z', 4, { uncertainCount: 1 }),
    bucket('2026-12-20T07:30:00.000Z', 5),
    bucket('2026-12-20T07:50:00.000Z', 6, { badCount: 2 }),
  ]);
  const run = seriesFor(idOf(A.p1Run), [bucket('2026-12-20T07:30:00.000Z', 1, { min: 0, max: 1, avg: 0.75, last: true })]);

  it('hover shows a crosshair and a tooltip with avg / min / max, unit and quality counts', () => {
    render(<MultiTrendChart series={[pressure, run]} from={from} to={NOW_MS} bucketSeconds={60} />);
    const area = screen.getByTestId('trend-hover-area');
    area.getBoundingClientRect = () => ({ left: 0, width: 600, top: 0, height: 300, right: 600, bottom: 300, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.mouseMove(area, { clientX: 300.5 }); // 07:30:30 -> the 07:30 buckets (centre 07:30:30)
    expect(screen.getByTestId('trend-crosshair')).toBeTruthy();
    const tip = screen.getByTestId('trend-tooltip').textContent!;
    expect(tip).toContain(A.pressure);
    expect(tip).toContain('avg 5.00 bar');
    expect(tip).toContain('min 4.00');
    expect(tip).toContain('max 6.00');
    expect(tip).toContain('4 G');
    expect(tip).toContain(A.p1Run);
    expect(tip).toContain('ON · ON 75%');
    fireEvent.mouseLeave(area);
    expect(screen.queryByTestId('trend-tooltip')).toBeNull();
  });

  it('scales: one axis for one unit, % of range for mixed units; nearest bucket within one bucket', () => {
    expect(chooseScale([pressure]).mode).toBe('shared');
    const mixed = chooseScale([pressure, run]);
    expect(mixed.mode).toBe('normalized');
    expect(mixed.toAxis(pressure, 5)).toBeCloseTo(50);
    expect(nearestBucket(pressure, Date.parse('2026-12-20T07:50:20Z'), 60_000)!.badCount).toBe(2);
    expect(nearestBucket(pressure, Date.parse('2026-12-20T07:40:00Z'), 60_000)).toBeNull();
    expect(rangeWindow('24h', NOW_MS)).toEqual({ from: '2026-12-19T08:00:00.000Z', to: '2026-12-20T08:00:00.000Z' });
  });
});

// ─── Reports ─────────────────────────────────────────────────────────────────

const report: ShiftReport = {
  project: { id: PROJECT, name: 'PH-01 Main Pumping Station', description: null },
  mode: 'shift_a', date: '2026-12-20', timezone: 'Asia/Kolkata',
  windowStart: '2026-12-20T00:30:00.000Z', windowEnd: '2026-12-20T08:30:00.000Z', generatedAt: '2026-12-20T08:00:00.000Z',
  analogSummary: [{ tagId: idOf(A.pressure), name: A.pressure, description: null, unit: 'bar', min: 3.9, max: 5.2, avg: 4.4, last: 4.2, samples: 120, goodSamples: 118, uncertainSamples: 0, badSamples: 2 }],
  analogTruncated: false,
  pumpRunHours: [
    { tagId: idOf(A.p1Run), name: A.p1Run, periodRunHours: 6.5, periodStarts: 2, totalRunHours: 1234.25, totalStarts: 310, isRunning: true, liveState: 'RUNNING' },
    { tagId: idOf(A.p2Run), name: A.p2Run, periodRunHours: 1.5, periodStarts: 1, totalRunHours: 900, totalStarts: 200, isRunning: false, liveState: 'STOPPED' },
  ],
  alarmSummary: {
    totalEvents: 5, raisedCount: 2, ackCount: 2, clearedCount: 1, activeUnackCount: 1,
    bySeverity: { CRITICAL: 1, HIGH: 1, MEDIUM: 0, LOW: 0 },
    recentEvents: [{
      id: 'e1', projectId: PROJECT, alarmId: 'a1', ruleId: 'r1', event: 'RAISED', state: 'ACTIVE_UNACK', ts: '2026-12-20T07:45:00.000Z',
      type: 'DIGITAL_TRUE', severity: 'CRITICAL', message: 'Pump P-01 fault / trip', tagId: idOf(A.p1Fault), alias: A.p1Fault,
      deviceId: DEVICE, value: true, user: null, note: null, reason: null, simulation: true,
    }],
  },
};

function reportsApi() {
  const urls: URL[] = [];
  const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
    const u = new URL(String(url));
    urls.push(u);
    if (u.pathname.endsWith('/run-hours')) {
      return json({
        projectId: PROJECT, generatedAt: '2026-12-20T08:00:00.000Z', from: u.searchParams.get('from'), to: u.searchParams.get('to'),
        gapLimitSeconds: 390, staleLimitSeconds: 90,
        pumps: [
          { tagId: idOf(A.p1Run), name: A.p1Run, description: 'Pump 1 run feedback', deviceId: DEVICE, liveState: 'RUNNING', liveQuality: 'GOOD',
            totalRunHours: 1234.25, totalRunSeconds: 4443300, totalStarts: 310, isRunning: true, lastStartAt: '2026-12-20T06:00:00.000Z', lastStopAt: null,
            periodRunHours: 18, periodRunSeconds: 64800, periodStarts: 3 },
          { tagId: idOf(A.p2Run), name: A.p2Run, description: null, deviceId: DEVICE, liveState: 'STOPPED', liveQuality: 'GOOD',
            totalRunHours: 900, totalRunSeconds: 3240000, totalStarts: 200, isRunning: false, lastStartAt: null, lastStopAt: null,
            periodRunHours: 6, periodRunSeconds: 21600, periodStarts: 1 },
        ],
      });
    }
    if (u.pathname.endsWith('/reports/shift')) {
      if (u.searchParams.get('format') === 'csv') {
        return new Response('\ufeffReport Header\r\nProduct,SpaceIoT · Space Automation SCADA\r\n', {
          status: 200, headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="scada-report-daily-2026-12-19.csv"' },
        });
      }
      return json(report);
    }
    return json({ detail: { code: 'NOT_MOCKED', message: u.pathname } }, 404);
  });
  return { api: new EngineApi(() => 'tok', 'http://127.0.0.1:8001', fetchImpl as unknown as typeof fetch), urls };
}

describe('ReportsView', () => {
  it('pump run-hours table: state, period and cumulative hours, starts, duty share', async () => {
    const { api, urls } = reportsApi();
    render(<ReportsView api={api} projectId={PROJECT} now={now} download={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('pump-table')).toBeTruthy());
    expect(urls[0].pathname).toBe(`/api/v1/scada/projects/${PROJECT}/run-hours`);
    expect(urls[0].searchParams.get('from')).toBe('2026-12-19T08:00:00.000Z');
    const p1 = screen.getByTestId(`pump-row-${A.p1Run}`).textContent!;
    expect(p1).toContain('RUNNING');
    expect(p1).toContain('18.00');
    expect(p1).toContain('1234.25');
    expect(p1).toContain('310');
    expect(p1).toContain('75.0%');
    expect(p1).toContain('20/12/2026 11:30:00'); // 06:00Z in IST
    const p2 = screen.getByTestId(`pump-row-${A.p2Run}`).textContent!;
    expect(p2).toContain('STOPPED');
    expect(p2).toContain('25.0%');
    expect(screen.getByTestId('duty-bar').querySelectorAll('.duty-seg').length).toBe(2);

    fireEvent.click(screen.getByTestId('rh-period-7d'));
    await waitFor(() => expect(urls.at(-1)!.searchParams.get('from')).toBe('2026-12-13T08:00:00.000Z'));
  });

  it('Generate Report previews analog KPIs, pumps, alarm badges and recent events', async () => {
    const { api, urls } = reportsApi();
    render(<ReportsView api={api} projectId={PROJECT} now={now} download={vi.fn()} />);
    expect((screen.getByTestId('report-date') as HTMLInputElement).value).toBe('2026-12-20'); // today in IST
    fireEvent.change(screen.getByTestId('report-shift'), { target: { value: 'shift_b' } });
    fireEvent.click(screen.getByTestId('report-generate'));
    await waitFor(() => expect(screen.getByTestId('report-preview')).toBeTruthy());
    const q = urls.at(-1)!;
    expect(q.pathname).toBe(`/api/v1/scada/projects/${PROJECT}/reports/shift`);
    expect(Object.fromEntries(q.searchParams)).toEqual({ mode: 'shift_b', format: 'json', date: '2026-12-20', tz: 'Asia/Kolkata' });

    const preview = screen.getByTestId('report-preview');
    expect(preview.textContent).toContain('PH-01 Main Pumping Station');
    expect(preview.textContent).toContain('20/12/2026 06:00:00'); // window start in IST
    expect(within(screen.getByTestId('report-analog')).getByText(A.pressure)).toBeTruthy();
    expect(screen.getByTestId('report-analog').textContent).toContain('4.40');
    expect(screen.getByTestId('report-pumps').textContent).toContain('6.50');
    const badges = screen.getByTestId('report-alarm-badges').textContent!;
    expect(badges).toContain('Raised 2');
    expect(badges).toContain('Active unacked 1');
    expect(badges).toContain('CRITICAL 1');
    expect(screen.getByTestId('report-events').textContent).toContain('Pump P-01 fault / trip');

    // Daily and custom send the right query.
    fireEvent.click(screen.getByTestId('report-kind-daily'));
    fireEvent.click(screen.getByTestId('report-generate'));
    await waitFor(() => expect(urls.at(-1)!.searchParams.get('mode')).toBe('daily'));
    fireEvent.click(screen.getByTestId('report-kind-custom'));
    fireEvent.click(screen.getByTestId('report-generate'));
    expect(screen.getByTestId('report-error').textContent).toContain('custom window');
    fireEvent.change(screen.getByTestId('report-from'), { target: { value: '2026-12-19T06:00' } });
    fireEvent.change(screen.getByTestId('report-to'), { target: { value: '2026-12-19T18:00' } });
    fireEvent.click(screen.getByTestId('report-generate'));
    await waitFor(() => expect(urls.at(-1)!.searchParams.get('mode')).toBe('custom'));
    expect(urls.at(-1)!.searchParams.get('from')).toBe(new Date('2026-12-19T06:00').toISOString());
    expect(urls.at(-1)!.searchParams.has('date')).toBe(false);
  });

  it('Export CSV downloads the server file with its Content-Disposition name', async () => {
    const { api, urls } = reportsApi();
    const download = vi.fn();
    render(<ReportsView api={api} projectId={PROJECT} now={now} download={download} />);
    fireEvent.click(screen.getByTestId('report-kind-daily'));
    fireEvent.change(screen.getByTestId('report-date'), { target: { value: '2026-12-19' } });
    fireEvent.click(screen.getByTestId('report-csv'));
    await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    expect(Object.fromEntries(urls.at(-1)!.searchParams)).toEqual({ mode: 'daily', format: 'csv', date: '2026-12-19', tz: 'Asia/Kolkata' });
    const [blob, filename] = download.mock.calls[0] as [Blob, string];
    expect(filename).toBe('scada-report-daily-2026-12-19.csv');
    expect(await blob.text()).toContain('Report Header');
  });

  it('formats report times as DD/MM/YYYY HH:mm:ss in the report time zone', () => {
    expect(fmtReportTime('2026-12-20T18:45:07.000Z', 'Asia/Kolkata')).toBe('21/12/2026 00:15:07');
    expect(fmtReportTime(null, 'Asia/Kolkata')).toBe('—');
    expect(dayIn(Date.parse('2026-12-20T20:00:00Z'), 'Asia/Kolkata')).toBe('2026-12-21');
  });
});

// ─── App navigation ──────────────────────────────────────────────────────────

const exp = Math.floor(Date.now() / 1000) + 900;
const TOKEN = `h.${btoa(JSON.stringify({ _id: 'u1', type: 'access', exp })).replace(/=+$/, '')}.s`;

describe('App: Trends and Reports tabs', () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
  });

  it('switches between Mimic, Live Tags, Alarms, Trends and Reports', async () => {
    const paths: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
      const u = new URL(String(url));
      const path = u.pathname;
      paths.push(path);
      if (path.endsWith('/health')) return json({ status: 'ok' });
      if (path.endsWith('/me')) return json({ id: 'u1', name: 'Viewer', role: 'operator', canAccessScada: true });
      if (path.endsWith('/projects')) return json([{ id: PROJECT, name: 'PH-01 Main Pumping Station', description: null, schemaVersion: 1, createdAt: 'x', updatedAt: 'x', role: 'viewer', shared: true }]);
      if (path.endsWith('/plc-tags')) return json(Object.values(reg));
      if (path.endsWith('/alarms')) return json({ projectId: PROJECT, serverTime: 'now', alarms: [], counts: { total: 0, unacked: 0, bySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 }, unackedBySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 } } });
      if (path.endsWith('/live')) return json({ projectId: PROJECT, serverTime: 'now', staleAfterSeconds: 90, simulator: { running: false }, tags: [], byAlias: {} });
      if (path.endsWith('/trends')) {
        const ids = (u.searchParams.get('tagIds') ?? '').split(',');
        return json({ projectId: PROJECT, from: u.searchParams.get('from'), to: u.searchParams.get('to'), bucketSeconds: 15, autoBucket: true, targetBuckets: 300,
                      series: ids.map((id) => seriesFor(id, [])) });
      }
      if (path.endsWith('/run-hours')) return json({ projectId: PROJECT, generatedAt: 'now', from: null, to: null, gapLimitSeconds: 390, staleLimitSeconds: 90, pumps: [] });
      return json({ detail: { code: 'NOT_MOCKED', message: path } }, 404);
    }));
    setToken(TOKEN);
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('view-trends')).toBeTruthy());

    fireEvent.click(screen.getByTestId('view-trends'));
    expect(screen.getByTestId('view-trends').className).toContain('active');
    await waitFor(() => expect(screen.getByTestId('trends-view')).toBeTruthy());
    await waitFor(() => expect(paths.some((p) => p.endsWith('/trends'))).toBe(true));
    await waitFor(() => expect(screen.getByTestId('trends-empty')).toBeTruthy());

    fireEvent.click(screen.getByTestId('view-reports'));
    await waitFor(() => expect(screen.getByTestId('reports-view')).toBeTruthy());
    expect(screen.queryByTestId('trends-view')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('rh-empty')).toBeTruthy());
    expect(paths.some((p) => p.endsWith('/run-hours'))).toBe(true);

    fireEvent.click(screen.getByTestId('view-alarms'));
    expect(screen.getByTestId('alarms-view')).toBeTruthy();
    fireEvent.click(screen.getByTestId('view-mimic'));
    expect(screen.queryByTestId('reports-view')).toBeNull();
  });
});

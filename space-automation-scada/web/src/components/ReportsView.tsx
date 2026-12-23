// Phase 2B Reports tab: pump duty / run-hours (GET /run-hours) and the shift / daily report
// (GET /reports/shift, JSON preview + CSV export). Every project member may read and export.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { EngineApi } from '../lib/api';
import type { ReportMode, ReportQuery, RunHoursResponse, Severity, ShiftReport } from '../lib/types';
import { pumpLabel } from '../lib/vidc';

export const REPORT_TIMEZONE = 'Asia/Kolkata';
const SEVERITIES: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const PERIODS = [
  { key: '8h', label: 'Last 8 h', ms: 8 * 3_600_000 },
  { key: '24h', label: 'Last 24 h', ms: 24 * 3_600_000 },
  { key: '7d', label: 'Last 7 days', ms: 7 * 24 * 3_600_000 },
] as const;
type PeriodKey = (typeof PERIODS)[number]['key'];
type ReportKind = 'shift' | 'daily' | 'custom';
const SHIFT_LABELS: Record<'shift_a' | 'shift_b' | 'shift_c', string> = {
  shift_a: 'Shift A (06–14)', shift_b: 'Shift B (14–22)', shift_c: 'Shift C (22–06)',
};

interface Props {
  api: EngineApi;
  projectId: string;
  timezone?: string;
  now?: () => number;
  /** Saves the CSV; tests inject a spy. */
  download?: (blob: Blob, filename: string) => void;
}

export function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** YYYY-MM-DD of `t` in the report time zone (falls back to the browser's zone). */
export function dayIn(t: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
  } catch {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
}

/** DD/MM/YYYY HH:mm:ss in the report time zone, like the CSV export. */
export function fmtReportTime(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(d).map((x) => [x.type, x.value]));
    return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}:${p.second}`;
  } catch {
    return d.toLocaleString();
  }
}

/** "P-01" with the run-feedback alias beside it (VIDC.P01.Run, PH01.P02.Run, ...); the plain alias otherwise. */
function PumpName({ name }: { name: string }) {
  const label = pumpLabel(name);
  return label ? <><b>{label}</b> <span className="muted small">{name}</span></> : <>{name}</>;
}

function hours(v: number | null | undefined): string {
  return v === null || v === undefined ? '—' : v.toFixed(2);
}

function num(v: number | null): string {
  return v === null ? '—' : v.toFixed(Math.abs(v) >= 100 ? 1 : 2);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : 'Request failed';
}

export function ReportsView({ api, projectId, timezone = REPORT_TIMEZONE, now = Date.now, download = saveBlob }: Props) {
  // ─── pump run-hours ───
  const [period, setPeriod] = useState<PeriodKey>('24h');
  const [runHours, setRunHours] = useState<RunHoursResponse | null>(null);
  const [rhError, setRhError] = useState<string | null>(null);
  const [rhLoading, setRhLoading] = useState(false);

  const loadRunHours = useCallback(async () => {
    const ms = PERIODS.find((p) => p.key === period)!.ms;
    const t = now();
    setRhLoading(true);
    setRhError(null);
    try {
      setRunHours(await api.runHours(projectId, { from: new Date(t - ms).toISOString(), to: new Date(t).toISOString() }));
    } catch (e) {
      setRhError(errText(e));
    } finally {
      setRhLoading(false);
    }
  }, [api, projectId, period, now]);
  useEffect(() => { void loadRunHours(); }, [loadRunHours]);

  const periodTotal = useMemo(() => (runHours?.pumps ?? []).reduce((s, p) => s + (p.periodRunSeconds ?? 0), 0), [runHours]);

  // ─── shift / daily report ───
  const [kind, setKind] = useState<ReportKind>('shift');
  const [shift, setShift] = useState<'shift_a' | 'shift_b' | 'shift_c'>('shift_a');
  const [date, setDate] = useState(() => dayIn(now(), timezone));
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [report, setReport] = useState<ShiftReport | null>(null);
  const [repError, setRepError] = useState<string | null>(null);
  const [repBusy, setRepBusy] = useState<'json' | 'csv' | null>(null);

  function query(): ReportQuery | null {
    const mode: ReportMode = kind === 'shift' ? shift : kind;
    if (mode === 'custom') {
      if (!customFrom || !customTo) { setRepError('Pick a start and an end for the custom window.'); return null; }
      // datetime-local values are wall-clock times in the browser's zone.
      const from = new Date(customFrom);
      const to = new Date(customTo);
      if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) { setRepError('The custom window must end after it starts.'); return null; }
      return { mode, from: from.toISOString(), to: to.toISOString(), tz: timezone };
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { setRepError('Pick a report date.'); return null; }
    return { mode, date, tz: timezone };
  }

  async function generate() {
    const q = query();
    if (!q) return;
    setRepBusy('json');
    setRepError(null);
    try {
      setReport(await api.shiftReport(projectId, q));
    } catch (e) {
      setRepError(errText(e));
    } finally {
      setRepBusy(null);
    }
  }

  async function exportCsv() {
    const q = query();
    if (!q) return;
    setRepBusy('csv');
    setRepError(null);
    try {
      const { blob, filename } = await api.shiftReportCsv(projectId, q);
      download(blob, filename);
    } catch (e) {
      setRepError(errText(e));
    } finally {
      setRepBusy(null);
    }
  }

  const tz = report?.timezone ?? timezone;

  return (
    <div className="reports-view" data-testid="reports-view">
      <section className="panel">
        <div className="toolbar">
          <h2 className="panel-title">Pump duty &amp; run-hours</h2>
          <div className="grow" />
          <div className="seg" role="group" aria-label="Run-hours period">
            {PERIODS.map((p) => (
              <button key={p.key} className={period === p.key ? 'seg-btn active' : 'seg-btn'} aria-pressed={period === p.key}
                      onClick={() => setPeriod(p.key)} data-testid={`rh-period-${p.key}`}>{p.label}</button>
            ))}
          </div>
          <button className="btn" onClick={() => void loadRunHours()} disabled={rhLoading} data-testid="rh-refresh">↻ Refresh</button>
        </div>
        {rhError && <div className="notice notice-error" data-testid="rh-error">Run-hours: {rhError}</div>}
        {!runHours && rhLoading && <div className="muted">Loading run-hours…</div>}
        {runHours && runHours.pumps.length === 0 && (
          <div className="trend-empty" data-testid="rh-empty">
            No run-feedback tags. Name a boolean tag <code>*.Run</code>, <code>*.Running</code> or <code>*.RunFeedback</code>, or turn on
            “Track run-hours” for it.
          </div>
        )}
        {runHours && runHours.pumps.length > 0 && (
          <>
            <div className="duty-bar" role="img" aria-label="Duty share in the period" data-testid="duty-bar">
              {runHours.pumps.map((p, i) => {
                const share = periodTotal > 0 ? ((p.periodRunSeconds ?? 0) / periodTotal) * 100 : 0;
                return share > 0 ? (
                  <div key={p.tagId} className={`duty-seg duty-${i % 6}`} style={{ width: `${share}%` }} title={`${pumpLabel(p.name) ?? p.name}: ${share.toFixed(1)}%`}>
                    {share >= 12 ? `${pumpLabel(p.name) ?? p.name} ${share.toFixed(0)}%` : ''}
                  </div>
                ) : null;
              })}
              {periodTotal === 0 && <div className="duty-none">No pump ran in this period.</div>}
            </div>
            <table className="data-table" data-testid="pump-table">
              <thead>
                <tr><th>Pump (run feedback)</th><th>State</th><th>Period h</th><th>Period starts</th><th>Duty share</th><th>Cumulative h</th><th>Total starts</th><th>Last start</th><th>Last stop</th></tr>
              </thead>
              <tbody>
                {runHours.pumps.map((p) => (
                  <tr key={p.tagId} data-testid={`pump-row-${p.name}`}>
                    <td><PumpName name={p.name} />{p.description ? <div className="muted small">{p.description}</div> : null}</td>
                    <td><span className={`run-state run-${p.liveState.toLowerCase()}`}>{p.liveState}</span></td>
                    <td>{hours(p.periodRunHours)}</td>
                    <td>{p.periodStarts ?? '—'}</td>
                    <td>{periodTotal > 0 ? `${(((p.periodRunSeconds ?? 0) / periodTotal) * 100).toFixed(1)}%` : '—'}</td>
                    <td>{hours(p.totalRunHours)}</td>
                    <td>{p.totalStarts}</td>
                    <td className="small">{fmtReportTime(p.lastStartAt, timezone)}</td>
                    <td className="small">{fmtReportTime(p.lastStopAt, timezone)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </section>

      <section className="panel">
        <div className="toolbar">
          <h2 className="panel-title">Shift / daily report</h2>
          <span className="muted small">Times in {timezone}</span>
        </div>
        <div className="toolbar report-form">
          <div className="seg" role="group" aria-label="Report type">
            {(['shift', 'daily', 'custom'] as const).map((k) => (
              <button key={k} className={kind === k ? 'seg-btn active' : 'seg-btn'} aria-pressed={kind === k} onClick={() => setKind(k)}
                      data-testid={`report-kind-${k}`}>{k === 'shift' ? 'Shift' : k === 'daily' ? 'Daily' : 'Custom'}</button>
            ))}
          </div>
          {kind === 'shift' && (
            <select value={shift} onChange={(e) => setShift(e.target.value as typeof shift)} aria-label="Shift" data-testid="report-shift">
              {Object.entries(SHIFT_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          )}
          {kind !== 'custom' && (
            <label className="small">Date <input type="date" value={date} onChange={(e) => setDate(e.target.value)} data-testid="report-date" /></label>
          )}
          {kind === 'custom' && (
            <>
              <label className="small">From <input type="datetime-local" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} data-testid="report-from" /></label>
              <label className="small">To <input type="datetime-local" value={customTo} onChange={(e) => setCustomTo(e.target.value)} data-testid="report-to" /></label>
            </>
          )}
          <button className="btn btn-primary" onClick={() => void generate()} disabled={repBusy !== null} data-testid="report-generate">
            {repBusy === 'json' ? 'Generating…' : 'Generate Report'}
          </button>
          <button className="btn" onClick={() => void exportCsv()} disabled={repBusy !== null} data-testid="report-csv">
            {repBusy === 'csv' ? 'Exporting…' : '⬇ Export CSV'}
          </button>
        </div>
        {repError && <div className="notice notice-error" data-testid="report-error">Report: {repError}</div>}

        {report && (
          <div className="report-preview" data-testid="report-preview">
            <div className="report-head">
              <b>{report.project.name}</b> · {report.mode === 'daily' ? 'Daily' : report.mode === 'custom' ? 'Custom' : SHIFT_LABELS[report.mode as keyof typeof SHIFT_LABELS]}
              <span className="muted small"> · {fmtReportTime(report.windowStart, tz)} → {fmtReportTime(report.windowEnd, tz)} · generated {fmtReportTime(report.generatedAt, tz)}</span>
            </div>

            <div className="alarm-badges" data-testid="report-alarm-badges">
              <span className="badge">Events {report.alarmSummary.totalEvents}</span>
              <span className="badge">Raised {report.alarmSummary.raisedCount}</span>
              <span className="badge">Acked {report.alarmSummary.ackCount}</span>
              <span className="badge">Cleared {report.alarmSummary.clearedCount}</span>
              <span className={report.alarmSummary.activeUnackCount ? 'badge badge-alarm' : 'badge'}>Active unacked {report.alarmSummary.activeUnackCount}</span>
              {SEVERITIES.map((s) => (
                <span key={s} className={`badge sev-${s.toLowerCase()}`}>{s} {report.alarmSummary.bySeverity[s] ?? 0}</span>
              ))}
            </div>

            <h3>Analog summary</h3>
            {report.analogSummary.length === 0 ? <div className="muted">No analog tags.</div> : (
              <table className="data-table" data-testid="report-analog">
                <thead><tr><th>Tag</th><th>Unit</th><th>Min</th><th>Max</th><th>Avg</th><th>Last</th><th>Samples</th><th>Bad</th></tr></thead>
                <tbody>
                  {report.analogSummary.map((r) => (
                    <tr key={r.tagId}>
                      <td>{r.name}</td><td>{r.unit ?? ''}</td><td>{num(r.min)}</td><td>{num(r.max)}</td><td>{num(r.avg)}</td><td>{num(r.last)}</td>
                      <td>{r.samples}</td><td>{r.badSamples}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {report.analogTruncated && <div className="muted small">Only the first analog tags are listed.</div>}

            <h3>Pump run-hours</h3>
            {report.pumpRunHours.length === 0 ? <div className="muted">No run-feedback tags.</div> : (
              <table className="data-table" data-testid="report-pumps">
                <thead><tr><th>Pump</th><th>Run h (window)</th><th>Starts (window)</th><th>Cumulative h</th><th>Total starts</th><th>Now</th></tr></thead>
                <tbody>
                  {report.pumpRunHours.map((p) => (
                    <tr key={p.tagId}>
                      <td><PumpName name={p.name} /></td><td>{hours(p.periodRunHours)}</td><td>{p.periodStarts}</td><td>{hours(p.totalRunHours)}</td><td>{p.totalStarts}</td>
                      <td><span className={`run-state run-${p.liveState.toLowerCase()}`}>{p.liveState}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <h3>Recent alarm events</h3>
            {report.alarmSummary.recentEvents.length === 0 ? <div className="muted" data-testid="report-no-events">No alarm events in this window.</div> : (
              <table className="data-table" data-testid="report-events">
                <thead><tr><th>Time</th><th>Event</th><th>Severity</th><th>Tag</th><th>Message</th><th>User</th></tr></thead>
                <tbody>
                  {report.alarmSummary.recentEvents.map((e) => (
                    <tr key={e.id}>
                      <td className="small">{fmtReportTime(e.ts, tz)}</td><td>{e.event}</td>
                      <td><span className={`badge sev-${e.severity.toLowerCase()}`}>{e.severity}</span></td>
                      <td>{e.alias ?? e.tagId ?? '—'}</td><td>{e.message}</td><td>{e.user?.email ?? e.user?.name ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

// Phase 2B Trends tab: pick up to 6 tags (chips or presets: Pump House, or VIDC since Phase 3A), a range (15 min .. 7 days),
// refresh by hand or every 30 s, and read the downsampled history of GET /projects/{id}/trends.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EngineApi } from '../lib/api';
import { formatBucketSize, MAX_TREND_SERIES, presetsFor, rangeWindow, SERIES_COLORS, TREND_RANGES, type TrendRange } from '../lib/trends';
import type { PlcTag, TrendsResponse } from '../lib/types';
import { MultiTrendChart } from './MultiTrendChart';

interface Props {
  api: EngineApi;
  projectId: string;
  registry: Record<string, PlcTag>; // by alias
  initialAliases?: string[];
  autoRefreshMs?: number;
  now?: () => number;
}

export const AUTO_REFRESH_MS = 30_000;

function defaultSelection(registry: Record<string, PlcTag>): string[] {
  const preset = presetsFor(registry)[0].aliases.filter((a) => registry[a]);
  if (preset.length) return preset;
  return Object.values(registry).filter((t) => t.dataType === 'number').map((t) => t.alias).sort().slice(0, 2);
}

export function TrendsView({ api, projectId, registry, initialAliases, autoRefreshMs = AUTO_REFRESH_MS, now = Date.now }: Props) {
  const tags = useMemo(() => Object.values(registry).sort((a, b) => (a.dataType === b.dataType ? a.alias.localeCompare(b.alias) : a.dataType === 'number' ? -1 : 1)), [registry]);
  const [selected, setSelected] = useState<string[]>(() => (initialAliases ?? defaultSelection(registry)).filter((a) => registry[a]).slice(0, MAX_TREND_SERIES));
  const presets = useMemo(() => presetsFor(registry), [registry]);
  const [range, setRange] = useState<TrendRange>('1h');
  const [auto, setAuto] = useState(false);
  const [data, setData] = useState<TrendsResponse | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  // The registry arrives after the first render: pick a default once it is there.
  useEffect(() => {
    setSelected((cur) => {
      if (!cur.length && tags.length && initialAliases === undefined) return defaultSelection(registry);
      const kept = cur.filter((a) => registry[a]);
      return kept.length === cur.length ? cur : kept;
    });
  }, [registry, tags.length, initialAliases]);

  const tagKey = selected.map((a) => registry[a]?.tagId).filter((t): t is string => Boolean(t)).join(',');
  const tagIds = useMemo(() => (tagKey ? tagKey.split(',') : []), [tagKey]);

  const load = useCallback(async () => {
    if (!tagIds.length) { setData(null); setStatus('idle'); return; }
    const id = ++request.current;
    setStatus((s) => (s === 'ready' ? 'ready' : 'loading'));
    setError(null);
    try {
      const r = await api.trends(projectId, tagIds, rangeWindow(range, now()));
      if (id === request.current) { setData(r); setStatus('ready'); }
    } catch (e) {
      if (id === request.current) { setStatus('error'); setError(e instanceof Error ? e.message : 'Request failed'); }
    }
  }, [api, projectId, tagIds, range, now]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!auto) return;
    const t = setInterval(() => { void load(); }, autoRefreshMs);
    return () => clearInterval(t);
  }, [auto, autoRefreshMs, load]);

  function toggle(alias: string) {
    setSelected((cur) => (cur.includes(alias) ? cur.filter((a) => a !== alias) : cur.length >= MAX_TREND_SERIES ? cur : [...cur, alias]));
  }

  const colorOf = (alias: string) => SERIES_COLORS[selected.indexOf(alias) % SERIES_COLORS.length];
  const full = selected.length >= MAX_TREND_SERIES;

  return (
    <div className="trends-view" data-testid="trends-view">
      <div className="toolbar">
        <div className="seg" role="group" aria-label="Time range">
          {TREND_RANGES.map((r) => (
            <button key={r.key} className={range === r.key ? 'seg-btn active' : 'seg-btn'} aria-pressed={range === r.key}
                    onClick={() => setRange(r.key)} data-testid={`range-${r.key}`}>{r.label}</button>
          ))}
        </div>
        <button className="btn" onClick={() => void load()} disabled={status === 'loading'} data-testid="trends-refresh">↻ Refresh</button>
        <label className="toggle small">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} data-testid="trends-auto" />
          Auto-refresh ({Math.round(autoRefreshMs / 1000)} s)
        </label>
        <div className="grow" />
        {presets.map((p) => {
          const usable = p.aliases.filter((a) => registry[a]);
          return (
            <button key={p.key} className="btn btn-ghost" disabled={!usable.length} onClick={() => setSelected(usable.slice(0, MAX_TREND_SERIES))}
                    data-testid={`preset-${p.key}`}>{p.label}</button>
          );
        })}
      </div>

      <div className="chips" role="group" aria-label={`Tags (up to ${MAX_TREND_SERIES})`} data-testid="trend-tags">
        {tags.length === 0 && <span className="muted small">This project has no PLC tags yet.</span>}
        {tags.map((t) => {
          const on = selected.includes(t.alias);
          return (
            <label key={t.tagId} className={`chip${on ? ' chip-on' : ''}${!on && full ? ' chip-disabled' : ''}`} title={t.description ?? t.tagId}
                   style={on ? { borderColor: colorOf(t.alias) } : undefined}>
              <input type="checkbox" checked={on} disabled={!on && full} onChange={() => toggle(t.alias)} data-testid={`chip-${t.alias}`} />
              {on && <span className="mtrend-swatch" style={{ background: colorOf(t.alias) }} />}
              {t.alias}{t.engineeringUnit ? <span className="muted"> ({t.engineeringUnit})</span> : null}
            </label>
          );
        })}
      </div>
      {full && <div className="muted small">At most {MAX_TREND_SERIES} tags at once.</div>}

      {status === 'error' && <div className="notice notice-error" data-testid="trends-error">Trends: {error}</div>}
      {!selected.length && <div className="trend-empty" data-testid="trends-none">Select one or more tags to draw their trend.</div>}
      {selected.length > 0 && status === 'loading' && !data && <div className="muted" data-testid="trends-loading">Loading trends…</div>}
      {selected.length > 0 && data && (
        <>
          <div className="muted small" data-testid="trends-meta">
            {new Date(data.from).toLocaleString()} → {new Date(data.to).toLocaleString()} · {formatBucketSize(data.bucketSeconds)} buckets
            {data.series.some((s) => s.truncated) ? ' · some history was cut off' : ''}
          </div>
          <MultiTrendChart series={data.series} from={Date.parse(data.from)} to={Date.parse(data.to)} bucketSeconds={data.bucketSeconds}
                           colors={data.series.map((s) => colorOf(s.name))} />
          <table className="data-table trend-summary" data-testid="trends-summary">
            <thead><tr><th>Tag</th><th>Min</th><th>Max</th><th>Avg</th><th>Last</th><th>Samples</th><th>Quality</th></tr></thead>
            <tbody>
              {data.series.map((s) => (
                <tr key={s.tagId}>
                  <td><span className="mtrend-swatch" style={{ background: colorOf(s.name) }} /> {s.name} <span className="muted small">{s.unit ?? ''}</span></td>
                  {s.dataType === 'bool'
                    ? <><td>—</td><td>—</td><td>{s.summary.avg === null ? '—' : `${Math.round(s.summary.avg * 100)}% ON`}</td><td>{s.summary.last === null ? '—' : s.summary.last ? 'ON' : 'OFF'}</td></>
                    : <><td>{num(s.summary.min)}</td><td>{num(s.summary.max)}</td><td>{num(s.summary.avg)}</td><td>{num(s.summary.last as number | null)}</td></>}
                  <td>{s.summary.samples}</td>
                  <td className="small">{s.summary.goodSamples} GOOD{s.summary.uncertainSamples ? ` · ${s.summary.uncertainSamples} UNCERTAIN` : ''}{s.summary.badSamples ? ` · ${s.summary.badSamples} BAD` : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

function num(v: number | null): string {
  return v === null ? '—' : v.toFixed(Math.abs(v) >= 100 ? 1 : 2);
}

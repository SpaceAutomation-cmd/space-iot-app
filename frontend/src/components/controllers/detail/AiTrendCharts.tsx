'use client';

/**
 * Analog-input trends in ENGINEERING units (Phase 2A). Each AI is plotted with its configured tag
 * and unit ("Header Pressure (bar)"); an AI without scaling is plotted in volts and labelled
 * "AI1 (V — unconfigured)". Channels can be toggled for comparison; up to two different units
 * get their own axes. Configured LL/L/H/HH alarm limits are drawn as dashed reference lines.
 * Read-only: nothing here sends anything to the controller.
 */
import { memo, useMemo, useState } from 'react';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Activity, LineChart as LineChartIcon } from 'lucide-react';
import { useTheme } from 'next-themes';
import { HISTORY_RANGES, HistoryRangeKey } from '@/lib/controllerStatus';
import { TrendPoint, TrendSeries, assignAxes, isIsolatedTrendPoint } from '@/lib/controllerTrends';
import { DetailCard } from './DetailCard';

// Series colours per theme (dark palette = the previous AI1/AI2 colours first). Light uses darker
// shades so lines and labels stay readable on white.
const PALETTE = {
  dark: { series: ['#22d3ee', '#f59e0b', '#a78bfa', '#34d399', '#f472b6', '#60a5fa'], tick: '#94a3b8' },
  light: { series: ['#0891b2', '#d97706', '#7c3aed', '#059669', '#db2777', '#2563eb'], tick: '#64748b' },
} as const;

type TickFormat = 'datetime' | 'time' | 'seconds';
const FORMATS: Record<TickFormat, Intl.DateTimeFormatOptions> = {
  datetime: { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  time: { hour: '2-digit', minute: '2-digit' },
  seconds: { hour: '2-digit', minute: '2-digit', second: '2-digit' },
};
const timeLabel = (t: number, format: TickFormat) => new Date(t).toLocaleString(undefined, FORMATS[format]);

/** Only draw a dot for samples with no neighbour, so isolated real samples remain visible. */
function isolatedDot(points: TrendPoint[], key: string, color: string) {
  // eslint-disable-next-line react/display-name
  return (props: { cx?: number; cy?: number; index?: number }) => {
    const { cx, cy, index = -1 } = props;
    if (cx === undefined || cy === undefined || !isIsolatedTrendPoint(points, index, key)) return <g key={`${key}-${index}`} />;
    return <circle key={`${key}-${index}`} cx={cx} cy={cy} r={2.5} fill={color} />;
  };
}

function useSeriesColors() {
  const { resolvedTheme } = useTheme();
  return PALETTE[resolvedTheme === 'light' ? 'light' : 'dark'];
}

/** Toggle chips: they are also the legend (colour + tag + unit). */
function SeriesToggles({ series, visible, onToggle }: { series: TrendSeries[]; visible: Set<string>; onToggle: (key: string) => void }) {
  const c = useSeriesColors();
  if (series.length < 1) return null;
  return (
    <div role="group" aria-label="Channels shown" className="flex flex-wrap gap-1.5 mb-3">
      {series.map((s, i) => {
        const on = visible.has(s.key);
        return (
          <button
            key={s.key}
            type="button"
            aria-pressed={on}
            onClick={() => onToggle(s.key)}
            title={s.configured ? `${s.code}${s.scaled ? ' — scaled' : ' — volts'}` : `${s.code} has no tag or scaling configured`}
            className={`inline-flex items-center gap-1.5 px-2 py-1 text-xs rounded-lg border transition-colors ${on ? 'border-border bg-card text-foreground' : 'border-border/40 text-muted-foreground line-through decoration-1'}`}
          >
            <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: c.series[i % c.series.length], opacity: on ? 1 : 0.35 }} aria-hidden="true" />
            {s.label}
          </button>
        );
      })}
    </div>
  );
}

function TrendLines({ points, series, visible, domain, height, tickFormat }: {
  points: TrendPoint[]; series: TrendSeries[]; visible: Set<string>;
  domain: [number, number] | ['dataMin', 'dataMax']; height: number; tickFormat: TickFormat;
}) {
  const c = useSeriesColors();
  const shown = series.filter((s) => visible.has(s.key));
  const axes = assignAxes(shown);
  const colorOf = (s: TrendSeries) => c.series[series.indexOf(s) % c.series.length];
  const byKey = new Map(series.map((s) => [s.key, s]));
  if (!shown.length) return <p className="py-8 text-center text-sm text-muted-foreground">Select at least one channel to plot.</p>;
  const axisUnit = (u: string | null) => (u ? ` ${u}` : undefined);
  return (
    <div style={{ height }} className="w-full min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={points} margin={{ top: 8, right: axes.rightUnit !== null ? 4 : 12, bottom: 0, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.15)" />
          <XAxis
            dataKey="t" type="number" scale="time" domain={domain}
            // Fixed range (history): evenly spaced ticks across the WHOLE window, so empty
            // stretches before the first sample are labelled too (not just where data exists).
            ticks={typeof domain[0] === 'number' && typeof domain[1] === 'number' && domain[1] > domain[0]
              ? [0, 0.25, 0.5, 0.75, 1].map((f) => (domain[0] as number) + f * ((domain[1] as number) - (domain[0] as number)))
              : undefined}
            tickFormatter={(t: number) => timeLabel(t, tickFormat)}
            tick={{ fontSize: 11, fill: c.tick }} stroke="rgba(148,163,184,0.35)" minTickGap={40}
            interval="preserveStartEnd"
          />
          <YAxis
            yAxisId="left" unit={axes.mixed ? undefined : axisUnit(axes.leftUnit)} width={64}
            tick={{ fontSize: 11, fill: c.tick }} stroke="rgba(148,163,184,0.35)" domain={['auto', 'auto']} allowDecimals
          />
          {axes.rightUnit !== null && (
            <YAxis
              yAxisId="right" orientation="right" unit={axisUnit(axes.rightUnit)} width={64}
              tick={{ fontSize: 11, fill: c.tick }} stroke="rgba(148,163,184,0.35)" domain={['auto', 'auto']} allowDecimals
            />
          )}
          <Tooltip
            labelFormatter={(t) => timeLabel(Number(t), tickFormat === 'seconds' ? 'seconds' : 'datetime')}
            formatter={(v: number | string, _name: string, item: { dataKey?: string | number }) => {
              const s = byKey.get(String(item?.dataKey));
              const text = typeof v === 'number' ? `${v.toFixed(s?.decimals ?? 2)}${s?.unit ? ` ${s.unit}` : ''}` : '—';
              return [text, s?.label ?? String(item?.dataKey)];
            }}
            contentStyle={{ background: 'hsl(var(--card))', border: '1px solid hsl(var(--border))', borderRadius: 8, fontSize: 12 }}
          />
          {shown.flatMap((s) => s.thresholds.map((th) => (
            <ReferenceLine
              key={`${s.key}-${th.short}`}
              yAxisId={axes.axisOf[s.key]}
              y={th.value}
              stroke={colorOf(s)}
              strokeOpacity={th.enabled ? 0.8 : 0.35}
              strokeDasharray={th.short.length === 2 ? '6 3' : '2 3'}
              ifOverflow="extendDomain"
              label={{ value: `${s.code} ${th.short}${th.enabled ? '' : ' (off)'}`, position: 'insideTopRight', fontSize: 10, fill: c.tick }}
            />
          )))}
          {shown.map((s) => (
            <Line
              key={s.key} name={s.label} yAxisId={axes.axisOf[s.key]} type="linear" dataKey={s.key}
              stroke={colorOf(s)} strokeWidth={1.8} connectNulls={false} isAnimationActive={false}
              dot={isolatedDot(points, s.key, colorOf(s))} activeDot={{ r: 3 }}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

function useVisibleSeries(series: TrendSeries[]) {
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const visible = useMemo(() => new Set(series.map((s) => s.key).filter((k) => !hidden.has(k))), [series, hidden]);
  const toggle = (key: string) => setHidden((h) => {
    const next = new Set(h);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  return { visible, toggle };
}

const hasData = (points: TrendPoint[], series: TrendSeries[]) =>
  points.some((p) => series.some((s) => p[s.key] !== null && p[s.key] !== undefined));

function unitsNote(series: TrendSeries[]): string {
  const unconfigured = series.filter((s) => !s.scaled).map((s) => s.code);
  return unconfigured.length ? ` ${unconfigured.join(', ')} ${unconfigured.length === 1 ? 'has' : 'have'} no scaling and ${unconfigured.length === 1 ? 'is' : 'are'} shown in volts.` : '';
}

interface HistoryProps {
  points: TrendPoint[];
  series: TrendSeries[];
  rangeKey: HistoryRangeKey;
  rangeStart: number;
  rangeEnd: number;
  loading: boolean;
  error: string | null;
  onRangeChange: (key: HistoryRangeKey) => void;
  onRetry: () => void;
}

/** AI history from GET /api/controllers/:id/telemetry (sampled, read-only), in engineering units. */
function AiHistoryChartImpl({ points, series, rangeKey, rangeStart, rangeEnd, loading, error, onRangeChange, onRetry }: HistoryProps) {
  const { visible, toggle } = useVisibleSeries(series);
  const any = hasData(points, series);
  return (
    <DetailCard
      className="h-full"
      title="Analog Input History"
      icon={LineChartIcon}
      subtitle={`Sampled history in engineering units: about one sample per 60 s plus state changes. Lines break where data is missing.${unitsNote(series)}`}
      right={
        <div role="group" aria-label="History range" className="inline-flex rounded-lg border border-slate-500/30 p-0.5">
          {(Object.keys(HISTORY_RANGES) as HistoryRangeKey[]).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={rangeKey === k}
              onClick={() => onRangeChange(k)}
              className={`px-2.5 py-1 text-xs rounded-md transition-colors ${rangeKey === k ? 'bg-brand-500/15 text-brand-600 dark:text-brand-400' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {k}
            </button>
          ))}
        </div>
      }
    >
      <SeriesToggles series={series} visible={visible} onToggle={toggle} />
      {error ? (
        <div role="alert" className="flex flex-col items-center justify-center gap-2 py-10 text-center text-sm">
          <p className="text-red-700 dark:text-red-400">{error}</p>
          <button type="button" onClick={onRetry} className="text-xs font-semibold underline underline-offset-2">Retry</button>
        </div>
      ) : loading && !any ? (
        <div className="h-[240px] rounded-lg bg-muted/20 animate-pulse" aria-busy="true" aria-label="Loading history" />
      ) : !any ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          No samples recorded in the last {HISTORY_RANGES[rangeKey].label}.
        </p>
      ) : (
        <TrendLines points={points} series={series} visible={visible} domain={[rangeStart, rangeEnd]} height={260} tickFormat={rangeKey === '24h' ? 'datetime' : 'time'} />
      )}
    </DetailCard>
  );
}

/** Live values received over the socket since the page was opened (not persisted). */
function AiLiveTrendImpl({ points, series }: { points: TrendPoint[]; series: TrendSeries[] }) {
  const { visible, toggle } = useVisibleSeries(series);
  return (
    <DetailCard
      className="h-full"
      title="Live trend — since page opened"
      icon={Activity}
      subtitle="Engineering values from live telemetry received while this page is open. Resets when the page reloads."
    >
      <SeriesToggles series={series} visible={visible} onToggle={toggle} />
      {hasData(points, series) ? (
        <TrendLines points={points} series={series} visible={visible} domain={['dataMin', 'dataMax']} height={200} tickFormat="seconds" />
      ) : (
        <p className="py-8 text-center text-sm text-muted-foreground">Waiting for live telemetry…</p>
      )}
    </DetailCard>
  );
}

export const AiHistoryChart = memo(AiHistoryChartImpl);
export const AiLiveTrend = memo(AiLiveTrendImpl);

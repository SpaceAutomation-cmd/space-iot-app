'use client';

import { memo } from 'react';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Activity, LineChart as LineChartIcon } from 'lucide-react';
import { useTheme } from 'next-themes';
import {
  AiPoint, HISTORY_RANGES, HistoryRangeKey, isIsolatedPoint,
} from '@/lib/controllerStatus';
import { DetailCard } from './DetailCard';

// Series/axis colours per theme: the dark palette is unchanged; light uses darker shades so lines
// and labels stay readable on white (cyan-600 / amber-600 / slate-500).
const PALETTE = {
  dark: { ai1: '#22d3ee', ai2: '#f59e0b', tick: '#94a3b8' },
  light: { ai1: '#0891b2', ai2: '#d97706', tick: '#64748b' },
} as const;

type TickFormat = 'datetime' | 'time' | 'seconds';
const FORMATS: Record<TickFormat, Intl.DateTimeFormatOptions> = {
  datetime: { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  time: { hour: '2-digit', minute: '2-digit' },
  seconds: { hour: '2-digit', minute: '2-digit', second: '2-digit' },
};
const timeLabel = (t: number, format: TickFormat) => new Date(t).toLocaleString(undefined, FORMATS[format]);

/** Only draw a dot for samples with no neighbour, so isolated real samples remain visible. */
function isolatedDot(points: AiPoint[], key: 'ai1' | 'ai2', color: string) {
  // eslint-disable-next-line react/display-name
  return (props: { cx?: number; cy?: number; index?: number }) => {
    const { cx, cy, index = -1 } = props;
    if (cx === undefined || cy === undefined || !isIsolatedPoint(points, index, key)) return <g key={`${key}-${index}`} />;
    return <circle key={`${key}-${index}`} cx={cx} cy={cy} r={2.5} fill={color} />;
  };
}

function AiLines({ points, domain, height, tickFormat }: { points: AiPoint[]; domain: [number, number] | ['dataMin', 'dataMax']; height: number; tickFormat: TickFormat }) {
  const { resolvedTheme } = useTheme();
  const c = PALETTE[resolvedTheme === 'light' ? 'light' : 'dark'];
  return (
    <div style={{ height }} className="w-full min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={points} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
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
            // Always keep the first and last time labels so the span stays readable on narrow screens.
            interval="preserveStartEnd"
          />
          <YAxis
            unit=" V" width={56} tick={{ fontSize: 11, fill: c.tick }} stroke="rgba(148,163,184,0.35)"
            domain={['auto', 'auto']} allowDecimals
          />
          <Tooltip
            labelFormatter={(t) => timeLabel(Number(t), tickFormat === 'seconds' ? 'seconds' : 'datetime')}
            formatter={(v: number | string, name: string) => [typeof v === 'number' ? `${v.toFixed(3)} V` : '—', name]}
            contentStyle={{ background: 'hsl(var(--card))', border: '1px solid hsl(var(--border))', borderRadius: 8, fontSize: 12 }}
          />
          <Legend wrapperStyle={{ fontSize: 12 }} formatter={(value: string) => <span className="text-foreground">{value}</span>} />
          <Line name="AI1" type="linear" dataKey="ai1" stroke={c.ai1} strokeWidth={1.8} connectNulls={false} isAnimationActive={false} dot={isolatedDot(points, 'ai1', c.ai1)} activeDot={{ r: 3 }} />
          <Line name="AI2" type="linear" dataKey="ai2" stroke={c.ai2} strokeWidth={1.8} connectNulls={false} isAnimationActive={false} dot={isolatedDot(points, 'ai2', c.ai2)} activeDot={{ r: 3 }} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

interface HistoryProps {
  points: AiPoint[];
  rangeKey: HistoryRangeKey;
  rangeStart: number;
  rangeEnd: number;
  loading: boolean;
  error: string | null;
  onRangeChange: (key: HistoryRangeKey) => void;
  onRetry: () => void;
}

/** AI1/AI2 history from GET /api/controllers/:id/telemetry (sampled, read-only). */
function AiHistoryChartImpl({ points, rangeKey, rangeStart, rangeEnd, loading, error, onRangeChange, onRetry }: HistoryProps) {
  const hasData = points.some((p) => p.ai1 !== null || p.ai2 !== null);
  return (
    <DetailCard
      className="h-full"
      title="Analog Input History"
      icon={LineChartIcon}
      subtitle="Sampled history in volts: about one sample per 60 s plus state changes. Lines break where data is missing."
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
      {error ? (
        <div role="alert" className="flex flex-col items-center justify-center gap-2 py-10 text-center text-sm">
          <p className="text-red-700 dark:text-red-400">{error}</p>
          <button type="button" onClick={onRetry} className="text-xs font-semibold underline underline-offset-2">Retry</button>
        </div>
      ) : loading && !hasData ? (
        <div className="h-[240px] rounded-lg bg-muted/20 animate-pulse" aria-busy="true" aria-label="Loading history" />
      ) : !hasData ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          No samples recorded in the last {HISTORY_RANGES[rangeKey].label}.
        </p>
      ) : (
        <AiLines points={points} domain={[rangeStart, rangeEnd]} height={240} tickFormat={rangeKey === '24h' ? 'datetime' : 'time'} />
      )}
    </DetailCard>
  );
}

/** Live values received over the socket since the page was opened (not persisted). */
function AiLiveTrendImpl({ points }: { points: AiPoint[] }) {
  const hasData = points.some((p) => p.ai1 !== null || p.ai2 !== null);
  return (
    <DetailCard
      className="h-full"
      title="Live trend — since page opened"
      icon={Activity}
      subtitle="AI1/AI2 in volts from live telemetry received while this page is open. Resets when the page reloads."
    >
      {hasData ? (
        <AiLines points={points} domain={['dataMin', 'dataMax']} height={180} tickFormat="seconds" />
      ) : (
        <p className="py-8 text-center text-sm text-muted-foreground">Waiting for live telemetry…</p>
      )}
    </DetailCard>
  );
}

export const AiHistoryChart = memo(AiHistoryChartImpl);
export const AiLiveTrend = memo(AiLiveTrendImpl);

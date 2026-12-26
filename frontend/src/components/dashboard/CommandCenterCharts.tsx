'use client';

/**
 * Recharts bodies for the Command Center (loaded with next/dynamic, client only):
 *  - ActivityTrendChart: fleet counts the page sampled live, one point per minute (no invented
 *    history: the series starts when the page first had data);
 *  - StatusDonut: online vs not reporting across every module with real counts.
 * Both come with a text equivalent for screen readers.
 */
import { memo, useMemo } from 'react';
import { Area, AreaChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useTheme } from 'next-themes';
import { TREND_SERIES, type StatusBreakdown, type TrendSample } from '@/lib/commandCenter';
import { HEALTH_COLORS } from '@/lib/assetOverview';

const PALETTE = {
  dark: { grid: 'rgba(148,163,184,0.12)', axis: '#94a3b8', tip: '#0f172a', tipBorder: 'rgba(148,163,184,0.25)', text: '#e2e8f0', empty: 'rgba(148,163,184,0.18)' },
  light: { grid: 'rgba(100,116,139,0.15)', axis: '#64748b', tip: '#ffffff', tipBorder: 'rgba(100,116,139,0.25)', text: '#0f172a', empty: 'rgba(100,116,139,0.15)' },
};
function usePalette() {
  const { resolvedTheme } = useTheme();
  return PALETTE[resolvedTheme === 'light' ? 'light' : 'dark'];
}


const hhmm = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

function ActivityTrendChartImpl({ samples }: { samples: TrendSample[] }) {
  const p = usePalette();
  const last = samples[samples.length - 1];
  const summary = last
    ? `Since ${hhmm(samples[0].t)}: now ${last.online} online, ${last.down} not reporting, ${last.alarms} alarms and faults.`
    : 'No samples yet.';
  return (
    <div className="h-56 sm:h-64" role="img" aria-label={`Device activity trend. ${summary}`}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={samples} margin={{ top: 8, right: 8, bottom: 0, left: -18 }}>
          <defs>
            {TREND_SERIES.map((s) => (
              <linearGradient key={s.key} id={`cc-trend-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={s.color} stopOpacity={0.35} />
                <stop offset="100%" stopColor={s.color} stopOpacity={0} />
              </linearGradient>
            ))}
          </defs>
          <CartesianGrid stroke={p.grid} vertical={false} />
          <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={hhmm}
            tick={{ fill: p.axis, fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={40} />
          <YAxis allowDecimals={false} tick={{ fill: p.axis, fontSize: 11 }} axisLine={false} tickLine={false} width={44} />
          <Tooltip
            labelFormatter={(t) => hhmm(Number(t))}
            contentStyle={{ background: p.tip, border: `1px solid ${p.tipBorder}`, borderRadius: 10, fontSize: 12, color: p.text }}
            labelStyle={{ color: p.axis }}
          />
          {TREND_SERIES.map((s) => (
            <Area key={s.key} type="monotone" dataKey={s.key} name={s.label} stroke={s.color} strokeWidth={2}
              fill={`url(#cc-trend-${s.key})`} isAnimationActive={false} dot={false} activeDot={{ r: 3 }} />
          ))}
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
export const ActivityTrendChart = memo(ActivityTrendChartImpl);

function StatusDonutImpl({ breakdown }: { breakdown: StatusBreakdown }) {
  const p = usePalette();
  const data = useMemo(() => breakdown.slices.filter((s) => s.count > 0), [breakdown.slices]);
  const online = breakdown.slices.find((s) => s.key === 'online')?.count ?? 0;
  const pct = breakdown.total ? Math.round((online / breakdown.total) * 100) : null;
  const label = breakdown.slices.filter((s) => s.count).map((s) => `${s.count} ${s.label.toLowerCase()}`).join(', ');
  return (
    <div className="relative h-44 w-44 shrink-0" role="img" aria-label={`Status breakdown of ${breakdown.total} assets: ${label || 'none'}.`}>
      <ResponsiveContainer width="100%" height="100%">
        <PieChart>
          <Pie data={data.length ? data : [{ key: 'none', count: 1 }]} dataKey="count" nameKey="label" innerRadius="70%" outerRadius="100%"
            paddingAngle={data.length > 1 ? 2 : 0} stroke="none" isAnimationActive={false} startAngle={90} endAngle={-270}>
            {(data.length ? data : [{ key: 'none' }]).map((s) => (
              <Cell key={s.key} fill={s.key === 'none' ? p.empty : HEALTH_COLORS[s.key as keyof typeof HEALTH_COLORS]} />
            ))}
          </Pie>
        </PieChart>
      </ResponsiveContainer>
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center" aria-hidden="true">
        <span className="text-2xl font-bold tabular-nums text-foreground">{pct === null ? '—' : `${pct}%`}</span>
        <span className="text-[11px] text-muted-foreground">online</span>
      </div>
    </div>
  );
}
export const StatusDonut = memo(StatusDonutImpl);

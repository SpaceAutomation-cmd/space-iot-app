// Lightweight multi-series SVG trend (Phase 2B, no chart library): per series a min..max band and the
// avg line (booleans: a step line of the last state), one shared axis when all units match, otherwise
// % of each tag's range. Hover: crosshair + tooltip with time, avg / min / max, unit and quality counts.
import { useMemo, useState, type MouseEvent } from 'react';
import { bucketQuality, bucketValue, chooseScale, nearestBucket, SERIES_COLORS } from '../lib/trends';
import type { TrendSeries } from '../lib/types';

interface Props {
  series: TrendSeries[];
  from: number;   // epoch ms
  to: number;
  bucketSeconds: number;
  colors?: string[];
  width?: number;
  height?: number;
}

const PAD = { l: 56, r: 14, t: 14, b: 28 };

function fmt(v: number | boolean | null | undefined, unit?: string | null): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return v ? 'ON' : 'OFF';
  const abs = Math.abs(v);
  return `${v.toFixed(abs >= 100 ? 1 : 2)}${unit ? ` ${unit}` : ''}`;
}

function timeLabel(t: number, spanMs: number): string {
  const d = new Date(t);
  return spanMs > 36 * 3_600_000 ? `${d.toLocaleDateString(undefined, { day: '2-digit', month: 'short' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`
    : d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

export function MultiTrendChart({ series, from, to, bucketSeconds, colors = SERIES_COLORS, width = 960, height = 320 }: Props) {
  const [hoverT, setHoverT] = useState<number | null>(null);
  const scale = useMemo(() => chooseScale(series), [series]);
  const bucketMs = bucketSeconds * 1000;
  const w = width - PAD.l - PAD.r;
  const h = height - PAD.t - PAD.b;
  const span = Math.max(1, to - from);
  const x = (t: number) => PAD.l + ((t - from) / span) * w;
  const y = (v: number) => PAD.t + (1 - (v - scale.min) / (scale.max - scale.min)) * h;
  const clampY = (v: number) => Math.min(PAD.t + h, Math.max(PAD.t, y(v)));

  const paths = useMemo(() => series.map((s) => {
    let line = '';
    let band = '';
    const upper: string[] = [];
    const lower: string[] = [];
    let prevX: number | null = null;
    for (const b of s.buckets) {
      const v = bucketValue(b, s.dataType);
      const bx = x(Date.parse(b.ts) + bucketMs / 2);
      if (v === null) { prevX = null; continue; }
      const py = clampY(scale.toAxis(s, v));
      if (s.dataType === 'bool') line += prevX === null ? `M${bx.toFixed(1)},${py.toFixed(1)}` : `H${bx.toFixed(1)}V${py.toFixed(1)}`;
      else line += `${prevX === null ? 'M' : 'L'}${bx.toFixed(1)},${py.toFixed(1)}`;
      prevX = bx;
      if (s.dataType !== 'bool' && b.min !== null && b.max !== null) {
        upper.push(`${bx.toFixed(1)},${clampY(scale.toAxis(s, b.max)).toFixed(1)}`);
        lower.unshift(`${bx.toFixed(1)},${clampY(scale.toAxis(s, b.min)).toFixed(1)}`);
      }
    }
    if (upper.length > 1) band = `M${upper.join('L')}L${lower.join('L')}Z`;
    return { line, band };
  }), [series, scale, from, to, bucketMs, width, height]);

  const hasData = series.some((s) => s.buckets.length > 0);
  if (!hasData) {
    return <div className="trend-empty" data-testid="trends-empty">No stored history for the selected tags in this window.</div>;
  }

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => scale.min + (scale.max - scale.min) * (0.05 + f * 0.9));
  const tTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => from + f * span);
  const hover = hoverT === null ? [] : series.map((s, i) => ({ s, i, b: nearestBucket(s, hoverT, bucketMs) }));

  function onMove(e: MouseEvent<SVGRectElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = rect.width ? (e.clientX - rect.left) / rect.width : 0;
    setHoverT(from + Math.min(1, Math.max(0, frac)) * span);
  }

  const tipX = hoverT === null ? 0 : x(hoverT);
  const tipLeft = tipX > PAD.l + w * 0.6;
  const shown = hover.filter((r) => r.b);

  return (
    <div className="mtrend-wrap">
      <svg className="trend mtrend" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Multi-tag trend" data-testid="multi-trend-chart">
        {ticks.map((v, i) => (
          <g key={i}>
            <line x1={PAD.l} x2={PAD.l + w} y1={y(v)} y2={y(v)} className="trend-grid" />
            <text x={PAD.l - 6} y={y(v) + 4} textAnchor="end" className="trend-axis">
              {scale.mode === 'normalized' ? `${v.toFixed(0)}%` : v.toFixed(Math.abs(v) >= 100 ? 0 : 1)}
            </text>
          </g>
        ))}
        {tTicks.map((t, i) => (
          <text key={i} x={x(t)} y={height - 9} textAnchor={i === 0 ? 'start' : i === tTicks.length - 1 ? 'end' : 'middle'} className="trend-axis">
            {timeLabel(t, span)}
          </text>
        ))}
        {series.map((s, i) => (
          <g key={s.tagId} data-testid={`series-${s.tagId}`}>
            {paths[i].band && <path d={paths[i].band} fill={colors[i % colors.length]} opacity={0.12} />}
            <path d={paths[i].line} fill="none" stroke={colors[i % colors.length]} strokeWidth={2} className="mtrend-line" />
          </g>
        ))}
        {hoverT !== null && (
          <g pointerEvents="none" data-testid="trend-crosshair">
            <line x1={tipX} x2={tipX} y1={PAD.t} y2={PAD.t + h} className="trend-cross" />
            {shown.map(({ s, i, b }) => {
              const v = bucketValue(b!, s.dataType);
              return v === null ? null : <circle key={s.tagId} cx={x(Date.parse(b!.ts) + bucketMs / 2)} cy={clampY(scale.toAxis(s, v))} r={4} fill={colors[i % colors.length]} />;
            })}
          </g>
        )}
        <rect x={PAD.l} y={PAD.t} width={w} height={h} fill="transparent" onMouseMove={onMove} onMouseLeave={() => setHoverT(null)}
              data-testid="trend-hover-area" />
      </svg>
      {hoverT !== null && shown.length > 0 && (
        <div className={`mtrend-tip${tipLeft ? ' mtrend-tip-left' : ''}`} style={{ left: `${(tipX / width) * 100}%` }} role="tooltip" data-testid="trend-tooltip">
          <div className="mtrend-tip-time">{new Date(Date.parse(shown[0].b!.ts)).toLocaleString()}</div>
          {shown.map(({ s, i, b }) => (
            <div key={s.tagId} className="mtrend-tip-row">
              <span className="mtrend-swatch" style={{ background: colors[i % colors.length] }} />
              <span className="mtrend-tip-name">{s.name}</span>
              {s.dataType === 'bool'
                ? <span>{fmt(typeof b!.last === 'boolean' ? b!.last : null)} · ON {Math.round((b!.avg ?? 0) * 100)}%</span>
                : <span>avg {fmt(b!.avg, s.unit)} · min {fmt(b!.min)} · max {fmt(b!.max)}</span>}
              <span className={`mtrend-q mtrend-q-${bucketQuality(b!).toLowerCase()}`}>
                {b!.goodCount} G{b!.uncertainCount ? ` · ${b!.uncertainCount} U` : ''}{b!.badCount ? ` · ${b!.badCount} B` : ''}
              </span>
            </div>
          ))}
        </div>
      )}
      {scale.mode === 'normalized' && <div className="muted small">Mixed units: each tag is drawn as % of its own range; the tooltip shows real values.</div>}
    </div>
  );
}

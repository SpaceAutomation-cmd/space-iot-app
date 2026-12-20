import { useMemo, useState, type MouseEvent } from 'react';
import { formatValue } from '../lib/format';

export interface TrendPoint {
  t: number; // epoch ms
  v: number | boolean | null;
  quality?: string | null;
}

interface Props {
  points: TrendPoint[];
  unit?: string | null;
  isBool?: boolean;
  width?: number;
  height?: number;
}

const PAD = { l: 52, r: 12, t: 12, b: 26 };

/** Lightweight interactive SVG trend: line (numbers) or step (booleans), hover crosshair + tooltip. */
export function TrendChart({ points, unit, isBool, width = 620, height = 240 }: Props) {
  const [hover, setHover] = useState<number | null>(null);
  const numeric = useMemo(
    () => points.filter((p) => p.v !== null).map((p) => ({ t: p.t, y: typeof p.v === 'boolean' ? (p.v ? 1 : 0) : (p.v as number), q: p.quality })),
    [points],
  );
  if (numeric.length === 0) {
    return <div className="trend-empty" data-testid="trend-empty">No history in this window yet.</div>;
  }
  const tMin = numeric[0].t;
  const tMax = Math.max(numeric[numeric.length - 1].t, tMin + 1000);
  let yMin = isBool ? 0 : Math.min(...numeric.map((p) => p.y));
  let yMax = isBool ? 1 : Math.max(...numeric.map((p) => p.y));
  if (yMin === yMax) { yMin -= 1; yMax += 1; }
  const padY = isBool ? 0.15 : (yMax - yMin) * 0.08;
  yMin -= padY; yMax += padY;
  const w = width - PAD.l - PAD.r;
  const h = height - PAD.t - PAD.b;
  const x = (t: number) => PAD.l + ((t - tMin) / (tMax - tMin)) * w;
  const y = (v: number) => PAD.t + (1 - (v - yMin) / (yMax - yMin)) * h;

  let d = '';
  numeric.forEach((p, i) => {
    if (i === 0) d += `M${x(p.t).toFixed(1)},${y(p.y).toFixed(1)}`;
    else if (isBool) d += `H${x(p.t).toFixed(1)}V${y(p.y).toFixed(1)}`;
    else d += `L${x(p.t).toFixed(1)},${y(p.y).toFixed(1)}`;
  });
  if (isBool) d += `H${(PAD.l + w).toFixed(1)}`;

  const ticks = isBool ? [0, 1] : [0, 0.25, 0.5, 0.75, 1].map((f) => yMin + padY + f * (yMax - yMin - 2 * padY));
  const tTicks = [0, 0.5, 1].map((f) => tMin + f * (tMax - tMin));
  const hp = hover !== null ? numeric[hover] : null;

  function onMove(e: MouseEvent<SVGRectElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const scale = rect.width ? w / rect.width : 1;
    const t = tMin + (((e.clientX - rect.left) * scale) / w) * (tMax - tMin);
    let best = 0;
    for (let i = 1; i < numeric.length; i++) if (Math.abs(numeric[i].t - t) < Math.abs(numeric[best].t - t)) best = i;
    setHover(best);
  }

  return (
    <svg className="trend" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Trend" data-testid="trend-chart">
      {ticks.map((v, i) => (
        <g key={i}>
          <line x1={PAD.l} x2={PAD.l + w} y1={y(v)} y2={y(v)} className="trend-grid" />
          <text x={PAD.l - 6} y={y(v) + 4} textAnchor="end" className="trend-axis">
            {isBool ? (v ? 'ON' : 'OFF') : v.toFixed(Math.abs(v) >= 100 ? 0 : 1)}
          </text>
        </g>
      ))}
      {tTicks.map((t, i) => (
        <text key={i} x={x(t)} y={height - 8} textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'} className="trend-axis">
          {new Date(t).toLocaleTimeString()}
        </text>
      ))}
      <path d={d} className="trend-line" />
      {numeric.filter((p) => p.q && p.q !== 'GOOD').map((p, i) => (
        <circle key={i} cx={x(p.t)} cy={y(p.y)} r={3} className={`trend-q trend-q-${String(p.q).toLowerCase()}`} />
      ))}
      {hp && (
        <g pointerEvents="none">
          <line x1={x(hp.t)} x2={x(hp.t)} y1={PAD.t} y2={PAD.t + h} className="trend-cross" />
          <circle cx={x(hp.t)} cy={y(hp.y)} r={4} className="trend-dot" />
          <text x={Math.min(x(hp.t) + 8, PAD.l + w - 150)} y={PAD.t + 14} className="trend-tip">
            {formatValue(isBool ? hp.y === 1 : hp.y, unit)} · {new Date(hp.t).toLocaleTimeString()}
          </text>
        </g>
      )}
      <rect x={PAD.l} y={PAD.t} width={w} height={h} fill="transparent" onMouseMove={onMove} onMouseLeave={() => setHover(null)} />
    </svg>
  );
}

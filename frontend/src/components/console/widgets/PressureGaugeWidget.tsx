'use client';

import type { ConsoleWidget } from '@/store/slices/consoleSlice';

interface Props {
  widget: ConsoleWidget;
  liveValue: unknown;
  isEditMode: boolean;
  onConfigOpen: (id: string) => void;
}

export function PressureGaugeWidget({ widget, liveValue }: Props) {
  const maxVal = widget.max ?? 10;
  const minVal = widget.min ?? 0;
  const unit   = widget.unit ?? 'bar';

  const raw = (() => {
    if (typeof liveValue === 'number') return liveValue;
    if (liveValue && typeof liveValue === 'object' && 'pressure' in liveValue) {
      return (liveValue as { pressure: number }).pressure;
    }
    return 0;
  })();

  const value = Math.max(minVal, Math.min(maxVal, raw));
  const pct = (value - minVal) / (maxVal - minVal);

  // Arc geometry
  const R = 54;
  const cx = 70;
  const cy = 72;
  const startAngle = -210;
  const sweepAngle = 240;

  function polar(angleDeg: number, r: number) {
    const rad = (angleDeg * Math.PI) / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  }

  function arcPath(startDeg: number, endDeg: number, r: number) {
    const s = polar(startDeg, r);
    const e = polar(endDeg, r);
    const large = Math.abs(endDeg - startDeg) > 180 ? 1 : 0;
    const dir = endDeg > startDeg ? 1 : 0;
    return `M ${s.x} ${s.y} A ${r} ${r} 0 ${large} ${dir} ${e.x} ${e.y}`;
  }

  const trackStart  = startAngle;
  const trackEnd    = startAngle + sweepAngle;
  const fillEnd     = startAngle + sweepAngle * pct;

  // Color zones
  const warn = widget.warningThreshold ?? maxVal * 0.6;
  const crit = widget.criticalThreshold ?? maxVal * 0.8;
  const color = value >= crit ? '#ef4444' : value >= warn ? '#f59e0b' : '#00e5ff';

  // Needle angle
  const needleAngle = startAngle + sweepAngle * pct;
  const needleTip = polar(needleAngle, R - 6);
  const needleBase1 = polar(needleAngle + 90, 5);
  const needleBase2 = polar(needleAngle - 90, 5);

  return (
    <div className="w-full h-full flex flex-col items-center justify-center p-2">
      <span className="text-[11px] font-semibold text-foreground/70 truncate mb-1">{widget.label}</span>
      <svg viewBox="0 0 140 100" className="w-full max-w-[160px]">
        {/* Track */}
        <path d={arcPath(trackStart, trackEnd, R)} fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="10" strokeLinecap="round" />
        {/* Fill */}
        {pct > 0 && (
          <path d={arcPath(trackStart, fillEnd, R)} fill="none" stroke={color} strokeWidth="10" strokeLinecap="round"
            style={{ filter: `drop-shadow(0 0 4px ${color}80)` }} />
        )}
        {/* Needle */}
        <polygon
          points={`${needleTip.x},${needleTip.y} ${needleBase1.x},${needleBase1.y} ${needleBase2.x},${needleBase2.y}`}
          fill={color}
          opacity={0.9}
        />
        <circle cx={cx} cy={cy} r="4" fill={color} />
        {/* Value */}
        <text x={cx} y={cy + 18} textAnchor="middle" fill={color} fontSize="14" fontWeight="700" fontFamily="monospace">
          {value.toFixed(1)}
        </text>
        <text x={cx} y={cy + 28} textAnchor="middle" fill="rgba(255,255,255,0.35)" fontSize="8">
          {unit}
        </text>
        {/* Min / Max labels */}
        <text x={polar(trackStart, R + 10).x} y={polar(trackStart, R + 10).y} textAnchor="middle" fill="rgba(255,255,255,0.2)" fontSize="7">{minVal}</text>
        <text x={polar(trackEnd, R + 10).x} y={polar(trackEnd, R + 10).y} textAnchor="middle" fill="rgba(255,255,255,0.2)" fontSize="7">{maxVal}</text>
      </svg>
    </div>
  );
}

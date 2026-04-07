'use client';

import { ResponsiveContainer, AreaChart, Area } from 'recharts';
import { TrendingUp, TrendingDown, Minus } from 'lucide-react';
import type { ConsoleWidget, WidgetLiveValue } from '@/store/slices/consoleSlice';

interface Props {
  widget: ConsoleWidget;
  liveValue?: WidgetLiveValue;
  isEditMode: boolean;
  onConfigOpen: (id: string) => void;
}

export function StatWidget({ widget, liveValue }: Props) {
  const color = widget.color || '#00e5ff';
  const unit = widget.unit ?? widget.dataSource?.unit ?? '';
  const displayValue = liveValue?.displayValue ?? '--';
  const history = (liveValue?.history ?? []).slice(-10);
  const sparkData = history.map(h => ({ v: h.value }));

  const trend =
    history.length >= 2
      ? history[history.length - 1].value - history[history.length - 2].value
      : 0;
  const TrendIcon = trend > 0 ? TrendingUp : trend < 0 ? TrendingDown : Minus;
  const trendColor =
    trend > 0 ? '#22c55e' : trend < 0 ? '#ef4444' : 'rgba(255,255,255,0.3)';

  // Threshold color override
  let valueColor = color;
  if (typeof displayValue === 'number' || !isNaN(parseFloat(String(displayValue)))) {
    const num = typeof displayValue === 'number' ? displayValue : parseFloat(String(displayValue));
    if (widget.criticalThreshold !== undefined && num >= widget.criticalThreshold) valueColor = '#ef4444';
    else if (widget.warningThreshold !== undefined && num >= widget.warningThreshold) valueColor = '#f59e0b';
  }

  return (
    <div className="w-full h-full flex flex-col p-3 gap-1 select-none">
      {/* Top: label + trend */}
      <div className="flex items-center justify-between shrink-0">
        <p className="text-[10px] text-muted-foreground/60 truncate">{widget.label}</p>
        <TrendIcon className="h-3 w-3 shrink-0" style={{ color: trendColor }} />
      </div>

      {/* Middle: big number */}
      <div className="flex-1 flex items-end gap-1 min-h-0">
        <span
          className="font-bold leading-none"
          style={{ fontSize: 'clamp(1.5rem, 3.5vw, 2.4rem)', color: valueColor }}
        >
          {typeof displayValue === 'number'
            ? displayValue % 1 !== 0
              ? displayValue.toFixed(1)
              : displayValue
            : displayValue}
        </span>
        {unit && (
          <span className="text-xs text-muted-foreground/60 mb-0.5">{unit}</span>
        )}
      </div>

      {/* Bottom: sparkline */}
      {sparkData.length > 1 && (
        <div className="h-9 shrink-0">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={sparkData} margin={{ top: 0, right: 0, left: 0, bottom: 0 }}>
              <defs>
                <linearGradient id={`sg-${widget.widgetId}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={color} stopOpacity={0.3} />
                  <stop offset="95%" stopColor={color} stopOpacity={0} />
                </linearGradient>
              </defs>
              <Area
                type="monotone"
                dataKey="v"
                stroke={color}
                strokeWidth={1.5}
                fill={`url(#sg-${widget.widgetId})`}
                dot={false}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}

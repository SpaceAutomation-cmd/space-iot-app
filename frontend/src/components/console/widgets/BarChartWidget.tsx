'use client';

import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, Cell } from 'recharts';
import type { ConsoleWidget, WidgetLiveValue } from '@/store/slices/consoleSlice';

interface Props {
  widget: ConsoleWidget;
  liveValue?: WidgetLiveValue;
  isEditMode: boolean;
  onConfigOpen: (id: string) => void;
}

export function BarChartWidget({ widget, liveValue }: Props) {
  const maxPoints = widget.chartMaxPoints ?? 20;
  const history = (liveValue?.history ?? []).slice(-maxPoints);
  const color = widget.color || '#00e5ff';
  const data = history.map(h => ({ time: h.timestamp, value: h.value }));

  if (data.length === 0) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 p-2">
        <div className="text-xs text-muted-foreground/40">Waiting for data…</div>
        {widget.label && (
          <p className="text-[10px] text-muted-foreground/30">{widget.label}</p>
        )}
      </div>
    );
  }

  return (
    <div className="w-full h-full flex flex-col p-2 pt-3 gap-1">
      {widget.label && (
        <p className="text-[10px] text-muted-foreground/60 truncate px-1 shrink-0">
          {widget.label}
        </p>
      )}
      <div className="flex-1 min-h-0">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 2, right: 4, left: -28, bottom: 0 }}>
            <XAxis dataKey="time" hide tick={false} axisLine={false} />
            <YAxis
              tick={{ fontSize: 9, fill: 'rgba(255,255,255,0.25)' }}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip
              contentStyle={{
                background: '#0d1117',
                border: `1px solid ${color}40`,
                borderRadius: 8,
                fontSize: 11,
                padding: '4px 10px',
              }}
              labelFormatter={(ts) => new Date(ts as number).toLocaleTimeString()}
              formatter={(val: number) => [
                val.toFixed(2),
                widget.dataSource?.label || 'Value',
              ]}
              cursor={{ fill: 'rgba(255,255,255,0.05)' }}
            />
            <Bar dataKey="value" radius={[3, 3, 0, 0]} isAnimationActive={false} maxBarSize={40}>
              {data.map((_, i) => (
                <Cell
                  key={i}
                  fill={color}
                  fillOpacity={0.5 + (i / Math.max(data.length - 1, 1)) * 0.5}
                />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

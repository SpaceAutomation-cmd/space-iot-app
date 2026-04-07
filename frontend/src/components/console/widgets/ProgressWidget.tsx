'use client';

import type { ConsoleWidget, WidgetLiveValue } from '@/store/slices/consoleSlice';

interface Props {
  widget: ConsoleWidget;
  liveValue?: WidgetLiveValue;
  isEditMode: boolean;
  onConfigOpen: (id: string) => void;
}

export function ProgressWidget({ widget, liveValue }: Props) {
  const min = widget.min ?? 0;
  const max = widget.max ?? 100;
  const unit = widget.unit ?? widget.dataSource?.unit ?? '';
  const color = widget.color || '#00e5ff';

  const rawNum =
    typeof liveValue?.displayValue === 'number'
      ? liveValue.displayValue
      : parseFloat(String(liveValue?.displayValue ?? min));
  const value = isNaN(rawNum) ? min : rawNum;
  const ratio = Math.min(1, Math.max(0, (value - min) / (max - min)));
  const pct = Math.round(ratio * 100);

  // Threshold color overrides
  let fillColor = color;
  if (widget.criticalThreshold !== undefined && value >= widget.criticalThreshold)
    fillColor = '#ef4444';
  else if (widget.warningThreshold !== undefined && value >= widget.warningThreshold)
    fillColor = '#f59e0b';

  const displayStr = liveValue
    ? value % 1 !== 0
      ? value.toFixed(1)
      : String(value)
    : '--';

  return (
    <div className="w-full h-full flex flex-col items-center justify-center px-4 py-3 gap-2.5 select-none">
      {widget.label && (
        <p className="text-xs text-muted-foreground truncate w-full text-center">
          {widget.label}
        </p>
      )}

      {/* Value display */}
      <div className="flex items-end gap-1">
        <span className="text-2xl font-bold leading-none" style={{ color: fillColor }}>
          {displayStr}
        </span>
        {unit && (
          <span className="text-xs text-muted-foreground/60 mb-0.5">{unit}</span>
        )}
        <span className="text-xs text-muted-foreground/40 mb-0.5 ml-1">
          / {max}{unit}
        </span>
      </div>

      {/* Progress bar */}
      <div
        className="w-full rounded-full overflow-hidden"
        style={{ height: 10, background: 'rgba(255,255,255,0.08)' }}
      >
        <div
          className="h-full rounded-full"
          style={{
            width: `${pct}%`,
            background: fillColor,
            boxShadow: `0 0 8px ${fillColor}60`,
            transition: 'width 500ms ease-out',
          }}
        />
      </div>

      {/* Min / Max labels */}
      <div className="flex justify-between w-full">
        <span className="text-[9px] text-muted-foreground/30">{min}</span>
        <span className="text-[9px] text-muted-foreground/30">{max}</span>
      </div>
    </div>
  );
}

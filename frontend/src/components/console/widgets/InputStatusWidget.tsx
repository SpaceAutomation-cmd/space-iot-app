'use client';

import type { ConsoleWidget } from '@/store/slices/consoleSlice';

interface Props {
  widget: ConsoleWidget;
  liveValue: unknown;
  isEditMode: boolean;
  onConfigOpen: (id: string) => void;
}

export function InputStatusWidget({ widget, liveValue }: Props) {
  const cfg = widget as ConsoleWidget & {
    inputCount?: number;
    inputLabels?: string[];
  };

  const inputCount = cfg.inputCount ?? 7;
  const labels = cfg.inputLabels ?? [];

  const inputs: boolean[] = (() => {
    if (Array.isArray(liveValue)) return liveValue as boolean[];
    if (liveValue && typeof liveValue === 'object' && 'inputs' in liveValue) {
      return (liveValue as { inputs: boolean[] }).inputs;
    }
    return Array(inputCount).fill(false);
  })();

  return (
    <div className="w-full h-full flex flex-col p-3 gap-2">
      <span className="text-[11px] font-semibold text-foreground/70 truncate shrink-0">{widget.label}</span>
      <div className="flex-1 flex flex-wrap gap-2 content-start">
        {Array.from({ length: inputCount }).map((_, i) => {
          const active = inputs[i] ?? false;
          return (
            <div key={i} className="flex flex-col items-center gap-1">
              <div
                className={`w-7 h-7 rounded-full flex items-center justify-center text-[10px] font-bold border-2 transition-all ${
                  active
                    ? 'bg-green-500/15 border-green-400 text-green-400'
                    : 'bg-white/04 border-white/10 text-foreground/20'
                }`}
              >
                {i + 1}
              </div>
              <span className="text-[9px] text-muted-foreground/40">{labels[i] ?? `IN${i + 1}`}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

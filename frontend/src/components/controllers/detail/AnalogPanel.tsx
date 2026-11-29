'use client';

import { memo } from 'react';
import { Gauge, Lock, SlidersHorizontal } from 'lucide-react';
import { formatVolts } from '@/lib/controllerStatus';
import { DetailCard, LastKnownTag } from './DetailCard';

interface Props {
  kind: 'ai' | 'ao';
  /** Reported volts; null = never reported. */
  values: number[] | null;
  muted: boolean;
  /** AO range from backend thresholds (prototype ESP32 DAC: 0–3.3 V). */
  aoMinV: number;
  aoMaxV: number;
}

/**
 * READ-ONLY analog display. AI: terminal volts, 3 decimals, no engineering scaling.
 * AO: reported volts, 2 decimals, with a non-interactive 0–3.3 V range bar.
 */
function AnalogPanelImpl({ kind, values, muted, aoMinV, aoMaxV }: Props) {
  const isOutput = kind === 'ao';
  const prefix = isOutput ? 'AO' : 'AI';
  const decimals = isOutput ? 2 : 3;

  return (
    <DetailCard
      title={isOutput ? 'Analog Outputs — Reported Value' : 'Analog Inputs'}
      icon={isOutput ? SlidersHorizontal : Gauge}
      subtitle={isOutput
        ? `Output voltage reported by the controller (range ${aoMinV}–${aoMaxV} V).`
        : 'Voltage at the controller terminal. No engineering scaling is applied.'}
      right={
        <div className="flex items-center gap-2">
          {muted && values && <LastKnownTag />}
          {isOutput && (
            <span className="inline-flex items-center gap-1 rounded-md border border-slate-500/30 px-2 py-0.5 text-[11px] text-muted-foreground">
              <Lock className="w-3 h-3" aria-hidden="true" /> Monitoring only
            </span>
          )}
        </div>
      }
    >
      <ul className={`grid grid-cols-1 sm:grid-cols-2 gap-3 select-none ${muted ? 'opacity-60 saturate-50' : ''}`}>
        {[0, 1].map((i) => {
          const raw = values?.[i];
          const text = formatVolts(raw, decimals);
          const pct = isOutput && typeof raw === 'number' && Number.isFinite(raw)
            ? Math.max(0, Math.min(100, ((raw - aoMinV) / (aoMaxV - aoMinV)) * 100))
            : null;
          return (
            <li key={i} className="rounded-lg bg-slate-500/[0.07] dark:bg-white/[0.035] px-4 py-3 cursor-default" aria-label={`${prefix}${i + 1}: ${text ?? 'no data'}`}>
              <span className="text-xs font-semibold text-muted-foreground">{prefix}{i + 1}</span>
              <p className="mt-1 text-2xl font-bold tabular-nums text-foreground">{text ?? '—'}</p>
              {isOutput && (
                <div className="mt-2" aria-hidden="true">
                  <div className="h-1.5 w-full rounded-full bg-slate-500/20 overflow-hidden">
                    {pct !== null && <div className="h-full rounded-full bg-brand-500/70" style={{ width: `${pct}%` }} />}
                  </div>
                  <div className="mt-1 flex justify-between text-[10px] text-muted-foreground tabular-nums">
                    <span>{aoMinV} V</span><span>{aoMaxV} V</span>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </DetailCard>
  );
}

export const AnalogPanel = memo(AnalogPanelImpl);

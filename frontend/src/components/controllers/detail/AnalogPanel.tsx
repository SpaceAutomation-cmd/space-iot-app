'use client';

import { memo } from 'react';
import { AlertTriangle, Gauge, Lock, SlidersHorizontal } from 'lucide-react';
import { formatVolts } from '@/lib/controllerStatus';
import { AiChannel, analogReading, channelName, hasScaling } from '@/lib/controllerChannels';
import { DetailCard, LastKnownTag } from './DetailCard';

interface Props {
  kind: 'ai' | 'ao';
  /** Reported volts; null = never reported. */
  values: number[] | null;
  muted: boolean;
  /** AO range from backend thresholds (prototype ESP32 DAC: 0–3.3 V). */
  aoMinV: number;
  aoMaxV: number;
  /** AI tag / unit / scaling (display only). */
  aiChannels?: AiChannel[];
  /** Channels of this type on the controller (its I/O counts; default 2). */
  count?: number;
}

/**
 * READ-ONLY analog display. AI: engineering value when scaling is configured (raw terminal volts
 * shown underneath), otherwise terminal volts. AO: reported volts with a 0–3.3 V range bar.
 */
function AnalogPanelImpl({ kind, values, muted, aoMinV, aoMaxV, aiChannels, count = 2 }: Props) {
  const isOutput = kind === 'ao';
  const prefix = isOutput ? 'AO' : 'AI';
  const anyScaled = !isOutput && (aiChannels ?? []).some((c) => hasScaling(c));

  return (
    <DetailCard
      title={isOutput ? 'Analog Outputs — Reported Value' : 'Analog Inputs'}
      icon={isOutput ? SlidersHorizontal : Gauge}
      subtitle={isOutput
        ? `Output voltage reported by the controller (range ${aoMinV}–${aoMaxV} V).`
        : anyScaled
          ? 'Engineering values scaled from the terminal voltage using the channel configuration.'
          : 'Voltage at the controller terminal. Configure channels to show engineering units.'}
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
        {Array.from({ length: Math.max(0, count) }, (_, i) => {
          const raw = values?.[i];
          if (isOutput) {
            const text = formatVolts(raw, 2);
            const pct = typeof raw === 'number' && Number.isFinite(raw)
              ? Math.max(0, Math.min(100, ((raw - aoMinV) / (aoMaxV - aoMinV)) * 100))
              : null;
            return (
              <li key={i} className="rounded-lg bg-slate-500/[0.07] dark:bg-white/[0.035] px-4 py-3 cursor-default" aria-label={`${prefix}${i + 1}: ${text ?? 'no data'}`}>
                <span className="text-xs font-semibold text-muted-foreground">{prefix}{i + 1}</span>
                <p className="mt-1 text-2xl font-bold tabular-nums text-foreground">{text ?? '—'}</p>
                <div className="mt-2" aria-hidden="true">
                  <div className="h-1.5 w-full rounded-full bg-slate-500/20 overflow-hidden">
                    {pct !== null && <div className="h-full rounded-full bg-brand-500/70" style={{ width: `${pct}%` }} />}
                  </div>
                  <div className="mt-1 flex justify-between text-[10px] text-muted-foreground tabular-nums">
                    <span>{aoMinV} V</span><span>{aoMaxV} V</span>
                  </div>
                </div>
              </li>
            );
          }

          const cfg = aiChannels?.[i];
          const r = analogReading(raw, cfg);
          const { tag, code } = channelName(prefix, i, cfg?.tag);
          const scaled = hasScaling(cfg);
          return (
            <li key={i} className="rounded-lg bg-slate-500/[0.07] dark:bg-white/[0.035] px-4 py-3 cursor-default"
              aria-label={`${tag ? `${tag} (${code})` : code}: ${r.text ? `${r.text} ${r.unit}` : 'no data'}`}>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-xs font-semibold text-muted-foreground">{code}</span>
                {tag && <span className="text-xs font-medium text-foreground truncate" title={tag}>{tag}</span>}
              </div>
              <p className="mt-1 text-2xl font-bold tabular-nums text-foreground">
                {r.text ?? '—'}{r.text && r.unit && <span className="ml-1 text-sm font-semibold text-muted-foreground">{r.unit}</span>}
              </p>
              {scaled && (
                <div className="mt-2" aria-hidden="true">
                  <div className="h-1.5 w-full rounded-full bg-slate-500/20 overflow-hidden">
                    {r.pct !== null && <div className={`h-full rounded-full ${r.outOfRange ? 'bg-amber-500/80' : 'bg-cyan-500/70'}`} style={{ width: `${r.pct}%` }} />}
                  </div>
                  <div className="mt-1 flex justify-between text-[10px] text-muted-foreground tabular-nums">
                    <span>{cfg?.outMin} {r.unit}</span><span>{cfg?.outMax} {r.unit}</span>
                  </div>
                </div>
              )}
              {r.rawText && <p className="mt-1 text-[11px] text-muted-foreground tabular-nums">Terminal {r.rawText}</p>}
              {r.outOfRange && (
                <p className="mt-1 flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="w-3 h-3" aria-hidden="true" /> Outside the configured input range
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </DetailCard>
  );
}

export const AnalogPanel = memo(AnalogPanelImpl);

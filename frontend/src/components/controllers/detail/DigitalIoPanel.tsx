'use client';

import { memo } from 'react';
import { Lock, ToggleLeft, CircleDot } from 'lucide-react';
import { DetailCard, LastKnownTag } from './DetailCard';

interface Props {
  kind: 'di' | 'do';
  /** Reported states from telemetry; null = never reported. */
  values: boolean[] | null;
  /** True when the link is stale/offline — values are last-known only. */
  muted: boolean;
}

const COUNT = 4;

/**
 * READ-ONLY digital I/O display. Tiles are plain, non-focusable <div>s with no hover state,
 * no pointer cursor and no handlers — they must never look or behave like controls.
 */
function DigitalIoPanelImpl({ kind, values, muted }: Props) {
  const isOutput = kind === 'do';
  const prefix = isOutput ? 'DO' : 'DI';
  const onLabel = isOutput ? 'ON' : 'HIGH';
  const offLabel = isOutput ? 'OFF' : 'LOW';
  const onTone = isOutput
    ? { lamp: 'bg-emerald-400 shadow-[0_0_8px_2px_rgba(52,211,153,0.45)]', text: 'text-emerald-700 dark:text-emerald-400' }
    : { lamp: 'bg-cyan-400 shadow-[0_0_8px_2px_rgba(34,211,238,0.45)]', text: 'text-cyan-700 dark:text-cyan-400' };

  return (
    <DetailCard
      title={isOutput ? 'Digital Outputs — Reported State' : 'Digital Inputs'}
      icon={isOutput ? ToggleLeft : CircleDot}
      subtitle={isOutput
        ? 'State reported by the controller in its latest telemetry.'
        : 'Input levels as read by the controller (active HIGH).'}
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
      <ul className={`grid grid-cols-2 sm:grid-cols-4 gap-2 select-none ${muted ? 'opacity-60 saturate-50' : ''}`}>
        {Array.from({ length: COUNT }, (_, i) => {
          const v = values?.[i];
          const known = typeof v === 'boolean';
          return (
            <li
              key={i}
              aria-label={`${prefix}${i + 1}: ${known ? (v ? onLabel : offLabel) : 'no data'}`}
              className="rounded-lg bg-slate-500/[0.07] dark:bg-white/[0.035] px-3 py-3 cursor-default"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-muted-foreground">{prefix}{i + 1}</span>
                <span
                  aria-hidden="true"
                  className={`w-3 h-3 rounded-full ${known && v ? onTone.lamp : 'bg-slate-600/70'}`}
                />
              </div>
              <p className={`mt-2 text-lg font-bold tabular-nums ${known && v ? onTone.text : 'text-foreground/70'}`}>
                {known ? (v ? onLabel : offLabel) : '—'}
              </p>
            </li>
          );
        })}
      </ul>
      {isOutput && (
        <p className="mt-3 text-[11px] text-muted-foreground">
          Outputs cannot be changed from this page. Values show what the controller reported, not a requested state.
        </p>
      )}
    </DetailCard>
  );
}

export const DigitalIoPanel = memo(DigitalIoPanelImpl);

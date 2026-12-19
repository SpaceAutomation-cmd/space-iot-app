'use client';

import { memo, useMemo } from 'react';
import { Rows3 } from 'lucide-react';
import {
  buildStepSegments, HISTORY_CHANGE_MERGE_MS, HISTORY_SAMPLE_INTERVAL_MS, HistorySample, StateSegment,
} from '@/lib/controllerStatus';
import { DetailCard } from './DetailCard';

/** Rows for the controller's DI and DO channels (default 4 + 4). */
const channelRows = (di: number, dO: number): Array<{ kind: 'di' | 'do'; index: number; label: string }> => [
  ...Array.from({ length: Math.max(0, di) }, (_, index) => ({ kind: 'di' as const, index, label: `DI${index + 1}` })),
  ...Array.from({ length: Math.max(0, dO) }, (_, index) => ({ kind: 'do' as const, index, label: `DO${index + 1}` })),
];

const GAP_STYLE: React.CSSProperties = {
  backgroundImage: 'repeating-linear-gradient(135deg, rgba(148,163,184,0.18) 0 4px, transparent 4px 8px)',
};

const fmt = (t: number) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

function segmentTitle(label: string, kind: 'di' | 'do', s: StateSegment) {
  const value = s.value === null ? 'no data' : kind === 'di' ? (s.value ? 'HIGH' : 'LOW') : (s.value ? 'ON' : 'OFF');
  return `${label}: ${value} — ${fmt(s.start)} → ${fmt(s.end)}`;
}

interface Props {
  samples: HistorySample[];
  rangeStart: number;
  rangeEnd: number;
  loading: boolean;
  error: string | null;
  /** DI / DO channels of the controller (its I/O counts). */
  diCount?: number;
  doCount?: number;
}

/** Compact sampled DI/DO state history. Read-only; gaps are hatched, never filled. */
function DioHistoryStripImpl({ samples, rangeStart, rangeEnd, loading, error, diCount = 4, doCount = 4 }: Props) {
  const rows = useMemo(() => (
    rangeEnd > rangeStart
      ? channelRows(diCount, doCount).map((ch) => ({ ...ch, segments: buildStepSegments(samples, ch, rangeStart, rangeEnd) }))
      : []
  ), [samples, rangeStart, rangeEnd, diCount, doCount]);
  const span = rangeEnd - rangeStart;
  const ticks = span > 0 ? [0, 0.25, 0.5, 0.75, 1].map((f) => rangeStart + f * span) : [];

  return (
    <DetailCard
      title="Digital I/O History"
      icon={Rows3}
      subtitle={
        <>
          Sampled history, not a continuous record: interval samples about every {HISTORY_SAMPLE_INTERVAL_MS / 1000} s;
          state changes may be merged within a {HISTORY_CHANGE_MERGE_MS / 1000}-second window, so very short pulses may be missed.
          Hatched areas mean no data.
        </>
      }
    >
      {error ? (
        <p role="alert" className="py-6 text-center text-sm text-red-700 dark:text-red-400">{error}</p>
      ) : loading && samples.length === 0 ? (
        <div className="h-48 rounded-lg bg-muted/20 animate-pulse" aria-busy="true" aria-label="Loading digital history" />
      ) : rows.length === 0 ? null : (
        <div className="space-y-1.5" role="img" aria-label="Digital input and output state history">
          {rows.map((row) => (
            <div key={row.label} className="flex items-center gap-2">
              <span className="w-9 shrink-0 text-[11px] font-semibold text-muted-foreground">{row.label}</span>
              <div className="relative h-4 flex-1 min-w-0 rounded-sm overflow-hidden ring-1 ring-inset ring-slate-500/25 bg-slate-500/[0.06]">
                {row.segments.map((s, i) => (
                  <div
                    key={i}
                    title={segmentTitle(row.label, row.kind, s)}
                    className={`absolute top-0 bottom-0 ${s.value === true ? (row.kind === 'di' ? 'bg-cyan-400/80' : 'bg-emerald-400/80') : s.value === false ? 'bg-slate-600/50' : ''}`}
                    style={{
                      left: `${((s.start - rangeStart) / span) * 100}%`,
                      width: `${Math.max(((s.end - s.start) / span) * 100, 0.15)}%`,
                      ...(s.value === null ? GAP_STYLE : {}),
                    }}
                  />
                ))}
              </div>
            </div>
          ))}
          <div className="flex items-center gap-2">
            <span className="w-9 shrink-0" />
            <div className="flex-1 min-w-0 flex justify-between text-[10px] text-muted-foreground tabular-nums">
              {ticks.map((t, i) => (
                <span key={i} className={i === 1 || i === 3 ? 'hidden sm:inline' : ''}>
                  {new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                </span>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 pt-2 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-2.5 rounded-sm bg-cyan-400/80" />DI HIGH</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-2.5 rounded-sm bg-emerald-400/80" />DO ON</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-2.5 rounded-sm bg-slate-600/50" />LOW / OFF</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-2.5 rounded-sm ring-1 ring-inset ring-slate-500/40" style={GAP_STYLE} />No data</span>
          </div>
        </div>
      )}
    </DetailCard>
  );
}

export const DioHistoryStrip = memo(DioHistoryStripImpl);

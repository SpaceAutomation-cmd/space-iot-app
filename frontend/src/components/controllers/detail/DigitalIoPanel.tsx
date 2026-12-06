'use client';

import { memo } from 'react';
import { Loader2, Lock, Power, ShieldAlert, ToggleLeft, CircleDot } from 'lucide-react';
import type { InterlockHit } from '@/lib/controllerInterlocks';
import { DetailCard, LastKnownTag } from './DetailCard';
import {
  DiChannel, DoChannel, FEEDBACK_LABELS, channelName, doFeedback,
} from '@/lib/controllerChannels';

export interface OutputControl {
  /** null = buttons enabled; otherwise the reason they are disabled. */
  blockedReason: string | null;
  /** Open (unconfirmed) command status per DO index, e.g. "Sent". */
  pending: Array<string | null>;
  onRequest: (index: number, turnOn: boolean) => void;
}

interface Props {
  kind: 'di' | 'do';
  /** Reported states from telemetry; null = never reported. */
  values: boolean[] | null;
  /** True when the link is stale/offline — values are last-known only. */
  muted: boolean;
  count?: number;
  diChannels?: DiChannel[];
  doChannels?: DoChannel[];
  /** DI values, used to show DO equipment feedback. */
  diValues?: boolean[] | null;
  /** Present only for users with a control role. Absent = monitoring only. */
  control?: OutputControl;
  /**
   * Phase 2C: per DO index, how many enabled interlock rules guard it and which rules would block
   * turning it ON / OFF right now (client-side preview; the server decides on every command).
   */
  interlocks?: Array<{ configured: number; on: InterlockHit[]; off: InterlockHit[] }>;
}

function InterlockNote({ hits, action }: { hits: InterlockHit[]; action: 'ON' | 'OFF' }) {
  return (
    <div role="note" className="mt-1.5 rounded-md border border-red-500/30 bg-red-500/5 px-2 py-1 text-[11px] leading-snug text-red-800 dark:text-red-300">
      <p className="flex items-center gap-1 font-semibold"><ShieldAlert className="w-3 h-3 shrink-0" aria-hidden="true" /> {action} blocked by interlock</p>
      <ul className="mt-0.5 space-y-0.5">
        {hits.map((h) => (
          <li key={h.id} className="break-words">
            {h.reason}
            <span className="text-muted-foreground"> ({h.failSafe ? `${h.observed} — blocked for safety` : `${h.condition}; now ${h.observed}`})</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const TONE: Record<string, string> = {
  success: 'text-emerald-700 dark:text-emerald-400',
  warning: 'text-amber-700 dark:text-amber-400',
  neutral: 'text-foreground/70',
  muted: 'text-muted-foreground',
};

/**
 * Digital I/O. Status tiles are non-interactive; DO control buttons (control roles only) sit
 * below each tile and only REQUEST a change — the page asks for confirmation, and the tile keeps
 * showing what the controller reports. Equipment is shown as running only from its feedback DI.
 */
function DigitalIoPanelImpl({ kind, values, muted, count = 4, diChannels, doChannels, diValues, control, interlocks }: Props) {
  const isOutput = kind === 'do';
  const prefix = isOutput ? 'DO' : 'DI';
  const onTone = isOutput
    ? { lamp: 'bg-emerald-400 shadow-[0_0_8px_2px_rgba(52,211,153,0.45)]', text: 'text-emerald-700 dark:text-emerald-400' }
    : { lamp: 'bg-cyan-400 shadow-[0_0_8px_2px_rgba(34,211,238,0.45)]', text: 'text-cyan-700 dark:text-cyan-400' };

  return (
    <DetailCard
      title={isOutput ? 'Digital Outputs' : 'Digital Inputs'}
      icon={isOutput ? ToggleLeft : CircleDot}
      subtitle={isOutput
        ? 'Output state reported by the controller. Equipment status comes only from its feedback input.'
        : 'Input levels as read by the controller (active HIGH).'}
      right={
        <div className="flex items-center gap-2">
          {muted && values && <LastKnownTag />}
          {isOutput && !control && (
            <span className="inline-flex items-center gap-1 rounded-md border border-slate-500/30 px-2 py-0.5 text-[11px] text-muted-foreground">
              <Lock className="w-3 h-3" aria-hidden="true" /> Monitoring only
            </span>
          )}
        </div>
      }
    >
      <ul className={`grid grid-cols-2 sm:grid-cols-4 gap-2 ${muted ? 'opacity-60 saturate-50' : ''}`}>
        {Array.from({ length: count }, (_, i) => {
          const v = values?.[i];
          const known = typeof v === 'boolean';
          const di = diChannels?.[i];
          const out = doChannels?.[i];
          const { tag, code } = channelName(prefix, i, isOutput ? out?.tag : di?.tag);
          const onLabel = isOutput ? 'ON' : di?.onText || 'HIGH';
          const offLabel = isOutput ? 'OFF' : di?.offText || 'LOW';
          const stateText = known ? (v ? onLabel : offLabel) : '—';
          const feedback = isOutput ? FEEDBACK_LABELS[doFeedback(known ? v : undefined, diValues, out)] : null;
          const pending = control?.pending[i] ?? null;
          const lock = isOutput ? interlocks?.[i] : undefined;
          const nextOn = !(known && v);
          const blockingNext = lock ? (nextOn ? lock.on : lock.off) : [];
          return (
            <li
              key={i}
              className="rounded-lg bg-slate-500/[0.07] dark:bg-white/[0.035] px-3 py-3 flex flex-col"
            >
              <div className="select-none cursor-default" aria-label={`${tag ? `${tag} (${code})` : code}: ${known ? stateText : 'no data'}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-muted-foreground">{code}</span>
                  <span aria-hidden="true" className={`w-3 h-3 rounded-full ${known && v ? onTone.lamp : 'bg-slate-600/70'}`} />
                </div>
                {tag && <p className="mt-1 text-xs font-medium text-foreground break-words">{tag}</p>}
                <p className={`mt-1 text-lg font-bold tabular-nums ${known && v ? onTone.text : 'text-foreground/70'}`}>{stateText}</p>
                {lock && lock.configured > 0 && (
                  <p className="mt-1 inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                    <ShieldAlert className="w-3 h-3" aria-hidden="true" /> {lock.configured} interlock{lock.configured === 1 ? '' : 's'}
                  </p>
                )}
                {feedback && out?.feedbackDi && (
                  <p className={`mt-1 text-[11px] leading-snug ${TONE[feedback.tone]}`}>
                    {feedback.label}<span className="text-muted-foreground"> · DI{out.feedbackDi}</span>
                  </p>
                )}
              </div>
              {isOutput && !control && known && blockingNext.length > 0 && <InterlockNote hits={blockingNext} action={nextOn ? 'ON' : 'OFF'} />}
              {isOutput && control && (
                <div className="mt-auto pt-2">
                  {pending ? (
                    <p role="status" className="flex items-center gap-1 text-[11px] text-sky-700 dark:text-sky-400">
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> {pending} — awaiting confirmation
                    </p>
                  ) : (
                    <button
                      type="button"
                      disabled={!!control.blockedReason || !known || blockingNext.length > 0}
                      title={control.blockedReason ?? (blockingNext.length ? `Blocked by interlock: ${blockingNext.map((h) => h.reason).join('; ')}` : undefined)}
                      onClick={() => control.onRequest(i, !v)}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-2 py-1.5 text-xs font-semibold rounded-lg border border-border/60 bg-card/80 hover:border-brand-500/50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      <Power className="w-3.5 h-3.5" aria-hidden="true" /> {known && v ? 'Turn OFF' : 'Turn ON'}
                    </button>
                  )}
                  {!pending && known && blockingNext.length > 0 && <InterlockNote hits={blockingNext} action={nextOn ? 'ON' : 'OFF'} />}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {isOutput && (
        <p className="mt-3 text-[11px] text-muted-foreground">
          {control
            ? control.blockedReason ?? 'Each change asks for confirmation. A change counts as done only when the controller reports it.'
            : 'Outputs cannot be changed from this page. Values show what the controller reported, not a requested state.'}
        </p>
      )}
    </DetailCard>
  );
}

export const DigitalIoPanel = memo(DigitalIoPanelImpl);

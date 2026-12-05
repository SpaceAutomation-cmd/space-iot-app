'use client';

/**
 * Open 4G controller process alarms (Phase 2A): severity, tag/channel, measured engineering value
 * vs. the limit, raise time, lifecycle status and — for control roles only — Acknowledge.
 * Live: the list is kept current by `controllerAlarm` socket events (controllerSlice).
 * Unacknowledged alarms stay listed after their condition clears, until acknowledged.
 */
import { useState } from 'react';
import Link from 'next/link';
import { useDispatch } from 'react-redux';
import { BellRing, CheckCircle2, Loader2 } from 'lucide-react';
import type { AppDispatch } from '@/store/store';
import { controllerAlarmReceived } from '@/store/slices/controllerSlice';
import { acknowledgeControllerAlarmApi } from '@/lib/controllerRegistryApi';
import {
  ControllerAlarm, SEVERITY_STYLES, STATUS_LABELS, ackActionLabel, describeAlarmValue,
} from '@/lib/controllerAlarms';
import { DetailCard } from './detail/DetailCard';

interface Props {
  alarms: ControllerAlarm[];
  loading: boolean;
  error: string | null;
  canAcknowledge: boolean;
  onRetry: () => void;
  /** Dashboard: show and link the controller name on each alarm. */
  showController?: boolean;
  /** Optional current engineering value for an alarm's channel (detail page, live). */
  currentValue?: (alarm: ControllerAlarm) => string | null;
  maxDisplay?: number;
  className?: string;
}

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');

export function ControllerAlarmsPanel({
  alarms, loading, error, canAcknowledge, onRetry, showController = false, currentValue, maxDisplay = 50, className,
}: Props) {
  const dispatch = useDispatch<AppDispatch>();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const unacked = alarms.filter((a) => !a.acknowledged).length;
  const critical = alarms.filter((a) => a.severity === 'CRITICAL' && !a.acknowledged).length;
  const shown = alarms.slice(0, maxDisplay);

  const acknowledge = async (a: ControllerAlarm) => {
    setBusyId(a.id);
    setActionError(null);
    const r = await acknowledgeControllerAlarmApi(a.id);
    setBusyId(null);
    if (!r.ok) { setActionError(r.message); return; }
    dispatch(controllerAlarmReceived(r.data.alarm));
  };

  return (
    <DetailCard
      className={className}
      title="Active alarms"
      icon={BellRing}
      subtitle={alarms.length
        ? `${alarms.length} open · ${unacked} unacknowledged${critical ? ` · ${critical} critical` : ''}`
        : 'Process alarms from configured AI limits and DI alarm states.'}
    >
      {error && !alarms.length ? (
        <div role="alert" className="flex flex-col items-center gap-2 py-6 text-center text-sm">
          <p className="text-red-700 dark:text-red-400">{error}</p>
          <button type="button" onClick={onRetry} className="text-xs font-semibold underline underline-offset-2">Retry</button>
        </div>
      ) : loading && !alarms.length ? (
        <div className="h-24 rounded-lg bg-muted/20 animate-pulse" aria-busy="true" aria-label="Loading alarms" />
      ) : !alarms.length ? (
        <p className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" /> No open alarms.
        </p>
      ) : (
        <ul className="space-y-2" aria-live="polite">
          {shown.map((a) => {
            const style = SEVERITY_STYLES[a.severity];
            const action = ackActionLabel(a);
            const now = currentValue?.(a) ?? null;
            const name = a.tag ? `${a.tag} (${a.channel})` : a.channel ?? a.code;
            return (
              <li key={a.id} className={`rounded-xl border ${style.border} bg-card/60 p-3 ${a.active ? '' : 'opacity-80'}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`px-2 py-0.5 text-[11px] font-semibold rounded-full border ${style.badge}`}>{a.severity}</span>
                      <span className="text-[11px] text-muted-foreground" title={STATUS_LABELS[a.status].hint}>{STATUS_LABELS[a.status].label}</span>
                      {a.occurrenceCount > 1 && <span className="text-[11px] text-muted-foreground">×{a.occurrenceCount}</span>}
                    </div>
                    <p className="text-sm font-medium text-foreground break-words">
                      {showController && a.controllerName && (
                        <><Link href={`/scada/controllers/${a.deviceId}`} className="underline underline-offset-2 hover:text-brand-600 dark:hover:text-brand-400">{a.controllerName}</Link>{' · '}</>
                      )}
                      {name}
                    </p>
                    <p className="text-xs text-muted-foreground break-words">{a.message}</p>
                    <p className="text-xs text-foreground/80 tabular-nums">
                      {describeAlarmValue(a)}
                      {now && <span className="text-muted-foreground"> · now {now}</span>}
                    </p>
                    <p className="text-[11px] text-muted-foreground">
                      Raised {time(a.raisedAt)}
                      {a.clearedAt && !a.active && <> · cleared {time(a.clearedAt)}</>}
                      {a.acknowledgedBy && <> · acknowledged by {a.acknowledgedBy}</>}
                    </p>
                  </div>
                  {action && canAcknowledge && (
                    <button
                      type="button"
                      onClick={() => acknowledge(a)}
                      disabled={busyId !== null}
                      className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-border/60 bg-card hover:border-brand-500/40 disabled:opacity-50"
                    >
                      {busyId === a.id && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />} {action}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {alarms.length > maxDisplay && <p className="pt-2 text-center text-xs text-muted-foreground">+{alarms.length - maxDisplay} more</p>}
      {!canAcknowledge && alarms.some((a) => ackActionLabel(a)) && (
        <p className="pt-2 text-[11px] text-muted-foreground">Your role can view alarms but not acknowledge them.</p>
      )}
      {actionError && <p role="alert" className="pt-2 text-xs text-red-700 dark:text-red-400">{actionError}</p>}
    </DetailCard>
  );
}

'use client';

import { memo } from 'react';
import { ListChecks } from 'lucide-react';
import type { ControllerCommandView } from '@/lib/controllerCommands';
import { COMMAND_STATUS_LABELS, describeAckSupport, formatCommandValue } from '@/lib/controllerCommands';
import { DetailCard } from './DetailCard';

const TONES: Record<string, string> = {
  neutral: 'bg-slate-500/10 text-slate-700 dark:text-slate-300 border-slate-500/25',
  progress: 'bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/25',
  success: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/25',
  warning: 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/25',
  danger: 'bg-red-500/10 text-red-700 dark:text-red-400 border-red-500/25',
};

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—');

interface Props {
  items: ControllerCommandView[];
  loading: boolean;
  error: string | null;
  protocolVersion: number;
}

/**
 * Read-only command audit with the real lifecycle (SENT ≠ executed; ACKNOWLEDGED ≠ confirmed).
 * This page never issues commands. Live updates arrive via the controller's socket room.
 */
function CommandHistoryPanelImpl({ items, loading, error, protocolVersion }: Props) {
  return (
    <DetailCard
      title="Command History"
      icon={ListChecks}
      subtitle={<>Latest output commands and their verified state. Command acknowledgement: {describeAckSupport(protocolVersion)}.</>}
    >
      {error && <p className="text-sm text-red-700 dark:text-red-400 mb-2">{error}</p>}
      {!items.length ? (
        <p className="text-sm text-muted-foreground">{loading ? 'Loading…' : 'No commands have been sent to this controller.'}</p>
      ) : (
        <ul className="divide-y divide-slate-500/15">
          {items.map((c) => {
            const s = COMMAND_STATUS_LABELS[c.status];
            return (
              <li key={c.commandId} className="py-2 flex flex-wrap items-start justify-between gap-x-4 gap-y-1 text-sm">
                <div className="min-w-0">
                  <p className="font-medium tabular-nums">{c.channel} → {formatCommandValue(c.channel, c.requestedValue)}</p>
                  <p className="text-xs text-muted-foreground">
                    Created {time(c.createdAt)}
                    {c.ackedAt && <> · ACK {time(c.ackedAt)}</>}
                    {c.resolvedAt && <> · Resolved {time(c.resolvedAt)}</>}
                    {c.rejectCode && <> · Reason: <span className="font-mono">{c.rejectCode}</span></>}
                    {c.failureReason && <> · Reason: <span className="font-mono">{c.failureReason}</span></>}
                  </p>
                </div>
                <span title={s.description} className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap ${TONES[s.tone]}`}>
                  {s.label}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </DetailCard>
  );
}

export const CommandHistoryPanel = memo(CommandHistoryPanelImpl);

'use client';

import type { ControllerPresence, PresenceBadgeKey } from '@/lib/controllerPresence';
import { describePresence } from '@/lib/controllerPresence';

/**
 * MQTT CONNECTION badge (D3.3). Deliberately separate from ControllerLinkBadge, which shows the
 * telemetry link state; the two are never merged.
 */
const STYLES: Record<PresenceBadgeKey, { dot: string; badge: string }> = {
  connected: {
    dot: 'bg-emerald-500',
    badge: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/25',
  },
  flapping: {
    dot: 'bg-amber-500',
    badge: 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/25',
  },
  disconnected: {
    dot: 'bg-slate-500',
    badge: 'bg-slate-500/10 text-slate-700 dark:text-slate-400 border-slate-500/25',
  },
  awaiting: {
    dot: 'bg-sky-500',
    badge: 'bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/25',
  },
  unavailable: {
    dot: 'bg-muted-foreground/40',
    badge: 'bg-muted/40 text-muted-foreground border-border',
  },
};

export function ControllerPresenceBadge({ presence }: { presence: ControllerPresence | null | undefined }) {
  const d = describePresence(presence);
  const s = STYLES[d.key];
  return (
    <span
      title={d.description}
      aria-label={`MQTT connection: ${d.label}`}
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border whitespace-nowrap ${s.badge}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${s.dot}`} aria-hidden="true" />
      {d.label}
    </span>
  );
}

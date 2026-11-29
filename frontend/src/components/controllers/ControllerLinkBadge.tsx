'use client';

import type { ControllerLinkState } from '@/lib/controllerStatus';

/** Visual config per link state — styled to match network-devices/DeviceShared StatusBadge. */
export const LINK_STATE_CONFIG: Record<ControllerLinkState, { label: string; dot: string; badge: string; description: string }> = {
  live: {
    label: 'Online',
    dot: 'bg-emerald-400 animate-pulse shadow-[0_0_6px_2px_rgba(52,211,153,0.6)]',
    badge: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/25 ring-1 ring-emerald-500/20',
    description: 'Telemetry received within the live window',
  },
  stale: {
    label: 'Stale',
    dot: 'bg-amber-400',
    badge: 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/25 ring-1 ring-amber-500/20',
    description: 'Telemetry is late — values may be out of date',
  },
  offline: {
    label: 'Offline',
    dot: 'bg-slate-500',
    badge: 'bg-slate-500/10 text-slate-700 dark:text-slate-400 border-slate-500/25',
    description: 'No telemetry within the offline window',
  },
  provisioning: {
    label: 'Awaiting telemetry',
    dot: 'bg-sky-400',
    badge: 'bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/25',
    description: 'Provisioned but has never reported',
  },
};

export function ControllerLinkBadge({ state }: { state: ControllerLinkState }) {
  const cfg = LINK_STATE_CONFIG[state];
  return (
    <span
      title={cfg.description}
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border whitespace-nowrap ${cfg.badge}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${cfg.dot}`} aria-hidden="true" />
      {cfg.label}
    </span>
  );
}

/** Muted placeholder for values the firmware does not report. */
export function NotReported({ label = 'Not reported' }: { label?: string }) {
  return <span className="text-muted-foreground/50 italic">{label}</span>;
}

'use client';

import { Cpu, Wifi, Clock, WifiOff } from 'lucide-react';
import type { ControllerLinkState, LinkCounts } from '@/lib/controllerStatus';

export type LinkFilter = 'all' | ControllerLinkState;

interface Props {
  counts: LinkCounts;
  active: LinkFilter;
  onSelect: (filter: LinkFilter) => void;
}

const CARDS: Array<{
  key: LinkFilter; label: string; icon: React.ElementType; value: (c: LinkCounts) => number; tone: string; ring: string;
}> = [
  { key: 'all', label: 'Total Controllers', icon: Cpu, value: (c) => c.total, tone: 'text-brand-600 dark:text-brand-400', ring: 'ring-brand-500/30' },
  { key: 'live', label: 'Online', icon: Wifi, value: (c) => c.live, tone: 'text-emerald-700 dark:text-emerald-400', ring: 'ring-emerald-500/30' },
  { key: 'stale', label: 'Stale', icon: Clock, value: (c) => c.stale, tone: 'text-amber-700 dark:text-amber-400', ring: 'ring-amber-500/30' },
  { key: 'offline', label: 'Offline', icon: WifiOff, value: (c) => c.offline, tone: 'text-slate-700 dark:text-slate-400', ring: 'ring-slate-500/30' },
];

/** Counts are derived only from backend data (REST snapshot + authorized live events). */
export function ControllerSummaryCards({ counts, active, onSelect }: Props) {
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      {CARDS.map(({ key, label, icon: Icon, value, tone, ring }) => {
        const isActive = active === key;
        return (
          <button
            key={key}
            type="button"
            onClick={() => onSelect(key)}
            aria-pressed={isActive}
            className={`relative overflow-hidden text-left bg-card/70 backdrop-blur-sm rounded-xl border px-4 py-3 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-lg ${
              isActive ? `border-transparent shadow-lg ring-1 ${ring}` : 'border-border/50 hover:border-brand-500/30'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">{label}</span>
              <Icon className={`w-4 h-4 ${tone}`} aria-hidden="true" />
            </div>
            <p className={`mt-1 text-2xl font-bold tabular-nums ${tone}`}>{value(counts)}</p>
            {key === 'all' && counts.provisioning > 0 && (
              <p className="text-[11px] text-sky-400/80 mt-0.5">
                {counts.provisioning} awaiting first telemetry
              </p>
            )}
          </button>
        );
      })}
    </div>
  );
}

'use client';

/**
 * Command Center panels: the platform status banner (explainable health + broker / live-link
 * chips) and the cross-module "Needs attention" list. Pure presentation of lib/commandCenter.ts.
 */
import { memo } from 'react';
import Link from 'next/link';
import { AlertOctagon, AlertTriangle, CheckCircle2, ChevronRight, HelpCircle, Loader2, ShieldCheck } from 'lucide-react';
import type { AttentionItem, PlatformHealth, ServiceStatus } from '@/lib/commandCenter';
import { relativeTime } from '@/lib/dashboard';
import { Panel } from './KpiTile';

const LEVEL = {
  healthy: { ring: 'ring-emerald-500/40', bg: 'from-emerald-500/15 via-emerald-500/5', text: 'text-emerald-800 dark:text-emerald-300', icon: ShieldCheck },
  degraded: { ring: 'ring-amber-500/50', bg: 'from-amber-500/20 via-amber-500/5', text: 'text-amber-900 dark:text-amber-300', icon: AlertTriangle },
  critical: { ring: 'ring-red-500/60', bg: 'from-red-500/20 via-red-500/5', text: 'text-red-800 dark:text-red-300', icon: AlertOctagon },
  unknown: { ring: 'ring-border', bg: 'from-muted/70 via-muted/20', text: 'text-muted-foreground', icon: HelpCircle },
  loading: { ring: 'ring-border', bg: 'from-muted/60 via-muted/20', text: 'text-muted-foreground', icon: Loader2 },
} as const;

const SERVICE_DOT: Record<ServiceStatus['state'], string> = {
  up: 'bg-emerald-500', down: 'bg-red-500', degraded: 'bg-amber-500', unknown: 'bg-slate-400',
};

function StatusBannerImpl({ health, services }: { health: PlatformHealth; services: ServiceStatus[] }) {
  const l = LEVEL[health.level];
  const Icon = l.icon;
  const [first, ...rest] = health.reasons;
  return (
    <section aria-labelledby="cc-status" className={`rounded-2xl ring-1 ${l.ring} bg-gradient-to-r ${l.bg} to-transparent bg-card p-4 sm:p-5`}>
      <div className="flex flex-col lg:flex-row lg:items-center gap-4 lg:gap-6">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <span className={`grid place-items-center w-11 h-11 rounded-xl bg-card/80 ring-1 ring-inset ${l.ring} shrink-0`} aria-hidden="true">
            <Icon className={`w-6 h-6 ${l.text} ${health.level === 'loading' ? 'animate-spin' : ''}`} />
          </span>
          <div className="min-w-0" role="status" aria-live="polite">
            <h2 id="cc-status" className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Platform status</h2>
            <p className={`text-lg font-bold leading-tight ${l.text}`}>{health.label}</p>
            <p className="text-sm text-foreground/80 mt-0.5">{first}</p>
            {rest.length > 0 && (
              <details className="mt-1 text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none hover:text-foreground">{rest.length} more {rest.length === 1 ? 'condition' : 'conditions'}</summary>
                <ul className="mt-1 space-y-0.5 list-disc pl-4">{rest.map((r) => <li key={r}>{r}</li>)}</ul>
              </details>
            )}
          </div>
        </div>
        {services.length > 0 && (
          <ul className="flex flex-wrap gap-2" aria-label="Services">
            {services.map((s) => (
              <li key={s.key} className="inline-flex items-center gap-2 rounded-full border border-border/60 bg-card/90 px-3 py-1.5 text-xs">
                <span className={`relative w-2 h-2 rounded-full ${SERVICE_DOT[s.state]}`} aria-hidden="true">
                  {s.state === 'up' && <span className="absolute inset-0 rounded-full bg-emerald-500 animate-ping opacity-60" />}
                </span>
                <span className="font-medium text-foreground">{s.label}</span>
                <span className="text-muted-foreground">{s.detail}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
export const StatusBanner = memo(StatusBannerImpl);

function AttentionPanelImpl({ items, more, now, loading }: { items: AttentionItem[]; more: number; now: number; loading: boolean }) {
  const critical = items.filter((i) => i.severity === 'critical').length;
  return (
    <Panel id="cc-attention" title="Needs attention"
      subtitle={items.length ? `${items.length + more} across your modules${critical ? ` · ${critical} critical` : ''}` : 'Offline assets, faults, alarms and broker problems across your modules'}>
      {items.length === 0 ? (
        <p className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
          {loading ? <><Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />Checking your modules…</>
            : <><CheckCircle2 className="w-4 h-4 text-emerald-500" aria-hidden="true" />Nothing needs attention right now.</>}
        </p>
      ) : (
        <ul className="divide-y divide-border/50 -my-1">
          {items.map((i) => {
            const Icon = i.severity === 'critical' ? AlertOctagon : AlertTriangle;
            const cls = i.severity === 'critical' ? 'text-red-600 dark:text-red-400' : 'text-amber-600 dark:text-amber-400';
            return (
              <li key={i.key}>
                <Link href={i.href} className="group flex items-center gap-3 py-2.5 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <Icon className={`w-4 h-4 shrink-0 ${cls}`} aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-foreground truncate">
                      <span className="sr-only">{i.severity === 'critical' ? 'Critical' : 'Warning'}: </span>{i.title}
                    </span>
                    <span className="block text-xs text-muted-foreground truncate">{i.module}{i.detail ? ` · ${i.detail}` : ''}</span>
                  </span>
                  {i.at && (
                    <time dateTime={i.at} title={new Date(i.at).toLocaleString()} className="text-[11px] text-muted-foreground tabular-nums whitespace-nowrap">
                      {relativeTime(i.at, now)}
                    </time>
                  )}
                  <ChevronRight className="w-4 h-4 text-muted-foreground/50 group-hover:text-foreground shrink-0" aria-hidden="true" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {more > 0 && <p className="mt-3 text-xs text-muted-foreground">+{more} more — open the module for the full list.</p>}
    </Panel>
  );
}
export const AttentionPanel = memo(AttentionPanelImpl);

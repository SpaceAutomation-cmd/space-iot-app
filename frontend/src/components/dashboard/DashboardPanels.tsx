'use client';

/**
 * Existing dashboard panels (device fleet, tickets, manifolds, quick access), moved out of the
 * page component. Behaviour is unchanged except: no entrance animations, and every count comes
 * from data the dashboard actually loaded (no store data from other pages).
 */
import type { ElementType } from 'react';
import Link from 'next/link';
import { AlertCircle, ArrowUpRight, CheckCircle2, ChevronRight, Radio, Signal, Wifi, Bluetooth } from 'lucide-react';
import { Panel } from './KpiTile';

const timeAgo = (iso: string) => {
  const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return hrs < 24 ? `${hrs}h ago` : `${Math.floor(hrs / 24)}d ago`;
};

const ViewAll = ({ href, label = 'View all' }: { href: string; label?: string }) => (
  <Link href={href} className="inline-flex items-center gap-1 text-xs font-medium text-brand-600 dark:text-brand-400 hover:underline">
    {label} <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
  </Link>
);

// ── Device fleet ──────────────────────────────────────────────────────────────

export interface ProtocolCount { label: string; online: number; total: number; icon: ElementType; color: string }

function ProtocolBar({ label, online, total, icon: Icon, color }: ProtocolCount) {
  const pct = total > 0 ? Math.round((online / total) * 100) : 0;
  return (
    <div className="flex items-center gap-3">
      <span className="p-1.5 rounded-lg bg-muted/50 shrink-0" aria-hidden="true"><Icon className={`w-3.5 h-3.5 ${color}`} /></span>
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between mb-1 text-xs">
          <span className="font-medium text-muted-foreground">{label}</span>
          <span className="tabular-nums font-semibold">{online}<span className="text-muted-foreground font-normal">/{total} online</span></span>
        </div>
        <div className="h-1.5 bg-muted/60 rounded-full overflow-hidden" role="img" aria-label={`${label}: ${online} of ${total} online`}>
          <div className={`h-full rounded-full ${color.replace('text-', 'bg-')}`} style={{ width: `${pct}%` }} />
        </div>
      </div>
    </div>
  );
}

export const PROTOCOL_ICONS = { lorawan: Radio, wifi: Wifi, gsm: Signal, bluetooth: Bluetooth };

export function FleetPanel({ protocols, loading, error }: { protocols: ProtocolCount[]; loading: boolean; error: string | null }) {
  const visible = protocols.filter((p) => p.total > 0);
  return (
    <Panel id="dash-fleet" title="Network Device Fleet" subtitle="Registered network devices by protocol, status as reported by each device (4G controllers are shown above)" action={<ViewAll href="/devices" />}>
      {error ? (
        <p className="text-xs text-red-700 dark:text-red-400" role="alert">{error}</p>
      ) : loading ? (
        <div className="space-y-4" aria-busy="true">{[0, 1, 2].map((i) => <div key={i} className="h-8 rounded-md bg-muted/50 animate-pulse" />)}</div>
      ) : visible.length === 0 ? (
        <p className="text-sm text-muted-foreground py-4 text-center">No network devices registered.</p>
      ) : (
        <div className="space-y-4">{visible.map((p) => <ProtocolBar key={p.label} {...p} />)}</div>
      )}
    </Panel>
  );
}

// ── Tickets ───────────────────────────────────────────────────────────────────

export interface TicketSummary { _id: string; title: string; priority: 'normal' | 'high' | 'urgent'; stage: string; updatedAt: string }
const PRIORITY: Record<string, string> = {
  urgent: 'text-red-700 dark:text-red-400 bg-red-500/10 border-red-500/20',
  high: 'text-amber-700 dark:text-amber-400 bg-amber-500/10 border-amber-500/20',
  normal: 'text-sky-700 dark:text-sky-400 bg-sky-500/10 border-sky-500/20',
};

export function TicketsPanel({ tickets, openCount, loading, error }: { tickets: TicketSummary[]; openCount: number | null; loading: boolean; error: string | null }) {
  return (
    <Panel id="dash-tickets" title="Recent Tickets" subtitle={openCount === null ? undefined : `${openCount} open`} action={<ViewAll href="/tickets" />}>
      {error ? (
        <p className="flex items-center gap-2 text-xs text-red-700 dark:text-red-400" role="alert"><AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />{error}</p>
      ) : loading ? (
        <div className="space-y-2" aria-busy="true">{[0, 1, 2].map((i) => <div key={i} className="h-12 rounded-md bg-muted/50 animate-pulse" />)}</div>
      ) : tickets.length === 0 ? (
        <p className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground"><CheckCircle2 className="w-4 h-4 text-emerald-500/60" aria-hidden="true" />No recent tickets</p>
      ) : (
        <ul className="space-y-1">
          {tickets.map((t) => (
            <li key={t._id}>
              <Link href="/tickets" className="flex items-center gap-3 px-2 py-2 rounded-lg hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium truncate">{t.title}</p>
                  <p className="flex items-center gap-2 mt-0.5">
                    <span className={`text-[10px] px-1.5 py-0.5 rounded border font-semibold ${PRIORITY[t.priority] ?? PRIORITY.normal}`}>{t.priority}</span>
                    <span className="text-[11px] text-muted-foreground capitalize">{t.stage.replace(/_/g, ' ')}</span>
                  </p>
                </div>
                <span className="text-[11px] text-muted-foreground shrink-0">{timeAgo(t.updatedAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

// ── Manifolds ─────────────────────────────────────────────────────────────────

export interface ManifoldRow { id: string; name: string; status: string; valvesOn: number | null; valvesTotal: number; alarms: number | null }

export function ManifoldsPanel({ manifolds, capped }: { manifolds: ManifoldRow[]; capped: boolean }) {
  if (manifolds.length === 0) return null;
  return (
    <Panel id="dash-manifolds" title="Manifolds" subtitle={`${manifolds.length}${capped ? '+' : ''} configured`} action={<ViewAll href="/scada" label="SCADA" />}>
      <ul className="space-y-1">
        {manifolds.slice(0, 5).map((m) => {
          const dot = m.status === 'Active' ? 'bg-emerald-500' : m.status === 'Fault' ? 'bg-red-500' : 'bg-slate-400';
          return (
            <li key={m.id}>
              <Link href={`/manifolds/${encodeURIComponent(m.id)}`} className="flex items-center gap-3 px-2 py-2 rounded-lg hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <span className={`w-2 h-2 rounded-full shrink-0 ${dot}`} aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium truncate">{m.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {m.status}{m.valvesOn !== null && <> · {m.valvesOn}/{m.valvesTotal} valves on</>}
                  </p>
                </div>
                {m.alarms !== null && m.alarms > 0 && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700 dark:text-amber-400">
                    <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />{m.alarms}<span className="sr-only"> unacknowledged alarms</span>
                  </span>
                )}
                <ChevronRight className="w-3.5 h-3.5 text-muted-foreground/50 shrink-0" aria-hidden="true" />
              </Link>
            </li>
          );
        })}
      </ul>
      {manifolds.length > 5 && <p className="mt-2 text-xs text-muted-foreground"><Link href="/scada" className="hover:underline">+{manifolds.length - 5} more</Link></p>}
    </Panel>
  );
}

// ── Quick access ──────────────────────────────────────────────────────────────

export interface QuickLink { href: string; icon: ElementType; label: string; desc: string }

export function QuickAccessPanel({ links }: { links: QuickLink[] }) {
  if (links.length === 0) return null;
  return (
    <Panel id="dash-quick" title="Quick Access">
      <nav aria-label="Quick access">
        <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-1.5">
          {links.map(({ href, icon: Icon, label, desc }) => (
            <li key={href}>
              <Link href={href} className="flex items-center gap-3 p-2.5 rounded-lg border border-border/40 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <span className="p-1.5 rounded-md bg-brand-500/10 text-brand-600 dark:text-brand-400 shrink-0" aria-hidden="true"><Icon className="w-4 h-4" /></span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium truncate">{label}</span>
                  <span className="block text-xs text-muted-foreground truncate">{desc}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </Panel>
  );
}

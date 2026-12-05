'use client';

import { memo, useId, useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Search } from 'lucide-react';
import type { DashboardControllerRow, LinkState } from '@/lib/dashboard';
import { sortForAttention } from '@/lib/dashboard';
import { formatAge } from '@/lib/controllerStatus';
import { ControllerLinkBadge, NotReported } from '@/components/controllers/ControllerLinkBadge';
import { ControllerPresenceBadge } from '@/components/controllers/ControllerPresenceBadge';
import type { ControllerPresence } from '@/lib/controllerPresence';
import { Panel } from './KpiTile';

type StatusFilter = 'all' | LinkState;
const FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: 'All statuses' },
  { value: 'offline', label: 'Offline' },
  { value: 'stale', label: 'Stale / delayed' },
  { value: 'provisioning', label: 'Awaiting telemetry' },
  { value: 'live', label: 'Online' },
];
const MAX_ROWS = 8;

export interface OverviewRow extends DashboardControllerRow { presence: ControllerPresence }

const detailHref = (id: string) => `/scada/controllers/${encodeURIComponent(id)}`;
const age = (ms: number | null) => (ms === null ? <NotReported label="Never" /> : formatAge(ms));

/** Compact controller overview: needs-attention first, search + status filter, links to the D2 page. */
function ControllerOverviewImpl({ rows, total }: { rows: OverviewRow[]; total: number }) {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const searchId = useId();
  const statusId = useId();

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sortForAttention(rows).filter((r) => (status === 'all' || r.link === status) &&
      (!q || [r.name, r.assetId, r.project, r.site].some((f) => (f ?? '').toLowerCase().includes(q)))) as OverviewRow[];
  }, [rows, query, status]);
  const shown = filtered.slice(0, MAX_ROWS);

  return (
    <Panel
      id="dash-controllers"
      title="Controller Overview"
      subtitle="4G controllers · needs-attention first · telemetry status and MQTT connection are shown separately"
      action={<Link href="/scada/controllers" className="inline-flex items-center gap-1 text-xs font-medium text-brand-600 dark:text-brand-400 hover:underline">All controllers <ArrowUpRight className="w-3 h-3" aria-hidden="true" /></Link>}
    >
      {total === 0 ? (
        <p className="text-sm text-muted-foreground py-6 text-center">No 4G controllers registered yet.</p>
      ) : (
        <>
          <div className="flex flex-col sm:flex-row gap-2 mb-3">
            <label htmlFor={searchId} className="sr-only">Search controllers</label>
            <div className="relative flex-1">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" aria-hidden="true" />
              <input id={searchId} type="search" value={query} onChange={(e) => setQuery(e.target.value)}
                placeholder="Search name, Controller ID, project or site…"
                className="w-full h-9 pl-8 pr-3 text-sm rounded-lg border border-border/60 bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
            </div>
            <label htmlFor={statusId} className="sr-only">Filter by status</label>
            <select id={statusId} value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)}
              className="h-9 px-2 text-sm rounded-lg border border-border/60 bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {FILTERS.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
            </select>
          </div>

          {shown.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4 text-center">No controllers match the current filters.</p>
          ) : (
            <>
              {/* Table (md and up) */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-sm">
                  <caption className="sr-only">Controllers, sorted with those needing attention first</caption>
                  <thead>
                    <tr className="text-left text-[11px] uppercase tracking-wider text-muted-foreground border-b border-border/50">
                      <th scope="col" className="py-2 pr-3 font-semibold">Controller</th>
                      <th scope="col" className="py-2 pr-3 font-semibold">Project / Site</th>
                      <th scope="col" className="py-2 pr-3 font-semibold">Telemetry</th>
                      <th scope="col" className="py-2 pr-3 font-semibold">MQTT</th>
                      <th scope="col" className="py-2 font-semibold">Signal / FW</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((r) => (
                      <tr key={r.id} className="border-b border-border/30 last:border-0 align-top">
                        <td className="py-2.5 pr-3 min-w-[150px]">
                          <Link href={detailHref(r.id)} className="font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded">{r.name}</Link>
                          {r.assetId && <p className="font-mono text-[11px] text-muted-foreground">{r.assetId}</p>}
                        </td>
                        <td className="py-2.5 pr-3 text-xs">
                          <p className="break-words">{r.project ?? <NotReported label="—" />}</p>
                          <p className="text-muted-foreground break-words">{r.site ?? ''}</p>
                        </td>
                        <td className="py-2.5 pr-3 whitespace-nowrap">
                          <ControllerLinkBadge state={r.link} />
                          <p className="text-[11px] text-muted-foreground mt-1 tabular-nums">Last: {age(r.ageMs)}</p>
                        </td>
                        <td className="py-2.5 pr-3 whitespace-nowrap"><ControllerPresenceBadge presence={r.presence} /></td>
                        <td className="py-2.5 text-xs">
                          <p className="tabular-nums">{r.signal ?? <NotReported />}</p>
                          <p className="text-muted-foreground font-mono text-[11px] break-all">{r.firmware ?? ''}</p>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Cards (below md) */}
              <ul className="md:hidden space-y-2">
                {shown.map((r) => (
                  <li key={r.id}>
                    <Link href={detailHref(r.id)} className="block rounded-lg border border-border/40 p-3 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-medium text-sm break-words">{r.name}</p>
                          <p className="text-[11px] text-muted-foreground break-words">{[r.project, r.site].filter(Boolean).join(' · ') || r.assetId || ''}</p>
                        </div>
                        <ControllerLinkBadge state={r.link} />
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        <ControllerPresenceBadge presence={r.presence} />
                        <span className="tabular-nums">Last: {age(r.ageMs)}</span>
                        {r.signal && <span className="tabular-nums">{r.signal}</span>}
                      </div>
                    </Link>
                  </li>
                ))}
              </ul>

              {filtered.length > shown.length && (
                <p className="mt-3 text-xs text-muted-foreground">
                  Showing {shown.length} of {filtered.length}. <Link href="/scada/controllers" className="text-brand-600 dark:text-brand-400 hover:underline">Open the full list</Link>
                </p>
              )}
            </>
          )}
        </>
      )}
    </Panel>
  );
}

export const ControllerOverview = memo(ControllerOverviewImpl);

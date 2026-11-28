'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronRight, Cpu } from 'lucide-react';
import type { ControllerLinkState } from '@/lib/controllerStatus';
import { formatAge } from '@/lib/controllerStatus';
import { ControllerLinkBadge, NotReported } from './ControllerLinkBadge';
import { listIdentity } from '@/lib/controllerRegistry';

export interface ControllerRow {
  id: string;                     // NetworkDevice _id (detail route)
  name: string;
  model: string;
  controllerId: string;           // system MQTT identity (c4g-...)
  assetId: string | null;         // registered Controller ID (D3.1); null = legacy/unregistered
  link: ControllerLinkState;
  ageMs: number | null;
  lastTelemetryAt: string | null; // server time of last telemetry (tooltip only)
  signal: string | null;
  firmware: string | null;
  uptime: string | null;          // as of last report
}

export const controllerDetailHref = (id: string) => `/scada/controllers/${encodeURIComponent(id)}`;

const absolute = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : undefined);

function LastSeen({ row }: { row: ControllerRow }) {
  return (
    <span title={absolute(row.lastTelemetryAt)} className="tabular-nums">
      {row.ageMs === null ? <NotReported label="Never" /> : formatAge(row.ageMs)}
    </span>
  );
}

/**
 * Controller ID under the name: the registered asset ID when present, otherwise (legacy) the
 * MQTT identity exactly as before. For registered controllers the MQTT identity stays available
 * as a tooltip and to screen readers, without adding a visible line.
 */
function RowIdentity({ row, className, small = false }: { row: ControllerRow; className: string; small?: boolean }) {
  const id = listIdentity(row.assetId, row.controllerId);
  return (
    <p
      className={`font-mono ${small ? 'text-[11px]' : 'text-[12px]'} text-muted-foreground ${className}`}
      title={id.mqttIdentity ? `MQTT identity: ${id.mqttIdentity}` : undefined}
    >
      {id.primary}
      {id.mqttIdentity && <span className="sr-only"> (MQTT identity {id.mqttIdentity})</span>}
    </p>
  );
}

/**
 * Responsive, read-only list.
 * - xl (≥1280px): table. Name and controller ID share one column so all fields fit next to
 *   the sidebar without horizontal scrolling.
 * - below xl: cards (2 columns on tablets, 1 on phones).
 * Controller IDs are never truncated — they differ only in their last characters.
 */
export function ControllerList({ rows }: { rows: ControllerRow[] }) {
  const router = useRouter();

  return (
    <>
      {/* ── Table (xl and up) ─────────────────────────────────────────── */}
      <div className="hidden xl:block overflow-x-auto rounded-xl border border-border/50 bg-card/60 backdrop-blur-sm">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border/50 text-left text-[11px] uppercase tracking-wider text-muted-foreground whitespace-nowrap">
              <th scope="col" className="px-4 py-3 font-semibold">Controller</th>
              <th scope="col" className="px-3 py-3 font-semibold">Status</th>
              <th scope="col" className="px-3 py-3 font-semibold">Last communication</th>
              <th scope="col" className="px-3 py-3 font-semibold">Signal</th>
              <th scope="col" className="px-3 py-3 font-semibold">Firmware</th>
              <th scope="col" className="px-3 py-3 font-semibold" title="Controller uptime at its last report">Uptime</th>
              <th scope="col" className="px-2 py-3"><span className="sr-only">Open</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.id}
                data-controller-id={row.controllerId}
                onClick={() => router.push(controllerDetailHref(row.id))}
                className="border-b border-border/30 last:border-0 hover:bg-muted/30 cursor-pointer transition-colors"
              >
                <td className="px-4 py-3 min-w-[240px]">
                  <Link
                    href={controllerDetailHref(row.id)}
                    onClick={(e) => e.stopPropagation()}
                    title={row.model}
                    className="font-medium text-foreground hover:text-brand-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 rounded break-words"
                  >
                    {row.name}
                  </Link>
                  <RowIdentity row={row} className="whitespace-nowrap mt-0.5" />
                </td>
                <td className="px-3 py-3 whitespace-nowrap"><ControllerLinkBadge state={row.link} /></td>
                <td className="px-3 py-3 whitespace-nowrap"><LastSeen row={row} /></td>
                <td className="px-3 py-3 whitespace-nowrap">{row.signal ?? <NotReported />}</td>
                <td className="px-3 py-3 whitespace-nowrap">
                  {row.firmware ? <span className="font-mono text-[12px]">{row.firmware}</span> : <NotReported />}
                </td>
                <td className="px-3 py-3 tabular-nums whitespace-nowrap">{row.uptime ?? <NotReported label="—" />}</td>
                <td className="px-2 py-3 text-muted-foreground"><ChevronRight className="w-4 h-4" aria-hidden="true" /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* ── Cards (below xl) ──────────────────────────────────────────── */}
      <ul className="xl:hidden grid grid-cols-1 md:grid-cols-2 gap-3">
        {rows.map((row) => (
          <li key={row.id} data-controller-id={row.controllerId}>
            <Link
              href={controllerDetailHref(row.id)}
              className="block h-full rounded-xl border border-border/50 bg-card/70 p-4 hover:border-brand-500/30 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40"
            >
              <div className="flex items-start gap-3">
                <div className="p-2 rounded-lg bg-brand-500/10 border border-brand-500/20 shrink-0">
                  <Cpu className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="font-semibold leading-snug break-words">{row.name}</p>
                  <RowIdentity row={row} className="break-all mt-0.5" small />
                </div>
              </div>
              <div className="mt-3">
                <ControllerLinkBadge state={row.link} />
              </div>
              <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                <dt className="text-muted-foreground">Last communication</dt>
                <dd className="text-right"><LastSeen row={row} /></dd>
                <dt className="text-muted-foreground">Signal</dt>
                <dd className="text-right">{row.signal ?? <NotReported />}</dd>
                <dt className="text-muted-foreground">Firmware</dt>
                <dd className="text-right">{row.firmware ? <span className="font-mono">{row.firmware}</span> : <NotReported />}</dd>
                <dt className="text-muted-foreground">Uptime (last report)</dt>
                <dd className="text-right tabular-nums">{row.uptime ?? <NotReported label="—" />}</dd>
              </dl>
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Loading skeleton matching the table/card layout. */
export function ControllerListSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading controllers">
      <div className="hidden xl:block rounded-xl border border-border/50 bg-card/60 p-4 space-y-3">
        <div className="h-4 w-1/3 bg-muted/40 rounded animate-pulse" />
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-10 bg-muted/30 rounded-lg animate-pulse" />
        ))}
      </div>
      <div className="xl:hidden grid grid-cols-1 md:grid-cols-2 gap-3">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-44 bg-card/50 rounded-xl border border-border/30 animate-pulse" />
        ))}
      </div>
    </div>
  );
}

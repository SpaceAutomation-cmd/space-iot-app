'use client';

/**
 * Command Center widgets: Device Activity trend, Online vs Offline breakdown, compact Live
 * Monitoring table and Device Locations.
 * Presentation only: data and permissions come from lib/commandCenter.ts and useCommandCenter.
 * No inline event-handler attributes (React props only), no HTML strings.
 */
import { memo, useMemo } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import {
  ArrowUpRight, ChevronRight, Loader2, MapPinOff, MapPinned,
} from 'lucide-react';
import { HEALTH_COLORS, buildMapAssets, type ControllerView, type GroundView } from '@/lib/assetOverview';
import type { HierarchyTree } from '@/lib/hierarchy';
import {
  TREND_SERIES, type LiveRow, type StatusBreakdown, type TrendSample,
} from '@/lib/commandCenter';
import { relativeTime } from '@/lib/dashboard';
import { Panel } from './KpiTile';
import { SEGMENT_CLASS } from './ModuleCard';

const chartLoading = () => <div className="h-full w-full rounded-xl bg-muted/40 animate-pulse" aria-hidden="true" />;
const ActivityTrendChart = dynamic(() => import('./CommandCenterCharts').then((m) => m.ActivityTrendChart), { ssr: false, loading: chartLoading });
const StatusDonut = dynamic(() => import('./CommandCenterCharts').then((m) => m.StatusDonut), { ssr: false, loading: chartLoading });
const AssetMap = dynamic(() => import('@/components/gis/AssetMap'), { ssr: false, loading: chartLoading });

// ─── Device activity trend ───────────────────────────────────────────────────

function ActivityTrendPanelImpl({ samples, loading }: { samples: TrendSample[]; loading: boolean }) {
  const last = samples[samples.length - 1];
  const since = samples[0] ? new Date(samples[0].t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : null;
  return (
    <Panel id="cc-trend" title="Device Activity"
      subtitle={since ? `Fleet counts sampled every minute since ${since} · this session` : 'Fleet counts sampled every minute while this page is open'}
      action={last && (
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-[11px]" aria-label="Current values">
          {TREND_SERIES.map((s) => (
            <li key={s.key} className="inline-flex items-center gap-1.5 text-muted-foreground">
              <span className="w-2.5 h-2.5 rounded-sm" style={{ background: s.color }} aria-hidden="true" />{s.label}
              <b className="font-semibold text-foreground tabular-nums">{last[s.key]}</b>
            </li>
          ))}
        </ul>
      )}>
      {samples.length >= 2 ? (
        <ActivityTrendChart samples={samples} />
      ) : (
        <div className="h-56 sm:h-64 grid place-items-center rounded-xl border border-dashed border-border/70 text-center px-6">
          <div>
            {loading ? <Loader2 className="w-5 h-5 mx-auto animate-spin text-muted-foreground" aria-hidden="true" /> : null}
            <p className="text-sm text-muted-foreground mt-2">
              {loading ? 'Waiting for the first fleet counts…' : last ? 'Collecting: the trend appears after the next minute’s sample.' : 'Nothing to chart: no module has assets yet.'}
            </p>
          </div>
        </div>
      )}
    </Panel>
  );
}
export const ActivityTrendPanel = memo(ActivityTrendPanelImpl);

// ─── Online vs offline ───────────────────────────────────────────────────────

function StatusBreakdownPanelImpl({ breakdown, loading }: { breakdown: StatusBreakdown; loading: boolean }) {
  return (
    <Panel id="cc-breakdown" title="Online vs Offline" subtitle={breakdown.total ? `${breakdown.total} assets across ${breakdown.modules.length} module${breakdown.modules.length === 1 ? '' : 's'}` : undefined}>
      {breakdown.total === 0 ? (
        <p className="h-44 grid place-items-center text-sm text-muted-foreground text-center">
          {loading ? 'Loading…' : 'No assets registered in your modules yet.'}
        </p>
      ) : (
        <div className="flex flex-col sm:flex-row lg:flex-col xl:flex-row items-center gap-5">
          <StatusDonut breakdown={breakdown} />
          <ul className="w-full space-y-2 text-xs">
            {breakdown.slices.map((s) => (
              <li key={s.key} className="flex items-center gap-2">
                <span className={`w-2.5 h-2.5 rounded-sm ${SEGMENT_CLASS[s.key]}`} aria-hidden="true" />
                <span className="flex-1 text-muted-foreground">{s.label}</span>
                <span className="font-semibold tabular-nums text-foreground">{s.count}</span>
                <span className="w-10 text-right tabular-nums text-muted-foreground">{Math.round((s.count / breakdown.total) * 100)}%</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {breakdown.modules.length > 1 && (
        <ul className="mt-4 pt-4 border-t border-border/60 space-y-2">
          {breakdown.modules.map((m) => (
            <li key={m.key} className="text-xs">
              <div className="flex justify-between gap-2"><span className="text-muted-foreground truncate">{m.title}</span><span className="tabular-nums font-medium text-foreground">{m.online} / {m.total}</span></div>
              <div className="mt-1 h-1.5 rounded-full bg-muted/70 overflow-hidden" aria-hidden="true">
                <div className="h-full rounded-full bg-emerald-500" style={{ width: `${m.total ? (m.online / m.total) * 100 : 0}%` }} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
export const StatusBreakdownPanel = memo(StatusBreakdownPanelImpl);

// ─── Live monitoring ─────────────────────────────────────────────────────────

const STATUS_PILL: Record<LiveRow['health'], string> = {
  online: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-emerald-500/30',
  alarm: 'bg-red-500/10 text-red-700 dark:text-red-300 ring-red-500/30',
  stale: 'bg-amber-500/10 text-amber-800 dark:text-amber-300 ring-amber-500/30',
  offline: 'bg-slate-500/10 text-slate-700 dark:text-slate-300 ring-slate-500/30',
  nodata: 'bg-muted text-muted-foreground ring-border',
};

function LiveMonitoringPanelImpl({ rows, total, now, loading }: { rows: LiveRow[]; total: number; now: number; loading: boolean }) {
  return (
    <Panel id="cc-live" title="Live Monitoring" subtitle={total ? `Needs-attention first · ${rows.length} of ${total} assets` : 'Controllers, Groundwater sites and valve manifolds'}>
      {rows.length === 0 ? (
        <p className="py-8 text-sm text-muted-foreground text-center">{loading ? 'Loading assets…' : 'No monitored assets yet.'}</p>
      ) : (
        <div className="-mx-4 sm:-mx-5 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wider text-muted-foreground border-b border-border/60">
                <th scope="col" className="font-semibold px-4 sm:px-5 py-2">Asset</th>
                <th scope="col" className="font-semibold px-3 py-2">Status</th>
                <th scope="col" className="font-semibold px-3 py-2 hidden md:table-cell">Reading</th>
                <th scope="col" className="font-semibold px-3 py-2 hidden sm:table-cell">Last report</th>
                <th scope="col" className="px-4 sm:px-5 py-2"><span className="sr-only">Open</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {rows.map((r) => (
                <tr key={r.key} className="hover:bg-muted/30 transition-colors">
                  <td className="px-4 sm:px-5 py-2.5 max-w-[14rem]">
                    <p className="font-medium text-foreground truncate">{r.name}</p>
                    <p className="text-[11px] text-muted-foreground truncate">{r.kindLabel}{r.context ? ` · ${r.context}` : ''}</p>
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset ${STATUS_PILL[r.health]}`}>
                      <span className="w-1.5 h-1.5 rounded-full" style={{ background: HEALTH_COLORS[r.health] }} aria-hidden="true" />{r.status}
                    </span>
                  </td>
                  <td className="px-3 py-2.5 hidden md:table-cell text-xs tabular-nums text-foreground/90 whitespace-nowrap">{r.metric ?? <span className="text-muted-foreground">—</span>}</td>
                  <td className="px-3 py-2.5 hidden sm:table-cell text-xs text-muted-foreground whitespace-nowrap">
                    {r.lastAt ? <time dateTime={r.lastAt} title={new Date(r.lastAt).toLocaleString()}>{relativeTime(r.lastAt, now)}</time> : r.kind === 'manifold' ? '—' : 'Never'}
                  </td>
                  <td className="px-4 sm:px-5 py-2.5 text-right">
                    <Link href={r.href} aria-label={`Open ${r.name}`} className="inline-grid place-items-center w-7 h-7 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      <ChevronRight className="w-4 h-4" aria-hidden="true" />
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
export const LiveMonitoringPanel = memo(LiveMonitoringPanelImpl);

// ─── Device locations ────────────────────────────────────────────────────────

function DeviceLocationsPanelImpl({ tree, controllers, grounds, canOpenMap, loading }: {
  tree: HierarchyTree | null; controllers: ControllerView[]; grounds: GroundView[]; canOpenMap: boolean; loading: boolean;
}) {
  const assets = useMemo(() => buildMapAssets(tree, controllers, grounds), [tree, controllers, grounds]);
  const mapped = useMemo(() => assets.filter((a) => a.position), [assets]);
  const unmapped = assets.length - mapped.length;
  return (
    <Panel id="cc-locations" title="Device Locations"
      subtitle={assets.length ? `${mapped.length} on the map${unmapped ? ` · ${unmapped} without GPS` : ''}` : 'Geo-tagged controller sites and wells'}
      action={canOpenMap && (
        <Link href="/command-area-map" className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-brand-700 dark:text-brand-300 hover:bg-brand-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          Full map <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
        </Link>
      )}>
      {mapped.length > 0 ? (
        <div className="h-64 rounded-xl overflow-hidden ring-1 ring-border/60 isolate">
          <AssetMap assets={mapped} focusKey={null} focusNonce={0} />
        </div>
      ) : (
        <div className="h-64 grid place-items-center rounded-xl border border-dashed border-border/70 text-center px-6">
          <div>
            {loading ? <Loader2 className="w-5 h-5 mx-auto animate-spin text-muted-foreground" aria-hidden="true" />
              : assets.length ? <MapPinOff className="w-6 h-6 mx-auto text-muted-foreground" aria-hidden="true" />
                : <MapPinned className="w-6 h-6 mx-auto text-muted-foreground" aria-hidden="true" />}
            <p className="text-sm text-muted-foreground mt-2">
              {loading ? 'Loading locations…' : assets.length ? `None of your ${assets.length} assets has GPS coordinates yet.` : 'No controller sites or wells yet.'}
            </p>
            {!loading && assets.length > 0 && canOpenMap && (
              <Link href="/command-area-map" className="mt-2 inline-block text-xs font-medium text-brand-700 dark:text-brand-300 hover:underline">See which ones need coordinates</Link>
            )}
          </div>
        </div>
      )}
    </Panel>
  );
}
export const DeviceLocationsPanel = memo(DeviceLocationsPanelImpl);

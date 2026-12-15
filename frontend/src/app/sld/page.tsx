'use client';

/**
 * Live SLD / Process Mimic: Project / Plant header buses → site nodes → the 4G controllers and
 * Groundwater wells at each site, coloured by live communication health, for the selected
 * Project → Plant → Site scope (shared hierarchy filter). Read-only: controls stay on
 * /scada/controllers/<id> (role-gated, interlocked).
 *
 * Live: 4G controller rooms via ControllerLiveBridge (REST fallback only while live rooms cannot
 * cover every controller), Groundwater sites via the read-only ground overview socket.
 * Access: the SCADA page (RoleGuard) and, per data source, the 4G Controllers / Ground Monitoring
 * modules; the backend scopes every list to the caller.
 */
import { useMemo } from 'react';
import dynamic from 'next/dynamic';
import { AlertTriangle, Loader2, RefreshCw, Workflow } from 'lucide-react';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { HierarchyScopeFilter } from '@/components/hierarchy/HierarchyScopeFilter';
import { SldCanvas } from '@/components/sld/SldCanvas';
import { useAssetOverview } from '@/hooks/useAssetOverview';
import { HEALTH_COLORS, HEALTH_LABELS, buildSldTopology } from '@/lib/assetOverview';

const ControllerLiveBridge = dynamic(
  () => import('@/components/dashboard/ControllerLiveBridge').then((m) => m.ControllerLiveBridge),
  { ssr: false },
);

function SldView() {
  const o = useAssetOverview();
  const topology = useMemo(() => buildSldTopology(o.tree, o.scope, o.controllers, o.grounds), [o.tree, o.scope, o.controllers, o.grounds]);

  if (!o.canControllers && !o.canGround) {
    return (
      <div className="px-4 py-10 text-center text-sm text-muted-foreground">
        The Process Mimic needs the 4G Controllers or Ground Monitoring module. Ask an administrator for access.
      </div>
    );
  }

  const c = topology.counts;
  return (
    <div className="flex flex-col gap-3 px-4 py-4 md:py-5">
      {o.canControllers && <ControllerLiveBridge />}
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-xl font-bold text-foreground sm:text-2xl">
            <Workflow className="h-5 w-5 text-brand-600 dark:text-brand-400" aria-hidden="true" /> Process Mimic (SLD)
          </h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {topology.title} · {c.controllers} controller{c.controllers === 1 ? '' : 's'} · {c.wells} well{c.wells === 1 ? '' : 's'}. Read-only; open a controller to operate it.
          </p>
        </div>
        <HierarchyScopeFilter />
      </header>

      {o.errors.length > 0 && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300">
          <span className="flex items-center gap-2"><AlertTriangle className="h-4 w-4" aria-hidden="true" />{o.errors.join(' · ')}</span>
          <button type="button" onClick={o.retry} className="inline-flex items-center gap-1 text-xs font-semibold underline underline-offset-2">
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Retry
          </button>
        </div>
      )}

      <section aria-label="Legend and status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/50 bg-card/80 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-3" aria-label="Legend">
          {(['online', 'stale', 'alarm', 'offline'] as const).map((h) => (
            <span key={h} className="inline-flex items-center gap-1.5 text-muted-foreground">
              <span className="h-2.5 w-5 rounded-full" style={{ background: HEALTH_COLORS[h] }} aria-hidden="true" />{HEALTH_LABELS[h]}
            </span>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3 text-muted-foreground" role="status">
          <span><b className="text-emerald-600 dark:text-emerald-400">{c.online}</b> live</span>
          <span><b className="text-amber-600 dark:text-amber-400">{c.stale}</b> stale</span>
          <span><b className="text-red-600 dark:text-red-400">{c.alarm}</b> alarm / fault</span>
          <span><b>{c.offline}</b> offline / no data</span>
          <span>{o.lastUpdate ? `Latest data ${new Date(o.lastUpdate).toLocaleString()}` : 'No live data received yet'}</span>
        </div>
      </section>

      {o.loading && topology.empty ? (
        <p className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground" role="status">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading the schematic…
        </p>
      ) : topology.empty && !topology.buses.length ? (
        <div className="rounded-2xl border border-dashed border-border/60 px-4 py-16 text-center text-sm text-muted-foreground">
          No 4G controllers or Groundwater sites in this scope.
          {o.scope.projectId || o.scope.plantId || o.scope.siteId ? ' Clear the filter or choose another project, plant or site.' : ' Register controllers or Groundwater sites to build the schematic.'}
        </div>
      ) : (
        <SldCanvas topology={topology} />
      )}
    </div>
  );
}

export default function SldPage() {
  return (
    <MainLayout>
      <RoleGuard permission="scada" showDenied>
        <SldView />
      </RoleGuard>
    </MainLayout>
  );
}

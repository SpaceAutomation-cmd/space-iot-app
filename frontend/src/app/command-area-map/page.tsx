'use client';

/**
 * GIS Command Area Map: geo-tagged 4G controller sites (hierarchy Site.coordinates) and Groundwater
 * wells (GroundSite.coordinates) on OpenStreetMap, filtered by Project → Plant → Site, asset type and
 * status, with live colours (4G controller rooms via ControllerLiveBridge, Groundwater sites via the
 * read-only ground overview socket). Assets without GPS are listed, never placed at a guessed point.
 *
 * Access: the SCADA page (RoleGuard) and, per data source, the 4G Controllers / Ground Monitoring
 * modules. The backend scopes every list to the caller (own controllers, own Groundwater sites).
 */
import { useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { AlertTriangle, Cpu, Droplets, Loader2, MapPinOff, MapPinned, RefreshCw, Wifi, WifiOff } from 'lucide-react';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { HierarchyScopeFilter } from '@/components/hierarchy/HierarchyScopeFilter';
import { useAssetOverview } from '@/hooks/useAssetOverview';
import {
  AssetKindFilter, HEALTH_COLORS, HEALTH_LABELS, MapAsset, StatusFilter, buildMapAssets, filterAssets, mapKpis,
} from '@/lib/assetOverview';

const AssetMap = dynamic(() => import('@/components/gis/AssetMap'), {
  ssr: false,
  loading: () => <div className="flex h-full items-center justify-center text-sm text-muted-foreground">Loading map…</div>,
});
const ControllerLiveBridge = dynamic(
  () => import('@/components/dashboard/ControllerLiveBridge').then((m) => m.ControllerLiveBridge),
  { ssr: false },
);

const KIND_OPTIONS: Array<{ value: AssetKindFilter; label: string }> = [
  { value: 'all', label: 'All' }, { value: 'controllers', label: '4G Controllers' }, { value: 'ground', label: 'Groundwater Sites' },
];
const STATUS_OPTIONS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: 'All' }, { value: 'online', label: 'Online' }, { value: 'alarm', label: 'Alarm' }, { value: 'offline', label: 'Offline' },
];

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<{ value: T; label: string }>; onChange: (v: T) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-lg border border-border/60 bg-background p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={`h-7 rounded-md px-2.5 text-xs font-medium transition-colors ${value === o.value ? 'bg-brand-600 text-white' : 'text-muted-foreground hover:text-foreground'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Kpi({ label, value, tone }: { label: string; value: number; tone: string }) {
  return (
    <div className="rounded-xl border border-border/50 bg-card/80 px-3 py-2">
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className={`text-xl font-bold tabular-nums ${tone}`}>{value}</p>
    </div>
  );
}

function AssetRow({ a, onFocus }: { a: MapAsset; onFocus?: () => void }) {
  const Icon = a.kind === 'ground' ? Droplets : Cpu;
  const body = (
    <>
      <span className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: HEALTH_COLORS[a.health] }} aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">{a.name}</span>
        </span>
        <span className="block truncate text-xs text-muted-foreground">{a.hierarchy}</span>
        <span className="block text-[11px] text-muted-foreground">
          {HEALTH_LABELS[a.health]}{a.activeAlarms ? ` · ${a.activeAlarms} alarm${a.activeAlarms === 1 ? '' : 's'}` : ''}
        </span>
      </span>
    </>
  );
  if (onFocus) {
    return (
      <li>
        <button type="button" onClick={onFocus} className="flex w-full items-start gap-2 rounded-lg px-2 py-2 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {body}
        </button>
      </li>
    );
  }
  return (
    <li className="flex items-start gap-2 rounded-lg px-2 py-2">
      {body}
      <span className="sr-only">{a.unmappedReason}</span>
    </li>
  );
}

function CommandAreaMapView() {
  const o = useAssetOverview();
  const [kind, setKind] = useState<AssetKindFilter>('all');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [focus, setFocus] = useState<{ key: string | null; nonce: number }>({ key: null, nonce: 0 });

  const assets = useMemo(() => buildMapAssets(o.tree, o.controllers, o.grounds), [o.tree, o.controllers, o.grounds]);
  const filtered = useMemo(() => filterAssets(assets, kind, status), [assets, kind, status]);
  const kpis = useMemo(() => mapKpis(filtered), [filtered]);
  const mapped = useMemo(() => filtered.filter((a) => a.position), [filtered]);
  const unmapped = useMemo(() => filtered.filter((a) => !a.position), [filtered]);

  if (!o.canControllers && !o.canGround) {
    return (
      <div className="px-4 py-10 text-center text-sm text-muted-foreground">
        The Command Area Map needs the 4G Controllers or Ground Monitoring module. Ask an administrator for access.
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 px-4 py-4 md:py-5">
      {o.canControllers && <ControllerLiveBridge />}
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-xl font-bold text-foreground sm:text-2xl">
            <MapPinned className="h-5 w-5 text-brand-600 dark:text-brand-400" aria-hidden="true" /> Command Area Map
          </h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Geo-tagged 4G controller sites and Groundwater wells with live status.
            {o.lastUpdate ? ` Updated ${new Date(o.lastUpdate).toLocaleTimeString()}.` : ' No live data received yet.'}
          </p>
        </div>
        {o.canGround && (
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
            {o.groundLinked ? <Wifi className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" /> : <WifiOff className="h-3.5 w-3.5" aria-hidden="true" />}
            Groundwater live link {o.groundLinked ? 'connected' : 'disconnected'}
          </span>
        )}
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <HierarchyScopeFilter />
        <Segmented label="Asset type" value={kind} options={KIND_OPTIONS} onChange={setKind} />
        <Segmented label="Status" value={status} options={STATUS_OPTIONS} onChange={setStatus} />
      </div>

      {o.errors.length > 0 && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300">
          <span className="flex items-center gap-2"><AlertTriangle className="h-4 w-4" aria-hidden="true" />{o.errors.join(' · ')}</span>
          <button type="button" onClick={o.retry} className="inline-flex items-center gap-1 text-xs font-semibold underline underline-offset-2">
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Retry
          </button>
        </div>
      )}

      <section aria-label="Map summary" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
        <Kpi label="Mapped sites" value={kpis.mapped} tone="text-foreground" />
        <Kpi label="Online" value={kpis.online} tone="text-emerald-600 dark:text-emerald-400" />
        <Kpi label="Active alarms" value={kpis.activeAlarms} tone={kpis.activeAlarms ? 'text-red-600 dark:text-red-400' : 'text-foreground'} />
        <Kpi label="Offline / stale" value={kpis.offline} tone="text-slate-600 dark:text-slate-300" />
        <Kpi label="No GPS" value={kpis.unmapped} tone={kpis.unmapped ? 'text-amber-600 dark:text-amber-400' : 'text-foreground'} />
      </section>

      <div className="grid min-h-0 gap-3 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="relative h-[60vh] min-h-[22rem] overflow-hidden rounded-2xl border border-border/50 bg-muted/20">
          <AssetMap assets={mapped} focusKey={focus.key} focusNonce={focus.nonce} />
          {o.loading && (
            <div className="pointer-events-none absolute left-3 top-3 z-[500] inline-flex items-center gap-1.5 rounded-lg bg-card/90 px-2 py-1 text-xs shadow" role="status">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Loading assets…
            </div>
          )}
          {!o.loading && mapped.length === 0 && (
            <div className="pointer-events-none absolute inset-x-3 bottom-3 z-[500] rounded-lg bg-card/95 px-3 py-2 text-center text-xs text-muted-foreground shadow" role="status">
              {filtered.length ? 'No asset in this view has GPS coordinates configured.' : 'No assets match these filters.'}
            </div>
          )}
        </div>

        <aside className="flex max-h-[60vh] min-h-0 flex-col gap-3 overflow-y-auto rounded-2xl border border-border/50 bg-card/80 p-3">
          <section aria-labelledby="map-assets-title">
            <h2 id="map-assets-title" className="px-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">On the map ({mapped.length})</h2>
            {mapped.length ? (
              <ul className="mt-1">
                {mapped.map((a) => <AssetRow key={a.key} a={a} onFocus={() => setFocus((f) => ({ key: a.key, nonce: f.nonce + 1 }))} />)}
              </ul>
            ) : <p className="px-2 py-2 text-xs text-muted-foreground">Nothing to plot.</p>}
          </section>
          <section aria-labelledby="map-unmapped-title" className="border-t border-border/50 pt-2">
            <h2 id="map-unmapped-title" className="flex items-center gap-1.5 px-2 text-xs font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
              <MapPinOff className="h-3.5 w-3.5" aria-hidden="true" /> Not on the map ({unmapped.length})
            </h2>
            {unmapped.length ? (
              <ul className="mt-1 space-y-1">
                {unmapped.map((a) => (
                  <li key={a.key} className="rounded-lg px-2 py-1.5">
                    <p className="truncate text-sm font-medium text-foreground">{a.name}</p>
                    <p className="text-xs text-muted-foreground">{a.unmappedReason}</p>
                    <Link href={a.editHref} className="text-xs font-semibold text-brand-600 underline underline-offset-2 dark:text-brand-400">{a.editLabel}</Link>
                  </li>
                ))}
              </ul>
            ) : <p className="px-2 py-2 text-xs text-muted-foreground">Every asset in this view has GPS coordinates.</p>}
          </section>
        </aside>
      </div>

      <p className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground" aria-label="Legend">
        {(['online', 'alarm', 'stale', 'offline', 'nodata'] as const).map((h) => (
          <span key={h} className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full" style={{ background: HEALTH_COLORS[h] }} aria-hidden="true" />{HEALTH_LABELS[h]}
          </span>
        ))}
        <span>· Square “4G” = controller site · Circle “W” = Groundwater well</span>
      </p>
    </div>
  );
}

export default function CommandAreaMapPage() {
  return (
    <MainLayout>
      <RoleGuard permission="scada" showDenied>
        <CommandAreaMapView />
      </RoleGuard>
    </MainLayout>
  );
}

'use client';

/**
 * SpaceIoT Command Center: everything active across the platform at a glance.
 *
 * Status banner (explainable platform health + broker / live-link chips) → headline KPIs → one card
 * per module the user may see (Groundwater, 4G Controllers, Valve Manifolds, Legacy Devices,
 * Network Devices, LoRaWAN / TTN) → what needs attention, controller alarms, recent activity
 * (controller events and command ACKs, Groundwater transitions), tickets and quick access.
 *
 * Role-aware by construction: useCommandCenter loads a source only with its page / module, and a
 * module without permission is neither loaded nor rendered. Real data only (lib/commandCenter.ts):
 * unknown is "—", nothing registered is an empty state, never a zero or a "healthy" claim.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import {
  Activity, BarChart3, BellRing, Boxes, Cpu, Droplets, FileText, Gauge, Map as MapIcon, Network, Radio, RefreshCw, Ticket, WifiOff, Workflow,
} from 'lucide-react';
import type { AppDispatch, RootState } from '@/store/store';
import { fetchControllerAlarms } from '@/store/slices/controllerSlice';
import { useCommandCenter } from '@/hooks/useCommandCenter';
import { canAcknowledgeAlarms } from '@/lib/controllerAlarms';
import { isScoped, scopeLabel } from '@/lib/hierarchy';
import type { AssetHealth } from '@/lib/assetOverview';
import type { ActivityItem } from '@/lib/dashboard';
import {
  assessPlatform, attentionItems, controllerSummary, groundActivity, groundSummary, groundTransitions, legacySummary,
  lorawanSummary, manifoldSummary, networkSummary, platformTotals, serviceStatuses, type ModuleKey, type ModuleSummary,
} from '@/lib/commandCenter';
import { ControllerAlarmsPanel } from '@/components/controllers/ControllerAlarmsPanel';
import { HierarchyScopeFilter } from '@/components/hierarchy/HierarchyScopeFilter';
import { KpiTile } from './KpiTile';
import { ModuleCard } from './ModuleCard';
import { AttentionPanel, StatusBanner } from './CommandCenterPanels';
import { ActivityFeed } from './ActivityFeed';
import { QuickAccessPanel, TicketsPanel, type QuickLink } from './DashboardPanels';

const MODULE_ICONS: Record<ModuleKey, typeof Cpu> = {
  ground: Droplets, controllers: Cpu, manifolds: Workflow, legacy: Boxes, network: Network, lorawan: Radio,
};
const ACTIVITY_MAX = 30;

/** Wall clock for relative times, ticking slowly (the live data has its own 1 s clock). */
function useWallClock(ms = 15_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(id); }, [ms]);
  return now;
}

export function CommandCenter() {
  const cc = useCommandCenter();
  const { overview, access } = cc;
  const dispatch = useDispatch<AppDispatch>();
  const user = useSelector((s: RootState) => s.auth.user);
  const now = useWallClock();
  const scoped = isScoped(overview.scope);

  // ── Controller alarms, filtered by the hierarchy scope like the controllers themselves ──
  const allowed = useMemo(() => new Set(overview.controllers.map((c) => c.id)), [overview.controllers]);
  const scopedAlarms = useMemo(
    () => (scoped ? overview.alarms.items.filter((a) => allowed.has(a.deviceId)) : overview.alarms.items),
    [overview.alarms.items, allowed, scoped],
  );
  const unacked = scopedAlarms.filter((a) => !a.acknowledged);
  const criticalAlarms = unacked.filter((a) => a.severity === 'CRITICAL').length;
  const alarmsKnown = access.canControllers && overview.alarms.loaded && !overview.alarms.error;

  // ── Live link: "Reconnecting" only after it has been up once (no false alarm on first paint) ──
  const everLinked = useRef(false);
  if (overview.groundLinked) everLinked.current = true;

  const services = useMemo(() => serviceStatuses({
    controllerBroker: access.canControllers && overview.controllersLoaded && overview.entryCount > 0 ? overview.brokerConnected : null,
    groundBroker: access.canGround ? overview.groundBroker : null,
    liveLink: access.canGround && everLinked.current ? overview.groundLinked : null,
  }), [access.canControllers, access.canGround, overview.controllersLoaded, overview.entryCount, overview.brokerConnected, overview.groundBroker, overview.groundLinked]);

  // ── One summary per permitted module (fixed order) ──
  const modules: ModuleSummary[] = useMemo(() => {
    const out: ModuleSummary[] = [];
    if (access.canGround) {
      out.push(groundSummary({
        sites: overview.groundLoaded ? overview.grounds : null, broker: overview.groundBroker,
        loading: !overview.groundLoaded && !overview.groundError, error: overview.groundError,
      }));
    }
    if (access.canControllers) {
      out.push(controllerSummary({
        controllers: overview.controllersLoaded && !overview.controllerError ? overview.controllers : null,
        loading: !overview.controllersLoaded && !overview.controllerError, error: overview.controllerError,
        unackedAlarms: alarmsKnown ? unacked.length : null, criticalAlarms: alarmsKnown ? criticalAlarms : null,
        brokerConnected: overview.entryCount > 0 ? overview.brokerConnected : null,
      }));
    }
    if (access.canScada) out.push(manifoldSummary({ manifolds: cc.manifolds.list, capped: cc.manifolds.capped, loading: cc.manifolds.loading, error: cc.manifolds.error }));
    if (access.canLegacy) out.push(legacySummary({ devices: cc.legacy.list, loading: cc.legacy.loading, error: cc.legacy.error }));
    if (access.canNetwork) out.push(networkSummary({ devices: cc.network.list, protocols: access.networkProtocols, loading: cc.network.loading, error: cc.network.error }));
    if (access.canTtn) {
      out.push(lorawanSummary({
        apps: cc.ttn.apps, stats: cc.ttn.stats, statsOf: cc.ttn.statsOf, capped: cc.ttn.capped,
        loading: cc.ttn.apps === null && !cc.ttn.error, error: cc.ttn.error,
      }));
    }
    return out;
  }, [access, overview, alarmsKnown, unacked.length, criticalAlarms, cc.manifolds, cc.legacy, cc.network, cc.ttn]);

  const health = useMemo(() => assessPlatform(modules, services), [modules, services]);
  const totals = useMemo(() => platformTotals(modules), [modules]);
  const attention = useMemo(() => attentionItems({
    controllers: access.canControllers ? overview.controllers : null,
    unackedAlarms: alarmsKnown ? unacked.length : null, criticalAlarms: alarmsKnown ? criticalAlarms : null,
    grounds: access.canGround ? overview.grounds : null,
    manifolds: cc.manifolds.list, modules, services,
  }), [access.canControllers, access.canGround, overview.controllers, overview.grounds, alarmsKnown, unacked.length, criticalAlarms, cc.manifolds.list, modules, services]);

  // ── Groundwater transitions → activity (baseline first, then real changes only) ──
  const groundPrev = useRef(new Map<string, AssetHealth>());
  const [groundEvents, setGroundEvents] = useState<ActivityItem[]>([]);
  const groundHealthKey = overview.grounds.map((g) => `${g.key}=${g.health}`).join('|');
  useEffect(() => {
    if (!access.canGround || !overview.groundLoaded) return;
    const { events, next } = groundTransitions(groundPrev.current, overview.grounds, new Date().toISOString());
    groundPrev.current = next;
    if (events.length) setGroundEvents((list) => [...events.map(groundActivity), ...list].slice(0, ACTIVITY_MAX));
    // Runs when a site's health changes, not on every clock tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [access.canGround, overview.groundLoaded, groundHealthKey]);

  const controllerActivity = useMemo(
    () => (scoped ? cc.activity.items.filter((a) => allowed.has(a.deviceId)) : cc.activity.items),
    [cc.activity.items, allowed, scoped],
  );
  const feed = useMemo(
    () => [...(access.canControllers ? controllerActivity : []), ...groundEvents]
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, ACTIVITY_MAX),
    [access.canControllers, controllerActivity, groundEvents],
  );
  const names = useMemo(() => new Map(overview.controllers.map((c) => [c.id, c.name])), [overview.controllers]);

  const { hasPermission } = access;
  const quickLinks: QuickLink[] = useMemo(() => [
    ...(access.canGround ? [{ href: '/scada/ground-monitoring', icon: Droplets, label: 'Ground Monitoring', desc: 'Live wells, calibration & events' }] : []),
    ...(access.canControllers ? [{ href: '/scada/controllers', icon: Cpu, label: '4G Controllers', desc: 'I/O, commands & alarms' }] : []),
    ...[
      { href: '/scada', icon: Activity, label: 'SCADA Control', desc: 'Valve control & monitoring', perm: 'scada' },
      { href: '/devices', icon: Radio, label: 'Network Devices', desc: 'Manage IoT fleet', perm: 'devices' },
      { href: '/oms', icon: MapIcon, label: 'Operations', desc: 'Assets & alarms', perm: 'oms' },
      { href: '/reports', icon: BarChart3, label: 'Reports', desc: 'Analytics & exports', perm: 'reports' },
      { href: '/tickets', icon: Ticket, label: 'Tickets', desc: 'Issue tracker', perm: 'tickets' },
      { href: '/documents', icon: FileText, label: 'Documents', desc: 'File management', perm: 'documents' },
    ].filter((a) => hasPermission(a.perm as Parameters<typeof hasPermission>[0])).map(({ perm: _perm, ...l }) => l),
  ], [access.canGround, access.canControllers, hasPermission]);

  const settled = modules.some((m) => m.state !== 'loading');
  const pct = totals.total ? Math.round(((totals.online ?? 0) / totals.total) * 100) : null;
  const live = (access.canGround && overview.groundLinked) || (access.canControllers && overview.controllersLoaded);
  const firstName = user?.name?.split(' ')[0];

  return (
    <div className="max-w-[1440px] mx-auto px-3 sm:px-6 py-5 sm:py-6 space-y-5">
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-brand-700 dark:text-brand-300">SpaceIoT</p>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight font-display text-foreground">Command Center</h1>
          <p className="text-xs sm:text-sm text-muted-foreground mt-1">
            {firstName ? `Welcome, ${firstName} · ` : ''}
            {new Date(now).toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:gap-3">
          {live && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 ring-1 ring-inset ring-emerald-500/30">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" aria-hidden="true" />LIVE
            </span>
          )}
          <span className="text-xs text-muted-foreground" aria-live="polite">
            {cc.lastRefreshed ? `Updated ${cc.lastRefreshed.toLocaleTimeString()}` : 'Loading…'}
          </span>
          <button type="button" onClick={() => void cc.refresh()} disabled={cc.refreshing}
            className="inline-flex items-center gap-1.5 h-9 px-3 text-xs font-semibold rounded-lg border border-border/70 bg-card hover:bg-muted/60 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Refresh Command Center data">
            <RefreshCw className={`w-3.5 h-3.5 ${cc.refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>
      </header>

      {access.canControllers && (
        <div className="flex flex-wrap items-center gap-2">
          <HierarchyScopeFilter />
          {scoped && (
            <span className="text-xs text-muted-foreground">
              {scopeLabel(overview.scope, overview.tree) ?? 'Filtered'}: Groundwater, 4G controllers, their alarms and activity are filtered; other modules are not.
            </span>
          )}
        </div>
      )}

      <StatusBanner health={health} services={services} />

      <section aria-label="Key indicators" className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiTile label="Assets reporting" icon={Gauge} tone={pct === null ? 'neutral' : pct === 100 ? 'success' : pct >= 80 ? 'warning' : 'danger'}
          loading={!settled && modules.length > 0} value={totals.online}
          sub={totals.total === null ? undefined : `of ${totals.total} registered${pct === null ? '' : ` · ${pct}%`}`} />
        <KpiTile label="Active alarms & faults" icon={BellRing} tone={totals.alarms ? (criticalAlarms ? 'danger' : 'warning') : 'neutral'}
          loading={!settled && modules.length > 0} value={totals.alarms} href={access.canControllers ? '#dash-controller-alarms' : undefined}
          sub={totals.alarms === null ? undefined : totals.alarms ? (criticalAlarms ? `${criticalAlarms} critical controller alarm${criticalAlarms === 1 ? '' : 's'}` : 'Across your modules') : 'None open'} />
        <KpiTile label="Not reporting" icon={WifiOff} tone={totals.down ? 'warning' : 'neutral'}
          loading={!settled && modules.length > 0} value={totals.down}
          sub={totals.down === null ? undefined : totals.down ? 'Offline, delayed or never reported' : 'Every asset is reporting'} />
        {access.canTickets ? (
          <KpiTile label="Open tickets" icon={Ticket} href="/tickets" loading={cc.tickets.loading}
            tone={cc.tickets.urgent ? 'danger' : 'neutral'} value={cc.tickets.error ? null : cc.tickets.open}
            sub={cc.tickets.urgent === null ? undefined : cc.tickets.urgent ? `${cc.tickets.urgent} urgent` : 'None urgent'} />
        ) : (
          <KpiTile label="Modules" icon={Boxes} tone="info" value={modules.length}
            sub={modules.length ? modules.map((m) => m.title.split(' ')[0]).join(' · ') : 'None enabled'} />
        )}
      </section>

      <section aria-labelledby="cc-modules" className="space-y-3">
        <h2 id="cc-modules" className="text-sm font-semibold text-foreground">Modules</h2>
        {modules.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-border/70 bg-card p-6 text-sm text-muted-foreground text-center">
            No monitoring modules are enabled for your account. Ask an administrator to grant Ground Monitoring, 4G Controllers, SCADA or Devices access.
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3 sm:gap-4">
            {modules.map((m) => <ModuleCard key={m.key} m={m} icon={MODULE_ICONS[m.key]} now={now} />)}
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 space-y-4 min-w-0">
          {modules.length > 0 && <AttentionPanel items={attention.items} more={attention.more} now={now} loading={!settled} />}
          {access.canControllers && (
            <div id="dash-controller-alarms">
              <ControllerAlarmsPanel
                alarms={scopedAlarms}
                loading={overview.alarms.loading}
                error={overview.alarms.error?.message ?? null}
                canAcknowledge={canAcknowledgeAlarms(cc.role)}
                onRetry={() => { dispatch(fetchControllerAlarms()); }}
                showController
                maxDisplay={8}
              />
            </div>
          )}
        </div>
        <div className="space-y-4 min-w-0">
          {(access.canControllers || access.canGround) && (
            <ActivityFeed items={feed} names={names} loading={cc.activity.loading} error={access.canControllers ? cc.activity.error?.message ?? null : null}
              subtitle={[access.canControllers && 'Controller events & command ACKs', access.canGround && 'Groundwater transitions'].filter(Boolean).join(' · ') + ' · live'}
              empty={access.canControllers ? 'No activity yet.' : 'No Groundwater changes since this page opened.'} />
          )}
          {access.canTickets && <TicketsPanel tickets={cc.tickets.list} openCount={cc.tickets.open} loading={cc.tickets.loading} error={cc.tickets.error} />}
          <QuickAccessPanel links={quickLinks} />
        </div>
      </div>
    </div>
  );
}

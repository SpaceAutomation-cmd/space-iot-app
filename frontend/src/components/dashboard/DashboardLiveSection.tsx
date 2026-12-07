'use client';

/**
 * Dashboard 2.0 live section. Owns the 1 s monotonic clock so that only this subtree re-renders
 * as telemetry ages (the left/right slots are created by the page and are skipped by React when
 * unchanged). Link state uses the backend-provided telemetry age + local monotonic clock with
 * the backend thresholds — the same rules as the 4G Controllers page.
 */
import { useMemo, type ReactNode } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Activity, AlertTriangle, BellRing, Building2, Cpu, HeartPulse, Network, Ticket, WifiOff } from 'lucide-react';
import type { AppDispatch, RootState } from '@/store/store';
import { fetchControllerAlarms } from '@/store/slices/controllerSlice';
import { useRole } from '@/hooks/useRole';
import { canAcknowledgeAlarms } from '@/lib/controllerAlarms';
import { ControllerAlarmsPanel } from '@/components/controllers/ControllerAlarmsPanel';
import { HierarchyScopeFilter } from '@/components/hierarchy/HierarchyScopeFilter';
import { isScoped, matchesScope, scopeLabel } from '@/lib/hierarchy';
import { useMonotonicNow } from '@/hooks/useMonotonicNow';
import { currentAgeMs, formatSignal, linkStateFromAge } from '@/lib/controllerStatus';
import {
  assessHealth, percent, summarizeControllers, type HealthAssessment,
} from '@/lib/dashboard';
import { KpiTile, Panel, type KpiTone } from './KpiTile';
import { ControllerOverview, type OverviewRow } from './ControllerOverview';
import { ActivityFeed } from './ActivityFeed';

export interface DashboardInputs {
  /** SCADA overview page (valve alarm tile links to it). */
  scadaEnabled: boolean;
  /** 4G Controllers module: controller KPIs, overview, alarms and activity. */
  controllersEnabled: boolean;
  valveAlarms: number | null;          // unacknowledged valve alarms across loaded manifolds
  manifoldCount: number | null;
  manifoldsCapped: boolean;
  manifoldsLoading: boolean;
  openTickets: number | null | undefined; // undefined = no permission (tile hidden)
  urgentTickets: number | null;
  ticketsLoading: boolean;
  devicesOnline: number | null | undefined;
  devicesTotal: number | null;
  devicesLoading: boolean;
}

const HEALTH_TONE: Record<HealthAssessment['level'], KpiTone> = { healthy: 'success', degraded: 'warning', critical: 'danger', unknown: 'neutral' };

function HealthPanel({ health }: { health: HealthAssessment }) {
  const dot = health.level === 'healthy' ? 'bg-emerald-500' : health.level === 'degraded' ? 'bg-amber-500' : health.level === 'critical' ? 'bg-red-500' : 'bg-slate-400';
  return (
    <Panel id="dash-health" title="System Health" subtitle="Derived from live controller status, broker link, alarms and device status">
      <p className="flex items-center gap-2 text-sm font-semibold mb-2">
        <span className={`w-2 h-2 rounded-full ${dot}`} aria-hidden="true" />{health.label}
      </p>
      <ul className="space-y-1 text-xs text-muted-foreground list-disc pl-4">
        {health.reasons.map((r) => <li key={r}>{r}</li>)}
      </ul>
    </Panel>
  );
}

export function DashboardLiveSection({ inputs, leftSlot, rightSlot }: { inputs: DashboardInputs; leftSlot: ReactNode; rightSlot: ReactNode }) {
  const { entries, thresholds, loading, loaded, error, brokerConnected, activity, alarms } = useSelector((s: RootState) => s.controllers);
  const dispatch = useDispatch<AppDispatch>();
  const { role } = useRole();
  const nowMono = useMonotonicNow(1000);
  // Phase 2B: global Project → Plant → Site filter (shared with the 4G Controllers registry).
  const { scope, tree } = useSelector((s: RootState) => s.hierarchy);
  const scoped = isScoped(scope);
  const scada = inputs.controllersEnabled;

  const allRows: OverviewRow[] = useMemo(() => entries.map((e) => {
    const ageMs = currentAgeMs(e.ageAnchor, nowMono);
    const reg = e.device.controller?.registration;
    return {
      id: e.device._id,
      name: e.device.name,
      assetId: e.device.controller?.assetId ?? null,
      project: reg?.project || null,
      projectId: reg?.projectId ?? null,
      plantId: reg?.plantId ?? null,
      siteId: reg?.siteId ?? null,
      site: reg?.siteName || null,
      link: linkStateFromAge(ageMs, thresholds),
      ageMs,
      presenceState: e.live.presence.state,
      presence: e.live.presence,
      firmware: e.live.firmwareVersion ?? null,
      signal: formatSignal(e.signal),
    };
  }), [entries, nowMono, thresholds]);

  const rows = useMemo(() => (scoped ? allRows.filter((r) => matchesScope(r, scope)) : allRows), [allRows, scope, scoped]);
  const controllersReady = scada && loaded && !error;
  const summary = useMemo(() => (controllersReady ? summarizeControllers(rows) : null), [controllersReady, rows]);

  const health = useMemo(() => assessHealth({
    controllers: summary,
    brokerConnected: controllersReady && entries.length > 0 ? brokerConnected : null,
    valveAlarms: inputs.valveAlarms,
    devicesOnline: inputs.devicesOnline ?? null,
    devicesTotal: inputs.devicesTotal,
  }), [summary, controllersReady, entries.length, brokerConnected, inputs.valveAlarms, inputs.devicesOnline, inputs.devicesTotal]);

  const names = useMemo(() => new Map(entries.map((e) => [e.device._id, e.device.name])), [entries]);
  const allowed = useMemo(() => new Set(rows.map((r) => r.id)), [rows]);
  const feed = useMemo(() => (scoped ? activity.items.filter((a) => allowed.has(a.deviceId)) : activity.items), [activity.items, allowed, scoped]);

  const projectAlarms = useMemo(() => (scoped ? alarms.items.filter((a) => allowed.has(a.deviceId)) : alarms.items), [alarms.items, allowed, scoped]);
  const unackedAlarms = projectAlarms.filter((a) => !a.acknowledged);
  const criticalAlarms = unackedAlarms.filter((a) => a.severity === 'CRITICAL').length;

  const ctrlLoading = scada && loading && !loaded;
  const ctrlValue = (n: number | undefined) => (summary ? n ?? 0 : null);
  const pctOnline = summary ? percent(summary.online, summary.total) : null;
  const problems = summary ? summary.offline + summary.stale : null;

  return (
    <>
      {scada && (
        <div className="flex flex-wrap items-center gap-2">
          <HierarchyScopeFilter />
          {scoped && (
            <span className="text-xs text-muted-foreground">
              {scopeLabel(scope, tree) ?? 'Filtered'}: controller KPIs, overview, controller alarms and activity are filtered; valve alarms, tickets and devices are not.
            </span>
          )}
        </div>
      )}

      {error && scada && <p className="text-sm text-red-700 dark:text-red-400" role="alert">Controllers: {error.message}</p>}

      <section aria-label="Key indicators" className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3">
        {scada && (
          <>
            <KpiTile label="Sites" icon={Building2} loading={ctrlLoading} href="/scada/controllers" tone="info"
              value={ctrlValue(summary?.sites)} sub={summary ? `${summary.activeSites} with live telemetry` : undefined} />
            <KpiTile label="Controllers" icon={Cpu} loading={ctrlLoading} href="/scada/controllers"
              value={ctrlValue(summary?.total)} sub={summary ? (summary.awaiting ? `${summary.awaiting} awaiting first telemetry` : '4G I/O controllers') : undefined} />
            <KpiTile label="Online" icon={Activity} loading={ctrlLoading} href="/scada/controllers" tone="success"
              value={ctrlValue(summary?.online)} sub={summary ? (pctOnline === null ? 'No controllers' : `${pctOnline}% of controllers`) : undefined} />
            <KpiTile label="Stale / Offline" icon={WifiOff} loading={ctrlLoading} href="/scada/controllers"
              tone={problems ? (summary && summary.offline > 0 ? 'danger' : 'warning') : 'neutral'}
              value={problems} sub={summary ? `${summary.offline} offline · ${summary.stale} delayed` : undefined} />
          </>
        )}
        {scada && (
          <KpiTile label="Controller alarms" icon={BellRing} loading={alarms.loading && !alarms.loaded} href="#dash-controller-alarms"
            tone={criticalAlarms ? 'danger' : unackedAlarms.length ? 'warning' : 'neutral'}
            value={alarms.loaded ? unackedAlarms.length : null}
            sub={alarms.loaded ? `Not acknowledged · ${projectAlarms.length} open${criticalAlarms ? ` · ${criticalAlarms} critical` : ''}` : undefined} />
        )}
        <KpiTile label="Valve alarms" icon={AlertTriangle} loading={inputs.manifoldsLoading} href={inputs.scadaEnabled ? '/scada' : undefined}
          tone={inputs.valveAlarms ? 'warning' : 'neutral'} value={inputs.valveAlarms}
          sub={inputs.manifoldCount === null ? undefined : `Not acknowledged · ${inputs.manifoldCount}${inputs.manifoldsCapped ? '+' : ''} manifold${inputs.manifoldCount === 1 ? '' : 's'}`} />
        {inputs.devicesOnline !== undefined && (
          <KpiTile label="Network devices" icon={Network} loading={inputs.devicesLoading} href="/devices" tone="info"
            value={inputs.devicesOnline} sub={inputs.devicesTotal === null ? undefined : `online of ${inputs.devicesTotal} registered`} />
        )}
        {inputs.openTickets !== undefined && (
          <KpiTile label="Open tickets" icon={Ticket} loading={inputs.ticketsLoading} href="/tickets"
            tone={inputs.urgentTickets ? 'danger' : 'neutral'} value={inputs.openTickets}
            sub={inputs.urgentTickets === null ? undefined : inputs.urgentTickets ? `${inputs.urgentTickets} urgent` : 'None urgent'} />
        )}
        <KpiTile label="System health" icon={HeartPulse} tone={HEALTH_TONE[health.level]}
          loading={ctrlLoading} value={health.label} sub={health.reasons[0]} />
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 space-y-4 min-w-0">
          {scada && controllersReady && <ControllerOverview rows={rows} total={rows.length} />}
          {leftSlot}
        </div>
        <div className="space-y-4 min-w-0">
          <HealthPanel health={health} />
          {scada && (
            <div id="dash-controller-alarms">
              <ControllerAlarmsPanel
                alarms={projectAlarms}
                loading={alarms.loading}
                error={alarms.error?.message ?? null}
                canAcknowledge={canAcknowledgeAlarms(role)}
                onRetry={() => { dispatch(fetchControllerAlarms()); }}
                showController
                maxDisplay={8}
              />
            </div>
          )}
          {scada && <ActivityFeed items={feed} names={names} loading={activity.loading} error={activity.error?.message ?? null} />}
          {rightSlot}
        </div>
      </div>
    </>
  );
}

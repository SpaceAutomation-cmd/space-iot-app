'use client';

/**
 * Dashboard 2.0 — operations overview.
 *
 * Real data only: every number comes from an existing, owner-scoped backend API; unavailable data
 * is shown as "—" / "Unavailable", never as 0. Live updates use the existing ownership-checked
 * Socket.io controller rooms (no polling unless live updates cannot cover every controller).
 * Pumps, flow, pressure, tank level and battery are not shown: no backend source exists yet.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Activity, BarChart3, FileText, Map as MapIcon, Radio, RefreshCw, Ticket } from 'lucide-react';
import type { AppDispatch, RootState } from '@/store/store';
import { MainLayout } from '@/components/MainLayout';
import { useRole } from '@/hooks/useRole';
import { fetchManifolds } from '@/store/slices/manifoldSlice';
import { fetchNetworkDevices } from '@/store/slices/networkDeviceSlice';
import { fetchControllerActivity, fetchControllerAlarms, fetchControllers } from '@/store/slices/controllerSlice';
import { fetchHierarchyTree } from '@/store/slices/hierarchySlice';
import dynamic from 'next/dynamic';
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import { DashboardLiveSection, type DashboardInputs } from '@/components/dashboard/DashboardLiveSection';
import {
  FleetPanel, ManifoldsPanel, PROTOCOL_ICONS, QuickAccessPanel, TicketsPanel,
  type ManifoldRow, type ProtocolCount, type QuickLink, type TicketSummary,
} from '@/components/dashboard/DashboardPanels';

interface TicketStats { total: number; byStage: Record<string, number>; byPriority: Record<string, number> }

const MANIFOLD_LIMIT = 100;

// Live room updates load after first paint (socket.io-client is not part of the initial bundle).
// Mounted only with SCADA access; room joins are ownership-checked server-side.
const ControllerLiveBridge = dynamic(
  () => import('@/components/dashboard/ControllerLiveBridge').then((m) => m.ControllerLiveBridge),
  { ssr: false },
);

export default function DashboardPage() {
  const dispatch = useDispatch<AppDispatch>();
  const user = useSelector((s: RootState) => s.auth.user);
  const { manifolds, loading: manifoldsLoading, error: manifoldsError } = useSelector((s: RootState) => s.manifolds);
  const { devices, loading: devicesLoading, error: devicesError } = useSelector((s: RootState) => s.networkDevices);
  const { hasPermission, canAccessModule } = useRole();
  const canScada = hasPermission('scada');                            // SCADA overview (manifolds / valves)
  const canControllers = canAccessModule('scada.controllers');       // 4G Controllers module (KPIs, live rooms)
  const canTickets = hasPermission('tickets');
  const canDevices = hasPermission('devices');

  const [ticketStats, setTicketStats] = useState<TicketStats | null>(null);
  const [tickets, setTickets] = useState<TicketSummary[]>([]);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [ticketsLoading, setTicketsLoading] = useState(false);
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const loadTickets = useCallback(async () => {
    if (!canTickets) return;
    setTicketsLoading(true);
    setTicketError(null);
    try {
      const [statsRes, listRes] = await Promise.all([
        apiFetch(API_ENDPOINTS.TICKET_STATS),
        apiFetch(`${API_ENDPOINTS.TICKETS}?limit=5&sort=-updatedAt`),
      ]);
      if (!statsRes.ok || !listRes.ok) throw new Error('bad status');
      setTicketStats(await statsRes.json());
      const data = await listRes.json();
      setTickets((Array.isArray(data) ? data : data.tickets ?? []).slice(0, 5));
    } catch {
      setTicketError('Ticket data could not be loaded');
    }
    setTicketsLoading(false);
  }, [canTickets]);

  const loadAll = useCallback(async () => {
    setRefreshing(true);
    // Only the data this user's panels show: the API refuses (403 PAGE_FORBIDDEN) pages that are off.
    await Promise.all([
      ...(canScada ? [dispatch(fetchManifolds({ limit: MANIFOLD_LIMIT }))] : []),
      ...(canDevices ? [dispatch(fetchNetworkDevices())] : []),
      ...(canControllers ? [dispatch(fetchControllers()), dispatch(fetchControllerActivity()), dispatch(fetchControllerAlarms()), dispatch(fetchHierarchyTree())] : []),
      loadTickets(),
    ]);
    setLastRefreshed(new Date());
    setRefreshing(false);
  }, [dispatch, canScada, canDevices, canControllers, loadTickets]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  // ── Derived, non-controller inputs (real data or null) ─────────────────────
  const manifoldRows: ManifoldRow[] = useMemo(() => manifolds.map((m) => {
    const summary = (m as unknown as { controlSummary?: { onCount?: number; activeAlarms?: number } }).controlSummary;
    return {
      id: m._id, name: m.name, status: m.status,
      valvesOn: typeof summary?.onCount === 'number' ? summary.onCount : null,
      valvesTotal: m.specifications?.valveCount ?? 0,
      alarms: typeof summary?.activeAlarms === 'number' ? summary.activeAlarms : null,
    };
  }), [manifolds]);
  const manifoldsReady = !manifoldsError && lastRefreshed !== null;
  const valveAlarms = manifoldsReady && manifoldRows.every((m) => m.alarms !== null)
    ? manifoldRows.reduce((n, m) => n + (m.alarms ?? 0), 0) : null;

  // 4G controllers are NetworkDevices too, but they are reported (live) by the controller KPIs —
  // exclude them here so nothing is counted twice.
  const plainDevices = useMemo(
    () => devices.filter((d) => !(d as unknown as { controller?: { controllerId?: string } }).controller?.controllerId),
    [devices],
  );
  const protocols: ProtocolCount[] = useMemo(() => {
    const count = (p: string) => plainDevices.filter((d) => d.protocol === p);
    const bar = (p: string, label: string, color: string): ProtocolCount => {
      const list = count(p);
      return { label, total: list.length, online: list.filter((d) => d.status === 'online').length, icon: PROTOCOL_ICONS[p as keyof typeof PROTOCOL_ICONS], color };
    };
    return [bar('lorawan', 'LoRaWAN', 'text-violet-500'), bar('wifi', 'Wi-Fi', 'text-sky-500'), bar('gsm', 'GSM', 'text-emerald-500'), bar('bluetooth', 'Bluetooth', 'text-blue-500')];
  }, [plainDevices]);
  const devicesReady = !devicesError && lastRefreshed !== null;
  const devicesTotal = devicesReady ? plainDevices.length : null;
  const devicesOnline = devicesReady ? plainDevices.filter((d) => d.status === 'online').length : null;

  const openTickets = ticketStats
    ? Object.entries(ticketStats.byStage ?? {}).filter(([s]) => !['completed', 'rejected'].includes(s)).reduce((n, [, v]) => n + v, 0)
    : null;

  const inputs: DashboardInputs = {
    scadaEnabled: canScada,
    controllersEnabled: canControllers,
    valveAlarms,
    manifoldCount: manifoldsReady ? manifolds.length : null,
    manifoldsCapped: manifolds.length >= MANIFOLD_LIMIT,
    manifoldsLoading: manifoldsLoading && lastRefreshed === null,
    openTickets: canTickets ? (ticketError ? null : openTickets) : undefined,
    urgentTickets: ticketStats?.byPriority?.urgent ?? null,
    ticketsLoading: ticketsLoading && ticketStats === null,
    devicesOnline: canDevices ? devicesOnline : undefined,
    devicesTotal,
    devicesLoading: devicesLoading && lastRefreshed === null,
  };

  const quickLinks: QuickLink[] = useMemo(() => [
    { href: '/scada', icon: Activity, label: 'SCADA Control', desc: 'Valve control & monitoring', perm: 'scada' },
    { href: '/devices', icon: Radio, label: 'Network Devices', desc: 'Manage IoT fleet', perm: 'devices' },
    { href: '/oms', icon: MapIcon, label: 'Operations', desc: 'Assets & alarms', perm: 'oms' },
    { href: '/reports', icon: BarChart3, label: 'Reports', desc: 'Analytics & exports', perm: 'reports' },
    { href: '/tickets', icon: Ticket, label: 'Tickets', desc: 'Issue tracker', perm: 'tickets' },
    { href: '/documents', icon: FileText, label: 'Documents', desc: 'File management', perm: 'documents' },
  ].filter((a) => hasPermission(a.perm as Parameters<typeof hasPermission>[0])), [hasPermission]);

  // Slots are memoized so the live section's 1 s clock does not re-render them.
  const leftSlot = useMemo(() => (
    <>
      {canDevices && <FleetPanel protocols={protocols} loading={devicesLoading && lastRefreshed === null} error={devicesError ? 'Device data could not be loaded' : null} />}
      {canTickets && <TicketsPanel tickets={tickets} openCount={openTickets} loading={ticketsLoading && !ticketStats} error={ticketError} />}
    </>
  ), [canDevices, protocols, devicesLoading, lastRefreshed, devicesError, canTickets, tickets, openTickets, ticketsLoading, ticketStats, ticketError]);
  const rightSlot = useMemo(() => (
    <>
      {canScada && <ManifoldsPanel manifolds={manifoldRows} capped={manifolds.length >= MANIFOLD_LIMIT} />}
      <QuickAccessPanel links={quickLinks} />
    </>
  ), [canScada, manifoldRows, manifolds.length, quickLinks]);

  const firstName = user?.name?.split(' ')[0];

  return (
    <MainLayout showFooter={false}>
      {canControllers && <ControllerLiveBridge />}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-5">
        <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
          <div>
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight font-display">Operations Overview</h1>
            <p className="text-xs text-muted-foreground mt-1">
              {firstName ? `Welcome, ${firstName} · ` : ''}
              {new Date().toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-xs text-muted-foreground" aria-live="polite">
              {lastRefreshed ? `Updated ${lastRefreshed.toLocaleTimeString()}` : 'Loading…'}
            </span>
            <button type="button" onClick={() => void loadAll()} disabled={refreshing}
              className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-lg border border-border/60 bg-card hover:bg-muted/50 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="Refresh dashboard data">
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          </div>
        </header>

        <DashboardLiveSection inputs={inputs} leftSlot={leftSlot} rightSlot={rightSlot} />
      </div>
    </MainLayout>
  );
}

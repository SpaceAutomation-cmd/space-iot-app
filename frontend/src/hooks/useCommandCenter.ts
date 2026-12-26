'use client';

/**
 * Data for the SpaceIoT Command Center (/dashboard). Every source loads only when the user has the
 * page / module behind it, so the API is never asked for data the user may not see (it would answer
 * 403 PAGE_FORBIDDEN / MODULE_FORBIDDEN anyway):
 *
 *   4G controllers + alarms  scada.controllers        useAssetOverview (live via ControllerLiveBridge)
 *   controller activity      scada.controllers        fetchControllerActivity (+ live room events)
 *   Groundwater sites        scada.ground_monitoring  useAssetOverview → useGroundOverview (one socket)
 *   valve manifolds          scada page               fetchManifolds (first MANIFOLD_LIMIT)
 *   network devices          devices page + protocol  fetchNetworkDevices (protocols by module)
 *   legacy ESP32 devices     devices.esp32            fetchDevices (GET /api/devices)
 *   LoRaWAN / TTN            devices.lorawan          GET /api/ttn/applications + …/stats?period=1h
 *   tickets                  tickets page             GET /api/tickets/stats + recent list
 *
 * All requests go through apiFetch (token handling, refresh); nothing here builds auth headers.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import type { AppDispatch, RootState } from '@/store/store';
import { useRole } from '@/hooks/useRole';
import { useAssetOverview } from '@/hooks/useAssetOverview';
import { apiFetch } from '@/lib/apiFetch';
import { API_ENDPOINTS } from '@/lib/config';
import { fetchManifolds } from '@/store/slices/manifoldSlice';
import { fetchNetworkDevices } from '@/store/slices/networkDeviceSlice';
import { fetchDevices } from '@/store/slices/deviceSlice';
import { fetchControllerActivity } from '@/store/slices/controllerSlice';
import { fetchHierarchyTree } from '@/store/slices/hierarchySlice';
import { parseTtnStats, sumTtnStats, type ManifoldInput, type TtnAppInput, type TtnStatsInput } from '@/lib/commandCenter';

export const MANIFOLD_LIMIT = 100;
/** Per-application TTN statistics are read for at most this many active applications. */
export const TTN_STATS_APP_LIMIT = 10;
export const NETWORK_PROTOCOLS = ['wifi', 'gsm', 'bluetooth', 'lorawan'] as const;
type NetworkProtocol = (typeof NETWORK_PROTOCOLS)[number];

export interface TicketStats { total: number; byStage: Record<string, number>; byPriority: Record<string, number> }
export interface TicketSummary { _id: string; title: string; priority: 'normal' | 'high' | 'urgent'; stage: string; updatedAt: string }

interface TtnState { apps: TtnAppInput[] | null; stats: TtnStatsInput | null; statsOf: number; capped: boolean; loading: boolean; error: string | null }

async function loadTtn(): Promise<Omit<TtnState, 'loading'>> {
  const res = await apiFetch(API_ENDPOINTS.TTN_APPLICATIONS);
  if (!res.ok) throw new Error('TTN applications could not be loaded');
  const body: unknown = await res.json();
  const apps: TtnAppInput[] = (Array.isArray(body) ? body : []).filter((a): a is Record<string, unknown> => !!a && typeof a === 'object')
    .filter((a) => typeof a.applicationId === 'string')
    .map((a) => ({ applicationId: a.applicationId as string, name: typeof a.name === 'string' ? a.name : (a.applicationId as string), isActive: a.isActive !== false, lastSync: typeof a.lastSync === 'string' ? a.lastSync : null }));
  const active = apps.filter((a) => a.isActive);
  const sample = active.slice(0, TTN_STATS_APP_LIMIT);
  const stats = await Promise.all(sample.map(async (a) => {
    try {
      const r = await apiFetch(`${API_ENDPOINTS.TTN_STATS(encodeURIComponent(a.applicationId))}?period=1h`);
      return r.ok ? parseTtnStats(await r.json()) : null;
    } catch {
      return null;
    }
  }));
  return { apps, stats: sumTtnStats(stats), statsOf: sample.length, capped: active.length > sample.length, error: null };
}

export function useCommandCenter() {
  const dispatch = useDispatch<AppDispatch>();
  const { hasPermission, canAccessModule, role } = useRole();
  const overview = useAssetOverview();   // controllers + alarms + Groundwater, scoped by the hierarchy filter

  const canScada = hasPermission('scada');
  const canControllers = overview.canControllers;
  const canGround = overview.canGround;
  const canTickets = hasPermission('tickets');
  const canDevices = hasPermission('devices');
  // useRole() returns new functions on every render: key the memo on the result, not the function.
  const protocolKey = canDevices ? NETWORK_PROTOCOLS.filter((p) => canAccessModule(`devices.${p}`)).join(',') : '';
  const networkProtocols = useMemo(() => (protocolKey ? protocolKey.split(',') as NetworkProtocol[] : []), [protocolKey]);
  const canNetwork = networkProtocols.length > 0;
  const canLegacy = canAccessModule('devices.esp32');
  const canTtn = canAccessModule('devices.lorawan');

  const manifoldState = useSelector((s: RootState) => s.manifolds);
  const networkState = useSelector((s: RootState) => s.networkDevices);
  const legacyState = useSelector((s: RootState) => s.devices);
  const activity = useSelector((s: RootState) => s.controllers.activity);

  const [loaded, setLoaded] = useState<Record<string, boolean>>({});
  const [ttn, setTtn] = useState<TtnState>({ apps: null, stats: null, statsOf: 0, capped: false, loading: false, error: null });
  const [ticketStats, setTicketStats] = useState<TicketStats | null>(null);
  const [tickets, setTickets] = useState<TicketSummary[]>([]);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [ticketsLoading, setTicketsLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);
  const run = useRef(0);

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

  const loadTtnState = useCallback(async () => {
    if (!canTtn) return;
    setTtn((t) => ({ ...t, loading: true, error: null }));
    try {
      const r = await loadTtn();
      setTtn({ ...r, loading: false });
    } catch (e) {
      setTtn((t) => ({ ...t, loading: false, error: e instanceof Error ? e.message : 'TTN data could not be loaded' }));
    }
  }, [canTtn]);

  // loadAll must stay stable while the permissions stay the same: the mount effect below lists it,
  // and it sets state (refreshing, lastRefreshed) that re-renders this hook. Anything that may change
  // identity per render (the overview's retry) is read through a ref, never listed as a dependency.
  const retryOverviewRef = useRef(overview.retry);
  retryOverviewRef.current = overview.retry;
  const loadAll = useCallback(async (withOverview = false) => {
    const id = ++run.current;
    setRefreshing(true);
    if (withOverview) retryOverviewRef.current();
    // Only the data this user's modules show: the API refuses (403) pages and modules that are off.
    const mark = (k: string) => (p: Promise<unknown>) => p.finally(() => { if (id === run.current) setLoaded((l) => ({ ...l, [k]: true })); });
    await Promise.all([
      ...(canScada ? [mark('manifolds')(dispatch(fetchManifolds({ limit: MANIFOLD_LIMIT })))] : []),
      ...(canNetwork ? [mark('network')(dispatch(fetchNetworkDevices()))] : []),
      ...(canLegacy ? [mark('legacy')(dispatch(fetchDevices()))] : []),
      ...(canControllers ? [dispatch(fetchControllerActivity()), dispatch(fetchHierarchyTree())] : []),
      loadTtnState(),
      loadTickets(),
    ]);
    if (id !== run.current) return;
    setLastRefreshed(new Date());
    setRefreshing(false);
  }, [dispatch, canScada, canNetwork, canLegacy, canControllers, loadTtnState, loadTickets]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  // ── Shapes the model builders read (null = not loaded / failed) ───────────────
  const manifolds: ManifoldInput[] | null = useMemo(() => (canScada && loaded.manifolds && !manifoldState.error
    ? manifoldState.manifolds.map((m) => {
      const summary = (m as unknown as { controlSummary?: { onCount?: number; activeAlarms?: number } }).controlSummary;
      return {
        id: m._id, name: m.name, status: m.status,
        valvesOn: typeof summary?.onCount === 'number' ? summary.onCount : null,
        valvesTotal: m.specifications?.valveCount ?? 0,
        alarms: typeof summary?.activeAlarms === 'number' ? summary.activeAlarms : null,
      };
    }) : null), [canScada, loaded.manifolds, manifoldState.error, manifoldState.manifolds]);

  // 4G controllers are NetworkDevices too; they are counted (live) by the controller module only.
  const networkDevices = useMemo(() => (canNetwork && loaded.network && !networkState.error
    ? networkState.devices.filter((d) => !(d as unknown as { controller?: { controllerId?: string } }).controller?.controllerId)
      .map((d) => ({ protocol: d.protocol, status: d.status }))
    : null), [canNetwork, loaded.network, networkState.error, networkState.devices]);

  const legacyDevices = useMemo(() => (canLegacy && loaded.legacy && !legacyState.error
    ? (Array.isArray(legacyState.devices) ? legacyState.devices : []).map((d) => {
      const lastSeen = (d as unknown as { lastSeen?: unknown }).lastSeen;
      return { status: d.status, lastSeen: typeof lastSeen === 'string' ? lastSeen : null };
    })
    : null), [canLegacy, loaded.legacy, legacyState.error, legacyState.devices]);

  const refresh = useCallback(() => loadAll(true), [loadAll]);

  const openTickets = ticketStats
    ? Object.entries(ticketStats.byStage ?? {}).filter(([s]) => !['completed', 'rejected'].includes(s)).reduce((n, [, v]) => n + v, 0)
    : null;

  return {
    role,
    access: { canScada, canControllers, canGround, canTickets, canNetwork, canLegacy, canTtn, networkProtocols, hasPermission, canAccessModule },
    overview,
    manifolds: {
      list: manifolds, capped: manifoldState.manifolds.length >= MANIFOLD_LIMIT,
      loading: canScada && !loaded.manifolds, error: manifoldState.error ? 'Manifolds could not be loaded' : null,
    },
    network: { list: networkDevices, loading: canNetwork && !loaded.network, error: networkState.error ? 'Network devices could not be loaded' : null },
    legacy: { list: legacyDevices, loading: canLegacy && !loaded.legacy, error: legacyState.error ? 'Legacy devices could not be loaded' : null },
    ttn,
    activity,
    tickets: { list: tickets, stats: ticketStats, open: openTickets, urgent: ticketStats?.byPriority?.urgent ?? null, loading: ticketsLoading && ticketStats === null, error: ticketError },
    refresh,
    refreshing,
    lastRefreshed,
  };
}

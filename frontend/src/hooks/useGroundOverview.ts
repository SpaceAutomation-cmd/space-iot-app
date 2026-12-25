'use client';

/**
 * Groundwater sites for the overview screens (SLD, GIS map), read-only:
 *  - the caller's registered sites from GET /api/ground-monitoring/sites (owner-scoped by the
 *    backend; admins see all), with coordinates, hierarchy links and the latest cached reading;
 *  - live updates through ONE socket and the backend's `joinGroundOverview` (rooms of every
 *    registered, enabled site the user may see), re-joined on every reconnect. No polling;
 *  - the Groundwater broker state (join ack + `groundBroker` events of the broker room the overview
 *    join adds), for the Command Center's service status.
 * Unmount leaves the overview, removes the listeners and disconnects. Nothing is ever sent to a site.
 */
import { useCallback, useEffect, useState } from 'react';
import { createAuthenticatedSocket } from '@/lib/socket';
import { fetchGroundSiteList, ManagedGroundSite, pickGroundReading } from '@/lib/groundSites';
import { applyGroundEvent, GroundLive } from '@/lib/assetOverview';

/** Live events are applied in batches at most this often (latest values win; nothing is dropped). */
export const GROUND_OVERVIEW_FLUSH_MS = 300;

type OverviewAck = { ok: true; sites?: unknown; broker?: unknown; truncated?: unknown } | { ok: false; error?: string };

export interface GroundBrokerState { configured: boolean; connected: boolean; state: string }

/** Broker payload → booleans + a short state word (anything else is dropped). */
export function parseGroundBroker(b: unknown): GroundBrokerState | null {
  if (!b || typeof b !== 'object') return null;
  const r = b as Record<string, unknown>;
  if (typeof r.configured !== 'boolean' || typeof r.connected !== 'boolean') return null;
  const state = typeof r.state === 'string' && /^[a-z_]{1,24}$/.test(r.state) ? r.state : r.connected ? 'connected' : 'disconnected';
  return { configured: r.configured, connected: r.connected, state };
}

/** Join ack snapshots → live map entries (malformed entries ignored). */
export function liveFromOverview(sites: unknown): Map<string, GroundLive> {
  const out = new Map<string, GroundLive>();
  if (!Array.isArray(sites)) return out;
  for (const s of sites) {
    if (!s || typeof s !== 'object') continue;
    const { siteTopic, snapshot } = s as { siteTopic?: unknown; snapshot?: unknown };
    if (typeof siteTopic !== 'string' || !snapshot || typeof snapshot !== 'object') continue;
    const snap = snapshot as Record<string, unknown>;
    out.set(siteTopic, {
      telemetry: pickGroundReading(snap.telemetry),
      telemetryAt: typeof snap.telemetryAt === 'string' && Number.isFinite(Date.parse(snap.telemetryAt)) ? snap.telemetryAt : null,
      status: snap.status === 'online' || snap.status === 'offline' ? snap.status : null,
    });
  }
  return out;
}

export interface GroundOverviewState {
  sites: ManagedGroundSite[] | null;
  loading: boolean;
  error: string | null;
  live: Map<string, GroundLive>;
  connected: boolean;
  lastEventAt: number | null;
  /** Groundwater broker as the backend reports it (null until the first join answer). */
  broker: GroundBrokerState | null;
  /** The backend capped the live overview (more sites than it streams). */
  truncated: boolean;
  reload: () => void;
}

export function useGroundOverview(enabled: boolean): GroundOverviewState {
  const [sites, setSites] = useState<ManagedGroundSite[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<Map<string, GroundLive>>(() => new Map());
  const [connected, setConnected] = useState(false);
  const [lastEventAt, setLastEventAt] = useState<number | null>(null);
  const [broker, setBroker] = useState<GroundBrokerState | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setLoading(true);
    void fetchGroundSiteList().then((r) => {
      if (cancelled) return;
      setLoading(false);
      if (r.ok) { setSites(r.data.sites); setError(null); } else setError(r.message);
    });
    return () => { cancelled = true; };
  }, [enabled, reloadKey]);

  useEffect(() => {
    if (!enabled) return;
    const socket = createAuthenticatedSocket();
    const join = () => {
      socket.emit('joinGroundOverview', (r: OverviewAck) => {
        if (!r || r.ok !== true) return;
        const b = parseGroundBroker(r.broker);
        if (b) setBroker(b);
        setTruncated(r.truncated === true);
        const snaps = liveFromOverview(r.sites);
        setLive((prev) => {
          const next = new Map(prev);
          for (const [k, v] of snaps) next.set(k, v);
          return next;
        });
      });
    };
    // Events are queued in order and applied together, so N sites reporting every 2 s cause one
    // render per GROUND_OVERVIEW_FLUSH_MS instead of one per packet.
    let queue: Array<{ topic: string; event: 'telemetry' | 'status'; data: unknown }> = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      flushTimer = null;
      const batch = queue;
      queue = [];
      setLive((prev) => {
        let next: Map<string, GroundLive> | null = null;
        for (const { topic, event, data } of batch) {
          const updated = applyGroundEvent((next ?? prev).get(topic), event, data, pickGroundReading);
          if (!updated) continue;
          next = next ?? new Map(prev);
          next.set(topic, updated);
        }
        return next ?? prev;
      });
      setLastEventAt(Date.now());
    };
    const onEvent = (event: 'telemetry' | 'status') => (data: unknown) => {
      const topic = data && typeof data === 'object' ? (data as { siteTopic?: unknown }).siteTopic : null;
      if (typeof topic !== 'string') return;
      if (queue.length >= 1000) queue.shift();                  // bounded even if the tab is throttled
      queue.push({ topic, event, data });
      if (!flushTimer) flushTimer = setTimeout(flush, event === 'status' ? 0 : GROUND_OVERVIEW_FLUSH_MS);
    };
    const onConnect = () => { setConnected(true); join(); };
    const onDisconnect = () => setConnected(false);
    const onTelemetry = onEvent('telemetry');
    const onStatus = onEvent('status');
    const onBroker = (data: unknown) => { const b = parseGroundBroker(data); if (b) setBroker(b); };
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('groundTelemetry', onTelemetry);
    socket.on('groundStatus', onStatus);
    socket.on('groundBroker', onBroker);
    return () => {
      if (flushTimer) clearTimeout(flushTimer);
      queue = [];
      socket.emit('leaveGroundOverview');
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('groundTelemetry', onTelemetry);
      socket.off('groundStatus', onStatus);
      socket.off('groundBroker', onBroker);
      socket.disconnect();
    };
  }, [enabled]);

  return { sites, loading, error, live, connected, lastEventAt, broker, truncated, reload };
}

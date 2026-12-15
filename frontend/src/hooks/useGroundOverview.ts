'use client';

/**
 * Groundwater sites for the overview screens (SLD, GIS map), read-only:
 *  - the caller's registered sites from GET /api/ground-monitoring/sites (owner-scoped by the
 *    backend; admins see all), with coordinates, hierarchy links and the latest cached reading;
 *  - live updates through ONE socket and the backend's `joinGroundOverview` (rooms of every
 *    registered, enabled site the user may see), re-joined on every reconnect. No polling.
 * Unmount leaves the overview, removes the listeners and disconnects. Nothing is ever sent to a site.
 */
import { useCallback, useEffect, useState } from 'react';
import { createAuthenticatedSocket } from '@/lib/socket';
import { fetchGroundSiteList, ManagedGroundSite, pickGroundReading } from '@/lib/groundSites';
import { applyGroundEvent, GroundLive } from '@/lib/assetOverview';

type OverviewAck = { ok: true; sites?: unknown } | { ok: false; error?: string };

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
  reload: () => void;
}

export function useGroundOverview(enabled: boolean): GroundOverviewState {
  const [sites, setSites] = useState<ManagedGroundSite[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<Map<string, GroundLive>>(() => new Map());
  const [connected, setConnected] = useState(false);
  const [lastEventAt, setLastEventAt] = useState<number | null>(null);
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
        const snaps = liveFromOverview(r.sites);
        setLive((prev) => {
          const next = new Map(prev);
          for (const [k, v] of snaps) next.set(k, v);
          return next;
        });
      });
    };
    const onEvent = (event: 'telemetry' | 'status') => (data: unknown) => {
      const topic = data && typeof data === 'object' ? (data as { siteTopic?: unknown }).siteTopic : null;
      if (typeof topic !== 'string') return;
      setLive((prev) => {
        const updated = applyGroundEvent(prev.get(topic), event, data, pickGroundReading);
        if (!updated) return prev;
        const next = new Map(prev);
        next.set(topic, updated);
        return next;
      });
      setLastEventAt(Date.now());
    };
    const onConnect = () => { setConnected(true); join(); };
    const onDisconnect = () => setConnected(false);
    const onTelemetry = onEvent('telemetry');
    const onStatus = onEvent('status');
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('groundTelemetry', onTelemetry);
    socket.on('groundStatus', onStatus);
    return () => {
      socket.emit('leaveGroundOverview');
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('groundTelemetry', onTelemetry);
      socket.off('groundStatus', onStatus);
      socket.disconnect();
    };
  }, [enabled]);

  return { sites, loading, error, live, connected, lastEventAt, reload };
}

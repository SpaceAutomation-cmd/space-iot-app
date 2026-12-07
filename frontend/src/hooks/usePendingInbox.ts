'use client';

/**
 * Plug & Approve inbox data (engineer / admin / super_admin only — pass enabled=false otherwise,
 * the backend refuses other roles anyway).
 *
 * - GET /api/controllers/pending on mount, on demand, and every PENDING_POLL_MS while the tab is visible.
 * - Live: joins the backend's role-checked `provisioning:pending-inbox` room; the server sends
 *   `pendingControllersChanged` ({kind, at} only — no device data) and this hook refetches over REST.
 * - Never emits anything except joinProvisioningInbox / leaveProvisioningInbox.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import { createAuthenticatedSocket } from '@/lib/socket';
import { listPendingApi } from '@/lib/provisioningApi';
import { PENDING_POLL_MS, PendingDevice, pickPending, sortPending } from '@/lib/pendingInbox';

export interface PendingInboxState {
  items: PendingDevice[];
  count: number;
  loading: boolean;
  loaded: boolean;
  error: string | null;
  live: boolean;
  refresh: () => void;
}

export function usePendingInbox(enabled: boolean): PendingInboxState {
  const [items, setItems] = useState<PendingDevice[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const inFlight = useRef(false);
  const again = useRef(false);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    if (inFlight.current) { again.current = true; return; }   // coalesce bursts of events into one more fetch
    inFlight.current = true;
    setLoading(true);
    try {
      do {
        again.current = false;
        const r = await listPendingApi();
        if (!mounted.current) return;
        if (r.ok) {
          setItems(sortPending((Array.isArray(r.data.pending) ? r.data.pending : []).map(pickPending).filter((x): x is PendingDevice => x !== null)));
          setError(null);
          setLoaded(true);
        } else {
          setError(r.message);
        }
      } while (again.current);
    } finally {
      inFlight.current = false;
      if (mounted.current) setLoading(false);
    }
  }, [enabled]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Initial load + polling while visible (the socket only makes it faster).
  useEffect(() => {
    if (!enabled) { setItems([]); setLoaded(false); return; }
    void refresh();
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refresh();
    }, PENDING_POLL_MS);
    const onVisible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVisible); };
  }, [enabled, refresh]);

  // Live notifications.
  useEffect(() => {
    if (!enabled) return;
    let socket: Socket | null = createAuthenticatedSocket();
    const join = () => {
      socket?.emit('joinProvisioningInbox', (ack: { ok: boolean } | undefined) => {
        if (socket) setLive(!!ack?.ok);
      });
    };
    const onChanged = () => { void refresh(); };
    const onDisconnect = () => setLive(false);
    // Rooms are per connection: join again after every (re)connect, and catch up over REST.
    const onConnect = () => { join(); void refresh(); };
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('pendingControllersChanged', onChanged);
    if (socket.connected) join();
    return () => {
      const s = socket!;
      socket = null;
      s.off('connect', onConnect);
      s.off('disconnect', onDisconnect);
      s.off('pendingControllersChanged', onChanged);
      if (s.connected) s.emit('leaveProvisioningInbox');
      s.disconnect();
      setLive(false);
    };
  }, [enabled, refresh]);

  return { items, count: items.length, loading, loaded, error, live, refresh };
}

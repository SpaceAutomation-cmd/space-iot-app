'use client';

/**
 * Joins the caller's controller rooms (ownership re-checked server-side on every join) so the
 * dashboard updates live. Loaded lazily by the dashboard (socket.io-client is not needed for the
 * first paint). Polls the REST list (and open alarms) only while live updates cannot cover every
 * controller, and reloads open alarms after a reconnect.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import type { AppDispatch, RootState } from '@/store/store';
import { fetchControllerAlarms, fetchControllers } from '@/store/slices/controllerSlice';
import { useControllerListSocket } from '@/hooks/useControllerListSocket';

const FALLBACK_REFRESH_MS = 30_000;

export function ControllerLiveBridge() {
  const dispatch = useDispatch<AppDispatch>();
  const entries = useSelector((s: RootState) => s.controllers.entries);
  const loaded = useSelector((s: RootState) => s.controllers.loaded);
  const ids = useMemo(() => entries.map((e) => e.device._id), [entries]);
  const socket = useControllerListSocket(ids);
  const needsFallback = !socket.connected || socket.overflowCount > 0;
  useEffect(() => {
    if (!needsFallback || !loaded) return;
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      dispatch(fetchControllers());
      dispatch(fetchControllerAlarms());
    }, FALLBACK_REFRESH_MS);
    return () => clearInterval(id);
  }, [needsFallback, loaded, dispatch]);
  // Alarm events sent while the socket was down are not replayed: reload the open list on reconnect.
  // (The first connection needs no reload: the dashboard just loaded the list.)
  const link = useRef<'never' | 'up' | 'lost'>('never');
  useEffect(() => {
    if (socket.connected) {
      if (link.current === 'lost' && loaded) dispatch(fetchControllerAlarms());
      link.current = 'up';
    } else if (link.current === 'up') {
      link.current = 'lost';
    }
  }, [socket.connected, loaded, dispatch]);
  return null;
}

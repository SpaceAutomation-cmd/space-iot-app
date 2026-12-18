'use client';

/**
 * Real-time updates for the 4G controller LIST (read-only).
 *
 * - One connection per page via the existing createAuthenticatedSocket() (JWT auth).
 * - Joins each controller's room with the backend's ownership-checked `joinController`;
 *   the backend refuses rooms the user does not own.
 * - The backend rate-limits joins to 30/min per socket, so at most MAX_ROOMS rooms are
 *   joined; the page falls back to periodic REST refresh for the rest.
 * - Listeners are registered once per socket and removed on unmount, together with
 *   leaving all rooms and disconnecting. Rooms are re-joined on reconnect.
 * - Also relays `controllerAlarm` events (Phase 2A) into the open-alarm list.
 * - Never emits anything except joinController / leaveController.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useDispatch } from 'react-redux';
import type { Socket } from 'socket.io-client';
import { createAuthenticatedSocket } from '@/lib/socket';
import type { AppDispatch } from '@/store/store';
import {
  controllerAlarmReceived, controllerCommandUpdated, controllerPresenceReceived, controllerRemoved, controllerSnapshotReceived, controllerStatusReceived, controllerTelemetryReceived,
  ControllerLiveSnapshot, ControllerPresenceEvent, ControllerStatusEvent, ControllerTelemetryEvent,
} from '@/store/slices/controllerSlice';

export const MAX_CONTROLLER_ROOMS = 25;
/**
 * Telemetry is coalesced: the latest packet per controller is dispatched at most every
 * TELEMETRY_FLUSH_MS, so many controllers reporting every 2 s cannot re-render the page per packet.
 * Command updates, status, presence and alarms are dispatched at once.
 */
export const TELEMETRY_FLUSH_MS = 300;

type JoinAck = { ok: true; snapshot: ControllerLiveSnapshot } | { ok: false; error: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isTelemetry = (p: unknown): p is Omit<ControllerTelemetryEvent, 'anchorMono'> =>
  isObj(p) && typeof p.deviceId === 'string' && typeof p.receivedAt === 'string' && isObj(p.state) &&
  Array.isArray((p.state as Record<string, unknown>).di) && Array.isArray((p.state as Record<string, unknown>).do);
const isStatus = (p: unknown): p is ControllerStatusEvent =>
  isObj(p) && typeof p.deviceId === 'string' && typeof p.linkState === 'string';
const isPresence = (p: unknown): p is ControllerPresenceEvent =>
  isObj(p) && typeof p.deviceId === 'string' && isObj(p.presence);

export interface ControllerListSocketState {
  connected: boolean;
  /** Rooms successfully joined (receiving live updates). */
  joinedCount: number;
  /** Controllers beyond MAX_CONTROLLER_ROOMS that rely on periodic refresh only. */
  overflowCount: number;
}

export function useControllerListSocket(deviceIds: string[]): ControllerListSocketState {
  const dispatch = useDispatch<AppDispatch>();
  const socketRef = useRef<Socket | null>(null);
  const joinedRef = useRef<Set<string>>(new Set());
  const pendingRef = useRef<Set<string>>(new Set());
  const wantedRef = useRef<string[]>([]);
  const [connected, setConnected] = useState(false);
  const [joinedCount, setJoinedCount] = useState(0);

  const syncRooms = useCallback(() => {
    const socket = socketRef.current;
    if (!socket || !socket.connected) return;
    const wanted = new Set(wantedRef.current);

    for (const id of Array.from(joinedRef.current)) {
      if (!wanted.has(id)) {
        socket.emit('leaveController', id);
        joinedRef.current.delete(id);
      }
    }
    for (const id of Array.from(wanted)) {
      if (joinedRef.current.has(id) || pendingRef.current.has(id)) continue;
      pendingRef.current.add(id);
      socket.emit('joinController', id, (ack: JoinAck) => {
        pendingRef.current.delete(id);
        if (socketRef.current !== socket) return; // stale socket (unmounted)
        if (ack && ack.ok) {
          joinedRef.current.add(id);
          if (isObj(ack.snapshot) && typeof ack.snapshot.deviceId === 'string') {
            dispatch(controllerSnapshotReceived({ snapshot: ack.snapshot, anchorMono: performance.now() }));
          }
        }
        setJoinedCount(joinedRef.current.size);
      });
    }
    setJoinedCount(joinedRef.current.size);
  }, [dispatch]);

  // One socket for the lifetime of the page.
  useEffect(() => {
    const socket = createAuthenticatedSocket();
    socketRef.current = socket;
    const joined = joinedRef.current;
    const pending = pendingRef.current;

    const onConnect = () => {
      setConnected(true);
      joined.clear();      // server-side rooms are per connection — re-join after reconnect
      pending.clear();
      syncRooms();
    };
    const onDisconnect = () => {
      setConnected(false);
      joined.clear();
      pending.clear();
      setJoinedCount(0);
    };
    const queued = new Map<string, ControllerTelemetryEvent>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      flushTimer = null;
      const batch = Array.from(queued.values());
      queued.clear();
      for (const ev of batch) dispatch(controllerTelemetryReceived(ev));
    };
    const onTelemetry = (payload: unknown) => {
      if (!isTelemetry(payload)) return;
      const prev = queued.get(payload.deviceId);
      // A reboot flagged by an earlier packet in the same batch is kept.
      queued.set(payload.deviceId, { ...payload, rebooted: !!(payload.rebooted || prev?.rebooted), anchorMono: performance.now() });
      if (!flushTimer) flushTimer = setTimeout(flush, TELEMETRY_FLUSH_MS);
    };
    const onStatus = (payload: unknown) => {
      if (!isStatus(payload)) return;
      dispatch(controllerStatusReceived({ ...payload, receivedAt: new Date().toISOString() }));
    };
    const onPresence = (payload: unknown) => {
      if (!isPresence(payload)) return;
      dispatch(controllerPresenceReceived({ deviceId: payload.deviceId, presence: payload.presence, receivedAt: new Date().toISOString() }));
    };
    const onCommandUpdate = (payload: unknown) => {
      if (!isObj(payload) || typeof payload.deviceId !== 'string' || !isObj(payload.command)) return;
      dispatch(controllerCommandUpdated({ deviceId: payload.deviceId, command: payload.command, receivedAt: new Date().toISOString() }));
    };
    // Phase 2A process alarm raised / cleared / acknowledged (room-scoped, ownership-checked).
    const onAlarm = (payload: unknown) => {
      if (!isObj(payload) || typeof payload.deviceId !== 'string' || !isObj(payload.alarm)) return;
      if (payload.alarm.deviceId !== payload.deviceId) return;
      dispatch(controllerAlarmReceived(payload.alarm));
    };
    // Sent to the controller's room when it is deleted (by anyone); the server also empties the room.
    const onDeleted = (payload: unknown) => {
      if (!isObj(payload) || typeof payload.deviceId !== 'string') return;
      joined.delete(payload.deviceId);
      dispatch(controllerRemoved(payload.deviceId));
    };

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('controllerTelemetry', onTelemetry);
    socket.on('controllerStatus', onStatus);
    socket.on('controllerPresence', onPresence);
    socket.on('controllerCommandUpdate', onCommandUpdate);
    socket.on('controllerDeleted', onDeleted);
    socket.on('controllerAlarm', onAlarm);

    return () => {
      if (flushTimer) clearTimeout(flushTimer);
      queued.clear();
      socket.off('controllerCommandUpdate', onCommandUpdate);
      socket.off('controllerDeleted', onDeleted);
      socket.off('controllerAlarm', onAlarm);
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('controllerTelemetry', onTelemetry);
      socket.off('controllerStatus', onStatus);
      socket.off('controllerPresence', onPresence);
      if (socket.connected) for (const id of Array.from(joined)) socket.emit('leaveController', id);
      joined.clear();
      pending.clear();
      socket.disconnect();
      if (socketRef.current === socket) socketRef.current = null;
    };
  }, [dispatch, syncRooms]);

  // Keep joined rooms in sync with the (capped) list of controllers.
  const idsKey = deviceIds.slice(0, MAX_CONTROLLER_ROOMS).join(',');
  useEffect(() => {
    wantedRef.current = idsKey ? idsKey.split(',') : [];
    syncRooms();
  }, [idsKey, syncRooms]);

  return {
    connected,
    joinedCount,
    overflowCount: Math.max(0, deviceIds.length - MAX_CONTROLLER_ROOMS),
  };
}

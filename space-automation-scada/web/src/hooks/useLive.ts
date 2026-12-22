// Live tag state for one project: GET /live (initial) + WS stream (snapshot / delta, auto-reconnect).
// Phase 2A: open alarms come from GET /alarms (initial) + WS alarm_snapshot / alarm_update.
// Hardening: while the stream is not CONNECTED every tag is returned as STALE (never a frozen GOOD),
// a late REST /live answer never overwrites a newer WebSocket snapshot, and a rejected / expired
// session (close 4401) is reported as `sessionExpired` so the screen can be blocked.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { applyAlarm, emptyAlarms, fromAlarmList, reduceAlarmStream, type AlarmsState } from '../lib/alarms';
import type { EngineApi } from '../lib/api';
import { ENGINE_URL, streamUrl } from '../lib/config';
import { emptyLiveState, fromSnapshot, markLinkLost, reduceStream, type LinkLossReason, type LiveState } from '../lib/liveStore';
import { LiveStreamClient, type StreamState, type WebSocketFactory } from '../lib/liveStream';
import type { Alarm } from '../lib/types';

export interface UseLiveResult {
  /** What the screens show: tags are STALE (reason stream_lost / session_expired) unless the stream is CONNECTED. */
  live: LiveState;
  /** Why values are not live, or null while the stream is CONNECTED. */
  linkLost: LinkLossReason | null;
  /** The engine rejected the session (WS close 4401): the operator must sign in again. */
  sessionExpired: boolean;
  streamState: StreamState;
  streamDetail: string | null;
  loadError: string | null;
  setSimulatorRunning: (running: boolean) => void;
  alarms: AlarmsState;
  /** Applies alarms returned by an acknowledge call (the stream confirms them too). */
  applyAlarms: (alarms: Alarm[]) => void;
}

const CLOSE_TEXT: Record<number, string> = {
  4401: 'Session expired or rejected: sign in again (values on screen are frozen)',
  4403: 'Forbidden (no SCADA page access, or this origin is not in SCADA_CORS_ORIGINS)',
  4404: 'Project not found',
  4503: 'Engine auth or database unavailable',
};

export function useLive(api: EngineApi, projectId: string | null, getToken: () => string | null, tokenVersion: number,
                        createSocket?: WebSocketFactory, engineUrl: string = ENGINE_URL): UseLiveResult {
  const [live, setLive] = useState<LiveState>(emptyLiveState);
  const [streamState, setStreamState] = useState<StreamState>('DISCONNECTED');
  const [streamDetail, setStreamDetail] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [alarms, setAlarms] = useState<AlarmsState>(emptyAlarms);
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;

  useEffect(() => {
    setLive(emptyLiveState);
    setAlarms(emptyAlarms);
    setLoadError(null);
    setStreamDetail(null);
    if (!projectId || !getTokenRef.current()) {
      setStreamState('DISCONNECTED');
      return;
    }
    let cancelled = false;
    let streamSnapshot = false;   // a WebSocket snapshot is newer than any REST answer still in flight
    api.live(projectId).then(
      (snap) => { if (!cancelled && !streamSnapshot) setLive((prev) => fromSnapshot(prev, snap)); },
      (e: Error) => { if (!cancelled) setLoadError(e.message); },
    );
    // Alarms are optional for the screen: an engine without them (or a failed call) leaves the list empty.
    api.listAlarms(projectId).then(
      (res) => { if (!cancelled) setAlarms((prev) => (prev.loaded ? prev : fromAlarmList(res.alarms ?? []))); },
      () => {},
    );
    const client = new LiveStreamClient({
      url: streamUrl(engineUrl, projectId),
      getToken: () => getTokenRef.current(),
      createSocket,
      onMessage: (msg) => {
        if (cancelled) return;
        if (msg.type === 'snapshot') streamSnapshot = true;
        if (msg.type === 'error') setStreamDetail(`${msg.code}: ${msg.message}`);
        else if (msg.type === 'alarm_snapshot' || msg.type === 'alarm_update') setAlarms((prev) => reduceAlarmStream(prev, msg));
        else setLive((prev) => reduceStream(prev, msg));
      },
      onState: (s, d) => {
        if (cancelled) return;
        setStreamState(s);
        if (s === 'CONNECTED') setStreamDetail(null);
        else if (d?.code && CLOSE_TEXT[d.code]) setStreamDetail(CLOSE_TEXT[d.code]);
        else if (s === 'RECONNECTING' && d?.reason === 'WATCHDOG') {
          setStreamDetail(`No data from the engine: link presumed dead, reconnecting in ${Math.round((d.retryInMs ?? 0) / 1000)} s`);
        }
        else if (s === 'RECONNECTING' && d?.retryInMs) setStreamDetail(`Retrying in ${Math.round(d.retryInMs / 1000)} s`);
      },
    });
    client.start();
    return () => {
      cancelled = true;
      client.stop();
    };
  }, [api, projectId, tokenVersion, createSocket, engineUrl]);

  const applyAlarms = useCallback((list: Alarm[]) => {
    setAlarms((prev) => list.reduce(applyAlarm, prev));
  }, []);

  const linkLost: LinkLossReason | null = streamState === 'CONNECTED' ? null
    : streamState === 'AUTH_EXPIRED' ? 'session_expired' : 'stream_lost';
  const shown = useMemo(() => markLinkLost(live, linkLost), [live, linkLost]);

  return {
    live: shown, linkLost, sessionExpired: streamState === 'AUTH_EXPIRED', streamState, streamDetail, loadError,
    setSimulatorRunning: (running) => setLive((prev) => ({ ...prev, simulatorRunning: running })),
    alarms, applyAlarms,
  };
}

// Live tag state for one project: GET /live (initial) + WS stream (snapshot / delta, auto-reconnect).
import { useEffect, useRef, useState } from 'react';
import type { EngineApi } from '../lib/api';
import { ENGINE_URL, streamUrl } from '../lib/config';
import { emptyLiveState, fromSnapshot, reduceStream, type LiveState } from '../lib/liveStore';
import { LiveStreamClient, type StreamState, type WebSocketFactory } from '../lib/liveStream';

export interface UseLiveResult {
  live: LiveState;
  streamState: StreamState;
  streamDetail: string | null;
  loadError: string | null;
  setSimulatorRunning: (running: boolean) => void;
}

const CLOSE_TEXT: Record<number, string> = {
  4401: 'Session rejected or expired: sign in again',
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
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;

  useEffect(() => {
    setLive(emptyLiveState);
    setLoadError(null);
    setStreamDetail(null);
    if (!projectId || !getTokenRef.current()) {
      setStreamState('DISCONNECTED');
      return;
    }
    let cancelled = false;
    api.live(projectId).then(
      (snap) => { if (!cancelled) setLive((prev) => fromSnapshot(prev, snap)); },
      (e: Error) => { if (!cancelled) setLoadError(e.message); },
    );
    const client = new LiveStreamClient({
      url: streamUrl(engineUrl, projectId),
      getToken: () => getTokenRef.current(),
      createSocket,
      onMessage: (msg) => {
        if (cancelled) return;
        if (msg.type === 'error') setStreamDetail(`${msg.code}: ${msg.message}`);
        else setLive((prev) => reduceStream(prev, msg));
      },
      onState: (s, d) => {
        if (cancelled) return;
        setStreamState(s);
        if (s === 'CONNECTED') setStreamDetail(null);
        else if (d?.code && CLOSE_TEXT[d.code]) setStreamDetail(CLOSE_TEXT[d.code]);
        else if (s === 'RECONNECTING' && d?.retryInMs) setStreamDetail(`Retrying in ${Math.round(d.retryInMs / 1000)} s`);
      },
    });
    client.start();
    return () => {
      cancelled = true;
      client.stop();
    };
  }, [api, projectId, tokenVersion, createSocket, engineUrl]);

  return {
    live, streamState, streamDetail, loadError,
    setSimulatorRunning: (running) => setLive((prev) => ({ ...prev, simulatorRunning: running })),
  };
}

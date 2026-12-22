// Phase 2A hardening, Batch 1 (P0-3, P2-5, P2-6, P0-4 UI): a frozen screen is never green GOOD,
// a dead link is detected by the watchdog, an expired session blocks the screen, a late REST /live
// never overwrites a newer stream snapshot, and the simulator's 409 on a live project is explained.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { ErrorBoundary } from '../src/components/ErrorBoundary';
import { useLive } from '../src/hooks/useLive';
import type { EngineApi } from '../src/lib/api';
import { streamUrl } from '../src/lib/config';
import { markLinkLost } from '../src/lib/liveStore';
import { DEFAULT_WATCHDOG_MS, LiveStreamClient, watchdogFor, type StreamState } from '../src/lib/liveStream';
import { clearToken, setToken } from '../src/lib/session';
import type { LiveSnapshot, LiveTag } from '../src/lib/types';
import { FakeSocket, NOW, PROJECT, liveTag, stateOf } from './fixtures';

const exp = Math.floor(Date.now() / 1000) + 900;
const TOKEN = `h.${btoa(JSON.stringify({ _id: 'u1', type: 'access', exp })).replace(/=+$/, '')}.s`;
const LEVEL = 'PH01.Sump.Level';

beforeEach(() => { FakeSocket.instances = []; });
afterEach(() => { cleanup(); clearToken(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function snapshot(tags: LiveTag[], heartbeatSeconds?: number) {
  return { type: 'snapshot', projectId: PROJECT, serverTime: NOW, staleAfterSeconds: 90, heartbeatSeconds, simulator: { running: false }, tags };
}

// ─── LiveStreamClient watchdog (P2-6) ────────────────────────────────────────

function watchdogHarness(watchdogMs?: number) {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const dogs: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const states: { s: StreamState; reason?: string }[] = [];
  const client = new LiveStreamClient({
    url: streamUrl('http://127.0.0.1:8001', PROJECT), getToken: () => TOKEN, onMessage: () => {},
    onState: (s, d) => states.push({ s, reason: d?.reason }), createSocket: (url) => new FakeSocket(url), random: () => 0.5,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (h) => { (h as { cleared: boolean }).cleared = true; },
    watchdogMs,
    setWatchdog: (fn, ms) => { const t = { fn, ms, cleared: false }; dogs.push(t); return t; },
    clearWatchdog: (h) => { (h as { cleared: boolean }).cleared = true; },
  });
  return { client, timers, dogs, states };
}

describe('LiveStreamClient watchdog', () => {
  it('reconnects when nothing arrives within the watchdog period', () => {
    const { client, timers, dogs, states } = watchdogHarness();
    client.start();
    const first = FakeSocket.instances[0];
    first.open();
    expect(dogs.at(-1)!.ms).toBe(DEFAULT_WATCHDOG_MS);
    dogs.at(-1)!.fn();                                        // 30 s of silence
    expect(first.closedWith?.code).toBe(4000);
    expect(states.at(-1)).toEqual({ s: 'RECONNECTING', reason: 'WATCHDOG' });
    expect(timers).toHaveLength(1);
    timers[0].fn();
    expect(FakeSocket.instances).toHaveLength(2);            // a fresh socket, authenticated again on open
    FakeSocket.instances[1].open();
    expect(JSON.parse(FakeSocket.instances[1].sent[0]).type).toBe('auth');
    client.stop();
  });

  it('uses 2x the server heartbeat after the snapshot and re-arms on every message', () => {
    const { client, dogs, states } = watchdogHarness();
    client.start();
    const sock = FakeSocket.instances[0];
    sock.open();
    sock.message(snapshot([], 15));
    expect(client.watchdogPeriodMs).toBe(30000);
    const armed = dogs.at(-1)!;
    sock.message({ type: 'heartbeat', serverTime: NOW });
    expect(armed.cleared).toBe(true);                         // the previous watchdog is cancelled
    expect(dogs.at(-1)!.cleared).toBe(false);
    expect(states.at(-1)?.s).toBe('CONNECTED');
    sock.message(snapshot([], 0.3));
    expect(client.watchdogPeriodMs).toBe(1000);              // never below 1 s
    client.stop();
    expect(dogs.at(-1)!.cleared).toBe(true);                  // stop() clears it
  });

  it('a late watchdog of a replaced socket does nothing', () => {
    const { client, dogs, timers } = watchdogHarness();
    client.start();
    FakeSocket.instances[0].open();
    const oldDog = dogs.at(-1)!;
    FakeSocket.instances[0].serverClose(1006);
    timers[0].fn();
    oldDog.fn();
    expect(FakeSocket.instances).toHaveLength(2);
    expect(FakeSocket.instances[1].closedWith).toBeNull();
    client.stop();
  });

  it('can be switched off', () => {
    const { client, dogs } = watchdogHarness(0);
    client.start();
    FakeSocket.instances[0].open();
    FakeSocket.instances[0].message(snapshot([], 15));
    expect(dogs).toHaveLength(0);
    expect(watchdogFor(15, 0)).toBe(0);
    expect(watchdogFor(undefined, 30000)).toBe(30000);
    client.stop();
  });
});

// ─── markLinkLost (pure) ─────────────────────────────────────────────────────

describe('markLinkLost', () => {
  it('turns every tag STALE with the reason and keeps the last value', () => {
    const state = stateOf([liveTag(LEVEL, { value: 3.2 }), liveTag('PH01.P01.Run', { value: true })]);
    const lost = markLinkLost(state, 'stream_lost');
    expect(Object.values(lost.tags).map((t) => [t.quality, t.qualityReason])).toEqual([['STALE', 'stream_lost'], ['STALE', 'stream_lost']]);
    expect(Object.values(lost.tags)[0].value).toBe(3.2);
    expect(Object.values(state.tags)[0].quality).toBe('GOOD');                   // pure
    expect(markLinkLost(state, null)).toBe(state);
  });
});

// ─── useLive: STALE on disconnect / expiry, late REST (P0-3, P2-5) ───────────

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function fakeApi(live: Promise<LiveSnapshot>) {
  return { live: () => live, listAlarms: () => new Promise(() => {}) } as unknown as EngineApi;
}

function hook(api: EngineApi) {
  const createSocket = (url: string) => new FakeSocket(url);
  return renderHook(() => useLive(api, PROJECT, () => TOKEN, 0, createSocket));
}

const levelOf = (r: { current: ReturnType<typeof useLive> }) => Object.values(r.current.live.tags).find((t) => t.alias === LEVEL)!;

describe('useLive', () => {
  it('shows GOOD only while CONNECTED and STALE (stream_lost) after a drop', async () => {
    const { result } = hook(fakeApi(new Promise(() => {})));
    const sock = FakeSocket.instances[0];
    act(() => { sock.open(); sock.message(snapshot([liveTag(LEVEL, { value: 3.2 })], 15)); });
    expect(result.current.streamState).toBe('CONNECTED');
    expect(levelOf(result).quality).toBe('GOOD');
    expect(result.current.linkLost).toBeNull();
    act(() => { sock.serverClose(1006); });
    expect(result.current.streamState).toBe('RECONNECTING');
    expect([levelOf(result).quality, levelOf(result).qualityReason, levelOf(result).value]).toEqual(['STALE', 'stream_lost', 3.2]);
    expect(result.current.linkLost).toBe('stream_lost');
  });

  it('reports an expired session (4401) and marks tags session_expired', () => {
    const { result } = hook(fakeApi(new Promise(() => {})));
    const sock = FakeSocket.instances[0];
    act(() => { sock.open(); sock.message(snapshot([liveTag(LEVEL)], 15)); sock.serverClose(4401, 'TOKEN_EXPIRED'); });
    expect(result.current.sessionExpired).toBe(true);
    expect(result.current.streamState).toBe('AUTH_EXPIRED');
    expect([levelOf(result).quality, levelOf(result).qualityReason]).toEqual(['STALE', 'session_expired']);
    expect(result.current.streamDetail).toContain('sign in again');
  });

  it('the watchdog marks tags STALE and reconnects when the engine goes silent', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { result } = hook(fakeApi(new Promise(() => {})));
    const sock = FakeSocket.instances[0];
    act(() => { sock.open(); sock.message(snapshot([liveTag(LEVEL)], 15)); });
    expect(levelOf(result).quality).toBe('GOOD');
    act(() => { vi.advanceTimersByTime(29000); });
    expect(levelOf(result).quality).toBe('GOOD');                                // still inside 2 x 15 s
    act(() => { vi.advanceTimersByTime(1500); });
    expect(result.current.streamState).toBe('RECONNECTING');
    expect(levelOf(result).quality).toBe('STALE');
    expect(result.current.streamDetail).toContain('No data from the engine');
    act(() => { vi.advanceTimersByTime(5000); });                                 // backoff elapsed: new socket
    expect(FakeSocket.instances.length).toBe(2);
  });

  it('ignores a REST /live answer that arrives after the stream snapshot', async () => {
    const rest = deferred<LiveSnapshot>();
    const { result } = hook(fakeApi(rest.promise));
    const sock = FakeSocket.instances[0];
    act(() => { sock.open(); sock.message(snapshot([liveTag(LEVEL, { value: 4.1 })], 15)); });
    await act(async () => {
      rest.resolve({ projectId: PROJECT, serverTime: NOW, staleAfterSeconds: 90, simulator: { running: false },
                     tags: [liveTag(LEVEL, { value: 1.0 })], byAlias: {} });
      await rest.promise;
    });
    expect(levelOf(result).value).toBe(4.1);
  });

  it('still uses a REST /live answer that arrives before any snapshot', async () => {
    const rest = deferred<LiveSnapshot>();
    const { result } = hook(fakeApi(rest.promise));
    await act(async () => {
      rest.resolve({ projectId: PROJECT, serverTime: NOW, staleAfterSeconds: 90, simulator: { running: false },
                     tags: [liveTag(LEVEL, { value: 1.0 })], byAlias: {} });
      await rest.promise;
    });
    expect(levelOf(result).value).toBe(1.0);
    expect(levelOf(result).quality).toBe('STALE');                                // not CONNECTED yet: never GOOD
  });
});

// ─── App: overlay, link-lost banner, simulator 409 ───────────────────────────

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function engineFetch() {
  return vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/health')) return json({ status: 'ok', dependencies: { mongodb: { status: 'ok' } } });
    if (path.endsWith('/me')) return json({ id: 'u1', name: 'Eng', role: 'engineer', canAccessScada: true });
    if (path.endsWith('/projects')) return json([{ id: PROJECT, name: 'PH-01', description: null, schemaVersion: 1, createdAt: 'x', updatedAt: 'x' }]);
    if (path.endsWith('/plc-tags')) return json([]);
    if (path.endsWith('/live')) return json({ projectId: PROJECT, serverTime: NOW, staleAfterSeconds: 90, simulator: { running: false }, tags: [], byAlias: {} });
    if (path.endsWith('/simulator/start') && init?.method === 'POST') {
      return json({ detail: { code: 'LIVE_INGEST_ACTIVE', message: 'A live PLC gateway sent data to this project within the last 90 s' } }, 409);
    }
    return json({ detail: { code: 'NOT_MOCKED', message: path } }, 404);
  });
}

async function renderConnectedApp() {
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', engineFetch());
  setToken(TOKEN);
  render(<ErrorBoundary area="Pump House HMI"><App /></ErrorBoundary>);
  await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
  const sock = FakeSocket.instances.at(-1)!;
  await act(async () => { sock.open(); sock.message(snapshot([liveTag(LEVEL)], 15)); });
  return sock;
}

describe('App', () => {
  it('blocks the screen with a Session Expired overlay on 4401', async () => {
    const sock = await renderConnectedApp();
    expect(screen.queryByTestId('session-expired')).toBeNull();
    expect(screen.getByTestId('live-area').getAttribute('data-link')).toBe('live');
    await act(async () => { sock.serverClose(4401, 'TOKEN_EXPIRED'); });
    const overlay = screen.getByTestId('session-expired');
    expect(overlay.getAttribute('role')).toBe('alertdialog');
    expect(overlay.textContent).toContain('Session Expired — Please Sign In Again');
    expect(screen.getByTestId('live-area').getAttribute('data-link')).toBe('session_expired');
    expect(screen.getByTestId('live-area').className).toContain('link-lost');
    expect(screen.getByTestId('ws-state').textContent).toBe('WS SESSION EXPIRED');
    fireEvent.click(screen.getByTestId('session-expired-signin'));
    await waitFor(() => expect(screen.queryByTestId('session-expired')).toBeNull());
    expect(screen.getByText(/Session expired\. Sign in again/)).toBeTruthy();
  });

  it('shows the NO LIVE LINK banner and greys the live area after a drop', async () => {
    const sock = await renderConnectedApp();
    expect(screen.queryByTestId('link-lost-banner')).toBeNull();
    await act(async () => { sock.serverClose(1006); });
    expect(screen.getByTestId('link-lost-banner').textContent).toContain('NO LIVE LINK');
    expect(screen.getByTestId('live-area').getAttribute('data-link')).toBe('stream_lost');
    expect(screen.queryByTestId('session-expired')).toBeNull();
  });

  it('explains the 409 when the simulator is started on a live project', async () => {
    await renderConnectedApp();
    await act(async () => { fireEvent.click(screen.getByTestId('sim-toggle')); });
    await waitFor(() => expect(screen.getByText(/Simulator not started: this is a LIVE project/)).toBeTruthy());
    expect(screen.getByTestId('sim-toggle').textContent).toContain('Start Simulator');   // still stopped
  });
});

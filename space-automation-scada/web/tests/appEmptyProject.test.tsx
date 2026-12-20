// Regression: a signed-in user loading the HMI with an existing, EMPTY "PH-01 Main Pumping Station"
// project (no PLC, no tags) crashed to a blank screen with
//   TypeError: this.o.createSocket is not a function
// because useLive passed `createSocket: undefined` and `{...defaults, ...options}` overwrote the default.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { ErrorBoundary } from '../src/components/ErrorBoundary';
import { LiveStreamClient } from '../src/lib/liveStream';
import { setToken, clearToken } from '../src/lib/session';
import { FakeSocket, PROJECT } from './fixtures';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const exp = Math.floor(Date.now() / 1000) + 900;
const TOKEN = `h.${btoa(JSON.stringify({ _id: 'u1', type: 'access', exp })).replace(/=+$/, '')}.s`;

function engineFetch() {
  return vi.fn(async (url: RequestInfo | URL) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/health')) return json({ status: 'ok', dependencies: { mongodb: { status: 'ok' } } });
    if (path.endsWith('/me')) return json({ id: 'u1', name: 'SCADA Dev Admin', role: 'admin', canAccessScada: true });
    if (path.endsWith('/projects')) return json([{ id: PROJECT, name: 'PH-01 Main Pumping Station', description: null, schemaVersion: 1, createdAt: 'x', updatedAt: 'x' }]);
    if (path.endsWith('/plc-tags')) return json([]);
    if (path.endsWith('/live')) return json({ projectId: PROJECT, serverTime: 'now', staleAfterSeconds: 90, simulator: { running: false }, tags: [], byAlias: {} });
    return json({ detail: { code: 'NOT_MOCKED', message: path } }, 404);
  });
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket); // the real default factory path: `new WebSocket(url)`
});
afterEach(() => { cleanup(); clearToken(); vi.unstubAllGlobals(); });

describe('regression: empty PH-01 project must not crash the HMI', () => {
  it('LiveStreamClient falls back to the default factory when options carry explicit undefined', () => {
    const client = new LiveStreamClient({ url: 'ws://127.0.0.1:8001/s', getToken: () => 't', onMessage: () => {},
      createSocket: undefined, setTimer: undefined, clearTimer: undefined, random: undefined, baseDelayMs: undefined, maxDelayMs: undefined });
    expect(() => client.start()).not.toThrow();
    expect(FakeSocket.instances).toHaveLength(1);
    FakeSocket.instances[0].serverClose(1006); // reconnect path uses the default timer
    expect(client.state).toBe('RECONNECTING');
    client.stop();
  });

  it('renders the signed-in app, mimic and empty-project hint for a project with no PLC or tags', async () => {
    vi.stubGlobal('fetch', engineFetch());
    setToken(TOKEN);
    render(<ErrorBoundary area="Pump House HMI"><App /></ErrorBoundary>);
    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
    const sock = FakeSocket.instances.at(-1)!;
    expect(sock.url).toBe(`ws://127.0.0.1:8001/api/v1/scada/projects/${PROJECT}/stream`);
    await act(async () => {
      sock.open();
      sock.message({ type: 'snapshot', projectId: PROJECT, serverTime: 'now', staleAfterSeconds: 90, simulator: { running: false }, tags: [] });
    });
    expect(JSON.parse(sock.sent[0])).toEqual({ type: 'auth', token: TOKEN });
    expect(screen.queryByTestId('error-boundary')).toBeNull();
    expect(screen.getByTestId('pump-house-mimic')).toBeTruthy();
    expect(screen.getByTestId('mimic-empty').textContent).toContain('no PLC tags yet');
    expect(screen.getByTestId('state-P-01').textContent).toBe('STALE');
    expect(screen.getByTestId('ws-state').textContent).toBe('WS CONNECTED');
    expect(screen.getByTestId('engine-health').textContent).toContain('ENGINE OK');
    expect((screen.getByTestId('project-select') as HTMLSelectElement).value).toBe(PROJECT);
  });

  it('survives an unexpected health body shape', async () => {
    const f = engineFetch();
    f.mockImplementation(async (url: RequestInfo | URL) => (String(url).endsWith('/health') ? json({ detail: 'Not Found' }, 404) : engineFetch()(url)));
    vi.stubGlobal('fetch', f);
    setToken(TOKEN);
    render(<ErrorBoundary><App /></ErrorBoundary>);
    await waitFor(() => expect(screen.getByTestId('engine-health').textContent).toContain('UNKNOWN'));
    expect(screen.queryByTestId('error-boundary')).toBeNull();
  });
});

describe('ErrorBoundary', () => {
  it('shows a readable error card for render and effect errors instead of a blank screen', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    function BadRender(): never { throw new Error('render boom'); }
    function BadEffect() { useEffect(() => { throw new TypeError('effect boom'); }, []); return <div>ok</div>; }
    const { unmount } = render(<ErrorBoundary area="Process mimic"><BadRender /></ErrorBoundary>);
    expect(screen.getByTestId('error-boundary').textContent).toContain('Process mimic hit an unexpected error');
    expect(screen.getByTestId('error-boundary').textContent).toContain('Error: render boom');
    unmount();
    render(<ErrorBoundary><BadEffect /></ErrorBoundary>);
    expect(screen.getByTestId('error-boundary').textContent).toContain('TypeError: effect boom');
    expect(spy).toHaveBeenCalled();
  });
});

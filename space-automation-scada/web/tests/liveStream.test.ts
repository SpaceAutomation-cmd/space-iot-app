import { beforeEach, describe, expect, it } from 'vitest';
import { streamUrl } from '../src/lib/config';
import { LiveStreamClient, backoffDelay, type StreamState } from '../src/lib/liveStream';
import type { StreamMessage } from '../src/lib/types';
import { FakeSocket, PROJECT, liveTag } from './fixtures';

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJfaWQiOiJ1MSIsInR5cGUiOiJhY2Nlc3MifQ.c2lnbmF0dXJl';

function harness(token: string | null = TOKEN) {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const states: { s: StreamState; code?: number }[] = [];
  const messages: StreamMessage[] = [];
  let current = token;
  const client = new LiveStreamClient({
    url: streamUrl('http://127.0.0.1:8001', PROJECT),
    getToken: () => current,
    onMessage: (m) => messages.push(m),
    onState: (s, d) => states.push({ s, code: d?.code }),
    createSocket: (url) => new FakeSocket(url),
    random: () => 0.5,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (h) => { (h as { cleared: boolean }).cleared = true; },
  });
  return { client, timers, states, messages, setToken: (t: string | null) => { current = t; } };
}

beforeEach(() => { FakeSocket.instances = []; });

describe('LiveStreamClient: authentication', () => {
  it('builds a ws:// URL without any token, query string or fragment', () => {
    const url = streamUrl('https://engine.example:8443/', PROJECT);
    expect(url).toBe(`wss://engine.example:8443/api/v1/scada/projects/${PROJECT}/stream`);
    const { client } = harness();
    client.start();
    const sock = FakeSocket.instances[0];
    expect(sock.url).toBe(`ws://127.0.0.1:8001/api/v1/scada/projects/${PROJECT}/stream`);
    expect(sock.url).not.toContain(TOKEN);
    expect(sock.url).not.toMatch(/[?#]|token/i);
  });

  it('refuses a URL that carries a query string', () => {
    expect(() => new LiveStreamClient({ url: 'ws://x/stream?token=abc', getToken: () => TOKEN, onMessage: () => {} })).toThrow();
  });

  it('sends {"type":"auth","token":...} as the very first message after open', () => {
    const { client } = harness();
    client.start();
    const sock = FakeSocket.instances[0];
    expect(sock.sent).toHaveLength(0); // nothing before open
    sock.open();
    expect(sock.sent).toHaveLength(1);
    expect(JSON.parse(sock.sent[0])).toEqual({ type: 'auth', token: TOKEN });
  });

  it('does not open a socket without a token', () => {
    const { client, states } = harness(null);
    client.start();
    expect(FakeSocket.instances).toHaveLength(0);
    expect(states.at(-1)?.s).toBe('DISCONNECTED');
  });
});

describe('LiveStreamClient: messages and state', () => {
  it('reports CONNECTED on snapshot and forwards snapshot / update messages', () => {
    const { client, states, messages } = harness();
    client.start();
    const sock = FakeSocket.instances[0];
    sock.open();
    expect(client.state).toBe('CONNECTING');
    sock.message({ type: 'snapshot', projectId: PROJECT, serverTime: 'x', staleAfterSeconds: 90, simulator: { running: false }, tags: [] });
    expect(client.state).toBe('CONNECTED');
    sock.message({ type: 'update', serverTime: 'y', tags: [liveTag('PH01.Sump.Level')] });
    sock.onmessage?.({ data: 'not json' }); // ignored
    expect(messages.map((m) => m.type)).toEqual(['snapshot', 'update']);
    expect(states.map((s) => s.s)).toEqual(['CONNECTING', 'CONNECTED']);
  });
});

describe('LiveStreamClient: reconnect and clean-up', () => {
  it('reconnects with backoff after an abnormal close, detaching the old socket', () => {
    const { client, timers, states } = harness();
    client.start();
    const first = FakeSocket.instances[0];
    first.open();
    first.serverClose(1006);
    expect(client.state).toBe('RECONNECTING');
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(backoffDelay(0, 1000, 30000, () => 0.5));
    // old socket handlers are gone: late events cannot touch the client
    expect(first.onmessage).toBeNull();
    expect(first.onclose).toBeNull();
    timers[0].fn();
    expect(FakeSocket.instances).toHaveLength(2);
    const second = FakeSocket.instances[1];
    second.open();
    expect(JSON.parse(second.sent[0]).type).toBe('auth');
    second.serverClose(1011);
    expect(timers[1].ms).toBeGreaterThan(timers[0].ms); // exponential
    expect(states.filter((s) => s.s === 'RECONNECTING').length).toBe(3);
  });

  it('uses the refreshed token on reconnect', () => {
    const h = harness();
    h.client.start();
    FakeSocket.instances[0].serverClose(1006);
    h.setToken('new.token.value');
    h.timers[0].fn();
    FakeSocket.instances[1].open();
    expect(JSON.parse(FakeSocket.instances[1].sent[0]).token).toBe('new.token.value');
  });

  // 4401 (session expired / rejected) has its own terminal state so the HMI can block the screen.
  it.each([[4401, 'AUTH_EXPIRED'], [4403, 'DISCONNECTED'], [4404, 'DISCONNECTED']] as const)(
    'stops reconnecting after terminal close %i (%s)', (code, final) => {
      const { client, timers, states } = harness();
      client.start();
      FakeSocket.instances[0].open();
      FakeSocket.instances[0].serverClose(code);
      expect(timers).toHaveLength(0);
      expect(client.state).toBe(final);
      expect(states.at(-1)).toEqual({ s: final, code });
    });

  it('stop() cancels a pending reconnect and closes the live socket', () => {
    const { client, timers } = harness();
    client.start();
    FakeSocket.instances[0].serverClose(1006);
    client.stop();
    expect(timers[0].cleared).toBe(true);
    expect(client.state).toBe('DISCONNECTED');

    client.start();
    const sock = FakeSocket.instances[1];
    sock.open();
    client.stop();
    expect(sock.closedWith?.code).toBe(1000);
    expect(sock.onclose).toBeNull();
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('backoff is capped', () => {
    expect(backoffDelay(20, 1000, 30000, () => 1)).toBe(30000);
    expect(backoffDelay(0, 1000, 30000, () => 0)).toBe(500);
  });
});

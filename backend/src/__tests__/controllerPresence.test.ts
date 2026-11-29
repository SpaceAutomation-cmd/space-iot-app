/**
 * D3.3 presence tracker: pure in-memory session bookkeeping (no broker, no database).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PresenceTracker, publicPresence, toStored, entryFromStored, UNAVAILABLE_PRESENCE,
} from '../services/controllerPresence';
import {
  PRESENCE_FLAP_THRESHOLD, PRESENCE_FLAP_WINDOW_MS, PRESENCE_HISTORY_WINDOW_MS, PRESENCE_TAKEOVER_SETTLE_MS,
} from '../services/controllerProtocol';

const A = 'c4g-aaaaaaaaaaaaaaaa';
const DEV = '65f000000000000000000001';
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
const client = () => ({}) as object;

describe('presence lifecycle', () => {
  test('a registered controller that never connected is never_connected (never online)', () => {
    const t = new PresenceTracker();
    t.ensure(A, DEV);
    const p = publicPresence(t.get(A), true, T0);
    assert.equal(p.state, 'never_connected');
    assert.equal(p.connectedSince, null);
    assert.equal(p.lastConnectedAt, null);
  });

  test('connect → connected; clean DISCONNECT → disconnected / client_disconnect', () => {
    const t = new PresenceTracker();
    const c = client();
    const ch = t.ready(A, DEV, c, T0);
    assert.deepEqual(ch.events, ['connected']);
    assert.equal(ch.emit, 'now');
    let p = publicPresence(t.get(A), true, T0 + 1000);
    assert.equal(p.state, 'connected');
    assert.equal(p.connectedSince, new Date(T0).toISOString());
    assert.equal(p.connectCount, 1);

    const closed = t.closed(c, true, T0 + 5000);
    assert.deepEqual(closed?.events, ['disconnected']);
    p = publicPresence(t.get(A), true, T0 + 5000);
    assert.equal(p.state, 'disconnected');
    assert.equal(p.lastDisconnectReason, 'client_disconnect');
    assert.equal(p.connectedSince, null);
    assert.equal(p.lastConnectedAt, new Date(T0).toISOString());
  });

  test('disconnect reasons: keepalive timeout, connection error, connection lost', () => {
    const t = new PresenceTracker();
    const k = client();
    t.ready(A, DEV, k, T0);
    t.keepaliveTimeout(k);
    t.clientError(k);           // Aedes emits clientError right after keepaliveTimeout: first reason wins
    t.closed(k, false, T0 + 1);
    assert.equal(t.get(A)?.lastDisconnectReason, 'keepalive_timeout');

    const e = client();
    t.ready(A, DEV, e, T0 + 2);
    t.clientError(e);
    t.closed(e, false, T0 + 3);
    assert.equal(t.get(A)?.lastDisconnectReason, 'connection_error');

    const l = client();
    t.ready(A, DEV, l, T0 + 4);
    t.closed(l, false, T0 + 5);
    assert.equal(t.get(A)?.lastDisconnectReason, 'connection_lost');
  });

  test('a session close is processed once; unknown clients are ignored', () => {
    const t = new PresenceTracker();
    const c = client();
    t.ready(A, DEV, c, T0);
    assert.ok(t.closed(c, true, T0 + 1));
    assert.equal(t.closed(c, true, T0 + 2), null);
    assert.equal(t.closed(client(), true, T0 + 3), null);
  });
});

describe('duplicate client ID (newest session wins)', () => {
  test('Aedes order (auth new → old closes → new ready): one takeover, emit held, ends connected', () => {
    const t = new PresenceTracker();
    const oldC = client(), newC = client();
    t.ready(A, DEV, oldC, T0);
    t.authenticated(A, newC, T0 + 100);
    const closed = t.closed(oldC, false, T0 + 101);
    assert.deepEqual(closed?.events, ['disconnected', 'takeover']);
    assert.equal(closed?.emit, 'hold', 'no "disconnected" flash for a takeover');
    assert.equal(t.get(A)?.lastDisconnectReason, 'session_takeover');

    const ready = t.ready(A, DEV, newC, T0 + 102);
    assert.deepEqual(ready.events, ['connected'], 'takeover is counted once');
    const p = publicPresence(t.get(A), true, T0 + 200);
    assert.equal(p.state, 'connected');
    assert.equal(p.takeoverCount, 1);
    assert.equal(p.connectCount, 2);
  });

  test('late disconnect from the replaced session is ignored', () => {
    const t = new PresenceTracker();
    const oldC = client(), newC = client();
    t.ready(A, DEV, oldC, T0);
    const ready = t.ready(A, DEV, newC, T0 + 10);            // new session ready before old close
    assert.deepEqual(ready.events, ['takeover', 'connected']);
    assert.equal(t.closed(oldC, false, T0 + 20), null);      // late close of the old session
    const p = publicPresence(t.get(A), true, T0 + 30);
    assert.equal(p.state, 'connected');
    assert.equal(p.takeoverCount, 1);
  });

  test('a replacing session that never becomes ready: sweep publishes the disconnect', () => {
    const t = new PresenceTracker();
    const oldC = client(), newC = client();
    t.ready(A, DEV, oldC, T0);
    t.authenticated(A, newC, T0 + 1);
    t.closed(oldC, false, T0 + 2);
    assert.deepEqual(t.sweep(T0 + 3), []);
    const changes = t.sweep(T0 + 2 + PRESENCE_TAKEOVER_SETTLE_MS);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].emit, 'now');
    assert.equal(publicPresence(t.get(A), true, T0 + 10_000).state, 'disconnected');
  });

  test('a stale takeover hint does not mislabel a later ordinary disconnect', () => {
    const t = new PresenceTracker();
    const c = client();
    t.ready(A, DEV, c, T0);
    t.authenticated(A, client(), T0 + 1);                    // duplicate login that never completed
    t.closed(c, false, T0 + 1 + PRESENCE_TAKEOVER_SETTLE_MS + 1);
    assert.equal(t.get(A)?.lastDisconnectReason, 'connection_lost');
    assert.equal(t.get(A)?.takeoverCount, 0);
  });
});

describe('flapping and rolling counters', () => {
  test(`${PRESENCE_FLAP_THRESHOLD} connections within 10 minutes = flapping; clears when the window passes`, () => {
    const t = new PresenceTracker();
    const events: string[] = [];
    for (let i = 0; i < PRESENCE_FLAP_THRESHOLD; i++) {
      const c = client();
      events.push(...t.ready(A, DEV, c, T0 + i * 60_000).events);
      t.closed(c, false, T0 + i * 60_000 + 1000);
    }
    assert.equal(events.filter((e) => e === 'flapping_started').length, 1);
    assert.equal(publicPresence(t.get(A), true, T0 + 5 * 60_000).flapping, true);

    assert.deepEqual(t.sweep(T0 + 5 * 60_000), [], 'still inside the window');
    const cleared = t.sweep(T0 + PRESENCE_FLAP_WINDOW_MS + 1);
    assert.deepEqual(cleared[0]?.events, ['flapping_cleared']);
    assert.equal(publicPresence(t.get(A), true, T0 + PRESENCE_FLAP_WINDOW_MS + 1).flapping, false);
  });

  test('four connections in 10 minutes is not flapping', () => {
    const t = new PresenceTracker();
    for (let i = 0; i < PRESENCE_FLAP_THRESHOLD - 1; i++) {
      const c = client();
      t.ready(A, DEV, c, T0 + i * 1000);
      t.closed(c, false, T0 + i * 1000 + 500);
    }
    assert.equal(t.get(A)?.flapping, false);
  });

  test('"last hour" counters roll off; lifetime counters do not', () => {
    const t = new PresenceTracker();
    const c = client();
    t.ready(A, DEV, c, T0);
    t.authFailure(A, DEV, 'bad_credentials', T0);
    let p = publicPresence(t.get(A), true, T0 + 1);
    assert.equal(p.connectsLastHour, 1);
    assert.equal(p.authFailuresLastHour, 1);
    p = publicPresence(t.get(A), true, T0 + PRESENCE_HISTORY_WINDOW_MS + 1);
    assert.equal(p.connectsLastHour, 0);
    assert.equal(p.authFailuresLastHour, 0);
    assert.equal(p.connectCount, 1);
    assert.equal(p.authFailureCount, 1);
    assert.equal(p.lastAuthFailureReason, 'bad_credentials');
  });

  test('window arrays stay bounded under a reconnect storm', () => {
    const t = new PresenceTracker();
    for (let i = 0; i < 1000; i++) {
      const c = client();
      t.ready(A, DEV, c, T0 + i);
      t.closed(c, false, T0 + i);
    }
    assert.ok((t.get(A)?.connects.length ?? 0) <= 200);
    assert.equal(t.get(A)?.connectCount, 1000);
  });
});

describe('never fake online', () => {
  test('a stored "connected" record is never shown as connected without a live session', () => {
    const e = entryFromStored(A, DEV, { state: 'connected', lastConnectedAt: new Date(T0) });
    assert.equal(publicPresence(e, true, T0).state, 'disconnected');
  });

  test('startup normalizes a stored session to disconnected / backend_restart (local mode)', () => {
    const t = new PresenceTracker();
    const dirty = t.load(A, DEV, { state: 'connected', lastConnectedAt: new Date(T0 - 1000), connectCount: 7 }, true, T0);
    assert.equal(dirty, true);
    const p = publicPresence(t.get(A), true, T0);
    assert.equal(p.state, 'disconnected');
    assert.equal(p.lastDisconnectReason, 'backend_restart');
    assert.equal(p.connectCount, 7, 'lifetime counters survive a restart');
    assert.equal(toStored(t.get(A)!).state, 'disconnected');
  });

  test('stored records with no connection history load as never_connected', () => {
    const t = new PresenceTracker();
    assert.equal(t.load(A, DEV, undefined, true, T0), false);
    assert.equal(publicPresence(t.get(A), true, T0).state, 'never_connected');
  });

  test('unsupported broker mode → unavailable with no data', () => {
    const t = new PresenceTracker();
    t.ready(A, DEV, client(), T0);
    assert.deepEqual(publicPresence(t.get(A), false, T0), UNAVAILABLE_PRESENCE);
    assert.equal(publicPresence(undefined, true, T0).state, 'unavailable');
  });

  test('stored and public shapes carry no address or secret fields', () => {
    const t = new PresenceTracker();
    t.ready(A, DEV, client(), T0);
    const keys = [...Object.keys(toStored(t.get(A)!)), ...Object.keys(publicPresence(t.get(A), true, T0))];
    for (const k of keys) assert.ok(!/ip|addr|pass|hash|secret|token|username/i.test(k), k);
  });

  test('invalid stored values are dropped, not trusted', () => {
    const e = entryFromStored(A, DEV, { state: 'online' as any, lastDisconnectReason: 'x' as any, connectCount: -5 as any });
    const p = publicPresence(e, true, T0);
    assert.equal(p.state, 'never_connected');
    assert.equal(p.lastDisconnectReason, null);
    assert.equal(p.connectCount, 0);
  });
});

// Unit tests for frontend/src/lib/controllerPresence.ts (D3.3 MQTT connection presence).
// Run: npm test   (Node built-in test runner + native TypeScript type stripping)
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  pickPresence, describePresence, formatDisconnectReason, formatAuthFailureReason, UNAVAILABLE_PRESENCE,
} from '../src/lib/controllerPresence.ts';

const T = '2026-01-01T12:00:00.000Z';
const base = {
  supported: true, state: 'connected', connectedSince: T, lastConnectedAt: T, lastDisconnectedAt: null,
  lastDisconnectReason: null, lastAuthFailureAt: null, lastAuthFailureReason: null, authFailureCount: 0,
  authFailuresLastHour: 0, connectCount: 1, connectsLastHour: 1, takeoverCount: 0, lastTakeoverAt: null, flapping: false,
};

describe('pickPresence (safe copy)', () => {
  test('copies only the known fields', () => {
    const p = pickPresence({ ...base, password: 'x', mqttPasswordHash: 'scrypt$…', ip: '10.0.0.1', remoteAddress: '1.2.3.4' });
    assert.deepEqual(Object.keys(p).sort(), Object.keys(UNAVAILABLE_PRESENCE).sort());
    assert.ok(!JSON.stringify(p).includes('10.0.0.1'));
    assert.equal(p.state, 'connected');
  });

  test('missing, malformed or unsupported presence → unavailable (never online)', () => {
    for (const raw of [undefined, null, 'connected', {}, { state: 'connected' }, { supported: false, state: 'connected' }, { supported: true, state: 'online' }]) {
      const p = pickPresence(raw);
      assert.equal(p.state, 'unavailable', JSON.stringify(raw));
      assert.equal(p.supported, false);
    }
  });

  test('unknown reasons and bad counters are dropped', () => {
    const p = pickPresence({ ...base, state: 'disconnected', lastDisconnectReason: '<script>', lastAuthFailureReason: 'nope', connectCount: -3, takeoverCount: 'x', lastConnectedAt: 'not a date' });
    assert.equal(p.lastDisconnectReason, null);
    assert.equal(p.lastAuthFailureReason, null);
    assert.equal(p.connectCount, 0);
    assert.equal(p.takeoverCount, 0);
    assert.equal(p.lastConnectedAt, null);
  });

  test('connectedSince is only kept while connected', () => {
    assert.equal(pickPresence({ ...base, state: 'disconnected' }).connectedSince, null);
  });
});

describe('describePresence (badge labels)', () => {
  test('never connected → "Awaiting first connection"', () => {
    const d = describePresence(pickPresence({ ...base, state: 'never_connected', connectedSince: null, lastConnectedAt: null, connectCount: 0 }));
    assert.equal(d.key, 'awaiting');
    assert.equal(d.label, 'Awaiting first connection');
  });

  test('connected / disconnected with a reason', () => {
    assert.equal(describePresence(pickPresence(base)).label, 'Connected');
    const d = describePresence(pickPresence({ ...base, state: 'disconnected', lastDisconnectReason: 'keepalive_timeout' }));
    assert.equal(d.key, 'disconnected');
    assert.match(d.description, /Keepalive timeout/);
  });

  test('flapping is flagged without hiding the connection state', () => {
    assert.equal(describePresence(pickPresence({ ...base, flapping: true })).label, 'Connected · unstable');
    assert.equal(describePresence(pickPresence({ ...base, state: 'disconnected', flapping: true })).key, 'flapping');
  });

  test('cloud / AWS mode → "Not available"', () => {
    const d = describePresence(pickPresence({ supported: false, state: 'unavailable' }));
    assert.equal(d.key, 'unavailable');
    assert.equal(d.label, 'Not available');
    assert.match(d.description, /not available in this broker mode/i);
    assert.equal(describePresence(undefined).key, 'unavailable');
  });

  test('reason formatters cover every backend category', () => {
    for (const r of ['client_disconnect', 'keepalive_timeout', 'connection_error', 'connection_lost', 'session_takeover', 'backend_restart']) {
      assert.ok(formatDisconnectReason(r), r);
    }
    for (const r of ['identity_mismatch', 'missing_credentials', 'unknown_controller', 'credentials_not_issued', 'bad_credentials', 'internal_error']) {
      assert.ok(formatAuthFailureReason(r), r);
    }
    assert.equal(formatDisconnectReason(null), null);
    assert.equal(formatDisconnectReason('x'), null);
  });
});

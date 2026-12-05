// Unit tests for frontend/src/lib/dashboard.ts (Dashboard 2.0 pure logic).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  summarizeControllers, percent, projectsOf, sortForAttention, assessHealth,
  activityFromLog, activityFromPresence, activityFromLink, activityFromCommand, mergeActivity, relativeTime,
} from '../src/lib/dashboard.ts';

const row = (over = {}) => ({
  id: 'd1', name: 'A', assetId: null, project: 'P1', site: 'S1', link: 'live', ageMs: 1000,
  presenceState: 'connected', firmware: null, signal: null, ...over,
});
const T = '2026-01-01T12:00:00.000Z';

describe('controller KPIs', () => {
  test('counts by telemetry link state and sites (active = has a live controller)', () => {
    const s = summarizeControllers([
      row(), row({ id: 'd2', link: 'stale' }), row({ id: 'd3', link: 'offline', site: 'S2' }),
      row({ id: 'd4', link: 'provisioning', project: null, site: null }),
    ]);
    assert.deepEqual(s, { total: 4, online: 1, stale: 1, offline: 1, awaiting: 1, sites: 2, activeSites: 1 });
  });
  test('the same site name in two projects is two sites', () => {
    assert.equal(summarizeControllers([row(), row({ id: 'x', project: 'P2' })]).sites, 2);
  });
  test('percent is null (not 0) without a denominator', () => {
    assert.equal(percent(0, 0), null);
    assert.equal(percent(1, 3), 33);
  });
  test('projects are distinct and sorted; attention order puts offline first', () => {
    assert.deepEqual(projectsOf([row({ project: 'b' }), row({ project: 'a' }), row({ project: null }), row({ project: 'a' })]), ['a', 'b']);
    const sorted = sortForAttention([row({ name: 'z', link: 'live' }), row({ name: 'y', link: 'offline' }), row({ name: 'x', link: 'provisioning' }), row({ name: 'w', link: 'stale' })]);
    assert.deepEqual(sorted.map((r) => r.link), ['offline', 'stale', 'provisioning', 'live']);
  });
});

describe('explainable health (no invented score)', () => {
  const ctrl = (o = {}) => ({ total: 2, online: 2, stale: 0, offline: 0, awaiting: 0, sites: 1, activeSites: 1, ...o });
  test('nothing monitored → unknown, never "100% healthy"', () => {
    const h = assessHealth({ controllers: ctrl({ total: 0, online: 0 }), brokerConnected: null, valveAlarms: 0, devicesOnline: 0, devicesTotal: 0 });
    assert.equal(h.level, 'unknown');
    assert.equal(h.label, 'No monitored assets');
  });
  test('all reporting → healthy with a reason', () => {
    const h = assessHealth({ controllers: ctrl(), brokerConnected: true, valveAlarms: 0, devicesOnline: null, devicesTotal: null });
    assert.equal(h.level, 'healthy');
    assert.deepEqual(h.reasons, ['All monitored assets are reporting']);
  });
  test('partial offline / stale / alarms → degraded with each reason listed', () => {
    const h = assessHealth({ controllers: ctrl({ online: 0, offline: 1, stale: 1 }), brokerConnected: true, valveAlarms: 2, devicesOnline: 1, devicesTotal: 3 });
    assert.equal(h.level, 'degraded');
    assert.deepEqual(h.reasons, ['1 controller offline', '1 controller with delayed telemetry', '2 unacknowledged valve alarms', '2 of 3 network devices not online']);
  });
  test('all controllers offline or broker down → critical', () => {
    assert.equal(assessHealth({ controllers: ctrl({ online: 0, offline: 2 }), brokerConnected: true, valveAlarms: 0, devicesOnline: null, devicesTotal: null }).level, 'critical');
    const b = assessHealth({ controllers: ctrl(), brokerConnected: false, valveAlarms: null, devicesOnline: null, devicesTotal: null });
    assert.equal(b.level, 'critical');
    assert.match(b.reasons[0], /MQTT broker/);
  });
  test('unavailable inputs (null) are ignored, not treated as zero problems or zero devices', () => {
    const h = assessHealth({ controllers: null, brokerConnected: null, valveAlarms: null, devicesOnline: null, devicesTotal: 4 });
    assert.equal(h.level, 'healthy');
  });
});

describe('activity feed', () => {
  test('log records map to safe titles; malformed records are dropped', () => {
    const a = activityFromLog({ id: 'l1', action: 'CONTROLLER_MQTT_DISCONNECTED', deviceId: 'd1', timestamp: T, details: { disconnectReason: 'keepalive_timeout' } });
    assert.equal(a.title, 'Controller disconnected');
    assert.equal(a.detail, 'keepalive timeout');
    assert.equal(a.severity, 'warning');
    const c = activityFromLog({ id: 'l2', action: 'CONTROLLER_COMMAND_ISSUED', deviceId: 'd1', timestamp: T, details: { channel: 'AO1', requestedValue: 1.65 } });
    assert.equal(c.detail, 'AO1 → 1.65 V');
    const s = activityFromLog({ id: 'l3', action: 'CONTROLLER_MQTT_CONNECTED', deviceId: 'd1', timestamp: T, details: { summary: true, counts: { connected: 3, disconnected: 2 } } });
    assert.equal(s.detail, '5 events within 1 min');
    for (const bad of [null, {}, { id: 1 }, { id: 'x', action: 'A', deviceId: 'd', timestamp: 'nope' }]) assert.equal(activityFromLog(bad), null);
  });
  test('presence transitions: connect, reconnect, disconnect, flapping; no change → nothing', () => {
    assert.equal(activityFromPresence('d', { state: 'never_connected' }, { state: 'connected' }, T).title, 'Controller connected');
    assert.equal(activityFromPresence('d', { state: 'disconnected' }, { state: 'connected' }, T).title, 'Controller reconnected');
    assert.equal(activityFromPresence('d', { state: 'connected' }, { state: 'disconnected', lastDisconnectReason: 'connection_lost' }, T).detail, 'connection lost');
    assert.equal(activityFromPresence('d', { state: 'connected', flapping: false }, { state: 'connected', flapping: true }, T).severity, 'critical');
    assert.equal(activityFromPresence('d', { state: 'connected' }, { state: 'connected' }, T), null);
    assert.equal(activityFromPresence('d', { state: 'connected' }, { state: 'unavailable' }, T), null);
  });
  test('link transitions: only offline and restored are events', () => {
    assert.equal(activityFromLink('d', 'live', 'offline', T).kind, 'telemetry_lost');
    assert.equal(activityFromLink('d', 'offline', 'live', T).title, 'Communication restored');
    assert.equal(activityFromLink('d', 'live', 'stale', T), null);
    assert.equal(activityFromLink('d', undefined, 'offline', T), null);
  });
  test('command updates: meaningful states only; SENT is not an event', () => {
    assert.equal(activityFromCommand('d', { commandId: 'c', status: 'CONFIRMED', channel: 'DO1', requestedValue: 1 }, T).detail, 'DO1 → ON');
    assert.equal(activityFromCommand('d', { commandId: 'c', status: 'SENT' }, T), null);
    assert.equal(activityFromCommand('d', { status: 'CONFIRMED' }, T), null);
  });
  test('merge: newest first, bounded, no exact or near duplicates (live vs logged)', () => {
    const live = activityFromPresence('d', { state: 'disconnected' }, { state: 'connected' }, T);
    const logged = activityFromLog({ id: 'l9', action: 'CONTROLLER_MQTT_CONNECTED', deviceId: 'd', timestamp: '2026-01-01T12:00:02.000Z' });
    let list = mergeActivity([], live);
    list = mergeActivity(list, live);
    list = mergeActivity(list, logged);
    assert.equal(list.length, 1, 'same device + kind within 5 s is one event');
    const many = Array.from({ length: 40 }, (_, i) => activityFromLog({ id: `x${i}`, action: 'CONTROLLER_REGISTERED', deviceId: `d${i}`, timestamp: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }));
    const merged = many.reduce((acc, a) => mergeActivity(acc, a, 30), []);
    assert.equal(merged.length, 30);
    assert.equal(merged[0].deviceId, 'd39');
  });
  test('relative time', () => {
    const now = Date.parse(T);
    assert.equal(relativeTime(T, now + 10_000), 'just now');
    assert.equal(relativeTime(T, now + 5 * 60_000), '5 min ago');
    assert.equal(relativeTime(T, now + 3 * 3600_000), '3 h ago');
  });
});

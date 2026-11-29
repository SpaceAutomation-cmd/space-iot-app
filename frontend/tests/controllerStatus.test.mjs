// Unit tests for frontend/src/lib/controllerStatus.ts (pure helpers).
// Run: npm test   (Node >= 22.6 built-in test runner + native TypeScript type stripping;
// no extra dependencies)
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_THRESHOLDS, currentAgeMs, linkStateFromAge, countLinkStates, formatAge,
  formatUptime, formatSignal, matchesSearch, describeApiError,
  formatVolts, buildAiSeries, isIsolatedPoint, buildStepSegments, appendLivePoint,
  restartAgeFromSnapshot, pickThresholds, HISTORY_GAP_MS, HISTORY_SAMPLE_INTERVAL_MS, HISTORY_RANGES,
} from '../src/lib/controllerStatus.ts';

describe('thresholds stay in sync with the backend', () => {
  test('defaults match backend controllerProtocol (6 s live, 30 s offline, AO 0–3.3 V)', () => {
    assert.deepEqual(DEFAULT_THRESHOLDS, { liveMaxAgeMs: 6000, offlineAfterMs: 30000, aoMinV: 0, aoMaxV: 3.3 });
  });

  test('pickThresholds copies only display fields and falls back safely', () => {
    const t = pickThresholds({ liveMaxAgeMs: 6000, offlineAfterMs: 30000, aoMinV: 0, aoMaxV: 3.3, commandTimeoutMs: 15000, aoConfirmToleranceV: 0.02 });
    assert.deepEqual(Object.keys(t).sort(), ['aoMaxV', 'aoMinV', 'liveMaxAgeMs', 'offlineAfterMs']);
    assert.deepEqual(pickThresholds(undefined), DEFAULT_THRESHOLDS);
    assert.deepEqual(pickThresholds({ liveMaxAgeMs: 'x', aoMinV: 5, aoMaxV: 1 }), DEFAULT_THRESHOLDS);
  });

  test('history constants match backend sampling (60 s interval, gap = 2×)', () => {
    assert.equal(HISTORY_SAMPLE_INTERVAL_MS, 60000);
    assert.equal(HISTORY_GAP_MS, 120000);
    assert.deepEqual(Object.keys(HISTORY_RANGES), ['1h', '6h', '24h']);
  });
});

const sample = (t, ai1, ai2, di = [false, false, false, false], dout = [false, false, false, false]) =>
  ({ t, di, do: dout, aiV: [ai1, ai2], aoV: [0, 0] });

describe('AI history series (no interpolation across gaps)', () => {
  test('consecutive samples within 2× interval stay connected; larger gaps insert a break', () => {
    const s = [sample(0, 1, 2), sample(60_000, 1.1, 2.1), sample(120_000, 1.2, 2.2), sample(600_000, 1.5, 2.5)];
    const out = buildAiSeries(s);
    assert.equal(out.length, 5);
    assert.deepEqual(out[3], { t: 120_001, ai1: null, ai2: null });
    assert.equal(out[4].ai1, 1.5);
  });

  test('unsorted input is sorted; non-finite values become null (never invented)', () => {
    const out = buildAiSeries([sample(60_000, Number.NaN, 2), sample(0, 1, Infinity)]);
    assert.deepEqual(out.map((p) => p.t), [0, 60_000]);
    assert.equal(out[0].ai2, null);
    assert.equal(out[1].ai1, null);
  });

  test('isolated samples are detected so they can be drawn as dots', () => {
    const out = buildAiSeries([sample(0, 1, 1), sample(500_000, 2, 2), sample(1_000_000, 3, 3), sample(1_060_000, 4, 4)]);
    const idx = out.findIndex((p) => p.t === 500_000);
    assert.equal(isIsolatedPoint(out, idx, 'ai1'), true);
    assert.equal(isIsolatedPoint(out, out.length - 1, 'ai1'), false);
  });
});

describe('DI/DO step segments', () => {
  const ch = { kind: 'do', index: 0 };
  test('states hold until the next sample; leading/trailing time without data is a gap', () => {
    const s = [sample(100_000, 0, 0, undefined, [true, false, false, false]), sample(160_000, 0, 0, undefined, [false, false, false, false])];
    const seg = buildStepSegments(s, ch, 0, 400_000);
    assert.deepEqual(seg, [
      { start: 0, end: 100_000, value: null },
      { start: 100_000, end: 160_000, value: true },
      { start: 160_000, end: 220_000, value: false },   // held for one interval after the last sample
      { start: 220_000, end: 400_000, value: null },
    ]);
  });

  test('a gap longer than 2× interval between samples is shown as missing data', () => {
    const on = [true, false, false, false];
    const seg = buildStepSegments([sample(0, 0, 0, undefined, on), sample(500_000, 0, 0, undefined, on)], ch, 0, 560_000);
    assert.deepEqual(seg.map((x) => x.value), [true, null, true]);
    assert.equal(seg[0].end, 60_000);
  });

  test('equal adjacent states merge; segments are clipped to the range', () => {
    const on = [true, false, false, false];
    const seg = buildStepSegments([sample(-30_000, 0, 0, undefined, on), sample(30_000, 0, 0, undefined, on), sample(90_000, 0, 0, undefined, on)], ch, 0, 150_000);
    assert.deepEqual(seg, [{ start: 0, end: 150_000, value: true }]);
  });

  test('no samples → a single gap across the whole range', () => {
    assert.deepEqual(buildStepSegments([], { kind: 'di', index: 2 }, 0, 1000), [{ start: 0, end: 1000, value: null }]);
  });
});

describe('live buffer & restart age', () => {
  test('appendLivePoint caps length and ignores duplicate/old timestamps', () => {
    let b = [];
    for (let i = 0; i < 5; i++) b = appendLivePoint(b, { t: i, ai1: i, ai2: i }, 3);
    assert.deepEqual(b.map((p) => p.t), [2, 3, 4]);
    assert.equal(appendLivePoint(b, { t: 4, ai1: 9, ai2: 9 }, 3), b);
    assert.equal(appendLivePoint(b, { t: 1, ai1: 9, ai2: 9 }, 3), b);
  });

  test('restart age uses only server timestamps (clock-skew safe)', () => {
    assert.equal(restartAgeFromSnapshot('2026-01-01T10:10:00Z', 5000, '2026-01-01T10:00:00Z'), 600_000 + 5000);
    assert.equal(restartAgeFromSnapshot(null, 5000, '2026-01-01T10:00:00Z'), null);
    assert.equal(restartAgeFromSnapshot('2026-01-01T10:10:00Z', null, '2026-01-01T10:00:00Z'), null);
    assert.equal(restartAgeFromSnapshot('2026-01-01T10:10:00Z', 1000, null), null);
    assert.equal(restartAgeFromSnapshot('bad', 1000, 'bad'), null);
  });

  test('formatVolts: fixed decimals, never invents values', () => {
    assert.equal(formatVolts(1.23456, 3), '1.235 V');
    assert.equal(formatVolts(1.6565, 2), '1.66 V');
    for (const v of [null, undefined, Number.NaN, Infinity]) assert.equal(formatVolts(v, 2), null);
  });
});

describe('link state (skew-free)', () => {
  test('boundaries', () => {
    assert.equal(linkStateFromAge(null), 'provisioning');
    assert.equal(linkStateFromAge(0), 'live');
    assert.equal(linkStateFromAge(6000), 'live');
    assert.equal(linkStateFromAge(6001), 'stale');
    assert.equal(linkStateFromAge(30000), 'stale');
    assert.equal(linkStateFromAge(30001), 'offline');
    assert.equal(linkStateFromAge(Number.NaN), 'provisioning');
  });

  test('uses backend-provided thresholds when given', () => {
    assert.equal(linkStateFromAge(8000, { liveMaxAgeMs: 10000, offlineAfterMs: 60000 }), 'live');
  });

  test('age grows with the local monotonic clock, independent of wall-clock skew', () => {
    const anchor = { ageMs: 2000, anchorMono: 1000 };
    assert.equal(currentAgeMs(anchor, 1000), 2000);
    assert.equal(currentAgeMs(anchor, 5000), 6000);
    assert.equal(linkStateFromAge(currentAgeMs(anchor, 5001)), 'stale');
    assert.equal(currentAgeMs(anchor, 0), 1000);       // never negative
    assert.equal(currentAgeMs(null, 5000), null);       // never reported
  });

  test('counts', () => {
    assert.deepEqual(
      countLinkStates(['live', 'live', 'stale', 'offline', 'provisioning']),
      { total: 5, live: 2, stale: 1, offline: 1, provisioning: 1 }
    );
    assert.deepEqual(countLinkStates([]), { total: 0, live: 0, stale: 0, offline: 0, provisioning: 0 });
  });
});

describe('formatting never invents values', () => {
  test('age', () => {
    assert.equal(formatAge(null), 'Never');
    assert.equal(formatAge(1000), 'Just now');
    assert.equal(formatAge(12_000), '12 s ago');
    assert.equal(formatAge(4 * 60_000), '4 min ago');
    assert.equal(formatAge(3 * 3_600_000), '3 h ago');
    assert.equal(formatAge(3 * 86_400_000), '3 d ago');
  });

  test('uptime', () => {
    assert.equal(formatUptime(42), '42s');
    assert.equal(formatUptime(423), '7m 03s');
    assert.equal(formatUptime(5 * 3600 + 12 * 60), '5h 12m');
    assert.equal(formatUptime(3 * 86400 + 4 * 3600), '3d 4h');
    for (const v of [undefined, null, -1, Number.NaN, Infinity]) assert.equal(formatUptime(v), null);
  });

  test('signal: only reported values; CSQ 99 = unknown', () => {
    assert.equal(formatSignal(undefined), null);
    assert.equal(formatSignal({}), null);
    assert.equal(formatSignal({ rssiDbm: -85 }), '-85 dBm');
    assert.equal(formatSignal({ csq: 18 }), 'CSQ 18');
    assert.equal(formatSignal({ csq: 99 }), null);
    assert.equal(formatSignal({ rssiDbm: -70, csq: 20 }), '-70 dBm');
  });
});

describe('search', () => {
  test('matches name or controller ID, case-insensitively', () => {
    assert.ok(matchesSearch('Pump House 1', 'c4g-0123456789abcdef', 'pump'));
    assert.ok(matchesSearch('Pump House 1', 'c4g-0123456789abcdef', '89ABC'));
    assert.ok(matchesSearch('Pump House 1', 'c4g-0123456789abcdef', '   '));
    assert.ok(!matchesSearch('Pump House 1', 'c4g-0123456789abcdef', 'valve'));
    assert.ok(matchesSearch(undefined, undefined, ''));
  });
});

describe('API error messages', () => {
  test('each status class has a specific message', () => {
    assert.match(describeApiError(null), /reach the server/);
    assert.match(describeApiError(401), /session has expired/);
    assert.match(describeApiError(403), /permission/);
    assert.match(describeApiError(404), /not available/);
    assert.match(describeApiError(429), /Too many requests/);
    assert.match(describeApiError(500), /server had a problem/);
    assert.match(describeApiError(503), /server had a problem/);
    assert.match(describeApiError(418), /HTTP 418/);
  });
});

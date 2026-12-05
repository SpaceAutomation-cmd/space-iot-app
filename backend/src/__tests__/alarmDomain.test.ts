/**
 * Phase 1A alarm domain: severities, code registry, fingerprints and the lifecycle reducer.
 * Pure — no database, broker or sockets.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import {
  ALARM_SEVERITIES, ALARM_CODES, ALARM_SOURCE_TYPES, isAlarmSeverity, severityRank, compareSeverityDesc, maxSeverity,
  fromLegacyValveSeverity, isAlarmCode, alarmCodeDefinition, alarmFingerprint, AlarmFingerprintError,
  reduceAlarm, alarmStatus, isAlarmOpen, AlarmLifecycleState, AlarmAction,
} from '../services/alarmDomain';

const OWNER_A = '65f00000000000000000000a';
const OWNER_B = '65f00000000000000000000b';
const fp = (over: Record<string, unknown> = {}) =>
  alarmFingerprint({ owner: OWNER_A, sourceType: 'controller', sourceId: 'c4g-0123456789abcdef', code: 'CONTROLLER_OFFLINE', ...over } as any);

describe('severities', () => {
  test('exactly the six approved severities, ranked CRITICAL > HIGH > MEDIUM > LOW > WARNING > INFO', () => {
    assert.deepEqual([...ALARM_SEVERITIES], ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'WARNING', 'INFO']);
    const ranks = ALARM_SEVERITIES.map(severityRank);
    assert.deepEqual(ranks, [...ranks].sort((a, b) => b - a));
    assert.equal(new Set(ranks).size, 6);
  });
  test('validation, sorting and max', () => {
    assert.ok(isAlarmSeverity('HIGH'));
    assert.ok(isAlarmSeverity('WARNING'));
    for (const bad of ['high', 'warning', 'WARN', '', null, 3]) assert.ok(!isAlarmSeverity(bad), String(bad));
    assert.deepEqual((['LOW', 'CRITICAL', 'INFO', 'WARNING', 'MEDIUM', 'HIGH'] as const).slice().sort(compareSeverityDesc), [...ALARM_SEVERITIES]);
    assert.equal(maxSeverity('LOW', 'HIGH'), 'HIGH');
    assert.equal(maxSeverity('MEDIUM', 'MEDIUM'), 'MEDIUM');
  });
  test('legacy valve severities map for reading only (CRITICAL stays CRITICAL)', () => {
    assert.equal(fromLegacyValveSeverity('CRITICAL'), 'CRITICAL');
    assert.equal(fromLegacyValveSeverity('WARNING'), 'MEDIUM');
    assert.equal(fromLegacyValveSeverity('INFO'), 'INFO');
  });
});

describe('alarm code registry', () => {
  test('every code has a valid source type, severity, kind and upper-snake name prefixed by its source', () => {
    for (const [code, def] of Object.entries(ALARM_CODES)) {
      assert.match(code, /^[A-Z][A-Z0-9_]+$/);
      assert.ok((ALARM_SOURCE_TYPES as readonly string[]).includes(def.sourceType), code);
      assert.ok(code.startsWith(def.sourceType.toUpperCase() + '_'), code);
      assert.ok(isAlarmSeverity(def.defaultSeverity), code);
      assert.ok(def.kind === 'condition' || def.kind === 'event', code);
      assert.ok(def.description.length > 0);
    }
  });
  test('no codes for data sources that do not exist yet; offline is not CRITICAL by default', () => {
    for (const code of Object.keys(ALARM_CODES)) assert.ok(!/PUMP|FLOW|PRESSURE|TANK|BATTERY/.test(code), code);
    assert.notEqual(alarmCodeDefinition('CONTROLLER_OFFLINE').defaultSeverity, 'CRITICAL');
    assert.ok(isAlarmCode('VALVE_FAULT'));
    assert.ok(!isAlarmCode('valve_fault'));
    assert.ok(!isAlarmCode('toString'));
  });
});

describe('fingerprint', () => {
  test('deterministic and in owner:sourceType:sourceId:code[:channel] form', () => {
    assert.equal(fp(), fp());
    assert.equal(fp(), `${OWNER_A}:controller:c4g-0123456789abcdef:CONTROLLER_OFFLINE`);
    assert.equal(fp({ sourceType: 'valve', sourceId: 'v1', code: 'VALVE_FAULT', channel: 'pos2' }), `${OWNER_A}:valve:v1:VALVE_FAULT:POS2`);
  });
  test('owner, source, code and channel each isolate fingerprints', () => {
    const base = fp();
    assert.notEqual(fp({ owner: OWNER_B }), base);
    assert.notEqual(fp({ sourceId: 'c4g-0123456789abcdee' }), base);
    assert.notEqual(fp({ code: 'CONTROLLER_TELEMETRY_STALE' }), base);
    assert.notEqual(fp({ channel: 'DI1' }), base);
    assert.notEqual(fp({ channel: 'DI1' }), fp({ channel: 'DI2' }));
  });
  test('normalization: whitespace, case of owner/sourceType/code/channel, ObjectId objects; source id case preserved', () => {
    assert.equal(fp({ owner: `  ${OWNER_A.toUpperCase()} `, sourceType: ' Controller ', code: ' controller_offline ' }), fp());
    assert.equal(fp({ owner: new Types.ObjectId(OWNER_A) }), fp());
    assert.equal(fp({ channel: ' di1 ' }), fp({ channel: 'DI1' }));
    assert.equal(fp({ channel: '' }), fp(), 'empty channel = no channel');
    assert.equal(fp({ channel: null }), fp());
    assert.notEqual(fp({ sourceType: 'manifold', code: 'MANIFOLD_OFFLINE', sourceId: 'MF-01' }), fp({ sourceType: 'manifold', code: 'MANIFOLD_OFFLINE', sourceId: 'mf-01' }));
  });
  test('delimiters inside a source id cannot collide with another identity', () => {
    const a = fp({ sourceType: 'manifold', code: 'MANIFOLD_OFFLINE', sourceId: 'a:b' });
    const b = fp({ sourceType: 'manifold', code: 'MANIFOLD_OFFLINE', sourceId: 'a%3Ab' });
    assert.notEqual(a, b);
    assert.equal(a.split(':').length, 4, 'segment count unaffected by ":" in the id');
    assert.ok(a.includes('a%3Ab'));
  });
  test('invalid inputs throw AlarmFingerprintError', () => {
    const bad: Array<Record<string, unknown>> = [
      { owner: 'not-an-id' }, { owner: '' }, { sourceType: 'pump' }, { sourceId: '' }, { sourceId: '   ' },
      { sourceId: 'x'.repeat(129) }, { code: 'UNKNOWN_CODE' }, { code: 'VALVE_FAULT' } /* wrong source type */,
      { channel: 'DI 1' }, { channel: 'x'.repeat(33) },
    ];
    for (const b of bad) assert.throws(() => fp(b), AlarmFingerprintError, JSON.stringify(b).slice(0, 60));
    assert.throws(() => alarmFingerprint(null as any), AlarmFingerprintError);
  });
});

describe('lifecycle reducer', () => {
  const T = 1_700_000_000_000;
  const act = (type: AlarmAction['type'], at: number): AlarmAction => ({ type, at } as AlarmAction);
  const run = (actions: AlarmAction[], start: AlarmLifecycleState | null = null) =>
    actions.reduce<{ s: AlarmLifecycleState | null; effects: string[] }>((acc, a) => {
      const r = reduceAlarm(acc.s, a);
      return { s: r.state, effects: [...acc.effects, r.effect] };
    }, { s: start, effects: [] });
  const consistent = (s: AlarmLifecycleState) => {
    const st = alarmStatus(s);
    assert.equal(st === 'CLOSED', s.closedAt !== null, 'closedAt set exactly when CLOSED');
    assert.equal(s.active, s.clearedAt === null, 'clearedAt set exactly when not active');
    assert.equal(s.acknowledged, s.acknowledgedAt !== null);
    assert.ok(s.occurrenceCount >= 1);
    assert.ok(s.lastOccurredAt >= s.raisedAt);
  };

  test('new active condition → ACTIVE_UNACK, new episode, count 1', () => {
    const r = reduceAlarm(null, act('CONDITION_ACTIVE', T));
    assert.equal(r.effect, 'RAISED');
    assert.equal(r.newEpisode, true);
    assert.equal(alarmStatus(r.state!), 'ACTIVE_UNACK');
    assert.equal(r.state!.occurrenceCount, 1);
    consistent(r.state!);
  });

  test('acknowledge keeps the condition active (ACK never clears)', () => {
    const { s, effects } = run([act('CONDITION_ACTIVE', T), act('ACKNOWLEDGE', T + 1)]);
    assert.deepEqual(effects, ['RAISED', 'ACKNOWLEDGED']);
    assert.equal(alarmStatus(s!), 'ACTIVE_ACK');
    assert.equal(s!.active, true);
    consistent(s!);
  });

  test('clear before acknowledge → CLEARED_UNACK (clearing never acknowledges); then ACK → CLOSED', () => {
    let { s, effects } = run([act('CONDITION_ACTIVE', T), act('CONDITION_CLEARED', T + 5)]);
    assert.deepEqual(effects, ['RAISED', 'CLEARED']);
    assert.equal(alarmStatus(s!), 'CLEARED_UNACK');
    assert.equal(s!.acknowledged, false);
    assert.equal(isAlarmOpen(s), true);
    consistent(s!);
    ({ s, effects } = run([act('ACKNOWLEDGE', T + 9)], s));
    assert.deepEqual(effects, ['CLOSED']);
    assert.equal(alarmStatus(s!), 'CLOSED');
    assert.equal(isAlarmOpen(s), false);
    consistent(s!);
  });

  test('clear after acknowledge → CLOSED', () => {
    const { s, effects } = run([act('CONDITION_ACTIVE', T), act('ACKNOWLEDGE', T + 1), act('CONDITION_CLEARED', T + 2)]);
    assert.deepEqual(effects, ['RAISED', 'ACKNOWLEDGED', 'CLOSED']);
    assert.equal(alarmStatus(s!), 'CLOSED');
    assert.equal(s!.closedAt, T + 2);
    consistent(s!);
  });

  test('re-raise while CLEARED_UNACK → ACTIVE_UNACK on the SAME episode, count +1', () => {
    const { s, effects } = run([act('CONDITION_ACTIVE', T), act('CONDITION_CLEARED', T + 1), act('CONDITION_ACTIVE', T + 2)]);
    assert.deepEqual(effects, ['RAISED', 'CLEARED', 'RE_RAISED']);
    assert.equal(alarmStatus(s!), 'ACTIVE_UNACK');
    assert.equal(s!.raisedAt, T, 'same episode');
    assert.equal(s!.occurrenceCount, 2);
    assert.equal(s!.clearedAt, null);
    consistent(s!);
  });

  test('repeated reports of the same active fault never create a new episode', () => {
    const { s, effects } = run([act('CONDITION_ACTIVE', T), act('CONDITION_ACTIVE', T + 1), act('CONDITION_ACTIVE', T + 2)]);
    assert.deepEqual(effects, ['RAISED', 'REPEATED', 'REPEATED']);
    assert.equal(s!.occurrenceCount, 3);
    assert.equal(s!.lastOccurredAt, T + 2);
    assert.equal(s!.raisedAt, T);
  });

  test('acknowledged alarm repeating stays ACTIVE_ACK and counts', () => {
    const r = run([act('CONDITION_ACTIVE', T), act('ACKNOWLEDGE', T + 1), act('CONDITION_ACTIVE', T + 2)]);
    assert.deepEqual(r.effects, ['RAISED', 'ACKNOWLEDGED', 'REPEATED']);
    assert.equal(alarmStatus(r.s!), 'ACTIVE_ACK');
    assert.equal(r.s!.occurrenceCount, 2);
  });

  test('a fault after CLOSED starts a new episode', () => {
    const closed = run([act('CONDITION_ACTIVE', T), act('ACKNOWLEDGE', T + 1), act('CONDITION_CLEARED', T + 2)]).s!;
    const r = reduceAlarm(closed, act('CONDITION_ACTIVE', T + 100));
    assert.equal(r.effect, 'RAISED');
    assert.equal(r.newEpisode, true);
    assert.equal(r.state!.raisedAt, T + 100);
    assert.equal(r.state!.occurrenceCount, 1);
    assert.equal(alarmStatus(closed), 'CLOSED', 'the closed episode is untouched');
  });

  test('invalid / inapplicable transitions are explicit no-ops', () => {
    const none1 = reduceAlarm(null, act('CONDITION_CLEARED', T));
    assert.deepEqual([none1.effect, none1.reason, none1.state], ['IGNORED', 'no_open_alarm', null]);
    const none2 = reduceAlarm(null, act('ACKNOWLEDGE', T));
    assert.deepEqual([none2.effect, none2.reason], ['IGNORED', 'no_open_alarm']);
    const closed = run([act('CONDITION_ACTIVE', T), act('ACKNOWLEDGE', T), act('CONDITION_CLEARED', T)]).s!;
    assert.equal(reduceAlarm(closed, act('ACKNOWLEDGE', T + 1)).reason, 'no_open_alarm');
    assert.equal(reduceAlarm(closed, act('CONDITION_CLEARED', T + 1)).reason, 'no_open_alarm');
    const ackd = run([act('CONDITION_ACTIVE', T), act('ACKNOWLEDGE', T)]).s!;
    assert.equal(reduceAlarm(ackd, act('ACKNOWLEDGE', T + 1)).effect, 'NO_CHANGE');
    const cleared = run([act('CONDITION_ACTIVE', T), act('CONDITION_CLEARED', T)]).s!;
    assert.equal(reduceAlarm(cleared, act('CONDITION_CLEARED', T + 1)).effect, 'NO_CHANGE');
    for (const at of [NaN, -1, Infinity, '5' as unknown as number]) {
      const r = reduceAlarm(ackd, { type: 'CONDITION_ACTIVE', at } as AlarmAction);
      assert.deepEqual([r.effect, r.reason, r.state], ['IGNORED', 'invalid_timestamp', ackd]);
    }
    const u = reduceAlarm(ackd, { type: 'RESET', at: T } as unknown as AlarmAction);
    assert.deepEqual([u.effect, u.reason, u.state], ['IGNORED', 'unknown_action', ackd]);
  });

  test('pure: input state is never mutated; out-of-order timestamps never move lastOccurredAt back', () => {
    const s0 = reduceAlarm(null, act('CONDITION_ACTIVE', T + 50)).state!;
    const snapshot = JSON.stringify(s0);
    const r = reduceAlarm(s0, act('CONDITION_ACTIVE', T));
    assert.equal(JSON.stringify(s0), snapshot);
    assert.notEqual(r.state, s0);
    assert.equal(r.state!.lastOccurredAt, T + 50);
  });

  test('exhaustive: every status × action yields a status consistent with its flags', () => {
    const states: Record<string, AlarmLifecycleState | null> = {
      none: null,
      ACTIVE_UNACK: run([act('CONDITION_ACTIVE', T)]).s,
      ACTIVE_ACK: run([act('CONDITION_ACTIVE', T), act('ACKNOWLEDGE', T)]).s,
      CLEARED_UNACK: run([act('CONDITION_ACTIVE', T), act('CONDITION_CLEARED', T)]).s,
      CLOSED: run([act('CONDITION_ACTIVE', T), act('ACKNOWLEDGE', T), act('CONDITION_CLEARED', T)]).s,
    };
    const expected: Record<string, Record<string, string>> = {
      none: { CONDITION_ACTIVE: 'ACTIVE_UNACK', CONDITION_CLEARED: 'none', ACKNOWLEDGE: 'none' },
      ACTIVE_UNACK: { CONDITION_ACTIVE: 'ACTIVE_UNACK', CONDITION_CLEARED: 'CLEARED_UNACK', ACKNOWLEDGE: 'ACTIVE_ACK' },
      ACTIVE_ACK: { CONDITION_ACTIVE: 'ACTIVE_ACK', CONDITION_CLEARED: 'CLOSED', ACKNOWLEDGE: 'ACTIVE_ACK' },
      CLEARED_UNACK: { CONDITION_ACTIVE: 'ACTIVE_UNACK', CONDITION_CLEARED: 'CLEARED_UNACK', ACKNOWLEDGE: 'CLOSED' },
      CLOSED: { CONDITION_ACTIVE: 'ACTIVE_UNACK', CONDITION_CLEARED: 'CLOSED', ACKNOWLEDGE: 'CLOSED' },
    };
    for (const [from, s] of Object.entries(states)) {
      for (const type of ['CONDITION_ACTIVE', 'CONDITION_CLEARED', 'ACKNOWLEDGE'] as const) {
        const r = reduceAlarm(s, act(type, T + 10));
        const got = r.state ? alarmStatus(r.state) : 'none';
        assert.equal(got, expected[from][type], `${from} + ${type}`);
        if (r.state) consistent(r.state);
      }
    }
  });
});

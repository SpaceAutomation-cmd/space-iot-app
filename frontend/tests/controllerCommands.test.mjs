// Unit tests for frontend/src/lib/controllerCommands.ts (read-only command lifecycle display).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMAND_STATUS_LABELS, pickCommand, upsertCommand, formatCommandValue, describeAckSupport,
} from '../src/lib/controllerCommands.ts';

const base = {
  commandId: '0f8fad5b-d9cb-469f-a165-70867728950e', channel: 'DO1', requestedValue: 1, status: 'SENT',
  protocolVersion: 2, createdAt: '2026-01-01T12:00:00.000Z', sentAt: '2026-01-01T12:00:00.100Z',
};

describe('pickCommand (safe copy)', () => {
  test('copies only known fields; drops payload, user IDs and unknown extras', () => {
    const c = pickCommand({ ...base, payload: '{"id":"x"}', issuedBy: 'u1', owner: 'u2', secret: 'x' });
    assert.deepEqual(Object.keys(c).sort(), ['ackedAt', 'channel', 'commandId', 'createdAt', 'failureReason', 'protocolVersion', 'rejectCode', 'requestedValue', 'resolvedAt', 'sentAt', 'status'].sort());
  });
  test('rejects malformed commands', () => {
    for (const bad of [null, 'x', { ...base, channel: 'DO9' }, { ...base, status: 'EXECUTED' }, { ...base, requestedValue: 'on' }, { ...base, commandId: 5 }]) {
      assert.equal(pickCommand(bad), null, JSON.stringify(bad));
    }
  });
  test('reason codes must be lowercase identifiers', () => {
    assert.equal(pickCommand({ ...base, status: 'REJECTED', rejectCode: '<b>x</b>' }).rejectCode, null);
    assert.equal(pickCommand({ ...base, status: 'REJECTED', rejectCode: 'bad_channel' }).rejectCode, 'bad_channel');
  });
});

describe('lifecycle labels never overstate execution', () => {
  test('every backend status has a label; SENT/ACKNOWLEDGED are in-progress, only CONFIRMED is success', () => {
    for (const s of ['PENDING', 'SENT', 'ACKNOWLEDGED', 'CONFIRMED', 'REJECTED', 'TIMEOUT', 'FAILED', 'SUPERSEDED', 'CANCELLED']) assert.ok(COMMAND_STATUS_LABELS[s], s);
    const success = Object.entries(COMMAND_STATUS_LABELS).filter(([, v]) => v.tone === 'success').map(([k]) => k);
    assert.deepEqual(success, ['CONFIRMED']);
    assert.match(COMMAND_STATUS_LABELS.SENT.description, /not yet known/);
    assert.match(COMMAND_STATUS_LABELS.ACKNOWLEDGED.description, /waiting for telemetry/);
  });
  test('ACK support text follows the firmware protocol', () => {
    assert.match(describeAckSupport(2), /Supported/);
    assert.match(describeAckSupport(1), /telemetry only/);
    assert.match(describeAckSupport(undefined), /telemetry only/);
  });
});

describe('upsertCommand', () => {
  test('replaces by commandId, newest first, bounded', () => {
    const a = pickCommand(base);
    const b = pickCommand({ ...base, commandId: 'b', createdAt: '2026-01-01T12:01:00.000Z' });
    let list = upsertCommand([], a);
    list = upsertCommand(list, b);
    list = upsertCommand(list, { ...a, status: 'ACKNOWLEDGED' });
    assert.deepEqual(list.map((c) => `${c.commandId}:${c.status}`), ['b:SENT', `${base.commandId}:ACKNOWLEDGED`]);
    const many = Array.from({ length: 30 }, (_, i) => pickCommand({ ...base, commandId: `c${i}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }));
    assert.equal(many.reduce((acc, c) => upsertCommand(acc, c, 20), []).length, 20);
  });
  test('value formatting', () => {
    assert.equal(formatCommandValue('DO2', 1), 'ON');
    assert.equal(formatCommandValue('DO2', 0), 'OFF');
    assert.equal(formatCommandValue('AO1', 1.65), '1.65 V');
  });
});

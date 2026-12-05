// Unit tests for frontend/src/lib/controllerChannels.ts (channel tags, scaling, DO feedback, form).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  pickChannels, analogReading, doFeedback, channelsToForm, validateChannelForm, buildChannelPayload, formatSupply, hasScaling,
  outputControlBlock, openCommandFor,
} from '../src/lib/controllerChannels.ts';

describe('output control gating (UI hint)', () => {
  const ok = { canControl: true, commandsEnabled: true, brokerConnected: true, link: 'live', hasState: true };
  test('offered only when every backend gate would pass', () => {
    assert.equal(outputControlBlock(ok), null);
    assert.match(outputControlBlock({ ...ok, canControl: false }), /role/);
    assert.match(outputControlBlock({ ...ok, commandsEnabled: false }), /CONTROLLER_COMMANDS_ENABLED/);
    assert.match(outputControlBlock({ ...ok, brokerConnected: false }), /broker/);
    for (const link of ['stale', 'offline', 'provisioning']) assert.match(outputControlBlock({ ...ok, link }), /live/);
    assert.match(outputControlBlock({ ...ok, hasState: false }), /live/);
  });
  test('open command per channel = newest command, only while unresolved', () => {
    const items = [
      { channel: 'DO1', status: 'SENT' }, { channel: 'DO2', status: 'CONFIRMED' }, { channel: 'DO2', status: 'SENT' },
    ];
    assert.equal(openCommandFor(items, 'DO1').status, 'SENT');
    assert.equal(openCommandFor(items, 'DO2'), null, 'the newest DO2 command is resolved');
    assert.equal(openCommandFor(items, 'DO3'), null);
  });
});

const counts = { di: 4, do: 4, ai: 2 };

describe('analog scaling', () => {
  const pressure = { tag: 'Line Pressure', unit: 'bar', inMin: 0.5, inMax: 3, outMin: 0, outMax: 10, decimals: 2 };

  test('linear scaling with unit, raw volts kept, percentage of range', () => {
    const r = analogReading(1.75, pressure);
    assert.equal(r.text, '5.00');
    assert.equal(r.unit, 'bar');
    assert.equal(r.rawText, '1.750 V');
    assert.equal(r.pct, 50);
    assert.equal(r.outOfRange, false);
  });

  test('out-of-range input is flagged; the bar is clamped, the value is not hidden', () => {
    const r = analogReading(3.3, pressure);
    assert.equal(r.outOfRange, true);
    assert.equal(r.pct, 100);
    assert.equal(r.text, '11.20');
  });

  test('no scaling → volts; unknown value → null (never a fake 0)', () => {
    assert.deepEqual(analogReading(1.2345, undefined), { text: '1.234', unit: 'V', rawText: null, pct: null, outOfRange: false });
    assert.equal(analogReading(undefined, pressure).text, null);
    assert.equal(analogReading(Number.NaN, undefined).text, null);
    assert.equal(hasScaling({ inMin: 0, inMax: 3 }), false, 'partial scaling is ignored');
    assert.equal(hasScaling({ inMin: 3, inMax: 0, outMin: 0, outMax: 1 }), false, 'inverted input range is ignored');
  });
});

describe('DO equipment feedback', () => {
  const cfg = { tag: 'Pump', feedbackDi: 2 };
  test('equipment is running ONLY when the feedback DI is HIGH', () => {
    assert.equal(doFeedback(true, [false, true, false, false], cfg), 'running');
    assert.equal(doFeedback(true, [true, false, false, false], cfg), 'not-confirmed');
    assert.equal(doFeedback(false, [false, false, false, false], cfg), 'stopped');
    assert.equal(doFeedback(false, [false, true, false, false], cfg), 'running-uncommanded');
  });
  test('no feedback configured or no data → never "running"', () => {
    assert.equal(doFeedback(true, [true, true, true, true], {}), 'no-feedback');
    assert.equal(doFeedback(true, null, cfg), 'unknown');
    assert.equal(doFeedback(undefined, [false, true, false, false], cfg), 'unknown');
  });
});

describe('channel form', () => {
  test('round trip: config → form → payload', () => {
    const c = pickChannels({ di: [{ tag: 'Pump Run', onText: 'Running' }], do: [{ feedbackDi: 1 }], ai: [{ unit: 'bar', inMin: 0, inMax: 3.3, outMin: 0, outMax: 10 }] });
    const f = channelsToForm(c, counts);
    assert.equal(f.di.length, 4);
    assert.equal(f.ai.length, 2);
    assert.deepEqual(validateChannelForm(f, counts), {});
    const p = buildChannelPayload(f);
    assert.equal(p.di.length, 4);
    assert.deepEqual(p.do[0], { tag: '', feedbackDi: 1 });
    const noAlarms = { alarmsEnabled: false, lowLow: null, low: null, high: null, highHigh: null, deadband: null };
    assert.deepEqual(p.ai[0], { tag: '', unit: 'bar', inMin: 0, inMax: 3.3, outMin: 0, outMax: 10, decimals: null, ...noAlarms });
    assert.deepEqual(p.ai[1], { tag: '', unit: '', inMin: null, inMax: null, outMin: null, outMax: null, decimals: null, ...noAlarms });
    assert.deepEqual(p.di[0], { tag: 'Pump Run', onText: 'Running', offText: '', alarmOnState: 'NONE', alarmSeverity: null, alarmMessage: '' });
  });

  test('validation mirrors the backend', () => {
    const f = channelsToForm(undefined, counts);
    f.do[0].feedbackDi = '5';
    f.ai[0].inMin = '0'; f.ai[0].inMax = '3';
    f.ai[1].inMin = 'abc';
    f.di[0].tag = 'x'.repeat(41);
    const e = validateChannelForm(f, counts);
    assert.ok(e['do.0.feedbackDi']);
    assert.ok(e['ai.0.scaling']);
    assert.ok(e['ai.1.inMin']);
    assert.ok(e['di.0.tag']);
    f.ai[0].outMin = '5'; f.ai[0].outMax = '5';
    assert.match(validateChannelForm(f, counts)['ai.0.scaling'], /differ/);
  });

  test('pickChannels drops unexpected fields and values', () => {
    const c = pickChannels({ di: [{ tag: '  ', pin: 32 }], do: [{ feedbackDi: 0 }, { feedbackDi: 1.5 }], ai: [{ decimals: 9, inMin: 'x' }], extra: 1 });
    assert.deepEqual(c, { di: [{}], do: [{}, {}], ai: [{}] });
    assert.equal(pickChannels(null), undefined);
  });

  test('supply voltage formatting', () => {
    assert.equal(formatSupply(3812), '3.81 V');
    assert.equal(formatSupply(undefined), null);
  });
});

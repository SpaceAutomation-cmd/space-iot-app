import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseControllerTopic, stateTopic, commandTopic, isControllerNamespace,
  parseTelemetry, validateCommand, quantizeAo, telemetryConfirmsCommand,
  computeLinkState, genericStatusFor, detectReboot, historySampleReason, stateChanged,
  LIVE_MAX_AGE_MS, OFFLINE_AFTER_MS, HISTORY_INTERVAL_MS, HISTORY_MIN_CHANGE_GAP_MS,
  ControllerState,
} from '../services/controllerProtocol';
import { generateControllerId, generateMqttPassword, hashSecret, verifySecret, safeEqual } from '../services/controllerCredentials';

const ID = 'c4g-0123456789abcdef';
const good = { di: [0, 1, 0, 1], do: [0, 0, 1, 0], ai_v: [1.12, 2.35], ao_v: [0, 1.65], uptime_s: 120 };
const state = (over: Partial<ControllerState> = {}): ControllerState => ({
  di: [false, true, false, true], do: [false, false, true, false], aiV: [1.12, 2.35], aoV: [0, 1.65], uptimeS: 120, ...over,
});

describe('topic mapping', () => {
  test('builds and parses state/cmd topics', () => {
    assert.equal(stateTopic(ID), `controllers/${ID}/state`);
    assert.equal(commandTopic(ID), `controllers/${ID}/cmd`);
    assert.deepEqual(parseControllerTopic(`controllers/${ID}/state`), { controllerId: ID, kind: 'state' });
    assert.deepEqual(parseControllerTopic(`controllers/${ID}/cmd`), { controllerId: ID, kind: 'cmd' });
  });

  test('rejects anything outside the exact structure', () => {
    for (const t of [
      `devices/${ID}/state`, `controllers/${ID}`, `controllers/${ID}/state/x`, `controllers/${ID}/data`,
      'controllers/c4g-XYZ/state', 'controllers/c4g-0123/state', 'controllers/+/state', 'controllers/#',
      `capuf/scada/${ID}/state`, '',
    ]) {
      assert.equal(parseControllerTopic(t), null, t);
    }
  });

  test('namespace detection covers filters', () => {
    assert.ok(isControllerNamespace('controllers'));
    assert.ok(isControllerNamespace('controllers/+/cmd'));
    assert.ok(!isControllerNamespace('controllersX/a'));
    assert.ok(!isControllerNamespace('#'));
  });
});

describe('telemetry parsing', () => {
  test('accepts the prototype firmware payload', () => {
    const r = parseTelemetry(JSON.stringify(good));
    assert.ok(r.ok);
    if (r.ok) assert.deepEqual(r.telemetry, { di: [false, true, false, true], do: [false, false, true, false], aiV: [1.12, 2.35], aoV: [0, 1.65], uptimeS: 120 });
  });

  test('accepts booleans and Buffer input', () => {
    const r = parseTelemetry(Buffer.from(JSON.stringify({ ...good, di: [true, false, false, false] })));
    assert.ok(r.ok);
  });

  test('never invents optional fields; parses them only when well-formed', () => {
    const r = parseTelemetry(JSON.stringify(good));
    assert.ok(r.ok && r.telemetry.firmwareVersion === undefined && r.telemetry.rssiDbm === undefined && r.telemetry.csq === undefined);
    const r2 = parseTelemetry(JSON.stringify({ ...good, fw: '1.2.0', rssi_dbm: -85, csq: 18 }));
    assert.ok(r2.ok && r2.telemetry.firmwareVersion === '1.2.0' && r2.telemetry.rssiDbm === -85 && r2.telemetry.csq === 18);
    const r3 = parseTelemetry(JSON.stringify({ ...good, fw: '<script>', rssi_dbm: 5, csq: 50 }));
    assert.ok(r3.ok && r3.telemetry.firmwareVersion === undefined && r3.telemetry.rssiDbm === undefined && r3.telemetry.csq === undefined);
  });

  const bad: Array<[string, unknown]> = [
    ['empty', ''],
    ['not JSON', 'DO1=1'],
    ['array', '[1,2]'],
    ['null', 'null'],
    ['missing di', JSON.stringify({ ...good, di: undefined })],
    ['short di', JSON.stringify({ ...good, di: [0, 1, 0] })],
    ['long do', JSON.stringify({ ...good, do: [0, 0, 0, 0, 1] })],
    ['di value 2', JSON.stringify({ ...good, di: [0, 2, 0, 0] })],
    ['di string', JSON.stringify({ ...good, di: ['1', 0, 0, 0] })],
    ['ai string', JSON.stringify({ ...good, ai_v: ['1.1', 2] })],
    ['ai null (NaN serialised)', JSON.stringify({ ...good, ai_v: [NaN, 2] })],
    ['ao above range', JSON.stringify({ ...good, ao_v: [0, 3.5] })],
    ['ao negative', JSON.stringify({ ...good, ao_v: [-0.1, 0] })],
    ['uptime negative', JSON.stringify({ ...good, uptime_s: -1 })],
    ['uptime fractional', JSON.stringify({ ...good, uptime_s: 1.5 })],
    ['uptime string', JSON.stringify({ ...good, uptime_s: '120' })],
    ['oversized', JSON.stringify({ ...good, pad: 'x'.repeat(2000) })],
  ];
  for (const [name, payload] of bad) {
    test(`rejects invalid payload: ${name}`, () => {
      const r = parseTelemetry(payload as string);
      assert.equal(r.ok, false);
    });
  }
});

describe('command validation', () => {
  test('digital outputs build the exact firmware command', () => {
    for (const ch of ['DO1', 'DO2', 'DO3', 'DO4']) {
      const on = validateCommand({ channel: ch, value: 1 });
      const off = validateCommand({ channel: ch, value: false });
      assert.ok(on.ok && on.command.payload === `${ch}=1` && on.command.kind === 'digital');
      assert.ok(off.ok && off.command.payload === `${ch}=0`);
    }
  });

  test('rejects invalid channels', () => {
    for (const ch of ['DO0', 'DO5', 'do1', 'AO3', 'DI1', 'AI1', 'DO1=1', '', undefined, 1]) {
      assert.equal(validateCommand({ channel: ch, value: 1 }).ok, false, String(ch));
    }
  });

  test('rejects invalid digital values', () => {
    for (const v of [2, -1, '1', 'on', null, undefined, 0.5]) {
      assert.equal(validateCommand({ channel: 'DO1', value: v }).ok, false, String(v));
    }
  });

  test('analog range is exactly 0–3.3 V and is never clamped', () => {
    assert.ok(validateCommand({ channel: 'AO1', value: 0 }).ok);
    assert.ok(validateCommand({ channel: 'AO1', value: 3.3 }).ok);
    for (const v of [3.31, -0.01, 1e3, NaN, Infinity, -Infinity, '1.2', null, true]) {
      assert.equal(validateCommand({ channel: 'AO2', value: v }).ok, false, String(v));
    }
  });

  test('analog payload is rounded to 0.01 V and expected value is DAC-quantized', () => {
    const r = validateCommand({ channel: 'AO1', value: 1.654 });
    assert.ok(r.ok);
    if (r.ok) {
      assert.equal(r.command.payload, 'AO1=1.65');
      assert.equal(r.command.requestedValue, 1.65);
      assert.equal(r.command.expectedValue, quantizeAo(1.65));
      assert.ok(Math.abs(r.command.expectedValue - 1.65) < 3.3 / 255);
    }
  });

  test('confirmation: DO exact, AO within ±0.02 V of quantized value', () => {
    assert.ok(telemetryConfirmsCommand({ channel: 'DO3', expectedValue: 1 }, state()));
    assert.ok(!telemetryConfirmsCommand({ channel: 'DO1', expectedValue: 1 }, state()));
    const expected = quantizeAo(1.65);
    assert.ok(telemetryConfirmsCommand({ channel: 'AO2', expectedValue: expected }, state({ aoV: [0, Number(expected.toFixed(2))] })));
    assert.ok(telemetryConfirmsCommand({ channel: 'AO2', expectedValue: expected }, state({ aoV: [0, expected + 0.02] })));
    assert.ok(!telemetryConfirmsCommand({ channel: 'AO2', expectedValue: expected }, state({ aoV: [0, expected + 0.03] })));
  });
});

describe('link state & reboot', () => {
  const now = 1_000_000;
  test('boundaries: live <= 6 s, stale <= 30 s, offline > 30 s', () => {
    assert.equal(computeLinkState(undefined, now), 'provisioning');
    assert.equal(computeLinkState(now, now), 'live');
    assert.equal(computeLinkState(now - LIVE_MAX_AGE_MS, now), 'live');
    assert.equal(computeLinkState(now - LIVE_MAX_AGE_MS - 1, now), 'stale');
    assert.equal(computeLinkState(now - OFFLINE_AFTER_MS, now), 'stale');
    assert.equal(computeLinkState(now - OFFLINE_AFTER_MS - 1, now), 'offline');
    assert.equal(computeLinkState(new Date(now - 10_000), now), 'stale');
  });

  test('generic status only uses existing NetworkDevice enum values', () => {
    const allowed = ['online', 'offline', 'error', 'provisioning'];
    for (const l of ['provisioning', 'live', 'stale', 'offline'] as const) assert.ok(allowed.includes(genericStatusFor(l)));
    assert.equal(genericStatusFor('stale'), 'online');
  });

  test('reboot is detected only when uptime decreases', () => {
    assert.equal(detectReboot(undefined, 5), false);
    assert.equal(detectReboot(100, 102), false);
    assert.equal(detectReboot(100, 100), false);
    assert.equal(detectReboot(100, 3), true);
  });
});

describe('history sampling is bounded', () => {
  test('first sample, periodic sample, and change samples', () => {
    const s = state();
    assert.equal(historySampleReason({ now: 0, state: s, rebooted: false }), 'interval');
    assert.equal(historySampleReason({ now: HISTORY_INTERVAL_MS, lastSampleAt: 0, lastSampledState: s, state: s, rebooted: false }), 'interval');
    const changed = state({ do: [true, false, true, false] });
    assert.equal(historySampleReason({ now: HISTORY_MIN_CHANGE_GAP_MS, lastSampleAt: 0, lastSampledState: s, state: changed, rebooted: false }), 'change');
  });

  test('changes inside the minimum gap are NOT written (upper bound)', () => {
    const s = state();
    const changed = state({ di: [true, true, true, true] });
    assert.equal(historySampleReason({ now: HISTORY_MIN_CHANGE_GAP_MS - 1, lastSampleAt: 0, lastSampledState: s, state: changed, rebooted: false }), null);
  });

  test('rapid DI chatter for an hour stays within the bound', () => {
    let lastSampleAt: number | undefined;
    let lastSampledState: ControllerState | undefined;
    let writes = 0;
    for (let t = 0; t < 3_600_000; t += 2_000) {             // telemetry every 2 s
      const s = state({ di: [t % 4000 === 0, false, false, false] }); // flips every message
      const reason = historySampleReason({ now: t, lastSampleAt, lastSampledState, state: s, rebooted: false });
      if (reason) { writes++; lastSampleAt = t; lastSampledState = s; }
    }
    assert.ok(writes <= 3_600_000 / HISTORY_MIN_CHANGE_GAP_MS + 1, `writes=${writes}`);
  });

  test('AI noise alone is not a change', () => {
    assert.equal(stateChanged(state(), state({ aiV: [1.5, 0.2] })), false);
    assert.equal(stateChanged(state(), state({ aoV: [0, 1.7] })), true);
  });
});

describe('credentials', () => {
  test('controller IDs and passwords are random and well-formed', () => {
    const a = generateControllerId(), b = generateControllerId();
    assert.match(a, /^c4g-[0-9a-f]{16}$/);
    assert.notEqual(a, b);
    const p = generateMqttPassword();
    assert.equal(p.length, 43);
    assert.notEqual(p, generateMqttPassword());
  });

  test('hash verifies only the right password and never contains it', async () => {
    const pw = generateMqttPassword();
    const hash = await hashSecret(pw);
    assert.ok(!hash.includes(pw));
    assert.equal(await verifySecret(pw, hash), true);
    assert.equal(await verifySecret(pw + 'x', hash), false);
    assert.equal(await verifySecret('', hash), false);
    assert.equal(await verifySecret(pw, 'garbage'), false);
    assert.equal(await verifySecret(pw, undefined), false);
    assert.equal(await verifySecret(123, hash), false);
  });

  test('safeEqual', () => {
    assert.ok(safeEqual('abc', 'abc'));
    assert.ok(!safeEqual('abc', 'abd'));
    assert.ok(!safeEqual('abc', 'abcd'));
  });
});

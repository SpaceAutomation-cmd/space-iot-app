// Phase 2A frontend: engineering-unit trend series (tag + unit labels, scaling, gaps, alarm limit
// lines, axes), alarm-rule form fields, alarm list helpers and alarm UI role gating.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';

const trends = await import('../src/lib/controllerTrends.ts');
const alarms = await import('../src/lib/controllerAlarms.ts');
const channels = await import('../src/lib/controllerChannels.ts');
const { EQUIPMENT_CONTROL_ROLES } = await import('../src/lib/equipmentControl.ts');

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PRESSURE = { tag: 'Header Pressure', unit: 'bar', inMin: 0.5, inMax: 3, outMin: 0, outMax: 10, decimals: 1 };

describe('engineering-unit trend series', () => {
  test('labels use the tag and engineering unit; fallbacks say exactly what is plotted', () => {
    assert.equal(trends.aiSeriesLabel(0, PRESSURE).label, 'Header Pressure (bar)');
    assert.equal(trends.aiSeriesLabel(1, { tag: 'Flow Rate', unit: 'm³/h', inMin: 0, inMax: 3, outMin: 0, outMax: 120 }).label, 'Flow Rate (m³/h)');
    assert.equal(trends.aiSeriesLabel(0, { unit: 'bar', inMin: 0, inMax: 3, outMin: 0, outMax: 10 }).label, 'AI1 (bar)');
    assert.equal(trends.aiSeriesLabel(1, { tag: 'Tank Level' }).label, 'Tank Level (V — unscaled)');
    assert.equal(trends.aiSeriesLabel(0, undefined).label, 'AI1 (V — unconfigured)');
    assert.equal(trends.aiSeriesLabel(1, { unit: 'bar' }).label, 'AI2 (V — unconfigured)', 'a unit without scaling is not an engineering value');
    assert.equal(trends.aiSeriesLabel(0, { ...PRESSURE, inMax: 0.5 }).label, 'Header Pressure (V — unscaled)', 'invalid scaling falls back to volts');
  });

  test('history volts are scaled per channel; unscaled channels stay in volts; unknown stays null', () => {
    const samples = [
      { t: 2_000, aiV: [3, 1.25] },
      { t: 1_000, aiV: [0.5, Number.NaN] },
    ];
    const pts = trends.buildEngineeringSeries(samples, [PRESSURE, {}], 2);
    assert.deepEqual(pts.map((p) => p.t), [1_000, 2_000], 'ascending');
    assert.equal(pts[0].ai1, 0);
    assert.equal(pts[1].ai1, 10);
    assert.equal(pts[1].ai2, 1.25, 'AI2 unscaled → volts');
    assert.equal(pts[0].ai2, null, 'never invented');
    // Same formula as the analog panel reading.
    assert.equal(channels.scaleAiValue(1.75, PRESSURE).toFixed(1), channels.analogReading(1.75, PRESSURE).text);
  });

  test('gaps break every line instead of interpolating', () => {
    const pts = trends.buildEngineeringSeries([{ t: 0, aiV: [1, 1] }, { t: 500_000, aiV: [2, 2] }], [PRESSURE, {}], 2, 120_000);
    assert.equal(pts.length, 3);
    assert.equal(pts[1].ai1, null);
    assert.equal(pts[1].ai2, null);
    assert.equal(trends.isIsolatedTrendPoint(pts, 0, 'ai1'), true);
  });

  test('series carry configured alarm limits for reference lines (flagged when alarms are off)', () => {
    const [ai1, ai2] = trends.buildTrendSeries([{ ...PRESSURE, alarmsEnabled: true, low: 2, high: 8, highHigh: 9 }, { high: 2.5 }], 2);
    assert.deepEqual(ai1.thresholds, [{ short: 'L', value: 2, enabled: true }, { short: 'H', value: 8, enabled: true }, { short: 'HH', value: 9, enabled: true }]);
    assert.deepEqual(ai2.thresholds, [{ short: 'H', value: 2.5, enabled: false }]);
    assert.equal(ai1.decimals, 1);
    assert.equal(ai2.decimals, 3, 'volts keep 3 decimals');
    assert.equal(ai2.unit, 'V');
  });

  test('two units get two axes; a third unit is marked mixed', () => {
    const s = trends.buildTrendSeries([PRESSURE, {}, { unit: '%', inMin: 0, inMax: 3, outMin: 0, outMax: 100 }], 3);
    const two = trends.assignAxes(s.slice(0, 2));
    assert.deepEqual(two.axisOf, { ai1: 'left', ai2: 'right' });
    assert.equal(two.leftUnit, 'bar');
    assert.equal(two.rightUnit, 'V');
    assert.equal(trends.assignAxes(s).mixed, true);
    assert.deepEqual(trends.assignAxes([s[0]]).axisOf, { ai1: 'left' });
  });

  test('the chart no longer hard-codes AI1/AI2 volts', () => {
    const chart = src('../src/components/controllers/detail/AiTrendCharts.tsx');
    assert.ok(!/name="AI1"|name="AI2"|unit=" V"/.test(chart));
    assert.match(chart, /ReferenceLine/);
    assert.match(chart, /aria-pressed=\{on\}/, 'channel toggles');
    const page = src('../src/app/scada/controllers/[id]/page.tsx');
    assert.match(page, /buildEngineeringSeries\(history\?\.samples/);
    assert.ok(!/buildAiSeries/.test(page));
  });
});

describe('alarm rule form (channel dialog)', () => {
  const counts = { di: 4, do: 4, ai: 2 };
  test('limits must increase LL < L < H < HH; enabled needs a limit; deadband ≥ 0', () => {
    const f = channels.channelsToForm(undefined, counts);
    f.ai[0].alarmsEnabled = true;
    assert.match(channels.validateChannelForm(f, counts)['ai.0.limits'], /at least one limit/);
    f.ai[0].low = '6'; f.ai[0].high = '4';
    assert.match(channels.validateChannelForm(f, counts)['ai.0.limits'], /LL < L < H < HH/);
    f.ai[0].high = '20'; f.ai[0].highHigh = 'x'; f.ai[0].deadband = '-1';
    const e = channels.validateChannelForm(f, counts);
    assert.ok(e['ai.0.highHigh']);
    assert.ok(e['ai.0.deadband']);
    f.ai[0].highHigh = '25'; f.ai[0].deadband = '0.5';
    assert.deepEqual(channels.validateChannelForm(f, counts), {});
    f.di[1].alarmMessage = 'x'.repeat(121);
    assert.ok(channels.validateChannelForm(f, counts)['di.1.alarmMessage']);
  });

  test('round trip keeps alarm rules so read-only users resend them unchanged', () => {
    const saved = {
      di: [{}, { tag: 'Trip', alarmOnState: 'LOW', alarmSeverity: 'WARNING', alarmMessage: 'Pump tripped' }, {}, {}],
      do: [{}, {}, {}, {}],
      ai: [{ ...PRESSURE, alarmsEnabled: true, lowLow: 1, high: 8, deadband: 0.2 }, {}],
    };
    const p = channels.buildChannelPayload(channels.channelsToForm(channels.pickChannels(saved), counts));
    assert.deepEqual(
      { e: p.ai[0].alarmsEnabled, ll: p.ai[0].lowLow, l: p.ai[0].low, h: p.ai[0].high, hh: p.ai[0].highHigh, db: p.ai[0].deadband },
      { e: true, ll: 1, l: null, h: 8, hh: null, db: 0.2 },
    );
    assert.deepEqual(
      { s: p.di[1].alarmOnState, v: p.di[1].alarmSeverity, m: p.di[1].alarmMessage },
      { s: 'LOW', v: 'WARNING', m: 'Pump tripped' },
    );
  });

  test('pickChannels drops unknown alarm values', () => {
    const c = channels.pickChannels({ di: [{ alarmOnState: 'SOMETIMES', alarmSeverity: 'INFO' }], do: [], ai: [{ alarmsEnabled: 'yes', high: '9', deadband: -2 }] });
    assert.deepEqual(c.di[0], {});
    assert.deepEqual(c.ai[0], {});
  });

  test('DI severities mirror the backend list', () => {
    const backend = src('../../backend/src/services/controllerProtocol.ts');
    const m = backend.match(/export const DI_ALARM_SEVERITIES = \[([^\]]+)\]/);
    assert.ok(m);
    assert.deepEqual([...channels.DI_ALARM_SEVERITIES], m[1].split(',').map((x) => x.trim().replace(/'/g, '')).filter(Boolean));
  });
});

describe('alarm list helpers', () => {
  const base = {
    id: 'a1', deviceId: 'd1', controllerName: 'Pump House', code: 'CONTROLLER_AI_HIGH_HIGH', channel: 'AI1', tag: 'Header Pressure',
    severity: 'CRITICAL', message: 'HH', limit: 'HH', threshold: 25, deadband: 0.5, unit: 'bar', value: 27.25, clearValue: null,
    alarmOnState: null, status: 'ACTIVE_UNACK', active: true, acknowledged: false, occurrenceCount: 1,
    raisedAt: '2026-12-05T08:00:00.000Z', lastOccurredAt: '2026-12-05T08:00:00.000Z', clearedAt: null, acknowledgedAt: null, acknowledgedBy: null, closedAt: null,
  };

  test('pickAlarm rejects unknown shapes and keeps only known fields', () => {
    assert.equal(alarms.pickAlarm({ ...base, severity: 'SEVERE' }), null);
    assert.equal(alarms.pickAlarm({ ...base, status: 'GONE' }), null);
    assert.equal(alarms.pickAlarm(null), null);
    const a = alarms.pickAlarm({ ...base, owner: 'secret', acknowledgedByEmail: 'x@y' });
    assert.equal(a.owner, undefined);
    assert.equal(a.acknowledgedByEmail, undefined);
  });

  test('measured value vs limit text', () => {
    assert.equal(alarms.describeAlarmValue(base), '27.25 bar ≥ HH 25 bar');
    assert.equal(alarms.describeAlarmValue({ ...base, limit: 'LL', threshold: 0.5, value: 0.125, unit: 'V' }), '0.125 V ≤ LL 0.5 V');
    assert.equal(alarms.describeAlarmValue({ ...base, limit: null, threshold: null, alarmOnState: 'LOW', channel: 'DI2' }), 'DI2 LOW');
  });

  test('unacknowledged (incl. cleared) alarms stay listed and lead; closed alarms leave', () => {
    let list = [];
    list = alarms.upsertOpenAlarm(list, { ...base, id: 'm', severity: 'MEDIUM' });
    list = alarms.upsertOpenAlarm(list, { ...base, id: 'c-ack', status: 'ACTIVE_ACK', acknowledged: true });
    list = alarms.upsertOpenAlarm(list, { ...base, id: 'c-cleared', status: 'CLEARED_UNACK', active: false });
    assert.deepEqual(list.map((a) => a.id), ['m', 'c-cleared', 'c-ack']);
    list = alarms.upsertOpenAlarm(list, { ...base, id: 'c-cleared', status: 'CLOSED', active: false, acknowledged: true });
    assert.deepEqual(list.map((a) => a.id), ['m', 'c-ack']);
    assert.equal(alarms.ackActionLabel({ status: 'ACTIVE_UNACK' }), 'Acknowledge');
    assert.equal(alarms.ackActionLabel({ status: 'CLEARED_UNACK' }), 'Acknowledge & close');
    assert.equal(alarms.ackActionLabel({ status: 'ACTIVE_ACK' }), null);
  });
});

describe('alarm UI role gating', () => {
  test('acknowledge: control roles only (same as valve alarms / backend CONTROL_ROLES)', () => {
    for (const r of EQUIPMENT_CONTROL_ROLES) assert.equal(alarms.canAcknowledgeAlarms(r), true, r);
    for (const r of ['operator', 'viewer', 'wua', 'survey', 'quality_assurance', 'executive_mechanic', '', null, undefined]) {
      assert.equal(alarms.canAcknowledgeAlarms(r), false, String(r));
    }
  });

  test('alarm limits: engineer / admin / super_admin only, same list as the backend', () => {
    const backend = src('../../backend/src/controllers/controllerDeviceController.ts');
    const m = backend.match(/export const ALARM_CONFIG_ROLES: readonly string\[\] = \[([^\]]+)\]/);
    assert.ok(m, 'backend ALARM_CONFIG_ROLES found');
    const backendRoles = m[1].split(',').map((x) => x.trim().replace(/'/g, '')).filter(Boolean).sort();
    assert.deepEqual([...alarms.ALARM_CONFIG_ROLES].sort(), backendRoles);
    for (const r of ['supervisor', 'ews', 'ows', 'operator', 'viewer', null]) assert.equal(alarms.canConfigureAlarms(r), false, String(r));
    for (const r of ['engineer', 'admin', 'super_admin']) assert.equal(alarms.canConfigureAlarms(r), true, r);
  });

  test('components honour the flags (Acknowledge hidden, alarm inputs disabled)', () => {
    const panel = src('../src/components/controllers/ControllerAlarmsPanel.tsx');
    assert.match(panel, /\{action && canAcknowledge && \(/);
    assert.match(panel, /can view alarms but not acknowledge/);
    const dialog = src('../src/components/controllers/detail/ChannelConfigDialog.tsx');
    assert.match(dialog, /<fieldset className="sm:pl-14 space-y-2" disabled=\{!canConfigureAlarms\}>/);
    assert.equal((dialog.match(/disabled=\{!canConfigureAlarms/g) ?? []).length, 4, 'AI fieldset + DI state, severity, message');
    const page = src('../src/app/scada/controllers/[id]/page.tsx');
    assert.match(page, /const canAckAlarms = canAcknowledgeAlarms\(role\)/);
    assert.match(page, /canAcknowledge=\{canAckAlarms\}/);
    assert.match(page, /canConfigureAlarms=\{canEditAlarms\}/);
    const dash = src('../src/components/dashboard/DashboardLiveSection.tsx');
    assert.match(dash, /canAcknowledge=\{canAcknowledgeAlarms\(role\)\}/);
  });
});

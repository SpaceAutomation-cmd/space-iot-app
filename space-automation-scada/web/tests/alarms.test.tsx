// Phase 2A: alarm state (WS alarm_snapshot / alarm_update), live alarm banner, Alarms & Events tab
// (Active / History / Rules), mimic alarm indicators and the demo's default alarm rules.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AlarmBanner } from '../src/components/AlarmBanner';
import { AlarmsView } from '../src/components/AlarmsView';
import { PumpHouseMimic } from '../src/components/PumpHouseMimic';
import {
  applyAlarm, bannerAlarm, canAcknowledge, canManageRules, conditionText, emptyAlarms, equipmentAlarms, fromAlarmList,
  reduceAlarmStream, sortedAlarms,
} from '../src/lib/alarms';
import { EngineApi } from '../src/lib/api';
import { createDemoPumpHouse, ensureDemoAlarmRules } from '../src/lib/demoProject';
import { A } from '../src/lib/pumpHouse';
import { clearToken, setToken } from '../src/lib/session';
import type { Alarm, AlarmCounts, AlarmRule } from '../src/lib/types';
import { DEVICE, FakeSocket, PROJECT, liveTag, registryOf, stateOf } from './fixtures';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let seq = 0;
function alarm(patch: Partial<Alarm> = {}): Alarm {
  seq += 1;
  return {
    id: `a${seq}`.padEnd(24, '0'), projectId: PROJECT, ruleId: `r${seq}`.padEnd(24, '0'), ruleKey: null, type: 'HI', severity: 'HIGH',
    state: 'ACTIVE_UNACK', message: `Alarm ${seq}`, tagId: `modbus:${DEVICE}:ai:0`, alias: A.sumpLevel, deviceId: DEVICE, value: 4.4,
    engineeringUnit: 'm', qualityReason: null, threshold: 4.3, simulation: false, raisedAt: `2026-12-20T08:00:0${seq % 10}Z`,
    clearedAt: null, ackedAt: null, ackedBy: null, ackNote: null, raiseCount: 1, updatedAt: null, ...patch,
  };
}

const counts = (list: Alarm[]): AlarmCounts => fromAlarmList(list).counts;

afterEach(() => { cleanup(); clearToken(); vi.unstubAllGlobals(); });

// ─── Pure state ──────────────────────────────────────────────────────────────

describe('alarm state (WebSocket alarm_snapshot / alarm_update)', () => {
  it('snapshot replaces, updates upsert, CLEARED leaves the list, counts are recomputed', () => {
    const hi = alarm({ severity: 'HIGH' });
    const crit = alarm({ severity: 'CRITICAL', type: 'DIGITAL_TRUE', alias: A.p2Fault, value: true });
    let s = reduceAlarmStream(emptyAlarms, { type: 'alarm_snapshot', projectId: PROJECT, serverTime: 'now', alarms: [hi, crit], counts: counts([hi, crit]) });
    expect(s.loaded).toBe(true);
    expect(s.counts).toMatchObject({ total: 2, unacked: 2, bySeverity: { CRITICAL: 1, HIGH: 1, MEDIUM: 0, LOW: 0 } });
    expect(sortedAlarms(s).map((a) => a.severity)).toEqual(['CRITICAL', 'HIGH']);
    s = reduceAlarmStream(s, { type: 'alarm_update', serverTime: 'now', event: 'ACKNOWLEDGED', alarm: { ...crit, state: 'ACTIVE_ACK' }, counts: counts([]) });
    expect(s.counts.unacked).toBe(1);
    expect(bannerAlarm(s)?.id).toBe(hi.id);                       // unacknowledged beats a higher acked severity
    s = reduceAlarmStream(s, { type: 'alarm_update', serverTime: 'now', event: 'CLEARED', alarm: { ...crit, state: 'CLEARED' }, counts: counts([]) });
    expect(Object.keys(s.byId)).toEqual([hi.id]);
    s = reduceAlarmStream(s, { type: 'heartbeat', serverTime: 'now' });
    expect(s.counts.total).toBe(1);
    expect(applyAlarm(s, { ...hi, state: 'CLEARED_UNACK' }).byId[hi.id].state).toBe('CLEARED_UNACK');
  });

  it('maps alarms to equipment by tag alias; COMM_LOSS marks everything', () => {
    const s = fromAlarmList([alarm({ alias: A.sumpLevel, severity: 'HIGH' }), alarm({ alias: A.sumpLevel, severity: 'CRITICAL', state: 'ACTIVE_ACK' }),
      alarm({ alias: A.p2Fault, type: 'DIGITAL_TRUE', severity: 'CRITICAL', state: 'CLEARED_UNACK' })]);
    const eq = equipmentAlarms(s);
    expect(eq['SUMP-01']).toEqual({ severity: 'CRITICAL', unacked: true, active: true, count: 2 });
    expect(eq['LT-101'].count).toBe(2);
    expect(eq['P-02']).toEqual({ severity: 'CRITICAL', unacked: true, active: false, count: 1 });
    expect(eq['P-01']).toBeUndefined();
    const lost = equipmentAlarms(fromAlarmList([alarm({ type: 'COMM_LOSS', alias: null, tagId: null, severity: 'CRITICAL' })]));
    expect(Object.keys(lost)).toEqual(expect.arrayContaining(['SUMP-01', 'P-01', 'P-03', 'MBFV-02', 'PT-101', 'IT-03']));
  });

  it('role rules and condition text match the engine', () => {
    expect(['operator', 'engineer', 'admin', 'super_admin'].every(canAcknowledge)).toBe(true);
    expect(['ews', 'ows', 'supervisor', undefined].some(canAcknowledge)).toBe(false);
    expect(canManageRules('engineer') && !canManageRules('operator')).toBe(true);
    expect(conditionText('HIHI', 4.6, 'm')).toBe('≥ 4.6 m');
    expect(conditionText('LOLO', 1.2, null)).toBe('≤ 1.2');
    expect(conditionText('COMM_LOSS', null)).toBe('PLC communication lost');
  });
});

// ─── Banner ──────────────────────────────────────────────────────────────────

describe('Live Alarm Banner', () => {
  it('is hidden without open alarms', () => {
    render(<AlarmBanner alarms={emptyAlarms} canAck onAck={() => {}} onOpen={() => {}} />);
    expect(screen.queryByTestId('alarm-banner')).toBeNull();
  });

  it('shows severity counts, the top unacked alarm with value and time, quick Ack and a jump to the tab', () => {
    const onAck = vi.fn();
    const onOpen = vi.fn();
    const top = alarm({ severity: 'CRITICAL', message: 'Sump level HIHI: overflow risk (>= 4.6 m)', value: 4.71, type: 'HIHI' });
    const s = fromAlarmList([alarm({ severity: 'HIGH' }), alarm({ severity: 'LOW', state: 'ACTIVE_ACK' }), top]);
    render(<AlarmBanner alarms={s} canAck onAck={onAck} onOpen={onOpen} />);
    const b = screen.getByTestId('alarm-banner');
    expect(b.className).toContain('alarm-banner-active-unack');                 // flashing
    expect(screen.getByTestId('banner-count-CRITICAL').textContent).toBe('CRITICAL 1');
    expect(screen.getByTestId('banner-count-HIGH').textContent).toBe('HIGH 1');
    expect(screen.getByTestId('banner-count-LOW').textContent).toBe('LOW 1');
    expect(screen.getByTestId('banner-message').textContent).toBe(top.message);
    expect(screen.getByTestId('banner-value').textContent).toBe('4.71 m');
    expect(screen.getByTestId('banner-time').textContent).not.toBe('—');
    fireEvent.click(screen.getByTestId('banner-ack'));
    expect(onAck).toHaveBeenCalledWith(top.id);
    fireEvent.click(screen.getByTestId('banner-open'));
    expect(onOpen).toHaveBeenCalled();
    expect(screen.getByTestId('banner-open').textContent).toContain('2 unacked');
  });

  it('is steady for ACTIVE_ACK (no Ack button), amber for CLEARED_UNACK, and disables Ack for read-only roles', () => {
    const { rerender } = render(<AlarmBanner alarms={fromAlarmList([alarm({ state: 'ACTIVE_ACK' })])} canAck onAck={() => {}} onOpen={() => {}} />);
    expect(screen.getByTestId('alarm-banner').className).toContain('alarm-banner-active-ack');
    expect(screen.queryByTestId('banner-ack')).toBeNull();
    rerender(<AlarmBanner alarms={fromAlarmList([alarm({ state: 'CLEARED_UNACK' })])} canAck={false} onAck={() => {}} onOpen={() => {}} />);
    expect(screen.getByTestId('alarm-banner').className).toContain('alarm-banner-cleared-unack');
    expect((screen.getByTestId('banner-ack') as HTMLButtonElement).disabled).toBe(true);
  });
});

// ─── Alarms & Events tab ─────────────────────────────────────────────────────

function rulesEngine(initial: AlarmRule[]) {
  const rules = [...initial];
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const events = Array.from({ length: 3 }, (_, i) => ({
    id: `e${i}`, projectId: PROJECT, alarmId: 'a', ruleId: 'r', event: (['CLEARED', 'ACKNOWLEDGED', 'RAISED'] as const)[i], state: 'CLEARED',
    ts: `2026-12-20T08:0${3 - i}:00Z`, type: 'HI', severity: 'HIGH', message: 'Pressure HI', tagId: null, alias: A.pressure, deviceId: DEVICE,
    value: 6.2, user: i === 1 ? { id: 'u1', name: 'Op One', email: 'op@example.invalid', role: 'operator' } : null,
    note: i === 1 ? 'Valve throttled' : null, reason: null, simulation: false,
  }));
  const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const path = u.pathname.replace(`/api/v1/scada/projects/${PROJECT}`, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/alarm-events') return json({ projectId: PROJECT, events, total: 3, limit: 100, offset: 0, nextOffset: null });
    if (method === 'GET' && path === '/alarm-rules') return json(rules);
    if (method === 'PATCH' && path.startsWith('/alarm-rules/')) {
      const i = rules.findIndex((r) => r.id === path.split('/')[2]);
      rules[i] = { ...rules[i], ...body };
      return json(rules[i]);
    }
    if (method === 'POST' && path === '/alarm-rules') {
      const r = { id: `new${rules.length}`.padEnd(24, '0'), projectId: PROJECT, ruleKey: null, alias: A.pressure, deviceId: DEVICE, createdAt: null, updatedAt: null,
        deadband: 0, delaySeconds: 0, enabled: true, threshold: null, tagId: null, ...body } as AlarmRule;
      rules.push(r);
      return json(r, 201);
    }
    if (method === 'POST' && path === '/alarm-rules/defaults') return json({ template: 'pump-house', created: ['a', 'b'], existing: [], skipped: [] });
    return json({ detail: { code: 'NOT_MOCKED', message: `${method} ${path}` } }, 404);
  });
  return { api: new EngineApi(() => 'tok', 'http://127.0.0.1:8001', fetchImpl as unknown as typeof fetch), calls, rules };
}

const RULE: AlarmRule = {
  id: 'r1'.padEnd(24, '0'), projectId: PROJECT, ruleKey: 'ph01.sump.hihi', type: 'HIHI', tagId: `modbus:${DEVICE}:ai:0`, alias: A.sumpLevel,
  deviceId: DEVICE, threshold: 4.6, deadband: 0.05, delaySeconds: 0, severity: 'CRITICAL', enabled: true,
  message: 'Sump level HIHI: overflow risk (>= 4.6 m)', createdAt: null, updatedAt: null,
};

function view(props: Partial<Parameters<typeof AlarmsView>[0]> & { api: EngineApi }) {
  const onAck = vi.fn(async () => {});
  const onAckAll = vi.fn(async () => {});
  const onError = vi.fn();
  render(<AlarmsView projectId={PROJECT} role="operator" alarms={emptyAlarms} registry={registryOf()} simulatorRunning={false}
                     onAck={onAck} onAckAll={onAckAll} onError={onError} {...props} />);
  return { onAck, onAckAll, onError };
}

describe('Alarms & Events tab', () => {
  it('Active Alarms: table columns, per-row Acknowledge with note, Acknowledge All', async () => {
    const { api } = rulesEngine([]);
    const a1 = alarm({ severity: 'CRITICAL', message: 'P-02 fault', type: 'DIGITAL_TRUE', alias: A.p2Fault, value: true });
    const a2 = alarm({ state: 'ACTIVE_ACK', ackedBy: { id: 'u1', name: 'Op One', email: 'op@example.invalid', role: 'operator' }, ackedAt: '2026-12-20T08:01:00Z', ackNote: 'on it' });
    const a3 = alarm({ state: 'CLEARED_UNACK', severity: 'LOW' });
    const { onAck, onAckAll } = view({ api, alarms: fromAlarmList([a1, a2, a3]) });
    const table = screen.getByTestId('active-alarms');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(
      ['Severity', 'State', 'Tag / Equipment', 'Message', 'Value', 'Raised At', 'Acked By', 'Acknowledge']);
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.getAttribute('data-state'))).toEqual(['ACTIVE_UNACK', 'CLEARED_UNACK', 'ACTIVE_ACK']);
    expect(screen.getByTestId(`alarm-row-${a2.id}`).textContent).toContain('Op One');
    expect(screen.getByTestId(`alarm-row-${a2.id}`).textContent).toContain('on it');
    expect(screen.queryByTestId(`ack-${a2.id}`)).toBeNull();
    expect(screen.getByTestId('sub-active-badge').textContent).toBe('2');
    fireEvent.change(screen.getByTestId(`ack-note-${a1.id}`), { target: { value: 'Reset at MCC' } });
    await act(async () => { fireEvent.click(screen.getByTestId(`ack-${a1.id}`)); });
    expect(onAck).toHaveBeenCalledWith(a1.id, 'Reset at MCC');
    fireEvent.change(screen.getByTestId('ack-all-note'), { target: { value: 'Shift handover' } });
    await act(async () => { fireEvent.click(screen.getByTestId('ack-all')); });
    expect(onAckAll).toHaveBeenCalledWith('Shift handover');
  });

  it('Active Alarms: read-only roles cannot acknowledge; empty state', () => {
    const { api } = rulesEngine([]);
    const a1 = alarm();
    view({ api, role: 'ews', alarms: fromAlarmList([a1]) });
    expect((screen.getByTestId(`ack-${a1.id}`) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('ack-all') as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    view({ api, alarms: emptyAlarms });
    expect(screen.getByTestId('no-alarms')).toBeTruthy();
  });

  it('Alarm History: newest first with user attribution, Refresh re-fetches', async () => {
    const { api, calls } = rulesEngine([]);
    view({ api, initialSubView: 'history' });
    const table = await screen.findByTestId('alarm-history');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getAllByRole('cell')[1].textContent)).toEqual(['CLEARED', 'ACKNOWLEDGED', 'RAISED']);
    expect(rows[1].textContent).toContain('Op One');
    expect(rows[1].textContent).toContain('op@example.invalid');
    expect(rows[1].textContent).toContain('Valve throttled');
    expect(rows[0].textContent).toContain('system');
    const before = calls.filter((c) => c.path === '/alarm-events').length;
    await act(async () => { fireEvent.click(screen.getByTestId('history-refresh')); });
    expect(calls.filter((c) => c.path === '/alarm-events').length).toBe(before + 1);
  });

  it('Alarm Rules: condition / deadband / delay / severity, enable toggle, add a rule, defaults', async () => {
    const { api, calls, rules } = rulesEngine([RULE]);
    view({ api, role: 'engineer', initialSubView: 'rules' });
    const row = await screen.findByTestId(`rule-row-${RULE.id}`);
    expect(screen.getByTestId(`rule-condition-${RULE.id}`).textContent).toBe('≥ 4.6 m');
    expect(row.textContent).toContain('0.05');
    expect(row.textContent).toContain('CRITICAL');
    await act(async () => { fireEvent.click(screen.getByTestId(`rule-toggle-${RULE.id}`)); });
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ path: `/alarm-rules/${RULE.id}`, body: { enabled: false } });
    expect((screen.getByTestId(`rule-toggle-${RULE.id}`) as HTMLInputElement).checked).toBe(false);
    // add: Header Pressure HI
    fireEvent.click(screen.getByTestId('rule-add'));
    const form = screen.getByTestId('rule-form');
    fireEvent.change(within(form).getByTestId('rule-type'), { target: { value: 'HI' } });
    fireEvent.change(within(form).getByTestId('rule-tag'), { target: { value: `modbus:${DEVICE}:ai:1` } });
    fireEvent.click(within(form).getByTestId('rule-save'));
    expect((await screen.findByTestId('rule-problem')).textContent).toContain('threshold');
    fireEvent.change(within(form).getByTestId('rule-threshold'), { target: { value: '6' } });
    fireEvent.change(within(form).getByTestId('rule-deadband'), { target: { value: '0.2' } });
    fireEvent.change(within(form).getByTestId('rule-severity'), { target: { value: 'HIGH' } });
    fireEvent.change(within(form).getByTestId('rule-message'), { target: { value: 'Header pressure HI' } });
    await act(async () => { fireEvent.click(within(form).getByTestId('rule-save')); });
    expect(calls.find((c) => c.method === 'POST' && c.path === '/alarm-rules')?.body).toEqual({
      type: 'HI', severity: 'HIGH', message: 'Header pressure HI', enabled: true, delaySeconds: 0,
      tagId: `modbus:${DEVICE}:ai:1`, threshold: 6, deadband: 0.2 });
    expect(rules).toHaveLength(2);
    expect(screen.queryByTestId('rule-form')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('rules-defaults')); });
    expect(calls.some((c) => c.method === 'POST' && c.path === '/alarm-rules/defaults')).toBe(true);
  });

  it('Alarm Rules: COMM_LOSS rules take a PLC; operators see the list read-only', async () => {
    const { api, calls } = rulesEngine([RULE]);
    view({ api, role: 'engineer', initialSubView: 'rules' });
    await screen.findByTestId(`rule-row-${RULE.id}`);
    fireEvent.click(screen.getByTestId('rule-add'));
    const form = screen.getByTestId('rule-form');
    fireEvent.change(within(form).getByTestId('rule-type'), { target: { value: 'COMM_LOSS' } });
    expect(within(form).queryByTestId('rule-threshold')).toBeNull();
    fireEvent.change(within(form).getByTestId('rule-message'), { target: { value: 'PLC lost' } });
    await act(async () => { fireEvent.click(within(form).getByTestId('rule-save')); });
    expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({ type: 'COMM_LOSS', deviceId: DEVICE, tagId: null, threshold: null });
    cleanup();
    view({ api: rulesEngine([RULE]).api, role: 'operator', initialSubView: 'rules' });
    await screen.findByTestId(`rule-row-${RULE.id}`);
    expect((screen.getByTestId(`rule-toggle-${RULE.id}`) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByTestId('rule-add')).toBeNull();
    expect(screen.getByTestId('rules-readonly')).toBeTruthy();
  });

  it('shows simulator fault injection only while the simulator runs', async () => {
    const fetchImpl = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) =>
      json({ running: true, faults: JSON.parse(String(init?.body)) }));
    const api = new EngineApi(() => 'tok', 'http://e', fetchImpl as unknown as typeof fetch);
    view({ api, simulatorRunning: true });
    await act(async () => { fireEvent.click(screen.getByTestId('fault-comm-loss')); });
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ wireBreak: [], commLoss: [DEVICE] });
    expect(screen.getByTestId('fault-comm-loss').textContent).toBe('Restore PLC comms');
    await act(async () => { fireEvent.click(screen.getByTestId('fault-wire-break')); });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body)).wireBreak).toEqual([`modbus:${DEVICE}:ai:0`]);
    cleanup();
    view({ api, simulatorRunning: false });
    expect(screen.queryByTestId('fault-injection')).toBeNull();
  });
});

// ─── Mimic ───────────────────────────────────────────────────────────────────

describe('Pump House mimic alarm indicators', () => {
  it('marks equipment linked to an open alarm; flashing while unacknowledged', () => {
    const s = fromAlarmList([alarm({ alias: A.p2Fault, type: 'DIGITAL_TRUE', severity: 'CRITICAL' }),
      alarm({ alias: A.pressure, severity: 'HIGH', state: 'ACTIVE_ACK' })]);
    render(<PumpHouseMimic live={stateOf([liveTag(A.p2Fault, { value: true })])} registry={registryOf()} onSelect={() => {}} alarmed={equipmentAlarms(s)} />);
    const p2 = screen.getByTestId('alarm-ind-P-02');
    expect(p2.getAttribute('data-severity')).toBe('CRITICAL');
    expect(p2.getAttribute('class')).toContain('alarm-ind-unack');
    expect(screen.getByTestId('equip-P-02').getAttribute('data-alarm')).toBe('CRITICAL');
    expect(screen.getByTestId('equip-P-02').getAttribute('aria-label')).toContain('unacknowledged');
    const pt = screen.getByTestId('alarm-ind-PT-101');
    expect(pt.getAttribute('class')).not.toContain('alarm-ind-unack');           // acknowledged: steady
    expect(screen.queryByTestId('alarm-ind-P-01')).toBeNull();
    expect(screen.queryByTestId('alarm-ind-SUMP-01')).toBeNull();
    expect(screen.getByTestId('equip-P-01').getAttribute('data-alarm')).toBeNull();
  });
});

// ─── App: stream -> banner, badge, tab, quick ack ────────────────────────────

const exp = Math.floor(Date.now() / 1000) + 900;
const TOKEN = `h.${btoa(JSON.stringify({ _id: 'u1', type: 'access', exp })).replace(/=+$/, '')}.s`;

describe('App alarm wiring', () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
  });

  it('alarm_snapshot / alarm_update drive the banner, tab badge and mimic; quick Ack calls the engine', async () => {
    const top = alarm({ severity: 'CRITICAL', alias: A.p1Fault, type: 'DIGITAL_TRUE', value: true, message: 'Pump P-01 fault / trip' });
    const posts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (init?.method === 'POST') {
        posts.push(path);
        return json({ ...top, state: 'ACTIVE_ACK', ackedBy: { id: 'u1', name: 'Op', email: null, role: 'operator' } });
      }
      if (path.endsWith('/health')) return json({ status: 'ok' });
      if (path.endsWith('/me')) return json({ id: 'u1', name: 'Op', role: 'operator', canAccessScada: true });
      if (path.endsWith('/projects')) return json([{ id: PROJECT, name: 'PH-01 Main Pumping Station', description: null, schemaVersion: 1, createdAt: 'x', updatedAt: 'x' }]);
      if (path.endsWith('/plc-tags')) return json([]);
      if (path.endsWith('/alarms')) return json({ projectId: PROJECT, serverTime: 'now', alarms: [], counts: counts([]) });
      if (path.endsWith('/live')) return json({ projectId: PROJECT, serverTime: 'now', staleAfterSeconds: 90, simulator: { running: false }, tags: [], byAlias: {} });
      return json({ detail: { code: 'NOT_MOCKED', message: path } }, 404);
    }));
    setToken(TOKEN);
    render(<App />);
    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
    const sock = FakeSocket.instances.at(-1)!;
    await act(async () => {
      sock.open();
      sock.message({ type: 'snapshot', projectId: PROJECT, serverTime: 'now', staleAfterSeconds: 90, simulator: { running: false }, tags: [] });
      sock.message({ type: 'alarm_snapshot', projectId: PROJECT, serverTime: 'now', alarms: [], counts: counts([]) });
    });
    expect(screen.queryByTestId('alarm-banner')).toBeNull();
    await act(async () => {
      sock.message({ type: 'alarm_update', serverTime: 'now', event: 'RAISED', alarm: top, counts: counts([top]) });
    });
    expect(screen.getByTestId('banner-message').textContent).toBe('Pump P-01 fault / trip');
    expect(screen.getByTestId('alarms-badge').textContent).toBe('1');
    expect(screen.getByTestId('alarm-ind-P-01')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('banner-ack')).toBeTruthy());
    await act(async () => { fireEvent.click(screen.getByTestId('banner-ack')); });
    expect(posts).toEqual([`/api/v1/scada/projects/${PROJECT}/alarms/${top.id}/ack`]);
    expect(screen.getByTestId('alarm-banner').getAttribute('data-state')).toBe('ACTIVE_ACK');
    expect(screen.queryByTestId('alarms-badge')).toBeNull();
    fireEvent.click(screen.getByTestId('banner-open'));
    expect(screen.getByTestId('alarms-view')).toBeTruthy();
    expect(screen.getByTestId(`alarm-state-${top.id}`).textContent).toBe('ACTIVE · ACK');
  });
});

// ─── Demo ────────────────────────────────────────────────────────────────────

describe('Create Demo Pump House: default alarm rules', () => {
  it('applies the pump-house template and reports it; a 403 does not fail the demo', async () => {
    const ok = new EngineApi(() => 't', 'http://e', (async () => json({ template: 'pump-house', created: ['x'], existing: ['y', 'z'], skipped: [] })) as unknown as typeof fetch);
    expect(await ensureDemoAlarmRules(ok, PROJECT)).toBe('alarm rules: 1 created, 2 already present');
    const denied = new EngineApi(() => 't', 'http://e', (async () => json({ detail: { code: 'ROLE_FORBIDDEN', message: 'no' } }, 403)) as unknown as typeof fetch);
    expect(await ensureDemoAlarmRules(denied, PROJECT)).toContain('engineer or admin');
  });

  it('runs as the last step of the demo flow', async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname.replace('/api/v1/scada', '');
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${path}`);
      if (method === 'POST' && path === '/projects') return json({ id: PROJECT, name: 'PH-01 Main Pumping Station' }, 201);
      if (path.endsWith('/plc-devices')) return method === 'POST' ? json({ id: DEVICE }, 201) : json([]);
      if (path.endsWith('/sync-tags')) return json({ created: 0, kept: 0, tagCount: 0, orphaned: [] });
      if (path.endsWith('/plc-tags')) return json([]);
      if (path.endsWith('/alarm-rules/defaults')) return json({ template: 'pump-house', created: new Array(15).fill('k'), existing: [], skipped: [] });
      return json({ detail: { code: 'NOT_MOCKED', message: path } }, 404);
    });
    const steps: string[] = [];
    const res = await createDemoPumpHouse(new EngineApi(() => 't', 'http://e', fetchImpl as unknown as typeof fetch), (s) => steps.push(s));
    expect(steps.slice(-2)).toEqual(['Creating default Pump House alarm rules', 'Done']);
    expect(calls.at(-1)).toBe(`POST /projects/${PROJECT}/alarm-rules/defaults`);
    expect(res.alarmRules).toBe('alarm rules: 15 created, 0 already present');
  });
});

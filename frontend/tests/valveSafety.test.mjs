// Valve safety, website part: a time before every ON, immediate OFF, "Not confirmed" instead of a
// guessed OFF, the "OFF not confirmed" alarm, the site check and the server's real reasons.
import './helpers/tsResolve.mjs';
import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { configureStore } from '@reduxjs/toolkit';

const storage = new Map();
globalThis.localStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) };
globalThis.window = { localStorage: globalThis.localStorage, addEventListener() {}, removeEventListener() {}, location: { origin: 'http://localhost', pathname: '/', search: '' }, dispatchEvent() {} };

const { loadComponent, cleanupComponents } = await import('./helpers/componentHarness.mjs');
const { mount, findAll, textOf } = await import('./helpers/hookRuntime.mjs');
const slice = await import('../src/store/slices/manifoldSlice.ts');
const lib = await import('../src/lib/valveStatus.ts');
const REAL = ['@/store/slices/manifoldSlice', '@/lib/valveStatus', '@/lib/config', '@/lib/apiFetch', '@/lib/equipmentControl'];
const actions = await loadComponent('components/valves/valveActions.tsx', { real: REAL });
after(cleanupComponents);

const read = (rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let calls = [];
let reply = () => json(200, { success: true });
globalThis.fetch = async (url, init = {}) => {
  const call = { path: new URL(String(url)).pathname, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined };
  calls.push(call);
  return reply(call);
};
beforeEach(() => { calls = []; reply = () => json(200, { success: true }); });

const valve = (n, op = {}, zone) => ({
  _id: `v${n}`, valveNumber: n, position: { flowOrder: n, zone: zone ?? `Zone ${n}` }, alarms: [], schedules: [],
  operationalData: { currentStatus: 'OFF', reportedAt: iso(60_000), mode: 'MANUAL', cycleCount: 0, totalRuntime: 0, ...op },
});
function newStore(valves) {
  const store = configureStore({ reducer: { manifolds: slice.default } });
  store.dispatch({ type: 'manifolds/fetchManifoldDetail/fulfilled', payload: { manifold: { _id: 'm1', manifoldId: 'MANIFOLD-A1', name: 'Pump house' }, valves } });
  return store;
}
const op = (store, i = 0) => store.getState().manifolds.valves.m1[i].operationalData;
const button = (tree, label) => findAll(tree, (n) => n.type === 'button' && textOf(n).includes(label))[0];
/** Mounts the hook; `api` is what a page gets. */
function mountActions(store, canControl = true) {
  const box = {};
  const m = mount(() => { box.api = actions.useValveActions(canControl); return box.api.dialogs; }, store);
  return { ...m, box, settle: () => m.settle(), dialog: async (type) => findAll(await m.settle(), (n) => n.type === type)[0] };
}

describe('status shown', () => {
  const { valveDisplay, valveLabel } = lib;
  test('OFF only when the board confirmed it', () => {
    assert.equal(valveLabel({ currentStatus: 'OFF', reportedAt: iso() }), 'OFF');
    for (const o of [
      { currentStatus: 'OFF' },                                                  // never reported (old board)
      { currentStatus: 'OFF', reportedAt: iso(), onSince: iso() },               // ON sent, no answer
      { currentStatus: 'OFF', reportedAt: iso(), offPendingSince: iso() },
      { currentStatus: 'ON', reportedAt: iso(60_000), requestedAt: iso(30_000), offPendingSince: iso(30_000) },
      undefined,
    ]) assert.equal(valveLabel(o), 'Not confirmed', JSON.stringify(o));
  });
  test('the board still reports ON after the OFF: ON; site check: its own label', () => {
    assert.equal(valveDisplay({ currentStatus: 'ON', reportedAt: iso(), requestedAt: iso(30_000), offPendingSince: iso(30_000) }), 'ON');
    assert.equal(valveDisplay({ currentStatus: 'ON', reportedAt: iso(60_000), siteCheckedAt: iso() }), 'CLOSED_ON_SITE');
    assert.equal(valveDisplay({ currentStatus: 'ON', reportedAt: iso(), siteCheckedAt: iso(60_000) }), 'ON');
  });
  test('store: ON and OFF stay "Not confirmed" until a status that counts', async () => {
    const store = newStore([valve(1)]);
    const label = () => lib.valveLabel(op(store));
    await store.dispatch(slice.sendValveCommand({ valveId: 'v1', action: 'ON', durationSec: 60 }));
    assert.equal(label(), 'Not confirmed');
    const status = (v) => store.dispatch(slice.updateValveStatus({ manifoldId: 'MANIFOLD-A1', valves: [{ valveNumber: 1, ...v }] }));
    status({ status: 'OFF', unconfirmed: true });
    assert.equal(label(), 'Not confirmed');
    status({ status: 'ON' });
    assert.equal(label(), 'ON');
    await store.dispatch(slice.sendValveCommand({ valveId: 'v1', action: 'OFF' }));
    store.dispatch(slice.commandStatusUpdate({ commandId: 'c', manifoldId: 'MANIFOLD-A1', valveId: 'v1', valveNumber: 1, action: 'OFF', status: 'EXPIRED' }));
    assert.notEqual(label(), 'OFF', 'an expired OFF is not an OFF');
    status({ status: 'OFF' });
    assert.equal(label(), 'OFF');
  });
  test('an OFF another browser is waiting for is not shown as OFF', () => {
    const store = newStore([valve(1)]);
    store.dispatch(slice.updateValveStatus({ manifoldId: 'MANIFOLD-A1', valves: [{ valveNumber: 1, status: 'OFF', unconfirmed: true }] }));
    assert.equal(lib.valveLabel(op(store)), 'Not confirmed');
  });
  test('no screen prints or counts the raw saved status', () => {
    for (const f of ['app/scada/page.tsx', 'app/manifolds/[id]/page.tsx', 'app/reports/page.tsx']) {
      assert.doesNotMatch(read(f), /\{\s*(vv?|valve)\.operationalData\.currentStatus\s*\}|currentStatus === 'O/, f);
    }
    assert.match(read('hooks/useConsoleSocket.ts'), /v\.unconfirmed \? \{ \.\.\.v, status: VALVE_DISPLAY_LABEL\.NOT_CONFIRMED \}/);
  });
});

describe('ON asks for a time, OFF does not', () => {
  test('minutes: 30 by default, 1 to 240, whole numbers', () => {
    assert.equal(lib.DEFAULT_ON_MINUTES, 30);
    assert.deepEqual(lib.parseOnMinutes('240'), { sec: 14_400 });
    for (const bad of ['', '0', '-1', '241', '1.5', 'x']) assert.ok('error' in lib.parseOnMinutes(bad), bad);
  });

  test('ON sends nothing until the dialog is confirmed, then sends the duration', async () => {
    const store = newStore([valve(1)]);
    const a = mountActions(store);
    await a.settle();
    a.box.api.askOn([valve(1)]);
    const dialog = await a.dialog(actions.ValveOnDialog);
    assert.deepEqual(dialog.props.names, ['Valve 1 (Zone 1)']);
    assert.equal(calls.length, 0);
    await dialog.props.onConfirm(1800);
    assert.deepEqual(calls.map((c) => [c.path, c.body]), [['/api/valves/v1/command', { action: 'ON', duration: 1800 }]]);
  });

  test('the dialog starts at 30 minutes and refuses more than 4 hours', async () => {
    const sent = [];
    const m = mount(actions.ValveOnDialog, newStore([]), { names: ['Valve 1'], onConfirm: async (s) => { sent.push(s); }, onClose() {} });
    let tree = await m.settle();
    const input = () => findAll(tree, (n) => n.type === 'input')[0];
    assert.equal(input().props.value, '30');
    await tree.props.onConfirm();
    assert.deepEqual(sent, [1800]);
    input().props.onChange({ target: { value: '241' } });
    tree = await m.settle();
    assert.equal(tree.props.confirmDisabled, true);
    await tree.props.onConfirm();
    assert.equal(sent.length, 1);
  });

  test('OFF goes at once without a dialog, also for all valves', async () => {
    const store = newStore([valve(1), valve(2)]);
    const a = mountActions(store);
    await a.settle();
    await a.box.api.sendOff([valve(1), valve(2)]);
    assert.deepEqual(calls.map((c) => c.body), [{ action: 'OFF' }, { action: 'OFF' }]);
    assert.equal(await a.dialog(actions.ValveOnDialog), undefined);
  });

  test('view-only users can neither open the dialog nor send', async () => {
    const a = mountActions(newStore([valve(1)]), false);
    await a.settle();
    a.box.api.askOn([valve(1)]);
    a.box.api.askSiteCheck(valve(1));
    await a.box.api.sendOff([valve(1)]);
    assert.deepEqual(findAll(await a.settle(), (n) => typeof n.type === 'function'), []);
    assert.equal(calls.length, 0);
  });

  test('SCADA: "All ON" opens the time dialog; manifold page: OFF only needs the role', () => {
    const scada = read('app/scada/page.tsx');
    assert.match(scada, /label: 'All ON', action: \(\) => askOn\(manifoldValves\)/);
    assert.match(scada, /disabled=\{batchPending !== null && btn\.key !== 'OFF'\}/);
    const page = read('app/manifolds/[id]/page.tsx');
    assert.match(page, /onOff=\{\(\) => \{ void sendOff\(\[valve\]\); \}\}/);
    for (const src of [scada, page]) assert.doesNotMatch(src, /sendValveCommand|onValveCommand/);
  });
});

describe('ON / OFF buttons of a valve', () => {
  const render = (over = {}) => {
    const clicked = [];
    const tree = actions.ValveButtons({ canControl: true, showOn: true, onDisabled: false, onOn: () => clicked.push('ON'), onOff: () => clicked.push('OFF'), ...over });
    const all = findAll(tree, (n) => n.props?.size === 'sm');
    return { clicked, labels: all.map((b) => textOf(b).trim()), get: (label) => all.find((b) => textOf(b).trim() === label) };
  };
  test('AUTO mode: OFF is there and works, ON is not', () => {
    const r = render({ showOn: false, onDisabled: true });
    assert.deepEqual(r.labels, ['OFF']);
    assert.equal(r.get('OFF').props.disabled, false);
    r.get('OFF').props.onClick();
    assert.deepEqual(r.clicked, ['OFF']);
  });
  test('MANUAL mode: both; a board that is offline or a valve that is ON disables only ON', () => {
    const r = render({ onDisabled: true });
    assert.deepEqual(r.labels, ['ON', 'OFF']);
    assert.deepEqual([r.get('ON').props.disabled, r.get('OFF').props.disabled], [true, false]);
    assert.equal(render({ canControl: false }).get('OFF').props.disabled, true, 'view-only');
  });
  test('the manifold page shows the buttons in every mode; the mode only hides ON', () => {
    const page = read('app/manifolds/[id]/page.tsx');
    const area = page.slice(page.indexOf('{/* Control area */}'), page.indexOf('<OffPendingNote'));
    assert.match(area, /<div className="[^"]*">\s*<ValveButtons\s/, 'first element, outside any condition');
    assert.match(area, /showOn=\{globalMode === 'MANUAL'\}/);
    assert.equal(area.match(/globalMode/g).length, 1);
  });
});

describe("the server's real reason", () => {
  test('a refused ON keeps the dialog open with the reason, and a retry goes only to the refused valve', async () => {
    const store = newStore([valve(1), valve(2, {}, 'North field')]);
    const a = mountActions(store);
    await a.settle();
    a.box.api.askOn([valve(1), valve(2, {}, 'North field')]);
    const reason = 'This valve has been ON for the maximum time (4 hours).';
    reply = (c) => (c.path.includes('/v2/') ? json(409, { code: 'MAX_ON_REACHED', message: reason }) : json(200, { success: true }));
    const dialog = await a.dialog(actions.ValveOnDialog);
    await assert.rejects(dialog.props.onConfirm(60), { message: `Valve 2 (North field): ${reason}` });
    assert.deepEqual((await a.dialog(actions.ValveOnDialog)).props.names, ['Valve 2 (North field)']);
    assert.match(store.getState().manifolds.error, /^Valve 2 ON: This valve has been ON for the maximum time/);
  });

  test('ConfirmDialog shows the reason of a rejection and stays open', async () => {
    let closed = 0;
    const m = mount(actions.ConfirmDialog, newStore([]), { title: 'T', confirmLabel: 'Go', children: null, onConfirm: async () => { throw new Error('Real reason'); }, onClose: () => { closed += 1; } });
    button(await m.settle(), 'Go').props.onClick();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(textOf(findAll(await m.settle(), (n) => n.props.role === 'alert')), 'Real reason');
    assert.equal(closed, 0);
  });

  test('a blocked delete gives the server message with the valve', async () => {
    const store = newStore([valve(2)]);
    const message = 'Manifold not deleted: Valve 2 did not confirm OFF and may still be ON.';
    reply = () => json(409, { code: 'VALVE_OFF_NOT_CONFIRMED', message });
    const r = await store.dispatch(slice.deleteManifold('m1'));
    assert.equal(r.error.message, message);
    assert.equal(store.getState().manifolds.error, message);
    assert.equal(store.getState().manifolds.valves.m1.length, 1, 'still there');
  });

  test('answers without JSON still give a readable reason', async () => {
    assert.equal(await lib.serverReason(new Response('<html>', { status: 502 }), 'Not sent'), 'Not sent (HTTP 502)');
    assert.equal(await lib.serverReason(json(429, { error: 'Too many', message: 'Please wait' }), 'x'), 'Please wait');
  });
});

describe('"OFF not confirmed" alarm and site check', () => {
  test('the socket event raises the alarm with the valve name and the manifold', async () => {
    const store = newStore([valve(1), valve(2, { currentStatus: 'ON' }, 'North field')]);
    await store.dispatch(slice.sendValveCommand({ valveId: 'v2', action: 'OFF' }));
    const props = () => ({ valves: store.getState().manifolds.valves.m1, manifoldName: 'Pump house', canControl: true, onSiteCheck() {} });
    assert.equal(actions.OffNotConfirmedAlarm(props()), null);
    const message = 'OFF not confirmed: valve 2 (North field) did not confirm OFF.';
    store.dispatch(slice.commandStatusUpdate({ commandId: 'c', manifoldId: 'MANIFOLD-A1', valveId: 'v2', valveNumber: 2, action: 'OFF', status: 'EXPIRED', message }));
    const tree = actions.OffNotConfirmedAlarm(props());
    assert.equal(tree.props.role, 'alert');
    assert.match(textOf(tree), /OFF not confirmed.*Valve 2 \(North field\) on Pump house/s);
    assert.doesNotMatch(textOf(tree), /Valve 1/);
    assert.equal(store.getState().manifolds.error, message);
    for (const f of ['app/scada/page.tsx', 'app/manifolds/[id]/page.tsx']) assert.match(read(f), /<OffNotConfirmedAlarm valves=\{manifoldValves\}/, f);
  });

  test('site check: dialog first, one request that is not a command, then the block is gone', async () => {
    const v = valve(2, { currentStatus: 'ON', offPendingSince: iso(3_600_000), offAlarmAt: iso(), requestedAt: iso(3_600_000) });
    const store = newStore([v]);
    const a = mountActions(store);
    await a.settle();
    a.box.api.askSiteCheck(v);
    const dialog = await a.dialog(actions.SiteCheckDialog);
    assert.equal(calls.length, 0);
    reply = () => json(200, { success: true, valveId: 'v2', siteCheckedAt: iso() });
    await dialog.props.onConfirm();
    assert.deepEqual(calls, [{ path: '/api/valves/v2/confirm-closed', method: 'POST', body: { confirm: true } }]);
    assert.equal(op(store).offPendingSince, undefined);
    assert.equal(lib.valveLabel(op(store)), 'Closed (checked on site)');
  });

  test('the site check is not offered for a valve that is simply running or was switched OFF just now', () => {
    assert.equal(lib.offOverdue({ currentStatus: 'ON' }), false);
    assert.equal(lib.offOverdue({ offPendingSince: iso(5_000) }), false);
    assert.equal(lib.offOverdue({ offPendingSince: iso(40_000) }), true);
  });
});

describe('console widgets', () => {
  const loadWidget = async (name) => (await loadComponent(`components/console/widgets/${name}.tsx`, {
    real: [...REAL],
    fakes: {
      '@/hooks/useCanControlEquipment': 'data:text/javascript,export const useCanControlEquipment = () => true;',
      './shared/sendControl': new URL('../src/components/console/widgets/shared/sendControl.ts', import.meta.url).href,
      '@/components/valves/valveActions': 'data:text/javascript,export const AllRelaysOnDialog = "all-on-dialog"; export const ValveOnDialog = "valve-on-dialog";',
    },
  }))[name];
  const find = (tree, type) => findAll(tree, (n) => n.type === type)[0];

  test('relay grid: "All ON" asks first, "All OFF" goes at once, a refusal is shown', async () => {
    const m = mount(await loadWidget('RelayGridWidget'), newStore([]), { widget: { label: 'Pumps', onPress: { mqttDeviceId: 'd1' } }, liveValue: null, isEditMode: false });
    button(await m.settle(), 'All ON').props.onClick();
    const dialog = find(await m.settle(), 'all-on-dialog');
    assert.equal(calls.length, 0);
    await dialog.props.onConfirm();
    assert.deepEqual(calls.at(-1).body, { relay: 'all', state: true });
    reply = () => json(503, { error: 'Command not sent', message: 'The MQTT broker is not connected.' });
    button(await m.settle(), 'All OFF').props.onClick();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls.at(-1).body, { relay: 'all', state: false });
    assert.match(textOf(await m.settle()), /The MQTT broker is not connected\./);
  });

  test('valve button: ON asks for a time and sends it; OFF goes at once', async () => {
    const Button = await loadWidget('ButtonWidget');
    const widget = (valveAction) => ({ label: 'North', onPress: { apiType: 'valve', valveId: 'v1', valveAction, releaseValue: 0 } });
    const on = mount(Button, newStore([]), { widget: widget('ON'), isEditMode: false });
    const b = button(await on.settle(), 'North').props;
    await b.onMouseDown(); b.onClick(); await b.onMouseUp();
    const dialog = find(await on.settle(), 'valve-on-dialog');
    assert.equal(calls.length, 0);
    await dialog.props.onConfirm(900);
    assert.deepEqual(calls.map((c) => c.body), [{ action: 'ON', duration: 900 }]);
    const off = mount(Button, newStore([]), { widget: widget('OFF'), isEditMode: false });
    button(await off.settle(), 'North').props.onClick();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls.at(-1).body, { action: 'OFF' });
  });

  test('valve switch: turning it off sends OFF (it used to send ON)', async () => {
    const m = mount(await loadWidget('SwitchWidget'), newStore([]), { widget: { label: 'N', onPress: { apiType: 'valve', valveId: 'v1', valveAction: 'ON' } }, liveValue: { rawValue: 'ON' }, isEditMode: false });
    const root = findAll(await m.settle(), (n) => 'onCheckedChange' in n.props)[0];
    await root.props.onCheckedChange(false);
    assert.deepEqual(calls.map((c) => c.body), [{ action: 'OFF' }]);
    root.props.onCheckedChange(true);
    assert.ok(find(await m.settle(), 'valve-on-dialog'));
    assert.equal(calls.length, 1);
  });

  test('device page: "All ON" opens the confirmation', () => {
    const src = read('app/devices/[id]/page.tsx');
    assert.match(src, /onClick=\{\(\) => setAllOnOpen\(true\)\}/);
    assert.match(src, /<AllRelaysOnDialog [^>]*onConfirm=\{\(\) => toggleAllRelays\(true\)\}/);
    assert.match(src, /onClick=\{\(\) => toggleAllRelays\(false\)\}/);
  });
});

test('new manifold form: safe default pins, the same as the server', () => {
  const server = readFileSync(new URL('../../backend/src/controllers/manifoldController.ts', import.meta.url), 'utf8');
  assert.deepEqual(lib.DEFAULT_VALVE_PINS, [25, 26, 27, 33]);
  assert.match(server, /DEFAULT_VALVE_PINS = \[25, 26, 27, 33\]/);
  const form = read('app/manifolds/create/page.tsx');
  assert.match(form, /gpioPins: \[\.\.\.DEFAULT_VALVE_PINS\]/);
  assert.doesNotMatch(form, /12, 13, 14, 15/);
});

// Console widgets and device page: confirmation before "All ON", the server's real reasons, plain
// button / switch commands, and what is left of the removed manifold (valve) widgets.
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
const { serverReason } = await import('../src/lib/serverReason.ts');
const { VALVE_WIDGET_RETIRED } = await import('../src/components/console/widgets/shared/sendControl.ts');
const REAL = ['@/lib/serverReason', '@/lib/config', '@/lib/apiFetch', '@/lib/equipmentControl'];
const { ConfirmDialog } = await loadComponent('components/controls/ConfirmDialog.tsx', { real: REAL });
after(cleanupComponents);

const read = (rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let calls = [];
let reply = () => json(200, { success: true });
globalThis.fetch = async (url, init = {}) => {
  const call = { path: new URL(String(url)).pathname, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined };
  calls.push(call);
  return reply(call);
};
beforeEach(() => { calls = []; reply = () => json(200, { success: true }); });

const newStore = () => configureStore({ reducer: (s = {}) => s });
const button = (tree, label) => findAll(tree, (n) => n.type === 'button' && textOf(n).includes(label))[0];

describe("the server's real reason", () => {
  test('ConfirmDialog shows the reason of a rejection and stays open', async () => {
    let closed = 0;
    const m = mount(ConfirmDialog, newStore(), { title: 'T', confirmLabel: 'Go', children: null, onConfirm: async () => { throw new Error('Real reason'); }, onClose: () => { closed += 1; } });
    button(await m.settle(), 'Go').props.onClick();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(textOf(findAll(await m.settle(), (n) => n.props.role === 'alert')), 'Real reason');
    assert.equal(closed, 0);
  });

  test('answers without JSON still give a readable reason', async () => {
    assert.equal(await serverReason(new Response('<html>', { status: 502 }), 'Not sent'), 'Not sent (HTTP 502)');
    assert.equal(await serverReason(json(429, { error: 'Too many', message: 'Please wait' }), 'x'), 'Please wait');
  });
});

describe('console widgets', () => {
  const loadWidget = async (name) => (await loadComponent(`components/console/widgets/${name}.tsx`, {
    real: [...REAL],
    fakes: {
      '@/hooks/useCanControlEquipment': 'data:text/javascript,export const useCanControlEquipment = () => true;',
      './shared/sendControl': new URL('../src/components/console/widgets/shared/sendControl.ts', import.meta.url).href,
      '@/components/controls/ConfirmDialog': 'data:text/javascript,export const AllRelaysOnDialog = "all-on-dialog";',
    },
  }))[name];
  const find = (tree, type) => findAll(tree, (n) => n.type === type)[0];

  test('relay grid: "All ON" asks first, "All OFF" goes at once, a refusal is shown', async () => {
    const m = mount(await loadWidget('RelayGridWidget'), newStore(), { widget: { label: 'Pumps', onPress: { mqttDeviceId: 'd1' } }, liveValue: null, isEditMode: false });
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

  test('button and switch send their press / release values to an MQTT device', async () => {
    const onPress = { apiType: 'mqtt', mqttDeviceId: 'd1', pressValue: 1, releaseValue: 0 };
    const b = mount(await loadWidget('ButtonWidget'), newStore(), { widget: { label: 'Horn', onPress }, isEditMode: false });
    await button(await b.settle(), 'Horn').props.onMouseDown();
    await button(await b.settle(), 'Horn').props.onMouseUp();
    const s = mount(await loadWidget('SwitchWidget'), newStore(), { widget: { label: 'Fan', onPress }, liveValue: { rawValue: 'ON' }, isEditMode: false });
    const root = async () => findAll(await s.settle(), (n) => 'onCheckedChange' in n.props)[0];
    assert.equal((await root()).props.checked, true);
    await (await root()).props.onCheckedChange(false);
    await (await root()).props.onCheckedChange(true);
    assert.deepEqual(calls.map((c) => [c.path, c.body.value]), [1, 0, 0, 1].map((v) => ['/api/devices/d1/control', v]));
  });

  test('a widget saved for a removed valve sends nothing and says so', async () => {
    const widget = { label: 'North', type: 'button', onPress: { apiType: 'valve', valveId: 'v1', valveAction: 'ON' } };
    const b = mount(await loadWidget('ButtonWidget'), newStore(), { widget, isEditMode: false });
    await button(await b.settle(), 'North').props.onMouseDown();
    assert.ok(textOf(await b.settle()).includes(VALVE_WIDGET_RETIRED));
    const s = mount(await loadWidget('SwitchWidget'), newStore(), { widget, isEditMode: false });
    await findAll(await s.settle(), (n) => 'onCheckedChange' in n.props)[0].props.onCheckedChange(true);
    assert.ok(textOf(await s.settle()).includes(VALVE_WIDGET_RETIRED));
    assert.equal(calls.length, 0);
    assert.doesNotMatch(read('components/console/WidgetConfigPanel.tsx'), /value: 'valve'/, 'it cannot be chosen for a new widget');
  });

  test('device page: "All ON" opens the confirmation', () => {
    const src = read('app/devices/[id]/page.tsx');
    assert.match(src, /onClick=\{\(\) => setAllOnOpen\(true\)\}/);
    assert.match(src, /<AllRelaysOnDialog [^>]*onConfirm=\{\(\) => toggleAllRelays\(true\)\}/);
    assert.match(src, /onClick=\{\(\) => toggleAllRelays\(false\)\}/);
  });
});

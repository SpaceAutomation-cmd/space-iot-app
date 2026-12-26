// /devices as the one place to register and delete devices: the pure rules (lib/deviceHub.ts),
// the shared dialogs (components/network-devices/HubDialogs.tsx, rendered with the hook harness)
// and the page wiring (source checks).
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';
import { loadComponent, cleanupComponents } from './helpers/componentHarness.mjs';

const H = await import('../src/lib/deviceHub.ts');
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
after(cleanupComponents);

const ALL = { hasPage: () => true, hasModule: () => true, ttnApps: 2 };
const kinds = (a) => H.registrationOptions(a).map((o) => o.kind);

describe('registration chooser: only what this user may register', () => {
  test('admin / engineer see every category; operators no controller or Groundwater site', () => {
    const every = ['wifi', 'gsm', 'bluetooth', 'lorawan', 'esp32', 'controller', 'ground_site', 'manifold'];
    assert.deepEqual(kinds({ ...ALL, role: 'admin' }), every);
    assert.deepEqual(kinds({ ...ALL, role: 'engineer' }), every);
    assert.deepEqual(kinds({ ...ALL, role: 'operator' }), ['wifi', 'gsm', 'bluetooth', 'lorawan', 'esp32', 'manifold']);
    assert.deepEqual(kinds({ ...ALL, role: 'supervisor' }), ['wifi', 'gsm', 'bluetooth', 'lorawan', 'esp32', 'controller', 'manifold'], 'supervisors register controllers but do not manage sites');
  });

  test('pages and modules gate each category', () => {
    assert.deepEqual(kinds({ ...ALL, role: 'admin', hasModule: (k) => k === 'devices.wifi' }), ['wifi', 'manifold']);
    assert.deepEqual(kinds({ ...ALL, role: 'admin', hasPage: (p) => p === 'scada' }), ['controller', 'ground_site'], 'no Devices page: no device module types');
    assert.deepEqual(kinds({ ...ALL, role: 'admin', hasPage: (p) => p === 'devices' }), ['wifi', 'gsm', 'bluetooth', 'lorawan', 'esp32', 'manifold'], 'no SCADA page: no controllers or sites');
    assert.deepEqual(kinds({ ...ALL, role: 'admin', hasPage: () => false }), []);
  });

  test('LoRaWAN needs a TTN application: loading, none (with a fix), available', () => {
    const lora = (ttnApps) => H.registrationOptions({ ...ALL, role: 'operator', ttnApps }).find((o) => o.kind === 'lorawan');
    assert.deepEqual([lora(null).available, lora(null).reason, lora(null).href], [false, 'Loading TTN applications…', null]);
    assert.deepEqual([lora(0).available, lora(0).reason, lora(0).href], [false, 'Connect a TTN application first', '/ttn']);
    assert.deepEqual([lora(3).available, lora(3).reason], [true, null]);
  });

  test('every option is in a group; only the manifold builder is a link, and it stays inside the app', () => {
    for (const o of H.registrationOptions({ ...ALL, role: 'admin' })) {
      assert.ok(['Network devices', 'SCADA & field assets'].includes(o.group));
      if (o.flow === 'link') assert.match(o.href, /^\/(?!\/)/);
      else if (o.available) assert.equal(o.href, null);
    }
  });
});

describe('delete policy', () => {
  test('4G controllers: admin roles only (the backend refuses others with 403)', () => {
    for (const r of ['admin', 'super_admin']) assert.equal(H.deletePolicy('controller', r).allowed, true, r);
    for (const r of ['engineer', 'supervisor', 'operator', null]) assert.equal(H.deletePolicy('controller', r).allowed, false, String(r));
  });
  test('other kinds follow ownership (backend) and state their consequence', () => {
    for (const k of ['network', 'esp32', 'lorawan', 'gateway']) {
      const p = H.deletePolicy(k, 'operator');
      assert.equal(p.allowed, true);
      assert.ok(p.consequence.length > 20 && p.confirmLabel);
    }
    assert.match(H.deletePolicy('lorawan', 'admin').consequence, /The Things Network/);
    assert.match(H.deletePolicy('gateway', 'admin').consequence, /still exists on TTN/);
  });
  test('controllers are recognised; API errors become one short, safe line', () => {
    assert.equal(H.isControllerDevice({ controller: { controllerId: 'c4g-1' } }), true);
    assert.equal(H.isControllerDevice({ controller: null }), false);
    assert.equal(H.isControllerDevice({}), false);
    assert.equal(H.apiErrorMessage({ message: '<b>Only administrators</b> can delete' }, 'x'), 'bOnly administrators/b can delete');
    assert.equal(H.apiErrorMessage({ error: 'Device not found' }, 'x'), 'Device not found');
    assert.equal(H.apiErrorMessage(null, 'fallback'), 'fallback');
    assert.equal(H.apiErrorMessage({ message: 'y'.repeat(500) }, 'x').length, 200);
  });
});

describe('shared dialogs (rendered)', async () => {
  // The dialogs touch document / window only inside effects: minimal stand-ins for Node.
  globalThis.document ??= { activeElement: null };
  globalThis.window ??= { addEventListener() {}, removeEventListener() {} };
  globalThis.HTMLElement ??= class {};
  const { mount, findAll, textOf } = await import('./helpers/hookRuntime.mjs');
  const { configureStore } = await import('@reduxjs/toolkit');
  const { ConfirmDeleteDialog, RegisterDeviceDialog } = await loadComponent('components/network-devices/HubDialogs.tsx');
  const store = configureStore({ reducer: (s = {}) => s });
  const buttons = (tree) => findAll(tree, (n) => n.type === 'button');
  const button = (tree, text) => buttons(tree).find((b) => textOf(b).includes(text));

  test('delete: progress, error keeps the dialog open with "Try again", success closes it', async () => {
    const calls = [];
    let fail = true;
    let done = 0;
    let cancelled = 0;
    const request = { title: 'Delete device', name: 'Pump 1', consequence: 'Gone for good.', confirmLabel: 'Delete device',
      run: async () => { calls.push(1); return fail ? 'Only administrators can delete 4G controllers' : null; } };
    const h = mount(ConfirmDeleteDialog, store, { request, onDone: () => { done++; }, onCancel: () => { cancelled++; } });
    let tree = await h.settle();
    assert.ok(findAll(tree, (n) => n.props?.role === 'alertdialog').length === 1);
    assert.match(textOf(tree), /Pump 1/);
    button(tree, 'Delete device').props.onClick();
    tree = await h.settle();
    assert.equal(calls.length, 1);
    assert.equal(done, 0, 'stays open on failure');
    assert.match(textOf(findAll(tree, (n) => n.props?.role === 'alert')[0]), /Only administrators/);
    fail = false;
    button(tree, 'Try again').props.onClick();
    await h.settle();
    assert.equal(done, 1);
    button(h.tree, 'Cancel').props.onClick();
    assert.equal(cancelled, 1);
    h.unmount();
  });

  test('chooser: groups, available options pick their kind, unavailable ones explain why', async () => {
    const picked = [];
    const options = H.registrationOptions({ ...ALL, role: 'operator', ttnApps: 0 });
    const h = mount(RegisterDeviceDialog, store, { options, onPick: (k) => picked.push(k), onClose: () => {} });
    const tree = await h.settle();
    const text = textOf(tree);
    assert.match(text, /Network devices/);
    assert.match(text, /Connect a TTN application first/);
    // Option labels are rendered by OptionText (a child component the harness does not call): match its props.
    const optionButton = (kind) => buttons(tree).find((b) => findAll(b, (n) => n.props?.o?.kind === kind).length > 0);
    const shownKinds = findAll(tree, (n) => n.props?.o?.kind).map((n) => n.props.o.kind);
    assert.ok(!shownKinds.includes('controller') && !shownKinds.includes('ground_site'), 'operators are not offered controllers or sites');
    optionButton('wifi').props.onClick();
    assert.deepEqual(picked, ['wifi']);
    assert.equal(optionButton('lorawan'), undefined, 'unavailable options are not buttons');
    const manifoldLink = findAll(tree, (n) => n.props?.href === '/manifolds/create');
    assert.equal(manifoldLink.length, 1, 'the manifold builder is a link');
    h.unmount();
  });

  test('a user with nothing to register gets an explanation, not an empty dialog', async () => {
    const h = mount(RegisterDeviceDialog, store, { options: [], onPick: () => {}, onClose: () => {} });
    assert.match(textOf(await h.settle()), /cannot register devices/);
    h.unmount();
  });
});

describe('/devices wiring', () => {
  const page = src('../src/app/devices/page.tsx');
  const esp = src('../src/components/network-devices/ScadaDeviceCard.tsx');
  test('one Add Device entry point: the header opens the chooser, every choice goes through openRegister', () => {
    assert.match(page, /onClick=\{\(\) => setChooserOpen\(true\)\}/);
    assert.doesNotMatch(page, /handleAdd\(\)/, 'the generic protocol picker is no longer an entry point');
    assert.match(page, /<RegisterDeviceDialog options=\{registerOptions\} onPick=\{openRegister\}/);
    assert.match(page, /if \(!allowed\(kind\)\) return;/);
    assert.match(page, /\{controllerFormOpen && allowed\('controller'\) && \(\n\s+<RegisterControllerModal/);
    assert.match(page, /\{allowed\('ground_site'\) && \(\n\s+<GroundSitesManagerDialog/);
  });
  test('controllers have their own tab (module-gated) and never appear as GSM cards', () => {
    assert.match(page, /s\.key === 'controllers' \? canAccessModule\('scada\.controllers'\)/);
    assert.match(page, /d\.protocol === activeTab && !isControllerDevice\(d\)/);
    assert.match(page, /canDelete=\{deletePolicy\('controller', role\)\.allowed\}/);
    assert.match(page, /const r = await deleteControllerApi\(device\._id\);/);
  });
  test('every delete goes through the shared confirmation; no ad-hoc confirm', () => {
    assert.match(page, /const p = deletePolicy\(kind, role\);\n\s+if \(!p\.allowed\) return;/);
    for (const k of ["'network'", "'controller'", "'esp32'", "'lorawan'", "'gateway'"]) assert.match(page, new RegExp(`askDelete\\(${k}`));
    assert.doesNotMatch(page, /window\.confirm|\bconfirm\(/);
    assert.doesNotMatch(page, /deleteConfirm|deleteGatewayConfirm/);
  });
  test('the ESP32 card deletes with Delete (it used to call Reboot) and reboots only with Reboot', () => {
    assert.match(esp, /onDelete=\{\(\) => onDelete\?\.\(device\)\}/);
    assert.doesNotMatch(esp, /onDelete=\{\(\) => onReboot/);
  });
  test('safe by construction', () => {
    const code = [page, esp, src('../src/components/network-devices/HubDialogs.tsx'), src('../src/components/network-devices/ControllerDeviceSection.tsx'), src('../src/lib/deviceHub.ts')].join('\n');
    assert.doesNotMatch(code, /Bearer|dangerouslySetInnerHTML|javascript:/);
    assert.doesNotMatch(code, /\son[a-z]+="/);
  });
});

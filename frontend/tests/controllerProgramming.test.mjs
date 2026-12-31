/**
 * Controller Programming: .wcplc files, rule validation, BOM, the USB protocol (against a simulated
 * CPU), the missing-Web-Serial guard, and render stability of the page.
 */
import './helpers/tsResolve.mjs';
import test, { after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { configureStore } from '@reduxjs/toolkit';
import { cleanupComponents, loadComponent } from './helpers/componentHarness.mjs';
import { findAll, mount, textOf } from './helpers/hookRuntime.mjs';

const plc = await import('../src/lib/plcProject.ts');
const usb = await import('../src/lib/plcSerial.ts');
const hw = await import('../src/lib/plcHardware.ts');
const po = await import('../src/lib/plcPinout.ts');
const { moduleForPath } = await import('../src/lib/modulePermissions.ts');
const src = (p) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
after(cleanupComponents);

const rule = (over = {}) => ({ ...plc.defaultRule(), ...over });
const project = (over = {}) => ({ ...plc.emptyProject('Pump house'), ...over });
const CPU = 'A1B2C3D4E5F6';

describe('.wcplc files', () => {
  test('a project survives save and open unchanged', () => {
    const p = project({
      cpu: { model: plc.CPU_MODEL, id: CPU },
      modules: [{ model: 'PROTO-IO', address: '0x42', id: '' }],
      tags: { 'CPU.DI1': 'Start', '0x42.DO1': 'Pump' }, mappings: { DO1: 'DI1' },
      rules: [rule(), rule({ kind: 'LATCH', output: 'CPU.DO2' }), rule({ kind: 'CTU', targetCount: 5, output: '0x42.DO1' }), rule({ kind: 'TOF', delayMs: 2000, logic: 'AND', output: '0x42.DO2' })],
    });
    p.deployment = { cpuId: CPU, program: p.rules, verifiedAt: '2026-01-01T00:00:00.000Z' };
    const back = plc.parseProject(plc.serializeProject(p));
    assert.deepEqual(back, p);
    assert.equal(plc.isDeployed(back), true);
    assert.equal(plc.isDeployed({ ...back, rules: back.rules.slice(1) }), false, 'an edit ends the verified state');
  });

  test('files from the desktop tool: old rules get defaults, legacy projects import', () => {
    const old = { ...project(), rules: [{ input: 'CPU.DI1', condition: 'ON', output: 'CPU.DO1', action: 'ON', delayMs: '500' }] };
    const [r] = plc.parseProject(JSON.stringify(old)).rules;
    assert.deepEqual([r.kind, r.logic, r.input2, r.resetInput, r.delayMs, r.targetCount], ['TON', 'SINGLE', 'CPU.DI1', 'CPU.DI2', 500, 0]);
    const legacy = plc.parseProject(JSON.stringify({ format: 'spaceplc-project', name: 'Old', hardware: { i2cModules: [] } }));
    assert.equal(legacy.name, 'Old');
    assert.equal(legacy.modules[0].address, '0x42');
  });

  test('damaged or hostile files are refused or cleaned', () => {
    const open = (change) => plc.parseProject(JSON.stringify({ ...project(), ...change }));
    for (const bad of ['', '[]', '{}', '{"format":"x"}']) assert.throws(() => plc.parseProject(bad), /project/);
    assert.throws(() => plc.parseProject('x'.repeat(plc.MAX_PROJECT_BYTES + 1)), /1 MB/);
    assert.throws(() => open({ version: 3 }), /not supported/);
    assert.throws(() => open({ cpu: { model: 'OTHER' } }), /supported/);
    assert.throws(() => open({ cpu: { model: plc.CPU_MODEL, id: 'zz' } }), /CPU ID/);
    assert.throws(() => open({ rules: [rule({ input: 'CPU.DI1\nRUN' })] }), /unknown input/, 'no command injection through a rule');
    assert.throws(() => open({ rules: [rule({ kind: 'constructor' })] }), /rule type/);
    assert.throws(() => open({ rules: [rule(), rule()] }), /same output/);
    assert.throws(() => open({ modules: [{ model: 'toString', address: '0x42' }] }), /Unknown module/);
    assert.throws(() => open({ tags: { 'CPU.DI1': '1bad' } }), /Tag/);
    const p = plc.parseProject(JSON.stringify(project()).replace('"tags":{}', '"tags":{"__proto__":"Evil"},"extra":1'));
    assert.deepEqual(Object.keys(p.tags), []);
    assert.equal('extra' in p, false);
    assert.equal(open({ deployment: { cpuId: CPU, verifiedAt: '2026-01-01', program: [{}] } }).deployment, undefined);
  });

  test('BOM lists the CPU first and counts modules; formulas are neutralised', () => {
    const p = project({ modules: [{ model: 'DI8', address: '0x43', id: '' }, { model: 'DI8', address: '0x44', id: '' }] });
    assert.equal(plc.bomCsv(p), '\uFEFF"Part","Description","Quantity"\r\n"CPU-ESP32","ESP32 DevKit V1 Main CPU","1"\r\n"DI8","8 Channel DI Module","2"\r\n');
    assert.match(plc.bomCsv(project({ modules: [{ model: '=1+1', address: '0x43', id: '' }] })), /"'=1\+1"/);
    assert.equal(plc.safeFileName('../Pump house'), '___Pump_house');
  });
});

describe('rules', () => {
  test('validation', () => {
    const p = project();
    const err = (over, base = p, i) => plc.ruleError(base, rule(over), i);
    assert.equal(err({}), null);
    assert.match(err({ delayMs: 300 }), /delays/);
    assert.match(err({ input: '0x42.DI1' }), /step 2/);
    assert.match(err({ kind: 'LATCH', resetInput: 'CPU.DI1' }), /reset input/i);
    assert.match(err({ kind: 'LATCH', logic: 'OR', input2: 'CPU.DI2' }), /reset input/i);
    for (const targetCount of [0, 1.5, 1001, NaN]) assert.match(err({ kind: 'CTU', targetCount }), /target/);
    const one = project({ rules: [rule()] });
    assert.match(err({}, one), /already controls/);
    assert.equal(err({}, one, 0), null, 'a rule may keep its own output while edited');
    assert.match(plc.programError(p), /at least one/);
  });

  test('fields a rule type does not use are cleared', () => {
    const r = plc.normalizeRule(rule({ kind: 'LATCH', delayMs: 2000, targetCount: 9 }));
    assert.deepEqual([r.delayMs, r.targetCount], [0, 0]);
  });

  test('card channels are numbered per type, in card order', () => {
    const modes = ['DI', 'DO', 'DI', 'OFF', 'DO', 'DI', 'OFF', 'OFF'];
    const gpio = [32, 33, 23, 19, 16, 17, 18, 27];
    const m = plc.cardModule(CPU, 'DIO8_PROTO', modes.map((mode, i) => ({ channel: i + 1, gpio: gpio[i], mode })));
    assert.deepEqual(plc.moduleChannels(m).map((c) => `${c.address}@${c.gpio}`), ['0x42.DI1@32', '0x42.DO1@33', '0x42.DI2@23', '0x42.DO2@16', '0x42.DI3@17']);
    assert.throws(() => plc.cardModule(CPU, 'DIO8_PROTO', []), /8 channels/);
  });

  test('sentences use the tags; duplicate names are refused', () => {
    const p = project({ tags: { 'CPU.DI1': 'Start', 'CPU.DO1': 'Pump' } });
    assert.equal(plc.describeRule(p, rule({ delayMs: 2000 })), 'When Start is ON for 2 s, turn Pump ON. Turn it OFF when that ends.');
    assert.match(plc.describeRule(p, rule({ kind: 'CTU', targetCount: 3 })), /At 3, turn Pump ON until CPU_DI2 turns ON/);
    assert.match(plc.describeRule(p, rule({ action: 'OFF' })), /never switches/);
    assert.match(plc.tagError(p, 'CPU.DI2', 'start'), /Already used by CPU\.DI1/);
    assert.equal(plc.tagError(p, 'CPU.DI2', 'Stop'), null);
  });

  test('condition is unknown whenever an input it needs is unknown', () => {
    const read = (v) => (a) => v[a] ?? null;
    assert.equal(plc.ruleCondition(rule(), read({})), null);
    assert.equal(plc.ruleCondition(rule({ condition: 'OFF' }), read({ 'CPU.DI1': false })), true);
    assert.equal(plc.ruleCondition(rule({ logic: 'OR' }), read({ 'CPU.DI1': true })), null);
    assert.equal(plc.ruleCondition(rule({ logic: 'AND' }), read({ 'CPU.DI1': true, 'CPU.DI2': false })), false);
  });
});

// ─── Simulated CPU ───────────────────────────────────────────────────────────

function fakePort({ corrupt = false, addError = false, silent = false } = {}) {
  const sent = [];
  let out; let stored = []; let staged = [];
  const say = (...lines) => out.enqueue(new TextEncoder().encode(lines.map((l) => `${l}\r\n`).join('')));
  const answer = (cmd) => {
    if (silent) return;
    if (cmd === 'ID') say(`CPU ID: ${CPU}`, 'MODULE ID: 111111111111');
    else if (cmd.startsWith('PROG BEGIN')) { staged = []; say('PROG READY'); }
    else if (cmd.startsWith('PROG ADD3 ')) { if (addError) { say('PROG ERROR BAD RULE'); return; } staged.push(cmd.slice(10)); say(`PROG ADDED ${staged.length}`); }
    else if (cmd === 'PROG COMMIT') { stored = staged; say(`PROG COMMITTED COUNT=${stored.length} HASH=12345678`); }
    else if (cmd === 'PROG SHOW') {
      say(`PROG STATE=ACTIVE COUNT=${stored.length} HASH=12345678`, 'CPU_IO | DI=0x01 | DO=0x00 | AI=1,2 | AO=0,0 | RDO_CMD=0x00',
        ...stored.map((r, i) => `PROG RULE3 ${i} ${corrupt ? r.replace(' ON ', ' OFF ') : r}`), 'PROG END');
    }
  };
  const port = {
    readable: null, writable: null, closed: 0, sent, say,
    async open() {
      port.readable = new ReadableStream({ start(c) { out = c; } });
      port.writable = new WritableStream({ write(chunk) { const c = new TextDecoder().decode(chunk).trim(); sent.push(c); answer(c); } });
    },
    async close() { port.closed++; },
    async setSignals() { throw new Error('not supported by this bridge'); },
  };
  return port;
}
const openLink = async (port, lines = [], closed = []) => usb.PlcLink.open(port, (l) => lines.push(l), (r) => closed.push(r));

describe('USB protocol', () => {
  const two = () => project({ rules: [rule({ delayMs: 500 }), rule({ kind: 'CTU', targetCount: 3, output: 'CPU.DO2' })] });

  test('upload sends the exact commands and is verified by reading back', async () => {
    const port = fakePort();
    const link = await openLink(port);
    const done = await usb.uploadProgram(link, two(), () => {});
    assert.deepEqual(done, { cpuId: CPU, hash: '12345678' });
    assert.deepEqual(port.sent, ['ID', 'PROG BEGIN 2',
      'PROG ADD3 CPU.DI1 ON SINGLE CPU.DI2 CPU.DO1 ON 500 TON 0 CPU.DI2',
      'PROG ADD3 CPU.DI1 ON SINGLE CPU.DI2 CPU.DO2 ON 0 CTU 3 CPU.DI2',
      'PROG COMMIT', 'PROG SHOW']);
    await link.close();
    assert.equal(port.sent.includes('STOP'), false, 'closing sends nothing');
    assert.equal(port.closed, 1);
  });

  test('a different program, a refused rule and the wrong CPU all fail', async () => {
    const attempt = async (options, p) => {
      const port = fakePort(options);
      const link = await openLink(port);
      await assert.rejects(usb.uploadProgram(link, p, () => {}));
      await link.close();
      return port.sent;
    };
    assert.equal((await attempt({ corrupt: true }, two())).at(-1), 'PROG SHOW');
    assert.equal((await attempt({ addError: true }, two())).at(-1), 'PROG ABORT', 'staged rules are discarded');
    assert.deepEqual(await attempt({}, { ...two(), cpu: { model: plc.CPU_MODEL, id: 'FFFFFFFFFFFF' } }), ['ID'], 'nothing is written to another CPU');
    const ext = project({ modules: [{ model: 'PROTO-IO', address: '0x42', id: '222222222222' }], rules: [rule({ output: '0x42.DO1' })] });
    assert.deepEqual(await attempt({}, ext), ['ID']);
  });

  test('a silent CPU times out, STOP is sent past a waiting request, closing ends it', async () => {
    const port = fakePort({ silent: true });
    const closed = [];
    const link = await openLink(port, [], closed);
    await assert.rejects(link.request('PROG SHOW', /^PROG END$/, 20), /did not answer PROG SHOW/);
    const waiting = link.request('ID', /^MODULE ID/, 5_000);
    waiting.catch(() => {});
    await new Promise((r) => setTimeout(r, 5));
    await link.send('STOP');
    assert.equal(port.sent.at(-1), 'STOP');
    await link.close();
    await assert.rejects(waiting, /closed/);
    assert.deepEqual(closed, [null]);
    await assert.rejects(link.send('RUN'), /not connected/);
  });

  test('telemetry: split into values, unknown when old or garbled', () => {
    const feed = (t, lines, at) => lines.reduce((s, l) => usb.readLine(s, l, at), t);
    const t = feed(usb.EMPTY_TELEMETRY, [
      'CPU RUN | I2C OK | RX_COUNT=4 | AI=10,20 | REMOTE_DI=0x02 | REMOTE_AI=7 | ERROR=NONE',
      'CPU_IO | DI=0x01 | DO=0x02 | AI=11,21 | AO=3,4 | RDO_CMD=0x80',
      'RULE_STATE 1 KIND=3 COND=1 OUT=0 COUNT=2 REMAIN=0', `DEVICE UID=${CPU}`,
    ], 1000);
    assert.deepEqual(['CPU.DI1', 'CPU.DI2', 'CPU.DO2', '0x42.DI2', '0x42.DO8'].map((a) => usb.digitalValue(t, a, 1500)), [true, false, true, true, true]);
    assert.equal(usb.analogValue(t, 'CPU.AI2', 1500), 21);
    assert.equal(usb.ruleState(t, 1, 1500).count, 2);
    assert.equal(t.cpuId, CPU);
    assert.equal(usb.digitalValue(t, 'CPU.DI1', 1000 + usb.FRESH_MS), null);
    assert.equal(usb.ruleState(t, 1, 1000 + usb.FRESH_MS), null);
    const fault = usb.readLine(t, 'CPU RUN | I2C FAULT | RX_COUNT=4 | AI=10,20 | REMOTE_DI=0x02 | REMOTE_AI=7 | ERROR=I2C', 1500);
    assert.equal(usb.digitalValue(fault, '0x42.DI2', 1500), null, 'module inputs are unknown while the bus is down');
    assert.equal(usb.readLine(t, 'garbage', 1), t);
  });

  test('upload needs a fresh STOP; a skipped I/O bus is fine only without a module', () => {
    const at = (line) => usb.readLine({ ...usb.EMPTY_TELEMETRY, cpuId: CPU }, line, 0);
    const line = (mode, i2c) => `CPU ${mode} | I2C ${i2c} | RX_COUNT=0 | AI=0,0 | REMOTE_DI=0x00 | REMOTE_AI=0 | ERROR=NONE`;
    const failing = (p, t, now = 0, connected = true) => usb.uploadChecks(p, t, connected, now).filter((c) => !c.ok).map((c) => c.key);
    const p = project({ rules: [rule()] });
    assert.deepEqual(failing(p, at(line('STOP', 'OK'))), []);
    assert.deepEqual(failing(p, at(line('STOP', 'SKIPPED'))), []);
    assert.deepEqual(failing(p, at(line('RUN', 'OK'))), ['stop']);
    assert.deepEqual(failing(p, at(line('STOP', 'OK')), usb.FRESH_MS), ['stop', 'bus']);
    assert.deepEqual(failing(p, usb.EMPTY_TELEMETRY, 0, false), ['usb', 'cpu', 'stop', 'bus']);
    const ext = project({ modules: [{ model: 'PROTO-IO', address: '0x42', id: '' }], rules: [rule({ output: '0x42.DO1' })] });
    assert.deepEqual(failing(ext, at(line('STOP', 'SKIPPED'))), ['bus']);
  });
});

describe('page', () => {
  const makeStore = () => configureStore({ reducer: {
    auth: (s = { user: { _id: 'u1', role: 'engineer' } }) => s,
    config: (s = { mode: 'team', adminAccessMode: 'super' }) => s,
    controllers: (s = { entries: [], thresholds: {}, loaded: true, error: null }) => s,
  } });
  const withBrowser = async (nav, fn) => {
    const storage = new Map();
    const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const listeners = [];
    globalThis.window = {
      sessionStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) },
      addEventListener: (n) => listeners.push(n), removeEventListener: (n) => listeners.splice(listeners.indexOf(n), 1),
    };
    Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
    try { await fn(storage, listeners); } finally {
      delete globalThis.window;
      if (before) Object.defineProperty(globalThis, 'navigator', before); else delete globalThis.navigator;
    }
  };
  const load = async () => {
    const hook = await loadComponent('hooks/usePlcSerial.ts', { real: ['@/lib/plcSerial'] });
    globalThis.__usePlcSerial = hook.usePlcSerial;
    const fake = `data:text/javascript,${encodeURIComponent('export const usePlcSerial = (...a) => globalThis.__usePlcSerial(...a);')}`;
    const now = `data:text/javascript,${encodeURIComponent('export const useMonotonicNow = () => 0;')}`;
    const role = `data:text/javascript,${encodeURIComponent("export const useRole = () => ({ role: 'engineer', canAccessModule: () => true });")}`;
    const slice = `data:text/javascript,${encodeURIComponent("export const fetchControllers = () => ({ type: 'x' });")}`;
    return loadComponent('components/programming/ControllerProgramming.tsx', {
      real: ['@/lib/plcProject', '@/lib/plcHardware', '@/lib/controllerRegistry'],
      fakes: { '@/hooks/usePlcSerial': fake, '@/hooks/useMonotonicNow': now, '@/hooks/useRole': role, '@/store/slices/controllerSlice': slice },
    });
  };
  const connectProps = (h) => findAll(h.tree, (n) => n.props?.onMode)[0].props;

  test('without Web Serial: starts in remote mode, edits, keeps a per-user draft, no render loop', async () => {
    const { ControllerProgramming } = await load();
    await withBrowser({}, async (storage, listeners) => {
      const h = mount(ControllerProgramming, makeStore());
      await h.settle();
      assert.ok(h.renders <= 5, `settled after ${h.renders} renders`);
      assert.equal(connectProps(h).mode, 'remote');
      assert.equal(connectProps(h).serial.supported, false);
      await connectProps(h).serial.connect();   // must be a harmless no-op
      assert.equal(connectProps(h).serial.status, 'idle');
      connectProps(h).update((p) => ({ ...p, rules: [rule()] }));
      await h.settle();
      assert.equal(connectProps(h).project.rules.length, 1);
      assert.deepEqual([...storage.keys()], ['spaceiot_plc_draft:u1']);
      assert.deepEqual(listeners, ['beforeunload']);
      h.unmount();
      const again = mount(ControllerProgramming, makeStore());
      await again.settle();
      assert.equal(connectProps(again).project.rules.length, 1, 'draft restored after leaving the screen');
      again.unmount();
    });
  });

  test('with Web Serial: connects once, keeps callbacks stable, closes the port on leave', async () => {
    const { ControllerProgramming } = await load();
    const port = fakePort();
    await withBrowser({ serial: { requestPort: async () => port } }, async () => {
      const h = mount(ControllerProgramming, makeStore());
      await h.settle();
      const first = connectProps(h);
      assert.equal(first.mode, 'usb');
      await Promise.all([first.serial.connect(), first.serial.connect()]);
      port.say(`CPU ID: ${CPU}`);
      await new Promise((r) => setTimeout(r, 10));
      await h.settle();
      const next = connectProps(h);
      assert.equal(next.serial.status, 'connected');
      assert.equal(next.serial.telemetry.cpuId, CPU);
      for (const f of ['connect', 'disconnect', 'send', 'run']) assert.equal(next.serial[f], first.serial[f], `${f} is stable`);
      h.unmount();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(port.closed, 1);
      assert.deepEqual(port.sent, []);
    });
  });

  test('a board without rule firmware falls back to remote mode, and back again', async () => {
    const { ControllerProgramming } = await load();
    await withBrowser({ serial: { requestPort: async () => fakePort() } }, async () => {
      const h = mount(ControllerProgramming, makeStore());
      await h.settle();
      assert.equal(connectProps(h).mode, 'usb');
      connectProps(h).update((p) => hw.withHardware(p, { mcu: 'stm32', comm: '4g', variant: 'f411ce' }));
      await h.settle();
      assert.equal(connectProps(h).mode, 'remote');
      connectProps(h).update((p) => hw.withHardware(p, { mcu: 'stm32', comm: 'none' }));
      await h.settle();
      assert.equal(connectProps(h).mode, 'usb', 'Blue Pill');
      connectProps(h).update((p) => hw.withHardware(p, { mcu: 'esp32', comm: '4g' }));
      await h.settle();
      assert.equal(connectProps(h).mode, 'usb');
      h.unmount();
    });
  });

  test('all four steps are listed', async () => {
    const { ControllerProgramming } = await load();
    await withBrowser({}, async () => {
      const h = mount(ControllerProgramming, makeStore());
      await h.settle();
      const nav = findAll(h.tree, (n) => n.type === 'nav')[0];
      for (const t of ['Controller & mode', 'I/O & tags', 'Logic rules', 'Upload & monitor']) assert.ok(textOf(nav).includes(t), t);
      h.unmount();
    });
  });
});

describe('hardware combination', () => {
  /** The dropdown behind a <Field>: its options as text, the selected value and pick(). */
  const dropdown = (h, label) => {
    const field = findAll(h.tree, (n) => n.props?.label === label)[0];
    if (!field) return null;
    const select = field.props.children({ id: 'x' });
    return {
      hint: field.props.hint, value: select.props.value,
      options: findAll(select, (n) => n.type === 'option').map(textOf),
      pick: (value) => select.props.onChange({ target: { value } }),
    };
  };
  const pairs = hw.MCU_IDS.flatMap((mcu) => hw.COMM_IDS.map((comm) => ({ mcu, comm })));

  test('every family and module pair: saved, reopened, described; only ESP32 and STM32 default boards take a USB upload', () => {
    assert.equal(pairs.length, 24);
    for (const pair of pairs) {
      const p = hw.withHardware(project(), pair);
      assert.deepEqual(hw.hardwareOf(plc.parseProject(plc.serializeProject(p))), pair);
      assert.equal(p.cpu.model, plc.CPU_MODEL, 'the desktop tool still opens the file');
      const can = hw.hardwareCapabilities(pair);
      assert.equal(can.usbUpload, ['esp32', 'stm32'].includes(pair.mcu));
      for (const k of ['upload', 'transport', 'cloudText', 'io', 'rules']) assert.ok(can[k], `${pair.mcu}+${pair.comm} ${k}`);
      if (pair.comm !== 'none') assert.match(can.cloudText, /Rules are not sent/);
    }
    const cloud = (mcu, comm) => hw.hardwareCapabilities({ mcu, comm }).cloud;
    assert.deepEqual([cloud('stm32', '4g'), cloud('esp32', 'wifi'), cloud('atmega328p', 'wifi'), cloud('esp32', 'lora'), cloud('esp32', 'none')], ['yes', 'yes', 'custom', 'custom', 'no']);
  });

  test('board variants: unique, saved with the project, and draft until firmware exists', () => {
    const all = hw.MCU_IDS.flatMap((mcu) => hw.VARIANTS[mcu].map((v) => ({ mcu, v })));
    assert.equal(new Set(all.map(({ v }) => v.part)).size, all.length, 'BOM parts are unique');
    assert.deepEqual(all.filter(({ v }) => v.ruleFirmware).map(({ v }) => v.id), ['devkit-v1', 'f103c8'], 'the only boards with rule firmware');
    for (const { mcu, v } of all) {
      const p = hw.withHardware(project({ rules: [rule()] }), { mcu, comm: 'lora', variant: v.id });
      const back = plc.parseProject(plc.serializeProject(p));
      assert.equal(hw.variantOf(hw.hardwareOf(back)).id, v.id);
      assert.deepEqual(back.hardware, p.hardware);
      assert.equal(plc.bomRows(back)[0].part, v.part);
      const blocked = usb.uploadChecks(back, usb.EMPTY_TELEMETRY, true, 0).some((c) => c.key === 'board' && !c.ok);
      assert.equal(blocked, !['devkit-v1', 'f103c8'].includes(v.id), v.id);
    }
    const save = (h) => hw.withHardware(project(), h).hardware;
    assert.equal(save({ mcu: 'esp32', comm: 'none', variant: 'devkit-v1' }), undefined, 'the default board adds nothing to the file');
    assert.deepEqual(save({ mcu: 'stm32', comm: '4g', variant: 'f103c8' }), { mcu: 'stm32', comm: '4g' });
    for (const variant of ['f407ve', 'nope', '', null]) {
      assert.throws(() => plc.parseProject(JSON.stringify({ ...project(), hardware: { mcu: 'esp32', comm: 'none', variant } })), /hardware/);
    }
  });

  test('STM32F103 Blue Pill: uploads the same program; ESP32 pin numbers are not claimed for it', async () => {
    const hardware = { mcu: 'stm32', comm: 'none' };
    const p = plc.parseProject(JSON.stringify({ ...project({ rules: [rule()] }), hardware }));
    const port = fakePort();
    const link = await openLink(port);
    assert.deepEqual(await usb.uploadProgram(link, p, () => {}), { cpuId: CPU, hash: '12345678' });
    await link.close();
    assert.ok(port.sent.includes('PROG COMMIT'));
    assert.match(hw.hardwareCapabilities(hardware).upload, /^Available.*STM32F103 Blue Pill/);
    assert.deepEqual([hw.hasKnownPins(hardware), hw.hasKnownPins(hw.DEFAULT_HARDWARE)], [false, true]);
    assert.deepEqual(plc.bomRows(p), [{ part: 'CPU-STM32', description: 'STM32F103 Blue Pill (STM32F103C8) Main CPU', quantity: 1 }]);
  });

  test('cloud support follows the chip, not only the family', () => {
    const can = (mcu, variant, comm) => hw.hardwareCapabilities({ mcu, variant, comm });
    assert.deepEqual(['s3', 'c3', 's2', 'c6'].map((v) => can('esp32', v, '4g').cloud), ['yes', 'yes', 'custom', 'custom']);
    assert.deepEqual(['devkitc-32e', 's3'].map((v) => can('esp32', v, 'wifi').cloud), ['yes', 'custom']);
    assert.match(can('stm32', 'f407ve', '4g').cloudText, /experimental/);
    assert.equal(can('stm32', 'f411ce', '4g').cloud, 'custom');
  });

  test('Mega, Pico and nRF52 boards: draft only, with their own Wi-Fi, voltage and 4G support', () => {
    const at = (mcu, variant, comm) => ({ mcu, variant, comm });
    for (const mcu of ['atmega2560', 'pico', 'nrf52']) for (const v of hw.VARIANTS[mcu]) assert.equal(hw.hardwareCapabilities(at(mcu, v.id, 'none')).usbUpload, false, v.id);
    const parts = (...h) => hw.hardwareBom(at(...h)).map((r) => r.part);
    assert.deepEqual(parts('pico', 'pico-w', 'wifi'), ['CPU-RP2040-PICOW'], 'radio on the board: nothing to buy');
    assert.deepEqual(parts('pico', 'pico2', 'wifi'), ['CPU-RP2350', 'COMM-WIFI']);
    const cloud = (...h) => hw.hardwareCapabilities(at(...h)).cloud;
    assert.deepEqual([cloud('atmega2560', 'mega-r3', '4g'), cloud('pico', 'pico', '4g'), cloud('pico', 'pico2', '4g'), cloud('nrf52', 'nano-33-ble', '4g'), cloud('pico', 'pico-w', 'wifi')], ['yes', 'yes', 'custom', 'custom', 'custom']);
    assert.deepEqual([hw.voltsOf(at('atmega2560', 'mega-r3', 'none')), hw.voltsOf(at('nrf52', 'nrf52840-dk', 'none')), hw.voltsOf(at('nrf52', 'nano-33-ble', 'none'))], ['5 V', '3 V', '3.3 V']);
  });

  test('communication modules: unique parts, saved with the project, never open USB upload', () => {
    const all = hw.COMM_IDS.flatMap((comm) => hw.COMM_VARIANTS[comm].map((m) => ({ comm, m })));
    assert.equal(new Set(all.map(({ m }) => m.part)).size, all.length, 'BOM parts are unique');
    for (const { comm, m } of all) {
      const p = hw.withHardware(project(), { mcu: 'stm32', comm, variant: 'f407ve', commVariant: m.id });
      const back = plc.parseProject(plc.serializeProject(p));
      assert.deepEqual(back.hardware, p.hardware);
      assert.equal(hw.commVariantOf(back.hardware).id, m.id);
      assert.deepEqual(plc.bomRows(back).map((r) => r.part), ['CPU-STM32-F407VE', m.part]);
      assert.equal(hw.hardwareCapabilities(back.hardware).usbUpload, false);
    }
    const names = (comm) => hw.COMM_VARIANTS[comm].map((m) => `${m.name} ${m.chip}`).join('|');
    for (const [comm, wanted] of [['4g', ['GLT500T', 'EC200U', 'SIM7600', 'A7670']], ['wifi', ['ESP-01', 'ESP8266']], ['lora', ['SX1278', 'SX1262', 'RFM95']]]) {
      for (const w of wanted) assert.ok(names(comm).includes(w), w);
    }
  });

  test('files without a module keep their meaning; a module of another type is refused', () => {
    const open = (hardware) => plc.parseProject(JSON.stringify({ ...project(), hardware })).hardware;
    assert.deepEqual(open({ mcu: 'stm32', comm: '4g' }), { mcu: 'stm32', comm: '4g' });
    assert.deepEqual(open({ mcu: 'stm32', comm: '4g', commVariant: 'generic' }), { mcu: 'stm32', comm: '4g' });
    assert.equal(hw.hardwareBom({ mcu: 'stm32', comm: '4g' })[1].part, 'COMM-4G');
    for (const [comm, commVariant] of [['4g', 'sx1278'], ['lora', 'toString'], ['none', 'generic'], ['wifi', null], ['wifi', '']]) {
      assert.throws(() => open({ mcu: 'esp32', comm, commVariant }), /hardware/);
    }
  });

  test('module support and notes follow the pair', () => {
    const can = (mcu, comm, commVariant, variant) => hw.hardwareCapabilities({ mcu, comm, commVariant, variant });
    assert.equal(can('esp32', '4g', 'glt500t').cloud, 'yes');
    assert.match(can('esp32', '4g', 'glt500t').cloudText, /Ground Monitoring/);
    assert.equal(can('esp32', '4g', 'glt500t', 's3').cloud, 'custom');
    assert.equal(can('atmega2560', '4g', 'a7670e').cloud, 'yes');
    assert.equal(can('nrf52', '4g', 'a7670e').cloud, 'custom');
    assert.equal(can('esp32', 'wifi').cloud, 'yes');
    assert.equal(can('esp32', 'wifi', 'esp-01s').cloud, 'custom', 'SpaceIoT sketches use the built-in radio');
    assert.deepEqual(hw.hardwareBom({ mcu: 'esp32', comm: 'wifi', commVariant: 'esp-01s' }).map((r) => r.part), ['CPU-ESP32', 'COMM-WIFI-ESP01S']);
    for (const m of hw.COMM_VARIANTS.lora) assert.equal(can('esp32', 'lora', m.id).cloud, 'custom');
    assert.match(can('atmega328p', 'lora', 'sx1278').notes.join(' '), /433 \/ 470 MHz.*level shifter/);
    assert.deepEqual(can('esp32', 'wifi').notes, []);
    assert.equal(can('esp32', '4g', 'sim7600g-h').usbUpload, true, 'the ESP32 DevKit V1 keeps USB upload with any module');
  });

  test('the module dropdown follows the type and is absent for USB only', async () => {
    const { HardwareSelector, SelectedMcuCard } = await loadComponent('components/programming/HardwareSelector.tsx', { real: ['@/lib/plcHardware'] });
    const store = configureStore({ reducer: (s = {}) => s });
    const picked = [];
    const open = async (value) => { const h = mount(HardwareSelector, store, { value, onChange: (v) => picked.push(v) }); await h.settle(); return h; };
    const field = (h) => findAll(h.tree, (n) => / model$/.test(n.props?.label ?? ''))[0];
    assert.equal(field(await open({ mcu: 'esp32', comm: 'none' })), undefined);
    const value = { mcu: 'esp32', comm: 'wifi', variant: 's3', commVariant: 'esp-01s' };
    const h = await open(value);
    const select = field(h).props.children({ id: 'x' });
    assert.equal(select.props.value, 'esp-01s');
    assert.match(textOf(findAll(select, (n) => n.type === 'option')[0]), /Built-in Wi-Fi/);
    select.props.onChange({ target: { value: 'winc1500' } });
    dropdown(h, 'Communication module').pick('lora');
    dropdown(h, 'MCU family').pick('stm32');
    assert.deepEqual(picked, [{ ...value, commVariant: 'winc1500' }, { mcu: 'esp32', comm: 'lora', variant: 's3' }, { mcu: 'stm32', comm: 'wifi', commVariant: 'esp-01s' }]);
    const c = mount(SelectedMcuCard, store, { value });
    await c.settle();
    for (const t of ['ESP-01S', 'Own firmware needed', 'COMM-WIFI-ESP01S']) assert.ok(textOf(c.tree).includes(t), t);
  });

  test('the board dropdown follows the family; the summary shows board, mode and BOM item', async () => {
    const { HardwareSelector, SelectedMcuCard } = await loadComponent('components/programming/HardwareSelector.tsx', { real: ['@/lib/plcHardware'] });
    const store = configureStore({ reducer: (s = {}) => s });
    const picked = [];
    const value = { mcu: 'esp32', comm: 'wifi', variant: 's3' };
    const h = mount(HardwareSelector, store, { value, onChange: (v) => picked.push(v) });
    await h.settle();
    const field = findAll(h.tree, (n) => n.props?.label === 'ESP32 board')[0];
    const select = field.props.children({ id: 'x' });
    assert.equal(select.props.value, 's3');
    assert.deepEqual(findAll(select, (n) => n.type === 'option').map((o) => /USB upload$/.test(textOf(o))), [true, false, false, false, false, false, false]);
    select.props.onChange({ target: { value: 'c3' } });
    dropdown(h, 'MCU family').pick('stm32');
    assert.deepEqual(picked, [{ ...value, variant: 'c3' }, { mcu: 'stm32', comm: 'wifi' }], 'a new family starts at its own default board');
    h.unmount();
    const summary = async (v) => { const c = mount(SelectedMcuCard, store, { value: v }); await c.settle(); const t = textOf(c.tree); c.unmount(); return t; };
    const s3 = await summary(value);
    for (const t of ['ESP32 family', 'ESP32-S3', 'Draft / project only', 'CPU-ESP32-S3']) assert.ok(s3.includes(t), t);
    const v1 = await summary(hw.DEFAULT_HARDWARE);
    for (const t of ['ESP32 DevKit V1', 'USB rule upload', 'CPU-ESP32']) assert.ok(v1.includes(t), t);
  });

  test('the default adds nothing to the file; unknown hardware is refused', () => {
    assert.equal('hardware' in plc.parseProject(plc.serializeProject(project())), false);
    assert.equal('hardware' in hw.withHardware(project({ hardware: { mcu: 'stm32', comm: '4g' } }), hw.DEFAULT_HARDWARE), false);
    for (const hardware of [null, 'esp32', {}, { mcu: 'toString', comm: 'none' }, { mcu: 'esp32', comm: 'zigbee' }]) {
      assert.throws(() => plc.parseProject(JSON.stringify({ ...project(), hardware })), /hardware/);
    }
  });

  test('upload is blocked for other boards before anything is sent', async () => {
    const p = project({ rules: [rule()], hardware: { mcu: 'atmega328p', comm: 'none' } });
    assert.ok(usb.uploadChecks(p, usb.EMPTY_TELEMETRY, true, 0).some((c) => c.key === 'board' && !c.ok));
    const port = fakePort();
    const link = await openLink(port);
    await assert.rejects(usb.uploadProgram(link, p, () => {}), /no SpaceIoT rule firmware/);
    await link.close();
    assert.deepEqual(port.sent, []);
  });

  test('BOM follows the choice; the ESP32 needs no Wi-Fi module', () => {
    const parts = (mcu, comm) => plc.bomRows(project({ hardware: { mcu, comm } })).map((r) => r.part);
    assert.deepEqual(parts('stm32', '4g'), ['CPU-STM32', 'COMM-4G']);
    assert.deepEqual(parts('esp32', 'wifi'), ['CPU-ESP32']);
    assert.deepEqual(parts('atmega328p', 'wifi'), ['CPU-ATMEGA328P', 'COMM-WIFI']);
  });

  test('the selector offers both parts and reports the picked pair', async () => {
    const { HardwareSelector } = await loadComponent('components/programming/HardwareSelector.tsx', { real: ['@/lib/plcHardware'] });
    const picked = [];
    const h = mount(HardwareSelector, configureStore({ reducer: (s = {}) => s }), { value: { mcu: 'esp32', comm: '4g' }, onChange: (v) => picked.push(v) });
    await h.settle();
    const mcu = dropdown(h, 'MCU family');
    const comm = dropdown(h, 'Communication module');
    assert.deepEqual(mcu.options, ['ESP32', 'STM32', 'ATmega328P-AU', 'ATmega2560', 'Raspberry Pi Pico', 'nRF52']);
    assert.deepEqual(comm.options, ['None / USB only', '4G Module', 'Wi-Fi Module', 'LoRa Module']);
    assert.deepEqual([mcu.value, comm.value], ['esp32', '4g']);
    assert.deepEqual([mcu.hint, comm.hint], ['DevKit V1 runs uploaded rules', 'Mobile network, needs a SIM']);
    mcu.pick('stm32');
    comm.pick('lora');
    assert.deepEqual(picked, [{ mcu: 'stm32', comm: '4g' }, { mcu: 'esp32', comm: 'lora' }]);
    h.unmount();
    for (const [commVariant, hint] of [[undefined, 'Built into this board'], ['esp-01s', 'External module']]) {
      const w = mount(HardwareSelector, configureStore({ reducer: (s = {}) => s }), { value: { mcu: 'esp32', comm: 'wifi', commVariant }, onChange: () => {} });
      await w.settle();
      assert.equal(dropdown(w, 'Communication module').hint, hint);
      w.unmount();
    }
  });
});

describe('custom ESP32 pinout', () => {
  const custom = (over = {}) => plc.withCustomPins(project(over), true);
  const pin = (p, ...steps) => steps.reduce((x, [gpio, mode]) => plc.withPin(x, gpio, mode), p);
  const at = (p) => plc.projectChannels(p).map((c) => `${c.address}@${c.gpio}`);
  const PRESET = ['CPU.DI1@32', 'CPU.DI2@33', 'CPU.DO1@23', 'CPU.DO2@19', 'CPU.AI1@34', 'CPU.AI2@35', 'CPU.AO1@25', 'CPU.AO2@26'];

  test('the headers match the 30-pin board', () => {
    const gpios = (side) => po.HEADER[side].flatMap((p) => p.gpio ?? []);
    assert.deepEqual(gpios('left'), [36, 39, 34, 35, 32, 33, 25, 26, 27, 14, 12, 13]);
    assert.deepEqual(gpios('right'), [23, 22, 1, 3, 21, 19, 18, 5, 17, 16, 4, 2, 15]);
    assert.deepEqual([po.HEADER.left[0].label, po.HEADER.left.length, po.HEADER.right.length], ['EN', 15, 15]);
  });

  test('pin rules: input-only, USB serial, ADC, and the ADC2 warning', () => {
    const allowed = (gpio) => po.CHANNEL_TYPES.filter((m) => !po.pinModeError(gpio, m));
    for (const g of [34, 35, 36, 39]) assert.deepEqual(allowed(g), ['DI', 'AI'], `GPIO${g}`);
    for (const g of [1, 3, 6, 0]) assert.deepEqual(allowed(g), [], `GPIO${g}`);
    assert.deepEqual(allowed(23), ['DI', 'DO', 'AO']);
    const warned = (g) => po.pinWarnings(g, 'AI').some((w) => /Wi-Fi/.test(w));
    for (const g of [2, 4, 12, 13, 14, 15, 25, 26, 27]) assert.ok(warned(g), `GPIO${g}`);
    for (const g of [32, 33, 34, 35, 36, 39]) assert.equal(warned(g), false, `GPIO${g}`);
    assert.match(po.pinWarnings(4, 'AO').join(), /PWM/);
    assert.deepEqual(po.pinWarnings(25, 'AO'), []);
    assert.deepEqual(po.assignPin([], 34, 'DO'), [], 'a refused role leaves the pin unused');
  });

  test('starts as the preset; other pins never renumber; the name follows its pin', () => {
    assert.deepEqual(at(project()), PRESET);
    assert.deepEqual(at(custom()), PRESET);
    const p = pin(custom({ tags: { 'CPU.DI1': 'Start', 'CPU.DI2': 'Stop' } }), [4, 'DI'], [32, null]);
    assert.deepEqual(at(p).slice(0, 2), ['CPU.DI2@33', 'CPU.DI3@4']);
    assert.deepEqual(p.tags, { 'CPU.DI2': 'Stop' });
    assert.deepEqual(at(pin(p, [32, 'DI'])).slice(0, 3), ['CPU.DI1@32', 'CPU.DI2@33', 'CPU.DI3@4']);
    assert.deepEqual(pin(p, [33, 'AI']).tags, { 'CPU.AI3': 'Stop' });
  });

  test('saved and reopened; kept while the preset is used; older files are unchanged', () => {
    const p = pin(custom(), [4, 'DO'], [36, 'AI']);
    const reopen = (x) => plc.parseProject(plc.serializeProject(x));
    assert.deepEqual(reopen(p), p);
    const off = reopen(plc.withCustomPins(p, false));
    assert.deepEqual(at(off), PRESET);
    assert.deepEqual(at(plc.withCustomPins(off, true)), at(p));
    assert.equal('pinout' in reopen(project()), false);
    assert.deepEqual(at(hw.withHardware(p, { mcu: 'stm32', comm: 'none' })), PRESET, 'the map only fits the ESP32 DevKit V1');
  });

  test('a damaged or unsafe pin map is refused', () => {
    const one = { gpio: 4, mode: 'DI', channel: 1 };
    const open = (pinout) => plc.parseProject(JSON.stringify({ ...project(), pinout }));
    assert.equal(open({ active: true, pins: [one] }).pinout.pins.length, 1);
    for (const bad of [null, 'x', {}, { active: 1, pins: [] }, { active: true, pins: {} }, { active: true, pins: [null] },
      ...[{ gpio: 34, mode: 'DO' }, { gpio: 1 }, { gpio: 6 }, { gpio: '4' }, { mode: 'toString' }, { channel: 0 }, { channel: 1.5 }, { channel: 99 }].map((o) => ({ active: true, pins: [{ ...one, ...o }] })),
      { active: true, pins: [one, one] }, { active: true, pins: [one, { ...one, gpio: 5 }] }]) {
      assert.throws(() => open(bad), /pin assignments/, JSON.stringify(bad));
    }
  });

  test('rules can use custom channels, and only assigned ones', () => {
    const p = pin(custom(), [4, 'DI'], [18, 'DO']);
    const r = rule({ input: 'CPU.DI3', output: 'CPU.DO3' });
    assert.equal(plc.ruleError(p, r), null);
    assert.match(plc.ruleError(project(), r), /CPU\.DI3 is not available.*step 2/);
    assert.deepEqual(plc.rulesUsing({ rules: [r] }, 'CPU.DI3'), [1]);
    assert.deepEqual(plc.rulesUsing({ rules: [r] }, 'CPU.DI2'), [], 'unused placeholders do not hold a pin');
    const spare = plc.normalizeRule(rule({ input2: 'CPU.DI7', resetInput: 'CPU.DI8' }));
    assert.deepEqual([spare.input2, spare.resetInput], ['CPU.DI1', 'CPU.DI2'], 'the CPU never receives a channel it does not know');
  });

  test('upload only while the pins match the firmware; nothing is sent otherwise', async () => {
    const attempt = async (p) => {
      const port = fakePort();
      const link = await openLink(port);
      const error = await usb.uploadProgram(link, p, () => {}).then(() => null, (e) => e.message);
      await link.close();
      return [error, port.sent.length > 0];
    };
    const check = (p) => usb.uploadChecks(p, usb.EMPTY_TELEMETRY, true, 0).find((c) => c.key === 'pins')?.ok;
    const same = custom({ rules: [rule()] });
    assert.deepEqual(await attempt(same), [null, true]);
    assert.deepEqual([check(project()), check(same)], [undefined, true]);
    const moved = { ...pin(custom(), [23, null], [4, 'DO']), rules: [rule()] };
    assert.equal(at(moved)[2], 'CPU.DO1@4');
    const [error, sent] = await attempt(moved);
    assert.match(error, /Rule 1 uses CPU\.DO1 on GPIO4, but the rule firmware has it on GPIO23/);
    assert.deepEqual([sent, check(moved)], [false, false]);
    assert.match((await attempt({ ...pin(custom(), [4, 'DI']), rules: [rule({ input: 'CPU.DI3' })] }))[0], /does not have that channel/);
    assert.match((await attempt({ ...pin(custom(), [19, 'DI']), rules: [rule()] }))[0], /GPIO19 is set to DI, but the rule firmware uses it as CPU\.DO2/);
    const deployment = { cpuId: CPU, program: [rule()], verifiedAt: '2026-01-01T00:00:00.000Z' };
    assert.deepEqual([plc.isDeployed({ ...same, deployment }), plc.isDeployed({ ...moved, deployment })], [true, false]);
    assert.deepEqual([plc.onFirmwarePin(moved, 'CPU.DO1'), plc.onFirmwarePin(moved, 'CPU.DI1'), plc.onFirmwarePin(moved, '0x42.DI1')], [false, true, true], 'readings are shown only for matching pins');
  });

  test('firmware pins left unused block the upload until confirmed for exactly these pins and this controller', async () => {
    const free = { ...pin(custom(), [23, null]), rules: [rule({ output: 'CPU.DO2' })] };
    assert.equal(plc.cpuPinProblem(free), null, 'the rules themselves fit the firmware');
    assert.equal(plc.pinList(plc.unusedFirmwarePins(free)), 'GPIO23 (CPU.DO1)');
    assert.deepEqual([project(), custom(), plc.withCustomPins(free, false)].map((p) => plc.unusedFirmwarePins(p).length), [0, 0, 0]);
    const yes = usb.confirmUnusedPins(free, CPU);
    const check = (p, confirmed, cpuId = CPU, connected = true) =>
      usb.uploadChecks(p, { ...usb.EMPTY_TELEMETRY, cpuId }, connected, 0, confirmed).find((c) => c.key === 'unused');
    assert.match(check(free, null).hint, /GPIO23 \(CPU\.DO1\)/);
    const more = pin(free, [25, null]);
    assert.deepEqual([check(free, null).ok, check(free, yes).ok, check(free, yes, 'FFFFFFFFFFFF').ok, check(free, yes, CPU, false).ok, check(more, yes).ok, check(custom(), null)],
      [false, true, false, false, false, undefined]);
    const attempt = async (p, confirmed) => {
      const port = fakePort();
      const link = await openLink(port);
      const error = await usb.uploadProgram(link, p, () => {}, confirmed).then(() => null, (e) => e.message);
      await link.close();
      return [error, port.sent];
    };
    for (const [p, c] of [[free, undefined], [more, yes]]) {
      const [error, sent] = await attempt(p, c);
      assert.match(error, /nothing is wired to GPIO23/);
      assert.deepEqual(sent, []);
    }
    const [other, sent] = await attempt(free, { ...yes, cpuId: 'FFFFFFFFFFFF' });
    assert.match(other, /nothing is wired to GPIO23/);
    assert.equal(sent.some((l) => /PROG/.test(l)), false, 'another controller gets no program');
    assert.equal((await attempt(free, yes))[0], null);
    assert.equal(plc.serializeProject(free).includes('confirm'), false, 'the confirmation is never saved');
  });

  test('step 4 asks for the confirmation, and the tick opens the upload', async () => {
    const { DeployStep } = await loadComponent('components/programming/DeployStep.tsx', { real: ['@/lib/plcProject', '@/lib/plcHardware', '@/lib/plcSerial', '@/lib/plcPinout'] });
    const store = configureStore({ reducer: (s = {}) => s });
    const open = async (p) => {
      const telemetry = { ...usb.EMPTY_TELEMETRY, at: 0, mode: 'STOP', cpuId: CPU, i2c: 'OK' };
      const asked = [];
      const outer = mount(DeployStep, store, { mode: 'usb', serial: { status: 'connected', busy: false, telemetry, log: [] }, now: 0, project: p, update: () => {}, onConfirm: (r) => asked.push(r), onStep: () => {}, controllerId: '', canProgram: true, hasDraft: false });
      await outer.settle();
      const inner = findAll(outer.tree, (n) => typeof n.type === 'function' && n.type.name === 'UsbUpload')[0];
      const h = mount(inner.type, store, inner.props);
      await h.settle();
      const button = (name) => findAll(h.tree, (n) => n.type === 'button' && textOf(n).trim() === name)[0];
      return { h, asked, button, tick: () => findAll(h.tree, (n) => n.type === 'input' && n.props.type === 'checkbox')[0] };
    };
    const same = await open({ ...custom(), rules: [rule()] });
    assert.deepEqual([same.tick(), same.button('Upload and verify').props.disabled], [undefined, false]);
    const free = await open({ ...pin(custom(), [23, null]), rules: [rule({ output: 'CPU.DO2' })] });
    assert.deepEqual([free.tick().props.checked, free.button('Upload and verify').props.disabled], [false, true]);
    free.tick().props.onChange({ target: { checked: true } });
    await free.h.settle();
    assert.deepEqual([free.tick().props.checked, free.button('Upload and verify').props.disabled], [true, false]);
    free.button('RUN').props.onClick();
    assert.match(free.asked[0].body, /also operates GPIO23 \(CPU\.DO1\)/);
    free.tick().props.onChange({ target: { checked: false } });
    await free.h.settle();
    assert.equal(free.button('Upload and verify').props.disabled, true);
  });

  test('the controller dropdown keeps the preset screen and opens the pinout', async () => {
    const { IoStep } = await loadComponent('components/programming/IoStep.tsx', { real: ['@/lib/plcProject', '@/lib/plcHardware', '@/lib/plcSerial'] });
    const store = configureStore({ reducer: (s = {}) => s });
    const open = async (p) => {
      let next = p;
      const serial = { status: 'idle', telemetry: usb.EMPTY_TELEMETRY };
      const h = mount(IoStep, store, { serial, now: 0, project: p, update: (f) => { next = f(next); }, onConfirm: () => {} });
      await h.settle();
      const select = findAll(h.tree, (n) => n.props?.label === 'Controller')[0].props.children({ id: 'x' });
      const options = findAll(select, (n) => n.type === 'option');
      const has = (title) => findAll(h.tree, (n) => n.props?.title === title).length === 1;
      return { select, options, has, rows: findAll(h.tree, (n) => n.props?.channel?.address).length, latest: () => next };
    };
    const preset = await open(project());
    assert.deepEqual(preset.options.map(textOf), ['ESP32 DevKit V1 (Preset controller)', 'Custom ESP32-WROOM-32 Controller']);
    assert.deepEqual([preset.select.props.value, preset.rows, preset.has('Hardware'), preset.has('Channel names')], ['preset', 8, true, true]);
    preset.select.props.onChange({ target: { value: 'custom' } });
    assert.equal(plc.customPins(preset.latest()).length, 8);
    const own = await open(preset.latest());
    assert.deepEqual([own.select.props.value, own.rows, own.has('Hardware'), own.has('Channel names')], ['custom', 0, true, false]);
    const other = await open(hw.withHardware(preset.latest(), { mcu: 'esp32', comm: 'none', variant: 's3' }));
    assert.deepEqual([other.select.props.value, other.options[1].props.disabled], ['preset', true]);
  });
});

describe('wording', () => {
  /** User-visible text: "PLC" is gone, and "CPU" is left only in the CPU ID and channel addresses. */
  const legacy = (text) => text.replace(/CPU ID|CPU[._](DI|DO|AI|AO)\d*/g, '').match(/.{0,30}\b(PLC|CPU)\b.{0,30}/)?.[0] ?? null;

  test('step 2 and step 4 speak of the controller, in every connection state', async () => {
    const real = ['@/lib/plcProject', '@/lib/plcHardware', '@/lib/plcSerial', '@/lib/plcPinout'];
    const { IoStep } = await loadComponent('components/programming/IoStep.tsx', { real });
    const { PinSummary, PinoutEditor } = await loadComponent('components/programming/PinoutEditor.tsx', { real });
    const { DeployStep } = await loadComponent('components/programming/DeployStep.tsx', { real });
    const { RuleMonitor } = await loadComponent('components/programming/RuleMonitor.tsx', { real, fakes: {
      '@/lib/assetOverview': `data:text/javascript,${encodeURIComponent('export const controllerViews = () => [];')}` } });
    const store = configureStore({ reducer: { controllers: (s = { entries: [], thresholds: {} }) => s } });
    const words = async (component, props) => {
      const h = mount(component, store, props);
      await h.settle();
      const attrs = findAll(h.tree, (n) => n.props).flatMap((n) => ['title', 'subtitle', 'label', 'hint', 'aria-label'].map((k) => n.props[k])).filter((v) => typeof v === 'string');
      const text = [textOf(h.tree), ...attrs].join('\n');
      const inner = findAll(h.tree, (n) => typeof n.type === 'function' && n.type.name === 'UsbUpload')[0];
      h.unmount();
      return inner ? `${text}\n${await words(inner.type, inner.props)}` : text;
    };
    const preset = project({ rules: [rule()] });
    const blocked = { ...plc.withPin(plc.withPin(plc.withCustomPins(project(), true), 23, null), 4, 'DO'), rules: [rule()] };
    for (const p of [preset, blocked]) for (const status of ['idle', 'connected']) {
      const props = { serial: { status, telemetry: usb.EMPTY_TELEMETRY, log: [] }, now: 0, project: p, update: () => {}, onConfirm: () => {}, onStep: () => {}, controllerId: '', canProgram: false, hasDraft: false };
      for (const c of [IoStep, PinSummary, PinoutEditor, RuleMonitor, DeployStep]) assert.equal(legacy(await words(c, props)), null, `${c.name} ${status}`);
      const usbStep = await words(DeployStep, { ...props, mode: 'usb' });
      assert.equal(legacy(usbStep), null, `UsbUpload ${status}`);
      for (const t of ['Upload to controller', 'Controller connected over USB', 'Controller matches the project', 'Controller is stopped']) assert.ok(usbStep.includes(t), t);
      assert.equal(/Upload is blocked so that a rule cannot switch the wrong pin/.test(usbStep), p === blocked);
      assert.equal(/USB rule upload is blocked/.test(await words(PinSummary, props)), p === blocked);
    }
  });

  test('messages: unsupported board, wrong controller and upload errors stay clear', async () => {
    const draft = project({ rules: [rule()], hardware: { mcu: 'esp32', comm: 'none', variant: 's3' } });
    assert.match(usb.uploadChecks(draft, usb.EMPTY_TELEMETRY, true, 0).find((c) => c.key === 'board').hint, /no SpaceIoT rule firmware for ESP32-S3/);
    const other = project({ rules: [rule()], cpu: { model: plc.CPU_MODEL, id: 'FFFFFFFFFFFF' } });
    const link = await openLink(fakePort());
    await assert.rejects(usb.uploadProgram(link, other, () => {}), /The project is for the controller with CPU ID FFFFFFFFFFFF, but A1B2C3D4E5F6 is connected/);
    await link.close();
    for (const p of [draft, other]) for (const c of usb.uploadChecks(p, usb.EMPTY_TELEMETRY, true, 0)) assert.equal(legacy(`${c.label} ${c.hint}`), null, c.key);
  });
});

describe('registered controllers and access', () => {
  test('values come only from current telemetry; module channels stay unknown', async () => {
    const { reportedValue } = await loadComponent('components/programming/RuleMonitor.tsx');
    const entry = { live: { state: { di: [true, false], do: [true] } } };
    assert.equal(reportedValue(entry, true, 'CPU.DI1'), true);
    assert.equal(reportedValue(entry, true, 'CPU.DO2'), null);
    assert.equal(reportedValue(entry, true, '0x42.DI1'), null);
    assert.equal(reportedValue(entry, false, 'CPU.DI1'), null);
    assert.equal(reportedValue({ live: null }, true, 'CPU.DI1'), null);
  });

  test('the screen uses the controllers module and is reachable from the menu', () => {
    assert.equal(moduleForPath('/scada/controllers/programming'), 'scada.controllers');
    assert.match(src('../src/components/AppSidebar.tsx'), /href: '\/scada\/controllers\/programming', icon: \w+, permission: 'scada', module: 'scada\.controllers'/);
    const topbar = src('../src/components/AppTopBar.tsx');
    assert.ok(topbar.indexOf("prefix: '/scada/controllers/programming'") < topbar.indexOf("prefix: '/scada/controllers/'"), 'title is matched before the detail page');
    assert.match(src('../src/components/programming/DeployStep.tsx'), /disabled=\{!ready \|\| !canProgram \|\| serial\.busy\}/);
  });
});

// 0-to-N I/O for 4G controllers: I/O presets (Only AI / Only DI / Only DO / Standard / Custom), the
// generated config.h and starter .ino for each (no zero-length arrays), the ESP8266 pin-safe default,
// the controller screens' visibility helpers, and — when g++ is installed — a real host compile
// (-Werror) and run of each generated sketch against firmware/libraries/SpaceIoT/src.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import './helpers/tsResolve.mjs';

const cat = await import('../src/lib/hardwareCatalog.ts');
const bp = await import('../src/lib/boardProfiles.ts');
const ft = await import('../src/lib/firmwareTemplates.ts');
const cc = await import('../src/lib/controllerChannels.ts');
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const ESP32_HASH = '5d4564064bd056788ff18dbda326465205b467c0f47e901d108afb6504c70106';
const AVR_HASH = '0916c883cf4952fe3040ef04b610713d69b7a9fa3d981691d42e4597ea5c3a12';
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const PRESETS = ['standard', 'only-ai', 'only-di', 'only-do'];
const io = (di, dO, ai, ao) => ({ di, do: dO, ai, ao });
const counts = (pins) => bp.ioCountsOfPins(pins);

describe('I/O presets and pin maps', () => {
  test('every MCU x preset gives a pin map that passes the MCU rules (no errors)', () => {
    for (const mcu of cat.MCU_IDS) {
      for (const preset of PRESETS) {
        const pins = ft.pinsForPreset(preset, mcu);
        const v = bp.validatePins(pins, mcu);
        assert.deepEqual(v.errors, [], `${mcu} ${preset}: ${v.errors.map((e) => `${e.path} ${e.code}`).join(', ')}`);
        const n = counts(pins);
        assert.ok(n.di + n.do + n.ai + n.ao >= 1, `${mcu} ${preset} has a channel`);
      }
    }
  });

  test('presets on the ESP32: Only AI 0/0/4/0, Only DI 4/0/0/0, Only DO 0/4/0/0, Standard 4/4/2/2 = the seeded map', () => {
    assert.deepEqual(counts(ft.pinsForPreset('only-ai', 'ESP32')), io(0, 0, 4, 0));
    assert.deepEqual(counts(ft.pinsForPreset('only-di', 'ESP32')), io(4, 0, 0, 0));
    assert.deepEqual(counts(ft.pinsForPreset('only-do', 'ESP32')), io(0, 4, 0, 0));
    assert.deepEqual(ft.pinsForPreset('standard', 'ESP32'), bp.TEMPLATE_PINS);
    assert.equal(sha(bp.canonicalPins(ft.pinsForPreset('standard', 'ESP32'))), ESP32_HASH, 'seeded ESP32 hash unchanged');
    assert.equal(sha(bp.canonicalPins(ft.pinsForPreset('standard', 'ATmega328P'))), AVR_HASH, 'seeded AVR hash unchanged');
    // ESP32 Only AI reuses the reference ADC pins (34/35) before others, never a modem pin.
    assert.deepEqual(ft.pinsForPreset('only-ai', 'ESP32').ai.map((p) => p.gpio).slice(0, 2), [34, 35]);
  });

  test('ESP8266: pin-safe Standard 2 DI / 2 DO / 1 AI / 0 AO (valid), Only AI capped at its single ADC', () => {
    const d = ft.synthesizeDefaultProfile('ESP8266', 'EC25');
    assert.deepEqual(counts(d.pins), io(2, 2, 1, 0));
    assert.deepEqual(d.errors, []);
    assert.deepEqual(ft.presetCounts('standard', 'ESP8266'), io(2, 2, 1, 0));
    assert.deepEqual(counts(ft.pinsForPreset('only-ai', 'ESP8266')), io(0, 0, 1, 0));
    assert.deepEqual(counts(ft.pinsForPreset('only-do', 'ESP8266')), io(0, 4, 0, 0));
  });

  test('add / remove channels independently down to 0; at most CHANNEL_LIMITS; all-zero is IO_REQUIRED', () => {
    let pins = ft.pinsForPreset('standard', 'ESP32');
    for (const kind of ['di', 'do', 'ai', 'ao']) while (pins[kind].length) pins = ft.removeIoChannel(pins, kind);
    assert.deepEqual(counts(pins), io(0, 0, 0, 0));
    assert.deepEqual(bp.validatePins(pins, 'ESP32').errors.map((e) => e.code), ['IO_REQUIRED']);
    pins = ft.addIoChannel(pins, 'ai', 'ESP32');
    assert.deepEqual(counts(pins), io(0, 0, 1, 0));
    assert.deepEqual(bp.validatePins(pins, 'ESP32').errors, []);
    for (let i = 0; i < 3; i++) pins = ft.addIoChannel(pins, 'ao', 'ESP32') ?? pins;
    assert.equal(pins.ao.length, 2, 'ESP32 has two DAC pins (and AO is capped at 2)');
    assert.equal(ft.addIoChannel(pins, 'ao', 'ESP32'), null);
    assert.deepEqual(pins.ao.map((p) => p.channel), ['AO1', 'AO2']);
    assert.deepEqual(bp.validatePins(pins, 'ESP32').errors, []);
    assert.deepEqual(cat.CHANNEL_LIMITS, { di: 16, do: 16, ai: 8, ao: 2 });
    assert.deepEqual({ ...cc.IO_LIMITS }, { ...cat.CHANNEL_LIMITS }, 'controller and board profile limits agree');
  });

  test('detectIoPreset recognises the presets; anything else is Custom', () => {
    assert.equal(ft.detectIoPreset(io(4, 4, 2, 2), 'ESP32'), 'standard');
    assert.equal(ft.detectIoPreset(io(0, 0, 4, 0), 'ESP32'), 'only-ai');
    assert.equal(ft.detectIoPreset(io(4, 0, 0, 0), 'ESP32'), 'only-di');
    assert.equal(ft.detectIoPreset(io(0, 4, 0, 0), 'ESP32'), 'only-do');
    assert.equal(ft.detectIoPreset(io(2, 2, 1, 0), 'ESP32'), 'custom');
    assert.equal(ft.detectIoPreset(io(2, 2, 1, 0), 'ESP8266'), 'standard');
  });

  test('a synthesized non-standard profile gets its own revision and a hash of its own pins', () => {
    const p = ft.synthesizeDefaultProfile('ESP32', 'EC200U-CN', io(0, 0, 4, 0));
    assert.equal(p.hardwareRevision, 'v1.0-0-0-4-0');
    assert.match(p.hardwareRevision, bp.HW_REVISION_PATTERN);
    assert.equal(p.pinoutHash, sha(bp.canonicalPins(p.pins)));
    assert.match(p.name, /0 DI, 0 DO, 4 AI, 0 AO/);
    assert.equal(ft.synthesizeDefaultProfile('ESP32', 'EC200U-CN', io(4, 4, 2, 2)).hardwareRevision, 'v1.0', 'standard keeps v1.0');
  });
});

describe('generated config.h and .ino', () => {
  const profile = (pins, mcu = 'ESP32', modem = 'EC200U-CN') => ({ code: 'TEST_BOARD', hardwareRevision: 'v1.0', name: 'Test', pinoutHash: 'a'.repeat(64), pins, mcu, modem });
  const cfg = (pins, mcu, modem) => bp.generateConfigH({ profile: profile(pins, mcu, modem), mode: 'zero-touch', provisioningToken: 'spt_test', bootstrapHost: 'api.example.com', mqttHost: 'mqtt.example.com' });
  const ino = (pins, mcu, modem) => ft.generateSketch({ profile: profile(pins, mcu, modem), controllerId: 'TANK-01' });
  const noZeroLength = (text, label) => {
    assert.doesNotMatch(text, /=\s*\{\s*\}|INIT\s+\{\s*\}/, `${label}: no empty initializer`);
    assert.doesNotMatch(text, /\b[A-Za-z_]\w*\s*\[\s*0\s*\]\s*(=|;)/, `${label}: no zero-length array declaration`);
  };

  test('Only AI config.h: exact counts, AI pins only, AI_TERMINAL_SCALE[4], no DI / DO / AO lists', () => {
    const text = cfg(ft.pinsForPreset('only-ai', 'ESP32'));
    for (const [k, n] of [['DI', 0], ['DO', 0], ['AI', 4], ['AO', 0]]) assert.match(text, new RegExp(`#define SPACEIOT_${k}_COUNT\\s+${n}\\b`));
    assert.match(text, /#define AI_PINS_INIT\s+\{PIN_AI1, PIN_AI2, PIN_AI3, PIN_AI4\}/);
    assert.match(text, /static const float AI_TERMINAL_SCALE\[4\] = \{1\.0f, 1\.0f, 1\.0f, 1\.0f\};/);
    for (const name of ['DI_PINS_INIT', 'DI_PULL_INIT', 'DI_ACTIVE_LOW_INIT', 'DO_PINS_INIT', 'DO_ACTIVE_LOW_INIT', 'AO_PINS_INIT', 'PIN_DI1', 'PIN_DO1', 'PIN_AO1']) {
      assert.ok(!text.includes(name), `no ${name}`);
    }
    noZeroLength(text, 'only-ai config.h');
  });

  test('Only DI / Only DO / ESP8266 config.h: only the configured lists, never a zero-length array', () => {
    const d = cfg(ft.pinsForPreset('only-di', 'ESP32'));
    assert.match(d, /#define SPACEIOT_DI_COUNT\s+4/);
    assert.match(d, /#define DI_PULL_INIT/);
    assert.ok(!d.includes('AI_TERMINAL_SCALE') && !d.includes('DO_PINS_INIT') && !d.includes('AO_PINS_INIT'));
    noZeroLength(d, 'only-di');
    const o = cfg(ft.pinsForPreset('only-do', 'ESP32'));
    assert.match(o, /#define SPACEIOT_DO_COUNT\s+4/);
    assert.match(o, /#define DO_ACTIVE_LOW_INIT\s+\{0, 0, 0, 0\}/);
    assert.ok(!o.includes('DI_PINS_INIT') && !o.includes('AI_PINS_INIT'));
    noZeroLength(o, 'only-do');
    const e = cfg(ft.synthesizeDefaultProfile('ESP8266', 'EC25').pins, 'ESP8266', 'EC25');
    for (const [k, n] of [['DI', 2], ['DO', 2], ['AI', 1], ['AO', 0]]) assert.match(e, new RegExp(`#define SPACEIOT_${k}_COUNT\\s+${n}\\b`));
    assert.match(e, /AI_TERMINAL_SCALE\[1\] = \{1\.0f\}/);
    assert.ok(!e.includes('AO_PINS_INIT'));
    noZeroLength(e, 'esp8266');
  });

  test('standard 4/4/2/2 config.h keeps every list (the production sketch still builds from it)', () => {
    const text = cfg(bp.TEMPLATE_PINS);
    for (const name of ['DI_PINS_INIT', 'DI_PULL_INIT', 'DI_ACTIVE_LOW_INIT', 'DO_PINS_INIT', 'DO_ACTIVE_LOW_INIT', 'AI_PINS_INIT', 'AO_PINS_INIT']) assert.ok(text.includes(`#define ${name}`), name);
    assert.match(text, /static const float AI_TERMINAL_SCALE\[2\] = \{1\.0f, 1\.0f\};/);
    for (const [k, n] of [['DI', 4], ['DO', 4], ['AI', 2], ['AO', 2]]) assert.match(text, new RegExp(`#define SPACEIOT_${k}_COUNT\\s+${n}\\b`));
    // The production sketch refuses any other mix at compile time.
    const prod = src('../../firmware/spaceiot_4g_io_controller/spaceiot_4g_io_controller.ino');
    assert.match(prod, /#if defined\(SPACEIOT_DI_COUNT\) && \(SPACEIOT_DI_COUNT != 4 \|\| SPACEIOT_DO_COUNT != 4 \|\| SPACEIOT_AI_COUNT != 2 \|\| SPACEIOT_AO_COUNT != 2\)/);
  });

  test('the .ino guards DI / DO / AI / AO and the command handler with #if SPACEIOT_*_COUNT; no heap types', () => {
    const text = ino(ft.pinsForPreset('only-ai', 'ESP32'));
    for (const k of ['DI', 'DO', 'AI', 'AO']) assert.match(text, new RegExp(`#if SPACEIOT_${k}_COUNT > 0`));
    assert.match(text, /#if SPACEIOT_DO_COUNT > 0 \|\| SPACEIOT_AO_COUNT > 0\n  client\.setCommandHandler/);
    assert.match(text, /I\/O: 0 DI, 0 DO, 4 AI, 0 AO/);
    assert.ok(!/\bDI GPIO|\| DO /.test(text.split('*/')[0]), 'the header lists only the configured types');
    assert.doesNotMatch(text, /\bString\b|std::string|\bnew\b|malloc\(/);
    noZeroLength(text, 'only-ai ino');
    const lib = src('../../firmware/libraries/SpaceIoT/src/SpaceIoTBoard.h');
    assert.doesNotMatch(lib, /\bString\b|std::string|\bnew\b|malloc\(/);
    for (const k of ['DI', 'DO', 'AI', 'AO']) assert.match(lib, new RegExp(`#if SPACEIOT_${k}_COUNT > 0\\n  const spaceiot_pin_t k${k[0]}${k[1].toLowerCase()}\\[SPACEIOT_${k}_COUNT\\]`));
  });

  test('firmwareTarget: ESP32 + EC200U-CN with a non-standard mix uses the library sketch', () => {
    assert.equal(bp.firmwareTarget('ESP32', 'EC200U-CN', bp.TEMPLATE_PINS).library, false);
    assert.equal(bp.firmwareTarget('ESP32', 'EC200U-CN').library, false);
    assert.equal(bp.firmwareTarget('ESP32', 'EC200U-CN', ft.pinsForPreset('only-ai', 'ESP32')).library, true);
  });
});

describe('controller screens: effective I/O counts and visible sections', () => {
  test('legacy controllers (no io / invalid io) fall back to the model 4/4/2/2', () => {
    assert.deepEqual(cc.effectiveIoCounts({}), io(4, 4, 2, 2));
    assert.deepEqual(cc.effectiveIoCounts(null), io(4, 4, 2, 2));
    assert.deepEqual(cc.effectiveIoCounts({ io: io(0, 0, 0, 0) }), io(4, 4, 2, 2));
    assert.deepEqual(cc.effectiveIoCounts({ io: io(0, 0, 4, 0) }), io(0, 0, 4, 0));
    assert.equal(cc.ioSummary(io(0, 0, 4, 0)), '0 DI · 0 DO · 4 AI · 0 AO');
  });

  test('Only AI shows Analog Inputs + AI trends only; Only DI shows DI only; Only DO shows DO controls only', () => {
    const ai = cc.ioSections(io(0, 0, 4, 0));
    assert.deepEqual([ai.di, ai.do, ai.ai, ai.ao, ai.aiTrends, ai.dioHistory, ai.outputs], [false, false, true, false, true, false, false]);
    const di = cc.ioSections(io(4, 0, 0, 0));
    assert.deepEqual([di.di, di.do, di.ai, di.ao, di.aiTrends, di.dioHistory, di.doFeedback], [true, false, false, false, false, true, false]);
    const dO = cc.ioSections(io(0, 4, 0, 0));
    assert.deepEqual([dO.di, dO.do, dO.ai, dO.ao, dO.doFeedback, dO.outputs], [false, true, false, false, false, true]);
    assert.equal(cc.ioSections(io(2, 2, 1, 0)).doFeedback, true);
  });

  test('channel form has rows strictly for 1..di, 1..do, 1..ai (0-count groups are empty)', () => {
    const f = cc.channelsToForm(undefined, { di: 0, do: 0, ai: 4 });
    assert.deepEqual([f.di.length, f.do.length, f.ai.length], [0, 0, 4]);
    const body = cc.buildChannelPayload(f);
    assert.deepEqual([body.di.length, body.do.length, body.ai.length], [0, 0, 4]);
    assert.deepEqual(cc.validateChannelForm(f, { di: 0, do: 0, ai: 4 }), {});
  });

  test('the detail page and the channel dialog use the effective counts and hide 0-count groups', () => {
    const page = src('../src/app/scada/controllers/[id]/page.tsx');
    assert.match(page, /effectiveIoCounts\(entry\.device\.controller\)/);
    assert.match(page, /sections\.ai && \(/);
    assert.match(page, /sections\.aiTrends && \(/);
    const dialog = src('../src/components/controllers/detail/ChannelConfigDialog.tsx');
    assert.match(dialog, /counts\.di > 0 && \(/);
    assert.match(dialog, /counts\.do > 0 && \(/);
    assert.match(dialog, /counts\.ai > 0 && \(/);
    assert.match(dialog, /counts\.di > 0 \? \(/, 'no feedback-DI picker without DIs');
    assert.match(page, /\{canControl && sections\.channelConfig && \(/);
    assert.match(page, /\{canEditInterlocks && sections\.do && \(/);
  });

  test('board profile editor: presets, add/remove per type and a live summary pill', () => {
    const lib = src('../src/components/fleet/BoardProfileLibrary.tsx');
    assert.match(lib, /IO_PRESETS\.map\(/);
    assert.match(lib, /pinsForPreset\(p\.id, mcu, pins\)/);
    assert.match(lib, /addIoChannel\(pins, kind, mcu\)/);
    assert.match(lib, /removeIoChannel\(pins, kind\)/);
    assert.match(lib, /data-testid="io-summary-pill">\{ioSummary\(counts\)\}/);
    for (const k of ['di', 'do', 'ai', 'ao']) assert.match(lib, new RegExp(`groupHead\\('${k}'`), k);
    assert.match(lib, /validatePins\(pins, mcu\)/, 'live conflict validation');
  });

  test('register modal: I/O profile selector feeds the firmware files and the ioCounts payload', () => {
    const modal = src('../src/components/controllers/RegisterControllerModal.tsx');
    assert.match(modal, /resolveFirmwareProfile\(selectedProfile, hwMcu, hwModem, requestedIo\)/);
    assert.match(modal, /ioCountsOfPins\(firmwareProfile\.pins\)/, 'sends the counts actually placed');
    assert.match(modal, /!isEdit && !selectedProfile && !ioEmpty && !sameIoCounts\(plannedIo, selectedModel\?\.io \?\? LEGACY_IO\)/);
    assert.match(modal, /\{ \.\.\.basePayload, ioCounts: ioCountsToSend \}/);
    assert.match(modal, /IO_PRESETS\.map\(/);
    // ESP8266 standard = 2/2/1/0 differs from the model default, so it is sent.
    assert.deepEqual(bp.ioCountsOfPins(ft.resolveFirmwareProfile(null, 'ESP8266', 'EC200U-CN', ft.presetCounts('standard', 'ESP8266')).pins), { di: 2, do: 2, ai: 1, ao: 0 });
  });
});

// ── Real compile: g++ -Werror against the SpaceIoT library (skipped when g++ is not installed) ──
const LIB = fileURLToPath(new URL('../../firmware/libraries/SpaceIoT/', import.meta.url));
const gxx = (() => { try { execFileSync(process.env.CXX || 'g++', ['--version'], { stdio: 'ignore' }); return process.env.CXX || 'g++'; } catch { return null; } })();

describe('generated sketches compile with g++ -Werror and run (host)', { skip: gxx ? false : 'g++ not installed' }, () => {
  const libSources = [
    ...readdirSync(join(LIB, 'src')).filter((f) => f.endsWith('.cpp')).map((f) => join(LIB, 'src', f)),
    ...readdirSync(join(LIB, 'src', 'drivers')).filter((f) => f.endsWith('.cpp')).map((f) => join(LIB, 'src', 'drivers', f)),
  ];
  const cases = [
    ['Only AI (ESP32)', 'ESP32', 'EC200U-CN', ft.pinsForPreset('only-ai', 'ESP32'), io(0, 0, 4, 0)],
    ['Only DI (ESP32)', 'ESP32', 'EC200U-CN', ft.pinsForPreset('only-di', 'ESP32'), io(4, 0, 0, 0)],
    ['Only DO (ESP32)', 'ESP32', 'EC200U-CN', ft.pinsForPreset('only-do', 'ESP32'), io(0, 4, 0, 0)],
    ['Custom 2/2/1/0 (ESP32)', 'ESP32', 'EC25', ft.pinsForCounts('ESP32', io(2, 2, 1, 0)), io(2, 2, 1, 0)],
    ['Standard 4/4/2/2 (ESP32)', 'ESP32', 'EC200U-CN', bp.TEMPLATE_PINS, io(4, 4, 2, 2)],
    ['Standard ESP8266 2/2/1/0', 'ESP8266', 'SIM7600G-H', ft.synthesizeDefaultProfile('ESP8266', 'SIM7600G-H').pins, io(2, 2, 1, 0)],
    ['Only DO (ATmega328P)', 'ATmega328P', 'EC200U-CN', ft.pinsForPreset('only-do', 'ATmega328P'), io(0, 4, 0, 0)],
  ];
  for (const [label, mcu, modem, pins, want] of cases) {
    test(label, () => {
      const dir = mkdtempSync(join(tmpdir(), 'spaceiot-sketch-'));
      try {
        const profile = { code: 'HOST_TEST', hardwareRevision: 'v1.0', name: label, pinoutHash: sha(bp.canonicalPins(pins)), pins, mcu, modem };
        writeFileSync(join(dir, 'config.h'), bp.generateConfigH({ profile, mode: 'manual', ctrlId: 'c4g-0011223344556677', mqttPassword: 'pw_host_test_0123456789abcdef', mqttHost: 'mqtt.example.com' }));
        writeFileSync(join(dir, 'HOST_TEST.ino'), ft.generateSketch({ profile, controllerId: 'HOST_TEST' }));
        const exe = join(dir, process.platform === 'win32' ? 'sketch.exe' : 'sketch');
        const build = spawnSync(gxx, [
          '-std=c++11', '-Wall', '-Wextra', '-Werror', `-I${dir}`, `-I${join(LIB, 'extras', 'host_tests', 'sketch_host')}`, `-I${join(LIB, 'src')}`,
          '-DSKETCH_INO="HOST_TEST.ino"', join(LIB, 'extras', 'host_tests', 'sketch_host', 'sketch_host.cpp'), ...libSources, '-o', exe,
        ], { encoding: 'utf8' });
        assert.equal(build.status, 0, `${label}: g++ failed\n${build.stderr}`);
        const run = spawnSync(exe, [], { encoding: 'utf8', timeout: 60_000 });
        assert.equal(run.status, 0, `${label}: run failed\n${run.stdout}\n${run.stderr}`);
        assert.match(run.stdout, /SKETCH_OK/);
        const json = JSON.parse(/STATE (\{.*\})/.exec(run.stdout)[1]);
        assert.deepEqual([json.di.length, json.do.length, json.ai_v.length, json.ao_v.length], [want.di, want.do, want.ai, want.ao], label);
        assert.match(run.stdout, new RegExp(`COUNTS ${want.di} ${want.do} ${want.ai} ${want.ao}`));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

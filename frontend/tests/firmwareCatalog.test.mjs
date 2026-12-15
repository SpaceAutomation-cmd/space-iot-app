// Firmware Library Phase 1 (frontend): the 10 MCU × 10 4G-module catalog shared text-identically
// with the backend, MCU-aware pin validation (ATmega328P rules), config.h hardware macros
// (SPACEIOT_MCU_* / SPACEIOT_MODEM_*), the sketch target per MCU, the Register modal selector
// helpers, UI wiring, and the SpaceIoT Arduino library's compile-time driver selection.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import './helpers/tsResolve.mjs';

const cat = await import('../src/lib/hardwareCatalog.ts');
const bp = await import('../src/lib/boardProfiles.ts');
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const shared = (text) => {
  const a = text.indexOf('// ─── BEGIN SHARED HARDWARE CATALOG');
  const b = text.indexOf('// ─── END SHARED HARDWARE CATALOG');
  assert.ok(a >= 0 && b > a, 'shared markers present');
  return text.slice(a, b);
};
/** Same value as backend AVR_REFERENCE_PROFILE (backend/src/__tests__/firmwareCatalog.test.ts). */
const AVR_HASH = '0916c883cf4952fe3040ef04b610713d69b7a9fa3d981691d42e4597ea5c3a12';
const hash = (pins) => crypto.createHash('sha256').update(bp.canonicalPins(pins)).digest('hex');
const clone = (x) => JSON.parse(JSON.stringify(x));
const codes = (pins, mcu) => bp.validatePins(pins, mcu).errors.map((e) => e.code);

describe('shared catalog', () => {
  test('the SHARED section is text-identical in the backend and the frontend', () => {
    assert.equal(shared(src('../src/lib/hardwareCatalog.ts')), shared(src('../../backend/src/services/hardwareCatalog.ts')));
  });

  test('10 MCUs × 10 4G modules', () => {
    assert.equal(cat.MCU_IDS.length, 10);
    assert.equal(cat.MODEM_IDS.length, 10);
    assert.deepEqual([...cat.MCU_IDS], ['ESP32', 'ESP32-S3', 'ESP32-C3', 'ESP8266', 'ATmega328P', 'ATmega2560', 'STM32F103C8', 'STM32F407', 'RP2040', 'RA4M1']);
    assert.deepEqual([...cat.MODEM_IDS], ['EC200U-CN', 'EC200A', 'EC25', 'EG25-G', 'SIM7600G-H', 'SIM7600E-H', 'A7670E', 'A7672S', 'L610', 'NL668']);
    assert.deepEqual(cat.MCU_IDS.map((id) => cat.MCU_CATALOG[id].family),
      ['esp32', 'esp32', 'esp32', 'esp8266', 'avr', 'avr', 'stm32', 'stm32', 'rp2040', 'renesas']);
    assert.deepEqual(cat.MCU_IDS.filter((id) => !cat.MCU_CATALOG[id].hasWifiMac), ['ATmega328P', 'ATmega2560', 'STM32F103C8', 'STM32F407', 'RP2040', 'RA4M1']);
    assert.equal(cat.DEFAULT_MCU, 'ESP32');
    assert.equal(cat.DEFAULT_MODEM, 'EC200U-CN');
    assert.equal(cat.mcuSpec('nope').id, 'ESP32', 'unknown → backward-compatible default');
  });
});

describe('MCU-aware pin validation', () => {
  test('ESP32 is still the default and the v1.0 template is valid', () => {
    assert.deepEqual(bp.validatePins(bp.TEMPLATE_PINS), { errors: [], warnings: [] });
    assert.ok(codes(bp.TEMPLATE_PINS, 'ATmega328P').includes('GPIO_INVALID'), 'GPIO 32 does not exist on the Uno');
  });

  test('ATmega328P: reference map valid with the backend hash; D0/D1, PWM, ADC, pull-down and range rules', () => {
    const t = bp.AVR_TEMPLATE_PINS;
    assert.deepEqual(bp.validatePins(t, 'ATmega328P'), { errors: [], warnings: [] });
    assert.equal(hash(t), AVR_HASH);
    const mut = (fn) => { const p = clone(t); fn(p); return codes(p, 'ATmega328P'); };
    assert.ok(mut((p) => { p.di[0].gpio = 0; }).includes('GPIO_SERIAL_RESERVED'));
    assert.ok(mut((p) => { p.modem.rxGpio = 1; }).includes('GPIO_SERIAL_RESERVED'));
    assert.ok(mut((p) => { p.do[0].gpio = 20; }).includes('GPIO_INVALID'));
    assert.ok(mut((p) => { p.ao[1].gpio = 12; }).includes('AO_REQUIRES_PWM'));
    assert.ok(mut((p) => { p.ai[1].gpio = 9; }).includes('AI_REQUIRES_ADC'));
    assert.ok(mut((p) => { p.di[1] = { channel: 'DI2', gpio: 3, pulldown: true }; }).includes('NO_INTERNAL_PULL'));
    const by = bp.issuesByField(bp.validatePins((() => { const p = clone(t); p.do[3].gpio = 0; return p; })(), 'ATmega328P').errors);
    assert.match(by['do.3.gpio'][0].message, /^D0 is the hardware Serial/);
  });

  test('pins can be typed as names', () => {
    assert.equal(cat.parsePin('ATmega328P', 'A0'), 14);
    assert.equal(cat.parsePin('ATmega328P', 'd7'), 7);
    assert.equal(cat.parsePin('STM32F407', 'PA4'), 4);
    assert.ok(Number.isNaN(cat.parsePin('ESP32', 'D7')), 'Dn names are Arduino-board names only');
    assert.equal(cat.pinLabel('RP2040', 26), 'GP26');
  });

  test('profile parsing keeps the MCU / module and falls back to ESP32 + EC200U-CN', () => {
    const base = { id: 'a', code: 'C', pinoutHash: AVR_HASH, pins: bp.AVR_TEMPLATE_PINS };
    const avr = bp.pickProfile({ ...base, mcu: 'ATmega328P', modem: 'EG25-G' });
    assert.deepEqual([avr.mcu, avr.modem, avr.hasWifiMac], ['ATmega328P', 'EG25-G', false]);
    const legacy = bp.pickProfile(base);
    assert.deepEqual([legacy.mcu, legacy.modem, legacy.hasWifiMac], ['ESP32', 'EC200U-CN', true]);
    assert.equal(bp.pickProfile({ ...base, mcu: '<script>' }).mcu, 'ESP32');
  });
});

describe('config.h hardware macros', () => {
  const esp = { code: 'SPACEIOT_4G_IO', hardwareRevision: 'v1.0', name: 'Prototype', pinoutHash: 'b'.repeat(64), pins: bp.TEMPLATE_PINS };
  const avr = { code: 'SPACEIOT_4G_IO_AVR', hardwareRevision: 'v1.0', name: 'AVR', pinoutHash: AVR_HASH, pins: bp.AVR_TEMPLATE_PINS, mcu: 'ATmega328P', modem: 'EC200U-CN' };

  test('ESP32 + EC200U-CN (also when the profile has no mcu / modem): numbers, 115200 baud, NVS', () => {
    for (const profile of [esp, { ...esp, mcu: 'ESP32', modem: 'EC200U-CN' }]) {
      const h = bp.generateConfigH({ profile, mode: 'zero-touch' });
      assert.match(h, /^\/\/ SpaceIoT 4G I\/O controller — ESP32 \+ EC200U-CN — config\.h/);
      assert.match(h, /#define SPACEIOT_MCU_ESP32\s+1\b/);
      assert.match(h, /#define SPACEIOT_MODEM_EC200U_CN\s+1\b/);
      assert.match(h, /#define SPACEIOT_MODEM_FAMILY_QUECTEL\s+1\b/);
      assert.match(h, /#define PIN_AO1\s+25\s+\/\/ DAC/);
      assert.match(h, /#define MODEM_BAUD\s+115200/);
      assert.match(h, /reads its IMEI, MAC and ICCID/);
      assert.match(h, /in NVS \(Preferences\)/);
      assert.equal((h.match(/#define SPACEIOT_MCU_/g) ?? []).length, 1);
      assert.equal((h.match(/#define SPACEIOT_MODEM_[A-Z0-9_]+\s+1/g) ?? []).length, 2, 'one module + one family');
    }
  });

  test('ATmega328P + EC200U-CN: SPACEIOT_MCU_ATMEGA328P, A0/A1 names, SoftwareSerial baud, EEPROM, IMEI + ICCID', () => {
    const h = bp.generateConfigH({ profile: avr, mode: 'zero-touch' });
    assert.match(h, /#define SPACEIOT_MCU_ATMEGA328P\s+1\s+\/\/ .*no Wi-Fi MAC: identity IMEI \+ ICCID/);
    assert.match(h, /#define SPACEIOT_MODEM_EC200U_CN\s+1\b/);
    assert.match(h, /#define PIN_AI1\s+A0\b/);
    assert.match(h, /#define PIN_AI2\s+A1\b/);
    assert.match(h, /#define PIN_AO1\s+9\s+\/\/ PWM/);
    assert.match(h, /#define MODEM_RX_PIN\s+7\s+\/\/ ATmega328P RX <- EC200U-CN TX/);
    assert.match(h, /#define MODEM_PWRKEY_PIN\s+A2\b/);
    assert.match(h, /#define MODEM_BAUD\s+9600/);
    assert.match(h, /reads its IMEI and ICCID/);
    assert.match(h, /in EEPROM/);
    assert.match(h, new RegExp(`#define BOARD_PINOUT_HASH\\s+"${AVR_HASH}"`));
  });

  test('every catalog pair emits exactly its own two macros; every module has a real driver', () => {
    for (const mcu of cat.MCU_IDS) for (const modem of cat.MODEM_IDS) {
      const h = bp.generateConfigH({ profile: { ...avr, mcu, modem }, mode: 'manual' });
      assert.match(h, new RegExp(`#define ${cat.catalogMacro('MCU', mcu)}\\s+1\\b`), `${mcu}`);
      assert.match(h, new RegExp(`#define ${cat.catalogMacro('MODEM', modem)}\\s+1\\b`), `${modem}`);
      assert.match(h, new RegExp(`#define SPACEIOT_MODEM_FAMILY_${cat.MODEM_CATALOG[modem].family.toUpperCase()}\\s+1\\b`));
    }
    const sim = bp.generateConfigH({ profile: { ...avr, modem: 'SIM7600G-H' }, mode: 'manual' });
    assert.match(sim, /#define SPACEIOT_MODEM_SIM7600G_H\s+1\s+\/\/ SIMCom SIM7600G-H$/m);
    assert.ok(cat.MODEM_IDS.every((id) => cat.MODEM_CATALOG[id].driver === 'supported'));
    assert.match(sim, /#define SPACEIOT_MODEM_FAMILY_SIMCOM\s+1/);
    const stm = bp.generateConfigH({ profile: { ...avr, mcu: 'STM32F103C8', pins: { ...avr.pins, modem: { rxGpio: 10, txGpio: 9 } } }, mode: 'manual' });
    assert.match(stm, /#define MODEM_RX_PIN\s+PA10\b/);
  });

  test('sketch target: ESP32 + EC200U-CN keeps the production sketch, other pairs use the library examples', () => {
    assert.deepEqual(bp.firmwareTarget('ESP32', 'EC200U-CN'), { dir: bp.FIRMWARE_SKETCH_DIR, file: bp.FIRMWARE_SKETCH_FILE, library: false });
    assert.deepEqual(bp.firmwareTarget(undefined, undefined), { dir: bp.FIRMWARE_SKETCH_DIR, file: bp.FIRMWARE_SKETCH_FILE, library: false });
    assert.deepEqual(bp.firmwareTarget('ESP32', 'EC25'), { dir: 'firmware/libraries/SpaceIoT/examples/ESP32_4G_SCADA', file: 'ESP32_4G_SCADA.ino', library: true });
    assert.deepEqual(bp.firmwareTarget('ATmega328P', 'EC200U-CN'), { dir: 'firmware/libraries/SpaceIoT/examples/ATmega328P_4G_SCADA', file: 'ATmega328P_4G_SCADA.ino', library: true });
    for (const mcu of cat.MCU_IDS) for (const modem of cat.MODEM_IDS) {
      const t = bp.firmwareTarget(mcu, modem);
      assert.ok(existsSync(new URL(`../../${t.dir}/${t.file}`, import.meta.url)), `${t.dir}/${t.file} exists`);
    }
  });
});

describe('Register Controller selectors', () => {
  const p = (id, mcu, modem, extra = {}) => ({ id, code: id, hardwareRevision: 'v1.0', name: id, mcu, modem, hasWifiMac: cat.mcuSpec(mcu).hasWifiMac, status: 'active', isDefault: false, pinoutHash: 'a'.repeat(64), pins: bp.TEMPLATE_PINS, ...extra });
  const list = [p('esp', 'ESP32', 'EC200U-CN', { isDefault: true }), p('avr', 'ATmega328P', 'EC200U-CN'), p('avr25', 'ATmega328P', 'EC25'), p('old', 'ATmega328P', 'EC25', { status: 'archived' })];

  test('MCU / module selectors narrow the profile list and pick a matching profile', () => {
    assert.deepEqual(bp.profilesForHardware(list, '', '').map((x) => x.id), ['esp', 'avr', 'avr25']);
    assert.deepEqual(bp.profilesForHardware(list, 'ATmega328P', '').map((x) => x.id), ['avr', 'avr25']);
    assert.deepEqual(bp.profilesForHardware(list, 'ATmega328P', 'EC25', 'old').map((x) => x.id), ['avr25', 'old'], 'current link kept');
    assert.equal(bp.pickProfileForHardware(list, 'ATmega328P', '', 'esp'), 'avr');
    assert.equal(bp.pickProfileForHardware(list, 'ATmega328P', '', 'avr25'), 'avr25', 'still matches → kept');
    assert.equal(bp.pickProfileForHardware(list, '', '', 'avr'), 'avr');
    assert.equal(bp.pickProfileForHardware(list, 'RP2040', '', 'esp'), '', 'no RP2040 profile yet');
  });

  test('MAC / ICCID wording follows the MCU', () => {
    const esp = bp.identityFieldsFor('ESP32', 'Optional — auto-locked on first boot');
    assert.equal(esp.macLabel, 'ESP32 MAC address');
    assert.match(esp.macHint, /bootstrap must report the same MAC/);
    assert.equal(bp.identityFieldsFor('', 'x').macLabel, 'ESP32 MAC address');
    const avr = bp.identityFieldsFor('ATmega328P', 'Optional — auto-locked on first boot');
    assert.equal(avr.macLabel, 'MAC address (ATmega328P has no Wi-Fi MAC)');
    assert.match(avr.macHint, /IMEI \+ ICCID/);
    assert.match(avr.iccidHint, /IMEI \+ ICCID identify this board/);
  });
});

describe('UI wiring', () => {
  test('Board Pinout Library: separate MCU (10) and 4G module (10) selectors, MCU-aware validation, saved with the profile', () => {
    const lib = src('../src/components/fleet/BoardProfileLibrary.tsx');
    assert.match(lib, /<select aria-label="MCU"[\s\S]*?MCU_IDS\.map/);
    assert.match(lib, /<select aria-label="4G module"[\s\S]*?MODEM_IDS\.map/);
    assert.match(lib, /validatePins\(pins, mcu\)/);
    assert.match(lib, /createBoardProfileApi\(\{[^}]*mcu, modem,/);
    assert.match(lib, /cloneBoardProfileApi\(src!\.id, \{ hardwareRevision: [^\n]*mcu, modem, pins \}\)/);
    assert.match(lib, /\.\.\.\(inUse \? \{\} : \{ mcu, modem, pins \}\)/, 'locked while controllers use the revision');
    assert.match(lib, /parsePin\(mcu, e\.target\.value\)/);
  });

  test('config.h card and Register modal show the MCU and 4G module', () => {
    const card = src('../src/components/fleet/ConfigHCard.tsx');
    assert.match(card, /<select aria-label="MCU" value=\{mcu\.id\} disabled/);
    assert.match(card, /<select aria-label="4G module" value=\{modem\.id\} disabled/);
    assert.match(card, /\{mcu\.id\} \+ \{modem\.id\} 4G — Sketch Configuration/);
    const modal = src('../src/components/controllers/RegisterControllerModal.tsx');
    assert.match(modal, /onChange=\{changeHardware\('mcu'\)\}[\s\S]*?MCU_IDS\.map/);
    assert.match(modal, /onChange=\{changeHardware\('modem'\)\}[\s\S]*?MODEM_IDS\.map/);
    assert.match(modal, /profilesForHardware\(profiles, mcuFilter, modemFilter, values\.boardProfileId\)/);
  });
});

describe('SpaceIoT Arduino library', () => {
  const lib = (rel) => src(`../../firmware/libraries/SpaceIoT/${rel}`);

  test('compile-time driver selection covers every catalog MCU and module macro', () => {
    const modemH = lib('src/SpaceIoTConfig.h');
    for (const id of cat.MODEM_IDS) assert.match(modemH, new RegExp(`defined\\(${cat.catalogMacro('MODEM', id)}\\)`), id);
    for (const id of cat.MCU_IDS) assert.match(modemH, new RegExp(`defined\\(${cat.catalogMacro('MCU', id)}\\)`), id);
    assert.match(lib('library.properties'), /^name=SpaceIoT$/m);
  });

  test('zero heap: no String / std::string / STL / malloc / new in the library sources', () => {
    for (const f of ['src/SpaceIoT.h', 'src/SpaceIoT.cpp', 'src/SpaceIoTModem.h', 'src/AtTransport.h', 'src/AtTransport.cpp', 'src/StorageAdapter.h',
      'src/drivers/QuectelDriver.h', 'src/drivers/QuectelDriver.cpp', 'src/drivers/ModemCommon.h', 'src/drivers/ModemCommon.cpp',
      'src/drivers/SimComDriver.h', 'src/drivers/SimComDriver.cpp', 'src/drivers/FibocomDriver.h', 'src/drivers/FibocomDriver.cpp',
      'src/drivers/NeowayDriver.h', 'src/drivers/NeowayDriver.cpp']) {
      const code = lib(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.doesNotMatch(code, /\bString\b|std::|#include <(string|vector|map|memory)>|\bmalloc\(|\bnew\s+[A-Za-z_]/, f);
    }
  });
});

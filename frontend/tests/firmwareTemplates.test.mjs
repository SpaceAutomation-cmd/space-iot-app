// Firmware files for any MCU + 4G module (lib/firmwareTemplates.ts) and the compact Register modal.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';

const cat = await import('../src/lib/hardwareCatalog.ts');
const bp = await import('../src/lib/boardProfiles.ts');
const ft = await import('../src/lib/firmwareTemplates.ts');
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const nodeSha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const ESP32_HASH = '5d4564064bd056788ff18dbda326465205b467c0f47e901d108afb6504c70106';
const AVR_HASH = '0916c883cf4952fe3040ef04b610713d69b7a9fa3d981691d42e4597ea5c3a12';
const HARDWARE_SERIAL_MCUS = ['ESP32', 'ESP32-S3', 'ESP32-C3', 'ATmega2560', 'STM32F103C8', 'STM32F407', 'RP2040', 'RA4M1'];
const SOFTWARE_SERIAL_MCUS = ['ATmega328P', 'ESP8266'];
const balanced = (text) => {
  let depth = 0;
  for (const ch of text.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')) {
    if (ch === '{') depth++;
    if (ch === '}' && --depth < 0) return false;
  }
  return depth === 0;
};

describe('default pinout per MCU', () => {
  test('sha256Hex matches node:crypto (padding edges, UTF-8)', () => {
    for (const s of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(63), 'x'.repeat(64), 'x'.repeat(1000), 'é€😀'.repeat(50)]) {
      assert.equal(ft.sha256Hex(s), nodeSha(s), `length ${s.length}`);
    }
  });

  test('every MCU has a default map; the hash is the server hash of its canonical pins', () => {
    assert.deepEqual(Object.keys(ft.DEFAULT_PINS).sort(), [...cat.MCU_IDS].sort());
    for (const mcu of cat.MCU_IDS) {
      const p = ft.synthesizeDefaultProfile(mcu, 'EC200A');
      assert.equal(p.pinoutHash, nodeSha(bp.canonicalPins(p.pins)), mcu);
      assert.equal(p.synthetic, true);
      assert.equal(p.id, '', 'never a saved profile id');
      assert.equal(p.name, `Default ${mcu} pinout (no custom PCB profile)`);
      assert.match(p.code, bp.PROFILE_CODE_PATTERN, `${p.code} can be saved as a board profile`);
      assert.match(p.hardwareRevision, bp.HW_REVISION_PATTERN);
      assert.equal(p.hasWifiMac, cat.MCU_CATALOG[mcu].hasWifiMac);
    }
    // The ESP32 and ATmega328P defaults are the reference boards (unchanged hashes).
    assert.equal(ft.synthesizeDefaultProfile('ESP32', 'EC25').pinoutHash, ESP32_HASH);
    assert.equal(ft.synthesizeDefaultProfile('ATmega328P', 'EC25').pinoutHash, AVR_HASH);
  });

  test('default maps pass the MCU pin rules (the ESP8266 gets a smaller 2 DI / 2 DO / 1 AI mix)', () => {
    for (const mcu of cat.MCU_IDS) {
      const p = ft.synthesizeDefaultProfile(mcu, 'EC200U-CN');
      const v = bp.validatePins(p.pins, mcu);
      assert.deepEqual(p.errors, v.errors, mcu);
      assert.deepEqual(v.errors, [], `${mcu}: ${v.errors.map((e) => `${e.path} ${e.code}`).join(', ')}`);
      if (mcu === 'ESP8266') assert.deepEqual(bp.ioCountsOfPins(p.pins), { di: 2, do: 2, ai: 1, ao: 0 });
    }
    // Synthesizing never shares state with the template.
    const a = ft.synthesizeDefaultProfile('RP2040', 'EC25');
    a.pins.do[0].gpio = 99;
    assert.equal(ft.DEFAULT_PINS.RP2040.do[0].gpio, 6);
  });

  test('resolveFirmwareProfile: the saved profile wins; otherwise the default for MCU + module', () => {
    const saved = { ...ft.synthesizeDefaultProfile('ESP32', 'EC200U-CN'), id: 'p1', code: 'SPACEIOT_4G_IO', synthetic: undefined, errors: undefined };
    const r = ft.resolveFirmwareProfile(saved, 'ESP32-S3', 'EC200A');
    assert.equal(r.code, 'SPACEIOT_4G_IO');
    assert.equal(r.synthetic, false);
    const d = ft.resolveFirmwareProfile(null, '', '');
    assert.equal(d.mcu, 'ESP32');
    assert.equal(d.modem, 'EC200U-CN');
    assert.equal(ft.defaultProfileCode('STM32F103C8', 'SIM7600G-H'), 'SPACEIOT_DEF_STM32F103C8_SIM7600G_H');
  });
});

describe('ESP32-S3 + Quectel EC200A without a saved board profile', () => {
  const profile = ft.resolveFirmwareProfile(null, 'ESP32-S3', 'EC200A');
  const configH = bp.generateConfigH({ profile, mode: 'zero-touch', bootstrapHost: 'api.example.com', controllerLabel: 'Pump · PH-1' });
  const ino = ft.generateSketch({ profile, controllerId: 'PH-ALPHA-01', controllerLabel: 'Pump · PH-1' });

  test('config.h is complete', () => {
    assert.equal(profile.synthetic, true);
    assert.equal(profile.name, 'Default ESP32-S3 pinout (no custom PCB profile)');
    assert.match(configH, /^#define SPACEIOT_MCU_ESP32_S3\s+1\b/m);
    assert.match(configH, /^#define SPACEIOT_MODEM_EC200A\s+1\b/m);
    assert.match(configH, /^#define SPACEIOT_MODEM_FAMILY_QUECTEL\s+1$/m);
    assert.match(configH, /^#define BOARD_PROFILE_CODE\s+"SPACEIOT_DEF_ESP32_S3_EC200A"$/m);
    assert.match(configH, new RegExp(`^#define BOARD_PINOUT_HASH\\s+"${profile.pinoutHash}"`, 'm'));
    assert.match(configH, /^#define MODEM_RX_PIN\s+17\b/m);
    assert.match(configH, /^#define PROVISIONING_TOKEN\s+"REPLACE_WITH_PROVISIONING_TOKEN"/m);
    assert.match(configH, /^#define CELL_APN\s+"www"/m);
  });

  test('the .ino is an ESP32 HardwareSerial sketch for the SpaceIoT library', () => {
    assert.equal(ft.sketchFilename('PH-ALPHA-01'), 'PH_ALPHA_01.ino');
    assert.match(ino, /^#include <SpaceIoT\.h>$/m);
    assert.match(ino, /^#include "config\.h"$/m);
    assert.match(ino, /^#if !defined\(SPACEIOT_MCU_ESP32_S3\) \|\| !defined\(SPACEIOT_MODEM_EC200A\)$/m);
    assert.match(ino, /^HardwareSerial modemPort\(1\);/m);
    assert.match(ino, /modemPort\.begin\(MODEM_BAUD, SERIAL_8N1, MODEM_RX_PIN, MODEM_TX_PIN\);/);
    assert.match(ino, /esp_read_mac\(m, ESP_MAC_WIFI_STA\);/);
    assert.match(ino, /settings\.macAddress = macText;/);
    assert.doesNotMatch(ino, /SoftwareSerial/);
    assert.doesNotMatch(ino, /stub/i);
    assert.match(ino, /void setup\(\) \{\n {2}board\.begin\(\);/, 'outputs safe first');
    assert.ok(balanced(ino));
  });
});

describe('ATmega328P + SIMCom SIM7600G-H', () => {
  const profile = ft.resolveFirmwareProfile(null, 'ATmega328P', 'SIM7600G-H');
  const configH = bp.generateConfigH({ profile, mode: 'manual' });
  const ino = ft.generateSketch({ profile, controllerId: 'AVR-7' });

  test('AVR SoftwareSerial sketch + config.h with the real SIMCom driver', () => {
    assert.match(configH, /^#define SPACEIOT_MCU_ATMEGA328P\s+1\b.*no Wi-Fi MAC/m);
    assert.match(configH, /^#define SPACEIOT_MODEM_SIM7600G_H\s+1\s+\/\/ SIMCom SIM7600G-H$/m);
    assert.doesNotMatch(configH, /planned|UNSUPPORTED/);
    assert.match(configH, /^#define SPACEIOT_MODEM_FAMILY_SIMCOM\s+1$/m);
    assert.match(configH, /^#define MODEM_BAUD\s+9600$/m);
    assert.match(configH, /^#define CTRL_ID\s+"c4g-REPLACE0000000000"/m);
    assert.match(configH, /^#define PIN_AI1\s+A0$/m);
    assert.match(ino, /^#include <SoftwareSerial\.h>$/m);
    assert.match(ino, /^SoftwareSerial modemPort\(MODEM_RX_PIN, MODEM_TX_PIN\);/m);
    assert.match(ino, /AT\+IPR=/, 'moves a 115200 modem to MODEM_BAUD');
    assert.match(ino, /settings\.macAddress = nullptr;/);
    assert.doesNotMatch(ino, /esp_read_mac|HardwareSerial/);
    assert.match(ino, /^SpaceIoTSelectedModem modem\(at\); {2}\/\/ SpaceIoT SIMCom driver$/m);
    assert.doesNotMatch(ino, /stub|UNSUPPORTED|NOTE \(/);
    assert.match(ino, /Board: arduino:avr:uno/);
    assert.ok(balanced(ino));
  });

  test('MAC is optional (hidden) for the ATmega328P', () => {
    assert.equal(profile.hasWifiMac, false);
    const ids = bp.identityFieldsFor('ATmega328P', 'Optional — auto-locked on first boot');
    assert.match(ids.macLabel, /has no Wi-Fi MAC/);
    assert.match(ids.macHint, /^Leave empty/);
    const modal = src('../src/components/controllers/RegisterControllerModal.tsx');
    assert.match(modal, /const showMac = MCU_CATALOG\[hwMcu\]\.hasWifiMac \|\| !!values\.macAddress\.trim\(\);/);
    assert.match(modal, /\{showMac\s*\? field\('macAddress', identity\.macLabel, \{ hint: identity\.macHint \}\)\s*: <p[^>]*data-testid="mac-not-needed"/);
  });
});

describe('all 10 MCUs × 10 4G modules', () => {
  test('config.h + .ino for every pair, both provisioning modes', () => {
    let pairs = 0;
    for (const mcu of cat.MCU_IDS) for (const modem of cat.MODEM_IDS) {
      const profile = ft.resolveFirmwareProfile(null, mcu, modem);
      const mcuMacro = cat.catalogMacro('MCU', mcu);
      const modemMacro = cat.catalogMacro('MODEM', modem);
      const family = cat.MODEM_CATALOG[modem].family.toUpperCase();
      for (const mode of ['zero-touch', 'manual']) {
        const h = bp.generateConfigH({ profile, mode });
        const tag = `${mcu} + ${modem} (${mode})`;
        assert.match(h, new RegExp(`^#define ${mcuMacro}\\s+1\\b`, 'm'), tag);
        assert.match(h, new RegExp(`^#define ${modemMacro}\\s+1\\b`, 'm'), tag);
        assert.match(h, new RegExp(`^#define SPACEIOT_MODEM_FAMILY_${family}\\s+1$`, 'm'), tag);
        // Last pin of each configured type (the ESP8266 default is 2 DI / 2 DO / 1 AI / 0 AO).
        const io = bp.ioCountsOfPins(profile.pins);
        const lastPins = ['di', 'do', 'ai', 'ao'].filter((k) => io[k] > 0).map((k) => `PIN_${k.toUpperCase()}${io[k]}`);
        for (const k of ['di', 'do', 'ai', 'ao']) assert.match(h, new RegExp(`^#define SPACEIOT_${k.toUpperCase()}_COUNT\\s+${io[k]}\\b`, 'm'), `${tag} ${k} count`);
        for (const name of [...lastPins, 'MODEM_RX_PIN', 'MODEM_TX_PIN', 'MODEM_BAUD', 'CELL_APN', 'MQTT_HOST']) assert.match(h, new RegExp(`^#define ${name}\\s`, 'm'), `${tag} ${name}`);
        assert.match(h, mode === 'manual' ? /^#define CTRL_ID\s/m : /^#define PROVISIONING_TOKEN\s/m, tag);
      }
      const ino = ft.generateSketch({ profile, controllerId: `${mcu}-${modem}` });
      assert.match(ino, /^#include <SpaceIoT\.h>$/m);
      assert.match(ino, new RegExp(`^#if !defined\\(${mcuMacro}\\) \\|\\| !defined\\(${modemMacro}\\)$`, 'm'));
      if (SOFTWARE_SERIAL_MCUS.includes(mcu)) assert.match(ino, /^SoftwareSerial modemPort\(/m, mcu);
      else {
        assert.ok(HARDWARE_SERIAL_MCUS.includes(mcu));
        assert.doesNotMatch(ino, /SoftwareSerial/, mcu);
        assert.match(ino, /^(HardwareSerial modemPort\(|#define modemPort Serial[123]\b)/m, mcu);
      }
      assert.equal(/settings\.macAddress = macText;/.test(ino), cat.MCU_CATALOG[mcu].hasWifiMac, `${mcu} MAC`);
      assert.doesNotMatch(ino, /stub|UNSUPPORTED/, `${modem}: every module has a real driver`);
      for (const note of cat.MODEM_CATALOG[modem].notes) assert.ok(ino.includes(`NOTE (${modem}): ${note}`), `${modem} note`);
      assert.ok(balanced(ino), `${mcu} + ${modem} braces`);
      assert.ok(/^[\x00-\x7f]*$/.test(ino), 'ASCII-only sketch');
      pairs++;
    }
    assert.equal(pairs, 100);
  });

  test('hardware UART choice follows the MCU and the map', () => {
    const port = (mcu) => ft.modemPortFor(mcu, ft.DEFAULT_PINS[mcu]);
    assert.match(port('ATmega2560').decl[0], /^#define modemPort Serial1\b/);
    const mega2 = { ...ft.DEFAULT_PINS.ATmega2560, modem: { rxGpio: 17, txGpio: 16 } };
    assert.match(ft.modemPortFor('ATmega2560', mega2).decl[0], /^#define modemPort Serial2\b/);
    assert.match(port('STM32F103C8').decl[0], /^HardwareSerial modemPort\(MODEM_RX_PIN, MODEM_TX_PIN\);\s+\/\/ USART1/);
    assert.deepEqual(port('RP2040').begin, ['  modemPort.setRX(MODEM_RX_PIN);', '  modemPort.setTX(MODEM_TX_PIN);', '  modemPort.begin(MODEM_BAUD);']);
    assert.match(port('RA4M1').decl[0], /^#define modemPort Serial1\b/);
    assert.match(ft.generateSketch({ profile: ft.synthesizeDefaultProfile('ESP8266', 'EC25') }), /WiFi\.macAddress\(m\);/);
  });

  test('sketch names are Arduino-safe', () => {
    assert.equal(ft.sketchName('PH-ALPHA-01'), 'PH_ALPHA_01');
    assert.equal(ft.sketchName('  '), 'spaceiot_controller');
    assert.equal(ft.sketchName('__x'), 'x');
    assert.equal(ft.sketchName(null), 'spaceiot_controller');
    assert.deepEqual(ft.sketchDownload('A-1', 'x'), { filename: 'A_1.ino', type: 'text/x-arduino', text: 'x' });
  });
});

describe('compact Register modal', () => {
  const modal = src('../src/components/controllers/RegisterControllerModal.tsx');
  const panel = src('../src/components/fleet/FirmwareFilesPanel.tsx');
  const card = src('../src/components/fleet/ConfigHCard.tsx');

  test('essentials always visible; everything else in a collapsed Advanced section with a summary pill', () => {
    const essentials = modal.slice(modal.indexOf('data-testid="register-essentials"'), modal.indexOf('Preview Firmware'));
    for (const f of ["field('name'", "field('assetId'", "field('imei'", "field('siteName'", "changeHardware('mcu')", "changeHardware('modem')"]) assert.ok(essentials.includes(f), f);
    assert.match(modal, /const \[advancedOpen, setAdvancedOpen\] = useState\(false\)/);
    assert.match(modal, /hidden=\{!advancedOpen\}/);
    const advanced = modal.slice(modal.indexOf('hidden={!advancedOpen}'));
    for (const f of ["field('model'", "field('communicationType'", "field('projectId'", "field('latitude'", "field('boardProfileId'", "field('simIccid'", "field('apn'", 'aria-label="Provisioning mode"', "field('simNumber'", "field('firmwareVersion'", "field('installationNotes'"]) assert.ok(advanced.includes(f), f);
    assert.match(modal, /Board: \{boardSummary\} · Mode: \{cfgMode === 'zero-touch' \? 'Zero-touch' : 'Manual'\}/);
    assert.match(modal, /`Default \$\{hwMcu\} pinout`/);
    // Errors outside the essentials open the section.
    assert.match(modal, /some\(\(k\) => !ESSENTIAL_FIELDS\.includes\(k\)\)\) setAdvancedOpen\(true\)/);
  });

  test('MCU / 4G module selectors appear once; the config.h card hides its own', () => {
    assert.equal(modal.match(/changeHardware\('mcu'\)/g).length, 1);
    assert.equal(modal.match(/changeHardware\('modem'\)/g).length, 1);
    assert.doesNotMatch(modal, /<ConfigHCard /);
    assert.match(panel, /<ConfigHCard compact hideHardware sketch=\{name\} input=\{input\} \/>/);
    assert.match(card, /\{!hideHardware && <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" data-testid="config-h-hardware">/);
  });

  test('firmware preview is collapsed; after registering the modal shows the firmware files step', () => {
    assert.match(modal, /const \[previewOpen, setPreviewOpen\] = useState\(false\)/);
    assert.match(modal, /\{previewOpen && \(\s*<div id=\{`\$\{titleId\}-firmware`\}/);
    assert.match(modal, /resolveFirmwareProfile\(selectedProfile, hwMcu, hwModem, requestedIo\)/, 'no hidden card when no profile matches');
    assert.match(modal, /Controller Registered — Firmware Files Ready/);
    assert.match(modal, /setRegistered\(\{\s*message: armed/);
    assert.match(modal, /if \(isEdit\) \{ onSaved\(`Controller "\$\{values\.name\.trim\(\)\}" updated\.`\); return; \}/);
    assert.match(modal, /onClick=\{\(\) => onSaved\(registered\.message\)\}[^>]*>\s*Done/);
    assert.match(modal, /const close = \(\) => \{ if \(registered\) onSaved\(registered\.message\); else onClose\(\); \}/);
    // The registration payload and auto-arm path are unchanged.
    assert.match(modal, /registerControllerApi\(withAutoArm\(payload, role, autoArm\)\)/);
    assert.match(modal, /const basePayload = buildRegistrationPayload\(values, initial\)/);
  });

  test('the firmware panel has config.h and <controller>.ino tabs with Copy / Download', () => {
    assert.match(panel, /\[\['config', 'config\.h'\], \['ino', sketchFilename\(controllerId\)\]\]/);
    assert.match(panel, /role="tab"/);
    assert.match(panel, /navigator\.clipboard\.writeText\(text\)/);
    assert.match(panel, /saveTextFile\(sketchDownload\(controllerId, text\)\)/);
    assert.match(panel, /Download \.ino/);
    assert.match(panel, /data-testid="driver-badge">SpaceIoT \{modem\.vendor\} driver</);
    assert.doesNotMatch(panel, /stub|planned/i);
    assert.match(panel, /data-testid="default-pinout-badge"/);
  });
});

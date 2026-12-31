// Fleet commissioning frontend: pin validation (mirror of the backend), canonical pinout hash
// (same as the backend), config.h generation for zero-touch and manual modes (incl. pinoutHash),
// the code-card tokenizer, CSV parsing / mapping / chunking / merging, provisioning helpers and
// role gating of the UI.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';
// boardProfiles.ts imports ./hardwareCatalog (extensionless), so it loads through the resolve hook.
const {
  validatePins, canonicalPins, TEMPLATE_PINS, generateConfigH, hasPlaceholders, tokenizeConfigLine, issuesByField, cString, shortHash, pickProfile,
} = await import('../src/lib/boardProfiles.ts');
import { parseCsv, mapCsv, chunk, mergeResults, templateCsv, errorsCsv, BULK_COLUMNS, headerKey } from '../src/lib/csvImport.ts';
import { effectiveStatus, armedMinutesLeft, normalizeMac, normalizeIccid, canManageProvisioning, PROVISIONING_ROLES } from '../src/lib/provisioning.ts';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** Pinned in backend/src/__tests__/fleetCommissioning.test.ts too: both canonical forms must agree. */
const V1_HASH = '5d4564064bd056788ff18dbda326465205b467c0f47e901d108afb6504c70106';
const pins = () => JSON.parse(JSON.stringify(TEMPLATE_PINS));
const profile = { code: 'SPACEIOT_4G_IO', hardwareRevision: 'v1.0', name: 'Prototype', pinoutHash: V1_HASH, pins: TEMPLATE_PINS };

describe('pin validation (mirrors the backend)', () => {
  test('the template (firmware v1.0 map) is valid and hashes like the backend', () => {
    assert.deepEqual(validatePins(TEMPLATE_PINS), { errors: [], warnings: [] });
    assert.equal(crypto.createHash('sha256').update(canonicalPins(TEMPLATE_PINS)).digest('hex'), V1_HASH);
  });

  test('flash pins, input-only outputs, duplicates, DAC, pulls and counts are flagged', () => {
    const codes = (mut) => { const p = pins(); mut(p); return validatePins(p).errors.map((e) => e.code); };
    assert.ok(codes((p) => { p.do[0].gpio = 9; }).includes('GPIO_FLASH_RESERVED'));
    assert.ok(codes((p) => { p.do[0].gpio = 36; }).includes('GPIO_INPUT_ONLY'));
    assert.ok(codes((p) => { p.ao[1].gpio = 34; }).includes('GPIO_INPUT_ONLY'));
    assert.ok(codes((p) => { p.ai[0].gpio = 18; }).includes('GPIO_DUPLICATE'));
    assert.ok(codes((p) => { p.ao[0].gpio = 27; }).includes('AO_REQUIRES_DAC'));
    assert.ok(codes((p) => { p.di[3].pulldown = true; }).includes('NO_INTERNAL_PULL'));
    assert.ok(!codes((p) => { p.do.pop(); }).includes('CHANNEL_COUNT'), '0..N channels per type');
    assert.ok(codes((p) => { p.ao.push({ channel: 'AO3', gpio: 26 }); }).includes('CHANNEL_COUNT'));
    assert.ok(codes((p) => { p.di[0].gpio = Number.NaN; }).includes('GPIO_INVALID'));
    const strap = pins(); strap.do[0].gpio = 2;
    assert.equal(validatePins(strap).warnings[0].code, 'GPIO_STRAPPING');
  });

  test('issues are mapped to their input for highlighting', () => {
    const p = pins(); p.do[1].gpio = 7;
    const by = issuesByField(validatePins(p).errors);
    assert.equal(by['do.1.gpio'][0].code, 'GPIO_FLASH_RESERVED');
    p.di[2].pullup = true;
    assert.equal(issuesByField(validatePins(p).errors)['di.2.gpio'][0].code, 'NO_INTERNAL_PULL');
  });

  test('API profiles are parsed defensively', () => {
    assert.equal(pickProfile({ id: 'x' }), null);
    assert.equal(pickProfile({ id: 'a', code: 'C', pinoutHash: V1_HASH, pins: TEMPLATE_PINS, status: 'weird' }).status, 'active');
    assert.equal(shortHash(V1_HASH), '5d4564064bd0');
  });
});

describe('config.h generation', () => {
  test('board identity, pinout hash and every pin are embedded', () => {
    const h = generateConfigH({ profile, mode: 'zero-touch' });
    assert.match(h, /#define BOARD_PROFILE_CODE\s+"SPACEIOT_4G_IO"/);
    assert.match(h, /#define BOARD_HW_REV\s+"v1\.0"/);
    assert.match(h, new RegExp(`#define BOARD_PINOUT_HASH\\s+"${V1_HASH}"`));
    for (const [name, gpio] of [['PIN_DI1', 32], ['PIN_DI4', 39], ['PIN_DO1', 18], ['PIN_DO4', 22], ['PIN_AI2', 35], ['PIN_AO1', 25], ['MODEM_RX_PIN', 16], ['MODEM_TX_PIN', 17]]) {
      assert.match(h, new RegExp(`#define ${name}\\s+${gpio}\\b`), name);
    }
    assert.match(h, /#define DI_PULL_INIT\s+\{DI_PULL_DOWN, DI_PULL_DOWN, DI_PULL_NONE, DI_PULL_NONE\}/);
    assert.match(h, /#define DO_PINS_INIT\s+\{PIN_DO1, PIN_DO2, PIN_DO3, PIN_DO4\}/);
    assert.match(h, /#define MODEM_PWRKEY_PIN\s+-1/);
    assert.match(h, /#pragma once/);
  });

  test('zero-touch batch mode: token + bootstrap endpoint, no per-device credentials', () => {
    const placeholder = generateConfigH({ profile, mode: 'zero-touch' });
    assert.match(placeholder, /#define PROVISIONING_MODE\s+PROVISIONING_ZERO_TOUCH/);
    assert.match(placeholder, /#define PROVISIONING_TOKEN\s+"REPLACE_WITH_PROVISIONING_TOKEN"/);
    assert.ok(hasPlaceholders(placeholder));
    const token = `spt_${'a'.repeat(43)}`;
    const filled = generateConfigH({ profile, mode: 'zero-touch', provisioningToken: token, bootstrapHost: 'api.example.com', mqttHost: 'mqtt.example.com', mqttPort: 8883, apn: 'iot.example' });
    assert.match(filled, new RegExp(`#define PROVISIONING_TOKEN\\s+"${token}"`));
    assert.match(filled, /#define BOOTSTRAP_HOST\s+"api\.example\.com"/);
    assert.match(filled, /#define BOOTSTRAP_PATH\s+"\/api\/controllers\/bootstrap"/);
    assert.match(filled, /#define CELL_APN\s+"iot\.example"/);
    assert.ok(!/CTRL_MQTT_PASSWORD/.test(filled), 'no per-device password in a batch file');
    assert.ok(!hasPlaceholders(filled));
  });

  test('output fail-safe: 300 s by default, 0 (hold) only when chosen (F-01)', () => {
    const value = (extra) => Number(/#define FAILSAFE_AFTER_S\s+(\d+)/.exec(generateConfigH({ profile, mode: 'zero-touch', ...extra }))?.[1]);
    assert.equal(value({}), 300);
    for (const bad of [null, undefined, NaN, -1, 1.5, 1e9]) assert.equal(value({ failsafeAfterS: bad }), 300, String(bad));
    assert.equal(value({ failsafeAfterS: 600 }), 600);
    assert.equal(value({ failsafeAfterS: 0 }), 0);
  });

  test('single-device manual mode: CTRL_ID + one-time password; C strings are escaped', () => {
    const h = generateConfigH({ profile, mode: 'manual', ctrlId: 'c4g-0011223344556677', mqttPassword: 'abc_DEF-123', mqttHost: 'mqtt.example.com' });
    assert.match(h, /#define PROVISIONING_MODE\s+PROVISIONING_MANUAL/);
    assert.match(h, /#define CTRL_ID\s+"c4g-0011223344556677"/);
    assert.match(h, /#define CTRL_MQTT_PASSWORD\s+"abc_DEF-123"/);
    assert.ok(!/PROVISIONING_TOKEN/.test(h));
    assert.equal(cString('a"b\\c\nd€'), 'a\\"b\\\\cd');
    // A name with a newline must not escape its comment line and inject a #define.
    const evil = generateConfigH({ profile: { ...profile, name: 'x\n#define CTRL_ID "evil"' }, mode: 'manual', controllerLabel: 'Pump\r\n#define MQTT_HOST "evil"' });
    assert.ok(!evil.split('\n').some((l) => /^#define (CTRL_ID|MQTT_HOST)\s+"evil"/.test(l)), 'no injected #define');
  });

  test('the code card tokenizer highlights directives, macros, strings, numbers and comments', () => {
    const t = tokenizeConfigLine('#define PIN_DO1               18   // relay');
    assert.deepEqual(t.filter((x) => x.kind !== 'plain').map((x) => x.kind), ['directive', 'macro', 'number', 'comment']);
    assert.deepEqual(tokenizeConfigLine('#define BOARD_HW_REV "v1.0"').map((x) => x.kind), ['directive', 'plain', 'macro', 'plain', 'string']);
    assert.equal(tokenizeConfigLine('#define X 1').map((x) => x.text).join(''), '#define X 1', 'lossless');
  });
});

describe('CSV import helpers', () => {
  test('RFC 4180: quotes, escaped quotes, embedded newlines, CRLF, BOM, blank lines', () => {
    const t = parseCsv('﻿a,b,c\r\n"x, y","he said ""hi""","line1\nline2"\r\n\r\n1,2,3\n');
    assert.deepEqual(t, [['a', 'b', 'c'], ['x, y', 'he said "hi"', 'line1\nline2'], ['1', '2', '3']]);
    assert.deepEqual(parseCsv('a,b\n1,"unterminated'), [['a', 'b'], ['1', 'unterminated']]);
  });

  test('headers map case-insensitively with aliases; missing / unknown / duplicate columns are reported', () => {
    assert.equal(headerKey('MAC Address'), 'macAddress');
    assert.equal(headerKey('iccid'), 'simIccid');
    assert.equal(headerKey('hw_rev'), 'hardwareRevision');
    const m = mapCsv(parseCsv('Controller ID,Name,IMEI,MAC,colour\nPH-1, Pump ,490154203237518,,red\n'));
    assert.deepEqual(m.rows, [{ controllerId: 'PH-1', name: 'Pump', imei: '490154203237518' }], 'trimmed; empty cells omitted');
    assert.deepEqual(m.unknownColumns, ['colour']);
    assert.deepEqual(m.lines, [2]);
    assert.deepEqual(mapCsv(parseCsv('name,imei\nx,1\n')).missingColumns, ['controllerId']);
    assert.deepEqual(mapCsv(parseCsv('imei,IMEI,name,controllerId\n')).duplicateColumns, ['imei']);
  });

  test('chunking into ≤ 1000-row batches and merging results back to file lines', () => {
    assert.deepEqual(chunk(Array.from({ length: 2500 }, (_, i) => i)).map((c) => c.length), [1000, 1000, 500]);
    const lines = Array.from({ length: 1500 }, (_, i) => i + 2);
    const s = mergeResults([
      { offset: 0, rows: [{ row: 1, controllerId: 'A', status: 'created', errors: [] }] },
      { offset: 1000, rows: [{ row: 5, controllerId: 'B', status: 'error', errors: ['imei: bad'] }] },
    ], lines);
    assert.deepEqual(s.rows.map((r) => r.line), [2, 1006]);
    assert.deepEqual([s.total, s.valid, s.invalid, s.created], [2, 1, 1, 1]);
    assert.match(errorsCsv(s), /^line,controllerId,errors\r\n1006,B,imei: bad\r\n$/);
    assert.match(errorsCsv({ ...s, rows: [{ ...s.rows[1], controllerId: '=HYPERLINK()' }] }), /"'=HYPERLINK\(\)"/, 'formula guard');
  });

  test('the template has exactly the backend columns', () => {
    const backend = src('../../backend/src/controllers/provisioningController.ts');
    const m = backend.match(/export const BULK_COLUMNS = \[([^\]]+)\]/);
    assert.ok(m);
    const cols = m[1].split(',').map((x) => x.trim().replace(/'/g, '')).filter(Boolean);
    assert.deepEqual([...BULK_COLUMNS], cols);
    assert.deepEqual(parseCsv(templateCsv())[0], cols);
  });
});

describe('provisioning helpers and role gating', () => {
  test('status, arming window and identifiers', () => {
    assert.equal(effectiveStatus({ credentialsIssuedAt: '2026-01-01T00:00:00Z' }), 'PROVISIONED');
    assert.equal(effectiveStatus({ provisioningStatus: 'REPROVISION_ARMED' }), 'REPROVISION_ARMED');
    assert.equal(effectiveStatus({}), 'UNPROVISIONED');
    const now = Date.parse('2026-12-06T10:00:00Z');
    assert.equal(armedMinutesLeft('ARMED', '2026-12-06T10:29:30Z', now), 30);
    assert.equal(armedMinutesLeft('ARMED', '2026-12-06T09:00:00Z', now), 0);
    assert.equal(armedMinutesLeft('PROVISIONED', '2026-12-06T11:00:00Z', now), 0);
    assert.equal(normalizeMac('a4cf12345678'), 'A4:CF:12:34:56:78');
    assert.equal(normalizeMac('ff:ff:ff:ff:ff:ff'), null);
    assert.equal(normalizeIccid('8991101234567890123F'), '8991101234567890123');
  });

  test('provisioning roles mirror the backend and gate the UI', () => {
    const backend = src('../../backend/src/middleware/authorize.ts');
    const m = backend.match(/export const ENGINEERING_ROLES: readonly UserRole\[\] = \[([^\]]+)\]/);
    assert.ok(m);
    assert.deepEqual([...PROVISIONING_ROLES].sort(), m[1].split(',').map((x) => x.trim().replace(/'/g, '')).filter(Boolean).sort());
    for (const r of ['engineer', 'admin', 'super_admin']) assert.equal(canManageProvisioning(r), true);
    for (const r of ['supervisor', 'operator', 'viewer', null]) assert.equal(canManageProvisioning(r), false);
    const page = src('../src/app/scada/controllers/page.tsx');
    assert.match(page, /const canProvision = canManageProvisioning\(role\)/);
    assert.match(page, /\{bulkOpen && canUseProvisioning && \(/, 'bulk CSV import also needs the Fleet Provisioning module');
    assert.match(page, /\{resetTarget && canProvision && \(/);
    const prov = src('../src/app/scada/provisioning/page.tsx');
    assert.match(prov, /\{canManage && \(\s*<button[^>]*role="tab"/, 'tokens tab only for engineering roles');
  });

  test('secrets are masked on screen; Copy / Download carry the real file', () => {
    const card = src('../src/components/fleet/ConfigHCard.tsx');
    assert.match(card, /mqttPassword: mask\(input\.mqttPassword\), provisioningToken: mask\(input\.provisioningToken\)/);
    assert.match(card, /navigator\.clipboard\.writeText\(full\)/);
    assert.match(card, /Download config\.h/);
    const creds = src('../src/components/controllers/CredentialsDialog.tsx');
    assert.match(creds, /mode: 'manual', ctrlId: result\.credentials\.username, mqttPassword: result\.credentials\.password/);
  });
});

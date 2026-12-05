// Unit tests for frontend/src/lib/controllerRegistry.ts (D3.1 registration helpers).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  canManageControllers, canDeleteControllers, isValidImei, ASSET_ID_PATTERN, normalizeAssetId, formatIoSummary, matchesAnyField,
  validateRegistrationForm, buildRegistrationPayload, EMPTY_REGISTRATION_FORM, describeCredentials, maskSecret, listIdentity,
} from '../src/lib/controllerRegistry.ts';

const VALID_IMEI = '490154203237518'; // Luhn-valid example IMEI
const valid = {
  ...EMPTY_REGISTRATION_FORM,
  name: 'Pump House Alpha', assetId: 'ph-alpha-01', model: 'io-4di4do-2ai2ao', communicationType: '4G',
  imei: VALID_IMEI, project: 'Alpha Project', siteName: 'Village A',
};

describe('roles and identifiers', () => {
  test('control roles may manage; operator and viewer may not', () => {
    for (const r of ['super_admin', 'admin', 'engineer', 'supervisor', 'ews', 'ows']) assert.equal(canManageControllers(r), true, r);
    for (const r of ['operator', 'viewer', '', null, undefined]) assert.equal(canManageControllers(r), false, String(r));
  });

  test('only admin and super_admin may delete controllers', () => {
    for (const r of ['super_admin', 'admin']) assert.equal(canDeleteControllers(r), true, r);
    for (const r of ['engineer', 'supervisor', 'ews', 'ows', 'operator', 'viewer', '', null, undefined]) assert.equal(canDeleteControllers(r), false, String(r));
  });

  test('IMEI requires 15 digits and a valid Luhn check digit', () => {
    assert.equal(isValidImei(VALID_IMEI), true);
    assert.equal(isValidImei('490154203237517'), false);
    assert.equal(isValidImei('49015420323751'), false);
    assert.equal(isValidImei('4901542032375AB'), false);
  });

  test('asset ID: normalized upper-case; letters, digits, - and _ only', () => {
    assert.equal(normalizeAssetId('  ph-alpha_01 '), 'PH-ALPHA_01');
    for (const ok of ['PH-ALPHA-01', 'PUMP-001', 'DHI_001', 'A1']) assert.match(ok, ASSET_ID_PATTERN);
    for (const bad of ['P', '-PH', 'PH 01', 'PH/01', 'PH#1', 'X'.repeat(41)]) assert.doesNotMatch(normalizeAssetId(bad), ASSET_ID_PATTERN);
  });

  test('IO summary comes from the catalogue entry', () => {
    assert.equal(formatIoSummary({ di: 4, do: 4, ai: 2, ao: 2 }), '4 DI · 4 DO · 2 AI · 2 AO');
    assert.equal(formatIoSummary(undefined), null);
  });

  test('registry search matches any field, case-insensitively', () => {
    assert.equal(matchesAnyField('alpha', ['Pump', 'PH-ALPHA-01', null]), true);
    assert.equal(matchesAnyField('village b', ['x', 'Village B']), true);
    assert.equal(matchesAnyField('zzz', ['x', undefined]), false);
    assert.equal(matchesAnyField('  ', ['x']), true);
  });
});

describe('form validation', () => {
  test('a complete form has no errors', () => {
    assert.deepEqual(validateRegistrationForm(valid), {});
  });

  test('each required field is reported when empty', () => {
    for (const f of ['name', 'assetId', 'model', 'communicationType', 'imei', 'siteName']) {
      assert.ok(validateRegistrationForm({ ...valid, [f]: '  ' })[f], f);
    }
  });

  test('project is optional: an empty project is valid; other required fields still fail', () => {
    assert.deepEqual(validateRegistrationForm({ ...valid, project: '' }), {});
    const errs = validateRegistrationForm({ ...valid, project: '', name: '', imei: '' });
    assert.equal(errs.project, undefined);
    assert.ok(errs.name && errs.imei);
    assert.ok(validateRegistrationForm({ ...valid, project: 'x'.repeat(81) }).project, 'length limit still applies');
  });

  test('payload: create omits a blank project; edit sends "" (clear) only when it changed', () => {
    const created = buildRegistrationPayload({ ...valid, project: '' });
    assert.equal('project' in created, false);
    assert.equal(buildRegistrationPayload(valid).project, valid.project);
    assert.equal(buildRegistrationPayload({ ...valid, project: '' }, valid).project, '', 'cleared on edit');
    assert.equal('project' in buildRegistrationPayload({ ...valid, name: 'Renamed' }, valid), false, 'unchanged project not sent');
  });

  test('format, range and pairing rules', () => {
    assert.ok(validateRegistrationForm({ ...valid, assetId: 'PH 01' }).assetId);
    assert.ok(validateRegistrationForm({ ...valid, imei: '123456789012345' }).imei);
    assert.ok(validateRegistrationForm({ ...valid, communicationType: 'LoRa' }).communicationType);
    assert.ok(validateRegistrationForm({ ...valid, simNumber: 'abc' }).simNumber);
    assert.ok(validateRegistrationForm({ ...valid, latitude: '95', longitude: '10' }).latitude);
    assert.ok(validateRegistrationForm({ ...valid, latitude: '18.5' }).longitude, 'both or neither');
    assert.deepEqual(validateRegistrationForm({ ...valid, latitude: '18.5', longitude: '73.8', simNumber: '+91 98765 43210' }), {});
  });
});

describe('payload', () => {
  test('create: non-empty fields only, asset ID normalized, numeric coordinates, model included', () => {
    const p = buildRegistrationPayload({ ...valid, latitude: '18.5', longitude: '73.8' });
    assert.equal(p.assetId, 'PH-ALPHA-01');
    assert.equal(p.model, 'io-4di4do-2ai2ao');
    assert.equal(p.latitude, 18.5);
    assert.equal(p.longitude, 73.8);
    assert.equal('simNumber' in p, false);
    assert.equal('io' in p, false, 'IO counts are never sent');
  });

  test('edit: only changed fields; cleared optional → empty string; cleared location → null; no model', () => {
    const initial = { ...valid, assetId: 'PH-ALPHA-01', simNumber: '9876543210', latitude: '18.5', longitude: '73.8' };
    assert.deepEqual(buildRegistrationPayload({ ...initial }, initial), {});
    const p = buildRegistrationPayload({ ...initial, siteName: 'Village B', simNumber: '', latitude: '', longitude: '', assetId: 'ph-alpha-01' }, initial);
    assert.deepEqual(p, { siteName: 'Village B', simNumber: '', latitude: null, longitude: null });
  });
});

describe('credentials (D3.2)', () => {
  test('status comes from public timestamps only; rotation takes precedence', () => {
    assert.deepEqual(describeCredentials(undefined, undefined), { issued: false, label: 'Not issued' });
    assert.equal(describeCredentials('2026-11-28T10:00:00Z').issued, true);
    assert.match(describeCredentials('2026-11-28T10:00:00Z').label, /^Issued /);
    assert.match(describeCredentials('2026-11-28T10:00:00Z', '2026-11-29T10:00:00Z').label, /^Rotated /);
  });

  test('masked rendering never contains any character of the secret', () => {
    const secret = 'Zx9-QwErTy_12345678901234567890abcdefgh';
    const masked = maskSecret(secret);
    assert.match(masked, /^•+$/);
    assert.ok(masked.length >= 8 && masked.length <= 24);
    assert.equal(maskSecret('ab').length, 8, 'length is not leaked for short values');
  });
});

describe('D1 list identity', () => {
  test('registered controller: Controller ID is the asset ID; MQTT identity kept separately', () => {
    assert.deepEqual(listIdentity('PH-ALPHA-01', 'c4g-0123456789abcdef'), { primary: 'PH-ALPHA-01', mqttIdentity: 'c4g-0123456789abcdef' });
  });

  test('legacy / unregistered controller: unchanged (MQTT identity shown, nothing extra)', () => {
    for (const asset of [null, undefined, '', '   ']) {
      assert.deepEqual(listIdentity(asset, 'c4g-0123456789abcdef'), { primary: 'c4g-0123456789abcdef', mqttIdentity: null });
    }
  });

  test('search still finds a registered controller by asset ID, MQTT identity or name', () => {
    const fields = ['Pump House Alpha', 'PH-ALPHA-01', 'c4g-0123456789abcdef'];
    for (const q of ['ph-alpha', 'c4g-0123', 'pump house']) assert.equal(matchesAnyField(q, fields), true, q);
    assert.equal(matchesAnyField('ph-alpha', ['Legacy', null, 'c4g-0123456789abcdef']), false);
  });
});

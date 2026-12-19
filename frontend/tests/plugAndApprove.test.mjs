// Plug & Approve frontend: pending-inbox helpers (parsing, sorting, relative time, board badge,
// approve blockers, approve form defaults / locks / validation / payload), the exact config.h
// download name + save hint, auto-arm defaults for quick register and bulk CSV, and the wiring of
// the inbox into the Controllers / Provisioning pages (role-gated, same endpoints and socket
// events as the backend).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  pickPending, sortPending, relativeTime, badgeText, boardBadge, approveBlocker, approveDefaults, scopeLocks,
  validateApproveForm, buildApprovePayload, buildRejectPayload, derivedControllerId, scopeText, shortTokenLabel,
  APPROVED_HINT, PENDING_POLL_MS, APPROVE_ARM_DEFAULT_MINUTES, APPROVE_ARM_MAX_MINUTES,
} from '../src/lib/pendingInbox.ts';
import './helpers/tsResolve.mjs';
// boardProfiles.ts imports ./hardwareCatalog (extensionless), so it loads through the resolve hook.
const {
  CONFIG_H_FILENAME, CONFIG_H_SAVE_HINT, FIRMWARE_SKETCH_DIR, FIRMWARE_SKETCH_FILE, configHDownload, generateConfigH, TEMPLATE_PINS,
} = await import('../src/lib/boardProfiles.ts');
import { AUTO_ARM_DEFAULT_MINUTES, AUTO_ARM_LABEL, TOFU_IDENTITY_HINT, ARM_MAX_MINUTES, withAutoArm } from '../src/lib/provisioning.ts';
import { templateCsv, parseCsv, mapCsv, BULK_COLUMNS, BULK_ARM_DEFAULT_MINUTES, BULK_ARM_HELP } from '../src/lib/csvImport.ts';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const oid = (n) => n.toString(16).padStart(24, '0');

const rawEntry = (over = {}) => ({
  id: oid(1), status: 'PENDING', imei: '490154203237518', macAddress: 'A4:CF:12:34:56:78', simIccid: '89911012345678901234',
  macAlreadyRegistered: false,
  board: { code: 'SPACEIOT_4G_IO', hardwareRevision: 'v1.0', pinoutHash: 'a'.repeat(64), valid: true, issue: null, profileId: oid(9), profileName: 'Prototype', expectedPinoutHash: 'a'.repeat(64) },
  firmwareVersion: '3.0.0', firstSeenAt: '2026-12-07T09:00:00.000Z', lastSeenAt: '2026-12-07T09:58:00.000Z', attemptCount: 3, lastIp: '10.0.0.1',
  token: { id: oid(5), name: 'Batch A', tokenPrefix: 'spt_ab12', state: 'active' },
  scope: { projectId: oid(2), plantId: null, siteId: null, names: { project: 'Alpha', plant: null, site: null } },
  decidedAt: null, rejectReason: null, approvedDeviceId: null,
  ...over,
});

describe('pending inbox helpers', () => {
  test('pickPending keeps the API shape and drops malformed entries', () => {
    const p = pickPending(rawEntry());
    assert.equal(p.imei, '490154203237518');
    assert.equal(p.board.valid, true);
    assert.equal(p.board.issue, null);
    assert.equal(p.token.state, 'active');
    assert.equal(p.scope.names.project, 'Alpha');
    assert.equal(p.attemptCount, 3);
    assert.equal(pickPending(null), null);
    assert.equal(pickPending({ ...rawEntry(), imei: '12345' }), null, 'IMEI must be 15 digits');
    assert.equal(pickPending({ ...rawEntry(), id: 7 }), null);
    // valid=true with an issue is never shown as valid; valid=false without an issue is "unknown".
    assert.equal(pickPending(rawEntry({ board: { ...rawEntry().board, issue: 'PINOUT_MISMATCH' } })).board.valid, false);
    const bad = pickPending(rawEntry({ board: { ...rawEntry().board, valid: false, issue: null } }));
    assert.equal(bad.board.valid, false);
    assert.equal(bad.board.issue, 'PROFILE_UNKNOWN');
    assert.equal(pickPending(rawEntry({ token: {} })).token.state, 'deleted');
  });

  test('sorting, relative time and badge text', () => {
    const a = pickPending(rawEntry({ id: oid(1), lastSeenAt: '2026-12-07T09:00:00Z' }));
    const b = pickPending(rawEntry({ id: oid(2), imei: '490154203237519', lastSeenAt: '2026-12-07T10:00:00Z' }));
    assert.deepEqual(sortPending([a, b]).map((x) => x.id), [oid(2), oid(1)]);
    const now = Date.parse('2026-12-07T10:00:00Z');
    assert.equal(relativeTime('2026-12-07T09:59:58Z', now), 'just now');
    assert.equal(relativeTime('2026-12-07T10:00:05Z', now), 'just now', 'small clock skew');
    assert.equal(relativeTime('2026-12-07T09:59:18Z', now), '42 s ago');
    assert.equal(relativeTime('2026-12-07T09:55:00Z', now), '5 min ago');
    assert.equal(relativeTime('2026-12-07T07:00:00Z', now), '3 h ago');
    assert.equal(relativeTime('2026-12-05T10:00:00Z', now), '2 d ago');
    assert.equal(relativeTime(null, now), '—');
    assert.equal(badgeText(0), null);
    assert.equal(badgeText(7), '7');
    assert.equal(badgeText(150), '99+');
    assert.equal(PENDING_POLL_MS, 30_000);
  });

  test('board badge: green when the pinout matches the library, red with a reason otherwise', () => {
    const ok = boardBadge(pickPending(rawEntry()).board);
    assert.equal(ok.ok, true);
    assert.equal(ok.label, 'SPACEIOT_4G_IO v1.0');
    for (const issue of ['PROFILE_UNKNOWN', 'PROFILE_ARCHIVED', 'PINOUT_MISMATCH']) {
      const b = boardBadge(pickPending(rawEntry({ board: { ...rawEntry().board, valid: false, issue } })).board);
      assert.equal(b.ok, false, issue);
      assert.ok(b.detail.length > 20, issue);
    }
    assert.match(boardBadge(pickPending(rawEntry({ board: { ...rawEntry().board, valid: false, issue: 'PINOUT_MISMATCH' } })).board).detail, /re-flash/i);
  });

  test('approve is blocked for bad pinouts, unusable tokens and MACs owned by another controller', () => {
    assert.equal(approveBlocker(pickPending(rawEntry())), null);
    assert.ok(approveBlocker(pickPending(rawEntry({ board: { ...rawEntry().board, valid: false, issue: 'PINOUT_MISMATCH' } }))));
    assert.match(approveBlocker(pickPending(rawEntry({ token: { ...rawEntry().token, state: 'revoked' } }))), /revoked/);
    assert.match(approveBlocker(pickPending(rawEntry({ macAlreadyRegistered: true }))), /another controller/);
    assert.match(approveBlocker(pickPending(rawEntry({ status: 'REJECTED' }))), /rejected/);
    assert.equal(shortTokenLabel(pickPending(rawEntry()).token), 'Batch A · spt_ab12…');
    assert.equal(scopeText(pickPending(rawEntry()).scope), 'Alpha');
  });

  test('approve form starts from the token scope and locks the scoped levels', () => {
    const p = pickPending(rawEntry({ scope: { projectId: oid(2), plantId: oid(3), siteId: null, names: { project: 'Alpha', plant: 'North', site: null } } }));
    const v = approveDefaults(p);
    assert.deepEqual(v, { name: '', controllerId: '', projectId: oid(2), plantId: oid(3), siteId: '', apn: '', armMinutes: 1440 });
    assert.deepEqual(scopeLocks(p), { project: true, plant: true, site: false });
    assert.deepEqual(scopeLocks(pickPending(rawEntry({ scope: { projectId: null, plantId: null, siteId: null, names: {} } }))), { project: false, plant: false, site: false });
    assert.equal(APPROVE_ARM_DEFAULT_MINUTES, 1440);
  });

  test('approve form validation and payload (exactly the backend schema keys)', () => {
    const base = approveDefaults(pickPending(rawEntry()));
    assert.ok(validateApproveForm(base).name, 'name is required');
    assert.deepEqual(validateApproveForm({ ...base, name: 'Pump House 1' }), {});
    assert.ok(validateApproveForm({ ...base, name: 'x', controllerId: '-bad id' }).controllerId);
    assert.ok(validateApproveForm({ ...base, name: 'x', apn: 'bad apn!' }).apn);
    assert.ok(validateApproveForm({ ...base, name: 'x', armMinutes: 0 }).armMinutes);
    assert.ok(validateApproveForm({ ...base, name: 'x', armMinutes: 1441 }).armMinutes);
    assert.ok(validateApproveForm({ ...base, name: 'x', projectId: '', plantId: oid(3) }).plantId);
    assert.ok(validateApproveForm({ ...base, name: 'x', projectId: 'nope' }).projectId);

    const payload = buildApprovePayload({ ...base, name: '  Pump House 1 ', controllerId: ' ph-alpha-01 ', apn: ' www ', plantId: '' });
    assert.deepEqual(payload, { name: 'Pump House 1', armMinutes: 1440, controllerId: 'PH-ALPHA-01', projectId: oid(2), apn: 'www' });
    assert.deepEqual(buildApprovePayload({ ...base, name: 'A', projectId: '' }), { name: 'A', armMinutes: 1440 });

    const backend = src('../../backend/src/controllers/pendingInboxController.ts');
    const schema = backend.match(/const approveSchema = z\.object\(\{([\s\S]*?)\}\)\.strict\(\)/);
    assert.ok(schema, 'backend approve schema found');
    const keys = [...schema[1].matchAll(/^\s{2}(\w+):/gm)].map((m) => m[1]).sort();
    assert.deepEqual(keys, ['apn', 'armMinutes', 'controllerId', 'name', 'plantId', 'projectId', 'siteId']);
    for (const k of Object.keys(payload)) assert.ok(keys.includes(k), `${k} is accepted by the strict schema`);
    assert.match(schema[1], /armMinutes: z\.number\(\)\.int\(\)\.min\(1\)\.max\(ARM_MAX_MIN\)/);
    assert.equal(APPROVE_ARM_MAX_MINUTES, ARM_MAX_MINUTES);

    assert.deepEqual(buildRejectPayload('  '), {});
    assert.deepEqual(buildRejectPayload(' wrong site '), { reason: 'wrong site' });
    assert.equal(buildRejectPayload('x'.repeat(400)).reason.length, 300);
  });

  test('derived Controller ID and approved message mirror the backend', () => {
    assert.equal(derivedControllerId('490154203237518'), '4G-490154203237518');
    assert.match(src('../../backend/src/services/provisioning.ts'), /export const derivedAssetId = \(imei: string\) => `4G-\$\{imei\}`/);
    assert.equal(APPROVED_HINT, 'Approved & armed — device will come online automatically within 60 seconds.');
  });
});

describe('config.h download', () => {
  const profile = { code: 'SPACEIOT_4G_IO', hardwareRevision: 'v1.0', name: 'Prototype', pinoutHash: 'b'.repeat(64), pins: TEMPLATE_PINS };

  test('is always named exactly config.h, as a C header, with the real contents', () => {
    assert.equal(CONFIG_H_FILENAME, 'config.h');
    const text = generateConfigH({ profile, mode: 'zero-touch', provisioningToken: 'spt_secret' });
    const file = configHDownload(text);
    assert.deepEqual(file, { filename: 'config.h', type: 'text/x-c', text });
    assert.match(file.text, /PROVISIONING_TOKEN\s+"spt_secret"/);
  });

  test('save hint points at the real sketch folder, and the sketch includes config.h', () => {
    assert.equal(CONFIG_H_SAVE_HINT, 'Save directly into firmware/spaceiot_4g_io_controller/config.h and open spaceiot_4g_io_controller.ino in Arduino IDE.');
    const sketch = src(`../../${FIRMWARE_SKETCH_DIR}/${FIRMWARE_SKETCH_FILE}`);
    assert.match(sketch, /#include\s+"config\.h"/);
  });

  test('the card has no per-file name and every caller downloads config.h', () => {
    const card = src('../src/components/fleet/ConfigHCard.tsx');
    assert.doesNotMatch(card, /filename\??:/, 'no filename prop');
    assert.match(card, /const file = configHDownload\(full\)/);
    assert.match(card, /a\.download = file\.filename/);
    // The folder follows the profile's MCU + 4G module (ESP32 + EC200U-CN → the production sketch),
    // or the generated starter sketch's folder when one is shown next to it.
    assert.match(card, /const target = sketch \? \{ dir: sketch, file: `\$\{sketch\}\.ino`, library: true \} : firmwareTarget\(mcu\.id, modem\.id, input\.profile\.pins\)/);
    assert.match(card, /Save directly into <code[^>]*>\{target\.dir\}\/\{CONFIG_H_FILENAME\}<\/code> and open\{' '\}/);
    assert.match(card, /<code[^>]*>\{target\.file\}<\/code> in Arduino IDE\./);
    // The Register modal shows config.h through FirmwareFilesPanel (config.h + .ino tabs).
    assert.match(src('../src/components/controllers/RegisterControllerModal.tsx'), /<FirmwareFilesPanel /);
    for (const caller of ['../src/components/fleet/FirmwareFilesPanel.tsx', '../src/components/controllers/CredentialsDialog.tsx', '../src/components/fleet/BoardProfileLibrary.tsx']) {
      const s = src(caller);
      assert.match(s, /<ConfigHCard /, caller);
      assert.doesNotMatch(s, /<ConfigHCard[^>]*filename=/, `${caller} must not rename config.h`);
    }
  });
});

describe('auto-arm defaults', () => {
  test('24 h default mirrors the backend', () => {
    assert.equal(AUTO_ARM_DEFAULT_MINUTES, 1440);
    assert.equal(AUTO_ARM_LABEL, 'Auto-arm for 24 hours');
    const backend = src('../../backend/src/services/provisioning.ts');
    assert.match(backend, /export const ARM_MAX_MIN = 24 \* 60;/);
    assert.match(backend, /export const AUTO_ARM_DEFAULT_MIN = ARM_MAX_MIN;/);
  });

  test('registration payload gets armMinutes only for engineering roles with auto-arm on', () => {
    const payload = { name: 'Pump', assetId: 'PH-1', imei: '490154203237518' };
    for (const role of ['engineer', 'admin', 'super_admin']) assert.deepEqual(withAutoArm(payload, role, true), { ...payload, armMinutes: 1440 }, role);
    assert.deepEqual(withAutoArm(payload, 'engineer', false), payload);
    for (const role of ['operator', 'supervisor', 'viewer', null]) assert.deepEqual(withAutoArm(payload, role, true), payload, String(role));
    assert.equal('armMinutes' in payload, false, 'input not mutated');
  });

  test('Register modal: auto-arm checked by default, MAC / ICCID optional and locked on first boot', () => {
    assert.equal(TOFU_IDENTITY_HINT, 'Optional — auto-locked on first boot');
    const modal = src('../src/components/controllers/RegisterControllerModal.tsx');
    assert.match(modal, /const \[autoArm, setAutoArm\] = useState\(true\)/);
    assert.match(modal, /const canArm = canManageProvisioning\(role\)/);
    assert.match(modal, /\{!isEdit && canArm && \(\s*<label[\s\S]*?type="checkbox" checked=\{autoArm\}/);
    assert.match(modal, /\{AUTO_ARM_LABEL\}/);
    assert.match(modal, /registerControllerApi\(withAutoArm\(payload, role, autoArm\)\)/);
    // Labels / hints follow the selected MCU (identityFieldsFor, tested in firmwareCatalog.test.mjs).
    assert.match(modal, /const identity = identityFieldsFor\(hwMcu, TOFU_IDENTITY_HINT\)/);
    assert.match(modal, /field\('macAddress', identity\.macLabel, \{ hint: identity\.macHint \}\)/);
    assert.match(modal, /field\('simIccid', 'SIM ICCID', \{ hint: identity\.iccidHint \}\)/);
    // The default active board profile is still preselected for new registrations.
    assert.match(modal, /list\.find\(\(x\) => x\.isDefault && x\.status === 'active'\)/);
    // The backend accepts armMinutes on registration (0–1440).
    assert.match(src('../../backend/src/controllers/controllerDeviceController.ts'), /armMinutes: z\.preprocess\([^\n]*?\.max\(ARM_MAX_MIN[,)]/);
  });

  test('bulk CSV: template example arms for 24 h; a blank cell is omitted so the backend default (24 h) applies', () => {
    assert.equal(BULK_ARM_DEFAULT_MINUTES, 1440);
    const [header, example] = parseCsv(templateCsv());
    assert.deepEqual(header, [...BULK_COLUMNS]);
    assert.equal(example[header.indexOf('armMinutes')], '1440');
    const mapped = mapCsv([['controllerId', 'name', 'imei', 'armMinutes'], ['PH-1', 'Pump', '490154203237518', ''], ['PH-2', 'Pump 2', '490154203237526', '0']]);
    assert.equal('armMinutes' in mapped.rows[0], false);
    assert.equal(mapped.rows[1].armMinutes, '0');
    assert.match(BULK_ARM_HELP, /blank = auto-armed for 24 h/);
    assert.match(BULK_ARM_HELP, /0 = not armed/);
    const backend = src('../../backend/src/controllers/provisioningController.ts');
    assert.match(backend, /const minutes = armRaw === '' \? AUTO_ARM_DEFAULT_MIN : armRaw === '0' \? 0 :/);
    assert.match(src('../src/components/fleet/BulkImportModal.tsx'), /\{BULK_ARM_HELP\}/);
  });
});

describe('inbox wiring', () => {
  test('endpoints match the backend routes', () => {
    const config = src('../src/lib/config.ts');
    assert.match(config, /CONTROLLER_PENDING: `\$\{API_BASE_URL\}\/api\/controllers\/pending`/);
    assert.match(config, /CONTROLLER_PENDING_APPROVE: \(id: string\) => `\$\{API_BASE_URL\}\/api\/controllers\/pending\/\$\{encodeURIComponent\(id\)\}\/approve`/);
    assert.match(config, /CONTROLLER_PENDING_REJECT: \(id: string\) => `\$\{API_BASE_URL\}\/api\/controllers\/pending\/\$\{encodeURIComponent\(id\)\}\/reject`/);
    const routes = src('../../backend/src/routes/controllerRoutes.ts');
    // The Fleet Provisioning module is checked first, then the engineering role.
    assert.match(routes, /router\.get\('\/pending', provisioningModule, requireEngineeringAccess/);
    assert.match(routes, /router\.post\('\/pending\/:id\/approve', provisioningModule, requireEngineeringAccess/);
    assert.match(routes, /router\.post\('\/pending\/:id\/reject', provisioningModule, requireEngineeringAccess/);
    assert.match(routes, /const provisioningModule = requireModule\('scada\.provisioning'\)/);
  });

  test('live updates use the backend room events and only refetch over REST', () => {
    const hook = src('../src/hooks/usePendingInbox.ts');
    const backendInbox = src('../../backend/src/services/provisioning.ts');
    const event = backendInbox.match(/PENDING_INBOX_EVENT = '([^']+)'/)[1];
    assert.equal(event, 'pendingControllersChanged');
    assert.match(hook, new RegExp(`socket\\.on\\('${event}', onChanged\\)`));
    assert.match(hook, /emit\('joinProvisioningInbox'/);
    assert.match(hook, /emit\('leaveProvisioningInbox'\)/);
    assert.match(src('../../backend/src/sockets/provisioningSocket.ts'), /socket\.on\('joinProvisioningInbox'/);
    const emits = [...hook.matchAll(/emit\('(\w+)'/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(emits)].sort(), ['joinProvisioningInbox', 'leaveProvisioningInbox']);
  });

  test('the inbox is only for engineering roles with the Fleet Provisioning module, on both pages', () => {
    const page = src('../src/app/scada/controllers/page.tsx');
    assert.match(page, /const canUseProvisioning = canProvision && canAccessModule\('scada\.provisioning'\)/);
    assert.match(page, /const pendingInbox = usePendingInbox\(canUseProvisioning\)/);
    assert.match(page, /\.filter\(\(\[key\]\) => key !== 'pending' \|\| canUseProvisioning\)/);
    assert.match(page, /const isPending = view === 'pending' && canUseProvisioning/);
    assert.match(page, /\{canUseProvisioning && pendingInbox\.count > 0 && !isPending && \(/);
    const prov = src('../src/app/scada/provisioning/page.tsx');
    assert.match(prov, /const moduleOn = canAccessModule\('scada\.provisioning'\)/);
    assert.match(prov, /const pendingInbox = usePendingInbox\(canManage && moduleOn\)/);
    assert.match(prov, /\{canManage && \(\s*<button type="button" role="tab" aria-selected=\{tab === 'pending'\}/);
  });

  test('approve dialog locks the reported identifiers and shows the approved message', () => {
    const ui = src('../src/components/fleet/PendingDevicesInbox.tsx');
    for (const label of ['IMEI', 'ESP32 MAC', 'SIM ICCID', 'Board profile']) assert.match(ui, new RegExp(`<Locked label="${label}"`));
    assert.doesNotMatch(ui, /<input[^>]*value=\{device\.(imei|macAddress|simIccid)\}/, 'identifiers are not editable');
    assert.match(ui, /<span>\{APPROVED_HINT\}<\/span>/);
    assert.match(ui, /disabled=\{locks\.project \|\|/);
    assert.match(ui, /approvePendingApi\(device\.id, buildApprovePayload\(values\)\)/);
  });
});

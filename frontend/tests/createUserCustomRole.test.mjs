// Admin Panel access control (audit P2-1, P2-3, P2-2):
//   - Create New User › step 2 offers "Custom role (screen access)" right below Assign Role; picking
//     one fills the page / module toggles with exactly what the API stores for a user who follows
//     that role (customRoleSelection = backend applyRoleMatrix over the base role's preset), and the
//     POST sends customRoleId;
//   - only View grants access in a stored role matrix (the base role decides writes); the Admin
//     Panel no longer edits role matrices, and existing custom roles keep working;
//   - the dashboard only loads the APIs whose pages the user has (the API now refuses the others).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fe from '../src/lib/modulePermissions.ts';
import * as be from '../../backend/src/models/modulePermissions.ts';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
// Create / Edit User live in components/admin/AdminUserForms.tsx; the page mounts them.
const admin = src('../src/components/admin/AdminUserForms.tsx');
const page = src('../src/app/admin/page.tsx');
const scada = (sel) => sel.subpages.filter((k) => k.startsWith('scada.')).sort();

/** What the API computes for POST /api/admin/users with a custom role (adminController createUser). */
const serverSelection = (role, matrix) => be.applyRoleMatrix(
  { role, permissions: [...(be.ROLE_DEFAULT_PAGES[role] ?? ['dashboard'])], subpagePermissions: be.defaultSubpagesForRole(role), subpagePermissionsExplicit: true },
  be.sanitizeRoleMatrix(matrix),
  'off',
);

const GROUND_ONLY = {
  dashboard: { view: true },
  'scada.controllers': { view: false },
  'scada.hierarchy': { view: false },
  'scada.provisioning': { view: false },
  'scada.ground_monitoring': { view: true },
  'reports.controllers': { view: false },
};
const MATRICES = {
  groundOnly: GROUND_ONLY,
  controllersAndReports: { scada: { view: true }, 'scada.controllers': { view: true, edit: true }, reports: { view: true }, 'reports.controllers': { view: true } },
  ticketsOnly: { tickets: { view: true, create: true, approve: true } },
  empty: {},
  junk: { 'scada.nope': { view: true }, dashboard: { view: 'yes' }, devices: [] },
};

/** Source of one top-level function, up to the next section marker. */
function functionSource(name, endMarker) {
  const start = admin.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  const end = admin.indexOf(endMarker, start);
  assert.ok(end > start, `${name} end`);
  return admin.slice(start, end);
}

describe('customRoleSelection: the toggles equal what the API stores', () => {
  test('Ground Monitoring only: exactly that SCADA module for any base role', () => {
    for (const role of ['ews', 'ows', 'supervisor', 'wua', 'survey']) {
      const sel = fe.customRoleSelection(role, GROUND_ONLY);
      assert.deepEqual(scada(sel), ['scada.ground_monitoring'], role);
      assert.ok(sel.pages.includes('scada'), `${role}: the module turns its page on`);
      assert.ok(sel.pages.includes('dashboard'), role);
    }
  });

  test('identical to the backend computation for every role × matrix', () => {
    for (const role of [...Object.keys(fe.ROLE_DEFAULT_PAGES), 'no_such_role']) {
      for (const [name, matrix] of Object.entries(MATRICES)) {
        assert.deepEqual(fe.customRoleSelection(role, matrix), serverSelection(role, matrix), `${role} / ${name}`);
      }
    }
  });

  test('the backend createUser uses the same applyRoleMatrix path as Edit User', () => {
    const controller = src('../../backend/src/controllers/adminController.ts');
    assert.match(controller, /const customRoleRef: unknown = req\.body\?\.customRoleId \?\? req\.body\?\.customRole;/);
    assert.match(controller, /applyRoleMatrix\(\s*\{ role, permissions: preset\.pages, subpagePermissions: preset\.subpages, subpagePermissionsExplicit: true, subpagePermissionsVersion: SUBPAGE_CATALOGUE_VERSION \},\s*roleMatrixFromStored\(customRoleDoc\.permissions\),\s*'off',\s*\)/);
    assert.match(controller, /customRole: customRoleDoc\?\.slug \?\? null,/);
    assert.match(controller, /code: 'CUSTOM_ROLE_NOT_FOUND'/);
    assert.match(controller, /followsCustomRole: !permissionsOverride/);
  });
});

describe('Create New User › step 2: custom role dropdown', () => {
  const modal = functionSource('CreateUserModal', '// ─── Edit User Drawer');

  test('the modal gets the custom (non-system) roles', () => {
    assert.match(modal, /customRoles: DynamicRole\[\];/);
    assert.match(page, /setCustomRoles\(\(\(d\.roles \?\? \[\]\) as DynamicRole\[\]\)\.filter\(r => !r\.isSystem\)\)/);
    const mount = page.slice(page.indexOf('<CreateUserModal'), page.indexOf('/>', page.indexOf('<CreateUserModal')));
    assert.match(mount, /customRoles=\{customRoles\}/);
  });

  test('"Custom role (screen access)" sits right below Assign Role, above the permission toggles', () => {
    const assign = modal.indexOf('Assign Role *');
    const custom = modal.indexOf('>Custom role (screen access)</label>');
    const grid = modal.indexOf('<CategorizedPermissionGrid');
    assert.ok(assign > 0 && custom > assign && grid > custom, `${assign} < ${custom} < ${grid}`);
    assert.match(modal, /<option value="">None: \{ROLE_LABELS\[form\.role\] \?\? form\.role\} defaults<\/option>/);
    assert.match(modal, /\{customRoles\.map\(r => \(\s*<option key=\{r\.slug\} value=\{r\.slug\}>\{r\.name\}<\/option>/);
    assert.match(modal, /onChange=\{e => handleCustomRoleChange\(e\.target\.value\)\}/);
  });

  test('picking a custom role (or changing the base role) fills the toggles from customRoleSelection', () => {
    assert.match(modal, /return custom \? customRoleSelection\(role, custom\.permissions\) : roleDefaultSelection\(role\);/);
    assert.match(modal, /const handleRoleChange = \(role: UserRole\) => applyAccess\(role, form\.customRole\);/);
    assert.match(modal, /const handleCustomRoleChange = \(slug: string\) => applyAccess\(form\.role, slug\);/);
    assert.match(modal, /permissions: access\.pages as PagePermission\[\],\s*subpagePermissions: access\.subpages,/);
    assert.match(modal, /editedByHand && \(/, 'hand edits are flagged as an override');
  });

  test('the POST sends customRoleId with the toggles', () => {
    assert.match(modal, /customRoleId: selectedCustomRole\?\._id \|\| undefined,/);
    assert.match(modal, /permissions: form\.permissions,\s*subpagePermissions: form\.subpagePermissions,/);
  });
});

describe('role matrix: only View grants access', () => {
  test('the Admin Panel no longer edits role matrices (no Roles tab, no role create / update / delete)', () => {
    for (const src of [page, admin]) {
      assert.doesNotMatch(src, /ROLE_DETAIL|toggleRoleMatrixCell|renderRolesTab|PERMISSION_ACTIONS/);
      assert.doesNotMatch(src, /apiFetch\(API_ENDPOINTS\.ROLES, \{[^}]*method/, 'roles are only read');
    }
    assert.match(page, /apiFetch\(API_ENDPOINTS\.ROLES, \{ headers: JSON_HEADERS \}\)/, 'custom role names are still loaded');
  });

  test('stored matrices keep their non-View values (sanitize keeps them; only View drives access)', () => {
    const matrix = fe.sanitizeRoleMatrix({ tickets: { view: false, create: true, approve: true } });
    assert.deepEqual(matrix.tickets, { view: false, create: true, approve: true });
    assert.ok(!fe.roleMatrixPages(matrix).includes('tickets'), 'create / approve alone open nothing');
  });
});

describe('dashboard loads only the APIs of pages the user has', () => {
  test('manifolds with SCADA, network devices with Devices + a protocol module, ESP32 and TTN with their modules', () => {
    const dash = src('../src/hooks/useCommandCenter.ts');
    assert.match(dash, /\.\.\.\(canScada \? \[mark\('manifolds'\)\(dispatch\(fetchManifolds\(\{ limit: MANIFOLD_LIMIT \}\)\)\)\] : \[\]\)/);
    assert.match(dash, /\.\.\.\(canNetwork \? \[mark\('network'\)\(dispatch\(fetchNetworkDevices\(\)\)\)\] : \[\]\)/);
    assert.match(dash, /\.\.\.\(canLegacy \? \[mark\('legacy'\)\(dispatch\(fetchDevices\(\)\)\)\] : \[\]\)/);
    assert.match(dash, /canDevices \? NETWORK_PROTOCOLS\.filter\(\(p\) => canAccessModule\(`devices\.\$\{p\}`\)\)\.join\(','\) : ''/);
    assert.match(dash, /const canLegacy = canAccessModule\('devices\.esp32'\);/);
    assert.match(dash, /const canTtn = canAccessModule\('devices\.lorawan'\);/);
    assert.match(dash, /if \(!canTtn\) return;/);
    assert.match(dash, /if \(!canTickets\) return;/);
  });
});

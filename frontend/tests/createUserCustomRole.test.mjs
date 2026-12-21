// Admin Panel access control (audit P2-1, P2-3, P2-2):
//   - Create New User › step 2 offers "Custom role (screen access)" right below Assign Role; picking
//     one fills the page / module toggles with exactly what the API stores for a user who follows
//     that role (customRoleSelection = backend applyRoleMatrix over the base role's preset), and the
//     POST sends customRoleId;
//   - the role matrix greys out Create / Edit / Delete / Approve (only View grants access; the base
//     role decides writes) while keeping the stored values;
//   - the dashboard only loads the APIs whose pages the user has (the API now refuses the others).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fe from '../src/lib/modulePermissions.ts';
import * as be from '../../backend/src/models/modulePermissions.ts';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const admin = src('../src/app/admin/page.tsx');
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
    const mount = admin.slice(admin.indexOf('<CreateUserModal'), admin.indexOf('/>', admin.indexOf('<CreateUserModal')));
    assert.match(mount, /customRoles=\{dynamicRoles\.filter\(r => !r\.isSystem\)\}/);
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
  test('Create / Edit / Delete / Approve are disabled and greyed, values kept', () => {
    assert.match(admin, /const ACCESS_ACTION: PermissionAction = 'view';/);
    assert.match(admin, /const referenceOnly = act\.id !== ACCESS_ACTION;/);
    assert.match(admin, /disabled=\{referenceOnly\}/);
    assert.match(admin, /onClick=\{referenceOnly \? undefined : \(\) => toggleRolePerm\(row\.id, act\.id\)\}/);
    assert.match(admin, /aria-checked=\{value === true\}/, 'a stored true still shows as checked');
    assert.match(admin, /cursor-not-allowed opacity-40/);
  });

  test('a note says View controls access and the base role decides writes', () => {
    assert.match(admin, /data-role-matrix-note/);
    assert.match(admin, /Only <strong className="text-foreground">View<\/strong> controls access/);
    assert.match(admin, /decided by their built-in base role \(Assign Role\)/);
  });

  test('role cards count and list the screens (View) only', () => {
    assert.match(admin, /const screenCount = ROLE_MATRIX_ROWS\.filter\(m => role\.permissions\[m\.id\]\?\.\[ACCESS_ACTION\] === true\)\.length;/);
    assert.doesNotMatch(admin, /permission\{permCount !== 1/);
  });

  test('stored matrices keep their non-View values (sanitize keeps them; only View drives access)', () => {
    const matrix = fe.sanitizeRoleMatrix({ tickets: { view: false, create: true, approve: true } });
    assert.deepEqual(matrix.tickets, { view: false, create: true, approve: true });
    assert.ok(!fe.roleMatrixPages(matrix).includes('tickets'), 'create / approve alone open nothing');
  });
});

describe('dashboard loads only the APIs of pages the user has', () => {
  test('manifolds with SCADA, network devices with Devices', () => {
    const dash = src('../src/app/dashboard/page.tsx');
    assert.match(dash, /\.\.\.\(canScada \? \[dispatch\(fetchManifolds\(\{ limit: MANIFOLD_LIMIT \}\)\)\] : \[\]\)/);
    assert.match(dash, /\.\.\.\(canDevices \? \[dispatch\(fetchNetworkDevices\(\)\)\] : \[\]\)/);
    assert.match(dash, /\}, \[dispatch, canScada, canDevices, canControllers, loadTickets\]\);/);
  });
});

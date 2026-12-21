// Custom roles and the role permission matrix: the five SCADA / report module rows are in the
// matrix catalogue (frontend, backend Role model and Admin Panel), the role → user resolution
// (applyRoleMatrix) behaves the same on both sides and drives the same checks useRole uses, the
// role form's cell rules, and the Admin Panel wiring (matrix rows, role list, custom role assignment).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fe from '../src/lib/modulePermissions.ts';
import * as be from '../../backend/src/models/modulePermissions.ts';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const NEW_MODULES = ['scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'scada.ground_monitoring', 'scada.ground_calibration', 'reports.controllers', 'reports.ground_monitoring'];
const TEAM = { adminAccessMode: 'super', systemMode: 'team' };

/** What useRole sees for a user the server applied a role to. */
const applied = (user, matrix, mode = 'off') => {
  const next = fe.applyRoleMatrix(user, fe.sanitizeRoleMatrix(matrix), mode);
  // As the backend stores it (roleController syncRoleFollowers): explicit, at today's catalogue version.
  return { ...user, permissions: next.pages, subpagePermissions: next.subpages, subpagePermissionsExplicit: true, subpagePermissionsVersion: fe.SUBPAGE_CATALOGUE_VERSION };
};

describe('role matrix catalogue', () => {
  test('the seven module rows, each with its Admin Panel label, under the SCADA / Reports rows', () => {
    assert.deepEqual([...fe.ROLE_MATRIX_SUBPAGES], NEW_MODULES);
    assert.deepEqual(NEW_MODULES.map((k) => fe.SUBPAGE_LABELS[k]), ['4G Controllers', 'Projects & Sites', 'Fleet Provisioning', 'Ground Monitoring', 'Ground Monitoring Calibration', '4G Controller Reports', 'Groundwater Monitoring Reports']);
    assert.deepEqual(fe.roleMatrixChildren('scada'), NEW_MODULES.slice(0, 5));
    assert.deepEqual(fe.roleMatrixChildren('reports'), ['reports.controllers', 'reports.ground_monitoring']);
    assert.deepEqual(fe.roleMatrixChildren('oms'), []);
    assert.deepEqual([...fe.ROLE_MATRIX_KEYS], [...Object.keys(fe.ROLE_ROW_PAGES), ...NEW_MODULES]);
    assert.deepEqual([...fe.ROLE_ACTIONS], ['view', 'create', 'edit', 'delete', 'approve']);
  });

  test('the backend Role model accepts exactly the matrix rows', () => {
    const role = src('../../backend/src/models/Role.ts');
    const block = role.match(/export const ALL_MODULES = \[([\s\S]*?)\] as const;/);
    assert.ok(block, 'ALL_MODULES in models/Role.ts');
    const keys = [...block[1].matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
    assert.deepEqual(keys, [...fe.ROLE_MATRIX_KEYS]);
  });

  test('every module row has a parent row in the Admin Panel matrix', () => {
    const admin = src('../src/app/admin/page.tsx');
    const block = admin.match(/const PERMISSION_MODULES:[^=]*= \[([\s\S]*?)\n\];/);
    assert.ok(block, 'PERMISSION_MODULES in the admin page');
    const rows = [...block[1].matchAll(/id: '([a-z_]+)'/g)].map((m) => m[1]);
    for (const k of NEW_MODULES) assert.ok(rows.includes(fe.parentPageOf(k)), `${k} → ${fe.parentPageOf(k)} row`);
    for (const r of rows) assert.ok(r in fe.ROLE_ROW_PAGES, `row ${r} is a matrix row the backend accepts`);
  });
});

describe('frontend and backend apply a role the same way', () => {
  const matrices = [
    {},
    { dashboard: { view: true }, 'scada.ground_monitoring': { view: true } },
    { dashboard: { view: true }, scada: { view: true }, 'scada.controllers': { view: true, edit: true }, 'scada.provisioning': { view: false }, reports: { view: true }, 'reports.controllers': { view: true } },
    { devices: { view: true }, users: { view: true }, bogus: { view: true }, 'scada.hierarchy': { view: 'yes' } },
  ];
  const users = [
    { role: 'operator' },
    { role: 'ews', permissions: ['dashboard', 'devices', 'scada', 'console'], subpagePermissions: ['scada.controllers', 'devices.gsm'], subpagePermissionsExplicit: true },
    { role: 'ews', permissions: ['dashboard', 'scada'], subpagePermissions: ['reports.pump'] },
    { role: 'supervisor', permissions: ['dashboard'], subpagePermissions: [], subpagePermissionsExplicit: true },
  ];
  test('sanitizeRoleMatrix, roleMatrixPages and applyRoleMatrix agree', () => {
    for (const m of matrices) {
      assert.deepEqual(fe.sanitizeRoleMatrix(m), be.sanitizeRoleMatrix(m));
      const clean = fe.sanitizeRoleMatrix(m);
      assert.deepEqual(fe.roleMatrixPages(clean), be.roleMatrixPages(clean));
      for (const u of users) {
        for (const mode of ['off', 'keep']) assert.deepEqual(fe.applyRoleMatrix(u, clean, mode), be.applyRoleMatrix(u, clean, mode), `${JSON.stringify(u)} ${JSON.stringify(m)} ${mode}`);
      }
    }
  });
});

describe('useRole resolves a custom role member', () => {
  test('only Ground Monitoring: that screen opens, the other four modules stay closed', () => {
    const u = applied({ role: 'ows', permissions: ['dashboard', 'devices', 'scada', 'oms', 'console'] }, {
      dashboard: { view: true }, 'scada.ground_monitoring': { view: true },
      'scada.controllers': { view: false }, 'scada.hierarchy': { view: false }, 'scada.provisioning': { view: false }, 'reports.controllers': { view: false },
    });
    assert.equal(fe.canAccessSubpage(u, 'scada.ground_monitoring', TEAM), true);
    for (const k of NEW_MODULES.filter((k) => k !== 'scada.ground_monitoring')) assert.equal(fe.canAccessSubpage(u, k, TEAM), false, k);
    assert.deepEqual(fe.effectivePages(u), ['dashboard', 'scada', 'console'], 'module View opened SCADA; console has no row and stays');
    assert.equal(fe.moduleForPath('/scada/ground-monitoring'), 'scada.ground_monitoring');
  });

  test('View on a module row = screen open; the matrix decides each of the five modules', () => {
    for (const key of NEW_MODULES) {
      const u = applied({ role: 'operator' }, { dashboard: { view: true }, [key]: { view: true } });
      for (const k of NEW_MODULES) assert.equal(fe.canAccessSubpage(u, k, TEAM), k === key, `${key} role → ${k}`);
    }
  });

  test('useRole reads the applied lists (sidebar, Ctrl+K and RoleGuard all call it) and exposes the custom role', () => {
    const hook = src('../src/hooks/useRole.ts');
    assert.match(hook, /subpagePermissions: user\?\.subpagePermissions,/);
    assert.match(hook, /customRole: user\?\.customRole \?\? null,/);
    const slice = src('../src/store/slices/authSlice.ts');
    assert.match(slice, /customRole\?: string \| null;/);
    assert.match(slice, /permissionsOverride\?: boolean;/);
  });
});

describe('role form cell rules', () => {
  test('a module View turns its page row on; a page row View off turns its module rows off', () => {
    let m = fe.toggleRoleMatrixCell({}, 'scada.ground_monitoring', 'view');
    assert.deepEqual(m, { 'scada.ground_monitoring': { view: true }, scada: { view: true } });
    m = fe.toggleRoleMatrixCell(m, 'scada.controllers', 'view');
    m = fe.toggleRoleMatrixCell(m, 'scada', 'view');
    assert.equal(m.scada.view, false);
    assert.equal(m['scada.ground_monitoring'].view, false);
    assert.equal(m['scada.controllers'].view, false);
    assert.equal(m['scada.hierarchy'], undefined, 'unset rows stay unset');
    m = fe.toggleRoleMatrixCell(m, 'reports.controllers', 'edit');
    assert.deepEqual(m['reports.controllers'], { edit: true });
    assert.equal(m.reports, undefined, 'only View pulls the page row');
    assert.deepEqual(fe.sanitizeRoleMatrix(fe.toggleRoleMatrixCell({}, 'reports.controllers', 'view')), { 'reports.controllers': { view: true }, reports: { view: true } });
  });
});

describe('Admin Panel wiring', () => {
  const admin = src('../src/app/admin/page.tsx');

  test('Create / Edit Role matrix and the role list show the module rows, indented under their page', () => {
    assert.match(admin, /const ROLE_MATRIX_ROWS: RoleMatrixRow\[\] = PERMISSION_MODULES\.flatMap\(m => \[/);
    assert.match(admin, /\.\.\.roleMatrixChildren\(m\.id\)\.map\(k => \(\{ id: k, label: SUBPAGE_LABELS\[k\] \?\? k/);
    assert.equal(admin.match(/ROLE_MATRIX_ROWS\.map\(row =>/g)?.length, 1, 'matrix table');
    assert.match(admin, /ROLE_MATRIX_ROWS\.filter\(m => role\.permissions\[m\.id\]\?\.\[ACCESS_ACTION\] === true\)\.map\(m => \(/, 'role list chips (screens opened by View)');
    assert.match(admin, /\{m\.parent \? `\$\{m\.parentLabel\} › \$\{m\.label\}` : m\.label\}/);
    assert.match(admin, /permissions: toggleRoleMatrixCell\(prev\.permissions, row, action\)/);
    assert.match(admin, /aria-label=\{`\$\{row\.label\}: \$\{act\.label\}\$\{referenceOnly \? ' \(reference only\)' : ''\}`\}/);
    assert.match(admin, /const unset = !!row\.parent && act\.id === 'view' && value === undefined && !!editingRole\?\.isSystem;/);
    assert.doesNotMatch(admin, /PERMISSION_MODULES\.map\(mod =>/, 'the matrix no longer lists page rows only');
  });

  test('users get a custom role from the Edit User drawer; members are refreshed after a role update', () => {
    assert.match(admin, /\/api\/admin\/users\/\$\{targetUser\._id\}\/custom-role/);
    assert.match(admin, /body: JSON\.stringify\(\{ customRole: customRoleSel \|\| null \}\)/);
    assert.match(admin, /customRoles=\{dynamicRoles\.filter\(r => !r\.isSystem\)\}/);
    assert.match(admin, /subpagePermissions: effectiveSubpages\(updated\)/);
    assert.match(admin, /if \(synced\) void fetchData\(\);/);
    assert.match(src('../../backend/src/routes/adminRoutes.ts'), /router\.patch\('\/users\/:id\/custom-role',\s+updateUserCustomRole\);/);
  });
});

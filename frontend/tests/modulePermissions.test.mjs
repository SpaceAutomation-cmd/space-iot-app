// Per-module screen permissions (scada.controllers, scada.hierarchy, scada.provisioning,
// scada.ground_monitoring, reports.controllers): the shared catalogue / resolver is identical to the
// backend's, role defaults and legacy fallbacks, Admin Panel grid helpers and catalogue coverage,
// and the wiring of every SCADA screen (page guards, sidebar, command palette, cross-links).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as fe from '../src/lib/modulePermissions.ts';
import * as be from '../../backend/src/models/modulePermissions.ts';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const SCADA = ['scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'scada.ground_monitoring', 'scada.ground_calibration'];
/** SCADA modules with a screen (route); scada.ground_calibration is a permission inside Ground Monitoring. */
const SCADA_SCREENS = SCADA.filter((k) => !(k in fe.ACTION_MODULES));
const RBAC = { adminAccessMode: 'rbac', systemMode: 'team' };
const SUPER = { adminAccessMode: 'super', systemMode: 'team' };
const can = (user, key, ctx = RBAC) => fe.canAccessSubpage(user, key, ctx);

/** Body of the "Shared with …" section: from after its marker line to the next section marker. */
function sharedSection(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => l.startsWith('// ─── Shared with'));
  assert.ok(start >= 0, 'shared section marker');
  const end = lines.findIndex((l, i) => i > start && l.startsWith('// ─── '));
  assert.ok(end > start, 'section after the shared one');
  return lines.slice(start + 1, end).join('\n').trim();
}

describe('frontend and backend share one catalogue and resolver', () => {
  test('the shared sections are text-identical', () => {
    const front = sharedSection(src('../src/lib/modulePermissions.ts'));
    const back = sharedSection(src('../../backend/src/models/modulePermissions.ts'));
    assert.ok(front.length > 2000, 'non-trivial shared section');
    assert.equal(front, back, 'frontend/src/lib/modulePermissions.ts and backend/src/models/modulePermissions.ts drifted');
  });

  test('both resolve every user × module × context the same way', () => {
    const roles = ['super_admin', 'admin', 'engineer', 'operator', 'viewer', 'ews', 'supervisor', 'wua', undefined];
    const subjects = [];
    for (const role of roles) {
      subjects.push(
        { role },
        { role, permissions: ['dashboard'] },
        { role, permissions: ['dashboard', 'scada', 'reports'] },
        { role, permissions: ['dashboard', 'scada'], subpagePermissions: ['scada.ground_monitoring'], subpagePermissionsExplicit: true },
        { role, permissions: ['dashboard', 'scada', 'reports'], subpagePermissions: ['reports.pump'], subpagePermissionsExplicit: false },
        { role, permissions: ['scada', 'reports'], subpagePermissions: [], subpagePermissionsExplicit: true },
        { role, permissions: ['scada'], subpagePermissions: ['bogus', 'scada.hierarchy'], subpagePermissionsExplicit: true },
      );
    }
    const contexts = [RBAC, SUPER, { systemMode: 'single' }, {}];
    for (const user of subjects) {
      assert.deepEqual(fe.effectivePages(user), be.effectivePages(user));
      assert.deepEqual(fe.effectiveSubpages(user), be.effectiveSubpages(user));
      for (const ctx of contexts) {
        for (const key of [...fe.ALL_SUBPAGES, 'scada.unknown', 'nope']) {
          assert.equal(fe.canAccessSubpage(user, key, ctx), be.canAccessSubpage(user, key, ctx), `${JSON.stringify(user)} ${key} ${JSON.stringify(ctx)}`);
        }
      }
    }
    for (const role of roles) assert.deepEqual(fe.defaultSubpagesForRole(role), be.defaultSubpagesForRole(role));
  });
});

describe('module catalogue', () => {
  test('SCADA modules and 4G Controller Reports, with the Admin Panel names', () => {
    assert.deepEqual([...fe.SUBPAGE_DEFINITIONS.scada], SCADA);
    assert.ok(fe.SUBPAGE_DEFINITIONS.reports.includes('reports.controllers'));
    assert.equal(fe.PAGE_CATALOGUE.scada.label, 'SCADA Overview');
    assert.equal(fe.SUBPAGE_LABELS['scada.controllers'], '4G Controllers');
    assert.equal(fe.SUBPAGE_LABELS['scada.hierarchy'], 'Projects & Sites');
    assert.equal(fe.SUBPAGE_LABELS['scada.provisioning'], 'Fleet Provisioning');
    assert.equal(fe.SUBPAGE_LABELS['scada.ground_monitoring'], 'Ground Monitoring');
    assert.equal(fe.SUBPAGE_LABELS['scada.ground_calibration'], 'Ground Monitoring Calibration');
    assert.equal(fe.MODULE_DESCRIPTIONS['scada.ground_calibration'], 'Allow Air Calibration, Wire/Casing/Correction updates, and Factory Reset on assigned Groundwater sites.');
    assert.deepEqual({ ...fe.ACTION_MODULES }, { 'scada.ground_calibration': 'scada.ground_monitoring' }, 'an action inside Ground Monitoring, not a screen');
    assert.equal(fe.SUBPAGE_LABELS['reports.controllers'], '4G Controller Reports');
  });

  test('Ground Monitoring Calibration defaults: admins, engineers and operators on; every other role off', () => {
    const scadaOf = (role) => fe.defaultSubpagesForRole(role).filter((k) => k.startsWith('scada.'));
    for (const role of ['super_admin', 'admin', 'engineer', 'operator']) assert.ok(scadaOf(role).includes('scada.ground_calibration'), role);
    for (const role of ['ows', 'ews', 'wua', 'survey', 'supervisor', 'quality_assurance', 'executive_civil', 'viewer']) {
      assert.equal(scadaOf(role).includes('scada.ground_calibration'), false, role);
    }
  });

  test('a module added after an account was saved follows the role default until it is saved again; then the saved choice wins', () => {
    assert.equal(fe.SUBPAGE_CATALOGUE_VERSION, 2);
    assert.equal(fe.SUBPAGE_ADDED_IN['scada.ground_calibration'], 2);
    const old = { permissions: ['dashboard', 'scada'], subpagePermissions: ['scada.controllers', 'scada.ground_monitoring'], subpagePermissionsExplicit: true };
    assert.equal(can({ ...old, role: 'operator' }, 'scada.ground_calibration'), true, 'operator: default on');
    assert.equal(can({ ...old, role: 'engineer' }, 'scada.ground_calibration'), true, 'engineer: default on');
    assert.equal(can({ ...old, role: 'ows' }, 'scada.ground_calibration'), false, 'ows: default off');
    assert.equal(can({ role: 'ows', permissions: ['dashboard', 'scada'] }, 'scada.ground_calibration'), false, 'legacy ows: not "every module"');
    assert.equal(can({ role: 'engineer', permissions: ['dashboard', 'scada'] }, 'scada.ground_calibration'), true, 'legacy engineer');
    const saved = { ...old, subpagePermissionsVersion: 2 };
    assert.equal(can({ ...saved, role: 'operator' }, 'scada.ground_calibration'), false, 'saved OFF is obeyed');
    assert.equal(can({ ...saved, role: 'ows', subpagePermissions: [...old.subpagePermissions, 'scada.ground_calibration'] }, 'scada.ground_calibration'), true, 'saved ON is obeyed');
    assert.equal(can({ ...old, role: 'ows', subpagePermissions: [...old.subpagePermissions, 'scada.ground_calibration'] }, 'scada.ground_calibration'), false,
      'a key stored without the version stamp does not count');
  });

  test('every page and module has a label and a description', () => {
    for (const p of fe.ALL_PAGES) {
      assert.ok(fe.PAGE_CATALOGUE[p]?.label, `label for page ${p}`);
      assert.ok(fe.PAGE_CATALOGUE[p]?.description, `description for page ${p}`);
    }
    for (const k of fe.ALL_SUBPAGES) {
      assert.ok(fe.SUBPAGE_LABELS[k], `label for module ${k}`);
      assert.ok(fe.MODULE_DESCRIPTIONS[k], `description for module ${k}`);
      assert.ok(fe.ALL_PAGES.includes(fe.parentPageOf(k)), `parent page of ${k}`);
    }
    assert.deepEqual(Object.keys(fe.SUBPAGE_LABELS).sort(), [...fe.ALL_SUBPAGES].sort(), 'no stale labels');
    assert.deepEqual(Object.keys(fe.MODULE_DESCRIPTIONS).sort(), [...fe.ALL_SUBPAGES].sort(), 'no stale descriptions');
  });

  test('Admin Panel categories cover every page exactly once (Core, SCADA Modules, Reports, Management)', () => {
    assert.deepEqual(fe.PERMISSION_CATEGORIES.map((c) => c.label), ['Core', 'SCADA Modules', 'Reports', 'Management']);
    const listed = fe.PERMISSION_CATEGORIES.flatMap((c) => c.pages);
    assert.deepEqual([...listed].sort(), [...fe.ALL_PAGES].sort());
    assert.equal(new Set(listed).size, listed.length, 'no page twice');
    assert.deepEqual(fe.PERMISSION_CATEGORIES.find((c) => c.id === 'scada').pages, ['scada']);
    assert.deepEqual(fe.PERMISSION_CATEGORIES.find((c) => c.id === 'reports').pages, ['reports']);
  });

  test('sanitizeSubpages keeps known keys only, once, in catalogue order', () => {
    assert.deepEqual(fe.sanitizeSubpages(['scada.ground_monitoring', 'x', 'scada.controllers', 'scada.controllers', 7]), ['scada.controllers', 'scada.ground_monitoring']);
    assert.deepEqual(fe.sanitizeSubpages('scada.controllers'), []);
  });
});

describe('role defaults and access rules', () => {
  test('engineer: all four SCADA modules and 4G Controller Reports', () => {
    const d = fe.defaultSubpagesForRole('engineer');
    for (const k of [...SCADA, 'reports.controllers']) assert.ok(d.includes(k), k);
    const engineer = { role: 'engineer', permissions: [...fe.ROLE_DEFAULT_PAGES.engineer], subpagePermissions: d, subpagePermissionsExplicit: true };
    for (const k of [...SCADA, 'reports.controllers']) assert.equal(can(engineer, k), true, k);
  });

  test('operator / viewer: 4G Controllers and Ground Monitoring (operators also Ground Monitoring Calibration)', () => {
    for (const role of ['operator', 'viewer']) {
      const d = fe.defaultSubpagesForRole(role);
      assert.deepEqual(d.filter((k) => k.startsWith('scada.')), role === 'operator'
        ? ['scada.controllers', 'scada.ground_monitoring', 'scada.ground_calibration'] : ['scada.controllers', 'scada.ground_monitoring'], role);
      const user = { role, permissions: ['dashboard', 'scada', 'reports'], subpagePermissions: d, subpagePermissionsExplicit: true };
      assert.equal(can(user, 'scada.controllers'), true);
      assert.equal(can(user, 'scada.ground_monitoring'), true);
      assert.equal(can(user, 'scada.hierarchy'), false);
      assert.equal(can(user, 'scada.provisioning'), false);
    }
  });

  test('admin / super_admin: every module by default; bypass in super mode even when switched off', () => {
    for (const role of ['admin', 'super_admin']) {
      assert.deepEqual(fe.defaultSubpagesForRole(role), [...fe.ALL_SUBPAGES]);
      const lockedOut = { role, permissions: ['dashboard'], subpagePermissions: [], subpagePermissionsExplicit: true };
      for (const k of fe.ALL_SUBPAGES) assert.equal(can(lockedOut, k, SUPER), true, `${role} bypass ${k}`);
      for (const k of fe.ALL_SUBPAGES) assert.equal(can(lockedOut, k, {}), true, `${role} bypass by default ${k}`);
      assert.equal(can(lockedOut, 'scada.controllers', RBAC), false, 'RBAC mode applies the switches');
    }
  });

  test('an explicit OFF blocks the screen even while SCADA is ON (Ground Monitoring only)', () => {
    const user = { role: 'engineer', permissions: ['dashboard', 'scada', 'reports'], subpagePermissions: ['scada.ground_monitoring'], subpagePermissionsExplicit: true };
    assert.equal(can(user, 'scada.ground_monitoring'), true);
    for (const k of ['scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'reports.controllers']) assert.equal(can(user, k), false, k);
  });

  test('a module needs its parent page', () => {
    // (Not ['dashboard'] alone: that legacy list falls back to the role's pages, which include SCADA.)
    const user = { role: 'engineer', permissions: ['dashboard', 'reports'], subpagePermissions: [...SCADA, 'reports.controllers'], subpagePermissionsExplicit: true };
    for (const k of SCADA) assert.equal(can(user, k), false, k);
    assert.equal(can(user, 'reports.controllers'), true);
    assert.equal(can({ ...user, permissions: ['dashboard', 'scada'] }, 'reports.controllers'), false);
  });

  test('legacy accounts keep what they had: no list = every module of each page they can open', () => {
    const legacy = { role: 'operator', permissions: ['dashboard', 'scada', 'reports'] };
    for (const k of [...SCADA, 'reports.controllers']) assert.equal(can(legacy, k), true, k);
    // A legacy restriction on one page does not restrict another page's modules.
    const restricted = { role: 'operator', permissions: ['dashboard', 'scada', 'reports'], subpagePermissions: ['reports.pump'] };
    assert.equal(can(restricted, 'reports.pump'), true);
    assert.equal(can(restricted, 'reports.controllers'), false);
    for (const k of SCADA) assert.equal(can(restricted, k), true, k);
    // Empty or legacy ['dashboard']-only page lists fall back to the role's pages.
    assert.deepEqual(fe.effectivePages({ role: 'engineer', permissions: ['dashboard'] }), [...fe.ROLE_DEFAULT_PAGES.engineer]);
    assert.deepEqual(fe.effectivePages({ role: 'engineer', permissions: [] }), [...fe.ROLE_DEFAULT_PAGES.engineer]);
  });

  test('unknown modules are refused; single-user mode opens everything', () => {
    const user = { role: 'engineer', permissions: ['scada'] };
    assert.equal(can(user, 'scada.unknown'), false);
    assert.equal(fe.canAccessSubpage({ role: 'viewer', permissions: [] }, 'scada.provisioning', { systemMode: 'single' }), true);
  });

  test('moduleAccessChanges lists granted and revoked modules', () => {
    const before = { role: 'engineer', permissions: ['dashboard', 'scada'], subpagePermissions: ['scada.controllers', 'scada.provisioning'], subpagePermissionsExplicit: true };
    const after = { ...before, subpagePermissions: ['scada.controllers', 'scada.ground_monitoring'] };
    assert.deepEqual(fe.moduleAccessChanges(before, after), { granted: ['scada.ground_monitoring'], revoked: ['scada.provisioning'] });
  });
});

describe('Admin Panel grid helpers', () => {
  const empty = { pages: ['dashboard'], subpages: [] };

  test('switching a page on fills its modules from the role preset; off clears them', () => {
    const on = fe.togglePageSelection(empty, 'scada', 'operator');
    assert.deepEqual(on.pages, ['dashboard', 'scada']);
    assert.deepEqual(on.subpages, ['scada.controllers', 'scada.ground_monitoring', 'scada.ground_calibration']);
    assert.deepEqual(fe.togglePageSelection(empty, 'scada', 'ows').subpages, ['scada.controllers', 'scada.ground_monitoring']);
    const eng = fe.togglePageSelection(empty, 'scada', 'engineer');
    assert.deepEqual(eng.subpages, SCADA);
    const off = fe.togglePageSelection({ pages: ['dashboard', 'scada', 'reports'], subpages: ['scada.hierarchy', 'reports.pump'] }, 'scada', 'engineer');
    assert.deepEqual(off, { pages: ['dashboard', 'reports'], subpages: ['reports.pump'] });
  });

  test('switching a page on keeps an existing module choice', () => {
    const sel = fe.togglePageSelection({ pages: ['dashboard'], subpages: ['scada.ground_monitoring'] }, 'scada', 'engineer');
    assert.deepEqual(sel.subpages, ['scada.ground_monitoring']);
  });

  test('module toggles, All / None and role presets', () => {
    let sel = { pages: ['scada'], subpages: [] };
    sel = fe.toggleModuleSelection(sel, 'scada.ground_monitoring');
    sel = fe.toggleModuleSelection(sel, 'scada.controllers');
    assert.deepEqual(sel.subpages, ['scada.controllers', 'scada.ground_monitoring'], 'catalogue order');
    sel = fe.toggleModuleSelection(sel, 'scada.controllers');
    assert.deepEqual(sel.subpages, ['scada.ground_monitoring']);
    assert.deepEqual(fe.setPageModules({ pages: ['scada'], subpages: ['reports.pump'] }, 'scada', true).subpages, ['scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'scada.ground_monitoring', 'scada.ground_calibration', 'reports.pump']);
    assert.deepEqual(fe.setPageModules({ pages: ['scada'], subpages: [...SCADA, 'reports.pump'] }, 'scada', false).subpages, ['reports.pump']);
    const preset = fe.roleDefaultSelection('engineer');
    assert.deepEqual(preset.pages, [...fe.ROLE_DEFAULT_PAGES.engineer]);
    assert.deepEqual(preset.subpages, fe.defaultSubpagesForRole('engineer'));
    assert.deepEqual(fe.roleDefaultSelection('nobody').pages, ['dashboard']);
  });
});

describe('every SCADA screen is behind its module', () => {
  const scadaDir = fileURLToPath(new URL('../src/app/scada/', import.meta.url));
  const pages = readdirSync(scadaDir, { recursive: true })
    .map(String)
    .filter((f) => path.basename(f) === 'page.tsx' && path.dirname(f) !== '.')
    .map((f) => ({ file: f, route: `/scada/${path.dirname(f).split(path.sep).join('/')}` }));

  test('each SCADA sub-route maps to a module and has a module guard', () => {
    assert.ok(pages.length >= 5, `found ${pages.length} SCADA sub-pages`);
    for (const { file, route } of pages) {
      const mod = fe.moduleForPath(route);
      assert.ok(mod, `${route} has no module in SCADA_MODULE_ROUTES`);
      const body = src(`../src/app/scada/${file.split(path.sep).join('/')}`);
      assert.match(body, new RegExp(`<RoleGuard permission="scada" subpage="${fe.moduleName(mod)}" showDenied>`), `${route} guard`);
    }
    assert.ok(pages.some((p) => p.route === '/scada/controllers/[id]'), 'controller detail page is covered');
  });

  test('module routes cover exactly the SCADA modules; nested paths resolve to their module', () => {
    assert.deepEqual(fe.SCADA_MODULE_ROUTES.map((r) => r.module).sort(), [...SCADA_SCREENS].sort(), 'every module with a screen; action modules have none');
    assert.equal(fe.moduleForPath('/scada/controllers/abc'), 'scada.controllers');
    assert.equal(fe.moduleForPath('/scada/controllersX'), null);
    assert.equal(fe.moduleForPath('/scada'), null);
    assert.equal(fe.moduleName('scada.ground_monitoring'), 'ground_monitoring');
  });

  test('sidebar and command palette show each SCADA screen only with its module', () => {
    const sidebar = src('../src/components/AppSidebar.tsx');
    const topbar = src('../src/components/AppTopBar.tsx');
    for (const { href, module } of fe.SCADA_MODULE_ROUTES) {
      assert.match(sidebar, new RegExp(`href: '${href}', icon: \\w+, permission: 'scada', module: '${module.replace('.', '\\.')}' \\}`), `sidebar ${href}`);
      assert.match(topbar, new RegExp(`href: '${href}',\\n\\s+label: '[^']+',\\n\\s+icon: \\w+,\\n\\s+permission: 'scada',\\n\\s+module: '${module.replace('.', '\\.')}',`), `command palette ${href}`);
    }
    // A single-module entry needs that module; an overview entry (SLD, GIS map) the page plus ANY of its modules.
    assert.match(sidebar, /const canSee = \(i: NavEntry\) => \(i\.module \? canAccessModule\(i\.module\)\n\s+: i\.anyModule \? hasPermission\(i\.permission\) && i\.anyModule\.some\(\(m\) => canAccessModule\(m\)\)\n\s+: hasPermission\(i\.permission\)\);/);
    assert.match(topbar, /link\.module \? canAccessModule\(link\.module\) : \(!link\.permission \|\| hasPermission\(link\.permission\)\)/);
  });

  test('module-dependent parts of other screens check the module too', () => {
    const detail = src('../src/app/scada/controllers/[id]/page.tsx');
    assert.match(detail, /const canExport = canAccessModule\('reports\.controllers'\)/);
    assert.match(detail, /\{canExport && \(/);
    const dashboard = src('../src/app/dashboard/page.tsx');
    assert.match(dashboard, /const canControllers = canAccessModule\('scada\.controllers'\)/);
    assert.match(dashboard, /\{canControllers && <ControllerLiveBridge \/>\}/);
    const overview = src('../src/hooks/useAssetOverview.ts');
    assert.match(overview, /const canControllers = canAccessModule\('scada\.controllers'\);/);
    assert.match(overview, /if \(!canControllers\) return;\n\s+dispatch\(fetchControllers\(\)\);/);
    const hook = src('../src/hooks/useCommandCenter.ts');
    assert.match(hook, /\.\.\.\(canControllers \? \[dispatch\(fetchControllerActivity\(\)\), dispatch\(fetchHierarchyTree\(\)\)\] : \[\]\)/);
    const cc = src('../src/components/dashboard/CommandCenter.tsx');
    assert.match(cc, /if \(access\.canControllers\) \{\n\s+out\.push\(controllerSummary\(/);
    assert.match(cc, /\{access\.canControllers && \(\n\s+<div id="dash-controller-alarms">/);
    assert.match(src('../src/components/controllers/RegisterControllerModal.tsx'), /canManageHierarchy\(role\) && canAccessModule\('scada\.hierarchy'\) \? <Link href="\/scada\/hierarchy"/);
    assert.match(src('../src/components/hierarchy/HierarchyManager.tsx'), /canAccessModule\('scada\.controllers'\) \? \(/);
  });

  test('useRole and RoleGuard use the shared resolver; the denied state names the module', () => {
    const hook = src('../src/hooks/useRole.ts');
    assert.match(hook, /from '@\/lib\/modulePermissions'/);
    assert.match(hook, /const permissions = effectivePages\(subject\)/);
    assert.match(hook, /const canAccessModule = \(key: string\): boolean =>/);
    const guard = src('../src/components/RoleGuard.tsx');
    assert.match(guard, /import \{ SUBPAGE_LABELS \} from '@\/lib\/modulePermissions'/);
    assert.match(guard, />Access Denied</);
    assert.match(guard, /is not enabled for your account/);
  });
});

describe('Admin Panel create and edit save the module toggles', () => {
  // The Create / Edit User forms live in components/admin/AdminUserForms.tsx.
  const admin = src('../src/components/admin/AdminUserForms.tsx');

  test('one categorized grid, labels and descriptions from the shared catalogue', () => {
    assert.match(admin, /from '@\/lib\/modulePermissions'/);
    assert.match(admin, /PERMISSION_CATEGORIES\.map\(cat =>/);
    assert.match(admin, /SUBPAGE_LABELS\[k\]/);
    assert.match(admin, /MODULE_DESCRIPTIONS\[k\]/);
    assert.doesNotMatch(admin, /const SUBPAGE_LABELS/, 'no local label copy');
    assert.doesNotMatch(admin, /HierarchicalPermissionGrid|function PermissionGrid/);
    // Create modal and edit drawer, each as C Page Permissions + D SCADA Module Permissions.
    assert.equal(admin.match(/<CategorizedPermissionGrid\b/g)?.length, 4, 'create modal and edit drawer, two scopes each');
    assert.equal(admin.match(/scope="pages"/g)?.length, 2);
    assert.equal(admin.match(/scope="scada"/g)?.length, 2);
    assert.doesNotMatch(src('../src/app/admin/page.tsx'), /CategorizedPermissionGrid|PERMISSION_CATEGORIES/, 'the page holds no copy of the grid');
    assert.match(admin, /aria-checked=\{moduleOn\}/);
  });

  test('create user: role preset for both lists, both sent', () => {
    assert.match(admin, /subpagePermissions: roleDefaultSelection\('ews'\)\.subpages/);
    assert.match(admin, /permissions: form\.permissions,\n\s+subpagePermissions: form\.subpagePermissions,/);
  });

  test('edit user: starts from effective access, saves both lists, resets both', () => {
    assert.match(admin, /permissions: effectivePages\(targetUser\) as PagePermission\[\],\n\s+subpagePermissions: effectiveSubpages\(targetUser\),/);
    assert.match(admin, /body: JSON\.stringify\(\{ permissions: form\.permissions, subpagePermissions: form\.subpagePermissions \}\)/);
    assert.match(admin, /subpagePermissions: effectiveSubpages\(updated\)/);
    assert.match(admin, /!targetUser\.subpagePermissionsExplicit/);
    assert.ok((admin.match(/roleDefaultSelection\(/g) ?? []).length >= 4, 'create preset, create role change, edit role change, reset');
  });
});

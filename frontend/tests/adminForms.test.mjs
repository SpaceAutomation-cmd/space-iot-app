// Admin Panel forms: Create User and Edit User keep their flows (validation, defaults, requests,
// payloads), group their controls as A Account Information / B Role / C Page Permissions /
// D SCADA Module Permissions, and keep focus while typing.
//
// Focus regression: every keystroke in an Admin Panel form used to blur the input. The tabs were
// components declared INSIDE AdminPage (`const RolesTab = () => (...)`, rendered as <RolesTab />):
// each render created a new component type, so React unmounted and remounted the whole tab, and
// the focused <input>, on every state change. Tabs are plain render functions called as
// renderUsersTab(); dialogs are top-level components (components/admin/AdminUserForms.tsx).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';

const mem = new Map();
globalThis.window ??= globalThis;
globalThis.localStorage ??= {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
  clear: () => mem.clear(),
};
globalThis.localStorage.setItem('token', 'test-token');

const { loadComponent, cleanupComponents } = await import('./helpers/componentHarness.mjs');
const { mount, findAll, textOf } = await import('./helpers/hookRuntime.mjs');
const { configureStore } = await import('@reduxjs/toolkit');
const perms = await import('../src/lib/modulePermissions.ts');

const strip = (raw) => raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
/** Sources without comments, so explanations of the rules do not trip the checks. */
const code = strip(read('../src/app/admin/page.tsx'));
const forms = strip(read('../src/components/admin/AdminUserForms.tsx'));
const pageReturn = code.lastIndexOf('\n  return (\n');
const TABS = ['Overview', 'Users', 'System'];

describe('no component is declared inside a component (remount on every render)', () => {
  for (const [name, src] of [['admin page', code], ['user forms', forms]]) {
    test(`no nested component definitions in the ${name}`, () => {
      const nestedConst = [...src.matchAll(/^[ \t]+(?:const|let|var)\s+([A-Z]\w*)\s*=\s*(?:\(|async\b|function\b|React\.memo|memo\(|forwardRef\(|useCallback\()/gm)].map((m) => m[1]);
      assert.deepEqual(nestedConst, [], `components declared inside a function: ${nestedConst.join(', ')}`);
      const nestedFn = [...src.matchAll(/^[ \t]+function\s+([A-Z]\w*)\s*\(/gm)].map((m) => m[1]);
      assert.deepEqual(nestedFn, [], `function components declared inside a function: ${nestedFn.join(', ')}`);
    });
  }

  test('tabs are render functions called inline, never mounted as <XTab />', () => {
    assert.ok(code.indexOf('export default function AdminPage()') > 0 && pageReturn > 0);
    for (const name of TABS) {
      assert.doesNotMatch(code, new RegExp(`\\b${name}Tab\\b`), `${name}Tab must not exist as a component`);
      assert.match(code, new RegExp(`\\n  const render${name}Tab = \\(\\) => [({]`), `render${name}Tab defined in AdminPage`);
      assert.match(code.slice(pageReturn), new RegExp(`render${name}Tab\\(\\)`), `render${name}Tab() called in the page`);
    }
  });

  test('tab render functions call no hooks (they run conditionally)', () => {
    const renderers = code.slice(code.indexOf('  const renderOverviewTab'), pageReturn);
    assert.ok(renderers.length > 10000, 'found the tab renderers');
    const hooks = [...renderers.matchAll(/\b(use[A-Z]\w*)\s*\(/g)].map((m) => m[1]);
    assert.deepEqual(hooks, [], `hooks inside tab renderers: ${hooks.join(', ')}`);
  });

  test('stateful dialogs are top-level components, mounted at the page root', () => {
    for (const name of ['CreateUserModal', 'EditUserDrawer', 'CategorizedPermissionGrid']) {
      assert.match(forms, new RegExp(`^export function ${name}\\(`, 'm'), `${name} is top-level`);
    }
    assert.match(code, /import \{ CreateUserModal, EditUserDrawer \} from '@\/components\/admin\/AdminUserForms';/);
    assert.ok(code.indexOf('<CreateUserModal') > pageReturn, 'Create User modal mounted in the page return');
    assert.ok(code.indexOf('<EditUserDrawer') > pageReturn, 'Edit User drawer mounted in the page return');
  });
});

describe('inputs keep their identity and their value while typing', () => {
  test('no keys on inputs / forms, and no random or value-derived keys', () => {
    for (const src of [code, forms]) {
      assert.doesNotMatch(src, /<(input|textarea|select|form)\b[^>]*\bkey=/, 'inputs carry no key');
      assert.doesNotMatch(src, /key=\{[^}]*(Math\.random|Date\.now|form\.|search)/, 'no unstable keys');
    }
    assert.match(code, /<div key=\{activeTab\} id="admin-tabpanel"/, 'tab container is keyed by the tab only');
  });

  test('page inputs are controlled by AdminPage state; form inputs use functional updates', () => {
    assert.match(code, /value=\{search\}\s+onChange=\{e => setSearch\(e\.target\.value\)\}/);
    assert.match(code, /value=\{companyNameInput\} onChange=\{e => setCompanyNameInput\(e\.target\.value\)\}/);
    assert.match(forms, /const setField = \(key: keyof CreateForm, val: string\) => \{\s*setForm\(f => \(\{ \.\.\.f, \[key\]: val \}\)\);/);
    assert.match(forms, /onChange=\{e => setForm\(f => \(\{ \.\.\.f, \[key\]: e\.target\.value \}\)\)\}/);
  });

  test('background data loading never resets or remounts an open form', () => {
    assert.doesNotMatch(code, /setInterval\(/, 'no polling in the admin page');
    const fetchData = code.match(/const fetchData = useCallback\(async \(\) => \{([\s\S]*?)\n  \}, \[([^\]]*)\]\);/);
    assert.ok(fetchData, 'fetchData found');
    const deps = fetchData[2].split(',').map((d) => d.trim()).filter(Boolean);
    // Role-derived only (stats for the standard Overview); never form state or the token.
    assert.deepEqual(deps.sort(), ['showToast', 'wantStats'], 'loads once per signed-in role, never per keystroke');
    assert.doesNotMatch(fetchData[1], /setIsCreateOpen|setEditingUser|setSearch|setRoleFilter|setStatusFilter|setCompanyNameInput/, 'loading data leaves form state alone');
    assert.match(code, /useEffect\(\(\) => \{ if \(canManage\) fetchData\(\); \}, \[canManage, fetchData\]\);/);
  });
});

// ─── Behaviour: the forms mounted for real ──────────────────────────────────────

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const store = () => configureStore({ reducer: { noop: (s = null) => s } });
function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const call = { url: String(input), method: (init.method ?? 'GET').toUpperCase(), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    await new Promise((r) => setTimeout(r, 1));
    return handler(call);
  };
  return calls;
}
const byId = (tree, id) => findAll(tree, (n) => n.props?.id === id)[0];
const sections = (tree) => findAll(tree, (n) => n.props?.['data-section']).map((n) => n.props['data-section']);
const buttonByText = (tree, re) => findAll(tree, (n) => typeof n.props?.onClick === 'function' && re.test(textOf(n)))[0];
const type = (tree, id, value) => byId(tree, id).props.onChange({ target: { value } });

let F;
before(async () => {
  F = await loadComponent('components/admin/AdminUserForms.tsx', {
    real: ['@/hooks/useRole', '@/lib/modulePermissions', '@/lib/config', '@/lib/apiFetch'],
  });
});
after(() => cleanupComponents());

const grids = (tree) => findAll(tree, (n) => n.type === F.CategorizedPermissionGrid);

describe('Create User', () => {
  const CUSTOM = [{ _id: 'r1', name: 'Ground only', slug: 'ground-only', isSystem: false, permissions: { dashboard: { view: true }, 'scada.ground_monitoring': { view: true } } }];

  async function toStep2(customRoles = []) {
    const created = [];
    const h = mount(F.CreateUserModal, store(), { onClose() {}, onCreated: (u) => created.push(u), customRoles });
    let t = await h.settle();
    for (const [id, v] of [['create-name', '  Asha Rao '], ['create-email', 'asha@example.com'], ['create-password', 'secret1'], ['create-confirm', 'secret1'], ['create-phone', '+91 99']]) {
      type(t, id, v);
      t = await h.settle();
    }
    t = await (buttonByText(t, /Next/).props.onClick(), h.settle());
    return { h, t, created };
  }

  test('section A Account Information with validation (same messages as before)', async () => {
    const h = mount(F.CreateUserModal, store(), { onClose() {}, onCreated() {}, customRoles: [] });
    let t = await h.settle();
    assert.deepEqual(sections(t), ['account']);
    t = await (buttonByText(t, /Next/).props.onClick(), h.settle());
    assert.match(textOf(findAll(t, (n) => n.props?.['data-testid'] === 'create-user-error')[0]), /Name is required/);
    for (const [id, v] of [['create-name', 'Asha'], ['create-email', 'not-an-email']]) { type(t, id, v); t = await h.settle(); }
    t = await (buttonByText(t, /Next/).props.onClick(), h.settle());
    assert.match(textOf(t), /Invalid email format/);
    for (const [id, v] of [['create-email', 'a@b.co'], ['create-password', 'abc']]) { type(t, id, v); t = await h.settle(); }
    t = await (buttonByText(t, /Next/).props.onClick(), h.settle());
    assert.match(textOf(t), /Password must be at least 6 characters/);
    for (const [id, v] of [['create-password', 'abcdef'], ['create-confirm', 'abcdeg']]) { type(t, id, v); t = await h.settle(); }
    t = await (buttonByText(t, /Next/).props.onClick(), h.settle());
    assert.match(textOf(t), /Passwords do not match/);
    assert.deepEqual(sections(t), ['account'], 'still on step 1');
    h.unmount();
  });

  test('step 2: sections B Role, C Page Permissions, D SCADA Module Permissions, preset from the role', async () => {
    const { h, t } = await toStep2();
    assert.deepEqual(sections(t), ['role', 'pages', 'scada']);
    const [pages, scada] = grids(t);
    assert.equal(pages.props.scope, 'pages');
    assert.equal(scada.props.scope, 'scada');
    const preset = perms.roleDefaultSelection('ews');
    for (const g of [pages, scada]) {
      assert.deepEqual(g.props.selected, preset.pages, 'default role ews preset');
      assert.deepEqual(g.props.selectedSubpages, preset.subpages);
    }
    assert.equal(byId(t, 'create-custom-role'), undefined, 'no custom role dropdown when there are no custom roles');
    h.unmount();
  });

  test('changing the role re-presets both lists; hand edits are flagged', async () => {
    const { h, t: t0 } = await toStep2();
    type(t0, 'create-role', 'supervisor');
    let t = await h.settle();
    const sup = perms.roleDefaultSelection('supervisor');
    assert.deepEqual(grids(t)[0].props.selected, sup.pages);
    assert.deepEqual(grids(t)[1].props.selectedSubpages, sup.subpages);
    assert.equal(findAll(t, (n) => n.props?.['data-create-override-note']).length, 0);
    grids(t)[1].props.onChange(sup.pages.filter((p) => p !== 'scada'), sup.subpages);
    t = await h.settle();
    assert.equal(findAll(t, (n) => n.props?.['data-create-override-note']).length, 1);
    h.unmount();
  });

  test('submit: POST /api/admin/users with role, both lists and profile (unchanged payload)', async () => {
    const calls = stubFetch(() => json(201, { success: true, user: { _id: 'new1', name: 'Asha Rao' } }));
    const { h, t: t0, created } = await toStep2();
    const sel = { pages: ['dashboard', 'scada'], subpages: ['scada.controllers', 'scada.ground_monitoring'] };
    grids(t0)[1].props.onChange(sel.pages, sel.subpages);
    let t = await h.settle();
    t = await (buttonByText(t, /Create User/).props.onClick(), h.settle());
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.match(calls[0].url, /\/api\/admin\/users$/);
    assert.deepEqual(calls[0].body, {
      name: 'Asha Rao', email: 'asha@example.com', password: 'secret1', role: 'ews',
      permissions: sel.pages, subpagePermissions: sel.subpages, phone: '+91 99',
    });
    assert.deepEqual(created, [{ _id: 'new1', name: 'Asha Rao' }]);
    h.unmount();
  });

  test('a refused create shows the API message and stays open', async () => {
    stubFetch(() => json(409, { error: 'Conflict', message: 'Email already registered' }));
    const { h, t: t0, created } = await toStep2();
    const t = await (buttonByText(t0, /Create User/).props.onClick(), h.settle());
    assert.match(textOf(t), /Email already registered/);
    assert.deepEqual(created, []);
    h.unmount();
  });

  test('existing custom roles can still be picked; the POST sends customRoleId', async () => {
    const calls = stubFetch(() => json(201, { user: { _id: 'n2' } }));
    const { h, t: t0 } = await toStep2(CUSTOM);
    type(t0, 'create-custom-role', 'ground-only');
    let t = await h.settle();
    const expected = perms.customRoleSelection('ews', CUSTOM[0].permissions);
    assert.deepEqual(grids(t)[1].props.selectedSubpages, expected.subpages);
    t = await (buttonByText(t, /Create User/).props.onClick(), h.settle());
    assert.equal(calls[0].body.customRoleId, 'r1');
    h.unmount();
  });
});

describe('Edit User', () => {
  const USER = {
    _id: 'u7', name: 'Ravi', email: 'ravi@example.com', role: 'ews', isActive: true, authProvider: 'local', createdAt: '2026-01-01',
    permissions: ['dashboard', 'scada'], subpagePermissions: ['scada.controllers'], subpagePermissionsExplicit: true,
  };
  function open(props = {}) {
    const updated = [];
    const toasts = [];
    const h = mount(F.EditUserDrawer, store(), {
      user: USER, currentUserId: 'me', isSuperAdmin: false, onClose() {},
      onUpdated: (u) => updated.push(u), showToast: (m, kind = 'success') => toasts.push([m, kind]), customRoles: [], ...props,
    });
    return { h, updated, toasts };
  }
  const section = async (h, id) => { findAll(h.tree, (n) => n.props?.['data-drawer-section'] === id)[0].props.onClick(); return h.settle(); };

  test('sections: Account (A), Role (B), Permissions (C + D), Ground Sites', async () => {
    const { h } = open();
    let t = await h.settle();
    assert.deepEqual(findAll(t, (n) => n.props?.['data-drawer-section']).map((n) => textOf(n)), ['Account', 'Role', 'Permissions', 'Ground Sites']);
    assert.deepEqual(sections(t), ['account']);
    t = await section(h, 'role');
    assert.deepEqual(sections(t), ['role']);
    t = await section(h, 'permissions');
    assert.deepEqual(sections(t), ['pages', 'scada']);
    assert.deepEqual(grids(t).map((g) => g.props.scope), ['pages', 'scada']);
    h.unmount();
  });

  test('Save Permissions: starts from the effective access and PATCHes both lists', async () => {
    const calls = stubFetch(() => json(200, { user: { permissions: ['dashboard', 'scada'], subpagePermissions: ['scada.provisioning'] } }));
    const { h, updated, toasts } = open();
    await h.settle();
    let t = await section(h, 'permissions');
    assert.deepEqual(grids(t)[1].props.selected, perms.effectivePages(USER));
    assert.deepEqual(grids(t)[1].props.selectedSubpages, perms.effectiveSubpages(USER));
    grids(t)[1].props.onChange(['dashboard', 'scada'], ['scada.provisioning']);
    t = await h.settle();
    assert.deepEqual(grids(t)[0].props.selectedSubpages, ['scada.provisioning'], 'both grids edit the same lists');
    t = await (buttonByText(t, /Save Permissions/).props.onClick(), h.settle());
    assert.equal(calls[0].method, 'PATCH');
    assert.match(calls[0].url, /\/api\/admin\/users\/u7\/permissions$/);
    assert.deepEqual(calls[0].body, { permissions: ['dashboard', 'scada'], subpagePermissions: ['scada.provisioning'] });
    assert.equal(updated.length, 1);
    assert.deepEqual(toasts, [['Permissions updated', 'success']]);
    h.unmount();
  });

  test('Update Role: PATCH /role with resetPermissions, as before', async () => {
    const calls = stubFetch((c) => json(200, { user: { ...USER, role: c.body.role } }));
    const { h, updated } = open();
    await h.settle();
    let t = await section(h, 'role');
    type(t, 'edit-role', 'ows');
    t = await h.settle();
    t = await (buttonByText(t, /Update Role/).props.onClick(), h.settle());
    assert.match(calls[0].url, /\/api\/admin\/users\/u7\/role$/);
    assert.deepEqual(calls[0].body, { role: 'ows', resetPermissions: true });
    assert.equal(updated[0].role, 'ows');
    h.unmount();
  });

  test('own account: no role selector', async () => {
    const { h } = open({ currentUserId: 'u7' });
    await h.settle();
    const t = await section(h, 'role');
    assert.equal(byId(t, 'edit-role'), undefined);
    assert.match(textOf(t), /Cannot change your own role\./);
    h.unmount();
  });

  test('a custom role that is no longer listed is still shown and kept selected (never dropped silently)', async () => {
    const { h } = open({ user: { ...USER, customRole: 'old-crew' } });
    await h.settle();
    const t = await section(h, 'role');
    const sel = byId(t, 'custom-role');
    assert.equal(sel.props.value, 'old-crew');
    assert.ok(findAll(sel, (n) => n.type === 'option' && n.props.value === 'old-crew').length === 1);
    h.unmount();
  });

  test('no custom roles and none assigned: the custom role block is hidden', async () => {
    const { h } = open();
    await h.settle();
    const t = await section(h, 'role');
    assert.equal(byId(t, 'custom-role'), undefined);
    h.unmount();
  });
});

describe('Permission grid scopes (C Page Permissions, D SCADA Module Permissions)', () => {
  const props = (scope, onChange) => ({ role: 'ews', selected: ['dashboard', 'scada'], selectedSubpages: ['scada.controllers'], onChange, scope });
  const pages = (t) => findAll(t, (n) => n.props?.['data-page']).map((n) => n.props['data-page']);
  const modules = (t) => findAll(t, (n) => n.props?.['data-module']).map((n) => n.props['data-module']);

  test('scope scada: only the SCADA switch and its modules; toggling a module edits the module list', async () => {
    const changes = [];
    const h = mount(F.CategorizedPermissionGrid, store(), props('scada', (p, s) => changes.push([p, s])));
    const t = await h.settle();
    assert.deepEqual(pages(t), ['scada']);
    assert.deepEqual(modules(t), perms.SUBPAGE_DEFINITIONS.scada);
    const mod = findAll(t, (n) => n.props?.['data-module'] === 'scada.ground_monitoring')[0];
    assert.equal(mod.props['aria-checked'], false);
    mod.props.onClick();
    const expected = perms.toggleModuleSelection({ pages: ['dashboard', 'scada'], subpages: ['scada.controllers'] }, 'scada.ground_monitoring');
    assert.deepEqual(changes, [[expected.pages, expected.subpages]]);
    h.unmount();
  });

  test('scope pages: every page but SCADA, never the super_admin page for a regular admin', async () => {
    const h = mount(F.CategorizedPermissionGrid, store(), props('pages', () => {}));
    const t = await h.settle();
    const shown = pages(t);
    assert.ok(!shown.includes('scada'));
    assert.ok(shown.includes('dashboard') && shown.includes('reports'));
    assert.ok(!shown.includes('super_admin'));
    assert.ok(modules(t).every((k) => !k.startsWith('scada.')));
    h.unmount();
  });

  test('together the two scopes cover every page the unscoped grid shows', async () => {
    const all = mount(F.CategorizedPermissionGrid, store(), { ...props(undefined, () => {}), canGrantSuperAdmin: true });
    const a = mount(F.CategorizedPermissionGrid, store(), { ...props('pages', () => {}), canGrantSuperAdmin: true });
    const b = mount(F.CategorizedPermissionGrid, store(), { ...props('scada', () => {}), canGrantSuperAdmin: true });
    const [ta, tb, tall] = [await a.settle(), await b.settle(), await all.settle()];
    assert.deepEqual([...pages(ta), ...pages(tb)].sort(), pages(tall).sort());
    for (const x of [a, b, all]) x.unmount();
  });
});

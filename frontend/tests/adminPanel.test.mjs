// Admin Panel (src/app/admin/page.tsx), mounted for real (tests/helpers/adminPageHarness.mjs):
//   - tabs: super_admin Overview / Users / Site Access / System; admin the first three; no tab,
//     content or admin request for anyone else or while the signed-in user is still loading;
//   - Roles, Teams and Infrastructure are gone, and so are their requests;
//   - Users: inline role selector (PATCH /api/admin/users/:id/role, saving state, one save at a
//     time, success merge, failure keeps the saved role, self-row and protected rows disabled),
//     Edit and Create open the existing dialogs;
//   - Site Access: the existing panel gets the loaded users.
// The rules themselves (lib/adminPanel.ts) are tested directly at the end.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  loadAdminPage, adminStore, setUser, stubAdminApi, json, deferred, fakes, USERS,
  tabIds, tab, selectedTab, byType, byTestId, roleSelect, rowAction, toastOf, apiPaths,
} from './helpers/adminPageHarness.mjs';
import { mount, findAll, textOf } from './helpers/hookRuntime.mjs';
import { cleanupComponents } from './helpers/componentHarness.mjs';

const lib = await import('../src/lib/adminPanel.ts');

const SUPER = { _id: 'u-super', name: 'Sam Super', email: 'super@example.com', role: 'super_admin' };
const ADMIN = { _id: 'u-admin', name: 'Ada Admin', email: 'ada@example.com', role: 'admin' };
const REMOVED_APIS = /\/api\/(teams|devices|network-devices|ttn)(\/|$)/;

let AdminPage;
before(async () => { AdminPage = await loadAdminPage(); });
after(() => cleanupComponents());

async function open(user, routes) {
  const calls = stubAdminApi(routes);
  const store = adminStore(user);
  const h = mount(AdminPage, store);
  const tree = await h.settle();
  return { h, store, calls, tree };
}
async function click(h, node) { node.props.onClick(); return h.settle(); }

describe('tab visibility', () => {
  test('super_admin: exactly Overview, Users, Site Access, System; Overview selected by default', async () => {
    const { h, tree } = await open(SUPER);
    assert.deepEqual(tabIds(tree), ['overview', 'users', 'siteAccess', 'system']);
    assert.deepEqual(findAll(tree, (n) => n.props?.role === 'tab').map(textOf), ['Overview', 'Users', 'Site Access', 'System']);
    assert.deepEqual(selectedTab(tree), ['overview']);
    h.unmount();
  });

  test('admin: exactly Overview, Users, Site Access (no System); Overview selected by default', async () => {
    const { h, tree } = await open(ADMIN);
    assert.deepEqual(tabIds(tree), ['overview', 'users', 'siteAccess']);
    assert.deepEqual(selectedTab(tree), ['overview']);
    h.unmount();
  });

  for (const role of ['engineer', 'operator', 'viewer', 'ews', 'supervisor']) {
    test(`${role}: no tabs, no overview, no admin request`, async () => {
      const { h, tree, calls } = await open({ _id: 'u-x', name: 'X', email: 'x@example.com', role });
      assert.deepEqual(tabIds(tree), []);
      assert.equal(byType(tree, fakes.SuperAdminOverview).length, 0);
      assert.equal(byTestId(tree, 'admin-standard-overview').length, 0);
      assert.equal(byTestId(tree, 'admin-denied').length, 1);
      assert.deepEqual(calls, [], 'not one request');
      h.unmount();
    });
  }

  test('while the signed-in user is loading: no protected content and no request; loads once the user is known', async () => {
    const { h, store, calls, tree } = await open(null);
    assert.equal(byTestId(tree, 'admin-auth-loading').length, 1);
    assert.deepEqual(tabIds(tree), []);
    assert.equal(byType(tree, fakes.SuperAdminOverview).length, 0);
    assert.deepEqual(calls, []);
    store.dispatch(setUser(SUPER));
    const next = await h.settle();
    assert.deepEqual(tabIds(next), ['overview', 'users', 'siteAccess', 'system']);
    assert.equal(byType(next, fakes.SuperAdminOverview).length, 1);
    h.unmount();
  });

  test('tabs are a keyboard-navigable tablist (roving tabindex, arrow keys wrap)', async () => {
    const { h, tree } = await open(SUPER);
    const list = findAll(tree, (n) => n.props?.role === 'tablist')[0];
    assert.ok(list?.props['aria-label']);
    const tabs = findAll(tree, (n) => n.props?.role === 'tab');
    assert.deepEqual(tabs.map((t) => t.props.tabIndex), [0, -1, -1, -1]);
    assert.ok(tabs.every((t) => t.props['aria-controls'] === 'admin-tabpanel'));
    globalThis.document = { getElementById: () => ({ focus() {} }) };
    try {
      const key = (node, k) => node.props.onKeyDown({ key: k, preventDefault() {} });
      key(tab(tree, 'overview'), 'ArrowLeft');
      let t = await h.settle();
      assert.deepEqual(selectedTab(t), ['system'], 'ArrowLeft from the first tab wraps to the last');
      key(tab(t, 'system'), 'ArrowRight');
      t = await h.settle();
      assert.deepEqual(selectedTab(t), ['overview']);
      key(tab(t, 'overview'), 'End');
      t = await h.settle();
      assert.deepEqual(selectedTab(t), ['system']);
      const panel = findAll(t, (n) => n.props?.role === 'tabpanel')[0];
      assert.equal(panel.props['aria-labelledby'], 'admin-tab-system');
    } finally {
      delete globalThis.document;
    }
    h.unmount();
  });

  test('a role change that removes System returns the page to Overview', async () => {
    const { h, store, tree } = await open(SUPER);
    let t = await click(h, tab(tree, 'system'));
    assert.deepEqual(selectedTab(t), ['system']);
    store.dispatch(setUser({ ...SUPER, role: 'admin' }));
    t = await h.settle();
    assert.deepEqual(tabIds(t), ['overview', 'users', 'siteAccess']);
    assert.deepEqual(selectedTab(t), ['overview']);
    assert.equal(byType(t, fakes.SuperAdminOverview).length, 0, 'demoted: no Super Admin Overview');
    assert.equal(byTestId(t, 'admin-standard-overview').length, 1);
    h.unmount();
  });
});

describe('Overview: one tab, two variants', () => {
  test('super_admin gets SuperAdminOverview (with the role), not the standard overview, and no stats request', async () => {
    const { h, tree, calls } = await open(SUPER);
    const overview = byType(tree, fakes.SuperAdminOverview);
    assert.equal(overview.length, 1);
    assert.equal(overview[0].props.role, 'super_admin');
    assert.equal(byTestId(tree, 'admin-standard-overview').length, 0);
    assert.ok(!apiPaths(calls).includes('GET /api/admin/stats'));
    h.unmount();
  });

  test('admin gets the standard overview and never SuperAdminOverview', async () => {
    const { h, tree, calls } = await open(ADMIN);
    assert.equal(byType(tree, fakes.SuperAdminOverview).length, 0);
    const std = byTestId(tree, 'admin-standard-overview');
    assert.equal(std.length, 1);
    assert.match(textOf(std[0]), /Total Users.*4.*Active.*3/s);
    assert.ok(apiPaths(calls).includes('GET /api/admin/stats'));
    // Switching tabs never mounts it either.
    for (const id of ['users', 'siteAccess', 'overview']) {
      const t = await click(h, tab(h.tree, id));
      assert.equal(byType(t, fakes.SuperAdminOverview).length, 0, id);
    }
    h.unmount();
  });

  test('the page itself never calls /api/admin/super-overview, for any role', async () => {
    for (const user of [SUPER, ADMIN, { ...ADMIN, role: 'operator' }, null]) {
      const { h, calls } = await open(user);
      for (const id of ['users', 'siteAccess', 'system', 'overview']) {
        const t = tab(h.tree, id);
        if (t) await click(h, t);
      }
      assert.ok(!calls.some((c) => c.path.endsWith('/super-overview')), String(user?.role));
      h.unmount();
    }
  });
});

describe('requests: removed tabs cost nothing', () => {
  test('super_admin: initial load is users + roles only; System loads activity logs only when opened', async () => {
    const { h, calls } = await open(SUPER);
    assert.deepEqual(apiPaths(calls).sort(), ['GET /api/admin/users', 'GET /api/roles']);
    await click(h, tab(h.tree, 'users'));
    await click(h, tab(h.tree, 'siteAccess'));
    assert.equal(calls.length, 2, 'Users and Site Access reuse the loaded users');
    await click(h, tab(h.tree, 'system'));
    assert.deepEqual(apiPaths(calls).slice(2), ['GET /api/activity-logs']);
    assert.ok(!calls.some((c) => REMOVED_APIS.test(c.path)));
    h.unmount();
  });

  test('admin: users + roles + stats, never teams / devices / network devices / TTN, never activity logs', async () => {
    const { h, calls } = await open(ADMIN);
    assert.deepEqual(apiPaths(calls).sort(), ['GET /api/admin/stats', 'GET /api/admin/users', 'GET /api/roles']);
    for (const id of ['users', 'siteAccess', 'overview']) await click(h, tab(h.tree, id));
    assert.equal(calls.length, 3);
    assert.ok(!calls.some((c) => REMOVED_APIS.test(c.path) || c.path === '/api/activity-logs'));
    h.unmount();
  });
});

describe('Users tab', () => {
  async function usersTab(user, routes) {
    const ctx = await open(user, routes);
    ctx.tree = await click(ctx.h, tab(ctx.tree, 'users'));
    return ctx;
  }

  test('each row shows name, email, user ID, current role, an inline selector and the account actions', async () => {
    const { h, tree } = await usersTab(SUPER);
    const row = findAll(tree, (n) => n.props?.['data-user-row'] === 'u-ews')[0];
    const text = textOf(row);
    for (const part of ['Esha Field', 'esha@example.com', 'ID u-ews', 'Active', 'Ground only']) assert.ok(text.includes(part), part);
    const sel = roleSelect(tree, 'u-ews');
    assert.equal(sel.props.value, 'ews');
    assert.equal(sel.props.disabled, false);
    for (const a of ['edit', 'toggle-active', 'delete']) assert.ok(rowAction(tree, 'u-ews', a), a);
    h.unmount();
  });

  test('the selector shows a non-assignable current role (operator, super_admin) and never offers super_admin', async () => {
    const { h, tree } = await usersTab(SUPER);
    const options = (id) => findAll(roleSelect(tree, id), (n) => n.type === 'option').map((o) => [o.props.value, o.props.disabled]);
    const op = options('u-op');
    assert.deepEqual(op[0], ['operator', true], 'legacy role shown first, not selectable');
    assert.equal(roleSelect(tree, 'u-op').props.value, 'operator');
    assert.ok(op.slice(1).every(([, d]) => d === false));
    assert.ok(!options('u-ews').some(([v]) => v === 'super_admin'), 'super_admin is never assignable');
    assert.deepEqual(options('u-super')[0], ['super_admin', true]);
    h.unmount();
  });

  test('self-row: the selector is disabled (matched by account id), and a change sends nothing', async () => {
    const { h, tree, calls } = await usersTab(SUPER);
    const sel = roleSelect(tree, 'u-super');
    assert.equal(sel.props.disabled, true);
    assert.equal(sel.props.title, 'You cannot change your own role');
    const before = calls.length;
    sel.props.onChange({ target: { value: 'ews' } });
    await h.settle();
    assert.equal(calls.length, before);
    h.unmount();
  });

  test('self-row detection uses the id, not the display name', async () => {
    // Another account with the same name as the signed-in super admin stays editable.
    const routes = { 'GET /api/admin/users': () => json(200, { users: [...USERS, { ...USERS[2], _id: 'u-twin', name: 'Sam Super', email: 'twin@example.com' }] }) };
    const { h, tree } = await usersTab(SUPER, routes);
    assert.equal(roleSelect(tree, 'u-twin').props.disabled, false);
    assert.equal(roleSelect(tree, 'u-super').props.disabled, true);
    h.unmount();
  });

  test('regular admin: admin and super_admin rows are disabled; other rows editable', async () => {
    const { h, tree } = await usersTab(ADMIN);
    assert.equal(roleSelect(tree, 'u-super').props.disabled, true);
    assert.equal(roleSelect(tree, 'u-admin').props.disabled, true, 'own row');
    assert.equal(roleSelect(tree, 'u-ews').props.disabled, false);
    assert.equal(rowAction(tree, 'u-super', 'edit'), undefined, 'no edit for protected accounts');
    h.unmount();
  });

  test('selecting a role saves at once: loading state, one request, success feedback, synced row', async () => {
    const gate = deferred();
    const routes = {
      'PATCH /api/admin/users/u-ews/role': async (call) => {
        await gate.promise;
        return json(200, { success: true, user: { ...USERS[2], role: call.body.role, permissions: ['dashboard', 'oms'] } });
      },
    };
    const { h, tree, calls } = await usersTab(ADMIN, routes);
    roleSelect(tree, 'u-ews').props.onChange({ target: { value: 'ows' } });
    let t = await h.settle();
    const saving = roleSelect(t, 'u-ews');
    assert.equal(saving.props.value, 'ows', 'shows the chosen role while saving');
    assert.equal(saving.props.disabled, true);
    assert.equal(saving.props['aria-busy'], true);
    // A second selection (stale props from before the re-render) is ignored while saving.
    roleSelect(tree, 'u-ews').props.onChange({ target: { value: 'wua' } });
    saving.props.onChange({ target: { value: 'wua' } });
    await h.settle();
    const patches = calls.filter((c) => c.method === 'PATCH');
    assert.equal(patches.length, 1);
    assert.equal(patches[0].path, '/api/admin/users/u-ews/role', 'the existing endpoint');
    assert.deepEqual(patches[0].body, { role: 'ows', resetPermissions: true }, 'same body as Edit User › Role');
    gate.resolve();
    t = await h.settle();
    const done = roleSelect(t, 'u-ews');
    assert.equal(done.props.value, 'ows');
    assert.equal(done.props.disabled, false);
    assert.deepEqual(toastOf(t), { msg: 'Esha Field: role changed to OWS', type: 'success' });
    assert.ok(calls.filter((c) => c.path === '/api/admin/stats').length >= 2, 'standard overview stats refreshed');
    h.unmount();
  });

  test('a refused save keeps the previous role and shows the API message', async () => {
    const routes = { 'PATCH /api/admin/users/u-ews/role': () => json(403, { error: 'Insufficient permissions', message: 'Only the super admin can modify admin accounts' }) };
    const { h, tree } = await usersTab(ADMIN, routes);
    roleSelect(tree, 'u-ews').props.onChange({ target: { value: 'admin' } });
    const t = await h.settle();
    const sel = roleSelect(t, 'u-ews');
    assert.equal(sel.props.value, 'ews', 'rolled back');
    assert.equal(sel.props.disabled, false);
    const toast = toastOf(t);
    assert.equal(toast.type, 'error');
    assert.match(toast.msg, /Only the super admin can modify admin accounts\. Role kept as EWS\./);
    h.unmount();
  });

  test('a network failure also rolls back', async () => {
    const routes = { 'PATCH /api/admin/users/u-ews/role': () => { throw new TypeError('Failed to fetch'); } };
    const { h, tree } = await usersTab(SUPER, routes);
    roleSelect(tree, 'u-ews').props.onChange({ target: { value: 'survey' } });
    const t = await h.settle();
    assert.equal(roleSelect(t, 'u-ews').props.value, 'ews');
    assert.equal(toastOf(t).type, 'error');
    h.unmount();
  });

  test('Edit opens the existing Edit User drawer; Create opens the Create User modal with the custom roles', async () => {
    const { h, tree } = await usersTab(SUPER);
    let t = await click(h, rowAction(tree, 'u-ews', 'edit'));
    const drawer = byType(t, fakes.EditUserDrawer);
    assert.equal(drawer.length, 1);
    assert.equal(drawer[0].props.user._id, 'u-ews');
    assert.equal(drawer[0].props.currentUserId, 'u-super');
    assert.equal(drawer[0].props.isSuperAdmin, true);
    assert.deepEqual(drawer[0].props.customRoles.map((r) => r.slug), ['ground-only'], 'existing custom roles only (no system roles)');
    // The drawer's update flows back into the list.
    drawer[0].props.onUpdated({ ...USERS[2], name: 'Esha Renamed' });
    t = await h.settle();
    assert.match(textOf(findAll(t, (n) => n.props?.['data-user-row'] === 'u-ews')[0]), /Esha Renamed/);
    drawer[0].props.onClose();
    t = await h.settle();
    assert.equal(byType(t, fakes.EditUserDrawer).length, 0);

    t = await click(h, byTestId(t, 'create-user')[0]);
    const modal = byType(t, fakes.CreateUserModal);
    assert.equal(modal.length, 1);
    assert.deepEqual(modal[0].props.customRoles.map((r) => r.slug), ['ground-only']);
    h.unmount();
  });

  test('admin drawer gets isSuperAdmin false (cannot grant super_admin pages)', async () => {
    const { h, tree } = await usersTab(ADMIN);
    const t = await click(h, rowAction(tree, 'u-ews', 'edit'));
    assert.equal(byType(t, fakes.EditUserDrawer)[0].props.isSuperAdmin, false);
    h.unmount();
  });

  test('search matches name, email and user ID', async () => {
    const { h, tree } = await usersTab(SUPER);
    const input = findAll(tree, (n) => n.type === 'input' && n.props['aria-label'] === 'Search users')[0];
    input.props.onChange({ target: { value: 'u-op' } });
    const t = await h.settle();
    assert.deepEqual(findAll(t, (n) => n.props?.['data-user-row']).map((n) => n.props['data-user-row']), ['u-op']);
    h.unmount();
  });
});

describe('Site Access tab', () => {
  test('mounts the existing Ground Site Access panel with the loaded users and the page toast', async () => {
    for (const user of [SUPER, ADMIN]) {
      const { h, tree, calls } = await open(user);
      const t = await click(h, tab(tree, 'siteAccess'));
      const panel = byType(t, fakes.GroundSiteAccessPanel);
      assert.equal(panel.length, 1);
      assert.deepEqual(panel[0].props.users.map((u) => u._id), USERS.map((u) => u._id));
      assert.equal(typeof panel[0].props.showToast, 'function');
      assert.ok(!calls.some((c) => c.path.includes('ground-sites')), 'the panel (not the page) talks to the site-access API');
      h.unmount();
    }
  });
});

describe('System tab', () => {
  test('super_admin: System renders the system config and activity log', async () => {
    const { h, tree } = await open(SUPER);
    const t = await click(h, tab(tree, 'system'));
    const text = textOf(findAll(t, (n) => n.props?.role === 'tabpanel')[0]);
    assert.match(text, /System Mode.*Admin Access Mode.*Activity Log/s);
    h.unmount();
  });
});

describe('the tests catch the regressions they guard against', () => {
  test('without the role gate, the page would request admin data while auth is loading', async () => {
    const Ungated = await loadAdminPage((src) => src.replace('useEffect(() => { if (canManage) fetchData(); }, [canManage, fetchData]);', 'useEffect(() => { fetchData(); }, [fetchData]);'));
    const calls = stubAdminApi();
    const h = mount(Ungated, adminStore(null));
    await h.settle();
    assert.ok(calls.length > 0, 'the gate is what keeps the page quiet');
    h.unmount();
  });

  test('without the self-row check, a super_admin could pick a new role for their own account', async () => {
    const NoSelfCheck = await loadAdminPage((src) => src.replace(
      "inlineRoleCheck({ id: currentUserId, role }, u);",
      "inlineRoleCheck({ id: currentUserId, role }, { ...u, _id: `other-${u._id}`, role: u.role === 'super_admin' ? 'ews' : u.role });",
    ));
    stubAdminApi();
    const h = mount(NoSelfCheck, adminStore(SUPER));
    const t = await click(h, tab(await h.settle(), 'users'));
    assert.equal(roleSelect(t, 'u-super').props.disabled, false, 'the self-row test above would fail');
    h.unmount();
  });
});

describe('lib/adminPanel rules', () => {
  test('adminTabsFor / resolveAdminTab / overviewVariantFor', () => {
    assert.deepEqual(lib.adminTabsFor('super_admin').map((t) => t.id), ['overview', 'users', 'siteAccess', 'system']);
    assert.deepEqual(lib.adminTabsFor('admin').map((t) => t.id), ['overview', 'users', 'siteAccess']);
    for (const r of ['engineer', 'operator', 'viewer', 'Super_Admin', '', null, undefined]) {
      assert.deepEqual(lib.adminTabsFor(r), [], String(r));
      assert.equal(lib.overviewVariantFor(r), null, String(r));
    }
    assert.equal(lib.overviewVariantFor('super_admin'), 'super');
    assert.equal(lib.overviewVariantFor('admin'), 'standard');
    assert.equal(lib.resolveAdminTab('system', 'admin'), 'overview');
    assert.equal(lib.resolveAdminTab('system', 'super_admin'), 'system');
    assert.equal(lib.resolveAdminTab('users', undefined), 'overview');
  });

  test('inlineRoleCheck mirrors the API refusals', () => {
    const sa = { id: 'a', role: 'super_admin' };
    const ad = { id: 'b', role: 'admin' };
    assert.equal(lib.inlineRoleCheck(sa, { _id: 'a', role: 'super_admin' }).allowed, false);
    assert.equal(lib.inlineRoleCheck(sa, { _id: 'x', role: 'admin' }).allowed, true);
    assert.equal(lib.inlineRoleCheck(sa, { _id: 'x', role: 'super_admin' }).allowed, false);
    assert.equal(lib.inlineRoleCheck(ad, { _id: 'x', role: 'admin' }).allowed, false);
    assert.equal(lib.inlineRoleCheck(ad, { _id: 'x', role: 'ews' }).allowed, true);
    assert.equal(lib.inlineRoleCheck({ id: 'c', role: 'operator' }, { _id: 'x', role: 'ews' }).allowed, false);
    assert.equal(lib.inlineRoleCheck({ role: 'super_admin' }, { _id: 'x', role: 'ews' }).allowed, false, 'no id: nothing editable');
  });

  test('saveUserRole: existing endpoint and body; rejects with the API message', async () => {
    const sent = [];
    const ok = async (url, init) => { sent.push([String(url), init.method, JSON.parse(init.body)]); return json(200, { user: { _id: 'u1', role: 'ows' } }); };
    assert.deepEqual(await lib.saveUserRole('u1', 'ows', ok), { _id: 'u1', role: 'ows' });
    assert.match(sent[0][0], /\/api\/admin\/users\/u1\/role$/);
    assert.equal(sent[0][1], 'PATCH');
    assert.deepEqual(sent[0][2], { role: 'ows', resetPermissions: true });
    await assert.rejects(lib.saveUserRole('u1', 'admin', async () => json(403, { error: 'Insufficient permissions' })), /Insufficient permissions/);
    await assert.rejects(lib.saveUserRole('u1', 'admin', async () => new Response('oops', { status: 500 })), /Failed to update role \(500\)/);
  });
});

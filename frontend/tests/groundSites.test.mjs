// SCADA › Ground Monitoring › Manage Sites:
//  - role gating: the "Manage Sites" button is rendered for engineer / admin / super_admin only
//    (same list as the backend's GROUND_SITE_MANAGE_ROLES);
//  - lib/groundSites.ts: list sanitising, site ID → topic, create / update bodies, owner options,
//    and the API client (apiFetch, endpoints, server messages, network failure) with a stubbed fetch;
//  - the dialog (real hooks, stubbed fetch): list, NO user / owner assignment (site visibility lives
//    in the Admin Panel only), view-only shared sites, the one-click "Register" for live unregistered
//    sites, delete confirmation, success / error feedback;
//  - the page: button in the header, outside the iframe, sandbox unchanged.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';

const mem = new Map([['token', 'test-token']]);
globalThis.window = globalThis;
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
  clear: () => mem.clear(),
};

const { loadComponent, cleanupComponents } = await import('./helpers/componentHarness.mjs');
const { mount, findAll, textOf } = await import('./helpers/hookRuntime.mjs');
after(() => cleanupComponents());

const gs = await import('../src/lib/groundSites.ts');
const { API_ENDPOINTS } = await import('../src/lib/config.ts');
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const P = 'capuf/glt500t';
const ID = (n) => `65a0000000000000000000${String(n).padStart(2, '0')}`;
const store = { subscribe: () => () => {}, getState: () => ({}), dispatch: () => undefined };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// ─── fetch stub ──────────────────────────────────────────────────────────────
const realFetch = globalThis.fetch;
let calls = [];
let routes = [];
/** route(method, url regex, handler) — first match wins; unmatched calls are 500. */
const route = (method, re, handler) => routes.push({ method, re, handler });
function installFetch() {
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = (init.method || 'GET').toUpperCase();
    calls.push({ url, method, init, body: init.body ? JSON.parse(init.body) : undefined });
    const r = routes.find((x) => x.method === method && x.re.test(url));
    return r ? r.handler(url, init) : json(500, { error: 'unrouted' });
  };
}
before(installFetch);
after(() => { globalThis.fetch = realFetch; });
beforeEach(() => { calls = []; routes = []; });

const SITE_A = { id: ID(1), siteTopic: `${P}/bw3`, siteId: 'bw3', displayName: 'Village Well 3', enabled: true, owner: ID(9), ownerName: 'Asha', ownerEmail: 'asha@example.com', status: 'online', telemetryAt: '2026-12-15T06:00:00.000Z' };
const SITE_B = { id: ID(2), siteTopic: `${P}/old`, siteId: 'old', displayName: '', enabled: false, owner: ID(8), ownerName: null, ownerEmail: null, status: null, telemetryAt: null };

describe('Manage Sites role gating', () => {
  test('lib: engineer / admin / super_admin manage; only admin / super_admin assign owners', () => {
    for (const role of ['engineer', 'admin', 'super_admin']) assert.equal(gs.canManageGroundSites(role), true, role);
    for (const role of ['operator', 'viewer', 'supervisor', 'ews', 'ows', 'wua', '', undefined, null]) assert.equal(gs.canManageGroundSites(role), false, String(role));
    assert.equal(gs.canAssignGroundSiteOwner('admin'), true);
    assert.equal(gs.canAssignGroundSiteOwner('super_admin'), true);
    assert.equal(gs.canAssignGroundSiteOwner('engineer'), false);
    const backend = src('../../backend/src/services/groundSiteAccess.ts');
    assert.match(backend, /GROUND_SITE_MANAGE_ROLES: readonly string\[\] = \['super_admin', 'admin', 'engineer'\]/, 'same roles as the API');
  });

  test('button: hidden for operator / viewer roles, shown for engineer / admin / super_admin', async () => {
    const fakeRole = `data:text/javascript,${encodeURIComponent('export const useRole = () => ({ role: globalThis.__testRole });')}`;
    const { ManageGroundSitesButton } = await loadComponent('components/ground-monitoring/ManageGroundSitesButton.tsx', {
      real: ['@/lib/groundSites'], fakes: { '@/hooks/useRole': fakeRole },
    });
    for (const [role, visible] of [['operator', false], ['viewer', false], ['supervisor', false], ['engineer', true], ['admin', true], ['super_admin', true]]) {
      globalThis.__testRole = role;
      const h = mount(ManageGroundSitesButton, store, {});
      const tree = await h.settle();
      const buttons = findAll(tree, (n) => n.type === 'button' && /Manage Sites/.test(textOf(n)));
      assert.equal(buttons.length, visible ? 1 : 0, role);
      if (visible) {
        const dialog = () => findAll(h.tree, (n) => n.props && 'onChanged' in n.props && 'open' in n.props)[0];
        assert.equal(dialog().props.open, false, 'closed until clicked');
        assert.equal(dialog().props.role, role);
        buttons[0].props.onClick();
        await h.settle();
        assert.equal(dialog().props.open, true);
      }
      h.unmount();
    }
    assert.equal(calls.length, 0, 'the button alone calls no API');
  });

  test('close after a change refreshes the dashboard once; close without a change does not', async () => {
    const fakeRole = `data:text/javascript,${encodeURIComponent('export const useRole = () => ({ role: "engineer" });')}`;
    const { ManageGroundSitesButton } = await loadComponent('components/ground-monitoring/ManageGroundSitesButton.tsx', {
      real: ['@/lib/groundSites'], fakes: { '@/hooks/useRole': fakeRole },
    });
    let refreshed = 0;
    const h = mount(ManageGroundSitesButton, store, { onSitesChanged: () => { refreshed++; } });
    await h.settle();
    const dialog = () => findAll(h.tree, (n) => n.props && 'onChanged' in n.props)[0];
    findAll(h.tree, (n) => n.type === 'button')[0].props.onClick();
    await h.settle();
    dialog().props.onClose();
    await h.settle();
    assert.equal(refreshed, 0);
    findAll(h.tree, (n) => n.type === 'button')[0].props.onClick();
    await h.settle();
    dialog().props.onChanged();
    dialog().props.onChanged();
    await h.settle();
    dialog().props.onClose();
    await h.settle();
    assert.equal(refreshed, 1);
    h.unmount();
  });
});

describe('lib/groundSites helpers', () => {
  test('list body is sanitised; prefix defaults; unregistered duplicates of registered sites dropped', () => {
    const list = gs.parseGroundSiteList({
      prefix: P, requireRegistered: true,
      sites: [SITE_A, { ...SITE_B, displayName: '  ', status: 'weird', telemetryAt: 'nope' }, { id: 'x', siteTopic: 'capuf/#', siteId: 'x' }, null, 'junk', { siteTopic: `${P}/no-id`, siteId: 'no-id' }],
      unregistered: [{ siteTopic: `${P}/new`, siteId: 'new', lastSeenAt: '2026-12-15T06:00:00.000Z', dropped: true }, { siteTopic: `${P}/bw3`, siteId: 'bw3' }, { siteTopic: 'bad topic', siteId: 'x' }],
    });
    assert.equal(list.prefix, P);
    assert.equal(list.requireRegistered, true);
    assert.deepEqual(list.sites.map((s) => s.siteId), ['bw3', 'old']);
    assert.equal(list.sites[1].displayName, '');
    assert.equal(list.sites[1].status, null);
    assert.equal(list.sites[1].telemetryAt, null);
    assert.equal(list.sites[1].enabled, false);
    assert.deepEqual(list.unregistered, [{ siteTopic: `${P}/new`, siteId: 'new', lastSeenAt: '2026-12-15T06:00:00.000Z', dropped: true }]);
    const empty = gs.parseGroundSiteList(null);
    assert.deepEqual(empty, { prefix: gs.DEFAULT_GROUND_PREFIX, requireRegistered: false, sites: [], unregistered: [] });
    assert.equal(gs.parseGroundSiteList({ prefix: 'bad prefix!' }).prefix, gs.DEFAULT_GROUND_PREFIX);
  });

  test('site ID → topic: bare ID or full topic under the prefix; invalid IDs rejected', () => {
    assert.deepEqual(gs.siteTopicFromInput(' bw3 ', P), { ok: true, siteTopic: `${P}/bw3`, siteId: 'bw3' });
    assert.deepEqual(gs.siteTopicFromInput(`${P}/well-7.a`, P), { ok: true, siteTopic: `${P}/well-7.a`, siteId: 'well-7.a' });
    for (const bad of ['', '  ', 'a/b', '..', 'x#', 'other/prefix/x', 'a'.repeat(65)]) assert.equal(gs.siteTopicFromInput(bad, P).ok, false, bad);
  });

  test('create body: trimmed name, enabled, owner only when an administrator picked one', () => {
    const form = { siteId: 'bw3', displayName: '  Well 3 ', enabled: false, owner: ID(5) };
    assert.deepEqual(gs.createGroundSiteBody(form, P, true), { ok: true, body: { siteTopic: `${P}/bw3`, enabled: false, displayName: 'Well 3', owner: ID(5) } });
    assert.deepEqual(gs.createGroundSiteBody(form, P, false), { ok: true, body: { siteTopic: `${P}/bw3`, enabled: false, displayName: 'Well 3' } }, 'engineers never send owner');
    assert.deepEqual(gs.createGroundSiteBody({ ...form, displayName: '', owner: '' }, P, true).body, { siteTopic: `${P}/bw3`, enabled: false });
    assert.equal(gs.createGroundSiteBody({ ...form, siteId: 'a/b' }, P, true).ok, false);
    assert.equal(gs.createGroundSiteBody({ ...form, displayName: 'x'.repeat(121) }, P, true).ok, false);
  });

  test('update body: only changed fields; siteTopic never sent', () => {
    const site = gs.parseGroundSiteList({ sites: [SITE_A] }).sites[0];
    const same = gs.formFromGroundSite(site);
    assert.deepEqual(gs.updateGroundSiteBody(same, site, true), { ok: true, body: {} });
    assert.deepEqual(gs.updateGroundSiteBody({ ...same, displayName: 'New name ', enabled: false, owner: ID(3), siteId: 'moved' }, site, true).body,
      { displayName: 'New name', enabled: false, owner: ID(3) });
    assert.deepEqual(gs.updateGroundSiteBody({ ...same, owner: ID(3) }, site, false).body, {}, 'engineers cannot transfer');
    assert.deepEqual(gs.updateGroundSiteBody({ ...same, owner: '' }, site, true).body, {}, "'' keeps the current owner");
  });

  test('owner options and labels', () => {
    const opts = gs.parseOwnerOptions({ users: [
      { _id: ID(4), name: 'Zed', email: 'zed@example.com', role: 'operator', isActive: true },
      { _id: ID(5), name: 'Asha', email: 'asha@example.com', role: 'engineer' },
      { _id: ID(6), name: 'Gone', email: 'gone@example.com', role: 'operator', isActive: false },
      { name: 'no id' }, null,
    ] });
    assert.deepEqual(opts, [
      { id: ID(5), role: 'engineer', label: 'Asha · asha@example.com (engineer)' },
      { id: ID(4), role: 'operator', label: 'Zed · zed@example.com (operator)' },
    ]);
    assert.deepEqual(gs.parseOwnerOptions({}), []);
    assert.equal(gs.groundSiteOwnerLabel(SITE_A), 'Asha · asha@example.com');
    assert.equal(gs.groundSiteOwnerLabel({ owner: ID(1), ownerName: null, ownerEmail: 'a@b.c' }), 'a@b.c');
    assert.equal(gs.groundSiteOwnerLabel({ owner: ID(1), ownerName: null, ownerEmail: null }), 'Unknown user');
    assert.equal(gs.groundSiteName(SITE_A), 'Village Well 3');
    assert.equal(gs.groundSiteName(SITE_B), 'old');
  });
});

describe('lib/groundSites API client', () => {
  test('endpoints', () => {
    assert.match(API_ENDPOINTS.GROUND_SITES, /\/api\/ground-monitoring\/sites$/);
    assert.match(API_ENDPOINTS.GROUND_SITE('a/b'), /\/api\/ground-monitoring\/sites\/a%2Fb$/, 'id is encoded');
  });

  test('list / create / update / delete / owners go through apiFetch with the Bearer header', async () => {
    route('GET', /\/sites$/, () => json(200, { prefix: P, requireRegistered: false, sites: [SITE_A] }));
    route('POST', /\/sites$/, () => json(201, { site: SITE_A }));
    route('PATCH', /\/sites\/[0-9a-f]+$/, () => json(200, { site: SITE_A }));
    route('DELETE', /\/sites\/[0-9a-f]+$/, () => json(200, { ok: true }));
    route('GET', /\/api\/admin\/users\?/, () => json(200, { users: [{ _id: ID(4), name: 'Zed', email: 'z@example.com', role: 'operator' }] }));
    const list = await gs.fetchGroundSiteList();
    assert.equal(list.ok, true);
    assert.equal(list.data.sites[0].siteId, 'bw3');
    assert.deepEqual(await gs.createGroundSite({ siteTopic: `${P}/x` }), { ok: true, data: true });
    assert.deepEqual(await gs.updateGroundSite(ID(1), { enabled: false }), { ok: true, data: true });
    assert.deepEqual(await gs.deleteGroundSite(ID(1)), { ok: true, data: true });
    const owners = await gs.fetchOwnerOptions();
    assert.equal(owners.data[0].id, ID(4));
    assert.deepEqual(calls.map((c) => c.method), ['GET', 'POST', 'PATCH', 'DELETE', 'GET']);
    assert.deepEqual(calls[1].body, { siteTopic: `${P}/x` });
    assert.equal(new Headers(calls[1].init.headers).get('Content-Type'), 'application/json');
    assert.deepEqual(calls[2].body, { enabled: false });
    assert.equal(calls[3].url, API_ENDPOINTS.GROUND_SITE(ID(1)));
    assert.match(calls[4].url, /status=active&limit=100$/);
    for (const c of calls) assert.equal(new Headers(c.init.headers).get('Authorization'), 'Bearer test-token', `${c.method} ${c.url}`);
  });

  test('server messages are shown as sent; status fallbacks; network failure', async () => {
    route('POST', /\/sites$/, () => json(409, { error: 'Site already registered', message: `${P}/bw3 is already registered.`, code: 'SITE_EXISTS' }));
    route('DELETE', /\/sites\//, () => new Response('nope', { status: 404 }));
    assert.deepEqual(await gs.createGroundSite({ siteTopic: `${P}/bw3` }), { ok: false, message: `${P}/bw3 is already registered.`, status: 409 });
    assert.deepEqual(await gs.deleteGroundSite(ID(1)), { ok: false, message: 'That site no longer exists or is not yours.', status: 404 });
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    try {
      const r = await gs.fetchGroundSiteList();
      assert.equal(r.ok, false);
      assert.match(r.message, /Cannot reach the server/);
    } finally {
      installFetch();
    }
  });
});

describe('Manage Sites dialog', () => {
  let Dialog, sharedSiteBadge;
  before(async () => {
    ({ GroundSitesManagerDialog: Dialog, sharedSiteBadge } = await loadComponent('components/ground-monitoring/GroundSitesManagerDialog.tsx', { real: ['@/lib/groundSites', '@/lib/groundCalibrationBridge'] }));
  });

  test('shared-site badge follows the Ground Monitoring Calibration permission, not the role', () => {
    assert.equal(sharedSiteBadge(true), 'Shared with you · calibration allowed, site settings view only');
    assert.equal(sharedSiteBadge(false), 'Shared with you · view only');
    const button = src('../src/components/ground-monitoring/ManageGroundSitesButton.tsx');
    assert.match(button, /canCalibrate=\{canCalibrateGroundSite\(access\)\}/, 'the button passes the permission check');
  });

  const UNREG = { siteTopic: `${P}/new-well`, siteId: 'new-well', lastSeenAt: '2026-12-15T06:00:00.000Z', dropped: true };
  const serve = (state) => {
    route('GET', /\/ground-monitoring\/sites$/, () => json(200, { prefix: P, requireRegistered: true, sites: state.sites, ...(state.unregistered ? { unregistered: state.unregistered } : {}) }));
    route('GET', /\/api\/admin\/users\?/, () => json(200, { users: [{ _id: ID(9), name: 'Asha', email: 'asha@example.com', role: 'engineer' }, { _id: ID(7), name: 'Op', email: 'op@example.com', role: 'operator' }] }));
  };
  const buttonsNamed = (tree, re) => findAll(tree, (n) => n.type === 'button' && re.test(textOf(n).trim()));
  const input = (tree, name) => findAll(tree, (n) => (n.type === 'input' || n.type === 'select') && n.props.name === name)[0];

  test('closed: renders nothing and calls no API', async () => {
    const h = mount(Dialog, store, { open: false, role: 'admin', onClose: () => {} });
    assert.equal(await h.settle(), null);
    assert.equal(calls.length, 0);
    h.unmount();
  });

  test('admin: list with owners and badges, no owner picker (Admin Panel note), one-click Register pre-fills the site ID', async () => {
    const state = { sites: [SITE_A, SITE_B], unregistered: [UNREG] };
    serve(state);
    let changed = 0;
    const h = mount(Dialog, store, { open: true, role: 'admin', onClose: () => {}, onChanged: () => { changed++; } });
    let tree = await h.settle();
    const text = textOf(tree);
    assert.match(text, /Village Well 3/);
    assert.match(text, /bw3 · capuf\/glt500t\/bw3/, 'siteId and topic');
    assert.match(text, /Owner: Asha · asha@example\.com/);
    assert.match(text, /Enabled/);
    assert.match(text, /Disabled/);
    assert.match(text, /Live sites not yet registered/);
    assert.match(text, /data dropped until registered/);
    assert.deepEqual(findAll(tree, (n) => n.props?.role === 'switch').map((n) => n.props['aria-checked']), [true, false]);

    buttonsNamed(tree, /^Register$/)[0].props.onClick();
    tree = await h.settle();
    assert.equal(input(tree, 'siteId').props.value, 'new-well', 'pre-filled');
    assert.equal(input(tree, 'siteId').props.disabled, false);
    assert.equal(input(tree, 'owner'), undefined, 'user assignment lives in the Admin Panel only');
    assert.match(textOf(tree), /Manage which users can view sites in Admin Panel\./);
    assert.doesNotMatch(textOf(tree), /Owner \/ customer|Visible to users/);

    input(tree, 'displayName').props.onChange({ target: { value: 'New Well' } });
    await h.settle();
    route('POST', /\/ground-monitoring\/sites$/, () => {
      state.sites = [...state.sites, { ...SITE_B, id: ID(3), siteTopic: UNREG.siteTopic, siteId: 'new-well', displayName: 'New Well', enabled: true, owner: ID(7), ownerName: 'Op' }];
      state.unregistered = [];
      return json(201, {});
    });
    findAll(h.tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    tree = await h.settle();
    const post = calls.find((c) => c.method === 'POST');
    assert.deepEqual(post.body, { siteTopic: UNREG.siteTopic, enabled: true, displayName: 'New Well' }, 'never sends owner');
    assert.ok(!calls.some((c) => /admin\/users/.test(c.url)), 'the dialog never loads users');
    assert.match(textOf(findAll(tree, (n) => n.props?.role === 'status')[0]), /Registered New Well\./);
    assert.equal(findAll(tree, (n) => n.type === 'form').length, 0, 'form closed');
    assert.doesNotMatch(textOf(tree), /Live sites not yet registered/, 'list refreshed');
    assert.match(textOf(tree), /Owner: Op/);
    assert.equal(changed, 1);
    h.unmount();
  });

  test('engineer: no owner picker, no unregistered list; edit keeps the topic fixed and sends only changes', async () => {
    const state = { sites: [SITE_A], unregistered: [UNREG] };
    serve(state);
    const h = mount(Dialog, store, { open: true, role: 'engineer', onClose: () => {} });
    let tree = await h.settle();
    assert.doesNotMatch(textOf(tree), /Live sites not yet registered/);
    assert.doesNotMatch(textOf(tree), /Owner:/);
    assert.ok(!calls.some((c) => /admin\/users/.test(c.url)), 'engineers never call the admin users API');
    buttonsNamed(tree, /Add site/)[0].props.onClick();
    tree = await h.settle();
    assert.equal(input(tree, 'owner'), undefined, 'engineers register sites for themselves');
    buttonsNamed(tree, /^Cancel$/)[0].props.onClick();
    tree = await h.settle();
    buttonsNamed(tree, /Edit/)[0].props.onClick();
    tree = await h.settle();
    assert.equal(input(tree, 'siteId').props.disabled, true, 'siteTopic is immutable');
    input(tree, 'displayName').props.onChange({ target: { value: 'Renamed' } });
    await h.settle();
    route('PATCH', /\/sites\//, () => json(200, {}));
    findAll(h.tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    tree = await h.settle();
    assert.deepEqual(calls.find((c) => c.method === 'PATCH').body, { displayName: 'Renamed' });
    assert.match(textOf(tree), /Saved Renamed\./);
    h.unmount();
  });

  test('validation and server errors stay in the form; nothing is sent for an invalid site ID', async () => {
    serve({ sites: [] });
    const h = mount(Dialog, store, { open: true, role: 'engineer', onClose: () => {} });
    let tree = await h.settle();
    assert.match(textOf(tree), /No sites registered yet/);
    buttonsNamed(tree, /Add site/)[0].props.onClick();
    await h.settle();
    input(h.tree, 'siteId').props.onChange({ target: { value: 'bad/id' } });
    await h.settle();
    findAll(h.tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    tree = await h.settle();
    assert.match(textOf(findAll(tree, (n) => n.props?.role === 'alert')[0]), /Site ID may use/);
    assert.ok(!calls.some((c) => c.method === 'POST'));
    input(tree, 'siteId').props.onChange({ target: { value: 'bw3' } });
    await h.settle();
    route('POST', /\/sites$/, () => json(409, { message: `${P}/bw3 is already registered.`, code: 'SITE_EXISTS' }));
    findAll(h.tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    tree = await h.settle();
    assert.match(textOf(findAll(tree, (n) => n.props?.role === 'alert')[0]), /already registered/);
    assert.equal(findAll(tree, (n) => n.type === 'form').length, 1, 'form stays open to fix');
    h.unmount();
  });

  test('delete asks for confirmation; Keep cancels; Confirm deletes, reports and reloads; errors are shown', async () => {
    const state = { sites: [SITE_A, SITE_B] };
    serve(state);
    let changed = 0;
    const h = mount(Dialog, store, { open: true, role: 'admin', onClose: () => {}, onChanged: () => { changed++; } });
    let tree = await h.settle();
    buttonsNamed(tree, /^Delete$/)[0].props.onClick();
    tree = await h.settle();
    assert.match(textOf(tree), /Delete Village Well 3\? Live data stops; stored readings are kept\./);
    assert.ok(!calls.some((c) => c.method === 'DELETE'), 'nothing deleted before confirming');
    buttonsNamed(tree, /^Keep$/)[0].props.onClick();
    tree = await h.settle();
    assert.doesNotMatch(textOf(tree), /Confirm delete/);

    route('DELETE', new RegExp(`/sites/${ID(1)}$`), () => { state.sites = [SITE_B]; return json(200, { ok: true }); });
    buttonsNamed(tree, /^Delete$/)[0].props.onClick();
    tree = await h.settle();
    buttonsNamed(tree, /Confirm delete/)[0].props.onClick();
    tree = await h.settle();
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1);
    assert.match(textOf(findAll(tree, (n) => n.props?.role === 'status')[0]), /Deleted Village Well 3\./);
    assert.doesNotMatch(textOf(tree), /Village Well 3 ·|bw3 · capuf/, 'list reloaded');
    assert.equal(changed, 1);

    route('DELETE', /\/sites\//, () => json(403, { message: 'Only engineers and administrators can manage Ground Monitoring sites.' }));
    buttonsNamed(tree, /^Delete$/)[0].props.onClick();
    tree = await h.settle();
    buttonsNamed(tree, /Confirm delete/)[0].props.onClick();
    tree = await h.settle();
    assert.match(textOf(findAll(tree, (n) => n.props?.role === 'alert')[0]), /Only engineers and administrators/);
    assert.equal(changed, 1, 'a failed delete is not a change');
    h.unmount();
  });

  test('engineer: a site shared through the Admin Panel has no switch, Edit or Delete; the badge shows the calibration permission', async () => {
    const shared = { ...SITE_B, id: ID(5), siteTopic: `${P}/shared`, siteId: 'shared', displayName: 'Shared Well', enabled: true, owner: null, shared: true };
    serve({ sites: [SITE_A, shared] });
    const without = mount(Dialog, store, { open: true, role: 'engineer', canCalibrate: false, onClose: () => {} });
    const lockedItem = findAll(await without.settle(), (n) => n.type === 'li').find((li) => /Shared Well/.test(textOf(li)));
    assert.match(textOf(lockedItem), /Shared with you · view only/, 'calibration permission revoked');
    without.unmount();
    serve({ sites: [SITE_A, shared] });
    const h = mount(Dialog, store, { open: true, role: 'engineer', canCalibrate: true, onClose: () => {} });
    const tree = await h.settle();
    const items = findAll(tree, (n) => n.type === 'li');
    const sharedItem = items.find((li) => /Shared Well/.test(textOf(li)));
    const ownItem = items.find((li) => /Village Well 3/.test(textOf(li)));
    assert.match(textOf(sharedItem), /Shared with you · calibration allowed, site settings view only/);
    assert.equal(findAll(sharedItem, (n) => n.type === 'button').length, 0, 'no switch, Edit or Delete on a shared site');
    assert.equal(findAll(ownItem, (n) => n.type === 'button').length, 3, 'own site: switch, Edit, Delete');
    assert.equal(gs.parseGroundSiteList({ sites: [shared, SITE_A] }).sites.map((x) => x.shared).join(), 'true,false');
    h.unmount();
  });

  test('enable switch toggles through PATCH; list load failure offers Retry', async () => {
    const state = { sites: [SITE_B] };
    route('PATCH', /\/sites\//, () => { state.sites = [{ ...SITE_B, enabled: true }]; return json(200, {}); });
    let fail = true;
    route('GET', /\/ground-monitoring\/sites$/, () => (fail ? json(500, { error: 'Failed to list Ground Monitoring sites' }) : json(200, { prefix: P, sites: state.sites })));
    const h = mount(Dialog, store, { open: true, role: 'engineer', onClose: () => {} });
    let tree = await h.settle();
    assert.match(textOf(findAll(tree, (n) => n.props?.role === 'alert')[0]), /Failed to list Ground Monitoring sites/);
    fail = false;
    buttonsNamed(tree, /Retry/)[0].props.onClick();
    tree = await h.settle();
    const sw = findAll(tree, (n) => n.props?.role === 'switch')[0];
    assert.equal(sw.props['aria-checked'], false);
    sw.props.onClick();
    tree = await h.settle();
    assert.deepEqual(calls.find((c) => c.method === 'PATCH').body, { enabled: true });
    assert.match(textOf(tree), /old enabled\./);
    assert.equal(findAll(tree, (n) => n.props?.role === 'switch')[0].props['aria-checked'], true);
    h.unmount();
  });
});

describe('Ground Monitoring page wiring', () => {
  const page = src('../src/app/scada/ground-monitoring/page.tsx');
  test('Manage Sites sits in the header, outside the iframe; the sandbox is unchanged', () => {
    assert.match(page, /import \{ ManageGroundSitesButton \} from '@\/components\/ground-monitoring\/ManageGroundSitesButton';/);
    const header = page.slice(page.indexOf('<header'), page.indexOf('</header>'));
    assert.match(header, /<ManageGroundSitesButton onSitesChanged=\{reloadDashboard\} \/>/);
    assert.ok(page.indexOf('<ManageGroundSitesButton') < page.indexOf('<iframe'), 'outside the framed dashboard');
    assert.match(page, /const GROUND_MONITORING_SANDBOX = 'allow-scripts allow-forms allow-modals allow-downloads';/);
    const sandbox = (page.match(/const GROUND_MONITORING_SANDBOX = '([^']*)'/) || [])[1];
    assert.ok(sandbox && !sandbox.split(/\s+/).includes('allow-same-origin'), 'no allow-same-origin');
    assert.match(page, /sandbox=\{GROUND_MONITORING_SANDBOX\}/);
    assert.match(page, /key=\{frameKey\}/, 'a change remounts the dashboard so it re-reads its site list');
    const dialog = src('../src/components/ground-monitoring/GroundSitesManagerDialog.tsx');
    assert.doesNotMatch(dialog, /Authorization|localStorage|fetch\(/, 'API calls go through lib/groundSites (apiFetch)');
    assert.doesNotMatch(src('../src/lib/groundSites.ts'), /Bearer \$\{/, 'no hand-built auth header');
  });
});

// Groundwater site visibility (GroundSite.allowedUsers), managed ONLY in the Admin Panel:
//  - lib/groundSiteAccess.ts: list sanitising, viewer set, PUT bodies (allowedUsers / siteIds),
//    labels, candidate users, and the API client (apiFetch + Bearer, endpoints, messages);
//  - Admin Panel › Site Access (GroundSiteAccessPanel): pick a site, Select all / Clear / toggle,
//    selected-count badge, Save sends exactly the checked users, Register for live unregistered sites;
//  - Admin Panel › Users › Edit User › Ground Sites (UserGroundSitesSection): same data per user;
//  - placement: user assignment lives in the Admin Panel, never in SCADA › Ground Monitoring.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

const ga = await import('../src/lib/groundSiteAccess.ts');
const { API_ENDPOINTS } = await import('../src/lib/config.ts');
const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url));
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const P = 'capuf/glt500t';
const ID = (n) => `65a0000000000000000000${String(n).padStart(2, '0')}`;
const store = { subscribe: () => () => {}, getState: () => ({}), dispatch: () => undefined };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const realFetch = globalThis.fetch;
let calls = [];
let routes = [];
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

const U = (n, role = 'operator', extra = {}) => ({ id: ID(n), name: `User ${n}`, email: `u${n}@example.com`, role, ...extra });
const ADMIN_U = U(1, 'admin');
const OWNER = U(2, 'engineer');
const SITE_A = { id: ID(30), siteTopic: `${P}/bw3`, siteId: 'bw3', displayName: 'Village Well 3', enabled: true, owner: OWNER, allowedUsers: [U(3)] };
const SITE_B = { id: ID(31), siteTopic: `${P}/bw4`, siteId: 'bw4', displayName: '', enabled: false, owner: ADMIN_U, allowedUsers: [] };
const UNREG = { siteTopic: `${P}/new-well`, siteId: 'new-well', lastSeenAt: '2026-12-15T06:00:00.000Z', dropped: true };
const PAGE_USERS = [
  { _id: ID(1), name: 'User 1', email: 'u1@example.com', role: 'admin', isActive: true },
  { _id: ID(2), name: 'User 2', email: 'u2@example.com', role: 'engineer', isActive: true },
  { _id: ID(3), name: 'User 3', email: 'u3@example.com', role: 'operator', isActive: true },
  { _id: ID(4), name: 'User 4', email: 'u4@example.com', role: 'operator', isActive: true },
  { _id: ID(5), name: 'User 5', email: 'u5@example.com', role: 'ows', isActive: true },
  { _id: ID(6), name: 'User 6', email: 'u6@example.com', role: 'operator', isActive: false },
];

describe('lib/groundSiteAccess', () => {
  test('parse: malformed sites / users dropped, duplicates collapsed, unregistered kept', () => {
    const list = ga.parseGroundSiteAccessList({
      prefix: P,
      sites: [SITE_A, { ...SITE_A, id: 'bad' }, { ...SITE_B, allowedUsers: [U(4), U(4), { id: 'x' }, null] }, null],
      unregistered: [UNREG, { siteTopic: SITE_A.siteTopic, siteId: 'bw3' }, { siteTopic: 'a/#', siteId: 'x' }],
    });
    assert.equal(list.prefix, P);
    assert.deepEqual(list.sites.map((s) => s.siteId), ['bw3', 'bw4']);
    assert.deepEqual(list.sites[1].allowedUsers.map((u) => u.id), [ID(4)]);
    assert.equal(list.sites[1].enabled, false);
    assert.deepEqual(list.unregistered.map((u) => u.siteId), ['new-well'], 'registered and invalid topics dropped');
    assert.deepEqual(ga.parseGroundSiteAccessList(null), { prefix: P, sites: [], unregistered: [] });
  });

  test('viewers: non-admin owner + allowed users; admins are never in the set', () => {
    assert.deepEqual(ga.siteViewerIds(SITE_A).sort(), [ID(2), ID(3)]);
    assert.deepEqual(ga.siteViewerIds(SITE_B), [], 'admin owner sees everything anyway');
    assert.deepEqual(ga.siteViewerIds({ owner: null, allowedUsers: [U(7, 'super_admin'), U(8)] }), [ID(8)]);
  });

  test('bodies: deduplicated, valid ids only, sorted; labels; candidates', () => {
    assert.deepEqual(ga.siteAccessBody([ID(4), ID(3), ID(4), 'nope']), { allowedUsers: [ID(3), ID(4)] });
    assert.deepEqual(ga.siteAccessBody([]), { allowedUsers: [] });
    assert.deepEqual(ga.userGroundSitesBody(new Set([ID(31), ID(30)])), { siteIds: [ID(30), ID(31)] });
    assert.equal(ga.accessUserLabel(U(3)), 'User 3 · u3@example.com (operator)');
    assert.equal(ga.accessUserLabel({ email: 'a@b.c' }), 'a@b.c');
    assert.deepEqual(ga.accessCandidates(PAGE_USERS).map((u) => u.id), [ID(2), ID(3), ID(4), ID(5)], 'active non-admins only');
    assert.deepEqual(ga.toggleId([ID(1)], ID(2)), [ID(1), ID(2)]);
    assert.deepEqual(ga.toggleId([ID(1), ID(2)], ID(1)), [ID(2)]);
    assert.equal(ga.sameSelection([ID(1), ID(2)], [ID(2), ID(1)]), true);
    assert.equal(ga.sameSelection([ID(1)], [ID(1), ID(2)]), false);
    assert.equal(ga.seesAllGroundSites('admin') && ga.seesAllGroundSites('super_admin') && !ga.seesAllGroundSites('engineer'), true);
  });

  test('endpoints and API client: apiFetch with Bearer, exact PUT bodies, server messages, offline', async () => {
    assert.match(API_ENDPOINTS.ADMIN_GROUND_SITES, /\/api\/admin\/ground-sites$/);
    assert.match(API_ENDPOINTS.ADMIN_GROUND_SITE_ACCESS(ID(30)), new RegExp(`/api/admin/ground-sites/${ID(30)}/access$`));
    assert.match(API_ENDPOINTS.ADMIN_USER_GROUND_SITES('a/b'), /\/api\/admin\/users\/a%2Fb\/ground-sites$/);
    route('GET', /\/admin\/ground-sites$/, () => json(200, { prefix: P, sites: [SITE_A], unregistered: [] }));
    route('PUT', /\/access$/, () => json(200, { site: SITE_A }));
    route('GET', /\/users\/[0-9a-f]+\/ground-sites$/, () => json(200, { userId: ID(3), seesAllSites: false, siteIds: [ID(30), 'bad'] }));
    route('PUT', /\/users\/[0-9a-f]+\/ground-sites$/, () => json(400, { message: 'siteIds: 1 id(s) are not registered sites' }));
    route('POST', /\/admin\/ground-sites$/, () => json(201, {}));
    assert.equal((await ga.fetchGroundSiteAccess()).data.sites[0].siteId, 'bw3');
    assert.deepEqual(await ga.saveGroundSiteAccess(ID(30), [ID(4), ID(3)]), { ok: true, data: true });
    assert.deepEqual((await ga.fetchUserGroundSites(ID(3))).data, { seesAllSites: false, siteIds: [ID(30)] });
    assert.deepEqual(await ga.saveUserGroundSites(ID(3), [ID(99)]), { ok: false, message: 'siteIds: 1 id(s) are not registered sites', status: 400 });
    assert.deepEqual(await ga.registerGroundSiteAsAdmin(UNREG.siteTopic), { ok: true, data: true });
    assert.deepEqual(calls[1].body, { allowedUsers: [ID(3), ID(4)] });
    assert.deepEqual(calls[3].body, { siteIds: [ID(99)] });
    assert.deepEqual(calls[4].body, { siteTopic: UNREG.siteTopic });
    for (const c of calls) assert.equal(new Headers(c.init.headers).get('Authorization'), 'Bearer test-token', `${c.method} ${c.url}`);
    routes = [];
    route('PUT', /\/access$/, () => new Response('', { status: 403 }));
    assert.match((await ga.saveGroundSiteAccess(ID(30), [])).message, /Only administrators/);
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    try {
      assert.match((await ga.fetchGroundSiteAccess()).message, /Cannot reach the server/);
    } finally {
      installFetch();
    }
  });
});

const buttonsNamed = (tree, re) => findAll(tree, (n) => n.type === 'button' && re.test(textOf(n).trim()));
const boxes = (tree, name) => findAll(tree, (n) => n.type === 'input' && n.props.type === 'checkbox' && n.props.name === name);
const checkedIds = (tree, name) => boxes(tree, name).filter((b) => b.props.checked).map((b) => b.props.value).sort();
const countBadge = (tree, testId) => textOf(findAll(tree, (n) => n.props?.['data-testid'] === testId)[0]);

describe('Admin Panel › Site Access (per site)', () => {
  let Panel;
  before(async () => {
    ({ GroundSiteAccessPanel: Panel } = await loadComponent('components/admin/GroundSiteAccessPanel.tsx', { real: ['@/lib/groundSiteAccess'] }));
  });

  test('select a site, Select all / Clear / toggle, the count badge, Save sends exactly the checked users', async () => {
    const state = { sites: [SITE_A, SITE_B], unregistered: [UNREG] };
    route('GET', /\/admin\/ground-sites$/, () => json(200, { prefix: P, ...state }));
    const toasts = [];
    const h = mount(Panel, store, { users: PAGE_USERS, showToast: (m, t = 'success') => toasts.push([t, m]) });
    let tree = await h.settle();
    assert.match(textOf(tree), /Village Well 3/);
    assert.match(textOf(tree), /2 users/, 'viewer count per site (owner + allowed)');
    assert.match(textOf(tree), /Live sites not yet registered/);
    assert.match(textOf(tree), /Select a site/);

    buttonsNamed(tree, /Village Well 3/)[0].props.onClick();
    tree = await h.settle();
    assert.deepEqual(boxes(tree, 'allowedUser').map((b) => b.props.value), [ID(2), ID(3), ID(4), ID(5)], 'active non-admin users');
    assert.deepEqual(checkedIds(tree, 'allowedUser'), [ID(2), ID(3)], 'starts from who can view it now');
    assert.equal(countBadge(tree, 'allowed-count'), '2 selected');
    assert.match(textOf(tree), /User 3 · u3@example\.com \(operator\)/);
    assert.equal(buttonsNamed(tree, /^Saved$/).length, 1, 'nothing to save yet');

    buttonsNamed(tree, /^Select all$/)[0].props.onClick();
    tree = await h.settle();
    assert.equal(countBadge(tree, 'allowed-count'), '4 selected');
    buttonsNamed(tree, /^Clear$/)[0].props.onClick();
    tree = await h.settle();
    assert.equal(countBadge(tree, 'allowed-count'), '0 selected');
    boxes(tree, 'allowedUser').find((b) => b.props.value === ID(4)).props.onChange();
    tree = await h.settle();
    assert.deepEqual(checkedIds(tree, 'allowedUser'), [ID(4)]);

    route('PUT', /\/access$/, () => { state.sites = [{ ...SITE_A, owner: ADMIN_U, allowedUsers: [U(4)] }, SITE_B]; return json(200, {}); });
    buttonsNamed(tree, /^Save$/)[0].props.onClick();
    tree = await h.settle();
    const put = calls.find((c) => c.method === 'PUT');
    assert.match(put.url, new RegExp(`/api/admin/ground-sites/${ID(30)}/access$`));
    assert.deepEqual(put.body, { allowedUsers: [ID(4)] }, 'the owner unchecked too: exactly the checked users');
    assert.match(toasts.at(-1)[1], /Saved who can view Village Well 3 \(1 user\)/);
    assert.deepEqual(checkedIds(tree, 'allowedUser'), [ID(4)], 'reloaded from the server');
    h.unmount();
  });

  test('Register a live unregistered site; errors are toasted', async () => {
    const state = { sites: [], unregistered: [UNREG] };
    route('GET', /\/admin\/ground-sites$/, () => json(200, { prefix: P, ...state }));
    route('POST', /\/admin\/ground-sites$/, () => { state.sites = [{ ...SITE_B, id: ID(32), siteTopic: UNREG.siteTopic, siteId: 'new-well' }]; state.unregistered = []; return json(201, {}); });
    const toasts = [];
    const h = mount(Panel, store, { users: PAGE_USERS, showToast: (m, t = 'success') => toasts.push([t, m]) });
    let tree = await h.settle();
    assert.match(textOf(tree), /No Groundwater sites registered yet/);
    buttonsNamed(tree, /Register/)[0].props.onClick();
    tree = await h.settle();
    assert.deepEqual(calls.find((c) => c.method === 'POST').body, { siteTopic: UNREG.siteTopic });
    assert.match(textOf(tree), /new-well/);
    assert.doesNotMatch(textOf(tree), /Live sites not yet registered/);
    buttonsNamed(tree, /new-well/)[0].props.onClick();
    tree = await h.settle();
    route('PUT', /\/access$/, () => json(400, { message: 'allowedUsers: 1 id(s) are not existing users' }));
    buttonsNamed(tree, /^Select all$/)[0].props.onClick();
    tree = await h.settle();
    buttonsNamed(tree, /^Save$/)[0].props.onClick();
    await h.settle();
    assert.deepEqual(toasts.at(-1), ['error', 'allowedUsers: 1 id(s) are not existing users']);
    h.unmount();
  });
});

describe('Admin Panel › Edit User › Ground Sites (per user)', () => {
  let Section;
  before(async () => {
    ({ UserGroundSitesSection: Section } = await loadComponent('components/admin/UserGroundSitesSection.tsx', { real: ['@/lib/groundSiteAccess'] }));
  });

  test('lists every site, checks the user\'s sites, Select all / Clear, Save sends siteIds', async () => {
    let mine = [ID(30)];
    route('GET', /\/admin\/ground-sites$/, () => json(200, { prefix: P, sites: [SITE_A, SITE_B], unregistered: [] }));
    route('GET', /\/users\/[0-9a-f]+\/ground-sites$/, () => json(200, { userId: ID(3), seesAllSites: false, siteIds: mine }));
    route('PUT', /\/users\/[0-9a-f]+\/ground-sites$/, (_u, init) => { mine = JSON.parse(init.body).siteIds; return json(200, {}); });
    const toasts = [];
    const h = mount(Section, store, { userId: ID(3), role: 'operator', showToast: (m, t = 'success') => toasts.push([t, m]) });
    let tree = await h.settle();
    assert.deepEqual(boxes(tree, 'groundSite').map((b) => b.props.value), [ID(30), ID(31)]);
    assert.deepEqual(checkedIds(tree, 'groundSite'), [ID(30)]);
    assert.equal(countBadge(tree, 'user-sites-count'), '1 selected');
    assert.doesNotMatch(textOf(tree), /Administrators always see/);
    buttonsNamed(tree, /^Select all$/)[0].props.onClick();
    tree = await h.settle();
    assert.equal(countBadge(tree, 'user-sites-count'), '2 selected');
    buttonsNamed(tree, /^Save Ground Sites$/)[0].props.onClick();
    tree = await h.settle();
    const put = calls.find((c) => c.method === 'PUT');
    assert.match(put.url, new RegExp(`/api/admin/users/${ID(3)}/ground-sites$`));
    assert.deepEqual(put.body, { siteIds: [ID(30), ID(31)] });
    assert.match(toasts.at(-1)[1], /Ground sites saved \(2 sites\)/);
    buttonsNamed(tree, /^Clear$/)[0].props.onClick();
    tree = await h.settle();
    buttonsNamed(tree, /^Save Ground Sites$/)[0].props.onClick();
    tree = await h.settle();
    assert.deepEqual(calls.filter((c) => c.method === 'PUT').at(-1).body, { siteIds: [] }, 'Clear + Save revokes every site');
    h.unmount();
  });

  test('administrators: told they see every site', async () => {
    route('GET', /\/admin\/ground-sites$/, () => json(200, { prefix: P, sites: [SITE_A], unregistered: [] }));
    route('GET', /\/users\/[0-9a-f]+\/ground-sites$/, () => json(200, { userId: ID(1), seesAllSites: true, siteIds: [] }));
    const h = mount(Section, store, { userId: ID(1), role: 'admin', showToast: () => {} });
    const tree = await h.settle();
    assert.match(textOf(tree), /Administrators always see every Groundwater site/);
    h.unmount();
  });
});

describe('placement: site visibility is managed in the Admin Panel only', () => {
  test('Admin Panel: Site Access tab and an Edit User › Ground Sites section', () => {
    const page = src('../src/app/admin/page.tsx');
    const forms = src('../src/components/admin/AdminUserForms.tsx');
    assert.match(page, /import \{ GroundSiteAccessPanel \} from '@\/components\/admin\/GroundSiteAccessPanel';/);
    assert.match(forms, /import \{ UserGroundSitesSection \} from '@\/components\/admin\/UserGroundSitesSection';/);
    assert.match(src('../src/lib/adminPanel.ts'), /\{ id: 'siteAccess', label: 'Site Access' \}/);
    assert.match(page, /activeTab === 'siteAccess'\s+&& <GroundSiteAccessPanel users=\{users\} showToast=\{showToast\} \/>/);
    assert.match(forms, /\{ id: 'groundSites' as const, label: 'Ground Sites', icon: MapPin \}/);
    assert.match(forms, /activeSection === 'groundSites' && \(\s*<UserGroundSitesSection userId=\{targetUser\._id\} role=\{targetUser\.role\}/);
  });

  test('SCADA › Ground Monitoring: no user assignment controls, only the Admin Panel note', () => {
    const dialog = src('../src/components/ground-monitoring/GroundSitesManagerDialog.tsx');
    assert.doesNotMatch(dialog, /allowedUsers|Visible to users|Owner \/ customer|fetchOwnerOptions|name="owner"|groundSiteAccess/);
    assert.match(dialog, /Manage which users can view sites in Admin Panel\./);
    assert.match(dialog, /createGroundSiteBody\(form, prefix, false\)/);
    assert.match(dialog, /updateGroundSiteBody\(form, mode\.site, false\)/);
  });

  test('only the Admin Panel uses the site-access API', () => {
    const walk = (dir) => readdirSync(dir).flatMap((f) => {
      const full = path.join(dir, f);
      return statSync(full).isDirectory() ? walk(full) : /\.(ts|tsx)$/.test(f) ? [full] : [];
    });
    const users = walk(SRC_DIR)
      .filter((f) => /from '@\/lib\/groundSiteAccess'|API_ENDPOINTS\.(ADMIN_GROUND_SITE|ADMIN_USER_GROUND_SITES)|\/api\/admin\/(ground-sites|users\/[^'`]*\/ground-sites)/.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC_DIR, f).replace(/\\/g, '/'))
      .sort();
    assert.deepEqual(users, [
      'components/admin/GroundSiteAccessPanel.tsx',
      'components/admin/UserGroundSitesSection.tsx',
      'lib/config.ts',
      'lib/groundSiteAccess.ts',
    ], 'imports, endpoint uses and URLs of the site-access API');
  });
});

// Phase 2B frontend: Project → Plant → Site tree parsing, cascading filter state, scope matching
// (same rule as the backend filters), management forms / payloads, registration payload with
// hierarchy ids, dashboard site counting, and role-gated management controls.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  pickTree, changeScope, reconcileScope, matchesScope, scopeQuery, scopeLabel, plantsFor, sitesFor, isScoped,
  validateNodeForm, buildNodePayload, formFromNode, EMPTY_NODE_FORM, EMPTY_SCOPE, UNASSIGNED,
  canManageHierarchy, HIERARCHY_MANAGE_ROLES, countsSummary,
} from '../src/lib/hierarchy.ts';
import { buildRegistrationPayload, validateRegistrationForm, EMPTY_REGISTRATION_FORM } from '../src/lib/controllerRegistry.ts';
import { summarizeControllers } from '../src/lib/dashboard.ts';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const id = (n) => n.toString(16).padStart(24, '0');
const counts = (c = 0) => ({ controllers: c, online: 0, stale: 0, offline: 0, awaiting: c, activeAlarms: 0, unacknowledgedAlarms: 0 });

// Alpha: North (Village A, Village B), South (Village C). Beta: no plants.
const raw = {
  scope: 'all',
  unassigned: counts(2),
  projects: [
    { id: id(1), code: 'ALPHA', name: 'Alpha Project', status: 'active', counts: counts(3), plants: [
      { id: id(11), code: 'N', name: 'North', status: 'active', counts: counts(2), sites: [
        { id: id(111), code: 'VA', name: 'Village A', coordinates: { latitude: 18.5, longitude: 73.8 }, counts: counts(1) },
        { id: id(112), code: 'VB', name: 'Village B', coordinates: { latitude: 999, longitude: 0 }, counts: counts(1) },
      ] },
      { id: id(12), code: 'S', name: 'South', status: 'inactive', counts: counts(1), sites: [
        { id: id(121), code: 'VC', name: 'Village C', counts: counts(1) },
      ] },
    ] },
    { id: id(2), code: 'BETA', name: 'Beta Project', counts: counts(), plants: [] },
    { code: 'NOID', name: 'dropped' },
  ],
};
const tree = pickTree(raw);

describe('tree parsing', () => {
  test('keeps known fields, links children to parents, drops entries without ids and bad GPS', () => {
    assert.equal(tree.projects.length, 2);
    const north = tree.projects[0].plants[0];
    assert.equal(north.projectId, id(1));
    assert.equal(north.sites[0].plantId, id(11));
    assert.deepEqual(north.sites[0].coordinates, { latitude: 18.5, longitude: 73.8 });
    assert.equal(north.sites[1].coordinates, null, 'out-of-range latitude rejected');
    assert.equal(tree.projects[0].plants[1].status, 'inactive');
    assert.equal(tree.projects[1].status, 'active');
    assert.equal(tree.unassigned.controllers, 2);
    assert.deepEqual(pickTree(null).projects, []);
  });
});

describe('cascading Project → Plant → Site filter', () => {
  test('a project narrows plants; a plant narrows sites; no project = no plants', () => {
    assert.deepEqual(plantsFor(tree, id(1)).map((p) => p.name), ['North', 'South']);
    assert.deepEqual(plantsFor(tree, ''), []);
    assert.deepEqual(plantsFor(tree, UNASSIGNED), []);
    assert.deepEqual(sitesFor(tree, id(1), id(11)).map((s) => s.name), ['Village A', 'Village B']);
    assert.deepEqual(sitesFor(tree, id(1), '').map((s) => s.name), ['Village A', 'Village B', 'Village C'], 'all sites of the project');
    assert.deepEqual(sitesFor(tree, id(2), ''), []);
  });

  test('changing a level resets or fills the others', () => {
    let s = changeScope(EMPTY_SCOPE, 'siteId', id(121), tree);
    assert.deepEqual(s, { projectId: id(1), plantId: id(12), siteId: id(121) }, 'site fills plant and project');
    s = changeScope(s, 'plantId', id(11), tree);
    assert.deepEqual(s, { projectId: id(1), plantId: id(11), siteId: '' }, 'site of another plant dropped');
    s = changeScope(s, 'siteId', id(112), tree);
    assert.deepEqual(changeScope(s, 'plantId', id(11), tree).siteId, id(112), 'same plant keeps site');
    assert.deepEqual(changeScope(s, 'plantId', '', tree), { projectId: id(1), plantId: '', siteId: '' });
    assert.deepEqual(changeScope(s, 'projectId', id(2), tree), { projectId: id(2), plantId: '', siteId: '' });
    assert.equal(changeScope(s, 'projectId', id(1), tree), s, 'same project: unchanged');
    assert.deepEqual(changeScope(s, 'projectId', '', tree), EMPTY_SCOPE);
    assert.deepEqual(changeScope(s, 'plantId', id(999), tree), s, 'unknown plant ignored');
  });

  test('after a reload, selections that no longer exist are dropped', () => {
    const full = { projectId: id(1), plantId: id(11), siteId: id(111) };
    assert.deepEqual(reconcileScope(full, tree), full);
    const noSite = pickTree({ ...raw, projects: [{ ...raw.projects[0], plants: [{ ...raw.projects[0].plants[0], sites: [] }] }] });
    assert.deepEqual(reconcileScope(full, noSite), { projectId: id(1), plantId: id(11), siteId: '' });
    assert.deepEqual(reconcileScope(full, pickTree({ projects: [] })), EMPTY_SCOPE);
    assert.deepEqual(reconcileScope({ ...EMPTY_SCOPE, projectId: UNASSIGNED }, tree).projectId, UNASSIGNED);
  });

  test('controllers match by their links (same rule as the backend filters); legacy = unassigned', () => {
    const linked = { projectId: id(1), plantId: id(11), siteId: id(111) };
    const legacy = {};
    assert.equal(matchesScope(linked, EMPTY_SCOPE), true);
    assert.equal(matchesScope(legacy, EMPTY_SCOPE), true);
    assert.equal(matchesScope(linked, { projectId: id(1), plantId: '', siteId: '' }), true);
    assert.equal(matchesScope(linked, { projectId: id(1), plantId: id(12), siteId: '' }), false);
    assert.equal(matchesScope(linked, { projectId: id(1), plantId: id(11), siteId: id(112) }), false);
    assert.equal(matchesScope(legacy, { projectId: id(1), plantId: '', siteId: '' }), false);
    assert.equal(matchesScope(legacy, { ...EMPTY_SCOPE, projectId: UNASSIGNED }), true);
    assert.equal(matchesScope(linked, { ...EMPTY_SCOPE, projectId: UNASSIGNED }), false);
    assert.equal(scopeQuery({ projectId: id(1), plantId: id(11), siteId: '' }), `plantId=${id(11)}`);
    assert.equal(scopeQuery({ ...EMPTY_SCOPE, projectId: UNASSIGNED }), 'projectId=none');
    assert.equal(scopeQuery(EMPTY_SCOPE), '');
    assert.equal(scopeLabel({ projectId: id(1), plantId: id(11), siteId: id(111) }, tree), 'Alpha Project › North › Village A');
    assert.equal(scopeLabel(EMPTY_SCOPE, tree), null);
    assert.equal(isScoped(EMPTY_SCOPE), false);
  });

  test('the shared filter is wired into the registry and the dashboard (KPIs, alarms, activity)', () => {
    const registry = src('../src/app/scada/controllers/page.tsx');
    assert.match(registry, /allEntries\.filter\(\(e\) => matchesScope\(e\.device\.controller\?\.registration, scope\)\)/);
    assert.match(registry, /<HierarchyScopeFilter \/>/);
    // Command Center: controllers and wells come scoped from useAssetOverview; alarms and activity follow them.
    assert.match(src('../src/hooks/useAssetOverview.ts'), /allControllers\.filter\(\(c\) => controllerInScope\(c, scope\)\)/);
    const dash = src('../src/components/dashboard/CommandCenter.tsx');
    assert.match(dash, /overview\.alarms\.items\.filter\(\(a\) => allowed\.has\(a\.deviceId\)\)/);
    assert.match(dash, /cc\.activity\.items\.filter\(\(a\) => allowed\.has\(a\.deviceId\)\)/);
    assert.match(dash, /<HierarchyScopeFilter \/>/);
    assert.ok(!/projectsOf/.test(dash), 'free-text project dropdown replaced');
  });
});

describe('management forms', () => {
  test('validation mirrors the backend (code pattern, name, GPS pair and range)', () => {
    assert.deepEqual(validateNodeForm('project', { ...EMPTY_NODE_FORM, code: 'alpha-01', name: 'Alpha' }), {});
    assert.ok(validateNodeForm('project', { ...EMPTY_NODE_FORM, code: 'a', name: 'x' }).code);
    assert.ok(validateNodeForm('plant', { ...EMPTY_NODE_FORM, code: 'OK', name: '' }).name);
    const site = { ...EMPTY_NODE_FORM, code: 'VA', name: 'Village A' };
    assert.ok(validateNodeForm('site', { ...site, latitude: '18.5' }).longitude, 'both or neither');
    assert.ok(validateNodeForm('site', { ...site, latitude: '91', longitude: '0' }).latitude);
    assert.ok(validateNodeForm('site', { ...site, latitude: 'x', longitude: '0' }).latitude);
    assert.deepEqual(validateNodeForm('site', { ...site, latitude: '-33.9', longitude: '151.2' }), {});
  });

  test('payloads: create sends set fields; edit sends changes only; cleared text → null; GPS as a pair', () => {
    assert.deepEqual(
      buildNodePayload('site', { ...EMPTY_NODE_FORM, code: 'va', name: ' Village A ', address: '', latitude: '18.5', longitude: '73.8' }),
      { code: 'VA', name: 'Village A', status: 'active', latitude: 18.5, longitude: 73.8 },
    );
    const initial = formFromNode('site', tree.projects[0].plants[0].sites[0]);
    assert.deepEqual(buildNodePayload('site', { ...initial }, initial), {});
    assert.deepEqual(buildNodePayload('site', { ...initial, latitude: '', longitude: '' }, initial), { latitude: null, longitude: null });
    const proj = formFromNode('project', { ...tree.projects[0], organization: 'Board' });
    assert.deepEqual(buildNodePayload('project', { ...proj, organization: '', status: 'inactive' }, proj), { organization: null, status: 'inactive' });
    assert.equal('organization' in buildNodePayload('plant', { ...EMPTY_NODE_FORM, code: 'P1', name: 'P', organization: 'x' }), false, 'plants have no organization');
  });

  test('counts summary', () => {
    assert.equal(countsSummary(counts()), 'No controllers');
    assert.equal(countsSummary({ ...counts(3), online: 1, offline: 1, activeAlarms: 2 }), '3 controllers · 1 online · 1 offline/late · 2 active alarms');
  });
});

describe('controller registration with the hierarchy', () => {
  const base = { ...EMPTY_REGISTRATION_FORM, name: 'PH', assetId: 'PH-01', model: 'io-4di4do-2ai2ao', imei: '490154203237518', siteName: 'Yard' };
  test('a chosen site supplies the site name (not required, not sent); ids are sent', () => {
    const v = { ...base, projectId: id(1), plantId: id(11), siteId: id(111), siteName: '' };
    assert.equal(validateRegistrationForm(v).siteName, undefined);
    const p = buildRegistrationPayload(v);
    assert.equal(p.siteId, id(111));
    assert.equal(p.projectId, id(1));
    assert.equal('siteName' in p, false);
    assert.equal('project' in buildRegistrationPayload({ ...v, project: 'Legacy' }), false, 'never ids and a text label together');
    assert.ok(validateRegistrationForm({ ...base, projectId: id(1), siteName: '' }).siteName, 'typed name needed without a site');
  });

  test('edit: changed ids only; unlinking sends null', () => {
    const initial = { ...base, project: 'Alpha Project', projectId: id(1), plantId: id(11), siteId: id(111), siteName: 'Village A' };
    assert.deepEqual(buildRegistrationPayload({ ...initial }, initial), {});
    assert.deepEqual(buildRegistrationPayload({ ...initial, siteId: id(112), siteName: 'Village B' }, initial), { siteId: id(112) });
    assert.deepEqual(
      buildRegistrationPayload({ ...initial, project: '', projectId: '', plantId: '', siteId: '', siteName: 'Yard 2' }, initial),
      { project: '', projectId: null, plantId: null, siteId: null, siteName: 'Yard 2' },
    );
  });

  test('the modal uses cascading hierarchy selects with a typed-site fallback', () => {
    const modal = src('../src/components/controllers/RegisterControllerModal.tsx');
    assert.match(modal, /fetchHierarchyTree\(\)/);
    assert.match(modal, /plantsFor\(tree, values\.projectId\)/);
    assert.match(modal, /sitesFor\(tree, values\.projectId, values\.plantId\)/);
    assert.match(modal, /Not listed — type a name/);
    assert.ok(!/fetchAssignableProjects/.test(modal));
  });
});

describe('dashboard site counting', () => {
  test('linked sites count by id; legacy by project + site text', () => {
    const row = (o) => ({ id: 'x', name: 'n', assetId: null, project: 'P', site: 'Same name', link: 'live', ageMs: 0, presenceState: 'unavailable', firmware: null, signal: null, ...o });
    const s = summarizeControllers([row({ siteId: id(1) }), row({ siteId: id(2) }), row({}), row({ link: 'offline' })]);
    assert.equal(s.sites, 3, 'two linked sites with the same name are different sites');
    assert.equal(s.activeSites, 3);
  });
});

describe('role-gated management controls', () => {
  test('manage roles mirror the backend', () => {
    const backend = src('../../backend/src/services/hierarchyScope.ts');
    const m = backend.match(/export const HIERARCHY_MANAGE_ROLES: readonly string\[\] = \[([^\]]+)\]/);
    assert.ok(m);
    assert.deepEqual([...HIERARCHY_MANAGE_ROLES].sort(), m[1].split(',').map((x) => x.trim().replace(/'/g, '')).filter(Boolean).sort());
    for (const r of ['super_admin', 'admin', 'engineer']) assert.equal(canManageHierarchy(r), true, r);
    for (const r of ['supervisor', 'ews', 'ows', 'operator', 'viewer', '', null, undefined]) assert.equal(canManageHierarchy(r), false, String(r));
  });

  test('the manager hides create / edit / delete without the role', () => {
    const mgr = src('../src/components/hierarchy/HierarchyManager.tsx');
    assert.match(mgr, /const canManage = canManageHierarchy\(role\)/);
    assert.match(mgr, /\{canManage && \(\s*<button[^>]*onClick=\{\(\) => setEditor\(\{ mode: 'create', kind: 'project' \}\)\}/);
    assert.match(mgr, /if \(!canManage\) return null;/, 'row actions');
    assert.match(mgr, /\{editor && canManage && <NodeEditorDialog/);
    assert.match(mgr, /\{deleting && canManage && <DeleteNodeDialog/);
    assert.match(mgr, /View only: engineers and administrators/);
    const nav = src('../src/components/AppSidebar.tsx');
    assert.match(nav, /href: '\/scada\/hierarchy'/);
  });
});

// Mounts the real Admin Panel page (src/app/admin/page.tsx) without a DOM: real hooks and Redux
// store (hookRuntime.mjs), the real tab / role rules (lib/adminPanel.ts), config, apiFetch and role
// catalogue, a recording fetch stub, and the child components replaced by ./adminPageFakes.mjs.
// Import ./tsResolve.mjs (via this file) before anything that loads src/ modules.
import './tsResolve.mjs';
import { findAll } from './hookRuntime.mjs';

const mem = new Map();
globalThis.window ??= globalThis;
globalThis.localStorage ??= {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
  clear: () => mem.clear(),
};
globalThis.localStorage.setItem('token', 'test-token');
// Delete asks for confirmation; tests never delete.
globalThis.confirm ??= () => false;

const { loadComponent } = await import('./componentHarness.mjs');
const { configureStore } = await import('@reduxjs/toolkit');

export const FAKES_URL = new URL('./adminPageFakes.mjs', import.meta.url).href;
export const fakes = await import(FAKES_URL);

/** `transform` may rewrite the page source first (to prove a test catches a regression). */
export async function loadAdminPage(transform) {
  const mod = await loadComponent('app/admin/page.tsx', {
    transform,
    real: ['@/hooks/useRole', '@/lib/config', '@/lib/apiFetch', '@/lib/failedLoads', '@/lib/adminPanel'],
    fakes: {
      '@/components/admin/SuperAdminOverview': FAKES_URL,
      '@/components/admin/GroundSiteAccessPanel': FAKES_URL,
      '@/components/admin/AdminUserForms': FAKES_URL,
    },
  });
  return mod.default;
}

/** Store with the two slices the page reads; dispatch(setUser(u)) swaps the signed-in user. */
export function adminStore(user, config = {}) {
  return configureStore({
    reducer: {
      auth: (s = { user }, a) => (a.type === 'test/setUser' ? { ...s, user: a.user } : s),
      config: (s = { mode: 'team', adminAccessMode: 'super', companyName: 'SpaceIoT', ...config }) => s,
    },
  });
}
export const setUser = (user) => ({ type: 'test/setUser', user });

export const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export const USERS = [
  { _id: 'u-super', name: 'Sam Super', email: 'super@example.com', role: 'super_admin', isActive: true, permissions: [], authProvider: 'local', createdAt: '2026-01-01T00:00:00.000Z' },
  { _id: 'u-admin', name: 'Ada Admin', email: 'ada@example.com', role: 'admin', isActive: true, permissions: [], authProvider: 'local', createdAt: '2026-02-01T00:00:00.000Z' },
  { _id: 'u-ews', name: 'Esha Field', email: 'esha@example.com', role: 'ews', isActive: true, permissions: ['dashboard'], authProvider: 'local', createdAt: '2026-03-01T00:00:00.000Z', customRole: 'ground-only' },
  { _id: 'u-op', name: 'Omar Legacy', email: 'omar@example.com', role: 'operator', isActive: false, permissions: ['dashboard'], authProvider: 'google', createdAt: '2026-04-01T00:00:00.000Z' },
];
export const ROLES = [
  { _id: 'r1', name: 'Ground only', slug: 'ground-only', isSystem: false, permissions: { 'scada.ground_monitoring': { view: true } } },
  { _id: 'r2', name: 'EWS', slug: 'ews', isSystem: true, permissions: {} },
];
export const STATS = { totalUsers: 4, activeUsers: 3, roles: { admin: { total: 1, active: 1 }, ews: { total: 1, active: 1 } } };

/**
 * Recording fetch. `routes` maps 'METHOD path' (path without the API base and query) to a handler
 * returning a Response or a Promise of one; anything unrouted answers 404.
 */
export function stubAdminApi(routes = {}) {
  const calls = [];
  const all = {
    'GET /api/admin/users': () => json(200, { users: USERS }),
    'GET /api/roles': () => json(200, { roles: ROLES }),
    'GET /api/admin/stats': () => json(200, { stats: STATS }),
    'GET /api/activity-logs': () => json(200, { logs: [] }),
    ...routes,
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    const call = { method, path: url.pathname, url: String(input), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    await new Promise((r) => setTimeout(r, 1));
    const handler = all[`${method} ${url.pathname}`];
    return handler ? handler(call) : json(404, { error: 'not routed in test' });
  };
  return calls;
}

/** A promise the test resolves by hand (to hold a request in flight). */
export function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// ─── Tree queries ─────────────────────────────────────────────────────────────

export const tabIds = (tree) => findAll(tree, (n) => n.props?.role === 'tab').map((n) => n.props['data-tab']);
export const tab = (tree, id) => findAll(tree, (n) => n.props?.role === 'tab' && n.props['data-tab'] === id)[0];
export const selectedTab = (tree) => findAll(tree, (n) => n.props?.role === 'tab' && n.props['aria-selected'] === true).map((n) => n.props['data-tab']);
export const byType = (tree, type) => findAll(tree, (n) => n.type === type);
export const byTestId = (tree, id) => findAll(tree, (n) => n.props?.['data-testid'] === id);
export const roleSelect = (tree, userId) => findAll(tree, (n) => n.type === 'select' && n.props['data-role-select'] === userId)[0];
export const rowAction = (tree, userId, action) => {
  const row = findAll(tree, (n) => n.props?.['data-user-row'] === userId)[0];
  return row ? findAll(row, (n) => n.props?.['data-action'] === action)[0] : undefined;
};
export const toastOf = (tree) => findAll(tree, (n) => n.props && 'toast' in n.props && typeof n.type === 'function' && n.type.name === 'Toast')[0]?.props.toast ?? null;
/** Admin API requests only (paths under /api/). */
export const apiPaths = (calls) => calls.map((c) => `${c.method} ${c.path}`);

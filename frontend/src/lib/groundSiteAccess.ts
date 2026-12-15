/**
 * Admin Panel › Ground Site Access: who may view each Groundwater (Ground Monitoring) site.
 * Admin / super_admin only; this is the ONLY place in the app that assigns site visibility
 * (SCADA › Ground Monitoring › Manage Sites registers and edits sites, it never shares them).
 *
 *   GET  /api/admin/ground-sites                 { prefix, sites[{ owner, allowedUsers[] }], unregistered[] }
 *   POST /api/admin/ground-sites                 register a live unregistered site (same body as Manage Sites)
 *   PUT  /api/admin/ground-sites/:id/access      { allowedUsers: string[] }   per site
 *   GET  /api/admin/users/:id/ground-sites       { userId, seesAllSites, siteIds }
 *   PUT  /api/admin/users/:id/ground-sites       { siteIds: string[] }        per user
 *
 * The backend (controllers/groundSiteAccessController.ts) treats a non-admin as a viewer when they
 * are the site's owner or in allowedUsers, and both PUTs write the exact viewer set: a user left
 * unchecked loses access, the owner included (the acting admin becomes the owner). Administrators
 * always see every site, so they are not offered in the checklists.
 */
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import type { UnregisteredGroundSite } from '@/lib/groundSites';

export interface GroundAccessUser { id: string; name: string; email: string; role: string }

export interface GroundSiteAccess {
  id: string;
  siteTopic: string;
  siteId: string;
  displayName: string;
  enabled: boolean;
  owner: GroundAccessUser | null;
  allowedUsers: GroundAccessUser[];
}

export interface GroundSiteAccessList {
  prefix: string;
  sites: GroundSiteAccess[];
  unregistered: UnregisteredGroundSite[];
}

/** Roles that always see every site (same as the backend seesAllGroundSites). */
export const seesAllGroundSites = (role: unknown): boolean => role === 'admin' || role === 'super_admin';

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const TOPIC_REGEX = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){1,5}$/;
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');
const iso = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);

function parseUser(raw: unknown): GroundAccessUser | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const id = typeof u.id === 'string' ? u.id : typeof u._id === 'string' ? u._id : '';
  if (!OBJECT_ID.test(id)) return null;
  return { id, name: str(u.name, 120), email: str(u.email, 200), role: str(u.role, 40) };
}

/** GET /api/admin/ground-sites body → list (malformed entries dropped). */
export function parseGroundSiteAccessList(body: unknown): GroundSiteAccessList {
  const b = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const prefix = typeof b.prefix === 'string' && TOPIC_REGEX.test(`${b.prefix}/x`) ? b.prefix : 'capuf/glt500t';
  const sites: GroundSiteAccess[] = [];
  for (const raw of Array.isArray(b.sites) ? b.sites : []) {
    if (!raw || typeof raw !== 'object') continue;
    const x = raw as Record<string, unknown>;
    if (typeof x.id !== 'string' || !OBJECT_ID.test(x.id) || typeof x.siteTopic !== 'string' || !TOPIC_REGEX.test(x.siteTopic) || typeof x.siteId !== 'string') continue;
    const allowed = (Array.isArray(x.allowedUsers) ? x.allowedUsers : []).map(parseUser).filter((u): u is GroundAccessUser => !!u);
    sites.push({
      id: x.id, siteTopic: x.siteTopic, siteId: x.siteId.slice(0, 64), displayName: str(x.displayName, 120).trim(),
      enabled: x.enabled !== false, owner: parseUser(x.owner),
      allowedUsers: allowed.filter((u, i) => allowed.findIndex((o) => o.id === u.id) === i),
    });
  }
  const unregistered: UnregisteredGroundSite[] = [];
  for (const raw of Array.isArray(b.unregistered) ? b.unregistered : []) {
    if (!raw || typeof raw !== 'object') continue;
    const x = raw as Record<string, unknown>;
    if (typeof x.siteTopic !== 'string' || !TOPIC_REGEX.test(x.siteTopic) || typeof x.siteId !== 'string') continue;
    if (sites.some((s) => s.siteTopic === x.siteTopic)) continue;
    unregistered.push({ siteTopic: x.siteTopic, siteId: x.siteId.slice(0, 64), lastSeenAt: iso(x.lastSeenAt), dropped: x.dropped === true });
  }
  return { prefix, sites, unregistered };
}

/**
 * The non-admin users who can view the site now: its owner (unless an administrator) and every
 * allowed user. This is what the per-site checklist starts from.
 */
export function siteViewerIds(site: Pick<GroundSiteAccess, 'owner' | 'allowedUsers'>): string[] {
  const out = new Set<string>();
  if (site.owner && !seesAllGroundSites(site.owner.role)) out.add(site.owner.id);
  for (const u of site.allowedUsers) if (!seesAllGroundSites(u.role)) out.add(u.id);
  return [...out];
}

/** PUT /ground-sites/:id/access body: the checked users, deduplicated, valid ids only, sorted. */
export const siteAccessBody = (checked: Iterable<string>): { allowedUsers: string[] } =>
  ({ allowedUsers: [...new Set(checked)].filter((id) => OBJECT_ID.test(id)).sort() });

/** PUT /users/:id/ground-sites body: the checked sites, deduplicated, valid ids only, sorted. */
export const userGroundSitesBody = (checked: Iterable<string>): { siteIds: string[] } =>
  ({ siteIds: [...new Set(checked)].filter((id) => OBJECT_ID.test(id)).sort() });

/** "Name · email (role)". */
export function accessUserLabel(u: { name?: string; email?: string; role?: string; id?: string }): string {
  const who = [u.name, u.email].filter(Boolean).join(' · ') || u.id || 'Unknown user';
  return u.role ? `${who} (${u.role})` : who;
}

/** Users the per-site checklist offers: active, non-admin, sorted by label. */
export function accessCandidates<T extends { _id: string; name?: string; email?: string; role?: string; isActive?: boolean }>(users: readonly T[]): GroundAccessUser[] {
  return users
    .filter((u) => u.isActive !== false && !seesAllGroundSites(u.role) && OBJECT_ID.test(u._id))
    .map((u) => ({ id: u._id, name: u.name ?? '', email: u.email ?? '', role: u.role ?? '' }))
    .sort((a, b) => accessUserLabel(a).localeCompare(accessUserLabel(b)));
}

/** Toggle one id in a selection (returns a new array). */
export const toggleId = (selected: readonly string[], id: string): string[] =>
  (selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);

/** Same members, any order. */
export const sameSelection = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x) => b.includes(x));

/** GET /users/:id/ground-sites body. */
export function parseUserGroundSites(body: unknown): { seesAllSites: boolean; siteIds: string[] } {
  const b = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const ids = (Array.isArray(b.siteIds) ? b.siteIds : []).filter((v): v is string => typeof v === 'string' && OBJECT_ID.test(v));
  return { seesAllSites: b.seesAllSites === true, siteIds: [...new Set(ids)] };
}

// ─── Network ─────────────────────────────────────────────────────────────────

export type Result<T> = { ok: true; data: T } | { ok: false; message: string; status?: number };

const OFFLINE = 'Cannot reach the server. Check your connection and try again.';

function statusText(status: number): string {
  if (status === 401) return 'Your session has expired. Please sign in again.';
  if (status === 403) return 'Only administrators can manage who sees Ground Monitoring sites.';
  if (status === 404) return 'That site or user no longer exists.';
  if (status === 409) return 'That site is already registered.';
  if (status === 429) return 'Too many requests. Please wait a moment and try again.';
  if (status >= 500) return 'The server had a problem. Please try again.';
  return `Unexpected response from the server (HTTP ${status}).`;
}

async function request<T>(url: string, init: RequestInit, parse: (body: unknown) => T): Promise<Result<T>> {
  let res: Response;
  try {
    res = await apiFetch(url, { cache: 'no-store', ...init });
  } catch {
    return { ok: false, message: OFFLINE };
  }
  let body: unknown = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const b = body && typeof body === 'object' ? body as Record<string, unknown> : {};
    const message = typeof b.message === 'string' ? b.message : typeof b.error === 'string' ? b.error : '';
    return { ok: false, message: message || statusText(res.status), status: res.status };
  }
  return { ok: true, data: parse(body) };
}

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export const fetchGroundSiteAccess = () => request(API_ENDPOINTS.ADMIN_GROUND_SITES, {}, parseGroundSiteAccessList);

export const saveGroundSiteAccess = (siteId: string, checkedUserIds: Iterable<string>) =>
  request(API_ENDPOINTS.ADMIN_GROUND_SITE_ACCESS(siteId), jsonInit('PUT', siteAccessBody(checkedUserIds)), () => true as const);

export const registerGroundSiteAsAdmin = (siteTopic: string) =>
  request(API_ENDPOINTS.ADMIN_GROUND_SITES, jsonInit('POST', { siteTopic }), () => true as const);

export const fetchUserGroundSites = (userId: string) =>
  request(API_ENDPOINTS.ADMIN_USER_GROUND_SITES(userId), {}, parseUserGroundSites);

export const saveUserGroundSites = (userId: string, checkedSiteIds: Iterable<string>) =>
  request(API_ENDPOINTS.ADMIN_USER_GROUND_SITES(userId), jsonInit('PUT', userGroundSitesBody(checkedSiteIds)), () => true as const);

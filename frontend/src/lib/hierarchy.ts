/**
 * Project → Plant → Site hierarchy (Phase 2B) — PURE helpers (no React, no store, no fetch).
 *
 * Data comes from GET /api/hierarchy/tree (scoped by the backend: admins see every project,
 * others their assigned project and projects they created). Counts per node are the CALLER'S
 * controllers and alarms only. Write rules mirror backend services/hierarchyScope.ts; the UI only
 * hides controls, the backend enforces every rule.
 */

/** Mirrors backend HIERARCHY_MANAGE_ROLES. */
export const HIERARCHY_MANAGE_ROLES = ['super_admin', 'admin', 'engineer'] as const;
export const canManageHierarchy = (role: string | null | undefined): boolean =>
  !!role && (HIERARCHY_MANAGE_ROLES as readonly string[]).includes(role);

export const HIERARCHY_STATUSES = ['active', 'inactive'] as const;
export type HierarchyStatus = (typeof HIERARCHY_STATUSES)[number];
/** Filter value for controllers with no linked project (unassigned or legacy text label only). */
export const UNASSIGNED = 'none';
export const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,23}$/;

export interface NodeCounts {
  controllers: number; online: number; stale: number; offline: number; awaiting: number;
  activeAlarms: number; unacknowledgedAlarms: number;
}
export interface SiteNode {
  id: string; projectId: string; plantId: string; code: string; name: string; address: string | null;
  coordinates: { latitude: number; longitude: number } | null; status: HierarchyStatus; counts: NodeCounts;
}
export interface PlantNode {
  id: string; projectId: string; code: string; name: string; description: string | null; status: HierarchyStatus;
  counts: NodeCounts; sites: SiteNode[];
}
export interface ProjectNode {
  id: string; code: string; name: string; organization: string | null; description: string | null; status: HierarchyStatus;
  counts: NodeCounts; plants: PlantNode[];
}
export interface HierarchyTree { projects: ProjectNode[]; unassigned: NodeCounts; scope: 'all' | 'own' }

// ─── Safe parsing ─────────────────────────────────────────────────────────────

const str = (v: unknown, max = 500): string | null => (typeof v === 'string' && v.trim() ? v.slice(0, max) : null);
const int = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0);
const status = (v: unknown): HierarchyStatus => (v === 'inactive' ? 'inactive' : 'active');
const list = (v: unknown): Record<string, unknown>[] =>
  (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : []);

export const EMPTY_COUNTS: NodeCounts = { controllers: 0, online: 0, stale: 0, offline: 0, awaiting: 0, activeAlarms: 0, unacknowledgedAlarms: 0 };
export function pickCounts(raw: unknown): NodeCounts {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    controllers: int(r.controllers), online: int(r.online), stale: int(r.stale), offline: int(r.offline), awaiting: int(r.awaiting),
    activeAlarms: int(r.activeAlarms), unacknowledgedAlarms: int(r.unacknowledgedAlarms),
  };
}

function pickCoordinates(v: unknown): SiteNode['coordinates'] {
  if (!v || typeof v !== 'object') return null;
  const { latitude, longitude } = v as Record<string, unknown>;
  return typeof latitude === 'number' && typeof longitude === 'number' && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
    ? { latitude, longitude } : null;
}

/** Safe copy of the tree response; entries without ids are dropped. */
export function pickTree(raw: unknown): HierarchyTree {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const projects = list(r.projects).filter((p) => typeof p.id === 'string').map((p): ProjectNode => ({
    id: p.id as string, code: str(p.code, 24) ?? '', name: str(p.name, 80) ?? '', organization: str(p.organization, 120),
    description: str(p.description), status: status(p.status), counts: pickCounts(p.counts),
    plants: list(p.plants).filter((pl) => typeof pl.id === 'string').map((pl): PlantNode => ({
      id: pl.id as string, projectId: p.id as string, code: str(pl.code, 24) ?? '', name: str(pl.name, 80) ?? '',
      description: str(pl.description), status: status(pl.status), counts: pickCounts(pl.counts),
      sites: list(pl.sites).filter((s) => typeof s.id === 'string').map((s): SiteNode => ({
        id: s.id as string, projectId: p.id as string, plantId: pl.id as string, code: str(s.code, 24) ?? '', name: str(s.name, 120) ?? '',
        address: str(s.address, 300), coordinates: pickCoordinates(s.coordinates), status: status(s.status), counts: pickCounts(s.counts),
      })),
    })),
  }));
  return { projects, unassigned: pickCounts(r.unassigned), scope: r.scope === 'all' ? 'all' : 'own' };
}

// ─── Lookups ──────────────────────────────────────────────────────────────────

export const findProject = (t: HierarchyTree | null, id: string) => t?.projects.find((p) => p.id === id) ?? null;
export const findPlant = (t: HierarchyTree | null, id: string) => {
  for (const p of t?.projects ?? []) { const pl = p.plants.find((x) => x.id === id); if (pl) return pl; }
  return null;
};
export const findSite = (t: HierarchyTree | null, id: string) => {
  for (const p of t?.projects ?? []) for (const pl of p.plants) { const s = pl.sites.find((x) => x.id === id); if (s) return s; }
  return null;
};

/** Plants of the selected project (none for "all" or unassigned). */
export const plantsFor = (t: HierarchyTree | null, projectId: string): PlantNode[] =>
  (projectId && projectId !== UNASSIGNED ? findProject(t, projectId)?.plants ?? [] : []);
/** Sites of the selected plant, or of every plant of the selected project. */
export function sitesFor(t: HierarchyTree | null, projectId: string, plantId: string): SiteNode[] {
  if (plantId) return findPlant(t, plantId)?.sites ?? [];
  return plantsFor(t, projectId).flatMap((pl) => pl.sites);
}

// ─── Cascading scope (filters) ────────────────────────────────────────────────

/** '' = all at that level. projectId may be UNASSIGNED. */
export interface HierarchyScope { projectId: string; plantId: string; siteId: string }
export const EMPTY_SCOPE: HierarchyScope = { projectId: '', plantId: '', siteId: '' };

/**
 * Cascading change. Picking a project narrows (and resets) plant and site; picking a plant sets
 * its project and keeps the site only if it belongs; picking a site sets its plant and project.
 * Clearing a level clears the levels below it.
 */
export function changeScope(scope: HierarchyScope, level: keyof HierarchyScope, value: string, tree: HierarchyTree | null): HierarchyScope {
  if (level === 'projectId') return value === scope.projectId ? scope : { projectId: value, plantId: '', siteId: '' };
  if (level === 'plantId') {
    if (!value) return { ...scope, plantId: '', siteId: '' };
    const plant = findPlant(tree, value);
    if (!plant) return scope;
    const site = scope.siteId ? findSite(tree, scope.siteId) : null;
    return { projectId: plant.projectId, plantId: plant.id, siteId: site && site.plantId === plant.id ? site.id : '' };
  }
  if (!value) return { ...scope, siteId: '' };
  const site = findSite(tree, value);
  return site ? { projectId: site.projectId, plantId: site.plantId, siteId: site.id } : scope;
}

/** After a tree reload: drop selections that no longer exist (deleted, or outside scope). */
export function reconcileScope(scope: HierarchyScope, tree: HierarchyTree | null): HierarchyScope {
  if (!tree) return scope;
  const projectOk = !scope.projectId || scope.projectId === UNASSIGNED || !!findProject(tree, scope.projectId);
  if (!projectOk) return EMPTY_SCOPE;
  const plant = scope.plantId ? findPlant(tree, scope.plantId) : null;
  if (scope.plantId && (!plant || plant.projectId !== scope.projectId)) return { ...scope, plantId: '', siteId: '' };
  const site = scope.siteId ? findSite(tree, scope.siteId) : null;
  if (scope.siteId && (!site || site.plantId !== scope.plantId)) return { ...scope, siteId: '' };
  return scope;
}

export const isScoped = (s: HierarchyScope) => !!(s.projectId || s.plantId || s.siteId);

export interface HierarchyLink { projectId?: string | null; plantId?: string | null; siteId?: string | null }

/** Does a controller (by its registration links) fall inside the scope? Same rule as the backend filter. */
export function matchesScope(link: HierarchyLink | null | undefined, scope: HierarchyScope): boolean {
  if (scope.siteId) return link?.siteId === scope.siteId;
  if (scope.plantId) return link?.plantId === scope.plantId;
  if (scope.projectId === UNASSIGNED) return !link?.projectId;
  if (scope.projectId) return link?.projectId === scope.projectId;
  return true;
}

/** Query string for the backend filters (GET /api/controllers, /api/controllers/alarms). */
export function scopeQuery(scope: HierarchyScope): string {
  const q: string[] = [];
  if (scope.siteId) q.push(`siteId=${encodeURIComponent(scope.siteId)}`);
  else if (scope.plantId) q.push(`plantId=${encodeURIComponent(scope.plantId)}`);
  else if (scope.projectId) q.push(`projectId=${encodeURIComponent(scope.projectId)}`);
  return q.join('&');
}

/** "Alpha Project › North Plant › Village A", or null when unscoped. */
export function scopeLabel(scope: HierarchyScope, tree: HierarchyTree | null): string | null {
  if (scope.projectId === UNASSIGNED) return 'Not linked to a project';
  const parts = [
    scope.projectId ? findProject(tree, scope.projectId)?.name : null,
    scope.plantId ? findPlant(tree, scope.plantId)?.name : null,
    scope.siteId ? findSite(tree, scope.siteId)?.name : null,
  ].filter((x): x is string => !!x);
  return parts.length ? parts.join(' › ') : null;
}

// ─── Management forms ─────────────────────────────────────────────────────────

export type NodeKind = 'project' | 'plant' | 'site';
export interface NodeForm {
  code: string; name: string; status: HierarchyStatus;
  organization: string; description: string;      // project (description also plant)
  address: string; latitude: string; longitude: string;   // site
}
export type NodeFormErrors = Partial<Record<keyof NodeForm, string>>;
export const EMPTY_NODE_FORM: NodeForm = { code: '', name: '', status: 'active', organization: '', description: '', address: '', latitude: '', longitude: '' };

const NAME_MAX: Record<NodeKind, number> = { project: 80, plant: 80, site: 120 };

export function formFromNode(kind: NodeKind, n: ProjectNode | PlantNode | SiteNode): NodeForm {
  const f: NodeForm = { ...EMPTY_NODE_FORM, code: n.code, name: n.name, status: n.status };
  if (kind === 'project') { const p = n as ProjectNode; f.organization = p.organization ?? ''; f.description = p.description ?? ''; }
  if (kind === 'plant') f.description = (n as PlantNode).description ?? '';
  if (kind === 'site') {
    const s = n as SiteNode;
    f.address = s.address ?? '';
    f.latitude = s.coordinates ? String(s.coordinates.latitude) : '';
    f.longitude = s.coordinates ? String(s.coordinates.longitude) : '';
  }
  return f;
}

const coord = (raw: string): number | null | 'invalid' => {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : 'invalid';
};

/** Mirrors the backend rules. */
export function validateNodeForm(kind: NodeKind, f: NodeForm): NodeFormErrors {
  const e: NodeFormErrors = {};
  const code = f.code.trim().toUpperCase();
  if (!code) e.code = 'Code is required.';
  else if (!CODE_PATTERN.test(code)) e.code = '2–24 characters: letters, digits, - or _, starting with a letter or digit.';
  if (!f.name.trim()) e.name = 'Name is required.';
  else if (f.name.trim().length > NAME_MAX[kind]) e.name = `Maximum ${NAME_MAX[kind]} characters.`;
  if (kind === 'project' && f.organization.trim().length > 120) e.organization = 'Maximum 120 characters.';
  if (kind !== 'site' && f.description.trim().length > 500) e.description = 'Maximum 500 characters.';
  if (kind === 'site') {
    if (f.address.trim().length > 300) e.address = 'Maximum 300 characters.';
    const lat = coord(f.latitude);
    const lng = coord(f.longitude);
    if (lat === 'invalid' || (typeof lat === 'number' && (lat < -90 || lat > 90))) e.latitude = 'Latitude must be between -90 and 90.';
    if (lng === 'invalid' || (typeof lng === 'number' && (lng < -180 || lng > 180))) e.longitude = 'Longitude must be between -180 and 180.';
    if (!e.latitude && !e.longitude && (lat === null) !== (lng === null)) e[lat === null ? 'latitude' : 'longitude'] = 'Enter both latitude and longitude, or neither.';
  }
  return e;
}

const FIELDS: Record<NodeKind, Array<keyof NodeForm>> = {
  project: ['code', 'name', 'status', 'organization', 'description'],
  plant: ['code', 'name', 'status', 'description'],
  site: ['code', 'name', 'status', 'address'],
};

/**
 * Request body. Create: non-empty fields. Edit: changed fields only; a cleared optional text is
 * sent as null. Site coordinates are sent as a pair (null, null clears them).
 */
export function buildNodePayload(kind: NodeKind, f: NodeForm, initial?: NodeForm): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const val = (k: keyof NodeForm) => (k === 'code' ? f.code.trim().toUpperCase() : f[k].trim());
  for (const k of FIELDS[kind]) {
    const now = val(k);
    if (!initial) { if (now) out[k] = now; continue; }
    const before = k === 'code' ? initial.code.trim().toUpperCase() : initial[k].trim();
    if (now !== before) out[k] = now === '' && k !== 'code' && k !== 'name' ? null : now;
  }
  if (kind === 'site') {
    const lat = coord(f.latitude);
    const lng = coord(f.longitude);
    const changed = !initial || f.latitude.trim() !== initial.latitude.trim() || f.longitude.trim() !== initial.longitude.trim();
    if (changed && typeof lat === 'number' && typeof lng === 'number') { out.latitude = lat; out.longitude = lng; }
    else if (changed && initial && lat === null && lng === null) { out.latitude = null; out.longitude = null; }
  }
  return out;
}

/** Short "3 controllers · 1 online · 2 alarms" summary for a node. */
export function countsSummary(c: NodeCounts): string {
  if (!c.controllers) return 'No controllers';
  const parts = [`${c.controllers} controller${c.controllers === 1 ? '' : 's'}`, `${c.online} online`];
  if (c.offline + c.stale) parts.push(`${c.offline + c.stale} offline/late`);
  if (c.activeAlarms) parts.push(`${c.activeAlarms} active alarm${c.activeAlarms === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

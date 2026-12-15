/**
 * Project → Plant → Site hierarchy (Phase 2B): roles, read scope and controller assignment.
 *
 * Read scope (every authenticated user):
 *   - admin / super_admin: every project;
 *   - any other role: projects they created (`owner`) and the project assigned to their account
 *     (User.project, matched case-insensitively against the project name or code).
 * Plants and sites are visible exactly when their project is.
 * Writes (create / update / delete): HIERARCHY_MANAGE_ROLES, and only inside the caller's scope.
 *
 * Controller counts and alarms shown per node stay owner-scoped, like every 4G controller API:
 * the hierarchy never reveals another user's controllers.
 */
import mongoose, { Types } from 'mongoose';
import { Project } from '../models/Project';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';

export { HIERARCHY_STATUSES, type HierarchyStatus } from '../models/hierarchyStatus';

/** Who may create, edit and delete projects, plants and sites. Mirrored in frontend lib/hierarchy.ts. */
export const HIERARCHY_MANAGE_ROLES: readonly string[] = ['super_admin', 'admin', 'engineer'];
export const canManageHierarchy = (role: unknown): boolean => HIERARCHY_MANAGE_ROLES.includes(role as string);
const ALL_SCOPE_ROLES = ['super_admin', 'admin'];
export const seesAllProjects = (role: unknown): boolean => ALL_SCOPE_ROLES.includes(role as string);

/** Codes: 2–24 characters, upper case letters, digits, '-' and '_', starting with a letter or digit. */
export const HIERARCHY_CODE_REGEX = /^[A-Z0-9][A-Z0-9_-]{1,23}$/;
export const normalizeCode = (v: string) => v.trim().toUpperCase();
export const nameKeyOf = (name: string) => name.trim().toLowerCase();

/** Special filter value: controllers with no linked project (unassigned or legacy text label only). */
export const UNASSIGNED = 'none';

interface ScopeUser { _id: Types.ObjectId | string; role?: string; project?: string }

/**
 * IDs of the projects the user may see; `null` means every project (admins).
 * Two simple queries instead of $or keep this portable to the in-memory test models.
 */
export async function visibleProjectIds(user: ScopeUser): Promise<string[] | null> {
  if (seesAllProjects(user.role)) return null;
  const ids = new Set<string>();
  for (const p of await Project.find({ owner: user._id }).select('_id') as any[]) ids.add(String(p._id));
  const assigned = typeof user.project === 'string' ? user.project.trim() : '';
  if (assigned) {
    for (const p of await Project.find({ nameKey: nameKeyOf(assigned) }).select('_id') as any[]) ids.add(String(p._id));
    for (const p of await Project.find({ code: normalizeCode(assigned) }).select('_id') as any[]) ids.add(String(p._id));
  }
  return [...ids];
}

/** Mongo filter for the user's projects (apply to Project). */
export async function projectScopeFilter(user: ScopeUser): Promise<Record<string, unknown>> {
  const ids = await visibleProjectIds(user);
  return ids === null ? {} : { _id: { $in: ids } };
}

/** Mongo filter for plants / sites in the user's projects. */
export async function childScopeFilter(user: ScopeUser): Promise<Record<string, unknown>> {
  const ids = await visibleProjectIds(user);
  return ids === null ? {} : { projectId: { $in: ids } };
}

export async function canSeeProject(user: ScopeUser, projectId: unknown): Promise<boolean> {
  const ids = await visibleProjectIds(user);
  return ids === null || ids.includes(String(projectId));
}

// ─── Controller assignment ────────────────────────────────────────────────────

export interface AssignmentRequest {
  projectId?: string | null;
  plantId?: string | null;
  siteId?: string | null;
}

export interface ResolvedAssignment {
  project: { _id: Types.ObjectId; name: string } | null;
  plant: { _id: Types.ObjectId; name: string } | null;
  site: { _id: Types.ObjectId; name: string; coordinates?: { latitude: number; longitude: number } } | null;
}

export type AssignmentRejection = { status: number; code: string; message: string };

const isId = (v: unknown): v is string => typeof v === 'string' && mongoose.isValidObjectId(v);

/**
 * Resolve a (project, plant, site) triple for a controller. The lowest level given defines the
 * levels above it: a site implies its plant and project, a plant implies its project. Explicit
 * higher levels that do not match are refused (HIERARCHY_MISMATCH). Unknown or out-of-scope IDs
 * are refused without revealing whether they exist; inactive nodes cannot receive controllers
 * (unless `allowInactive`, used when an existing link is only being trimmed).
 */
export async function resolveAssignment(
  user: ScopeUser, req: AssignmentRequest, opts: { allowInactive?: boolean } = {},
): Promise<ResolvedAssignment | AssignmentRejection> {
  const out: ResolvedAssignment = { project: null, plant: null, site: null };
  const unknown = (level: string): AssignmentRejection =>
    ({ status: 400, code: `UNKNOWN_${level.toUpperCase()}`, message: `Unknown ${level}. Choose one from the list.` });
  const mismatch: AssignmentRejection = { status: 400, code: 'HIERARCHY_MISMATCH', message: 'The selected project, plant and site do not belong together.' };
  const inactive = (level: string, name: string): AssignmentRejection =>
    ({ status: 409, code: 'HIERARCHY_INACTIVE', message: `${level} "${name}" is inactive and cannot receive controllers.` });

  let projectId = req.projectId ?? null;
  let plantId = req.plantId ?? null;
  if (req.siteId) {
    if (!isId(req.siteId)) return unknown('site');
    const site: any = await Site.findById(req.siteId);
    if (!site) return unknown('site');
    if (plantId && String(site.plantId) !== plantId) return mismatch;
    if (projectId && String(site.projectId) !== projectId) return mismatch;
    plantId = String(site.plantId);
    projectId = String(site.projectId);
    out.site = site;
  }
  if (plantId) {
    if (!isId(plantId)) return unknown('plant');
    const plant: any = await Plant.findById(plantId);
    if (!plant) return unknown('plant');
    if (projectId && String(plant.projectId) !== projectId) return mismatch;
    projectId = String(plant.projectId);
    out.plant = plant;
  }
  if (projectId) {
    if (!isId(projectId)) return unknown('project');
    const project: any = await Project.findById(projectId);
    if (!project || !(await canSeeProject(user, project._id))) return unknown(out.site ? 'site' : out.plant ? 'plant' : 'project');
    out.project = project;
  }
  // Keeping an existing link (e.g. only clearing a lower level) is allowed on inactive nodes.
  if (opts.allowInactive) return out;
  for (const [level, node] of [['Project', out.project], ['Plant', out.plant], ['Site', out.site]] as const) {
    if (node && (node as any).status === 'inactive') return inactive(level, (node as any).name);
  }
  return out;
}

/** Hierarchy query filters for controllers (`projectId` may be UNASSIGNED). 400 on a bad id. */
export function controllerHierarchyFilter(q: Record<string, unknown>): { ok: true; filter: Record<string, unknown> } | { ok: false; error: string } {
  const filter: Record<string, unknown> = {};
  const fields = [['projectId', 'controller.registration.projectId'], ['plantId', 'controller.registration.plantId'], ['siteId', 'controller.registration.siteId']] as const;
  for (const [param, path] of fields) {
    const raw = q[param];
    if (raw === undefined || raw === '') continue;
    if (typeof raw !== 'string') return { ok: false, error: `${param} must be a single id` };
    if (param === 'projectId' && raw === UNASSIGNED) { filter[path] = { $exists: false }; continue; }
    if (!mongoose.isValidObjectId(raw)) return { ok: false, error: `${param} must be an id${param === 'projectId' ? ` or "${UNASSIGNED}"` : ''}` };
    filter[path] = raw;
  }
  return { ok: true, filter };
}

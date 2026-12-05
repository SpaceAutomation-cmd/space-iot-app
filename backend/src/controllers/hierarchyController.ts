/**
 * /api/hierarchy — Projects, Plants and Sites (Phase 2B).
 *
 * Read: any authenticated user, within their scope (services/hierarchyScope.ts).
 * Create / update / delete: HIERARCHY_MANAGE_ROLES (super_admin, admin, engineer), also only
 * inside the caller's scope; anything outside it is 404 (existence is not revealed).
 * Deleting a node that still has children or assigned controllers is refused with 409.
 * Every write is audited (module `hierarchy`) with sanitized before/after snapshots.
 * Renames are copied to the linked controllers' display labels (registration.project /
 * plantName / siteName), so legacy screens and exports keep showing the current names.
 */
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { Project } from '../models/Project';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import { NetworkDevice } from '../models/NetworkDevice';
import { Alarm } from '../models/Alarm';
import {
  HIERARCHY_CODE_REGEX, HIERARCHY_STATUSES, canSeeProject, childScopeFilter, nameKeyOf, normalizeCode, projectScopeFilter,
} from '../services/hierarchyScope';
import { controllerService } from '../services/controllerService';
import { auditSnapshot } from '../utils/auditSanitize';
import { logActivity } from '../utils/logActivity';

// ─── Validation ──────────────────────────────────────────────────────────────

const isBlank = (v: unknown) => typeof v === 'string' && v.trim() === '';
const blankToNull = (v: unknown) => (isBlank(v) ? null : v);
const code = z.string().trim().transform(normalizeCode).pipe(z.string().regex(
  HIERARCHY_CODE_REGEX, 'Code must be 2–24 characters: letters, digits, - or _, starting with a letter or digit',
));
const name = (max: number) => z.string().trim().min(1, 'Name is required').max(max);
const optText = (max: number) => z.preprocess(blankToNull, z.union([z.null(), z.string().trim().max(max)]).optional());
const status = z.enum(HIERARCHY_STATUSES, { error: 'Status must be active or inactive' });
const objectId = (label: string) => z.string().refine((v) => mongoose.isValidObjectId(v), `${label} must be an id`);
const coord = (min: number, max: number) => z.preprocess(blankToNull, z.union([z.null(), z.number().min(min).max(max)]).optional());

const projectCreate = z.object({
  code, name: name(80), organization: optText(120), description: optText(500), status: status.optional(),
}).strict();
const projectUpdate = projectCreate.partial().strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'No changes supplied' });

const plantCreate = z.object({
  projectId: objectId('projectId'), code, name: name(80), description: optText(500), status: status.optional(),
}).strict();
// projectId is immutable: not accepted on update (strict → 400).
const plantUpdate = plantCreate.omit({ projectId: true }).partial().strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'No changes supplied' });

const bothOrNeither = (b: { latitude?: number | null; longitude?: number | null }) =>
  (b.latitude === undefined) === (b.longitude === undefined) && (b.latitude === null) === (b.longitude === null);
const siteFields = {
  code, name: name(120), address: optText(300),
  latitude: coord(-90, 90), longitude: coord(-180, 180), status: status.optional(),
};
const siteCreate = z.object({ plantId: objectId('plantId'), projectId: objectId('projectId').optional(), ...siteFields }).strict()
  .refine(bothOrNeither, { message: 'Latitude and longitude must be given together', path: ['latitude'] });
// projectId / plantId are immutable on update.
const siteUpdate = z.object(siteFields).partial().strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'No changes supplied' })
  .refine(bothOrNeither, { message: 'Latitude and longitude must be changed together', path: ['latitude'] });

type Rejection = { status: number; code: string; message: string };
const send = (res: Response, r: Rejection) => res.status(r.status).json({ error: r.message, message: r.message, code: r.code });
const invalid = (res: Response, err: z.ZodError) => {
  const first = err.issues[0];
  return send(res, { status: 400, code: 'VALIDATION_ERROR', message: first ? `${first.path.join('.') || 'body'}: ${first.message}` : 'Invalid request' });
};
const notFound = (what: string): Rejection => ({ status: 404, code: 'NOT_FOUND', message: `${what} not found` });

// ─── Public shapes ───────────────────────────────────────────────────────────

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
export const publicProject = (p: any) => ({
  id: String(p._id), code: p.code, name: p.name, organization: p.organization ?? null, description: p.description ?? null,
  status: p.status ?? 'active', createdAt: iso(p.createdAt), updatedAt: iso(p.updatedAt),
});
export const publicPlant = (p: any) => ({
  id: String(p._id), projectId: String(p.projectId), code: p.code, name: p.name, description: p.description ?? null,
  status: p.status ?? 'active', createdAt: iso(p.createdAt), updatedAt: iso(p.updatedAt),
});
export const publicSite = (s: any) => ({
  id: String(s._id), projectId: String(s.projectId), plantId: String(s.plantId), code: s.code, name: s.name,
  address: s.address ?? null,
  coordinates: s.coordinates && typeof s.coordinates.latitude === 'number'
    ? { latitude: s.coordinates.latitude, longitude: s.coordinates.longitude } : null,
  status: s.status ?? 'active', createdAt: iso(s.createdAt), updatedAt: iso(s.updatedAt),
});

const PROJECT_AUDIT = ['code', 'name', 'organization', 'description', 'status'] as const;
const PLANT_AUDIT = ['projectId', 'code', 'name', 'description', 'status'] as const;
const SITE_AUDIT = ['projectId', 'plantId', 'code', 'name', 'address', 'coordinates', 'status'] as const;

// ─── Helpers ─────────────────────────────────────────────────────────────────

const count = async (model: any, filter: Record<string, unknown>) => (await model.find(filter).select('_id')).length;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function loadProject(req: Request, id: string): Promise<any | null> {
  if (!mongoose.isValidObjectId(id)) return null;
  const p: any = await Project.findById(id);
  return p && (await canSeeProject(req.user, p._id)) ? p : null;
}
async function loadPlant(req: Request, id: string): Promise<any | null> {
  if (!mongoose.isValidObjectId(id)) return null;
  const p: any = await Plant.findById(id);
  return p && (await canSeeProject(req.user, p.projectId)) ? p : null;
}
async function loadSite(req: Request, id: string): Promise<any | null> {
  if (!mongoose.isValidObjectId(id)) return null;
  const s: any = await Site.findById(id);
  return s && (await canSeeProject(req.user, s.projectId)) ? s : null;
}

const duplicate = (err: any, fallback: string): Rejection | null =>
  err?.code === 11000 ? { status: 409, code: 'DUPLICATE', message: fallback } : null;

/** Copy a renamed node's name to its controllers' display labels. */
async function syncControllerLabels(path: 'projectId' | 'plantId' | 'siteId', id: unknown, label: 'project' | 'plantName' | 'siteName', value: string) {
  await NetworkDevice.updateMany(
    { [`controller.registration.${path}`]: id },
    { $set: { [`controller.registration.${label}`]: value } },
  );
}

/** Generic error wrapper: logs server-side, returns a plain 500 (no internals). */
const handler = (name: string, fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
  try { await fn(req, res); } catch (error) {
    console.error(`${name} error:`, error);
    if (!res.headersSent) res.status(500).json({ error: 'Request failed' });
  }
};

// ─── Projects ────────────────────────────────────────────────────────────────

export const listProjects = handler('listProjects', async (req, res) => {
  const rows = await Project.find(await projectScopeFilter(req.user)).sort({ name: 1 });
  res.json({ projects: (rows as any[]).map(publicProject) });
});

export const getProject = handler('getProject', async (req, res) => {
  const p = await loadProject(req, req.params.id);
  if (!p) return send(res, notFound('Project'));
  res.json({ project: publicProject(p) });
});

export const createProject = handler('createProject', async (req, res) => {
  const parsed = projectCreate.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  const b = parsed.data;
  if (await Project.findOne({ code: b.code })) return send(res, { status: 409, code: 'DUPLICATE_CODE', message: `Project code ${b.code} is already used.` });
  if (await Project.findOne({ nameKey: nameKeyOf(b.name) })) return send(res, { status: 409, code: 'DUPLICATE_NAME', message: `A project named "${b.name}" already exists.` });
  let p: any;
  try {
    p = await Project.create({
      code: b.code, name: b.name, nameKey: nameKeyOf(b.name), status: b.status ?? 'active', owner: req.user._id,
      ...(b.organization ? { organization: b.organization } : {}), ...(b.description ? { description: b.description } : {}),
    });
  } catch (err) {
    const dup = duplicate(err, 'This project code or name is already used.');
    if (dup) return send(res, dup);
    throw err;
  }
  void logActivity(req.user, 'HIERARCHY_PROJECT_CREATED', 'hierarchy', p.name, String(p._id), { code: p.code }, { after: auditSnapshot(p, PROJECT_AUDIT) });
  res.status(201).json({ project: publicProject(p) });
});

export const updateProject = handler('updateProject', async (req, res) => {
  const parsed = projectUpdate.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  const p = await loadProject(req, req.params.id);
  if (!p) return send(res, notFound('Project'));
  const b = parsed.data;
  if (b.code && b.code !== p.code && (await Project.findOne({ code: b.code }))) {
    return send(res, { status: 409, code: 'DUPLICATE_CODE', message: `Project code ${b.code} is already used.` });
  }
  if (b.name && nameKeyOf(b.name) !== p.nameKey) {
    const other: any = await Project.findOne({ nameKey: nameKeyOf(b.name) });
    if (other && String(other._id) !== String(p._id)) return send(res, { status: 409, code: 'DUPLICATE_NAME', message: `A project named "${b.name}" already exists.` });
  }
  const before = auditSnapshot(p, PROJECT_AUDIT);
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  if (b.code !== undefined) $set.code = b.code;
  if (b.name !== undefined) { $set.name = b.name; $set.nameKey = nameKeyOf(b.name); }
  if (b.status !== undefined) $set.status = b.status;
  for (const k of ['organization', 'description'] as const) {
    if (b[k] === null) $unset[k] = ''; else if (b[k] !== undefined) $set[k] = b[k];
  }
  try {
    await Project.updateOne({ _id: p._id }, { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) });
  } catch (err) {
    const dup = duplicate(err, 'This project code or name is already used.');
    if (dup) return send(res, dup);
    throw err;
  }
  const updated: any = await Project.findById(p._id);
  if (b.name !== undefined && b.name !== before.name) await syncControllerLabels('projectId', p._id, 'project', b.name);
  void logActivity(req.user, 'HIERARCHY_PROJECT_UPDATED', 'hierarchy', updated.name, String(p._id), { code: updated.code },
    { before, after: auditSnapshot(updated, PROJECT_AUDIT) });
  res.json({ project: publicProject(updated) });
});

export const deleteProject = handler('deleteProject', async (req, res) => {
  const p = await loadProject(req, req.params.id);
  if (!p) return send(res, notFound('Project'));
  const [plants, sites, controllers] = await Promise.all([
    count(Plant, { projectId: p._id }), count(Site, { projectId: p._id }),
    count(NetworkDevice, { 'controller.registration.projectId': p._id }),
  ]);
  if (plants || sites || controllers) {
    const parts = [plants && plural(plants, 'plant'), sites && plural(sites, 'site'), controllers && plural(controllers, 'assigned controller')].filter(Boolean);
    return res.status(409).json({
      error: 'Project is not empty', code: 'HAS_DEPENDENTS', dependents: { plants, sites, controllers },
      message: `Project "${p.name}" still has ${parts.join(', ')}. Delete or reassign them first.`,
    });
  }
  await Project.deleteOne({ _id: p._id });
  void logActivity(req.user, 'HIERARCHY_PROJECT_DELETED', 'hierarchy', p.name, String(p._id), { code: p.code }, { before: auditSnapshot(p, PROJECT_AUDIT) });
  res.json({ message: 'Project deleted', id: String(p._id) });
});

// ─── Plants ──────────────────────────────────────────────────────────────────

export const listPlants = handler('listPlants', async (req, res) => {
  const filter: Record<string, unknown> = await childScopeFilter(req.user);
  if (req.query.projectId !== undefined) {
    const pid = String(req.query.projectId);
    if (!mongoose.isValidObjectId(pid)) return send(res, { status: 400, code: 'VALIDATION_ERROR', message: 'projectId must be an id' });
    if (!(await canSeeProject(req.user, pid))) return res.json({ plants: [] });
    filter.projectId = pid;
  }
  const rows = await Plant.find(filter).sort({ name: 1 });
  res.json({ plants: (rows as any[]).map(publicPlant) });
});

export const getPlant = handler('getPlant', async (req, res) => {
  const p = await loadPlant(req, req.params.id);
  if (!p) return send(res, notFound('Plant'));
  res.json({ plant: publicPlant(p) });
});

export const createPlant = handler('createPlant', async (req, res) => {
  const parsed = plantCreate.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  const b = parsed.data;
  const project = await loadProject(req, b.projectId);
  if (!project) return send(res, { status: 400, code: 'UNKNOWN_PROJECT', message: 'Unknown project. Choose one from the list.' });
  if (await Plant.findOne({ projectId: project._id, code: b.code })) {
    return send(res, { status: 409, code: 'DUPLICATE_CODE', message: `Plant code ${b.code} is already used in project "${project.name}".` });
  }
  let p: any;
  try {
    p = await Plant.create({ projectId: project._id, code: b.code, name: b.name, status: b.status ?? 'active', ...(b.description ? { description: b.description } : {}) });
  } catch (err) {
    const dup = duplicate(err, 'This plant code is already used in the project.');
    if (dup) return send(res, dup);
    throw err;
  }
  void logActivity(req.user, 'HIERARCHY_PLANT_CREATED', 'hierarchy', p.name, String(p._id), { code: p.code, project: project.name }, { after: auditSnapshot(p, PLANT_AUDIT) });
  res.status(201).json({ plant: publicPlant(p) });
});

export const updatePlant = handler('updatePlant', async (req, res) => {
  const parsed = plantUpdate.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  const p = await loadPlant(req, req.params.id);
  if (!p) return send(res, notFound('Plant'));
  const b = parsed.data;
  if (b.code && b.code !== p.code) {
    const other: any = await Plant.findOne({ projectId: p.projectId, code: b.code });
    if (other) return send(res, { status: 409, code: 'DUPLICATE_CODE', message: `Plant code ${b.code} is already used in this project.` });
  }
  const before = auditSnapshot(p, PLANT_AUDIT);
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  if (b.code !== undefined) $set.code = b.code;
  if (b.name !== undefined) $set.name = b.name;
  if (b.status !== undefined) $set.status = b.status;
  if (b.description === null) $unset.description = ''; else if (b.description !== undefined) $set.description = b.description;
  try {
    await Plant.updateOne({ _id: p._id }, { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) });
  } catch (err) {
    const dup = duplicate(err, 'This plant code is already used in the project.');
    if (dup) return send(res, dup);
    throw err;
  }
  const updated: any = await Plant.findById(p._id);
  if (b.name !== undefined && b.name !== before.name) await syncControllerLabels('plantId', p._id, 'plantName', b.name);
  void logActivity(req.user, 'HIERARCHY_PLANT_UPDATED', 'hierarchy', updated.name, String(p._id), { code: updated.code },
    { before, after: auditSnapshot(updated, PLANT_AUDIT) });
  res.json({ plant: publicPlant(updated) });
});

export const deletePlant = handler('deletePlant', async (req, res) => {
  const p = await loadPlant(req, req.params.id);
  if (!p) return send(res, notFound('Plant'));
  const [sites, controllers] = await Promise.all([
    count(Site, { plantId: p._id }), count(NetworkDevice, { 'controller.registration.plantId': p._id }),
  ]);
  if (sites || controllers) {
    const parts = [sites && plural(sites, 'site'), controllers && plural(controllers, 'assigned controller')].filter(Boolean);
    return res.status(409).json({
      error: 'Plant is not empty', code: 'HAS_DEPENDENTS', dependents: { sites, controllers },
      message: `Plant "${p.name}" still has ${parts.join(' and ')}. Delete or reassign them first.`,
    });
  }
  await Plant.deleteOne({ _id: p._id });
  void logActivity(req.user, 'HIERARCHY_PLANT_DELETED', 'hierarchy', p.name, String(p._id), { code: p.code }, { before: auditSnapshot(p, PLANT_AUDIT) });
  res.json({ message: 'Plant deleted', id: String(p._id) });
});

// ─── Sites ───────────────────────────────────────────────────────────────────

export const listSites = handler('listSites', async (req, res) => {
  const filter: Record<string, unknown> = await childScopeFilter(req.user);
  for (const key of ['projectId', 'plantId'] as const) {
    if (req.query[key] === undefined) continue;
    const v = String(req.query[key]);
    if (!mongoose.isValidObjectId(v)) return send(res, { status: 400, code: 'VALIDATION_ERROR', message: `${key} must be an id` });
    if (key === 'projectId' && !(await canSeeProject(req.user, v))) return res.json({ sites: [] });
    filter[key] = v;   // plantId: sites still carry the visible-projects filter from the scope
  }
  const rows = await Site.find(filter).sort({ name: 1 });
  res.json({ sites: (rows as any[]).map(publicSite) });
});

export const getSite = handler('getSite', async (req, res) => {
  const s = await loadSite(req, req.params.id);
  if (!s) return send(res, notFound('Site'));
  res.json({ site: publicSite(s) });
});

export const createSite = handler('createSite', async (req, res) => {
  const parsed = siteCreate.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  const b = parsed.data;
  const plant = await loadPlant(req, b.plantId);
  if (!plant) return send(res, { status: 400, code: 'UNKNOWN_PLANT', message: 'Unknown plant. Choose one from the list.' });
  if (b.projectId && b.projectId !== String(plant.projectId)) {
    return send(res, { status: 400, code: 'HIERARCHY_MISMATCH', message: 'The selected plant does not belong to the selected project.' });
  }
  if (await Site.findOne({ projectId: plant.projectId, code: b.code })) {
    return send(res, { status: 409, code: 'DUPLICATE_CODE', message: `Site code ${b.code} is already used in this project.` });
  }
  let s: any;
  try {
    s = await Site.create({
      projectId: plant.projectId, plantId: plant._id, code: b.code, name: b.name, status: b.status ?? 'active',
      ...(b.address ? { address: b.address } : {}),
      ...(typeof b.latitude === 'number' && typeof b.longitude === 'number' ? { coordinates: { latitude: b.latitude, longitude: b.longitude } } : {}),
    });
  } catch (err) {
    const dup = duplicate(err, 'This site code is already used in the project.');
    if (dup) return send(res, dup);
    throw err;
  }
  void logActivity(req.user, 'HIERARCHY_SITE_CREATED', 'hierarchy', s.name, String(s._id), { code: s.code, plant: plant.name }, { after: auditSnapshot(s, SITE_AUDIT) });
  res.status(201).json({ site: publicSite(s) });
});

export const updateSite = handler('updateSite', async (req, res) => {
  const parsed = siteUpdate.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  const s = await loadSite(req, req.params.id);
  if (!s) return send(res, notFound('Site'));
  const b = parsed.data;
  if (b.code && b.code !== s.code) {
    const other: any = await Site.findOne({ projectId: s.projectId, code: b.code });
    if (other) return send(res, { status: 409, code: 'DUPLICATE_CODE', message: `Site code ${b.code} is already used in this project.` });
  }
  const before = auditSnapshot(s, SITE_AUDIT);
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  if (b.code !== undefined) $set.code = b.code;
  if (b.name !== undefined) $set.name = b.name;
  if (b.status !== undefined) $set.status = b.status;
  if (b.address === null) $unset.address = ''; else if (b.address !== undefined) $set.address = b.address;
  if (b.latitude === null) $unset.coordinates = '';
  else if (typeof b.latitude === 'number' && typeof b.longitude === 'number') $set.coordinates = { latitude: b.latitude, longitude: b.longitude };
  try {
    await Site.updateOne({ _id: s._id }, { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) });
  } catch (err) {
    const dup = duplicate(err, 'This site code is already used in the project.');
    if (dup) return send(res, dup);
    throw err;
  }
  const updated: any = await Site.findById(s._id);
  if (b.name !== undefined && b.name !== before.name) await syncControllerLabels('siteId', s._id, 'siteName', b.name);
  void logActivity(req.user, 'HIERARCHY_SITE_UPDATED', 'hierarchy', updated.name, String(s._id), { code: updated.code },
    { before, after: auditSnapshot(updated, SITE_AUDIT) });
  res.json({ site: publicSite(updated) });
});

export const deleteSite = handler('deleteSite', async (req, res) => {
  const s = await loadSite(req, req.params.id);
  if (!s) return send(res, notFound('Site'));
  const controllers = await count(NetworkDevice, { 'controller.registration.siteId': s._id });
  if (controllers) {
    return res.status(409).json({
      error: 'Site is not empty', code: 'HAS_DEPENDENTS', dependents: { controllers },
      message: `Site "${s.name}" still has ${plural(controllers, 'assigned controller')}. Reassign them first.`,
    });
  }
  await Site.deleteOne({ _id: s._id });
  void logActivity(req.user, 'HIERARCHY_SITE_DELETED', 'hierarchy', s.name, String(s._id), { code: s.code }, { before: auditSnapshot(s, SITE_AUDIT) });
  res.json({ message: 'Site deleted', id: String(s._id) });
});

// ─── Tree ────────────────────────────────────────────────────────────────────

export interface NodeCounts {
  controllers: number;
  online: number;
  stale: number;
  offline: number;
  awaiting: number;
  activeAlarms: number;
  unacknowledgedAlarms: number;
}
const emptyCounts = (): NodeCounts => ({ controllers: 0, online: 0, stale: 0, offline: 0, awaiting: 0, activeAlarms: 0, unacknowledgedAlarms: 0 });

/**
 * GET /api/hierarchy/tree — Project → Plant → Site with per-node counts of the CALLER'S
 * controllers (link state from live telemetry) and their open alarms. `unassigned` counts the
 * caller's controllers that are not linked to a visible project (including legacy text labels).
 */
export const getHierarchyTree = handler('getHierarchyTree', async (req, res) => {
  const scopeFilter = await projectScopeFilter(req.user);
  const projects = await Project.find(scopeFilter).sort({ name: 1 }) as any[];
  const ids = projects.map((p) => String(p._id));
  const [plants, sites, devices, alarms] = await Promise.all([
    ids.length ? Plant.find({ projectId: { $in: ids } }).sort({ name: 1 }) : Promise.resolve([]),
    ids.length ? Site.find({ projectId: { $in: ids } }).sort({ name: 1 }) : Promise.resolve([]),
    NetworkDevice.find({ owner: req.user._id, 'controller.controllerId': { $exists: true } }),
    Alarm.find({ owner: req.user._id, sourceType: 'controller', open: true }).select('sourceId active acknowledged'),
  ]) as [any[], any[], any[], any[]];

  const counts = new Map<string, NodeCounts>();
  const bump = (key: string, fn: (c: NodeCounts) => void) => {
    if (!counts.has(key)) counts.set(key, emptyCounts());
    fn(counts.get(key) as NodeCounts);
  };
  const projectSet = new Set(ids);
  const deviceKeys = new Map<string, string[]>();
  for (const d of devices) {
    const reg = d.controller?.registration ?? {};
    const pid = reg.projectId ? String(reg.projectId) : null;
    const keys = pid && projectSet.has(pid)
      ? [`project:${pid}`, ...(reg.plantId ? [`plant:${reg.plantId}`] : []), ...(reg.siteId ? [`site:${reg.siteId}`] : [])]
      : ['unassigned'];
    deviceKeys.set(String(d._id), keys);
    const link = controllerService.snapshot(d).linkState;
    for (const k of keys) {
      bump(k, (c) => {
        c.controllers += 1;
        if (link === 'live') c.online += 1;
        else if (link === 'stale') c.stale += 1;
        else if (link === 'offline') c.offline += 1;
        else c.awaiting += 1;
      });
    }
  }
  for (const a of alarms) {
    for (const k of deviceKeys.get(String(a.sourceId)) ?? []) {
      bump(k, (c) => {
        if (a.active) c.activeAlarms += 1;
        if (!a.acknowledged) c.unacknowledgedAlarms += 1;
      });
    }
  }
  const countsOf = (key: string) => counts.get(key) ?? emptyCounts();

  res.json({
    projects: projects.map((p) => ({
      ...publicProject(p),
      counts: countsOf(`project:${p._id}`),
      plants: plants.filter((pl) => String(pl.projectId) === String(p._id)).map((pl) => ({
        ...publicPlant(pl),
        counts: countsOf(`plant:${pl._id}`),
        sites: sites.filter((s) => String(s.plantId) === String(pl._id)).map((s) => ({ ...publicSite(s), counts: countsOf(`site:${s._id}`) })),
      })),
    })),
    unassigned: countsOf('unassigned'),
    scope: scopeFilter._id ? 'own' : 'all',
  });
});

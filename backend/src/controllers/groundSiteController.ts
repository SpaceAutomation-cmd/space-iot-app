import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { GroundSite, IGroundSite, validateGroundCoordinates } from '../models/GroundSite';
import { User } from '../models/User';
import { Project } from '../models/Project';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import { normalizeSiteTopic } from '../services/groundMonitoringMqttService';
import { groundSiteViewerFilter, seesAllGroundSites, syncGroundSiteRegistry } from '../services/groundSiteAccess';
import { canSeeProject } from '../services/hierarchyScope';
import { getGroundMonitoringService } from './groundMonitoringController';
import { logActivity } from '../utils/logActivity';
import { adoptSiteCalibration } from '../services/groundCalibrationStore';

/**
 * /api/ground-monitoring/sites — the per-customer Ground Monitoring site registry (models/GroundSite.ts).
 *
 *   GET    /sites        the sites the caller may view: owned or granted through allowedUsers (admin /
 *                         super_admin: every site; ?owner=<userId> filters); `shared: true` marks a
 *                         site the caller only views (not the owner, so no edit / delete),
 *                         each with ownerName / ownerEmail, coordinates and the latest live
 *                         telemetry the backend holds (null when none since start-up); admins also get `unregistered`, live or
 *                         dropped site topics not in the registry (for the "Register" shortcut)
 *   POST   /sites        { siteTopic, displayName?, enabled?, owner?, projectId?, plantId?, hierarchySiteId?, coordinates? }
 *   PATCH  /sites/:id    { displayName?, enabled?, owner?, projectId?, plantId?, hierarchySiteId?, coordinates? }
 *                         coordinates = { latitude, longitude } (both, WGS-84) or null / {} to clear
 *   DELETE /sites/:id
 *
 * Writes: engineer / admin / super_admin (routes/groundMonitoringRoutes.ts). An engineer registers
 * sites for themselves and edits only their own (a site shared with them through allowedUsers is
 * view only); admins may assign any active user as owner. Who may view a site (allowedUsers) is
 * managed only from the Admin Panel (controllers/groundSiteAccessController.ts).
 * siteTopic is immutable (delete and re-register to move a device). Every write is audited
 * (GROUND_SITE_CREATED / _UPDATED / _DELETED) and refreshes the live allowlist at once.
 */

const objectId = z.string().refine((v) => mongoose.isValidObjectId(v), 'must be an id');
const nullableId = objectId.nullable().optional();
const links = { projectId: nullableId, plantId: nullableId, hierarchySiteId: nullableId };
/** Shape only; ranges and "both or neither" are checked by validateGroundCoordinates. */
const coordinates = z.union([z.null(), z.object({ latitude: z.number().nullable().optional(), longitude: z.number().nullable().optional() }).strict()]).optional();
const createBody = z.object({
  siteTopic: z.string().max(200),
  displayName: z.string().trim().max(120).optional(),
  enabled: z.boolean().optional(),
  owner: objectId.optional(),
  coordinates,
  ...links,
}).strict();
const updateBody = z.object({
  displayName: z.string().trim().max(120).optional(),
  enabled: z.boolean().optional(),
  owner: objectId.optional(),
  coordinates,
  ...links,
}).strict();

const bad = (res: Response, message: string, code = 'VALIDATION_ERROR') => res.status(400).json({ error: 'Invalid request', message, code });
const notFound = (res: Response) => res.status(404).json({ error: 'Site not found', message: 'No such Ground Monitoring site.', code: 'SITE_NOT_FOUND' });
const issueText = (e: z.ZodError) => { const i = e.issues[0]; return i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid body'; };

function view(doc: any) {
  const id = (v: unknown) => (v ? String(v) : null);
  return {
    id: String(doc._id), siteTopic: doc.siteTopic, siteId: doc.siteId, displayName: doc.displayName ?? '',
    enabled: doc.enabled !== false, owner: id(doc.owner),
    projectId: id(doc.projectId), plantId: id(doc.plantId), hierarchySiteId: id(doc.hierarchySiteId),
    coordinates: doc.coordinates && Number.isFinite(doc.coordinates.latitude) && Number.isFinite(doc.coordinates.longitude)
      ? { latitude: doc.coordinates.latitude, longitude: doc.coordinates.longitude } : null,
    createdAt: doc.createdAt ?? null, updatedAt: doc.updatedAt ?? null,
  };
}

/** Owner to store: self unless an admin names another active user. Returns an error message instead. */
async function resolveOwner(req: Request, requested: string | undefined): Promise<{ owner: mongoose.Types.ObjectId | string } | { error: string; status: number }> {
  const self = String(req.user!._id);
  if (!requested || requested === self) return { owner: req.user!._id };
  if (!seesAllGroundSites(req.user!.role)) return { error: 'Only administrators can register a site for another user.', status: 403 };
  const owner = await User.findById(requested).select({ _id: 1, isActive: 1 }).lean<{ _id: mongoose.Types.ObjectId; isActive?: boolean } | null>();
  if (!owner || owner.isActive === false) return { error: 'owner: no such active user', status: 400 };
  return { owner: owner._id };
}

/** Hierarchy link: each level must exist, be visible to the caller and belong to the level above. */
async function checkLinks(req: Request, l: { projectId?: string | null; plantId?: string | null; hierarchySiteId?: string | null }): Promise<string | null> {
  if (l.projectId && !(await Project.findById(l.projectId).select({ _id: 1 }))) return 'projectId: no such project';
  if (l.projectId && !(await canSeeProject(req.user as any, l.projectId))) return 'projectId: no such project';
  if (l.plantId) {
    if (!l.projectId) return 'plantId requires projectId';
    const plant = await Plant.findById(l.plantId).select({ projectId: 1 }).lean<{ projectId: unknown } | null>();
    if (!plant || String(plant.projectId) !== String(l.projectId)) return 'plantId: no such plant in that project';
  }
  if (l.hierarchySiteId) {
    if (!l.plantId) return 'hierarchySiteId requires plantId';
    const site = await Site.findById(l.hierarchySiteId).select({ plantId: 1 }).lean<{ plantId: unknown } | null>();
    if (!site || String(site.plantId) !== String(l.plantId)) return 'hierarchySiteId: no such site in that plant';
  }
  return null;
}

/** The site, if the caller may manage it (admins: any; engineers: their own). */
async function loadManagedSite(req: Request) {
  const id = String(req.params.id ?? '');
  if (!mongoose.isValidObjectId(id)) return null;
  const doc = await GroundSite.findById(id);
  if (!doc) return null;
  if (!seesAllGroundSites(req.user!.role) && String(doc.owner) !== String(req.user!._id)) return null;
  return doc;
}

export async function listGroundSites(req: Request, res: Response) {
  try {
    const filter: Record<string, unknown> = seesAllGroundSites(req.user!.role) ? {} : groundSiteViewerFilter(req.user!._id);
    const owner = req.query.owner;
    if (typeof owner === 'string' && owner) {
      if (!mongoose.isValidObjectId(owner)) return bad(res, 'owner must be a user id');
      if (seesAllGroundSites(req.user!.role)) filter.owner = owner;
    }
    const admin = seesAllGroundSites(req.user!.role);
    const docs = await GroundSite.find(filter).sort({ siteTopic: 1 }).limit(5000).lean() as any[];
    const service = getGroundMonitoringService();
    const live = new Map(service.knownSites().map((s) => [s.siteTopic, s]));
    const ownerIds = [...new Set(docs.map((d) => String(d.owner)).filter((v) => mongoose.isValidObjectId(v)))];
    const owners = new Map<string, { name?: string; email?: string }>();
    if (ownerIds.length) {
      const users = await User.find({ _id: { $in: ownerIds } }).select({ name: 1, email: 1 }).lean<Array<{ _id: unknown; name?: string; email?: string }>>();
      for (const u of users) owners.set(String(u._id), { name: u.name, email: u.email });
    }
    // Admins: sites heard from but not registered at all (an existing disabled entry is not offered again).
    const allTopics = admin && !filter.owner ? new Set(docs.map((d) => d.siteTopic as string))
      : admin ? new Set((await GroundSite.find({}).select({ siteTopic: 1 }).lean<Array<{ siteTopic: string }>>()).map((d) => d.siteTopic)) : null;
    res.set('Cache-Control', 'no-store');
    return res.json({
      prefix: service.prefix,
      requireRegistered: service.requireRegistered,
      sites: docs.map((d) => {
        // A site shared with a non-admin is view only, and its owner (another customer) is not disclosed.
        const shared = !admin && String(d.owner) !== String(req.user!._id);
        return {
        ...view(d),
        ...(shared ? { shared: true, owner: null } : {}),
        ownerName: shared ? null : owners.get(String(d.owner))?.name ?? null, ownerEmail: shared ? null : owners.get(String(d.owner))?.email ?? null,
        status: live.get(d.siteTopic)?.status ?? null, telemetryAt: live.get(d.siteTopic)?.telemetryAt ?? null,
        // Latest cached reading (since start-up; null = none received). Never filled in from history.
        telemetry: live.has(d.siteTopic) ? service.snapshot(d.siteTopic).telemetry : null,
        };
      }),
      ...(allTopics ? { unregistered: service.unregisteredSites().filter((s) => !allTopics.has(s.siteTopic)) } : {}),
    });
  } catch (error) {
    console.error('listGroundSites error:', error);
    return res.status(500).json({ error: 'Failed to list Ground Monitoring sites' });
  }
}

export async function createGroundSite(req: Request, res: Response) {
  try {
    const parsed = createBody.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, issueText(parsed.error));
    const b = parsed.data;
    const service = getGroundMonitoringService();
    const site = normalizeSiteTopic(b.siteTopic, service.prefix);
    if (!site) return bad(res, `siteTopic must be ${service.prefix}/<siteId> (letters, digits, ".", "_", "-").`, 'TOPIC_INVALID');
    const owner = await resolveOwner(req, b.owner);
    if ('error' in owner) return res.status(owner.status).json({ error: 'Invalid owner', message: owner.error, code: owner.status === 403 ? 'FORBIDDEN' : 'VALIDATION_ERROR' });
    const linkError = await checkLinks(req, b);
    if (linkError) return bad(res, linkError);
    const coords = validateGroundCoordinates(b.coordinates);
    if (!coords.ok) return bad(res, coords.message);
    if (await GroundSite.findOne({ siteTopic: site.siteTopic }).select({ _id: 1 })) {
      return res.status(409).json({ error: 'Site already registered', message: `${site.siteTopic} is already registered.`, code: 'SITE_EXISTS' });
    }
    let doc;
    try {
      doc = await GroundSite.create({
        siteTopic: site.siteTopic, siteId: site.siteId, owner: owner.owner, displayName: b.displayName || undefined,
        enabled: b.enabled ?? true, projectId: b.projectId ?? null, plantId: b.plantId ?? null, hierarchySiteId: b.hierarchySiteId ?? null,
        ...(coords.value ? { coordinates: coords.value } : {}),
        createdBy: req.user!._id,
      } as Partial<IGroundSite>);
    } catch (err) {
      if ((err as { code?: number })?.code === 11000) {
        return res.status(409).json({ error: 'Site already registered', message: `${site.siteTopic} is already registered.`, code: 'SITE_EXISTS' });
      }
      throw err;
    }
    await syncGroundSiteRegistry(service);
    void logActivity(req.user!, 'GROUND_SITE_CREATED', 'ground_monitoring', site.siteTopic, String(doc._id), {
      owner: String(owner.owner), enabled: b.enabled ?? true, ...(b.projectId ? { projectId: b.projectId } : {}),
      ...(coords.value ? { coordinates: coords.value } : {}),
    });
    return res.status(201).json({ site: view(doc) });
  } catch (error) {
    console.error('createGroundSite error:', error);
    return res.status(500).json({ error: 'Failed to register the site' });
  }
}

export async function updateGroundSite(req: Request, res: Response) {
  try {
    const parsed = updateBody.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, issueText(parsed.error));
    const b = parsed.data;
    const doc = await loadManagedSite(req);
    if (!doc) return notFound(res);
    const set: Record<string, unknown> = {};
    let clearCoordinates = false;
    if (b.coordinates !== undefined) {
      const coords = validateGroundCoordinates(b.coordinates);
      if (!coords.ok) return bad(res, coords.message);
      const had = !!doc.coordinates && Number.isFinite(doc.coordinates.latitude);
      if (coords.value) {
        if (!had || doc.coordinates!.latitude !== coords.value.latitude || doc.coordinates!.longitude !== coords.value.longitude) set.coordinates = coords.value;
      } else if (had) {
        clearCoordinates = true;
      }
    }
    if (b.displayName !== undefined) set.displayName = b.displayName;
    if (b.enabled !== undefined) set.enabled = b.enabled;
    if (b.owner !== undefined && b.owner !== String(doc.owner)) {
      if (!seesAllGroundSites(req.user!.role)) {
        return res.status(403).json({ error: 'Invalid owner', message: 'Only administrators can transfer a site to another user.', code: 'FORBIDDEN' });
      }
      const owner = await resolveOwner(req, b.owner);
      if ('error' in owner) return res.status(owner.status).json({ error: 'Invalid owner', message: owner.error, code: 'VALIDATION_ERROR' });
      set.owner = owner.owner;
    }
    if (b.projectId !== undefined || b.plantId !== undefined || b.hierarchySiteId !== undefined) {
      const next = {
        projectId: b.projectId !== undefined ? b.projectId : (doc.projectId ? String(doc.projectId) : null),
        plantId: b.plantId !== undefined ? b.plantId : (doc.plantId ? String(doc.plantId) : null),
        hierarchySiteId: b.hierarchySiteId !== undefined ? b.hierarchySiteId : (doc.hierarchySiteId ? String(doc.hierarchySiteId) : null),
      };
      const linkError = await checkLinks(req, next);
      if (linkError) return bad(res, linkError);
      Object.assign(set, next);
    }
    if (!Object.keys(set).length && !clearCoordinates) return res.json({ site: view(doc) });
    const update: Record<string, unknown> = {};
    if (Object.keys(set).length) update.$set = set;
    if (clearCoordinates) update.$unset = { coordinates: 1 };
    const updated = await GroundSite.findOneAndUpdate({ _id: doc._id }, update, { returnDocument: 'after' });
    // A transferred site keeps its saved calibration (services/groundCalibrationStore.ts).
    const calibration = set.owner ? await adoptSiteCalibration(doc.siteTopic, set.owner as mongoose.Types.ObjectId | string) : null;
    await syncGroundSiteRegistry(getGroundMonitoringService());
    void logActivity(req.user!, 'GROUND_SITE_UPDATED', 'ground_monitoring', doc.siteTopic, String(doc._id), {
      changes: {
        ...Object.fromEntries(Object.entries(set).map(([k, v]) => [k, v === null ? null : k === 'coordinates' ? v : String(v)])),
        ...(clearCoordinates ? { coordinates: null } : {}),
      },
      ...(calibration ? { calibrationMoved: calibration.moved } : {}),
    });
    return res.json({ site: view(updated ?? { ...doc.toObject?.() ?? doc, ...set }) });
  } catch (error) {
    console.error('updateGroundSite error:', error);
    return res.status(500).json({ error: 'Failed to update the site' });
  }
}

export async function deleteGroundSite(req: Request, res: Response) {
  try {
    const doc = await loadManagedSite(req);
    if (!doc) return notFound(res);
    await GroundSite.deleteOne({ _id: doc._id });
    await syncGroundSiteRegistry(getGroundMonitoringService());
    void logActivity(req.user!, 'GROUND_SITE_DELETED', 'ground_monitoring', doc.siteTopic, String(doc._id), { owner: String(doc.owner) });
    return res.json({ ok: true });
  } catch (error) {
    console.error('deleteGroundSite error:', error);
    return res.status(500).json({ error: 'Failed to delete the site' });
  }
}

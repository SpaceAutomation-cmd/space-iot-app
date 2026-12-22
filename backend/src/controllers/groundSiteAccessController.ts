import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { GroundSite } from '../models/GroundSite';
import { User } from '../models/User';
import { groundSiteViewerFilter, seesAllGroundSites } from '../services/groundSiteAccess';
import { enforceGroundSiteAccess } from '../sockets/groundMonitoringSocket';
import { getGroundMonitoringService } from './groundMonitoringController';
import { logActivity } from '../utils/logActivity';
import { adoptSiteCalibration } from '../services/groundCalibrationStore';

/**
 * Admin Panel › Ground Site Access: who may view each Groundwater (Ground Monitoring) site.
 * Mounted on /api/admin (routes/adminRoutes.ts: auth + admin / super_admin only).
 *
 *   GET /ground-sites                    every registered site with its owner and allowedUsers
 *                                        (name, email, role) plus live unregistered site topics
 *   PUT /ground-sites/:id/access         { allowedUsers: string[] } — per site
 *   GET /users/:id/ground-sites          { siteIds } the user may view — per user
 *   PUT /users/:id/ground-sites          { siteIds: string[] } — per user
 *
 * A non-admin user may view a site when they are its `owner` or listed in `allowedUsers`
 * (services/groundSiteAccess.ts). Both PUTs write the exact set of viewers: a user left out loses
 * access, even the owner — an owner who is unchecked is replaced by the acting administrator (the
 * owner field stays required for backward compatibility; admins see every site anyway). Every id
 * must be an existing user (400 otherwise). Changes are audited (GROUND_SITE_ACCESS_UPDATED) and
 * connected sockets of the affected users are re-checked at once (enforceGroundSiteAccess).
 * Visibility is view access only: it never grants commands, edits or deletes.
 */

export const MAX_ACCESS_IDS = 5000;
const objectId = z.string().refine((v) => mongoose.isValidObjectId(v), 'must be an id');
const siteAccessBody = z.object({ allowedUsers: z.array(objectId).max(MAX_ACCESS_IDS) }).strict();
const userAccessBody = z.object({ siteIds: z.array(objectId).max(MAX_ACCESS_IDS) }).strict();

type UserRef = { id: string; name: string; email: string; role: string };
type SiteDoc = { _id: mongoose.Types.ObjectId; siteTopic: string; siteId: string; displayName?: string; enabled?: boolean; owner: unknown; allowedUsers?: unknown[] };

const bad = (res: Response, message: string) => res.status(400).json({ error: 'Invalid request', message, code: 'VALIDATION_ERROR' });
const issueText = (e: z.ZodError) => { const i = e.issues[0]; return i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid body'; };
const ids = (list: unknown[] | undefined) => (list ?? []).map(String);
const dedupe = (list: string[]) => [...new Set(list)];

async function usersById(userIds: string[]): Promise<Map<string, UserRef>> {
  const out = new Map<string, UserRef>();
  if (!userIds.length) return out;
  const docs = await User.find({ _id: { $in: userIds } }).select({ name: 1, email: 1, role: 1 })
    .lean<Array<{ _id: unknown; name?: string; email?: string; role?: string }>>();
  for (const u of docs) out.set(String(u._id), { id: String(u._id), name: u.name ?? '', email: u.email ?? '', role: u.role ?? '' });
  return out;
}

/** The viewer set a site ends up with: owner kept when still checked, else the acting admin. */
function planSite(site: SiteDoc, viewers: string[], actingAdminId: string, roles: Map<string, string>) {
  const owner = String(site.owner);
  const ownerStays = viewers.includes(owner) || seesAllGroundSites(roles.get(owner));
  const nextOwner = ownerStays ? owner : actingAdminId;
  const allowedUsers = viewers.filter((v) => v !== nextOwner);
  const before = new Set([owner, ...ids(site.allowedUsers)].filter((v) => !seesAllGroundSites(roles.get(v))));
  const after = new Set([nextOwner, ...allowedUsers].filter((v) => !seesAllGroundSites(roles.get(v))));
  return {
    owner: nextOwner, ownerChanged: nextOwner !== owner, allowedUsers,
    granted: [...after].filter((v) => !before.has(v)), revoked: [...before].filter((v) => !after.has(v)),
    allowedChanged: allowedUsers.length !== ids(site.allowedUsers).length || allowedUsers.some((v) => !ids(site.allowedUsers).includes(v)),
  };
}

async function roleMap(userIds: string[]): Promise<Map<string, string>> {
  return new Map([...(await usersById(dedupe(userIds)))].map(([k, v]) => [k, v.role]));
}

function siteView(d: SiteDoc, people: Map<string, UserRef>) {
  const ref = (id: string) => people.get(id) ?? { id, name: '', email: '', role: '' };
  return {
    id: String(d._id), siteTopic: d.siteTopic, siteId: d.siteId, displayName: d.displayName ?? '', enabled: d.enabled !== false,
    owner: ref(String(d.owner)), allowedUsers: ids(d.allowedUsers).map(ref),
  };
}

export async function listGroundSiteAccess(_req: Request, res: Response) {
  try {
    const docs = await GroundSite.find({}).sort({ siteTopic: 1 }).limit(MAX_ACCESS_IDS).lean<SiteDoc[]>();
    const people = await usersById(dedupe(docs.flatMap((d) => [String(d.owner), ...ids(d.allowedUsers)])));
    const service = getGroundMonitoringService();
    const registered = new Set(docs.map((d) => d.siteTopic));
    res.set('Cache-Control', 'no-store');
    return res.json({
      prefix: service.prefix,
      sites: docs.map((d) => siteView(d, people)),
      unregistered: service.unregisteredSites().filter((s) => !registered.has(s.siteTopic)),
    });
  } catch (error) {
    console.error('listGroundSiteAccess error:', error);
    return res.status(500).json({ error: 'Failed to list Ground Monitoring site access' });
  }
}

export async function setGroundSiteAllowedUsers(req: Request, res: Response) {
  try {
    const id = String(req.params.id ?? '');
    if (!mongoose.isValidObjectId(id)) return res.status(404).json({ error: 'Site not found', code: 'SITE_NOT_FOUND' });
    const parsed = siteAccessBody.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, issueText(parsed.error));
    const viewers = dedupe(parsed.data.allowedUsers);
    const site = await GroundSite.findById(id).lean<SiteDoc | null>();
    if (!site) return res.status(404).json({ error: 'Site not found', code: 'SITE_NOT_FOUND' });
    const existing = await usersById(viewers);
    const missing = viewers.filter((v) => !existing.has(v));
    if (missing.length) return bad(res, `allowedUsers: ${missing.length} id(s) are not existing users`);

    const actingAdmin = String(req.user!._id);
    const roles = await roleMap([...viewers, String(site.owner), ...ids(site.allowedUsers), actingAdmin]);
    const plan = planSite(site, viewers, actingAdmin, roles);
    const updated = await GroundSite.findOneAndUpdate(
      { _id: site._id },
      { $set: { allowedUsers: plan.allowedUsers.map((v) => new mongoose.Types.ObjectId(v)), ...(plan.ownerChanged ? { owner: new mongoose.Types.ObjectId(plan.owner) } : {}) } },
      { returnDocument: 'after' },
    ) as unknown as SiteDoc | null;
    // The saved calibration follows the site to its new owner (services/groundCalibrationStore.ts).
    const calibration = plan.ownerChanged ? await adoptSiteCalibration(site.siteTopic, plan.owner) : null;
    void logActivity(req.user!, 'GROUND_SITE_ACCESS_UPDATED', 'ground_monitoring', site.siteTopic, id, {
      via: 'site', granted: plan.granted, revoked: plan.revoked,
      ...(plan.ownerChanged ? { ownerReassigned: { from: String(site.owner), to: plan.owner }, calibrationMoved: calibration?.moved ?? false } : {}),
    });
    await enforceGroundSiteAccess(plan.revoked);
    const doc = updated ?? { ...site, owner: plan.owner, allowedUsers: plan.allowedUsers };
    const people = await usersById(dedupe([String(doc.owner), ...ids(doc.allowedUsers)]));
    return res.json({ site: siteView(doc, people), granted: plan.granted, revoked: plan.revoked });
  } catch (error) {
    console.error('setGroundSiteAllowedUsers error:', error);
    return res.status(500).json({ error: 'Failed to update site access' });
  }
}

async function loadTargetUser(req: Request, res: Response) {
  const id = String(req.params.id ?? '');
  const user = mongoose.isValidObjectId(id)
    ? await User.findById(id).select({ _id: 1, role: 1, email: 1 }).lean<{ _id: mongoose.Types.ObjectId; role?: string; email?: string } | null>()
    : null;
  if (!user) { res.status(404).json({ error: 'User not found' }); return null; }
  return user;
}

export async function getUserGroundSites(req: Request, res: Response) {
  try {
    const user = await loadTargetUser(req, res);
    if (!user) return undefined;
    const docs = await GroundSite.find(groundSiteViewerFilter(String(user._id))).select({ _id: 1 }).lean<Array<{ _id: unknown }>>();
    res.set('Cache-Control', 'no-store');
    return res.json({ userId: String(user._id), seesAllSites: seesAllGroundSites(user.role), siteIds: docs.map((d) => String(d._id)) });
  } catch (error) {
    console.error('getUserGroundSites error:', error);
    return res.status(500).json({ error: 'Failed to load the user\'s Ground Monitoring sites' });
  }
}

export async function setUserGroundSites(req: Request, res: Response) {
  try {
    const user = await loadTargetUser(req, res);
    if (!user) return undefined;
    const parsed = userAccessBody.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, issueText(parsed.error));
    const wanted = dedupe(parsed.data.siteIds);
    const userId = String(user._id);
    const wantedDocs = wanted.length ? await GroundSite.find({ _id: { $in: wanted } }).lean<SiteDoc[]>() : [];
    if (wantedDocs.length !== wanted.length) return bad(res, `siteIds: ${wanted.length - wantedDocs.length} id(s) are not registered sites`);
    const currentDocs = await GroundSite.find(groundSiteViewerFilter(userId)).lean<SiteDoc[]>();
    const wantedSet = new Set(wanted);
    const actingAdmin = String(req.user!._id);

    const granted: string[] = [];
    const revoked: string[] = [];
    let ownerReassigned = 0;
    for (const site of wantedDocs) {
      const isViewer = String(site.owner) === userId || ids(site.allowedUsers).includes(userId);
      if (isViewer) continue;
      await GroundSite.updateOne({ _id: site._id }, { $addToSet: { allowedUsers: user._id } });
      granted.push(site.siteTopic);
    }
    for (const site of currentDocs) {
      if (wantedSet.has(String(site._id))) continue;
      const set: Record<string, unknown> = {};
      if (String(site.owner) === userId) { set.owner = req.user!._id; ownerReassigned++; }
      await GroundSite.updateOne({ _id: site._id }, { $pull: { allowedUsers: user._id }, ...(Object.keys(set).length ? { $set: set } : {}) });
      if (set.owner) await adoptSiteCalibration(site.siteTopic, req.user!._id);   // the calibration follows the site
      revoked.push(site.siteTopic);
    }
    if (granted.length || revoked.length) {
      void logActivity(req.user!, 'GROUND_SITE_ACCESS_UPDATED', 'ground_monitoring', user.email, userId, {
        via: 'user', user: userId, granted, revoked, ...(ownerReassigned ? { ownerReassignedTo: actingAdmin, ownerReassigned } : {}),
      });
    }
    if (revoked.length) await enforceGroundSiteAccess([userId]);
    return res.json({ userId, seesAllSites: seesAllGroundSites(user.role), siteIds: wanted, granted, revoked });
  } catch (error) {
    console.error('setUserGroundSites error:', error);
    return res.status(500).json({ error: 'Failed to update the user\'s Ground Monitoring sites' });
  }
}

/** On user deletion: drop the user from every allowedUsers list (owned sites keep their owner id). */
export async function removeUserFromGroundSites(userId: string): Promise<void> {
  try {
    if (!mongoose.isValidObjectId(userId)) return;
    await GroundSite.updateMany({ allowedUsers: userId }, { $pull: { allowedUsers: new mongoose.Types.ObjectId(userId) } });
  } catch (err) {
    console.error('[Ground sites] Removing a deleted user from allowedUsers failed:', (err as Error)?.message ?? err);
  }
}

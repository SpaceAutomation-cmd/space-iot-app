/**
 * Per-customer isolation of Ground Monitoring sites (models/GroundSite.ts).
 *
 *   admin / super_admin   every site (registered or not)
 *   any other role        only the sites whose GroundSite.owner is the user OR whose
 *                         GroundSite.allowedUsers includes the user (groundSiteViewerFilter)
 *
 * This one rule governs the live Socket.IO rooms and overview (sockets/groundMonitoringSocket.ts),
 * GET /status and POST /command (controllers/groundMonitoringController.ts), the site list behind the
 * Ground Monitoring dropdown, Live SLD and the GIS Command Area Map (GET /sites,
 * controllers/groundSiteController.ts) and Reports › Groundwater Monitoring
 * (controllers/groundReportController.ts). A site the caller may not see is reported exactly like a
 * site that does not exist. Visibility (owner OR allowedUsers) is also what lets a calibration role
 * (GROUND_CALIBRATION_ROLES: operator, engineer, admin, super_admin) calibrate the site and send its
 * calibration commands; every other role stays view only. Editing / deleting a site stays with its
 * owner and administrators (GROUND_SITE_MANAGE_ROLES + ownership, controllers/groundSiteController.ts).
 */
import mongoose, { Types } from 'mongoose';
import { GroundSite } from '../models/GroundSite';
import type { GroundMonitoringService } from './groundMonitoringMqttService';

export interface GroundScopeUser { _id?: Types.ObjectId | string; role?: string }

const ALL_SITES_ROLES = ['super_admin', 'admin'];
export const seesAllGroundSites = (role: unknown): boolean => ALL_SITES_ROLES.includes(role as string);

/** Who may register, edit and delete sites (/api/ground-monitoring/sites). */
export const GROUND_SITE_MANAGE_ROLES: readonly string[] = ['super_admin', 'admin', 'engineer'];
export const canManageGroundSites = (user: { role?: string; isActive?: boolean } | undefined): boolean =>
  !!user && user.isActive !== false && GROUND_SITE_MANAGE_ROLES.includes(String(user.role));

/**
 * Who may calibrate a site they can access (Site Calibration: Air Calibration, wire / casing /
 * correction, Reset to Factory, and the AIR_CAL / WIRE / CASING / CORRECTION / DENSITY commands).
 * Every other role (ows, ews, supervisor, wua, survey, executive_*, quality_assurance, …) is view only.
 */
export const GROUND_CALIBRATION_ROLES: readonly string[] = ['super_admin', 'admin', 'engineer', 'operator'];
export const canCalibrateGroundSites = (user: { role?: string; isActive?: boolean } | undefined | null): boolean =>
  !!user && user.isActive !== false && GROUND_CALIBRATION_ROLES.includes(String(user.role));

/**
 * GROUND_REQUIRE_REGISTERED_SITES: 'true' / 'false'; unset → true when NODE_ENV=production, else
 * false (local development and tests accept every site topic, as before).
 */
export function requireRegisteredGroundSites(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.GROUND_REQUIRE_REGISTERED_SITES ?? '').trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(raw)) return true;
  if (['false', '0', 'no', 'off'].includes(raw)) return false;
  return env.NODE_ENV === 'production';
}

/** MongoDB filter for the sites a (non-admin) user may view: owned or explicitly allowed. */
export const groundSiteViewerFilter = (userId: Types.ObjectId | string) => ({ $or: [{ owner: userId }, { allowedUsers: userId }] });

/** Site topics the user may see; null = every site (admins). */
export async function accessibleGroundSiteTopics(user: GroundScopeUser | undefined | null): Promise<Set<string> | null> {
  if (!user) return new Set();
  if (seesAllGroundSites(user.role)) return null;
  if (!user._id || !mongoose.isValidObjectId(String(user._id))) return new Set();
  const docs = await GroundSite.find(groundSiteViewerFilter(user._id)).select({ siteTopic: 1 }).lean<Array<{ siteTopic: string }>>();
  return new Set(docs.map((d) => d.siteTopic));
}

export async function canAccessGroundSite(user: GroundScopeUser | undefined | null, siteTopic: string): Promise<boolean> {
  if (!user) return false;
  if (seesAllGroundSites(user.role)) return true;
  if (!user._id || !mongoose.isValidObjectId(String(user._id))) return false;
  return (await GroundSite.countDocuments({ siteTopic, ...groundSiteViewerFilter(user._id) })) > 0;
}

/**
 * The calibration record a site uses, or null when the caller may not access the site.
 * A registered site has ONE record, kept under its GroundSite owner, whoever (owner, a user in
 * allowedUsers, an administrator) changes it. An unregistered topic (administrators only) keeps the
 * caller's own record, as before.
 */
export async function groundCalibrationScope(user: GroundScopeUser | undefined | null, siteTopic: string): Promise<{ owner: Types.ObjectId | string; registered: boolean } | null> {
  if (!user?._id || !mongoose.isValidObjectId(String(user._id))) return null;
  const uid = String(user._id);
  const site = await GroundSite.findOne({ siteTopic }).select({ owner: 1, allowedUsers: 1 })
    .lean<{ owner: Types.ObjectId; allowedUsers?: Types.ObjectId[] } | null>();
  if (site) {
    const visible = seesAllGroundSites(user.role) || String(site.owner) === uid || (site.allowedUsers ?? []).some((u) => String(u) === uid);
    return visible ? { owner: site.owner, registered: true } : null;
  }
  return seesAllGroundSites(user.role) ? { owner: user._id, registered: false } : null;
}

/** Loads the enabled registered topics into the live service's allowlist. Never throws. */
export async function syncGroundSiteRegistry(service: GroundMonitoringService): Promise<number | null> {
  try {
    const docs = await GroundSite.find({ enabled: { $ne: false } }).select({ siteTopic: 1 }).lean<Array<{ siteTopic: string }>>();
    service.setRegisteredSites(docs.map((d) => d.siteTopic));
    return docs.length;
  } catch (err) {
    console.error('[Ground sites] Registry refresh failed:', (err as Error)?.message ?? err);
    return null;
  }
}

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
 * site that does not exist. Visibility (owner OR allowedUsers) is also the set of sites a user with the
 * Ground Monitoring Calibration permission (canCalibrateGroundSites: module scada.ground_calibration,
 * granted per user or per role in the Admin Panel; admins always) may calibrate and send calibration
 * commands to. The permission never widens visibility and never grants site management: editing /
 * deleting a site stays with its owner and administrators (GROUND_SITE_MANAGE_ROLES + ownership,
 * controllers/groundSiteController.ts).
 */
import mongoose, { Types } from 'mongoose';
import { GroundSite } from '../models/GroundSite';
import { canAccessPage, canAccessSubpage, PermissionContext, PermissionSubject } from '../models/modulePermissions';
import { getPermissionContext } from '../models/SystemConfig';
import type { GroundMonitoringService } from './groundMonitoringMqttService';

export interface GroundScopeUser { _id?: Types.ObjectId | string; role?: string }

const ALL_SITES_ROLES = ['super_admin', 'admin'];
export const seesAllGroundSites = (role: unknown): boolean => ALL_SITES_ROLES.includes(role as string);

/** Who may register, edit and delete sites (/api/ground-monitoring/sites). */
export const GROUND_SITE_MANAGE_ROLES: readonly string[] = ['super_admin', 'admin', 'engineer'];
export const canManageGroundSites = (user: { role?: string; isActive?: boolean } | undefined): boolean =>
  !!user && user.isActive !== false && GROUND_SITE_MANAGE_ROLES.includes(String(user.role));

/** The Admin Panel permission (module) behind Site Calibration. */
export const GROUND_CALIBRATION_MODULE = 'scada.ground_calibration';
export const GROUND_CALIBRATION_FORBIDDEN_MESSAGE =
  'Calibration access is not enabled for your account. Ask an administrator to grant Ground Monitoring Calibration permission.';

type CalibrationSubject = PermissionSubject & { isActive?: boolean };

/**
 * Who may calibrate the sites they can access (Site Calibration: Air Calibration, wire / casing /
 * correction, Reset to Factory, and the AIR_CAL / WIRE / CASING / CORRECTION / DENSITY commands), for a
 * known permission context:
 *   admin / super_admin   always
 *   anyone else           the SCADA page + Ground Monitoring + Ground Monitoring Calibration modules,
 *                         whatever the built-in role (ows, ews, operator, engineer, …). Defaults: on for
 *                         engineer and operator, off for every other role (models/modulePermissions.ts);
 *                         an explicit grant or revoke (per user or custom role) is always obeyed.
 */
export function canCalibrateWithContext(user: CalibrationSubject | undefined | null, ctx: PermissionContext): boolean {
  if (!user || (user as { isActive?: boolean }).isActive === false) return false;
  if (seesAllGroundSites(user.role)) return true;
  return canAccessPage(user, 'scada', ctx)
    && canAccessSubpage(user, 'scada.ground_monitoring', ctx)
    && canAccessSubpage(user, GROUND_CALIBRATION_MODULE, ctx);
}

/** canCalibrateWithContext with the system's current permission context. Fails closed. */
export async function canCalibrateGroundSites(user: CalibrationSubject | undefined | null): Promise<boolean> {
  if (!user) return false;
  try {
    return canCalibrateWithContext(user, await getPermissionContext());
  } catch {
    return false;
  }
}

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

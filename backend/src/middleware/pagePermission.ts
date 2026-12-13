import { Request, Response, NextFunction } from 'express';
import { canAccessPage, isKnownPage, PermissionSubject } from '../models/modulePermissions';
import { getPermissionContext } from '../models/SystemConfig';
import { logActivity } from '../utils/logActivity';
import { shouldAuditDenial } from './modulePermission';

/**
 * Page permissions (Admin Panel › Users › Permissions) enforced on the API (audit P2-2).
 *
 * requirePage(['devices', 'console']) lets an authenticated request through when the user may open
 * ANY of those pages (models/modulePermissions.ts canAccessPage: admin bypass in 'super' mode,
 * single-user mode, otherwise the effective page list). Several pages are listed where several
 * screens use the same API, e.g. the OMS and Reports pages read manifolds, so turning SCADA off
 * does not break them. Runs after `auth`. Refusals answer 403 PAGE_FORBIDDEN and are audited
 * (PAGE_ACCESS_DENIED), at most once per user + route + minute.
 *
 * Device-facing endpoints never pass through these routers: POST /api/devices/register,
 * /api/controllers/bootstrap and the TTN webhooks are mounted on their own in server.ts.
 */

/**
 * Pages whose screens use each API (from the frontend's calls, frontend/src/lib/config.ts). Any one
 * of them opens the API.
 */
export const API_PAGE_ACCESS = {
  /** ESP32 devices: Devices page, manifold creation (SCADA), console widgets. */
  devices:        ['devices', 'scada', 'console'],
  /** Manifolds: SCADA and manifold pages, OMS, Reports, Console, and the Devices page. */
  manifolds:      ['scada', 'oms', 'reports', 'console', 'devices'],
  /** Valves (commands, schedules, alarms): SCADA, OMS alarm handling, console widgets. */
  valves:         ['scada', 'oms', 'console'],
  /** Manifold components and their maintenance records. */
  components:     ['scada', 'oms'],
  /** LoRaWAN / TTN: Devices and TTN pages, manifold detail (SCADA), Reports, console widgets. */
  ttn:            ['devices', 'scada', 'reports', 'console'],
  /** Network devices (LoRaWAN / Wi-Fi / GSM / Bluetooth): Devices page, console device picker. */
  networkDevices: ['devices', 'console'],
  tickets:        ['tickets'],
  console:        ['console'],
  /** Ground Monitoring sensor calibration (SCADA › Ground Monitoring). */
  groundMonitoring: ['scada'],
} as const satisfies Record<string, readonly string[]>;

/** True if `user` may open any of `pages` (handlers and sockets that are not routes). */
export async function userHasPage(user: PermissionSubject | null | undefined, ...pages: string[]): Promise<boolean> {
  if (!user) return false;
  const ctx = await getPermissionContext();
  return pages.some((p) => canAccessPage(user, p, ctx));
}

export const requirePage = (anyOf: string | readonly string[]) => {
  const pages = typeof anyOf === 'string' ? [anyOf] : [...anyOf];
  if (pages.length === 0 || !pages.every(isKnownPage)) {
    throw new Error(`requirePage: unknown page key in [${pages.join(', ')}]`);
  }
  return async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as Request & { user?: any }).user;
    if (!user) {
      return res.status(401).json({ error: 'Authentication required', code: 'NOT_AUTHENTICATED' });
    }
    let allowed = false;
    try {
      allowed = await userHasPage(user, ...pages);
    } catch {
      allowed = false; // fail closed
    }
    if (allowed) return next();

    const route = `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`;
    if (shouldAuditDenial(`page|${user._id}|${pages.join(',')}|${route}`)) {
      void logActivity(user, 'PAGE_ACCESS_DENIED', pages[0], undefined, req.params?.id, {
        pages, route, reason: 'page_not_enabled',
      });
    }
    return res.status(403).json({
      error: 'Insufficient permissions',
      message: pages.length === 1
        ? `The ${pages[0]} page is not enabled for your account. Ask an administrator to enable it in Admin Panel › Users › Permissions.`
        : `This needs one of these pages: ${pages.join(', ')}. None is enabled for your account; ask an administrator to enable one in Admin Panel › Users › Permissions.`,
      code: 'PAGE_FORBIDDEN',
      requiredPages: pages,
    });
  };
};

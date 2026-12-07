import { Request, Response, NextFunction } from 'express';
import { canAccessSubpage, isKnownSubpage, moduleLabels, parentPageOf, PermissionSubject } from '../models/modulePermissions';
import { getPermissionContext } from '../models/SystemConfig';
import { logActivity } from '../utils/logActivity';

/**
 * Per-user module permissions (Admin Panel › Users › Permissions), enforced on the API.
 *
 * requireModule('scada.controllers') lets the request through when the authenticated user may use
 * that module (models/modulePermissions.ts: parent page on + module granted, legacy fallback,
 * admin bypass in 'super' access mode). With several keys, any one of them is enough, for lookups
 * that several screens share (e.g. hierarchy dropdowns).
 * Runs after `auth` and BEFORE role checks: a module that is switched off is refused for every role.
 * Refusals answer 403 MODULE_FORBIDDEN and are audited (MODULE_ACCESS_DENIED), at most once per
 * user + route + minute so that a stale, polling browser tab cannot flood the activity log.
 */

const DENIAL_AUDIT_WINDOW_MS = 60_000;
const DENIAL_AUDIT_MAX_KEYS = 5_000;
const recentDenials = new Map<string, number>();

/** True if this denial should be written to the activity log now. Exported for tests. */
export function shouldAuditDenial(key: string, now = Date.now()): boolean {
  const last = recentDenials.get(key);
  if (last !== undefined && now - last < DENIAL_AUDIT_WINDOW_MS) return false;
  if (recentDenials.size >= DENIAL_AUDIT_MAX_KEYS) {
    for (const [k, t] of recentDenials) if (now - t >= DENIAL_AUDIT_WINDOW_MS) recentDenials.delete(k);
    if (recentDenials.size >= DENIAL_AUDIT_MAX_KEYS) recentDenials.clear();
  }
  recentDenials.set(key, now);
  return true;
}

/** Test hook. */
export function resetModuleDenialAudit(): void {
  recentDenials.clear();
}

/** True if `user` may use any of `keys` (sockets and handlers that are not routes). */
export async function userHasModule(user: PermissionSubject | null | undefined, ...keys: string[]): Promise<boolean> {
  if (!user) return false;
  const ctx = await getPermissionContext();
  return keys.some((k) => canAccessSubpage(user, k, ctx));
}

export const requireModule = (anyOf: string | readonly string[]) => {
  const keys = typeof anyOf === 'string' ? [anyOf] : [...anyOf];
  if (keys.length === 0 || !keys.every(isKnownSubpage)) {
    throw new Error(`requireModule: unknown module key in [${keys.join(', ')}]`);
  }
  return async (req: Request, res: Response, next: NextFunction) => {
    // Typed locally: the Express `user` augmentation lives in ./auth, which socket-only importers never load.
    const user = (req as Request & { user?: any }).user;
    if (!user) {
      return res.status(401).json({ error: 'Authentication required', code: 'NOT_AUTHENTICATED' });
    }
    let allowed = false;
    try {
      allowed = await userHasModule(user, ...keys);
    } catch {
      allowed = false; // fail closed
    }
    if (allowed) return next();

    const route = `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`;
    if (shouldAuditDenial(`${user._id}|${keys.join(',')}|${route}`)) {
      void logActivity(user, 'MODULE_ACCESS_DENIED', parentPageOf(keys[0]), undefined, req.params?.id, {
        modules: keys, route, reason: 'module_not_enabled',
      });
    }
    const labels = moduleLabels(keys);
    return res.status(403).json({
      error: 'Insufficient permissions',
      message: keys.length === 1
        ? `${labels} is not enabled for your account. Ask an administrator to enable it in Admin Panel › Users › Permissions.`
        : `This needs one of: ${labels}. None is enabled for your account; ask an administrator to enable one in Admin Panel › Users › Permissions.`,
      code: 'MODULE_FORBIDDEN',
      requiredModules: keys,
    });
  };
};

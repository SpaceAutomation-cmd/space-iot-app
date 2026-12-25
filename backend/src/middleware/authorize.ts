import { Request, Response, NextFunction } from 'express';
import { CONTROL_ROLES, UserRole } from '../models/User';
import { logActivity } from '../utils/logActivity';

/**
 * Roles a role list really allows: super_admin can do everything admin can, so a list that allows
 * 'admin' also allows 'super_admin' (a route written as authorize('admin') must not lock the super
 * admin out). Other roles are not implied.
 */
export const withSuperAdmin = <T extends string>(roles: readonly T[]): T[] =>
  roles.includes('admin' as T) && !roles.includes('super_admin' as T) ? [...roles, 'super_admin' as T] : [...roles];

/** True if `role` is allowed by `roles` (super_admin counts wherever admin is allowed). */
export const roleAllowed = (role: string | null | undefined, roles: readonly string[]): boolean =>
  !!role && withSuperAdmin(roles).includes(role);

/**
 * Authorization middleware factory.
 * Usage: router.get('/route', auth, authorize('admin', 'engineer'), handler)
 * super_admin passes wherever 'admin' is listed (withSuperAdmin).
 */
export const authorize = (...roles: UserRole[]) => {
  const allowed = withSuperAdmin(roles);
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({
        error: 'Authentication required',
        message: 'You must be logged in to access this resource',
        code: 'NOT_AUTHENTICATED'
      });
    }

    if (req.user.isActive === false) {
      return res.status(403).json({
        error: 'Account disabled',
        message: 'Your account has been disabled. Please contact the administrator.',
        code: 'ACCOUNT_DISABLED'
      });
    }

    if (!allowed.includes(req.user.role)) {
      // L-03: the client gets the code only; which roles a route needs stays server-side.
      console.warn(`[authorize] 403 FORBIDDEN user=${String((req.user as any)._id ?? req.user.id ?? '?')} role=${req.user.role} needs=${allowed.join('|')} ${req.method} ${req.baseUrl ?? ''}${req.path ?? ''}`);
      return res.status(403).json({
        error: 'Insufficient permissions',
        message: 'You do not have permission to perform this action',
        code: 'FORBIDDEN',
      });
    }

    next();
  };
};

/**
 * Middleware that checks if user is active (not disabled).
 * Used alongside auth middleware.
 */
export const requireActive = (req: Request, res: Response, next: NextFunction) => {
  if (!req.user) {
    return res.status(401).json({
      error: 'Authentication required',
      code: 'NOT_AUTHENTICATED'
    });
  }

  if (req.user.isActive === false) {
    return res.status(403).json({
      error: 'Account disabled',
      message: 'Your account has been disabled. Please contact the administrator.',
      code: 'ACCOUNT_DISABLED'
    });
  }

  next();
};

/**
 * Require a CONTROL role (super_admin, admin, engineer, supervisor, ews, ows) for actions that
 * operate or reconfigure field equipment: valve / relay commands, valve mode, timers, alarm
 * settings, schedules and LoRaWAN downlinks. Same roles as the 4G controller command routes
 * (middleware/controllerAccess.ts). operator / viewer → 403, and the refusal is audited.
 * Runs after `auth`; ownership is still checked by each handler.
 */
export const requireEquipmentControlRole = (module: string, action: string) =>
  (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required', code: 'NOT_AUTHENTICATED' });
    }
    if (req.user.isActive !== false && CONTROL_ROLES.includes(req.user.role)) return next();
    void logActivity(req.user, 'CONTROL_ACCESS_DENIED', module, undefined, req.params?.id ?? req.params?.deviceId, {
      action, reason: req.user.isActive === false ? 'account_disabled' : 'role_not_permitted',
    });
    return res.status(403).json({
      error: 'Insufficient permissions',
      message: 'Your role is not permitted to operate or reconfigure field equipment',
      code: 'FORBIDDEN',
    });
  };

/** super_admin / admin / engineer — engineering configuration (board profiles, provisioning). */
export const ENGINEERING_ROLES: readonly UserRole[] = ['super_admin', 'admin', 'engineer'] as UserRole[];

/**
 * Require an engineering role. Runs after `auth`; refusals are audited in `module`.
 * Used by fleet commissioning (board profiles, provisioning tokens, arming, bulk import).
 */
export const requireEngineeringAccess = (module: string, action: string) =>
  (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required', code: 'NOT_AUTHENTICATED' });
    if (req.user.isActive !== false && ENGINEERING_ROLES.includes(req.user.role)) return next();
    void logActivity(req.user, 'ACCESS_DENIED', module, undefined, req.params?.id, { action, reason: 'role_not_permitted' });
    return res.status(403).json({
      error: 'Insufficient permissions',
      message: 'Only engineers and administrators can do this',
      code: 'FORBIDDEN',
    });
  };

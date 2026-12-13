import { Router, Request, Response, NextFunction } from 'express';
import { auth } from '../middleware/auth';
import { requirePage, API_PAGE_ACCESS } from '../middleware/pagePermission';
import { requireModule } from '../middleware/modulePermission';
import { groundCommandLimiter } from '../middleware/rateLimiter';
import { ENGINEERING_ROLES } from '../middleware/controllerAccess';
import { logActivity } from '../utils/logActivity';
import { getGroundStatus, sendGroundCommand } from '../controllers/groundMonitoringController';

/**
 * /api/ground-monitoring — live data and firmware calibration commands (docs/ground-monitoring-broker-migration.md).
 *   GET  /status    any role with the SCADA page and the Ground Monitoring module
 *   POST /command   + engineer / admin / super_admin, 20 per 10 minutes per user, audited
 * Order: auth → page → module → role → rate limit → handler. Middleware is per route (not router.use)
 * so that /api/ground-monitoring/calibration, mounted separately, is not run through it twice.
 */
const router = Router();
const access = [auth, requirePage(API_PAGE_ACCESS.groundMonitoring), requireModule('scada.ground_monitoring')];

export const canSendGroundCommand = (user: { role?: string; isActive?: boolean } | undefined): boolean =>
  !!user && user.isActive !== false && (ENGINEERING_ROLES as readonly string[]).includes(String(user.role));

const requireCommandRole = (req: Request, res: Response, next: NextFunction) => {
  if (canSendGroundCommand(req.user)) return next();
  if (req.user) {
    void logActivity(req.user, 'GROUND_COMMAND_DENIED', 'ground_monitoring', typeof req.body?.topic === 'string' ? req.body.topic.slice(0, 128) : undefined, undefined, {
      command: typeof req.body?.command === 'string' ? req.body.command.slice(0, 24) : undefined, reason: 'role_not_permitted',
    });
  }
  return res.status(403).json({
    error: 'Insufficient permissions',
    message: 'Only engineers and administrators can send calibration commands.',
    code: 'FORBIDDEN',
  });
};

router.get('/status', ...access, getGroundStatus);
router.post('/command', ...access, requireCommandRole, groundCommandLimiter, sendGroundCommand);

export default router;

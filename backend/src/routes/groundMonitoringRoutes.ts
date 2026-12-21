import { Router, Request, Response, NextFunction } from 'express';
import { auth } from '../middleware/auth';
import { requirePage, API_PAGE_ACCESS } from '../middleware/pagePermission';
import { requireModule } from '../middleware/modulePermission';
import { groundCommandLimiter } from '../middleware/rateLimiter';
import { logActivity } from '../utils/logActivity';
import { getGroundStatus, sendGroundCommand } from '../controllers/groundMonitoringController';
import { createGroundSite, deleteGroundSite, listGroundSites, updateGroundSite } from '../controllers/groundSiteController';
import { canCalibrateGroundSites, canManageGroundSites, GROUND_CALIBRATION_FORBIDDEN_MESSAGE, GROUND_CALIBRATION_MODULE } from '../services/groundSiteAccess';

/**
 * /api/ground-monitoring — live data and firmware calibration commands (docs/ground-monitoring-broker-migration.md).
 *   GET  /status    any role with the SCADA page and the Ground Monitoring module
 *   POST /command   + Ground Monitoring Calibration permission (canCalibrateGroundSites) on a site the
 *                   caller can access (owner or allowedUsers; admins: all), 20 per 10 minutes per user, audited
 *   GET    /sites       site registry, scoped to the caller's sites (admins: all)
 *   POST   /sites       + engineer / admin / super_admin, audited
 *   PATCH  /sites/:id   + engineer (own sites) / admin / super_admin, audited
 *   DELETE /sites/:id   + engineer (own sites) / admin / super_admin, audited
 * Order: auth → page → module → role → rate limit → handler. Middleware is per route (not router.use)
 * so that /api/ground-monitoring/calibration, mounted separately, is not run through it twice.
 */
const router = Router();
const access = [auth, requirePage(API_PAGE_ACCESS.groundMonitoring), requireModule('scada.ground_monitoring')];

/** Calibration commands follow the Ground Monitoring Calibration permission; the site scope is checked in the handler. */
export const canSendGroundCommand = canCalibrateGroundSites;

const requireCommandRole = async (req: Request, res: Response, next: NextFunction) => {
  if (await canSendGroundCommand(req.user)) return next();
  if (req.user) {
    void logActivity(req.user, 'GROUND_COMMAND_DENIED', 'ground_monitoring', typeof req.body?.topic === 'string' ? req.body.topic.slice(0, 128) : undefined, undefined, {
      command: typeof req.body?.command === 'string' ? req.body.command.slice(0, 24) : undefined, reason: 'calibration_not_permitted',
    });
  }
  return res.status(403).json({
    error: 'Insufficient permissions',
    message: GROUND_CALIBRATION_FORBIDDEN_MESSAGE,
    code: 'FORBIDDEN',
    requiredModules: [GROUND_CALIBRATION_MODULE],
  });
};

const requireSiteManager = (action: string) => (req: Request, res: Response, next: NextFunction) => {
  if (canManageGroundSites(req.user)) return next();
  if (req.user) void logActivity(req.user, 'GROUND_SITE_DENIED', 'ground_monitoring', undefined, undefined, { action, reason: 'role_not_permitted' });
  return res.status(403).json({
    error: 'Insufficient permissions',
    message: 'Only engineers and administrators can manage Ground Monitoring sites.',
    code: 'FORBIDDEN',
  });
};

router.get('/status', ...access, getGroundStatus);
router.get('/sites', ...access, listGroundSites);
router.post('/sites', ...access, requireSiteManager('create'), createGroundSite);
router.patch('/sites/:id', ...access, requireSiteManager('update'), updateGroundSite);
router.delete('/sites/:id', ...access, requireSiteManager('delete'), deleteGroundSite);
router.post('/command', ...access, requireCommandRole, groundCommandLimiter, sendGroundCommand);

export default router;

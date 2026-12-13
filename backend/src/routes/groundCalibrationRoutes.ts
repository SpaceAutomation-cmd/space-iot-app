import { Router, Request, Response, NextFunction } from 'express';
import { auth } from '../middleware/auth';
import { requirePage, API_PAGE_ACCESS } from '../middleware/pagePermission';
import { requireModule } from '../middleware/modulePermission';
import { groundCalibrationWriteLimiter } from '../middleware/rateLimiter';
import { logActivity } from '../utils/logActivity';
import {
  canEditCalibration, getCalibration, restoreFactoryCalibration, saveCalibration,
} from '../controllers/groundCalibrationController';

/**
 * /api/ground-monitoring/calibration — GLT500T sensor calibration (docs/glt500t-calibration.md).
 *   GET  /:siteKey                   any role with the SCADA page and the Ground Monitoring module
 *   PUT  /:siteKey                   + engineer / admin / super_admin
 *   POST /:siteKey/restore-factory   + engineer / admin / super_admin
 * Order: auth → page → module → role → rate limit → handler. Every write is audited (ActivityLog,
 * module 'ground_monitoring'); refusals of the role check are audited too.
 */
const router = Router();

const requireCalibrationRole = (action: string) => (req: Request, res: Response, next: NextFunction) => {
  if (canEditCalibration(req.user)) return next();
  if (req.user) {
    void logActivity(req.user, 'GROUND_CALIBRATION_DENIED', 'ground_monitoring', req.params?.siteKey, undefined, { action, reason: 'role_not_permitted' });
  }
  return res.status(403).json({
    error: 'Insufficient permissions',
    message: 'Only engineers and administrators can change sensor calibration.',
    code: 'FORBIDDEN',
  });
};

router.use(auth, requirePage(API_PAGE_ACCESS.groundMonitoring), requireModule('scada.ground_monitoring'));

router.get('/:siteKey', getCalibration);
router.put('/:siteKey', requireCalibrationRole('save'), groundCalibrationWriteLimiter, saveCalibration);
router.post('/:siteKey/restore-factory', requireCalibrationRole('restore_factory'), groundCalibrationWriteLimiter, restoreFactoryCalibration);

export default router;

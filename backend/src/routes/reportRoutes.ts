import { Router, type RequestHandler } from 'express';
import { auth } from '../middleware/auth';
import { requireModule } from '../middleware/modulePermission';
import { reportLimiter, reportPreviewLimiter } from '../middleware/rateLimiter';
import { exportControllerReport } from '../controllers/reportController';
import { exportGroundReport, listGroundReportSites } from '../controllers/groundReportController';

/**
 * /api/reports — scoped report exports (Phase 2C). Rate limited per user; file exports audited.
 * 4G controller exports need the '4G Controller Reports' module (reports.controllers; owner-scoped).
 * Groundwater exports need the 'Groundwater Monitoring Reports' module (reports.ground_monitoring).
 * Order: auth → module (403 MODULE_FORBIDDEN, parent Reports page included) → rate limit → handler.
 * Groundwater preview pages (format json, the default) count against reportPreviewLimiter, file
 * exports against reportLimiter.
 */
const groundTelemetryLimiter: RequestHandler = (req, res, next) => {
  const format = req.query?.format;
  return (format === undefined || format === 'json' ? reportPreviewLimiter : reportLimiter)(req, res, next);
};

const router = Router();
router.use(auth);
router.get('/controllers/:type', requireModule('reports.controllers'), reportLimiter, exportControllerReport);
router.get('/ground-monitoring/sites', requireModule('reports.ground_monitoring'), reportLimiter, listGroundReportSites);
router.get('/ground-monitoring/telemetry', requireModule('reports.ground_monitoring'), groundTelemetryLimiter, exportGroundReport);
export default router;

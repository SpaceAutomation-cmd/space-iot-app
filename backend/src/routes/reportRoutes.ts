import { Router } from 'express';
import { auth } from '../middleware/auth';
import { requireModule } from '../middleware/modulePermission';
import { reportLimiter } from '../middleware/rateLimiter';
import { exportControllerReport } from '../controllers/reportController';

/**
 * /api/reports — scoped report exports (Phase 2C). Owner-scoped; rate limited per user.
 * 4G controller exports need the '4G Controller Reports' module (reports.controllers).
 */
const router = Router();
router.use(auth);
router.get('/controllers/:type', requireModule('reports.controllers'), reportLimiter, exportControllerReport);
export default router;

import { Router } from 'express';
import { auth } from '../middleware/auth';
import { reportLimiter } from '../middleware/rateLimiter';
import { exportControllerReport } from '../controllers/reportController';

/** /api/reports — scoped report exports (Phase 2C). Owner-scoped; rate limited per user. */
const router = Router();
router.use(auth);
router.get('/controllers/:type', reportLimiter, exportControllerReport);
export default router;

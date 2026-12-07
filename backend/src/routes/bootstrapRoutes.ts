import express, { Router } from 'express';
import { bootstrapImeiLimiter, bootstrapIpLimiter } from '../middleware/rateLimiter';
import { bootstrapController } from '../controllers/provisioningController';

/**
 * POST /api/controllers/bootstrap — device-facing, no user session, no browser: mounted BEFORE
 * CORS and before the authenticated /api/controllers router. Authorised by a scoped batch token
 * (X-Provisioning-Token) + hardware identity + armed window. Small body, rate limited by IP and IMEI.
 */
const router = Router();
router.post('/', bootstrapIpLimiter, express.json({ limit: '4kb' }), bootstrapImeiLimiter, bootstrapController);
export default router;

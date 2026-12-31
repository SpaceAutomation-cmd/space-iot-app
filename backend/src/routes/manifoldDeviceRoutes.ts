import { Router } from 'express';
import { manifoldDeviceConfigLimiter } from '../middleware/rateLimiter';
import { getOwnManifoldConfig } from '../controllers/manifoldDeviceController';

/**
 * GET /api/manifolds/device-config: device-facing (esp32/manifold_controller.ino), no user session.
 * server.ts mounts it BEFORE CORS (devices send no Origin header) and before the authenticated
 * /api/manifolds router. Authorised by X-Device-Id + X-API-Key.
 */
const router = Router();
router.get('/', manifoldDeviceConfigLimiter, getOwnManifoldConfig);
export default router;

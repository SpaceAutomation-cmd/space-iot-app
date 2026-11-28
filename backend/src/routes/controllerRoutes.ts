import { Router } from 'express';
import { auth } from '../middleware/auth';
import { loadOwnedController, requireControlRole } from '../middleware/controllerAccess';
import {
  controllerCommandLimiter, controllerCredentialLimiter, controllerProvisionLimiter,
} from '../middleware/rateLimiter';
import {
  listControllers, provisionController, getController, issueControllerCommand,
  listControllerCommands, getControllerTelemetry, rotateControllerCredentials,
} from '../controllers/controllerDeviceController';

/**
 * /api/controllers — 4G I/O controllers.
 * Viewing: authenticated owner (any role). Commands / provisioning / credential rotation:
 * owner + CONTROL_ROLE. Metadata edits and deletion go through /api/network-devices.
 */
const router = Router();

router.use(auth);

router.get('/', listControllers);
router.post('/', requireControlRole('provision'), controllerProvisionLimiter, provisionController);

router.get('/:id', loadOwnedController, getController);
router.get('/:id/commands', loadOwnedController, listControllerCommands);
router.get('/:id/telemetry', loadOwnedController, getControllerTelemetry);
router.post('/:id/commands', loadOwnedController, requireControlRole('command'), controllerCommandLimiter, issueControllerCommand);
router.post('/:id/credentials/rotate', loadOwnedController, requireControlRole('rotate_credentials'), controllerCredentialLimiter, rotateControllerCredentials);

export default router;

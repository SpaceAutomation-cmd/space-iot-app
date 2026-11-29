import { Router } from 'express';
import { auth } from '../middleware/auth';
import { loadOwnedController, requireControlRole } from '../middleware/controllerAccess';
import {
  controllerCommandLimiter, controllerCredentialLimiter, controllerProvisionLimiter, controllerUpdateLimiter,
} from '../middleware/rateLimiter';
import {
  listControllers, registerController, updateControllerRegistration, getControllerCatalog, getAssignableProjects, getController, issueControllerCommand,
  listControllerCommands, getControllerTelemetry, rotateControllerCredentials,
} from '../controllers/controllerDeviceController';

/**
 * /api/controllers — 4G I/O controllers.
 * Viewing: authenticated owner (any role). Registration, registration edits, commands and
 * credential rotation: owner + CONTROL_ROLE. Deletion goes through /api/network-devices.
 */
const router = Router();

router.use(auth);

router.get('/', listControllers);
router.get('/catalog', getControllerCatalog);
router.get('/projects', getAssignableProjects);
router.post('/', requireControlRole('register'), controllerProvisionLimiter, registerController);

router.get('/:id', loadOwnedController, getController);
router.patch('/:id', loadOwnedController, requireControlRole('update_registration'), controllerUpdateLimiter, updateControllerRegistration);
router.get('/:id/commands', loadOwnedController, listControllerCommands);
router.get('/:id/telemetry', loadOwnedController, getControllerTelemetry);
router.post('/:id/commands', loadOwnedController, requireControlRole('command'), controllerCommandLimiter, issueControllerCommand);
router.post('/:id/credentials/rotate', loadOwnedController, requireControlRole('rotate_credentials'), controllerCredentialLimiter, rotateControllerCredentials);

export default router;

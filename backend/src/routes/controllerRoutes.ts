import { Router } from 'express';
import { auth } from '../middleware/auth';
import { loadControllerForAdmin, loadOwnedController, requireControlRole, requireControllerAdmin, requireEngineeringRole } from '../middleware/controllerAccess';
import {
  controllerCommandLimiter, controllerCredentialLimiter, controllerProvisionLimiter, controllerUpdateLimiter,
} from '../middleware/rateLimiter';
import {
  listControllers, registerController, updateControllerRegistration, getControllerCatalog, getAssignableProjects, getController, issueControllerCommand,
  listControllerCommands, getControllerTelemetry, rotateControllerCredentials, listControllerActivity, updateControllerChannels,
  deleteController, updateControllerInterlocks,
} from '../controllers/controllerDeviceController';
import { acknowledgeControllerAlarm, listControllerAlarms, resolveControllerAlarm } from '../controllers/controllerAlarmController';
import { armProvisioning, bulkImportControllers, resetProvisioning, revokeProvisioning } from '../controllers/provisioningController';
import { approvePendingController, listPendingControllers, rejectPendingController } from '../controllers/pendingInboxController';
import { requireEngineeringAccess } from '../middleware/authorize';
import { bulkImportLimiter, pendingDecisionLimiter } from '../middleware/rateLimiter';

/**
 * /api/controllers — 4G I/O controllers.
 * Viewing: authenticated owner (any role). Registration, registration edits, commands and
 * credential rotation: owner + CONTROL_ROLE. Alarms (Phase 2A): list = own controllers, any role;
 * acknowledge / resolve = owner + CONTROL_ROLE (same as valve alarms); changing alarm limits in
 * PUT /:id/channels additionally needs engineer / admin / super_admin. Deletion: admin / super_admin only, any owner
 * (DELETE /:id; the legacy DELETE /api/network-devices/:id applies the same rule to controllers).
 */
const router = Router();

router.use(auth);

router.get('/', listControllers);
router.get('/catalog', getControllerCatalog);
router.get('/projects', getAssignableProjects);
router.get('/activity', listControllerActivity);   // own controllers only; must stay above '/:id'
router.get('/alarms', listControllerAlarms);         // own controllers only; must stay above '/:id'
// Fleet commissioning: bulk CSV import (≤ 1000 rows per request; the UI chunks larger files).
router.post('/bulk-import', requireEngineeringAccess('controllers', 'bulk_import'), bulkImportLimiter, bulkImportControllers);
// Plug & Approve inbox (engineer / admin / super_admin, scoped). Must stay above '/:id'.
router.get('/pending', requireEngineeringAccess('controllers', 'pending_list'), listPendingControllers);
router.post('/pending/:id/approve', requireEngineeringAccess('controllers', 'pending_approve'), pendingDecisionLimiter, approvePendingController);
router.post('/pending/:id/reject', requireEngineeringAccess('controllers', 'pending_reject'), pendingDecisionLimiter, rejectPendingController);
router.post('/alarms/:alarmId/acknowledge', requireControlRole('alarm_acknowledge'), controllerUpdateLimiter, acknowledgeControllerAlarm);
router.post('/alarms/:alarmId/resolve', requireControlRole('alarm_resolve'), controllerUpdateLimiter, resolveControllerAlarm);
router.post('/', requireControlRole('register'), controllerProvisionLimiter, registerController);

router.get('/:id', loadOwnedController, getController);
// Admin role is checked BEFORE loading, and deletion is the only route that crosses ownership.
router.delete('/:id', requireControllerAdmin('delete'), controllerUpdateLimiter, loadControllerForAdmin, deleteController);
router.patch('/:id', loadOwnedController, requireControlRole('update_registration'), controllerUpdateLimiter, updateControllerRegistration);
router.put('/:id/channels', loadOwnedController, requireControlRole('update_channels'), controllerUpdateLimiter, updateControllerChannels);
// Phase 2C: DO interlocks & permissives (engineer / admin / super_admin). Enforced on every DO command.
router.put('/:id/interlocks', loadOwnedController, requireEngineeringRole('update_interlocks'), controllerUpdateLimiter, updateControllerInterlocks);
router.get('/:id/commands', loadOwnedController, listControllerCommands);
router.get('/:id/telemetry', loadOwnedController, getControllerTelemetry);
router.post('/:id/commands', loadOwnedController, requireControlRole('command'), controllerCommandLimiter, issueControllerCommand);
// Fleet commissioning: arming window, Reset Provisioning (recovery / hardware swap), revoke.
router.post('/:id/arm-provisioning', loadOwnedController, requireEngineeringAccess('controllers', 'arm_provisioning'), controllerUpdateLimiter, armProvisioning);
router.post('/:id/reset-provisioning', loadOwnedController, requireEngineeringAccess('controllers', 'reset_provisioning'), controllerCredentialLimiter, resetProvisioning);
router.post('/:id/revoke-provisioning', loadOwnedController, requireEngineeringAccess('controllers', 'revoke_provisioning'), controllerCredentialLimiter, revokeProvisioning);
router.post('/:id/credentials/rotate', loadOwnedController, requireControlRole('rotate_credentials'), controllerCredentialLimiter, rotateControllerCredentials);

export default router;

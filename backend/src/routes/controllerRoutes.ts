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
import { requireModule } from '../middleware/modulePermission';
import { bulkImportLimiter, pendingDecisionLimiter } from '../middleware/rateLimiter';

/**
 * /api/controllers — 4G I/O controllers.
 * Module permissions (checked first, for every role): the 4G Controllers module ('scada.controllers')
 * for every route except bulk import and the Plug & Approve inbox, which belong to Fleet
 * Provisioning ('scada.provisioning'). The controller LIST is also open to '4G Controller Reports'
 * users: it is the report's controller picker. The device-facing bootstrap
 * (/api/controllers/bootstrap) is mounted separately in server.ts and is not affected.
 * Viewing: authenticated owner (any role). Registration, registration edits, commands and
 * credential rotation: owner + CONTROL_ROLE. Alarms (Phase 2A): list = own controllers, any role;
 * acknowledge / resolve = owner + CONTROL_ROLE (same as valve alarms); changing alarm limits in
 * PUT /:id/channels additionally needs engineer / admin / super_admin. Deletion: admin / super_admin only, any owner
 * (DELETE /:id; the legacy DELETE /api/network-devices/:id applies the same rule to controllers).
 */
const router = Router();

const controllersModule = requireModule('scada.controllers');
const provisioningModule = requireModule('scada.provisioning');
const controllerLookup = requireModule(['scada.controllers', 'reports.controllers']);

router.use(auth);

router.get('/', controllerLookup, listControllers);
router.get('/catalog', controllersModule, getControllerCatalog);
router.get('/projects', controllersModule, getAssignableProjects);
router.get('/activity', controllersModule, listControllerActivity);   // own controllers only; must stay above '/:id'
router.get('/alarms', controllersModule, listControllerAlarms);         // own controllers only; must stay above '/:id'
// Fleet commissioning: bulk CSV import (≤ 1000 rows per request; the UI chunks larger files).
router.post('/bulk-import', provisioningModule, requireEngineeringAccess('controllers', 'bulk_import'), bulkImportLimiter, bulkImportControllers);
// Plug & Approve inbox (engineer / admin / super_admin, scoped). Must stay above '/:id'.
router.get('/pending', provisioningModule, requireEngineeringAccess('controllers', 'pending_list'), listPendingControllers);
router.post('/pending/:id/approve', provisioningModule, requireEngineeringAccess('controllers', 'pending_approve'), pendingDecisionLimiter, approvePendingController);
router.post('/pending/:id/reject', provisioningModule, requireEngineeringAccess('controllers', 'pending_reject'), pendingDecisionLimiter, rejectPendingController);
router.post('/alarms/:alarmId/acknowledge', controllersModule, requireControlRole('alarm_acknowledge'), controllerUpdateLimiter, acknowledgeControllerAlarm);
router.post('/alarms/:alarmId/resolve', controllersModule, requireControlRole('alarm_resolve'), controllerUpdateLimiter, resolveControllerAlarm);
router.post('/', controllersModule, requireControlRole('register'), controllerProvisionLimiter, registerController);

router.get('/:id', controllersModule, loadOwnedController, getController);
// Admin role is checked BEFORE loading, and deletion is the only route that crosses ownership.
router.delete('/:id', controllersModule, requireControllerAdmin('delete'), controllerUpdateLimiter, loadControllerForAdmin, deleteController);
router.patch('/:id', controllersModule, loadOwnedController, requireControlRole('update_registration'), controllerUpdateLimiter, updateControllerRegistration);
router.put('/:id/channels', controllersModule, loadOwnedController, requireControlRole('update_channels'), controllerUpdateLimiter, updateControllerChannels);
// Phase 2C: DO interlocks & permissives (engineer / admin / super_admin). Enforced on every DO command.
router.put('/:id/interlocks', controllersModule, loadOwnedController, requireEngineeringRole('update_interlocks'), controllerUpdateLimiter, updateControllerInterlocks);
router.get('/:id/commands', controllersModule, loadOwnedController, listControllerCommands);
router.get('/:id/telemetry', controllersModule, loadOwnedController, getControllerTelemetry);
router.post('/:id/commands', controllersModule, loadOwnedController, requireControlRole('command'), controllerCommandLimiter, issueControllerCommand);
// Fleet commissioning: arming window, Reset Provisioning (recovery / hardware swap), revoke. These
// are per-controller actions on the 4G Controllers screen, so they need that module (plus the role).
router.post('/:id/arm-provisioning', controllersModule, loadOwnedController, requireEngineeringAccess('controllers', 'arm_provisioning'), controllerUpdateLimiter, armProvisioning);
router.post('/:id/reset-provisioning', controllersModule, loadOwnedController, requireEngineeringAccess('controllers', 'reset_provisioning'), controllerCredentialLimiter, resetProvisioning);
router.post('/:id/revoke-provisioning', controllersModule, loadOwnedController, requireEngineeringAccess('controllers', 'revoke_provisioning'), controllerCredentialLimiter, revokeProvisioning);
router.post('/:id/credentials/rotate', controllersModule, loadOwnedController, requireControlRole('rotate_credentials'), controllerCredentialLimiter, rotateControllerCredentials);

export default router;

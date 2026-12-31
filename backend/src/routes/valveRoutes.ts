import express, { Request, Response, NextFunction } from 'express';
import { auth } from '../middleware/auth';
import { API_PAGE_ACCESS, requirePage } from '../middleware/pagePermission';
import { valveCommandLimiter } from '../middleware/rateLimiter';
import { hasControlRole } from '../middleware/controllerAccess';
import { requireEquipmentControlRole } from '../middleware/authorize';
import * as valveController from '../controllers/valveController';

const router = express.Router();

/**
 * Acknowledging / resolving alarms requires a control role (CONTROL_ROLES: super_admin, admin,
 * engineer, supervisor, ews, ows) in addition to ownership (checked in the handler).
 * View-only roles (operator) may still list alarms.
 */
export const requireAlarmControlRole = (req: Request, res: Response, next: NextFunction) => {
  if (req.user && hasControlRole(req.user.role)) return next();
  res.status(403).json({ error: 'FORBIDDEN', message: 'Your role is not permitted to acknowledge or resolve alarms' });
};

// All routes require authentication
router.use(auth);
// Page permission (audit P2-2): users without a page that uses this API are refused.
router.use(requirePage(API_PAGE_ACCESS.valves));

// CRUD Operations
router.post('/', valveController.createValve);
router.get('/:id', valveController.getValve);
router.put('/:id', valveController.updateValve);
router.delete('/:id', valveController.deleteValve);

// Control Operations (with rate limiting to prevent hardware damage)
router.post('/:id/command', requireEquipmentControlRole('valves', 'command'), valveCommandLimiter, valveController.sendValveCommand);
router.post('/:id/confirm-closed', requireEquipmentControlRole('valves', 'confirm_closed'), valveController.confirmValveClosed);
router.patch('/:id/mode', requireEquipmentControlRole('valves', 'set_mode'), valveController.updateValveMode);
router.patch('/:id/alarm-config', requireEquipmentControlRole('valves', 'alarm_config'), valveController.configureValveAlarm);
router.patch('/:id/timer', requireEquipmentControlRole('valves', 'set_timer'), valveController.configureValveTimer);
router.get('/:id/status', valveController.getValveStatus);
router.get('/:id/history', valveController.getValveHistory);

// Alarm Operations
router.get('/:id/alarms', valveController.getValveAlarms);
router.post('/:id/alarms/:alarmId/acknowledge', requireAlarmControlRole, valveController.acknowledgeAlarm);
router.post('/:id/alarms/:alarmId/resolve', requireAlarmControlRole, valveController.resolveAlarm);

// Schedule Operations
router.post('/:id/schedules', requireEquipmentControlRole('valves', 'create_schedule'), valveController.createSchedule);
router.put('/:id/schedules/:scheduleId', requireEquipmentControlRole('valves', 'update_schedule'), valveController.updateSchedule);
router.delete('/:id/schedules/:scheduleId', requireEquipmentControlRole('valves', 'delete_schedule'), valveController.deleteSchedule);

// Bulk Operations
router.get('/manifold/:manifoldId', valveController.getManifoldValves);

export default router;

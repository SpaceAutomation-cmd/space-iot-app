import { Request, Response } from 'express';
import { sendServerError } from '../utils/httpErrors';
import { Valve } from '../models/Valve';
import { Manifold } from '../models/Manifold';
import { ValveCommand } from '../models/ValveCommand';
import { randomUUID as uuidv4 } from 'crypto';   // built-in (L-11: no uuid package)
import {
  MAX_VALVE_DURATION_S, commandValve, confirmClosedOnSite, offNotConfirmedBody, parseValveDuration, switchOffAndConfirm,
} from '../services/valveCommands';
import { logActivity } from '../utils/logActivity';
import { auditSnapshot } from '../utils/auditSanitize';

/**
 * H3 — valve automation is NOT executed anywhere yet: there is no backend schedule runner and the
 * manifold firmware has no AUTO / schedule logic, so nothing could confirm a scheduled action.
 * Until both exist, activating automation is refused (409 AUTOMATION_NOT_ENABLED) instead of
 * silently storing schedules that never run. Deleting schedules and switching to MANUAL stay allowed.
 */
export const VALVE_AUTOMATION_ENABLED = false;
const AUTOMATION_DISABLED = {
  error: 'AUTOMATION_NOT_ENABLED',
  code: 'AUTOMATION_NOT_ENABLED',
  message: 'Automated schedule execution is not enabled yet. Schedules would not run, so they cannot be created, edited or activated. Use manual commands.',
};

/** H2: valve audit entry (sanitized before/after). */
const auditValve = (req: Request, action: string, valve: any, details?: Record<string, unknown>, before?: Record<string, unknown>, after?: Record<string, unknown>) =>
  void logActivity(req.user, action, 'valves', valve?.name ?? (valve?.valveNumber !== undefined ? `Valve ${valve.valveNumber}` : undefined),
    valve?._id ? String(valve._id) : req.params?.id, details, { before, after });



/**
 * Create a new valve
 *
 * @route POST /api/valves
 * @access Private
 */
export const createValve = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      manifoldId,
      esp32PinNumber,
      valveNumber,
      specifications,
      position
    } = req.body;

    // Validation
    if (!manifoldId || !esp32PinNumber || !valveNumber) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Manifold ID, GPIO pin, and valve number are required'
      });
      return;
    }

    // Check if manifold exists and belongs to user
    const manifold = await Manifold.findOne({
      _id: manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(404).json({
        error: 'MANIFOLD_NOT_FOUND',
        message: 'Manifold not found or you do not have access'
      });
      return;
    }

    // Check if valve number already exists for this manifold
    const existingValve = await Valve.findOne({ manifoldId, valveNumber });
    if (existingValve) {
      res.status(409).json({
        error: 'VALVE_EXISTS',
        message: `Valve ${valveNumber} already exists for this manifold`
      });
      return;
    }

    const valve = new Valve({
      valveId: `${manifold.manifoldId}-V${valveNumber}`,
      manifoldId,
      esp32PinNumber,
      valveNumber,
      specifications: specifications || {},
      position: position || { flowOrder: valveNumber }
    });

    await valve.save();

    res.status(201).json({
      success: true,
      message: 'Valve created successfully',
      valve
    });
  } catch (error: any) {
    console.error('Error creating valve:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error creating valve');
  }
};

/**
 * Get single valve
 *
 * @route GET /api/valves/:id
 * @access Private
 */
export const getValve = async (req: Request, res: Response): Promise<void> => {
  try {
    const valve = await Valve.findById(req.params.id).populate('manifoldId', 'name manifoldId');

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership via manifold
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    res.json({
      success: true,
      valve
    });
  } catch (error: any) {
    console.error('Error fetching valve:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error fetching valve');
  }
};

/**
 * Update valve
 *
 * @route PUT /api/valves/:id
 * @access Private
 */
export const updateValve = async (req: Request, res: Response): Promise<void> => {
  try {
    const valve = await Valve.findById(req.params.id);

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership via manifold
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    const {
      esp32PinNumber,
      specifications,
      position,
      operationalData
    } = req.body;

    // Update fields
    if (esp32PinNumber !== undefined) valve.esp32PinNumber = esp32PinNumber;
    if (specifications) {
      valve.specifications = { ...valve.specifications, ...specifications };
    }
    if (position) {
      valve.position = { ...valve.position, ...position };
    }
    if (operationalData && operationalData.mode) {
      valve.operationalData.mode = operationalData.mode;
    }

    await valve.save();

    res.json({
      success: true,
      message: 'Valve updated successfully',
      valve
    });
  } catch (error: any) {
    console.error('Error updating valve:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error updating valve');
  }
};

/**
 * Update valve operating mode
 *
 * @route PATCH /api/valves/:id/mode
 * @access Private
 */
export const updateValveMode = async (req: Request, res: Response): Promise<void> => {
  try {
    const { mode } = req.body;
    if (!mode || !['AUTO', 'MANUAL'].includes(mode)) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Mode must be AUTO or MANUAL'
      });
      return;
    }
    if (mode === 'AUTO' && !VALVE_AUTOMATION_ENABLED) {
      auditValve(req, 'VALVE_AUTOMATION_BLOCKED', null, { attempted: 'set_mode_auto' });
      res.status(409).json(AUTOMATION_DISABLED);
      return;
    }

    const valve = await Valve.findById(req.params.id);
    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    const modeBefore = auditSnapshot(valve, ['operationalData.mode']);
    valve.operationalData.mode = mode;
    await valve.save();
    auditValve(req, 'VALVE_MODE_CHANGED', valve, undefined, modeBefore, auditSnapshot(valve, ['operationalData.mode']));

    if (req.app.get('mqttClient')) {
      const mqttClient = req.app.get('mqttClient');
      mqttClient.publish(
        `manifolds/${manifold.manifoldId}/config`,
        JSON.stringify({
          type: 'MODE',
          valveNumber: valve.valveNumber,
          mode,
          timestamp: Date.now()
        }),
        // Same delivery as valve commands: QoS 0, never retained (one topic carries every valve).
        // Devices subscribe to manifolds/{code}/config (services/mqttAcl.ts, esp32/manifold_controller.ino).
        { qos: 0, retain: false },
        (err?: Error) => { if (err) console.error('Valve config publish failed:', err.message); }
      );
    }

    if (req.app.get('io')) {
      req.app.get('io').to(`manifold-${manifold.manifoldId}`).emit('valveModeUpdated', {
        manifoldId: manifold.manifoldId,
        valveId: valve._id,
        valveNumber: valve.valveNumber,
        mode
      });
    }

    res.json({
      success: true,
      message: 'Valve mode updated successfully',
      valveId: valve._id,
      mode
    });
  } catch (error: any) {
    console.error('Error updating valve mode:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error updating valve mode');
  }
};

/**
 * Configure valve alarm rule
 *
 * @route PATCH /api/valves/:id/alarm-config
 * @access Private
 */
export const configureValveAlarm = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      enabled,
      ruleType,
      metric,
      operator,
      threshold,
      triggerStatus,
      notify
    } = req.body;

    const valve = await Valve.findById(req.params.id);
    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    const alarmBefore = auditSnapshot(valve, ['alarmConfig']);
    valve.alarmConfig = {
      enabled: enabled !== undefined ? Boolean(enabled) : valve.alarmConfig?.enabled || false,
      ruleType: ruleType || valve.alarmConfig?.ruleType || 'STATUS',
      metric: metric || valve.alarmConfig?.metric || 'status',
      operator: operator || valve.alarmConfig?.operator || '==',
      threshold: threshold !== undefined ? Number(threshold) : valve.alarmConfig?.threshold,
      triggerStatus: triggerStatus || valve.alarmConfig?.triggerStatus || 'FAULT',
      notify: notify !== undefined ? Boolean(notify) : valve.alarmConfig?.notify || true
    };

    await valve.save();
    auditValve(req, 'VALVE_ALARM_CONFIG_CHANGED', valve, undefined, alarmBefore, auditSnapshot(valve, ['alarmConfig']));

    if (req.app.get('mqttClient')) {
      const mqttClient = req.app.get('mqttClient');
      mqttClient.publish(
        `manifolds/${manifold.manifoldId}/config`,
        JSON.stringify({
          type: 'ALARM_CONFIG',
          valveNumber: valve.valveNumber,
          alarmConfig: valve.alarmConfig,
          timestamp: Date.now()
        }),
        // Same delivery as valve commands: QoS 0, never retained (one topic carries every valve).
        // Devices subscribe to manifolds/{code}/config (services/mqttAcl.ts, esp32/manifold_controller.ino).
        { qos: 0, retain: false },
        (err?: Error) => { if (err) console.error('Valve config publish failed:', err.message); }
      );
    }

    res.json({
      success: true,
      message: 'Valve alarm configuration updated',
      alarmConfig: valve.alarmConfig
    });
  } catch (error: any) {
    console.error('Error configuring valve alarm:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error configuring valve alarm');
  }
};

/**
 * Configure valve auto-off timer
 *
 * @route PATCH /api/valves/:id/timer
 * @access Private
 */
export const configureValveTimer = async (req: Request, res: Response): Promise<void> => {
  try {
    const { autoOffDurationSec } = req.body;
    if (typeof autoOffDurationSec !== 'number' || !Number.isInteger(autoOffDurationSec)
      || autoOffDurationSec < 0 || autoOffDurationSec > MAX_VALVE_DURATION_S) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: `autoOffDurationSec must be a whole number of seconds from 0 to ${MAX_VALVE_DURATION_S}`
      });
      return;
    }

    const valve = await Valve.findById(req.params.id);
    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    const timerBefore = auditSnapshot(valve, ['operationalData.autoOffDurationSec']);
    valve.operationalData.autoOffDurationSec = Number(autoOffDurationSec);
    await valve.save();
    auditValve(req, 'VALVE_TIMER_CHANGED', valve, undefined, timerBefore, auditSnapshot(valve, ['operationalData.autoOffDurationSec']));

    if (req.app.get('mqttClient')) {
      const mqttClient = req.app.get('mqttClient');
      mqttClient.publish(
        `manifolds/${manifold.manifoldId}/config`,
        JSON.stringify({
          type: 'AUTO_OFF_TIMER',
          valveNumber: valve.valveNumber,
          autoOffDurationSec: valve.operationalData.autoOffDurationSec,
          timestamp: Date.now()
        }),
        { qos: 0, retain: false },
        (err?: Error) => { if (err) console.error('Valve config publish failed:', err.message); }
      );
    }

    res.json({
      success: true,
      message: 'Valve timer updated successfully',
      valveId: valve._id,
      autoOffDurationSec: valve.operationalData.autoOffDurationSec
    });
  } catch (error: any) {
    console.error('Error configuring valve timer:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error configuring valve timer');
  }
};

/**
 * Delete valve. OFF is sent first; a valve that is (or may be) ON and does not confirm OFF is not
 * deleted (409 VALVE_OFF_NOT_CONFIRMED), because nothing could switch it OFF afterwards.
 *
 * @route DELETE /api/valves/:id
 * @access Private
 */
export const deleteValve = async (req: Request, res: Response): Promise<void> => {
  try {
    const valve = await Valve.findById(req.params.id);

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership via manifold
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    const io = req.app.get('io');
    const unconfirmed = await switchOffAndConfirm({
      manifold, valves: [valve], issuedBy: req.user._id, publisher: req.app.get('mqttClient'),
      emit: io ? (room, event, data) => io.to(room).emit(event, data) : undefined,
    });
    if (unconfirmed.length > 0) {
      auditValve(req, 'VALVE_DELETE_BLOCKED', valve, { reason: 'off_not_confirmed', manifoldId: manifold.manifoldId });
      res.status(409).json(offNotConfirmedBody('Valve', unconfirmed));
      return;
    }

    await Valve.findByIdAndDelete(req.params.id);

    res.json({
      success: true,
      message: 'Valve deleted successfully'
    });
  } catch (error: any) {
    console.error('Error deleting valve:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error deleting valve');
  }
};

/**
 * Send valve command (ON/OFF)
 *
 * Lifecycle (services/valveCommands.ts): ValveCommand PENDING → MQTT publish, callback awaited →
 * SENT (200) or FAILED (503, nothing changes on the valve). The valve records `requestedStatus`;
 * `currentStatus` (= `reportedStatus`) changes only when the device ACKs or reports its status
 * (SCADA-02). Every ON is timed (`duration`, 1..MAX_VALVE_DURATION_S s, default the maximum, N-01):
 * it stores `autoOffAt` in MongoDB and sends `duration` to the firmware; the DB sweep sends the OFF
 * even across restarts (SCADA-01).
 * OFF is accepted in every mode, ignores `duration` and is not rate limited (N-04, N-15).
 *
 * @route POST /api/valves/:id/command
 * @access Private (control roles; rate limited)
 */
export const sendValveCommand = async (req: Request, res: Response): Promise<void> => {
  try {
    const { action } = req.body ?? {};

    // Validation
    if (!action || !['ON', 'OFF'].includes(action)) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Action must be ON or OFF'
      });
      return;
    }
    // A duration only means something for ON. A bad one must never stop an OFF.
    const parsedDuration = parseValveDuration(action === 'ON' ? req.body?.duration : undefined);
    if (!parsedDuration.ok) {
      res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_DURATION', message: parsedDuration.message });
      return;
    }

    const valve = await Valve.findById(req.params.id);

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership via manifold
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    // AUTO mode refuses a manual ON (it uses schedules). OFF must work in every mode (N-04).
    if (action === 'ON' && valve.operationalData.mode === 'AUTO') {
      res.status(400).json({
        error: 'INVALID_MODE',
        message: 'Cannot switch a valve ON manually when it is in AUTO mode'
      });
      return;
    }

    const io = req.app.get('io');
    const before = auditSnapshot(valve, ['operationalData.requestedStatus', 'operationalData.autoOffAt']);
    const result = await commandValve({
      manifold,
      valve,
      action,
      durationSec: parsedDuration.value,
      issuedBy: req.user._id,
      publisher: req.app.get('mqttClient'),
      emit: io ? (room, event, data) => io.to(room).emit(event, data) : undefined,
    });

    if (result.outcome === 'skipped') {
      res.status(404).json({ error: 'VALVE_NOT_FOUND', message: 'Valve not found' });
      return;
    }
    if (result.outcome === 'max_on_reached') {
      res.status(409).json({
        success: false,
        error: 'MAX_ON_REACHED',
        code: 'MAX_ON_REACHED',
        message: `This valve has been ON for the maximum time (${MAX_VALVE_DURATION_S / 3600} hours). It must go OFF before it can be switched ON again.`,
      });
      return;
    }
    const { command, durationSec } = result;
    // The document as stored after the command (services/valveCommands.ts wrote the command fields).
    const sent = result.valve;

    if (command.status !== 'SENT') {
      auditValve(req, 'VALVE_COMMAND_FAILED', valve,
        { command: action, durationSec: durationSec ?? null, commandId: command.commandId, manifoldId: manifold.manifoldId, reason: command.errorMessage });
      res.status(503).json({
        success: false,
        error: 'COMMAND_NOT_SENT',
        code: 'COMMAND_NOT_SENT',
        message: command.errorMessage === 'broker_disconnected'
          ? 'The MQTT broker is not connected. The command was not sent.'
          : 'The command could not be published. It was not sent.',
        commandId: command.commandId,
        status: 'FAILED',
        reportedStatus: valve.operationalData.currentStatus,
      });
      return;
    }

    sent.operationalData.cycleCount += 1;
    if (parsedDuration.value !== undefined) sent.operationalData.autoOffDurationSec = parsedDuration.value;
    await sent.save();
    auditValve(req, 'VALVE_COMMAND_SENT', sent,
      { command: action, durationSec: durationSec ?? null, commandId: command.commandId, manifoldId: manifold.manifoldId },
      before, auditSnapshot(sent, ['operationalData.requestedStatus', 'operationalData.autoOffAt']));

    // Get queue position
    const queuePosition = await ValveCommand.countDocuments({
      manifoldId: manifold._id,
      status: 'PENDING',
      createdAt: { $lt: command.createdAt }
    });

    res.json({
      success: true,
      message: `Valve command ${action} sent; waiting for the device to confirm`,
      commandId: command.commandId,
      status: command.status,
      requestedStatus: action,
      // Device-confirmed state: unchanged until the ACK / status message arrives.
      reportedStatus: sent.operationalData.currentStatus,
      ...(durationSec !== undefined ? { durationSec, autoOffAt: command.autoOffAt } : {}),
      queuePosition,
      estimatedExecutionTime: new Date(Date.now() + (queuePosition * 500)) // 500ms per command
    });
  } catch (error: any) {
    console.error('Error sending valve command:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error sending valve command');
  }
};

/**
 * "Checked on site, valve is closed": clears a waiting "OFF not confirmed" block. Sends nothing to the
 * board. Body `{ confirm: true }` is required. The user and time are kept on the valve and in the
 * activity log.
 *
 * @route POST /api/valves/:id/confirm-closed
 * @access Private (control roles, owner of the manifold)
 */
export const confirmValveClosed = async (req: Request, res: Response): Promise<void> => {
  try {
    const valve = await Valve.findById(req.params.id);
    if (!valve) {
      res.status(404).json({ error: 'VALVE_NOT_FOUND', message: 'Valve not found' });
      return;
    }
    const manifold = await Manifold.findOne({ _id: valve.manifoldId, owner: req.user._id });
    if (!manifold) {
      res.status(403).json({ error: 'UNAUTHORIZED', message: 'You do not have access to this valve' });
      return;
    }
    if (req.body?.confirm !== true) {
      res.status(400).json({ error: 'CONFIRMATION_REQUIRED', code: 'CONFIRMATION_REQUIRED', message: 'Confirm that the valve was checked on site and is closed.' });
      return;
    }
    const cleared = await confirmClosedOnSite(valve._id, req.user._id);
    if (!cleared) {
      res.status(409).json({ error: 'NOTHING_TO_CONFIRM', code: 'NOTHING_TO_CONFIRM', message: 'No OFF is waiting for confirmation on this valve. Send OFF first.' });
      return;
    }
    await logActivity(req.user, 'VALVE_CLOSED_CONFIRMED_ON_SITE', 'valves', `Valve ${valve.valveNumber}`, String(valve._id), {
      manifoldId: manifold.manifoldId, valveNumber: valve.valveNumber,
      offPendingSince: cleared.offPendingSince, checkedAt: cleared.siteCheckedAt, reportedStatus: valve.operationalData.currentStatus,
    });
    res.json({ success: true, message: 'Recorded: checked on site, valve is closed. No command was sent.', valveId: valve._id, siteCheckedAt: cleared.siteCheckedAt });
  } catch (error: unknown) {
    console.error('Error confirming valve closed:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error confirming valve closed');
  }
};

/**
 * Get valve status
 *
 * @route GET /api/valves/:id/status
 * @access Private
 */
export const getValveStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const valve = await Valve.findById(req.params.id).populate('manifoldId', 'name status');

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    res.json({
      success: true,
      status: {
        valveId: valve.valveId,
        valveNumber: valve.valveNumber,
        currentStatus: valve.operationalData.currentStatus,
        requestedStatus: valve.operationalData.requestedStatus ?? null,
        reportedStatus: valve.operationalData.reportedStatus ?? valve.operationalData.currentStatus,
        reportedAt: valve.operationalData.reportedAt ?? null,
        autoOffAt: valve.operationalData.autoOffAt ?? null,
        // Set while an OFF is not confirmed by the device: the valve may still be ON.
        offPendingSince: valve.operationalData.offPendingSince ?? null,
        mode: valve.operationalData.mode,
        cycleCount: valve.operationalData.cycleCount,
        totalRuntime: valve.operationalData.totalRuntime,
        lastCommand: valve.operationalData.lastCommand
      }
    });
  } catch (error: any) {
    console.error('Error fetching valve status:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error fetching valve status');
  }
};

/**
 * Get valve command history
 *
 * @route GET /api/valves/:id/history
 * @access Private
 */
export const getValveHistory = async (req: Request, res: Response): Promise<void> => {
  try {
    const { limit = 50 } = req.query;

    const valve = await Valve.findById(req.params.id);

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    const commands = await ValveCommand.find({ valveId: valve._id })
      .sort({ createdAt: -1 })
      .limit(Number(limit))
      .populate('issuedBy', 'name email');

    res.json({
      success: true,
      history: commands
    });
  } catch (error: any) {
    console.error('Error fetching valve history:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error fetching valve history');
  }
};

/**
 * Get valve alarms
 *
 * @route GET /api/valves/:id/alarms
 * @access Private
 */
export const getValveAlarms = async (req: Request, res: Response): Promise<void> => {
  try {
    const { acknowledged } = req.query;

    const valve = await Valve.findById(req.params.id);

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    let alarms = valve.alarms;

    // Filter by acknowledged status if provided
    if (acknowledged !== undefined) {
      const isAcknowledged = acknowledged === 'true';
      alarms = alarms.filter(alarm => alarm.acknowledged === isAcknowledged);
    }

    res.json({
      success: true,
      alarms
    });
  } catch (error: any) {
    console.error('Error fetching valve alarms:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error fetching valve alarms');
  }
};

/**
 * Acknowledge alarm
 *
 * @route POST /api/valves/:id/alarms/:alarmId/acknowledge
 * @access Private
 */
export const acknowledgeAlarm = async (req: Request, res: Response): Promise<void> => {
  try {
    const valve = await Valve.findById(req.params.id);

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    const alarm = valve.alarms.find(a => a.alarmId === req.params.alarmId);

    if (!alarm) {
      res.status(404).json({
        error: 'ALARM_NOT_FOUND',
        message: 'Alarm not found'
      });
      return;
    }

    alarm.acknowledged = true;
    alarm.acknowledgedBy = req.user._id;
    alarm.acknowledgedAt = new Date();

    await valve.save();

    res.json({
      success: true,
      message: 'Alarm acknowledged successfully',
      alarm
    });
  } catch (error: any) {
    console.error('Error acknowledging alarm:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error acknowledging alarm');
  }
};

/**
 * Resolve alarm
 *
 * @route POST /api/valves/:id/alarms/:alarmId/resolve
 * @access Private
 */
export const resolveAlarm = async (req: Request, res: Response): Promise<void> => {
  try {
    const valve = await Valve.findById(req.params.id);

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    const alarm = valve.alarms.find(a => a.alarmId === req.params.alarmId);

    if (!alarm) {
      res.status(404).json({
        error: 'ALARM_NOT_FOUND',
        message: 'Alarm not found'
      });
      return;
    }

    const now = new Date();
    alarm.resolved = true;
    alarm.resolvedAt = now;
    // Auto-acknowledge if not yet acknowledged
    if (!alarm.acknowledged) {
      alarm.acknowledged = true;
      alarm.acknowledgedBy = req.user._id;
      alarm.acknowledgedAt = now;
    }

    await valve.save();

    res.json({
      success: true,
      message: 'Alarm resolved successfully',
      alarm
    });
  } catch (error: any) {
    console.error('Error resolving alarm:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error resolving alarm');
  }
};

/**
 * Create irrigation schedule
 *
 * @route POST /api/valves/:id/schedules
 * @access Private
 */
export const createSchedule = async (req: Request, res: Response): Promise<void> => {
  if (!VALVE_AUTOMATION_ENABLED) {
    auditValve(req, 'VALVE_AUTOMATION_BLOCKED', null, { attempted: 'create_schedule' });
    res.status(409).json(AUTOMATION_DISABLED);
    return;
  }
  try {
    const { cronExpression, action, duration, enabled, startAt, endAt } = req.body;

    // Validation
    if (!action) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Action is required'
      });
      return;
    }

    const hasCron = Boolean(cronExpression);
    const hasStartAt = Boolean(startAt);
    const hasEndAt = Boolean(endAt);

    // For ON action: require startAt (endAt optional)
    // For OFF action: require endAt (startAt optional)
    // Either cron or the relevant time field must be provided
    if (!hasCron) {
      if (action === 'ON' && !hasStartAt) {
        res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'startAt is required for ON action (or provide cronExpression)'
        });
        return;
      }
      if (action === 'OFF' && !hasEndAt) {
        res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'endAt is required for OFF action (or provide cronExpression)'
        });
        return;
      }
    }

    let parsedStartAt: Date | undefined;
    let parsedEndAt: Date | undefined;
    if (hasStartAt) {
      parsedStartAt = new Date(startAt);
      if (Number.isNaN(parsedStartAt.getTime())) {
        res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'Invalid startAt date'
        });
        return;
      }
    }
    if (hasEndAt) {
      parsedEndAt = new Date(endAt);
      if (Number.isNaN(parsedEndAt.getTime())) {
        res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'Invalid endAt date'
        });
        return;
      }
    }
    // Only validate ordering when both are provided
    if (parsedStartAt && parsedEndAt && parsedEndAt <= parsedStartAt) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'endAt must be later than startAt'
      });
      return;
    }

    const valve = await Valve.findById(req.params.id);

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    const schedule = {
      scheduleId: uuidv4(),
      enabled: enabled !== undefined ? enabled : true,
      cronExpression: cronExpression || '',
      action,
      duration: duration || 0,
      startAt: parsedStartAt,
      endAt: parsedEndAt,
      createdBy: req.user._id,
      createdAt: new Date()
    };

    valve.schedules.push(schedule);
    await valve.save();

    res.status(201).json({
      success: true,
      message: 'Schedule created successfully',
      schedule
    });
  } catch (error: any) {
    console.error('Error creating schedule:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error creating schedule');
  }
};

/**
 * Update irrigation schedule
 *
 * @route PUT /api/valves/:id/schedules/:scheduleId
 * @access Private
 */
export const updateSchedule = async (req: Request, res: Response): Promise<void> => {
  if (!VALVE_AUTOMATION_ENABLED) {
    auditValve(req, 'VALVE_AUTOMATION_BLOCKED', null, { attempted: 'update_schedule', scheduleId: req.params?.scheduleId });
    res.status(409).json(AUTOMATION_DISABLED);
    return;
  }
  try {
    const valve = await Valve.findById(req.params.id);

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    const schedule = valve.schedules.find(s => s.scheduleId === req.params.scheduleId);

    if (!schedule) {
      res.status(404).json({
        error: 'SCHEDULE_NOT_FOUND',
        message: 'Schedule not found'
      });
      return;
    }

    const { cronExpression, action, duration, enabled, startAt, endAt } = req.body;

    let parsedStartAt: Date | undefined;
    let parsedEndAt: Date | undefined;
    if (startAt !== undefined || endAt !== undefined) {
      parsedStartAt = startAt ? new Date(startAt) : (schedule.startAt ? new Date(schedule.startAt as any) : undefined);
      parsedEndAt = endAt ? new Date(endAt) : (schedule.endAt ? new Date(schedule.endAt as any) : undefined);

      if (
        (parsedStartAt && Number.isNaN(parsedStartAt.getTime())) ||
        (parsedEndAt && Number.isNaN(parsedEndAt.getTime()))
      ) {
        res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'Invalid startAt or endAt date'
        });
        return;
      }

      if (parsedStartAt && parsedEndAt && parsedEndAt <= parsedStartAt) {
        res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'endAt must be later than startAt'
        });
        return;
      }
    }

    // Update fields
    if (cronExpression !== undefined) schedule.cronExpression = cronExpression;
    if (action) schedule.action = action;
    if (duration !== undefined) schedule.duration = duration;
    if (enabled !== undefined) schedule.enabled = enabled;
    if (startAt !== undefined) schedule.startAt = parsedStartAt as any;
    if (endAt !== undefined) schedule.endAt = parsedEndAt as any;

    await valve.save();

    res.json({
      success: true,
      message: 'Schedule updated successfully',
      schedule
    });
  } catch (error: any) {
    console.error('Error updating schedule:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error updating schedule');
  }
};

/**
 * Delete irrigation schedule
 *
 * @route DELETE /api/valves/:id/schedules/:scheduleId
 * @access Private
 */
export const deleteSchedule = async (req: Request, res: Response): Promise<void> => {
  try {
    const valve = await Valve.findById(req.params.id);

    if (!valve) {
      res.status(404).json({
        error: 'VALVE_NOT_FOUND',
        message: 'Valve not found'
      });
      return;
    }

    // Verify ownership
    const manifold = await Manifold.findOne({
      _id: valve.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(403).json({
        error: 'UNAUTHORIZED',
        message: 'You do not have access to this valve'
      });
      return;
    }

    const scheduleIndex = valve.schedules.findIndex(s => s.scheduleId === req.params.scheduleId);

    if (scheduleIndex === -1) {
      res.status(404).json({
        error: 'SCHEDULE_NOT_FOUND',
        message: 'Schedule not found'
      });
      return;
    }

    const removed = auditSnapshot(valve.schedules[scheduleIndex], ['scheduleId', 'action', 'cronExpression', 'startAt', 'endAt', 'duration', 'enabled']);
    valve.schedules.splice(scheduleIndex, 1);
    await valve.save();
    auditValve(req, 'VALVE_SCHEDULE_DELETED', valve, { scheduleId: req.params.scheduleId }, removed, undefined);

    res.json({
      success: true,
      message: 'Schedule deleted successfully'
    });
  } catch (error: any) {
    console.error('Error deleting schedule:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error deleting schedule');
  }
};

/**
 * Get all valves for a manifold
 *
 * @route GET /api/valves/manifold/:manifoldId
 * @access Private
 */
export const getManifoldValves = async (req: Request, res: Response): Promise<void> => {
  try {
    // Verify ownership
    const manifold = await Manifold.findOne({
      _id: req.params.manifoldId,
      owner: req.user._id
    });

    if (!manifold) {
      res.status(404).json({
        error: 'MANIFOLD_NOT_FOUND',
        message: 'Manifold not found or you do not have access'
      });
      return;
    }

    const valves = await Valve.find({ manifoldId: manifold._id })
      .sort({ valveNumber: 1 });

    res.json({
      success: true,
      valves
    });
  } catch (error: any) {
    console.error('Error fetching manifold valves:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error fetching manifold valves');
  }
};

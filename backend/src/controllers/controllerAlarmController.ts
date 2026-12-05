/**
 * 4G controller process alarms (Phase 2A) — /api/controllers/alarms.
 *
 * Listing: any authenticated user, their OWN controllers' alarms only (Alarm.owner = the
 * controller's owner when raised). Acknowledge / resolve: owner + CONTROL_ROLE, the same rule as
 * valve alarms (routes/valveRoutes.ts requireAlarmControlRole). Every acknowledgement and
 * resolution is written to the ActivityLog with the status before and after.
 */
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { Alarm } from '../models/Alarm';
import { NetworkDevice } from '../models/NetworkDevice';
import { controllerHierarchyFilter } from '../services/hierarchyScope';
import { ALARM_SEVERITIES } from '../services/alarmDomain';
import { AlarmEngineError, controllerAlarmEngine, publicAlarm } from '../services/controllerAlarmEngine';
import { logActivity } from '../utils/logActivity';

const STATUSES = ['ACTIVE_UNACK', 'ACTIVE_ACK', 'CLEARED_UNACK', 'CLOSED'] as const;
/** Shorthand status filters. */
const STATUS_GROUPS: Record<string, Record<string, unknown>> = {
  open: { open: true },            // anything not yet closed (default)
  active: { active: true },        // condition currently abnormal
  unacknowledged: { open: true, acknowledged: false },
  history: { open: false },        // closed episodes
  all: {},
};
const LIST_MAX = 200;

const listQuery = z.object({
  deviceId: z.string().refine((v) => mongoose.isValidObjectId(v), 'deviceId must be an id').optional(),
  severity: z.string().max(80).optional(),
  status: z.string().max(80).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  limit: z.string().regex(/^\d{1,4}$/).optional(),
  projectId: z.string().max(40).optional(),
  plantId: z.string().max(40).optional(),
  siteId: z.string().max(40).optional(),
}).strip();

const noteBody = z.object({ note: z.string().trim().max(500).optional() }).strict();

const bad = (res: Response, message: string) => res.status(400).json({ error: 'Invalid request', message, code: 'VALIDATION_ERROR' });

/**
 * GET /api/controllers/alarms?deviceId&projectId|none&plantId&siteId&severity=CRITICAL,HIGH&status=open|active|unacknowledged|history|all|ACTIVE_UNACK,…&from&to&limit
 * Newest first. `summary` counts the caller's OPEN alarms by severity (for badges), within the
 * same device / hierarchy scope. Hierarchy filters use the controllers' CURRENT assignment.
 */
export const listControllerAlarms = async (req: Request, res: Response) => {
  try {
    const parsed = listQuery.safeParse(req.query ?? {});
    if (!parsed.success) return bad(res, parsed.error.issues[0]?.message ?? 'Invalid query');
    const q = parsed.data;
    const filter: Record<string, any> = { owner: req.user._id, sourceType: 'controller' };
    if (q.deviceId) filter.sourceId = q.deviceId;

    // Phase 2B: project / plant / site scope → the caller's controllers currently assigned there.
    const hierarchy = controllerHierarchyFilter(q);
    if (!hierarchy.ok) return bad(res, hierarchy.error);
    if (Object.keys(hierarchy.filter).length) {
      const devices = await NetworkDevice.find({ owner: req.user._id, 'controller.controllerId': { $exists: true }, ...hierarchy.filter }).select('_id');
      const ids = (devices as any[]).map((d) => String(d._id));
      if (q.deviceId) {
        if (!ids.includes(q.deviceId)) return res.json({ alarms: [], summary: { open: 0, unacknowledged: 0, bySeverity: {} } });
      } else {
        filter.sourceId = { $in: ids };
      }
    }

    if (q.severity) {
      const list = q.severity.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
      if (!list.length || list.some((s) => !(ALARM_SEVERITIES as readonly string[]).includes(s))) return bad(res, 'Unknown severity');
      filter.severity = { $in: list };
    }

    const status = (q.status ?? 'open').trim();
    if (STATUS_GROUPS[status.toLowerCase()]) Object.assign(filter, STATUS_GROUPS[status.toLowerCase()]);
    else {
      const list = status.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
      if (!list.length || list.some((s) => !(STATUSES as readonly string[]).includes(s))) return bad(res, 'Unknown status');
      filter.status = { $in: list };
    }

    const range: Record<string, Date> = {};
    for (const key of ['from', 'to'] as const) {
      if (q[key] === undefined) continue;
      const d = new Date(q[key] as string);
      if (Number.isNaN(d.getTime())) return bad(res, `Invalid ${key} date`);
      range[key === 'from' ? '$gte' : '$lte'] = d;
    }
    if (Object.keys(range).length) filter.raisedAt = range;

    const limit = Math.min(LIST_MAX, Math.max(1, Number(q.limit ?? 100) || 100));
    const [rows, open] = await Promise.all([
      Alarm.find(filter).sort({ raisedAt: -1 }).limit(limit),
      Alarm.find({ owner: req.user._id, sourceType: 'controller', open: true, ...(filter.sourceId !== undefined ? { sourceId: filter.sourceId } : {}) }).select('severity active acknowledged'),
    ]);
    const bySeverity: Record<string, number> = {};
    let unacknowledged = 0;
    for (const a of open as any[]) {
      bySeverity[a.severity] = (bySeverity[a.severity] ?? 0) + 1;
      if (!a.acknowledged) unacknowledged += 1;
    }
    res.json({
      alarms: (rows as any[]).map(publicAlarm),
      summary: { open: open.length, unacknowledged, bySeverity },
    });
  } catch (error) {
    console.error('listControllerAlarms error:', error);
    res.status(500).json({ error: 'Failed to load alarms' });
  }
};

function operatorHandler(kind: 'acknowledge' | 'resolve') {
  return async (req: Request, res: Response) => {
    const parsed = noteBody.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, parsed.error.issues[0]?.message ?? 'Invalid body');
    try {
      const actor = { _id: req.user._id, name: req.user.name, email: req.user.email };
      const fn = kind === 'acknowledge' ? controllerAlarmEngine.acknowledge : controllerAlarmEngine.resolve;
      const { alarm, effect, before } = await fn.call(controllerAlarmEngine, req.params.alarmId, String(req.user._id), actor, parsed.data.note);
      if (effect !== 'NO_CHANGE') {
        void logActivity(
          req.user,
          kind === 'acknowledge' ? 'CONTROLLER_ALARM_ACKNOWLEDGED' : 'CONTROLLER_ALARM_RESOLVED',
          'controllers', alarm.sourceName ?? undefined, String(alarm.sourceId),
          { alarmId: String(alarm._id), code: alarm.code, channel: alarm.channel, severity: alarm.severity, ...(parsed.data.note ? { note: parsed.data.note } : {}) },
          { before, after: { status: alarm.status, active: !!alarm.active, acknowledged: !!alarm.acknowledged } },
        );
      }
      res.json({ alarm: publicAlarm(alarm), effect });
    } catch (error) {
      if (error instanceof AlarmEngineError) return res.status(error.status).json({ error: error.message, message: error.message, code: error.code });
      console.error(`${kind}ControllerAlarm error:`, error);
      res.status(500).json({ error: `Failed to ${kind} alarm` });
    }
  };
}

/** POST /api/controllers/alarms/:alarmId/acknowledge { note? } — owner + control role. */
export const acknowledgeControllerAlarm = operatorHandler('acknowledge');
/** POST /api/controllers/alarms/:alarmId/resolve { note? } — owner + control role; 409 while active. */
export const resolveControllerAlarm = operatorHandler('resolve');

import { Request, Response } from 'express';
import { GroundSensorCalibration, IGroundSensorCalibration, ICalibrationHistoryEntry } from '../models/GroundSensorCalibration';
import {
  GLT500T_SPEC, Glt500tCalibration, calibrationStatusOf, factoryDefaults, levelStatusFromVoltage, isSensorFaultStatus,
  normalizeStoredCalibration, validateAirCalibration, validateSiteDimensions, AIR_CAL_SENSOR_FAULT_MESSAGE,
} from '../services/glt500tCalibration';
import { ENGINEERING_ROLES } from '../middleware/controllerAccess';
import { logActivity } from '../utils/logActivity';
import { getGroundMonitoringService } from './groundMonitoringController';

/**
 * /api/ground-monitoring/calibration/:siteKey — GLT500T field calibration of a Ground Monitoring site.
 *
 *   GET                       the stored calibration (or factory defaults, persisted: false)
 *   PUT                       Step 2: { wireLengthM, casingHeightM, correctionM, notes? }
 *   POST …/air-calibration    Step 1: { airZeroVoltageV, levelStatus? } (live voltage in open air)
 *   POST …/restore-factory    air zero back to 0.500 V and correction 0 m (wire and casing kept)
 *
 * `siteKey` is the site's MQTT topic root (e.g. capuf/glt500t/bw3), URL-encoded as one path segment.
 * Records are owner-scoped, like every 4G controller API. The API is called only by the authenticated
 * SCADA wrapper (app/scada/ground-monitoring/page.tsx), never by the sandboxed dashboard, which has no
 * token. The controller copy is updated separately through POST /api/ground-monitoring/command
 * (AIR_CAL / WIRE / CASING / CORRECTION), which the dashboard sends after a successful save here.
 */

/** Topic root: 1–10 segments of letters, digits, '.', '_' or '-' (no '.' or '..' segment), at most 128 characters. */
export const SITE_KEY_REGEX = /^(?!(?:.*\/)?\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,9}$/;

export function normalizeSiteKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().replace(/\/+$/, '');
  return key.length > 0 && key.length <= 128 && SITE_KEY_REGEX.test(key) ? key : null;
}

export const canEditCalibration = (user: { role?: string; isActive?: boolean } | undefined): boolean =>
  !!user && user.isActive !== false && (ENGINEERING_ROLES as readonly string[]).includes(String(user.role));

const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : typeof d === 'string' ? d : null);
const actorName = (user: any): string => String(user?.name || user?.email || 'Unknown');

function historyView(doc: Partial<IGroundSensorCalibration> | null) {
  return (doc?.history ?? []).slice(-GLT500T_SPEC.HISTORY_LIMIT).reverse().map((h) => {
    const v = normalizeStoredCalibration({ ...h, lastCalibrationDate: h.at });
    return {
      at: iso(h.at), action: h.action, byName: h.byName,
      airZeroVoltageV: v.airZeroVoltageV, wireLengthM: v.wireLengthM, casingHeightM: v.casingHeightM, correctionM: v.correctionM,
      calibrationStatus: h.calibrationStatus, notes: h.notes ?? '',
    };
  });
}

function historyEntry(action: ICalibrationHistoryEntry['action'], user: any, cal: Glt500tCalibration, at: Date): ICalibrationHistoryEntry {
  return {
    at, action, by: user._id, byName: actorName(user),
    airZeroVoltageV: cal.airZeroVoltageV, wireLengthM: cal.wireLengthM, casingHeightM: cal.casingHeightM, correctionM: cal.correctionM,
    calibrationStatus: cal.calibrationStatus, notes: cal.notes,
  };
}

/** Stores `next` for (owner, siteKey), appending to the capped history. Returns the stored record. */
async function persist(user: any, siteKey: string, existing: IGroundSensorCalibration | null, next: Glt500tCalibration, entry: ICalibrationHistoryEntry) {
  const history = [...(existing?.history ?? []), entry].slice(-GLT500T_SPEC.HISTORY_LIMIT);
  const fields = {
    sensorModel: GLT500T_SPEC.SENSOR_MODEL,
    airZeroVoltageV: next.airZeroVoltageV,
    airCalibratedAt: next.airCalibratedAt ? new Date(next.airCalibratedAt) : null,
    wireLengthM: next.wireLengthM,
    casingHeightM: next.casingHeightM,
    correctionM: next.correctionM,
    calibrationStatus: next.calibrationStatus,
    lastCalibrationDate: entry.at,
    calibratedBy: actorName(user),
    calibratedById: user._id,
    notes: next.notes,
    history,
  };
  if (existing) {
    await GroundSensorCalibration.updateOne({ _id: existing._id }, { $set: fields });
    return GroundSensorCalibration.findOne({ _id: existing._id });
  }
  return GroundSensorCalibration.create({ owner: user._id, siteTopic: siteKey, deviceKey: siteKey, ...fields });
}

function siteKeyOr400(req: Request, res: Response): string | null {
  const key = normalizeSiteKey(req.params.siteKey);
  if (!key) {
    res.status(400).json({ error: 'Invalid site key', message: 'The site key must be the site\'s MQTT topic root (letters, digits, ".", "_", "-" and "/", at most 128 characters).', code: 'INVALID_SITE_KEY' });
  }
  return key;
}

const bodyObject = (req: Request): Record<string, unknown> | null =>
  (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : null);

const view = (doc: unknown) => normalizeStoredCalibration(doc as Record<string, any> | null);

/** GET — the stored calibration, or the factory defaults (persisted: false). */
export async function getCalibration(req: Request, res: Response) {
  const siteKey = siteKeyOr400(req, res);
  if (!siteKey) return;
  try {
    const doc = await GroundSensorCalibration.findOne({ owner: req.user._id, siteTopic: siteKey });
    return res.json({
      siteKey, persisted: !!doc, calibration: view(doc), history: historyView(doc),
      spec: GLT500T_SPEC, canEdit: canEditCalibration(req.user),
    });
  } catch (err) {
    console.error('[ground-calibration] load failed:', err);
    return res.status(500).json({ error: 'Could not load the calibration', code: 'CALIBRATION_LOAD_FAILED' });
  }
}

/** PUT — Step 2: wire length, casing height and correction. The air zero is kept. Audited. */
export async function saveCalibration(req: Request, res: Response) {
  const siteKey = siteKeyOr400(req, res);
  if (!siteKey) return;
  const body = bodyObject(req);
  if (!body) {
    return res.status(400).json({ error: 'Invalid calibration', code: 'CALIBRATION_INVALID', errors: [{ code: 'BODY_INVALID', field: null, message: 'Send the site dimensions as a JSON object.' }] });
  }
  const check = validateSiteDimensions(body);
  if (!check.ok || !check.value) {
    return res.status(400).json({ error: 'Invalid calibration', code: 'CALIBRATION_INVALID', errors: check.errors });
  }
  try {
    const existing = await GroundSensorCalibration.findOne({ owner: req.user._id, siteTopic: siteKey });
    const before = view(existing);
    const at = new Date();
    const next: Glt500tCalibration = { ...before, ...check.value, lastCalibrationDate: at.toISOString(), calibratedBy: actorName(req.user) };
    next.calibrationStatus = calibrationStatusOf(next);
    const saved = await persist(req.user, siteKey, existing, next, historyEntry('save', req.user, next, at));
    const after = view(saved);
    void logActivity(req.user, 'GROUND_CALIBRATION_SAVED', 'ground_monitoring', siteKey, saved?._id ? String(saved._id) : undefined, {
      siteKey, wireLengthM: after.wireLengthM, casingHeightM: after.casingHeightM, correctionM: after.correctionM,
      sensorDepthM: after.wireLengthM - after.casingHeightM,
    }, { before: { ...before }, after: { ...after } });
    return res.json({ siteKey, persisted: true, calibration: after, history: historyView(saved), canEdit: true });
  } catch (err) {
    console.error('[ground-calibration] save failed:', err);
    return res.status(500).json({ error: 'Could not save the calibration', code: 'CALIBRATION_SAVE_FAILED' });
  }
}

/**
 * POST …/air-calibration — Step 1: the live level voltage with the sensor in open air becomes the zero.
 * Refused (409 SENSOR_FAULT) when the dashboard or the backend's own live cache shows the sensor out of
 * range / disconnected. Audited.
 */
export async function airCalibration(req: Request, res: Response) {
  const siteKey = siteKeyOr400(req, res);
  if (!siteKey) return;
  const body = bodyObject(req);
  if (!body) {
    return res.status(400).json({ error: 'Invalid air calibration', code: 'CALIBRATION_INVALID', errors: [{ code: 'BODY_INVALID', field: null, message: 'Send { airZeroVoltageV } as a JSON object.' }] });
  }
  // The backend's latest telemetry for this site (when it has any) must agree that the sensor is healthy.
  let liveStatus: unknown = body.levelStatus;
  try {
    const t = getGroundMonitoringService().snapshot(siteKey).telemetry;
    if (t && (isSensorFaultStatus(t.level_status) || (t.level_voltage_v !== undefined && levelStatusFromVoltage(t.level_voltage_v) !== 'ok'))) {
      liveStatus = t.level_status && isSensorFaultStatus(t.level_status) ? t.level_status : levelStatusFromVoltage(t.level_voltage_v);
    }
  } catch {
    // No live cache for this key: the dashboard's status is used.
  }
  const check = validateAirCalibration({ airZeroVoltageV: body.airZeroVoltageV, levelStatus: liveStatus });
  if (!check.ok || check.value == null) {
    const fault = check.errors.some((e) => e.code === 'SENSOR_FAULT');
    if (fault) {
      void logActivity(req.user, 'GROUND_AIR_CALIBRATION_REFUSED', 'ground_monitoring', siteKey, undefined, { siteKey, reason: 'sensor_fault', levelStatus: typeof liveStatus === 'string' ? liveStatus.slice(0, 24) : null });
    }
    return res.status(fault ? 409 : 400).json({
      error: fault ? 'Sensor fault' : 'Invalid air calibration',
      message: fault ? AIR_CAL_SENSOR_FAULT_MESSAGE : check.errors[0]?.message,
      code: fault ? 'SENSOR_FAULT' : 'CALIBRATION_INVALID',
      errors: check.errors,
    });
  }
  try {
    const existing = await GroundSensorCalibration.findOne({ owner: req.user._id, siteTopic: siteKey });
    const before = view(existing);
    const at = new Date();
    const next: Glt500tCalibration = {
      ...before, airZeroVoltageV: check.value, airCalibratedAt: at.toISOString(), calibrationStatus: 'VALID',
      lastCalibrationDate: at.toISOString(), calibratedBy: actorName(req.user),
    };
    const saved = await persist(req.user, siteKey, existing, next, historyEntry('air-calibration', req.user, next, at));
    const after = view(saved);
    void logActivity(req.user, 'GROUND_AIR_CALIBRATION', 'ground_monitoring', siteKey, saved?._id ? String(saved._id) : undefined, {
      siteKey, airZeroVoltageV: after.airZeroVoltageV, previousAirZeroVoltageV: before.airZeroVoltageV,
    }, { before: { ...before }, after: { ...after } });
    return res.json({ siteKey, persisted: true, calibration: after, history: historyView(saved), canEdit: true });
  } catch (err) {
    console.error('[ground-calibration] air calibration failed:', err);
    return res.status(500).json({ error: 'Could not save the air calibration', code: 'CALIBRATION_SAVE_FAILED' });
  }
}

/**
 * POST …/restore-factory — recovery: air zero back to the factory 0.500 V (calibration REQUIRED) and
 * correction 0 m. Wire length and casing height are physical measurements and are kept. Audited; the
 * previous values stay in the history.
 */
export async function restoreFactoryCalibration(req: Request, res: Response) {
  const siteKey = siteKeyOr400(req, res);
  if (!siteKey) return;
  try {
    const existing = await GroundSensorCalibration.findOne({ owner: req.user._id, siteTopic: siteKey });
    const before = view(existing);
    const at = new Date();
    const f = factoryDefaults();
    const next: Glt500tCalibration = {
      ...before,
      airZeroVoltageV: f.airZeroVoltageV,
      airCalibratedAt: null,
      correctionM: f.correctionM,
      calibrationStatus: 'REQUIRED',
      lastCalibrationDate: at.toISOString(),
      calibratedBy: actorName(req.user),
      notes: 'Factory calibration restored.',
    };
    const saved = await persist(req.user, siteKey, existing, next, historyEntry('restore-factory', req.user, next, at));
    const after = view(saved);
    void logActivity(req.user, 'GROUND_CALIBRATION_RESTORED', 'ground_monitoring', siteKey, saved?._id ? String(saved._id) : undefined,
      { siteKey, previousAirZeroVoltageV: before.airZeroVoltageV, previousCorrectionM: before.correctionM }, { before: { ...before }, after: { ...after } });
    return res.json({ siteKey, persisted: true, calibration: after, history: historyView(saved), canEdit: true });
  } catch (err) {
    console.error('[ground-calibration] restore failed:', err);
    return res.status(500).json({ error: 'Could not restore the factory calibration', code: 'CALIBRATION_RESTORE_FAILED' });
  }
}

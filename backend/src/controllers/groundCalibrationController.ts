import { Request, Response } from 'express';
import { GroundSensorCalibration, IGroundSensorCalibration, ICalibrationHistoryEntry } from '../models/GroundSensorCalibration';
import {
  GLT500T_SPEC, Glt500tCalibration, buildCalibrationReport, factoryDefaults, formatCalibrationReport,
  validateCalibration, zeroDeviation, FACTORY_GAIN_M_PER_V,
} from '../services/glt500tCalibration';
import { ENGINEERING_ROLES } from '../middleware/controllerAccess';
import { logActivity } from '../utils/logActivity';

/**
 * /api/ground-monitoring/calibration/:siteKey — GLT500T calibration of a Ground Monitoring site.
 *
 * `siteKey` is the site's MQTT topic root (e.g. spaceauto/gw/bw3), URL-encoded as one path segment.
 * Records are owner-scoped, like every 4G controller API: each user reads and writes the calibration
 * of the sites they work on, and never sees another user's. The API is called only by the
 * authenticated SCADA wrapper (app/scada/ground-monitoring/page.tsx), never by the sandboxed
 * dashboard, which has no token.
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

/** API view of a stored record (or the factory defaults for a site never calibrated). */
function toView(doc: Partial<IGroundSensorCalibration> | null): Glt500tCalibration {
  if (!doc) return factoryDefaults();
  return {
    sensorModel: GLT500T_SPEC.SENSOR_MODEL,
    sensorRangeM: GLT500T_SPEC.SENSOR_RANGE_M,
    factoryZeroV: GLT500T_SPEC.FACTORY_ZERO_V,
    factoryFullScaleV: GLT500T_SPEC.FACTORY_FULL_SCALE_V,
    activeProfile: doc.activeProfile === 'field' ? 'field' : 'factory',
    actualZeroV: doc.actualZeroV ?? null,
    actualSpanV: doc.actualSpanV ?? null,
    spanReferenceHeadM: doc.spanReferenceHeadM ?? null,
    installationDepthM: doc.installationDepthM ?? GLT500T_SPEC.DEFAULT_INSTALLATION_DEPTH_M,
    cableLengthM: doc.cableLengthM ?? GLT500T_SPEC.DEFAULT_CABLE_LENGTH_M,
    calibrationOffsetV: doc.calibrationOffsetV ?? null,
    calibrationGain: doc.calibrationGain ?? null,
    calibrationStatus: doc.calibrationStatus ?? 'REQUIRED',
    lastCalibrationDate: iso(doc.lastCalibrationDate),
    calibratedBy: doc.calibratedBy ?? null,
    notes: doc.notes ?? '',
  };
}

function historyView(doc: Partial<IGroundSensorCalibration> | null) {
  return (doc?.history ?? []).slice(-GLT500T_SPEC.HISTORY_LIMIT).reverse().map((h) => ({
    at: iso(h.at), action: h.action, byName: h.byName, activeProfile: h.activeProfile,
    actualZeroV: h.actualZeroV ?? null, actualSpanV: h.actualSpanV ?? null, spanReferenceHeadM: h.spanReferenceHeadM ?? null,
    installationDepthM: h.installationDepthM, cableLengthM: h.cableLengthM,
    calibrationOffsetV: h.calibrationOffsetV ?? null, calibrationGain: h.calibrationGain ?? null,
    calibrationStatus: h.calibrationStatus, zeroDeviationAcknowledged: !!h.zeroDeviationAcknowledged, notes: h.notes ?? '',
  }));
}

function historyEntry(action: ICalibrationHistoryEntry['action'], user: any, cal: Glt500tCalibration, at: Date, ack: boolean): ICalibrationHistoryEntry {
  return {
    at, action, by: user._id, byName: actorName(user), activeProfile: cal.activeProfile,
    actualZeroV: cal.actualZeroV, actualSpanV: cal.actualSpanV, spanReferenceHeadM: cal.spanReferenceHeadM,
    installationDepthM: cal.installationDepthM, cableLengthM: cal.cableLengthM,
    calibrationOffsetV: cal.calibrationOffsetV, calibrationGain: cal.calibrationGain,
    calibrationStatus: cal.calibrationStatus, zeroDeviationAcknowledged: ack, notes: cal.notes,
  };
}

/** Stores `next` for (owner, siteKey), appending to the capped history. Returns the stored record. */
async function persist(user: any, siteKey: string, existing: IGroundSensorCalibration | null, next: Glt500tCalibration, entry: ICalibrationHistoryEntry) {
  const history = [...(existing?.history ?? []), entry].slice(-GLT500T_SPEC.HISTORY_LIMIT);
  const fields = {
    sensorModel: GLT500T_SPEC.SENSOR_MODEL,
    sensorRangeM: GLT500T_SPEC.SENSOR_RANGE_M,
    factoryZeroV: GLT500T_SPEC.FACTORY_ZERO_V,
    factoryFullScaleV: GLT500T_SPEC.FACTORY_FULL_SCALE_V,
    activeProfile: next.activeProfile,
    actualZeroV: next.actualZeroV,
    actualSpanV: next.actualSpanV,
    spanReferenceHeadM: next.spanReferenceHeadM,
    installationDepthM: next.installationDepthM,
    cableLengthM: next.cableLengthM,
    calibrationOffsetV: next.calibrationOffsetV,
    calibrationGain: next.calibrationGain,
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

/** GET — the stored calibration, or the factory defaults (persisted: false). */
export async function getCalibration(req: Request, res: Response) {
  const siteKey = siteKeyOr400(req, res);
  if (!siteKey) return;
  try {
    const doc = await GroundSensorCalibration.findOne({ owner: req.user._id, siteTopic: siteKey });
    return res.json({
      siteKey, persisted: !!doc, calibration: toView(doc), history: historyView(doc),
      spec: GLT500T_SPEC, canEdit: canEditCalibration(req.user),
    });
  } catch (err) {
    console.error('[ground-calibration] load failed:', err);
    return res.status(500).json({ error: 'Could not load the calibration', code: 'CALIBRATION_LOAD_FAILED' });
  }
}

/** PUT — validates strictly, recomputes offset and gain here, audits, returns the record and report. */
export async function saveCalibration(req: Request, res: Response) {
  const siteKey = siteKeyOr400(req, res);
  if (!siteKey) return;
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'Invalid calibration', code: 'CALIBRATION_INVALID', errors: [{ code: 'BODY_INVALID', field: null, message: 'Send the calibration as a JSON object.' }], warnings: [] });
  }
  // Server-owned fields are never taken from the client.
  const input: Record<string, unknown> = { ...body };
  for (const k of ['calibrationOffsetV', 'calibrationGain', 'calibrationStatus', 'lastCalibrationDate', 'calibratedBy']) delete input[k];
  if (input.notes != null && typeof input.notes !== 'string') input.notes = String(input.notes);

  const check = validateCalibration(input, { requireZeroDeviationAck: true });
  if (!check.ok || !check.value) {
    const onlyAck = check.errors.length > 0 && check.errors.every((e) => e.code === 'ZERO_DEVIATION_UNCONFIRMED');
    return res.status(onlyAck ? 409 : 400).json({
      error: onlyAck ? 'Zero deviation not confirmed' : 'Invalid calibration',
      code: onlyAck ? 'ZERO_DEVIATION_UNCONFIRMED' : 'CALIBRATION_INVALID',
      errors: check.errors, warnings: check.warnings,
    });
  }
  try {
    const existing = await GroundSensorCalibration.findOne({ owner: req.user._id, siteTopic: siteKey });
    const before = toView(existing);
    const at = new Date();
    const ack = input.zeroDeviationAcknowledged === true;
    const next: Glt500tCalibration = { ...check.value, calibrationStatus: 'VALID', lastCalibrationDate: at.toISOString(), calibratedBy: actorName(req.user) };
    const saved = await persist(req.user, siteKey, existing, next, historyEntry('save', req.user, next, at, ack));
    const after = toView(saved);
    const report = buildCalibrationReport({ siteKey, before, after, at: at.toISOString(), by: actorName(req.user), action: 'save' });
    const zero = after.activeProfile === 'field' && after.actualZeroV != null ? zeroDeviation(after.actualZeroV) : null;
    void logActivity(req.user, 'GROUND_CALIBRATION_SAVED', 'ground_monitoring', siteKey, saved?._id ? String(saved._id) : undefined, {
      siteKey, activeProfile: after.activeProfile, calibrationOffsetV: after.calibrationOffsetV, calibrationGain: after.calibrationGain,
      zeroDeviationV: zero ? zero.deviationV : null, zeroDeviationAcknowledged: ack, warnings: check.warnings.map((w) => w.code),
    }, { before: { ...before }, after: { ...after } });
    return res.json({
      siteKey, persisted: true, calibration: after, history: historyView(saved), warnings: check.warnings,
      report, reportText: formatCalibrationReport(report), canEdit: true,
    });
  } catch (err) {
    console.error('[ground-calibration] save failed:', err);
    return res.status(500).json({ error: 'Could not save the calibration', code: 'CALIBRATION_SAVE_FAILED' });
  }
}

/**
 * POST …/restore-factory — back to the factory profile. Field points are cleared from the active
 * record (they stay in the history), installation depth and cable length are kept, and the status is
 * REQUIRED until the factory curve is verified in the field and saved.
 */
export async function restoreFactoryCalibration(req: Request, res: Response) {
  const siteKey = siteKeyOr400(req, res);
  if (!siteKey) return;
  try {
    const existing = await GroundSensorCalibration.findOne({ owner: req.user._id, siteTopic: siteKey });
    const before = toView(existing);
    const at = new Date();
    const next: Glt500tCalibration = {
      ...factoryDefaults(),
      installationDepthM: before.installationDepthM,
      cableLengthM: before.cableLengthM,
      calibrationOffsetV: 0,
      calibrationGain: FACTORY_GAIN_M_PER_V,
      calibrationStatus: 'REQUIRED',
      lastCalibrationDate: at.toISOString(),
      calibratedBy: actorName(req.user),
      notes: 'Factory calibration restored.',
    };
    const saved = await persist(req.user, siteKey, existing, next, historyEntry('restore-factory', req.user, next, at, false));
    const after = toView(saved);
    const report = buildCalibrationReport({ siteKey, before, after, at: at.toISOString(), by: actorName(req.user), action: 'restore-factory' });
    void logActivity(req.user, 'GROUND_CALIBRATION_RESTORED', 'ground_monitoring', siteKey, saved?._id ? String(saved._id) : undefined,
      { siteKey, previousProfile: before.activeProfile }, { before: { ...before }, after: { ...after } });
    return res.json({
      siteKey, persisted: true, calibration: after, history: historyView(saved), warnings: [],
      report, reportText: formatCalibrationReport(report), canEdit: true,
    });
  } catch (err) {
    console.error('[ground-calibration] restore failed:', err);
    return res.status(500).json({ error: 'Could not restore the factory calibration', code: 'CALIBRATION_RESTORE_FAILED' });
  }
}

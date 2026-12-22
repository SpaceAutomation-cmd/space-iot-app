import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { GroundSensorCalibration, IGroundSensorCalibration, ICalibrationHistoryEntry } from '../models/GroundSensorCalibration';
import {
  GLT500T_SPEC, Glt500tCalibration, calibrationStatusOf, factoryDefaults, levelStatusFromVoltage, isSensorFaultStatus,
  normalizeStoredCalibration, validateAirCalibration, validateSiteDimensions, AIR_CAL_SENSOR_FAULT_MESSAGE,
  AIR_WINDOW_REASONS, DIP_MATCH_TOO_LARGE_MESSAGE, dipMeterCorrection, evaluateLevel,
} from '../services/glt500tCalibration';
import { canCalibrateGroundSites, groundCalibrationScope } from '../services/groundSiteAccess';
import { findSiteCalibration } from '../services/groundCalibrationStore';
import { logActivity } from '../utils/logActivity';
import { getGroundMonitoringService } from './groundMonitoringController';

/**
 * /api/ground-monitoring/calibration/:siteKey — GLT500T field calibration of a Ground Monitoring site.
 *
 *   GET                       the stored calibration (or factory defaults, persisted: false)
 *   PUT                       Step 2 / Advanced: { wireLengthM, casingHeightM?, correctionM?, waterDensityKgM3?,
 *                             notes?, dipMeterBglM? }. Omitted casing / correction = 0 m; omitted density =
 *                             the stored one. With dipMeterBglM ("Match to Dip Meter") the correction is
 *                             dipMeterBglM − raw BGL, from the backend's live reading when it has one.
 *   POST …/air-calibration    Step 1: { airZeroVoltageV?, levelStatus?, source?, samples?, spreadMv? }
 *                             source 'controller' (the controller's 30 s average, AIR_CAL=START),
 *                             'dashboard' (the dashboard's 30 s average, older firmware) or 'instant'
 *                             (default; airZeroVoltageV omitted = the backend's latest live voltage)
 *   POST …/restore-factory    air zero back to 0.500 V and correction 0 m (wire and casing kept)
 *
 * `siteKey` is the site's MQTT topic root (e.g. capuf/glt500t/bw3), URL-encoded as one path segment.
 * Site scope (services/groundSiteAccess.ts): a site the caller cannot access (not its owner, not in its
 * allowedUsers, not an administrator) answers 404 SITE_NOT_FOUND, like an unknown one. A registered site
 * has ONE record, found by its topic root (services/groundCalibrationStore.ts findSiteCalibration:
 * the most recently calibrated record of the topic, whoever it is filed under) and filed under its
 * current GroundSite owner, so a change of owner never detaches it. The owner, every user it is
 * shared with and the administrators all read and update the same active calibration; the history entry and the
 * ActivityLog record name who made each change. Writes need the Ground Monitoring Calibration
 * permission (services/groundSiteAccess.ts canCalibrateGroundSites), checked by the router. The API is called only by the authenticated
 * SCADA wrapper (app/scada/ground-monitoring/page.tsx), never by the sandboxed dashboard, which has no
 * token. The controller copy is updated separately through POST /api/ground-monitoring/command
 * (AIR_CAL / WIRE / CASING / CORRECTION / DENSITY), which the dashboard sends after a successful save here.
 */

/** Topic root: 1–10 segments of letters, digits, '.', '_' or '-' (no '.' or '..' segment), at most 128 characters. */
export const SITE_KEY_REGEX = /^(?!(?:.*\/)?\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,9}$/;

export function normalizeSiteKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().replace(/\/+$/, '');
  return key.length > 0 && key.length <= 128 && SITE_KEY_REGEX.test(key) ? key : null;
}

export const canEditCalibration = canCalibrateGroundSites;

const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : typeof d === 'string' ? d : null);
const actorName = (user: any): string => String(user?.name || user?.email || 'Unknown');

function historyView(doc: Partial<IGroundSensorCalibration> | null) {
  return (doc?.history ?? []).slice(-GLT500T_SPEC.HISTORY_LIMIT).reverse().map((h) => {
    const v = normalizeStoredCalibration({ ...h, lastCalibrationDate: h.at });
    return {
      at: iso(h.at), action: h.action, byName: h.byName,
      airZeroVoltageV: v.airZeroVoltageV, wireLengthM: v.wireLengthM, casingHeightM: v.casingHeightM, correctionM: v.correctionM,
      waterDensityKgM3: v.waterDensityKgM3, calibrationStatus: h.calibrationStatus, notes: h.notes ?? '',
    };
  });
}

function historyEntry(action: ICalibrationHistoryEntry['action'], user: any, cal: Glt500tCalibration, at: Date): ICalibrationHistoryEntry {
  return {
    at, action, by: user._id, byName: actorName(user),
    airZeroVoltageV: cal.airZeroVoltageV, wireLengthM: cal.wireLengthM, casingHeightM: cal.casingHeightM, correctionM: cal.correctionM,
    waterDensityKgM3: cal.waterDensityKgM3, calibrationStatus: cal.calibrationStatus, notes: cal.notes,
  };
}

type Scope = { owner: Types.ObjectId | string; registered: boolean };

/**
 * The site's record. Registered site: the topic's canonical record, whoever it is filed under (the
 * current owner, a previous owner, or a caller's pre-per-site record), so it survives a change of
 * owner. Unregistered topic (administrators only): the caller's own record, as before.
 */
async function loadRecord(scope: Scope, user: any, siteKey: string) {
  if (scope.registered) return findSiteCalibration(siteKey);
  return GroundSensorCalibration.findOne({ owner: user._id, siteTopic: siteKey });
}

/** Resolves the caller's scope for the site, or answers 404 SITE_NOT_FOUND (audited for writes). */
async function scopeOr404(req: Request, res: Response, siteKey: string, action: string | null): Promise<Scope | null> {
  const scope = await groundCalibrationScope(req.user, siteKey);
  if (!scope) {
    if (action) void logActivity(req.user, 'GROUND_CALIBRATION_DENIED', 'ground_monitoring', siteKey, undefined, { action, reason: 'site_not_in_scope' });
    res.status(404).json({ error: 'Site not found', message: 'No such Ground Monitoring site.', code: 'SITE_NOT_FOUND' });
  }
  return scope;
}

/** Stores `next` as the site's record (scope owner, siteKey), appending to the capped history. Returns the stored record. */
async function persist(user: any, scope: Scope, siteKey: string, existing: IGroundSensorCalibration | null, next: Glt500tCalibration, entry: ICalibrationHistoryEntry) {
  const history = [...(existing?.history ?? []), entry].slice(-GLT500T_SPEC.HISTORY_LIMIT);
  const fields = {
    sensorModel: GLT500T_SPEC.SENSOR_MODEL,
    airZeroVoltageV: next.airZeroVoltageV,
    airCalibratedAt: next.airCalibratedAt ? new Date(next.airCalibratedAt) : null,
    wireLengthM: next.wireLengthM,
    casingHeightM: next.casingHeightM,
    correctionM: next.correctionM,
    waterDensityKgM3: next.waterDensityKgM3,
    calibrationStatus: next.calibrationStatus,
    lastCalibrationDate: entry.at,
    calibratedBy: actorName(user),
    calibratedById: user._id,
    notes: next.notes,
    history,
  };
  let saved;
  if (existing) {
    // Updated in place. A record filed under someone else (a previous owner, a pre-per-site record) is
    // moved to the site's owner, unless that owner already holds another record of the topic.
    const move = String(existing.owner) !== String(scope.owner)
      && !(await GroundSensorCalibration.findOne({ owner: scope.owner, siteTopic: siteKey }));
    await GroundSensorCalibration.updateOne({ _id: existing._id }, { $set: { ...fields, ...(move ? { owner: scope.owner } : {}) } });
    saved = await GroundSensorCalibration.findOne({ _id: existing._id });
  } else {
    saved = await GroundSensorCalibration.create({ owner: scope.owner, siteTopic: siteKey, deviceKey: siteKey, ...fields });
  }
  // The controller-restore cache (services/groundMonitoringMqttService.ts) must see the new values at once.
  try { getGroundMonitoringService().calibrationChanged(siteKey); } catch { /* no live service (tests, tools) */ }
  return saved;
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

const LIVE_MAX_AGE_MS = 60_000;

/** The backend's latest telemetry for the site, when it is at most a minute old. */
function liveTelemetry(siteKey: string) {
  try {
    const snap = getGroundMonitoringService().snapshot(siteKey);
    if (!snap.telemetry || !snap.telemetryAt || Date.now() - Date.parse(snap.telemetryAt) > LIVE_MAX_AGE_MS) return null;
    return snap.telemetry;
  } catch {
    return null;
  }
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** GET — the stored calibration, or the factory defaults (persisted: false). */
export async function getCalibration(req: Request, res: Response) {
  const siteKey = siteKeyOr400(req, res);
  if (!siteKey) return;
  try {
    const scope = await scopeOr404(req, res, siteKey, null);
    if (!scope) return;
    const doc = await loadRecord(scope, req.user, siteKey);
    return res.json({
      siteKey, persisted: !!doc, calibration: view(doc), history: historyView(doc),
      spec: GLT500T_SPEC, canEdit: await canEditCalibration(req.user),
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
  const dip = body.dipMeterBglM;
  if (dip !== undefined && !isFiniteNumber(dip)) {
    return res.status(400).json({ error: 'Invalid calibration', code: 'CALIBRATION_INVALID', errors: [{ code: 'DIP_INVALID', field: 'dipMeterBglM', message: 'Enter the dip meter reading in metres below ground level.' }] });
  }
  try {
    const scope = await scopeOr404(req, res, siteKey, 'save');
    if (!scope) return;
    const existing = await loadRecord(scope, req.user, siteKey);
    const before = view(existing);
    const { dipMeterBglM: _dip, ...dims } = body;
    const check = validateSiteDimensions({ waterDensityKgM3: before.waterDensityKgM3, ...dims });
    if (!check.ok || !check.value) {
      return res.status(400).json({ error: 'Invalid calibration', code: 'CALIBRATION_INVALID', errors: check.errors });
    }
    const at = new Date();
    const next: Glt500tCalibration = { ...before, ...check.value, lastCalibrationDate: at.toISOString(), calibratedBy: actorName(req.user) };
    next.calibrationStatus = calibrationStatusOf(next);

    // "Match to Dip Meter": correction = dip − raw BGL (backend's live reading, else the dashboard's value).
    let match: { dipMeterBglM: number; bglRawM: number | null; source: 'live' | 'dashboard' } | null = null;
    if (isFiniteNumber(dip)) {
      const t = liveTelemetry(siteKey);
      if (t && t.level_voltage_v !== undefined) {
        const reading = evaluateLevel({ levelVoltageV: t.level_voltage_v, levelStatus: t.level_status, calibration: next });
        const m = dipMeterCorrection({ dipMeterBglM: dip, reading });
        if (!m.ok || m.correctionM == null) {
          const code = m.errors[0]?.code ?? 'DIP_INVALID';
          void logActivity(req.user, 'GROUND_CALIBRATION_DIP_MATCH_REFUSED', 'ground_monitoring', siteKey, undefined, { siteKey, dipMeterBglM: dip, bglRawM: reading.bglRawM, reason: code });
          return res.status(code === 'DIP_DIFFERENCE_TOO_LARGE' || code === 'DIP_INVALID' ? 400 : 409).json({ error: 'Dip meter match refused', message: m.errors[0]?.message, code, errors: m.errors });
        }
        next.correctionM = m.correctionM;
        match = { dipMeterBglM: dip, bglRawM: reading.bglRawM, source: 'live' };
      } else {
        if (Math.abs(next.correctionM) > GLT500T_SPEC.DIP_MATCH_MAX_CORRECTION_M + 1e-9) {
          return res.status(400).json({ error: 'Dip meter match refused', message: DIP_MATCH_TOO_LARGE_MESSAGE, code: 'DIP_DIFFERENCE_TOO_LARGE', errors: [{ code: 'DIP_DIFFERENCE_TOO_LARGE', field: 'dipMeterBglM', message: DIP_MATCH_TOO_LARGE_MESSAGE }] });
        }
        match = { dipMeterBglM: dip, bglRawM: null, source: 'dashboard' };
      }
    }

    const action = match ? 'dip-meter-match' : 'save';
    const saved = await persist(req.user, scope, siteKey, existing, next, historyEntry(action, req.user, next, at));
    const after = view(saved);
    if (match) {
      void logActivity(req.user, 'GROUND_CALIBRATION_DIP_MATCH', 'ground_monitoring', siteKey, saved?._id ? String(saved._id) : undefined, {
        siteKey, ...match, previousCorrectionM: before.correctionM, correctionM: after.correctionM,
      }, { before: { ...before }, after: { ...after } });
    } else {
      void logActivity(req.user, 'GROUND_CALIBRATION_SAVED', 'ground_monitoring', siteKey, saved?._id ? String(saved._id) : undefined, {
        siteKey, wireLengthM: after.wireLengthM, casingHeightM: after.casingHeightM, correctionM: after.correctionM,
        waterDensityKgM3: after.waterDensityKgM3, sensorDepthM: after.wireLengthM - after.casingHeightM,
      }, { before: { ...before }, after: { ...after } });
    }
    return res.json({ siteKey, persisted: true, calibration: after, history: historyView(saved), canEdit: true });
  } catch (err) {
    console.error('[ground-calibration] save failed:', err);
    return res.status(500).json({ error: 'Could not save the calibration', code: 'CALIBRATION_SAVE_FAILED' });
  }
}

const AIR_SOURCES = ['instant', 'controller', 'dashboard'] as const;
type AirSource = (typeof AIR_SOURCES)[number];

/**
 * POST …/air-calibration — Step 1: a voltage measured with the sensor in open air becomes the zero.
 *   source 'controller'  the controller's 30-second average (its applied AIR_CAL=START ACK)
 *   source 'dashboard'   the dashboard's 30-second telemetry average (controllers without AIR_CAL=START);
 *                        samples / spreadMv must pass the same open-air checks
 *   source 'instant'     airZeroVoltageV, or (omitted) the backend's latest live voltage
 * The 30-second sources must lie in the open-air window (0.70–0.88 V). Refused (409 SENSOR_FAULT) when
 * the dashboard or the backend's own live cache shows the sensor out of range / disconnected. Audited.
 */
export async function airCalibration(req: Request, res: Response) {
  const siteKey = siteKeyOr400(req, res);
  if (!siteKey) return;
  const body = bodyObject(req);
  if (!body) {
    return res.status(400).json({ error: 'Invalid air calibration', code: 'CALIBRATION_INVALID', errors: [{ code: 'BODY_INVALID', field: null, message: 'Send { airZeroVoltageV } as a JSON object.' }] });
  }
  if (body.source !== undefined && !(AIR_SOURCES as readonly unknown[]).includes(body.source)) {
    return res.status(400).json({ error: 'Invalid air calibration', code: 'CALIBRATION_INVALID', errors: [{ code: 'SOURCE_INVALID', field: 'source', message: `source must be one of ${AIR_SOURCES.join(', ')}.` }] });
  }
  let scope: Scope | null;
  try {
    scope = await scopeOr404(req, res, siteKey, 'air_calibration');
  } catch (err) {
    console.error('[ground-calibration] scope lookup failed:', err);
    return res.status(500).json({ error: 'Could not save the air calibration', code: 'CALIBRATION_SAVE_FAILED' });
  }
  if (!scope) return;
  const source = (body.source ?? 'instant') as AirSource;
  const samples = isFiniteNumber(body.samples) && Number.isInteger(body.samples) && body.samples >= 0 && body.samples <= 1_000_000 ? body.samples : null;
  const spreadMv = isFiniteNumber(body.spreadMv) && body.spreadMv >= 0 && body.spreadMv <= 10_000 ? Math.round(body.spreadMv * 100) / 100 : null;
  // The backend's latest telemetry for this site (when it has any) must agree that the sensor is healthy.
  let liveStatus: unknown = body.levelStatus;
  let liveVoltage: number | undefined;
  try {
    const t = getGroundMonitoringService().snapshot(siteKey).telemetry;
    if (t && (isSensorFaultStatus(t.level_status) || (t.level_voltage_v !== undefined && levelStatusFromVoltage(t.level_voltage_v) !== 'ok'))) {
      liveStatus = t.level_status && isSensorFaultStatus(t.level_status) ? t.level_status : levelStatusFromVoltage(t.level_voltage_v);
    }
  } catch {
    // No live cache for this key: the dashboard's status is used.
  }
  if (body.airZeroVoltageV === undefined && source === 'instant') liveVoltage = liveTelemetry(siteKey)?.level_voltage_v;
  const airZero = body.airZeroVoltageV === undefined ? liveVoltage : body.airZeroVoltageV;
  const check = validateAirCalibration({ airZeroVoltageV: airZero, levelStatus: liveStatus });
  if (check.ok && check.value != null && source !== 'instant') {
    // The 30-second result: an open-air value, steady, from enough readings.
    const S = GLT500T_SPEC;
    let reason: keyof typeof AIR_WINDOW_REASONS | null = null;
    if (check.value < S.AIR_WINDOW_MIN_V || check.value > S.AIR_WINDOW_MAX_V) reason = 'out_of_air_window';
    else if (source === 'dashboard' && (samples == null || samples < S.AIR_CAL_MIN_TELEMETRY_SAMPLES)) reason = 'insufficient_samples';
    else if (source === 'dashboard' && (spreadMv == null || spreadMv > S.AIR_CAL_MAX_SPREAD_V * 1000 + 1e-6)) reason = 'not_steady';
    if (reason) {
      void logActivity(req.user, 'GROUND_AIR_CALIBRATION_REFUSED', 'ground_monitoring', siteKey, undefined, { siteKey, reason, source, airZeroVoltageV: check.value, samples, spreadMv });
      return res.status(400).json({ error: 'Invalid air calibration', message: AIR_WINDOW_REASONS[reason], code: reason.toUpperCase(), errors: [{ code: reason.toUpperCase(), field: 'airZeroVoltageV', message: AIR_WINDOW_REASONS[reason] }] });
    }
  }
  if (!check.ok || check.value == null) {
    const fault = check.errors.some((e) => e.code === 'SENSOR_FAULT');
    if (fault) {
      void logActivity(req.user, 'GROUND_AIR_CALIBRATION_REFUSED', 'ground_monitoring', siteKey, undefined, { siteKey, reason: 'sensor_fault', source, levelStatus: typeof liveStatus === 'string' ? liveStatus.slice(0, 24) : null });
    }
    return res.status(fault ? 409 : 400).json({
      error: fault ? 'Sensor fault' : 'Invalid air calibration',
      message: fault ? AIR_CAL_SENSOR_FAULT_MESSAGE : check.errors[0]?.message,
      code: fault ? 'SENSOR_FAULT' : 'CALIBRATION_INVALID',
      errors: check.errors,
    });
  }
  try {
    const existing = await loadRecord(scope, req.user, siteKey);
    const before = view(existing);
    const at = new Date();
    const next: Glt500tCalibration = {
      ...before, airZeroVoltageV: check.value, airCalibratedAt: at.toISOString(), calibrationStatus: 'VALID',
      lastCalibrationDate: at.toISOString(), calibratedBy: actorName(req.user),
    };
    const saved = await persist(req.user, scope, siteKey, existing, next, historyEntry('air-calibration', req.user, next, at));
    const after = view(saved);
    void logActivity(req.user, 'GROUND_AIR_CALIBRATION', 'ground_monitoring', siteKey, saved?._id ? String(saved._id) : undefined, {
      siteKey, airZeroVoltageV: after.airZeroVoltageV, previousAirZeroVoltageV: before.airZeroVoltageV, source, samples, spreadMv,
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
    const scope = await scopeOr404(req, res, siteKey, 'restore_factory');
    if (!scope) return;
    const existing = await loadRecord(scope, req.user, siteKey);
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
    const saved = await persist(req.user, scope, siteKey, existing, next, historyEntry('restore-factory', req.user, next, at));
    const after = view(saved);
    void logActivity(req.user, 'GROUND_CALIBRATION_RESTORED', 'ground_monitoring', siteKey, saved?._id ? String(saved._id) : undefined,
      { siteKey, previousAirZeroVoltageV: before.airZeroVoltageV, previousCorrectionM: before.correctionM }, { before: { ...before }, after: { ...after } });
    return res.json({ siteKey, persisted: true, calibration: after, history: historyView(saved), canEdit: true });
  } catch (err) {
    console.error('[ground-calibration] restore failed:', err);
    return res.status(500).json({ error: 'Could not restore the factory calibration', code: 'CALIBRATION_RESTORE_FAILED' });
  }
}

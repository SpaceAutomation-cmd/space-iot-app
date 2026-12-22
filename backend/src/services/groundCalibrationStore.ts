/**
 * The ONE saved GLT500T calibration of a Ground Monitoring site (models/GroundSensorCalibration.ts),
 * found by the site's topic root, never by who owns the site today.
 *
 * Records are stored per (owner, siteTopic) (unique index, kept for older records). Before this
 * module the site's record was looked up under the CURRENT GroundSite.owner only, so a site whose
 * owner changed (Admin Panel › Sites, the per-site access grid replacing an unchecked owner with the
 * acting administrator, revoking a user's sites, or deleting and re-registering the site) suddenly
 * read as "no saved calibration" (factory defaults) while the real record sat under the old owner.
 *
 * Now:
 *   - findSiteCalibration(siteTopic)  the site's record = the most recently calibrated record of that
 *     topic, whoever it is filed under (lastCalibrationDate, else updatedAt / createdAt);
 *   - adoptSiteCalibration(siteTopic, owner)  files that record under the new owner when the owner
 *     changes (called by every owner-changing route). Nothing is ever deleted: when the new owner
 *     already has an older record of the topic, the newest one stays where it is and is still the
 *     one findSiteCalibration returns.
 *   - savedDeviceCalibration(doc)  the values the controller must hold (for the automatic
 *     cloud-to-controller restore in services/groundMonitoringMqttService.ts), only the fields the
 *     record really stores.
 */
import { Types } from 'mongoose';
import { GroundSensorCalibration, IGroundSensorCalibration } from '../models/GroundSensorCalibration';
import { DEVICE_COMMANDS, normalizeStoredCalibration } from './glt500tCalibration';

type CalDoc = IGroundSensorCalibration & { _id: Types.ObjectId };

const time = (d: unknown): number => {
  const t = d instanceof Date ? d.getTime() : typeof d === 'string' ? Date.parse(d) : NaN;
  return Number.isFinite(t) ? t : 0;
};

/** Newest real calibration first: lastCalibrationDate, then updatedAt, then createdAt. */
export function calibrationRecency(doc: { lastCalibrationDate?: unknown; updatedAt?: unknown; createdAt?: unknown }): [number, number, number] {
  return [time(doc.lastCalibrationDate), time(doc.updatedAt), time(doc.createdAt)];
}

export function newestCalibration<T extends { lastCalibrationDate?: unknown; updatedAt?: unknown; createdAt?: unknown }>(docs: readonly T[]): T | null {
  let best: T | null = null;
  let bestKey: [number, number, number] | null = null;
  for (const d of docs) {
    const k = calibrationRecency(d);
    if (!bestKey || k[0] > bestKey[0] || (k[0] === bestKey[0] && (k[1] > bestKey[1] || (k[1] === bestKey[1] && k[2] > bestKey[2])))) {
      best = d; bestKey = k;
    }
  }
  return best;
}

/** The site's saved calibration record (a Mongoose document), whoever it is filed under; null if none. */
export async function findSiteCalibration(siteTopic: string): Promise<CalDoc | null> {
  const docs = await GroundSensorCalibration.find({ siteTopic }) as unknown as CalDoc[];
  return newestCalibration(docs ?? []);
}

/**
 * File the site's record under `owner` (after GroundSite.owner changed). Never deletes or overwrites a
 * record: when `owner` already holds an older record of this topic the newest stays where it is
 * (findSiteCalibration still returns it). Never throws; returns what it did.
 */
export async function adoptSiteCalibration(siteTopic: string, owner: Types.ObjectId | string): Promise<{ moved: boolean; from: string | null; reason?: string }> {
  try {
    const doc = await findSiteCalibration(siteTopic);
    if (!doc) return { moved: false, from: null, reason: 'no_record' };
    const from = String(doc.owner);
    if (from === String(owner)) return { moved: false, from, reason: 'already_owner' };
    const clash = await GroundSensorCalibration.findOne({ owner, siteTopic });
    if (clash && String(clash._id) !== String(doc._id)) return { moved: false, from, reason: 'owner_has_older_record' };
    await GroundSensorCalibration.updateOne({ _id: doc._id }, { $set: { owner } });
    return { moved: true, from };
  } catch (err) {
    console.error('[ground-calibration] owner hand-over failed:', (err as Error)?.message ?? err);
    return { moved: false, from: null, reason: 'error' };
  }
}

/** Device command key → telemetry field (AIR_CAL → air_zero_v, …). */
export type RestoreKey = 'WIRE' | 'CASING' | 'CORRECTION' | 'DENSITY' | 'AIR_CAL';
/** The order restore commands go out: WIRE before CASING (the firmware needs casing < wire). */
export const RESTORE_KEYS: readonly RestoreKey[] = ['WIRE', 'CASING', 'CORRECTION', 'DENSITY', 'AIR_CAL'];

export type DeviceCalibration = Partial<Record<RestoreKey, number>>;

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const round = (v: number, decimals: number) => Math.round(v * 10 ** decimals) / 10 ** decimals || 0;

/**
 * What the controller must hold according to the saved record, rounded as the device stores it
 * (AIR_CAL 4 decimals, DENSITY 1, lengths 3). Only fields the record really stores:
 *   AIR_CAL      only after a real Air Calibration (airCalibratedAt set): a site never air-calibrated
 *                in SCADA keeps whatever zero the controller has;
 *   WIRE         stored wire length (or the legacy installation depth);
 *   CASING / CORRECTION / DENSITY   when stored.
 * null when nothing is stored.
 */
export function savedDeviceCalibration(doc: Record<string, any> | null | undefined): DeviceCalibration | null {
  if (!doc) return null;
  const v = normalizeStoredCalibration(doc);
  const out: DeviceCalibration = {};
  if (v.airCalibratedAt) out.AIR_CAL = round(v.airZeroVoltageV, DEVICE_COMMANDS.AIR_CAL.decimals);
  if (isNum(doc.wireLengthM) || isNum(doc.installationDepthM)) out.WIRE = round(v.wireLengthM, DEVICE_COMMANDS.WIRE.decimals);
  if (isNum(doc.casingHeightM)) out.CASING = round(v.casingHeightM, DEVICE_COMMANDS.CASING.decimals);
  if (isNum(doc.correctionM)) out.CORRECTION = round(v.correctionM, DEVICE_COMMANDS.CORRECTION.decimals);
  if (isNum(doc.waterDensityKgM3)) out.DENSITY = round(v.waterDensityKgM3, DEVICE_COMMANDS.DENSITY.decimals);
  return Object.keys(out).length ? out : null;
}

/** The production loader for the MQTT service: the site's saved device calibration. */
export async function loadSavedDeviceCalibration(siteTopic: string): Promise<DeviceCalibration | null> {
  return savedDeviceCalibration((await findSiteCalibration(siteTopic)) as unknown as Record<string, any> | null);
}

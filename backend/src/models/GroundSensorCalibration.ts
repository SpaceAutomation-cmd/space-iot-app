import mongoose, { Schema } from 'mongoose';
import { CALIBRATION_STATUSES, GLT500T_SPEC } from '../services/glt500tCalibration';

/**
 * GLT500T field calibration of one Ground Monitoring site (topic root), per owner. The sandboxed
 * dashboard cannot keep it in localStorage, so the backend is the source of truth (the ESP32 keeps its
 * own copy in NVS, see firmware/groundwater_glt500t, and is sent every change over …/calibration/cmd).
 *
 * Current fields: airZeroVoltageV + airCalibratedAt (Air Calibration), wireLengthM, casingHeightM,
 * correctionM, waterDensityKgM3 (missing = 1000 kg/m³). They have no schema defaults on purpose: a record written before 2026-12 (two-point
 * schema: activeProfile, actualZeroV, actualSpanV, spanReferenceHeadM, installationDepthM, cableLengthM)
 * must stay distinguishable so services/glt500tCalibration.ts normalizeStoredCalibration can map it
 * (missing casing → 0 m, field zero → air zero, installation depth → wire length). The legacy fields are
 * kept readable and are never written again.
 */
export interface ICalibrationHistoryEntry {
  at: Date;
  action: 'save' | 'air-calibration' | 'restore-factory' | 'dip-meter-match';
  by: mongoose.Types.ObjectId;
  byName: string;
  airZeroVoltageV?: number | null;
  wireLengthM?: number | null;
  casingHeightM?: number | null;
  correctionM?: number | null;
  waterDensityKgM3?: number | null;
  calibrationStatus: string;
  notes: string;
  // Legacy (two-point schema) history entries
  activeProfile?: string;
  actualZeroV?: number | null;
  actualSpanV?: number | null;
  spanReferenceHeadM?: number | null;
  installationDepthM?: number;
  cableLengthM?: number;
}

export interface IGroundSensorCalibration extends mongoose.Document {
  owner: mongoose.Types.ObjectId;
  siteTopic: string;
  deviceKey: string;
  sensorModel: string;
  airZeroVoltageV: number | null;
  airCalibratedAt: Date | null;
  wireLengthM: number | null;
  casingHeightM: number | null;
  correctionM: number | null;
  waterDensityKgM3: number | null;
  calibrationStatus: 'VALID' | 'REQUIRED' | 'INVALID';
  lastCalibrationDate: Date | null;
  calibratedBy: string | null;
  calibratedById: mongoose.Types.ObjectId | null;
  notes: string;
  history: ICalibrationHistoryEntry[];
  // Legacy (read-only)
  activeProfile?: 'factory' | 'field';
  actualZeroV?: number | null;
  actualSpanV?: number | null;
  spanReferenceHeadM?: number | null;
  installationDepthM?: number;
  cableLengthM?: number;
  createdAt: Date;
  updatedAt: Date;
}

const historySchema = new Schema<ICalibrationHistoryEntry>({
  at: { type: Date, required: true },
  action: { type: String, enum: ['save', 'air-calibration', 'restore-factory', 'dip-meter-match'], required: true },
  by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  byName: { type: String, default: '' },
  airZeroVoltageV: { type: Number },
  wireLengthM: { type: Number },
  casingHeightM: { type: Number },
  correctionM: { type: Number },
  waterDensityKgM3: { type: Number },
  calibrationStatus: { type: String, enum: [...CALIBRATION_STATUSES, 'INVALID'], required: true },
  notes: { type: String, default: '', maxlength: 1000 },
  activeProfile: { type: String },
  actualZeroV: { type: Number },
  actualSpanV: { type: Number },
  spanReferenceHeadM: { type: Number },
  installationDepthM: { type: Number },
  cableLengthM: { type: Number },
}, { _id: false });

const schema = new Schema<IGroundSensorCalibration>({
  owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  siteTopic: { type: String, required: true, maxlength: 128 },
  deviceKey: { type: String, default: '', maxlength: 128 },
  sensorModel: { type: String, default: GLT500T_SPEC.SENSOR_MODEL, enum: [GLT500T_SPEC.SENSOR_MODEL] },
  airZeroVoltageV: { type: Number },
  airCalibratedAt: { type: Date },
  wireLengthM: { type: Number },
  casingHeightM: { type: Number },
  correctionM: { type: Number },
  waterDensityKgM3: { type: Number },
  calibrationStatus: { type: String, enum: [...CALIBRATION_STATUSES, 'INVALID'], default: 'REQUIRED' },
  lastCalibrationDate: { type: Date, default: null },
  calibratedBy: { type: String, default: null },
  calibratedById: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  notes: { type: String, default: '', maxlength: 1000 },
  history: { type: [historySchema], default: [] },
  // Legacy two-point schema (read by normalizeStoredCalibration; never written)
  activeProfile: { type: String },
  actualZeroV: { type: Number },
  actualSpanV: { type: Number },
  spanReferenceHeadM: { type: Number },
  installationDepthM: { type: Number },
  cableLengthM: { type: Number },
}, { timestamps: true });

schema.index({ owner: 1, siteTopic: 1 }, { unique: true });

export const GroundSensorCalibration = mongoose.model<IGroundSensorCalibration>('GroundSensorCalibration', schema);

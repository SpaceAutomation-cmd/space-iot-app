import mongoose, { Schema } from 'mongoose';
import { CALIBRATION_PROFILES, CALIBRATION_STATUSES, GLT500T_SPEC } from '../services/glt500tCalibration';

/**
 * GLT500T calibration of one Ground Monitoring site (topic root), per owner. The sandboxed dashboard
 * cannot keep it in localStorage, so the backend is the source of truth (the ESP32 keeps its own copy
 * in NVS, see firmware/groundwater_glt500t). Factory constants are stored for the report but never
 * accepted from clients (services/glt500tCalibration.ts validateCalibration).
 */
export interface ICalibrationHistoryEntry {
  at: Date;
  action: 'save' | 'restore-factory';
  by: mongoose.Types.ObjectId;
  byName: string;
  activeProfile: string;
  actualZeroV: number | null;
  actualSpanV: number | null;
  spanReferenceHeadM: number | null;
  installationDepthM: number;
  cableLengthM: number;
  calibrationOffsetV: number | null;
  calibrationGain: number | null;
  calibrationStatus: string;
  zeroDeviationAcknowledged: boolean;
  notes: string;
}

export interface IGroundSensorCalibration extends mongoose.Document {
  owner: mongoose.Types.ObjectId;
  siteTopic: string;
  deviceKey: string;
  sensorModel: string;
  sensorRangeM: number;
  factoryZeroV: number;
  factoryFullScaleV: number;
  activeProfile: 'factory' | 'field';
  actualZeroV: number | null;
  actualSpanV: number | null;
  spanReferenceHeadM: number | null;
  installationDepthM: number;
  cableLengthM: number;
  calibrationOffsetV: number | null;
  calibrationGain: number | null;
  calibrationStatus: 'VALID' | 'REQUIRED' | 'INVALID';
  lastCalibrationDate: Date | null;
  calibratedBy: string | null;
  calibratedById: mongoose.Types.ObjectId | null;
  notes: string;
  history: ICalibrationHistoryEntry[];
  createdAt: Date;
  updatedAt: Date;
}

const historySchema = new Schema<ICalibrationHistoryEntry>({
  at: { type: Date, required: true },
  action: { type: String, enum: ['save', 'restore-factory'], required: true },
  by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  byName: { type: String, default: '' },
  activeProfile: { type: String, enum: [...CALIBRATION_PROFILES], required: true },
  actualZeroV: { type: Number, default: null },
  actualSpanV: { type: Number, default: null },
  spanReferenceHeadM: { type: Number, default: null },
  installationDepthM: { type: Number, required: true },
  cableLengthM: { type: Number, required: true },
  calibrationOffsetV: { type: Number, default: null },
  calibrationGain: { type: Number, default: null },
  calibrationStatus: { type: String, enum: [...CALIBRATION_STATUSES], required: true },
  zeroDeviationAcknowledged: { type: Boolean, default: false },
  notes: { type: String, default: '', maxlength: 1000 },
}, { _id: false });

const schema = new Schema<IGroundSensorCalibration>({
  owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  siteTopic: { type: String, required: true, maxlength: 128 },
  deviceKey: { type: String, default: '', maxlength: 128 },
  sensorModel: { type: String, default: GLT500T_SPEC.SENSOR_MODEL, enum: [GLT500T_SPEC.SENSOR_MODEL] },
  sensorRangeM: { type: Number, default: GLT500T_SPEC.SENSOR_RANGE_M },
  factoryZeroV: { type: Number, default: GLT500T_SPEC.FACTORY_ZERO_V },
  factoryFullScaleV: { type: Number, default: GLT500T_SPEC.FACTORY_FULL_SCALE_V },
  activeProfile: { type: String, enum: [...CALIBRATION_PROFILES], default: 'factory' },
  actualZeroV: { type: Number, default: null },
  actualSpanV: { type: Number, default: null },
  spanReferenceHeadM: { type: Number, default: null },
  installationDepthM: { type: Number, default: GLT500T_SPEC.DEFAULT_INSTALLATION_DEPTH_M },
  cableLengthM: { type: Number, default: GLT500T_SPEC.DEFAULT_CABLE_LENGTH_M },
  calibrationOffsetV: { type: Number, default: null },
  calibrationGain: { type: Number, default: null },
  calibrationStatus: { type: String, enum: [...CALIBRATION_STATUSES], default: 'REQUIRED' },
  lastCalibrationDate: { type: Date, default: null },
  calibratedBy: { type: String, default: null },
  calibratedById: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  notes: { type: String, default: '', maxlength: 1000 },
  history: { type: [historySchema], default: [] },
}, { timestamps: true });

schema.index({ owner: 1, siteTopic: 1 }, { unique: true });

export const GroundSensorCalibration = mongoose.model<IGroundSensorCalibration>('GroundSensorCalibration', schema);

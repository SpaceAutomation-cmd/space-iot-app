import mongoose from 'mongoose';

/**
 * Ground Monitoring historian: GLT500T groundwater telemetry kept PERMANENTLY for reports
 * (Reports › Groundwater Monitoring). There is deliberately NO TTL index; nothing expires.
 *
 * Written by services/groundMonitoringMqttService.ts (persistGroundTelemetry), throttled per site:
 * once per GROUND_HISTORY_SAVE_INTERVAL_SEC (default 60 s), and immediately when level_status /
 * temperature_status / cal_count change or water_level_bgl_m moves by >= 0.05 m since the last
 * saved point. Retained MQTT messages (replays of an old reading) are not stored.
 * Steady state ≈ 1.4k docs per site per day (≈ 0.5M per site per year).
 *
 * `timestamp` is when the backend received the reading (the firmware sends no clock).
 */
export interface IGroundTelemetry {
  siteTopic: string;
  siteId: string;
  timestamp: Date;
  waterLevelBglM?: number;
  temperatureC?: number;
  levelVoltageV?: number;
  temperatureVoltageV?: number;
  depthM?: number;
  wireLengthM?: number;
  correctionM?: number;
  levelStatus?: string;
  temperatureStatus?: string;
  signalCsq?: number;
  uptimeS?: number;
  calCount?: number;
  seq?: number;
  fw?: string;
}

const groundTelemetrySchema = new mongoose.Schema<IGroundTelemetry>({
  // siteTopic is indexed through the compound index below (its leading key).
  siteTopic: { type: String, required: true, maxlength: 200 },
  siteId: { type: String, required: true, maxlength: 64, index: true },
  timestamp: { type: Date, required: true, index: true },
  waterLevelBglM: Number,
  temperatureC: Number,
  levelVoltageV: Number,
  temperatureVoltageV: Number,
  depthM: Number,
  wireLengthM: Number,
  correctionM: Number,
  levelStatus: { type: String, maxlength: 48 },
  temperatureStatus: { type: String, maxlength: 48 },
  signalCsq: Number,
  uptimeS: Number,
  calCount: Number,
  seq: Number,
  fw: { type: String, maxlength: 48 },
}, { versionKey: false });

groundTelemetrySchema.index({ siteTopic: 1, timestamp: -1 });

export const GroundTelemetry = mongoose.model<IGroundTelemetry>('GroundTelemetry', groundTelemetrySchema);

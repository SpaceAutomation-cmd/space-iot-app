import mongoose from 'mongoose';
import { RETENTION, declareTtlIndex, ttlSeconds } from '../utils/retention';

/** Retention is opt-in for the historian (0 = permanent). */
const retentionTtl = ttlSeconds(RETENTION.groundTelemetry);

/**
 * Ground Monitoring historian: GLT500T groundwater telemetry kept PERMANENTLY for reports
 * (Reports › Groundwater Monitoring) by default: GROUND_TELEMETRY_RETENTION_DAYS=0 (the default)
 * declares NO TTL index and nothing expires. A positive value (days) adds a TTL index on
 * `timestamp` (utils/retention.ts) in place of the plain `timestamp_1` index.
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
  // With retention on, the TTL index (same key) replaces this plain index.
  timestamp: { type: Date, required: true, index: retentionTtl === null },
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
if (retentionTtl !== null) declareTtlIndex(groundTelemetrySchema, RETENTION.groundTelemetry);

export const GroundTelemetry = mongoose.model<IGroundTelemetry>('GroundTelemetry', groundTelemetrySchema);

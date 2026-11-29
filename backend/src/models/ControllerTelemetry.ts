import mongoose from 'mongoose';
import { HISTORY_RETENTION_DAYS } from '../services/controllerProtocol';

/**
 * Sampled telemetry history for 4G controllers.
 *
 * Written on DI/DO/AO change (at most once per 5 s), on reboot, and otherwise once per 60 s.
 * Upper bound ≈ 18.7k docs/controller/day; steady state ≈ 1.4k. 30-day TTL.
 * A regular collection with a TTL index is used instead of a MongoDB time-series
 * collection, which would require MongoDB 5+ on the production cluster.
 */
export interface IControllerTelemetry extends mongoose.Document {
  device: mongoose.Types.ObjectId;
  controllerId: string;
  ts: Date;
  di: boolean[];
  do: boolean[];
  aiV: number[];
  aoV: number[];
  uptimeS: number;
  reason: 'interval' | 'change' | 'reboot';
}

const controllerTelemetrySchema = new mongoose.Schema<IControllerTelemetry>({
  device: { type: mongoose.Schema.Types.ObjectId, ref: 'NetworkDevice', required: true },
  controllerId: { type: String, required: true },
  ts: { type: Date, required: true },
  di: { type: [Boolean], required: true },
  do: { type: [Boolean], required: true },
  aiV: { type: [Number], required: true },
  aoV: { type: [Number], required: true },
  uptimeS: { type: Number, required: true },
  reason: { type: String, enum: ['interval', 'change', 'reboot'], required: true },
});

controllerTelemetrySchema.index({ device: 1, ts: -1 });
controllerTelemetrySchema.index({ ts: 1 }, { expireAfterSeconds: HISTORY_RETENTION_DAYS * 24 * 3600 });

export const ControllerTelemetry = mongoose.model<IControllerTelemetry>('ControllerTelemetry', controllerTelemetrySchema);

import mongoose from 'mongoose';

/**
 * Relay / setpoint / value command sent to a Wi-Fi (ESP32) device on devices/{_id}/control
 * (audit H-02). Same lifecycle as ValveCommand:
 *   PENDING → SENT (broker accepted the publish) → ACKNOWLEDGED | FAILED (device ACK on
 *   devices/{_id}/ack) | EXPIRED (no ACK before expiresAt). A publish error → FAILED.
 * Documents are removed DEVICE_COMMAND_RETENTION_DAYS (default 30) after creation.
 */
export type DeviceCommandStatus = 'PENDING' | 'SENT' | 'ACKNOWLEDGED' | 'FAILED' | 'EXPIRED';

export interface IDeviceCommand extends mongoose.Document {
  commandId: string;
  device: mongoose.Types.ObjectId;
  issuedBy: mongoose.Types.ObjectId;
  topic: string;
  payload: Record<string, unknown>;
  status: DeviceCommandStatus;
  sentAt?: Date;
  acknowledgedAt?: Date;
  expiresAt: Date;
  errorMessage?: string;
  createdAt: Date;
  updatedAt: Date;
}

const retentionDays = (() => {
  const n = Number(process.env.DEVICE_COMMAND_RETENTION_DAYS);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 30;
})();

const deviceCommandSchema = new mongoose.Schema({
  commandId: { type: String, required: true, unique: true, index: true },
  device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true, index: true },
  issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  topic: { type: String, required: true },
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  status: {
    type: String,
    enum: ['PENDING', 'SENT', 'ACKNOWLEDGED', 'FAILED', 'EXPIRED'],
    default: 'PENDING',
    index: true,
  },
  sentAt: Date,
  acknowledgedAt: Date,
  expiresAt: { type: Date, required: true },
  errorMessage: { type: String, maxlength: 200 },
}, { timestamps: true });

deviceCommandSchema.index({ status: 1, expiresAt: 1 });
deviceCommandSchema.index({ createdAt: 1 }, { expireAfterSeconds: retentionDays * 24 * 60 * 60 });

export const DeviceCommand = mongoose.model<IDeviceCommand>('DeviceCommand', deviceCommandSchema);

import mongoose from 'mongoose';
import { COMMAND_CHANNELS, CommandChannel } from '../services/controllerProtocol';

/**
 * Append-only audit trail of 4G controller output commands.
 *
 * Lifecycle: PENDING → SENT → CONFIRMED | TIMEOUT | FAILED, or SUPERSEDED / CANCELLED.
 * SENT only means the broker accepted the publish. CONFIRMED only means later telemetry
 * reported the requested state (the current firmware has no command-ID acknowledgement).
 * No TTL — this is the audit trail.
 */
export const COMMAND_STATUSES = ['PENDING', 'SENT', 'CONFIRMED', 'TIMEOUT', 'FAILED', 'SUPERSEDED', 'CANCELLED'] as const;
export type ControllerCommandStatus = (typeof COMMAND_STATUSES)[number];
export const OPEN_COMMAND_STATUSES: ControllerCommandStatus[] = ['PENDING', 'SENT'];

export type CommandFailureReason =
  | 'publish_failed'
  | 'broker_disconnected'
  | 'controller_rebooted'
  | 'device_deleted';

export interface IControllerCommand extends mongoose.Document {
  commandId: string;
  device: mongoose.Types.ObjectId;
  controllerId: string;
  owner: mongoose.Types.ObjectId;
  issuedBy: mongoose.Types.ObjectId;
  clientRequestId: string;
  channel: CommandChannel;
  kind: 'digital' | 'analog';
  requestedValue: number;
  expectedValue: number;
  payload: string;
  status: ControllerCommandStatus;
  noChangeExpected: boolean;
  failureReason?: CommandFailureReason;
  observedValue?: number;
  sentAt?: Date;
  resolvedAt?: Date;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const controllerCommandSchema = new mongoose.Schema<IControllerCommand>(
  {
    commandId: { type: String, required: true, unique: true },
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'NetworkDevice', required: true },
    controllerId: { type: String, required: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    clientRequestId: { type: String, required: true, maxlength: 64 },
    channel: { type: String, enum: COMMAND_CHANNELS, required: true },
    kind: { type: String, enum: ['digital', 'analog'], required: true },
    requestedValue: { type: Number, required: true },
    expectedValue: { type: Number, required: true },
    payload: { type: String, required: true, maxlength: 16 },
    status: { type: String, enum: COMMAND_STATUSES, required: true, default: 'PENDING' },
    noChangeExpected: { type: Boolean, default: false },
    failureReason: {
      type: String,
      enum: ['publish_failed', 'broker_disconnected', 'controller_rebooted', 'device_deleted'],
    },
    observedValue: { type: Number },
    sentAt: { type: Date },
    resolvedAt: { type: Date },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

controllerCommandSchema.index({ device: 1, createdAt: -1 });
controllerCommandSchema.index({ device: 1, channel: 1, status: 1 });
controllerCommandSchema.index({ status: 1, expiresAt: 1 });
controllerCommandSchema.index({ device: 1, clientRequestId: 1 }, { unique: true });

export const ControllerCommand = mongoose.model<IControllerCommand>('ControllerCommand', controllerCommandSchema);

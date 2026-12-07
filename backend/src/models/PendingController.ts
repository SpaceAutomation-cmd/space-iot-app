import mongoose from 'mongoose';
import { PENDING_TTL_DAYS } from '../services/provisioning';

/**
 * Plug & Approve inbox: an UNREGISTERED 4G controller that called POST /api/controllers/bootstrap
 * with a valid, scoped batch token. Nothing is issued while an entry is pending: no credentials,
 * no token use. An engineer / admin approves it (creating an ARMED controller pre-filled with the
 * reported hardware identity — the device's next retry then bootstraps) or rejects it.
 *
 * One entry per IMEI. Entries expire PENDING_TTL_DAYS after `lastSeenAt` (abandoned devices; a
 * rejected device is not refreshed, so it may reappear after that). The number of open entries is
 * capped per batch token and per token owner, so a leaked token cannot flood the inbox.
 */
export const PENDING_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export type PendingStatus = (typeof PENDING_STATUSES)[number];
/** Why a reported board revision is not approvable (null = exact match with an active library profile). */
export const PINOUT_ISSUES = ['PROFILE_UNKNOWN', 'PROFILE_ARCHIVED', 'PINOUT_MISMATCH'] as const;
export type PinoutIssue = (typeof PINOUT_ISSUES)[number];

export interface IPendingController extends mongoose.Document {
  imei: string;
  macAddress?: string | null;
  simIccid?: string | null;
  /** Library profile matching code + revision + pinoutHash (null when it does not match). */
  boardProfileId?: mongoose.Types.ObjectId | null;
  boardProfileCode: string;
  hardwareRevision: string;
  pinoutHash: string;
  pinoutValid: boolean;
  pinoutIssue?: PinoutIssue | null;
  firmwareVersion?: string | null;
  tokenId: mongoose.Types.ObjectId;
  /** Creator of the batch token: inbox visibility and the per-owner flood cap. */
  tokenOwner: mongoose.Types.ObjectId;
  tokenScope?: { projectId?: mongoose.Types.ObjectId | null; plantId?: mongoose.Types.ObjectId | null; siteId?: mongoose.Types.ObjectId | null };
  status: PendingStatus;
  firstSeenAt: Date;
  lastSeenAt: Date;
  attemptCount: number;
  lastIp?: string | null;
  decidedBy?: mongoose.Types.ObjectId | null;
  decidedAt?: Date | null;
  rejectReason?: string | null;
  approvedDeviceId?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const pendingControllerSchema = new mongoose.Schema<IPendingController>(
  {
    imei: { type: String, required: true, match: /^\d{15}$/ },
    macAddress: { type: String, match: /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/, default: null },
    simIccid: { type: String, match: /^\d{18,22}$/, default: null },
    boardProfileId: { type: mongoose.Schema.Types.ObjectId, ref: 'BoardProfile', default: null },
    boardProfileCode: { type: String, required: true, trim: true, uppercase: true, maxlength: 40 },
    hardwareRevision: { type: String, required: true, trim: true, maxlength: 24 },
    pinoutHash: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
    pinoutValid: { type: Boolean, required: true },
    pinoutIssue: { type: String, enum: [...PINOUT_ISSUES, null], default: null },
    firmwareVersion: { type: String, trim: true, maxlength: 40, default: null },
    tokenId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProvisioningToken', required: true },
    tokenOwner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    tokenScope: {
      projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
      plantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Plant', default: null },
      siteId: { type: mongoose.Schema.Types.ObjectId, ref: 'Site', default: null },
    },
    status: { type: String, enum: PENDING_STATUSES, required: true, default: 'PENDING' },
    firstSeenAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    attemptCount: { type: Number, min: 0, default: 1 },
    lastIp: { type: String, maxlength: 64, default: null },
    decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    decidedAt: { type: Date, default: null },
    rejectReason: { type: String, trim: true, maxlength: 300, default: null },
    approvedDeviceId: { type: mongoose.Schema.Types.ObjectId, ref: 'NetworkDevice', default: null },
  },
  { timestamps: true },
);

pendingControllerSchema.index({ imei: 1 }, { unique: true });
pendingControllerSchema.index({ lastSeenAt: 1 }, { expireAfterSeconds: PENDING_TTL_DAYS * 86_400 });
pendingControllerSchema.index({ status: 1, lastSeenAt: -1 });
pendingControllerSchema.index({ tokenId: 1, status: 1 });
pendingControllerSchema.index({ tokenOwner: 1, status: 1 });
pendingControllerSchema.index({ 'tokenScope.projectId': 1, status: 1 });

export const PendingController = mongoose.model<IPendingController>('PendingController', pendingControllerSchema);

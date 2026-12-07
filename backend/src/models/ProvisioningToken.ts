import mongoose from 'mongoose';

/**
 * Provisioning batch token (Fleet commissioning) — replaces any global fleet secret.
 * Scoped (optional project / plant / site / board profile), time-bound (expiresAt is mandatory,
 * ≤ 7 days), use-limited (maxUses ≤ 1000) and revocable. Only `sha256:<hex>` of the token is
 * stored; the raw token is shown once at creation. `remainingUses` is decremented atomically
 * on each successful bootstrap (usedCount = maxUses − remainingUses, kept for display).
 */
export interface IProvisioningToken extends mongoose.Document {
  name: string;
  tokenHash: string;
  tokenPrefix: string;
  projectId?: mongoose.Types.ObjectId;
  plantId?: mongoose.Types.ObjectId;
  siteId?: mongoose.Types.ObjectId;
  boardProfileId?: mongoose.Types.ObjectId;
  expiresAt: Date;
  maxUses: number;
  usedCount: number;
  remainingUses: number;
  revokedAt?: Date | null;
  revokedBy?: mongoose.Types.ObjectId;
  lastUsedAt?: Date;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const provisioningTokenSchema = new mongoose.Schema<IProvisioningToken>(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    tokenHash: { type: String, required: true, match: /^sha256:[0-9a-f]{64}$/, select: false },
    tokenPrefix: { type: String, required: true, maxlength: 16 },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project' },
    plantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Plant' },
    siteId: { type: mongoose.Schema.Types.ObjectId, ref: 'Site' },
    boardProfileId: { type: mongoose.Schema.Types.ObjectId, ref: 'BoardProfile' },
    expiresAt: { type: Date, required: true },
    maxUses: { type: Number, required: true, min: 1, max: 1000 },
    usedCount: { type: Number, default: 0, min: 0 },
    remainingUses: { type: Number, required: true, min: 0 },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    lastUsedAt: { type: Date },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);

provisioningTokenSchema.index({ tokenHash: 1 }, { unique: true });
provisioningTokenSchema.index({ createdBy: 1, createdAt: -1 });

export const ProvisioningToken = mongoose.model<IProvisioningToken>('ProvisioningToken', provisioningTokenSchema);

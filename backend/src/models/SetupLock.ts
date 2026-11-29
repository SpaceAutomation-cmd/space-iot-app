import mongoose from 'mongoose';

/**
 * Singleton lock that makes first-time system setup (POST /api/auth/setup) atomic.
 *
 * There is exactly one possible document, with the fixed _id below. MongoDB's unique
 * _id index guarantees that only ONE concurrent setup request can insert it; every
 * other request gets a duplicate-key error and is rejected. Once setup succeeds the
 * document stays with status 'complete', so setup can never run again.
 */
export const INITIAL_SETUP_LOCK_ID = 'initial-setup';

export type SetupLockStatus = 'in_progress' | 'complete';

export interface ISetupLock {
  _id: string;
  status: SetupLockStatus;
  startedAt: Date;
  completedAt?: Date;
  adminUser?: mongoose.Types.ObjectId;
}

const setupLockSchema = new mongoose.Schema<ISetupLock>({
  _id: { type: String, required: true },
  status: { type: String, enum: ['in_progress', 'complete'], required: true },
  startedAt: { type: Date, required: true },
  completedAt: { type: Date },
  adminUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
});

export const SetupLock = mongoose.model<ISetupLock>('SetupLock', setupLockSchema);

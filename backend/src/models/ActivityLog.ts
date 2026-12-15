import { declareTtlIndex, RETENTION } from '../utils/retention';
import mongoose from 'mongoose';

export interface IActivityLog extends mongoose.Document {
  /** Absent only for unauthenticated events (e.g. a failed login for an unknown email). */
  user?: mongoose.Types.ObjectId;
  userName: string;
  userEmail: string;
  userRole: string;
  action: string;      // 'CREATE_USER', 'UPDATE_ROLE', 'ADVANCE_TICKET', etc.
  module: string;      // 'users', 'roles', 'teams', 'tickets', 'system'
  target?: string;     // human-readable entity name
  targetId?: string;   // entity _id string
  details?: Record<string, any>;
  /** Sanitized snapshots of the changed fields (utils/auditSanitize.ts). Never secrets. */
  before?: Record<string, any>;
  after?: Record<string, any>;
  timestamp: Date;
}

const activityLogSchema = new mongoose.Schema<IActivityLog>({
  user:      { type: mongoose.Schema.Types.ObjectId, ref: 'User' },   // optional: unauthenticated events
  userName:  { type: String, required: true },
  userEmail: { type: String, required: true },
  userRole:  { type: String, required: true },
  action:    { type: String, required: true },
  module:    { type: String, required: true },
  target:    { type: String },
  targetId:  { type: String },
  details:   { type: mongoose.Schema.Types.Mixed },
  before:    { type: mongoose.Schema.Types.Mixed },
  after:     { type: mongoose.Schema.Types.Mixed },
  timestamp: { type: Date, default: Date.now },
}, {
  // No timestamps — we manage timestamp manually for consistency
});

activityLogSchema.index({ timestamp: -1 });
// Retention (audit M9): ACTIVITY_LOG_RETENTION_DAYS, default 365 days, 0 = keep forever (utils/retention.ts).
declareTtlIndex(activityLogSchema, RETENTION.activityLog);
activityLogSchema.index({ user: 1 });
activityLogSchema.index({ module: 1 });

export const ActivityLog = mongoose.model<IActivityLog>('ActivityLog', activityLogSchema);

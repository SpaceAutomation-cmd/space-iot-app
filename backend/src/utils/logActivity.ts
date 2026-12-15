import { ActivityLog } from '../models/ActivityLog';
import { sanitizeForAudit } from './auditSanitize';

export interface AuditActor { _id?: any; name?: string; email?: string; role?: string }
export interface AuditChange { before?: Record<string, unknown>; after?: Record<string, unknown> }

/**
 * Write one ActivityLog entry. Non-blocking: never throws and never fails a request.
 * `details`, `before` and `after` are sanitized (utils/auditSanitize.ts) — secrets are redacted.
 * An actor without `_id` is recorded as an unauthenticated event (e.g. failed login, unknown email).
 */
export async function logActivity(
  user: AuditActor,
  action: string,
  module: string,
  target?: string,
  targetId?: string,
  details?: Record<string, any>,
  change?: AuditChange,
): Promise<void> {
  try {
    await ActivityLog.create({
      ...(user?._id ? { user: user._id } : {}),
      userName:  user?.name || (user?._id ? 'Unknown' : 'Unauthenticated'),
      userEmail: user?.email || 'unknown',
      userRole:  user?.role || 'none',
      action,
      module,
      target,
      targetId,
      ...(details ? { details: sanitizeForAudit(details) as Record<string, unknown> } : {}),
      ...(change?.before ? { before: sanitizeForAudit(change.before) as Record<string, unknown> } : {}),
      ...(change?.after ? { after: sanitizeForAudit(change.after) as Record<string, unknown> } : {}),
      timestamp: new Date(),
    });
  } catch (err) {
    // Non-blocking — never fail a request because of logging
    console.error('[ActivityLog] Failed to write log:', err);
  }
}

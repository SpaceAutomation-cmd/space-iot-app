import { declareTtlIndex, RETENTION } from '../utils/retention';
import mongoose from 'mongoose';
import { ALARM_SEVERITIES, ALARM_SOURCE_TYPES, AlarmSeverity, AlarmStatus } from '../services/alarmDomain';

/**
 * One alarm EPISODE (Phase 2A), persisted from the pure lifecycle reducer in services/alarmDomain.ts.
 * Generic by design (sourceType/sourceId/code/channel); today only 4G controller process alarms
 * (CONTROLLER_AI_* / CONTROLLER_DI_ALARM) are written. Valve alarms stay in Valve.alarms.
 *
 * Lifecycle (ISA-18.2 style, two independent flags): ACTIVE_UNACK → ACTIVE_ACK → CLOSED, or
 * ACTIVE_UNACK → CLEARED_UNACK → CLOSED. A cleared alarm stays visible until acknowledged.
 * `open` is true until CLOSED; at most one open episode per fingerprint (unique partial index).
 */
export interface IAlarmActor {
  user: mongoose.Types.ObjectId;
  name: string;
}

export interface IAlarm extends mongoose.Document {
  owner: mongoose.Types.ObjectId;
  sourceType: (typeof ALARM_SOURCE_TYPES)[number];
  sourceId: string;                     // NetworkDevice _id string for controllers
  device?: mongoose.Types.ObjectId;
  controllerId?: string;
  sourceName?: string;                  // device name at raise time (display only)
  code: string;
  channel?: string;                     // 'AI1' | 'DI2'
  fingerprint: string;
  severity: AlarmSeverity;
  category: string;
  message: string;
  tag?: string;
  // AI context (engineering units)
  limit?: 'HH' | 'H' | 'L' | 'LL';
  threshold?: number;
  deadband?: number;
  unit?: string;
  value?: number;                       // value when raised / re-raised
  peakValue?: number;                   // furthest value past the limit while active
  clearValue?: number;                  // value when the condition cleared
  // DI context
  alarmOnState?: 'HIGH' | 'LOW';
  // Lifecycle
  active: boolean;
  acknowledged: boolean;
  open: boolean;
  status: AlarmStatus;
  occurrenceCount: number;
  raisedAt: Date;
  lastOccurredAt: Date;
  clearedAt?: Date | null;
  acknowledgedAt?: Date | null;
  acknowledgedBy?: IAlarmActor;
  ackNote?: string;
  closedAt?: Date | null;
  resolvedBy?: IAlarmActor;
  resolutionNote?: string;
  emailNotifiedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const actorSchema = new mongoose.Schema(
  { user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }, name: { type: String, maxlength: 120 } },
  { _id: false },
);

const alarmSchema = new mongoose.Schema<IAlarm>(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    sourceType: { type: String, enum: ALARM_SOURCE_TYPES, required: true },
    sourceId: { type: String, required: true, maxlength: 128 },
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'NetworkDevice' },
    controllerId: { type: String, maxlength: 64 },
    sourceName: { type: String, maxlength: 120 },
    code: { type: String, required: true, maxlength: 64 },
    channel: { type: String, maxlength: 32 },
    fingerprint: { type: String, required: true, maxlength: 400 },
    severity: { type: String, enum: ALARM_SEVERITIES, required: true },
    category: { type: String, required: true, maxlength: 32 },
    message: { type: String, required: true, maxlength: 300 },
    tag: { type: String, maxlength: 40 },
    limit: { type: String, enum: ['HH', 'H', 'L', 'LL'] },
    threshold: { type: Number },
    deadband: { type: Number },
    unit: { type: String, maxlength: 12 },
    value: { type: Number },
    peakValue: { type: Number },
    clearValue: { type: Number },
    alarmOnState: { type: String, enum: ['HIGH', 'LOW'] },
    active: { type: Boolean, required: true },
    acknowledged: { type: Boolean, required: true },
    open: { type: Boolean, required: true },
    status: { type: String, enum: ['ACTIVE_UNACK', 'ACTIVE_ACK', 'CLEARED_UNACK', 'CLOSED'], required: true },
    occurrenceCount: { type: Number, required: true, min: 1 },
    raisedAt: { type: Date, required: true },
    lastOccurredAt: { type: Date, required: true },
    clearedAt: { type: Date, default: null },
    acknowledgedAt: { type: Date, default: null },
    acknowledgedBy: { type: actorSchema },
    ackNote: { type: String, maxlength: 500 },
    closedAt: { type: Date, default: null },
    resolvedBy: { type: actorSchema },
    resolutionNote: { type: String, maxlength: 500 },
    emailNotifiedAt: { type: Date },
  },
  { timestamps: true },
);

// One open episode per condition (dedup); closed episodes are history.
alarmSchema.index({ fingerprint: 1 }, { unique: true, partialFilterExpression: { open: true } });
alarmSchema.index({ owner: 1, open: 1, raisedAt: -1 });
alarmSchema.index({ owner: 1, sourceId: 1, raisedAt: -1 });
alarmSchema.index({ sourceId: 1, open: 1 });
// Retention (audit M9): ALARM_RETENTION_DAYS (default 365) after `closedAt`. Open alarms have
// closedAt = null and never expire; 0 = keep forever.
declareTtlIndex(alarmSchema, RETENTION.alarm);

export const Alarm = mongoose.model<IAlarm>('Alarm', alarmSchema);

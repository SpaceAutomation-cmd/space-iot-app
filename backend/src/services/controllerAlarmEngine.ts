/**
 * 4G controller Alarm Engine (Phase 2A).
 *
 * Evaluates every accepted telemetry packet against the controller's configured AI/DI rules
 * (services/controllerAlarmRules.ts), runs condition changes through the shared lifecycle reducer
 * (services/alarmDomain.ts reduceAlarm) and persists each episode in the Alarm collection.
 *
 *  - Writes happen ONLY on condition transitions (normal ↔ abnormal), never per packet.
 *  - All work for one controller is serialized (telemetry, acknowledgements, config changes), and
 *    updates are additionally guarded by the previous lifecycle flags (optimistic concurrency).
 *  - Live events: `controllerAlarm` { deviceId, effect, alarm } to the controller's Socket.IO room
 *    (room joins are ownership-checked), never a global broadcast.
 *  - E-mail: CRITICAL / HIGH raises only, at most once per condition per cooldown
 *    (ALARM_EMAIL_COOLDOWN_MINUTES, default 30 — checked against the database, so it survives
 *    restarts) and at most OWNER_EMAILS_PER_HOUR per owner. Sending never blocks ingestion.
 *
 * SINGLE BACKEND INSTANCE ONLY (same constraint as controllerService).
 */
import mongoose from 'mongoose';
import { Alarm } from '../models/Alarm';
import { User } from '../models/User';
import {
  AlarmAction, AlarmCode, AlarmEffect, AlarmLifecycleState, alarmCodeDefinition, alarmFingerprint, alarmStatus, reduceAlarm,
} from './alarmDomain';
import { AlarmRule, alarmMessage, evaluateRules, rulesFromChannels } from './controllerAlarmRules';
import { ControllerChannels, ControllerState, controllerRoom } from './controllerProtocol';

export const EMAIL_SEVERITIES = ['CRITICAL', 'HIGH'] as const;
export const OWNER_EMAILS_PER_HOUR = 20;
const DEFAULT_COOLDOWN_MIN = 30;

/** ALARM_EMAIL_COOLDOWN_MINUTES (1–1440), default 30. */
export function alarmEmailCooldownMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ALARM_EMAIL_COOLDOWN_MINUTES;
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  const minutes = Number.isInteger(n) && n >= 1 && n <= 1440 ? n : DEFAULT_COOLDOWN_MIN;
  return minutes * 60_000;
}

export interface AlarmSourceContext {
  deviceId: string;
  owner: string;
  name?: string;
  controllerId?: string;
  channels?: Partial<ControllerChannels> | null;
}

export interface AlarmRecipient { email: string; name?: string }
export type AlarmNotifier = (alarm: PublicAlarm, recipient: AlarmRecipient) => Promise<void>;

export interface AlarmEngineDeps {
  emit: (room: string, event: string, data: unknown) => void;
  /** Absent = no e-mail (e.g. SMTP not configured). */
  notify?: AlarmNotifier | null;
  now?: () => number;
  emailCooldownMs?: number;
}

export interface AlarmActorInput { _id: unknown; name?: string; email?: string }

export class AlarmEngineError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'AlarmEngineError';
  }
}

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

/** Browser-safe view: no owner / user IDs, no e-mails. */
export function publicAlarm(a: any) {
  return {
    id: String(a._id),
    deviceId: a.sourceId,
    controllerName: a.sourceName ?? null,
    code: a.code,
    channel: a.channel ?? null,
    tag: a.tag ?? null,
    severity: a.severity,
    category: a.category,
    message: a.message,
    limit: a.limit ?? null,
    threshold: typeof a.threshold === 'number' ? a.threshold : null,
    deadband: typeof a.deadband === 'number' ? a.deadband : null,
    unit: a.unit ?? null,
    value: typeof a.value === 'number' ? a.value : null,
    clearValue: typeof a.clearValue === 'number' ? a.clearValue : null,
    alarmOnState: a.alarmOnState ?? null,
    status: a.status,
    active: !!a.active,
    acknowledged: !!a.acknowledged,
    occurrenceCount: a.occurrenceCount,
    raisedAt: iso(a.raisedAt),
    lastOccurredAt: iso(a.lastOccurredAt),
    clearedAt: iso(a.clearedAt),
    acknowledgedAt: iso(a.acknowledgedAt),
    acknowledgedBy: a.acknowledgedBy?.name ?? null,
    ackNote: a.ackNote ?? null,
    closedAt: iso(a.closedAt),
    resolvedBy: a.resolvedBy?.name ?? null,
    resolutionNote: a.resolutionNote ?? null,
  };
}
export type PublicAlarm = ReturnType<typeof publicAlarm>;

const lifecycleOf = (doc: any): AlarmLifecycleState => ({
  active: !!doc.active,
  acknowledged: !!doc.acknowledged,
  occurrenceCount: doc.occurrenceCount ?? 1,
  raisedAt: new Date(doc.raisedAt).getTime(),
  lastOccurredAt: new Date(doc.lastOccurredAt).getTime(),
  clearedAt: doc.clearedAt ? new Date(doc.clearedAt).getTime() : null,
  acknowledgedAt: doc.acknowledgedAt ? new Date(doc.acknowledgedAt).getTime() : null,
  closedAt: doc.closedAt ? new Date(doc.closedAt).getTime() : null,
});

const lifecycleSet = (s: AlarmLifecycleState) => {
  const status = alarmStatus(s);
  return {
    active: s.active,
    acknowledged: s.acknowledged,
    open: status !== 'CLOSED',
    status,
    occurrenceCount: s.occurrenceCount,
    raisedAt: new Date(s.raisedAt),
    lastOccurredAt: new Date(s.lastOccurredAt),
    clearedAt: s.clearedAt !== null ? new Date(s.clearedAt) : null,
    acknowledgedAt: s.acknowledgedAt !== null ? new Date(s.acknowledgedAt) : null,
    closedAt: s.closedAt !== null ? new Date(s.closedAt) : null,
  };
};

const actorOf = (u: AlarmActorInput) => ({ user: new mongoose.Types.ObjectId(String(u._id)), name: String(u.name ?? u.email ?? 'User').slice(0, 120) });

export class ControllerAlarmEngine {
  private deps: AlarmEngineDeps | null = null;
  /** deviceId → (rule key → condition active) for OPEN episodes. Loaded lazily from the database. */
  private conditions = new Map<string, Map<string, boolean>>();
  private queues = new Map<string, Promise<unknown>>();
  private emailReserved = new Map<string, number>();
  private ownerEmails = new Map<string, { start: number; count: number }>();
  private background = new Set<Promise<unknown>>();
  private warnedNoNotifier = false;

  init(deps: AlarmEngineDeps): void { this.deps = deps; }

  /** Tests only. */
  reset(): void {
    this.conditions.clear();
    this.queues.clear();
    this.emailReserved.clear();
    this.ownerEmails.clear();
    this.background.clear();
    this.warnedNoNotifier = false;
  }

  /** Resolves once background work (e-mails) has finished. Tests and graceful shutdown. */
  async idle(): Promise<void> {
    while (this.background.size) await Promise.allSettled([...this.background]);
  }

  private now(): number { return this.deps?.now ? this.deps.now() : Date.now(); }

  private enqueue<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(deviceId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.queues.set(deviceId, tail);
    tail.then(() => { if (this.queues.get(deviceId) === tail) this.queues.delete(deviceId); });
    return next;
  }

  private emit(deviceId: string, effect: AlarmEffect, alarm: any): void {
    try { this.deps?.emit(controllerRoom(deviceId), 'controllerAlarm', { deviceId, effect, alarm: publicAlarm(alarm) }); }
    catch (e) { console.error('[Alarms] emit error:', e); }
  }

  private async conditionsFor(deviceId: string): Promise<Map<string, boolean>> {
    const cached = this.conditions.get(deviceId);
    if (cached) return cached;
    const open = await Alarm.find({ sourceType: 'controller', sourceId: deviceId, open: true });
    const map = new Map<string, boolean>();
    for (const a of open as any[]) map.set(`${a.code}:${a.channel ?? ''}`, !!a.active);
    this.conditions.set(deviceId, map);
    return map;
  }

  // ─── Telemetry evaluation ────────────────────────────────────────────────────

  /** Evaluate one accepted telemetry state. Never throws (errors are logged). */
  evaluate(ctx: AlarmSourceContext, state: Pick<ControllerState, 'di' | 'aiV'>): Promise<void> {
    const rules = rulesFromChannels(ctx.channels);
    // Nothing configured and nothing open known → no database access at all.
    if (!rules.length && !this.conditions.has(ctx.deviceId)) return Promise.resolve();
    return this.enqueue(ctx.deviceId, async () => {
      const conds = await this.conditionsFor(ctx.deviceId);
      if (!rules.length && conds.size === 0) return;
      const at = this.now();
      for (const ev of evaluateRules(rules, state, ctx.channels, (k) => conds.get(k) === true)) {
        if (ev.active === null) continue;                       // value not reported: no change
        const was = conds.get(ev.rule.key) === true;
        if (ev.active === was) continue;                        // no transition: no write
        await this.applyCondition(ctx, ev.rule, ev.active ? 'CONDITION_ACTIVE' : 'CONDITION_CLEARED', ev.value, at, conds);
      }
      await this.clearUnconfigured(ctx, rules, conds, at);
    }).catch((e) => console.error('[Alarms] evaluation error:', e));
  }

  /**
   * After a channel-configuration change: conditions whose rule was removed or disabled are
   * cleared (they then wait for acknowledgement like any cleared alarm).
   */
  reconcile(ctx: AlarmSourceContext): Promise<void> {
    return this.enqueue(ctx.deviceId, async () => {
      const conds = await this.conditionsFor(ctx.deviceId);
      await this.clearUnconfigured(ctx, rulesFromChannels(ctx.channels), conds, this.now());
    }).catch((e) => console.error('[Alarms] reconcile error:', e));
  }

  private async clearUnconfigured(ctx: AlarmSourceContext, rules: AlarmRule[], conds: Map<string, boolean>, at: number): Promise<void> {
    const configured = new Set(rules.map((r) => r.key));
    for (const [key, active] of [...conds]) {
      if (!active || configured.has(key)) continue;
      const sep = key.indexOf(':');
      const code = key.slice(0, sep) as AlarmCode;
      const channel = key.slice(sep + 1);
      const stub: AlarmRule = { key, code, channel, kind: channel.startsWith('DI') ? 'di' : 'ai', index: 0, severity: alarmCodeDefinition(code).defaultSeverity };
      await this.applyCondition(ctx, stub, 'CONDITION_CLEARED', null, at, conds, true);
    }
  }

  private async applyCondition(
    ctx: AlarmSourceContext, rule: AlarmRule, type: 'CONDITION_ACTIVE' | 'CONDITION_CLEARED',
    value: number | boolean | null, at: number, conds: Map<string, boolean>, ruleRemoved = false,
  ): Promise<void> {
    const fingerprint = alarmFingerprint({ owner: ctx.owner, sourceType: 'controller', sourceId: ctx.deviceId, code: rule.code, channel: rule.channel });
    for (let attempt = 0; attempt < 3; attempt++) {
      const doc: any = await Alarm.findOne({ fingerprint, open: true });
      const r = reduceAlarm(doc ? lifecycleOf(doc) : null, { type, at } as AlarmAction);
      if (!r.state || r.effect === 'IGNORED' || r.effect === 'NO_CHANGE') {
        if (doc) conds.set(rule.key, !!doc.active); else conds.delete(rule.key);
        return;
      }
      const num = typeof value === 'number' ? value : undefined;
      let saved: any = null;
      if (r.newEpisode) {
        try {
          saved = await Alarm.create({
            owner: ctx.owner, sourceType: 'controller', sourceId: ctx.deviceId, device: ctx.deviceId,
            ...(ctx.controllerId ? { controllerId: ctx.controllerId } : {}),
            ...(ctx.name ? { sourceName: ctx.name.slice(0, 120) } : {}),
            code: rule.code, channel: rule.channel, fingerprint,
            severity: rule.severity, category: alarmCodeDefinition(rule.code).category,
            message: alarmMessage(rule, value).slice(0, 300),
            ...(rule.tag ? { tag: rule.tag } : {}),
            ...(rule.kind === 'ai' ? { limit: rule.limit, threshold: rule.threshold, deadband: rule.deadband ?? 0, unit: rule.unit ?? '' } : {}),
            ...(rule.alarmOnState ? { alarmOnState: rule.alarmOnState } : {}),
            ...(num !== undefined ? { value: num } : {}),
            ...lifecycleSet(r.state),
          });
        } catch (err: any) {
          if (err?.code === 11000) continue;   // a concurrent writer opened it: re-read and reduce again
          throw err;
        }
      } else {
        const $set: Record<string, unknown> = { ...lifecycleSet(r.state) };
        if (type === 'CONDITION_ACTIVE') {
          // Re-raise: refresh the context so the alarm shows the value and limit now in force.
          $set.message = alarmMessage(rule, value).slice(0, 300);
          if (num !== undefined) $set.value = num;
          if (rule.kind === 'ai') Object.assign($set, { threshold: rule.threshold, deadband: rule.deadband ?? 0, unit: rule.unit ?? '' });
          $set.severity = rule.severity;
        } else if (num !== undefined) {
          $set.clearValue = num;
        }
        if (ruleRemoved) $set.resolutionNote = 'Alarm rule removed or disabled in the channel configuration';
        saved = await Alarm.findOneAndUpdate(
          { _id: doc._id, open: true, active: doc.active, acknowledged: doc.acknowledged },
          { $set }, { returnDocument: 'after' },
        );
        if (!saved) continue;                  // changed underneath (e.g. acknowledged): retry
      }
      if (r.state.active) conds.set(rule.key, true);
      else if (saved.open) conds.set(rule.key, false);
      else conds.delete(rule.key);
      this.emit(ctx.deviceId, r.effect, saved);
      if (r.effect === 'RAISED' || r.effect === 'RE_RAISED') this.queueEmail(saved, ctx);
      return;
    }
    console.warn('[Alarms] condition update skipped after repeated concurrent changes');
  }

  // ─── Operator actions ────────────────────────────────────────────────────────

  /**
   * Acknowledge an alarm owned by `ownerId`. Active → ACTIVE_ACK (stays visible until it clears);
   * cleared → CLOSED. Already acknowledged / closed → NO_CHANGE (idempotent).
   */
  acknowledge(alarmId: string, ownerId: string, actor: AlarmActorInput, note?: string) {
    return this.operatorAction(alarmId, ownerId, actor, 'ack', note);
  }

  /**
   * Resolve (close) an alarm whose condition has cleared. Refused (409) while the condition is
   * still active: closing it would hide a live fault. Acknowledges it if needed.
   */
  resolve(alarmId: string, ownerId: string, actor: AlarmActorInput, note?: string) {
    return this.operatorAction(alarmId, ownerId, actor, 'resolve', note);
  }

  private async operatorAction(alarmId: string, ownerId: string, actor: AlarmActorInput, kind: 'ack' | 'resolve', note?: string) {
    if (!mongoose.isValidObjectId(alarmId)) throw new AlarmEngineError(404, 'NOT_FOUND', 'Alarm not found');
    const first: any = await Alarm.findOne({ _id: alarmId, owner: ownerId, sourceType: 'controller' });
    if (!first) throw new AlarmEngineError(404, 'NOT_FOUND', 'Alarm not found');
    const deviceId = String(first.sourceId);
    return this.enqueue(deviceId, async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const doc: any = await Alarm.findOne({ _id: alarmId, owner: ownerId, sourceType: 'controller' });
        if (!doc) throw new AlarmEngineError(404, 'NOT_FOUND', 'Alarm not found');
        const before = { status: doc.status as string, active: !!doc.active, acknowledged: !!doc.acknowledged };
        if (kind === 'resolve' && doc.active) {
          throw new AlarmEngineError(409, 'ALARM_STILL_ACTIVE', 'The alarm condition is still active. Acknowledge it now; it can be resolved once the value returns to normal.');
        }
        const r = reduceAlarm(lifecycleOf(doc), { type: 'ACKNOWLEDGE', at: this.now() });
        if (!r.state || r.effect === 'IGNORED' || r.effect === 'NO_CHANGE') {
          return { alarm: doc, effect: 'NO_CHANGE' as AlarmEffect, before };
        }
        const $set: Record<string, unknown> = { ...lifecycleSet(r.state), acknowledgedBy: actorOf(actor) };
        const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : undefined;
        if (kind === 'ack' && cleanNote) $set.ackNote = cleanNote;
        if (kind === 'resolve') {
          $set.resolvedBy = actorOf(actor);
          if (cleanNote) $set.resolutionNote = cleanNote;
        }
        const saved: any = await Alarm.findOneAndUpdate(
          { _id: doc._id, open: true, active: doc.active, acknowledged: doc.acknowledged },
          { $set }, { returnDocument: 'after' },
        );
        if (!saved) continue;
        const conds = this.conditions.get(deviceId);
        if (conds && !saved.open) conds.delete(`${saved.code}:${saved.channel ?? ''}`);
        this.emit(deviceId, r.effect, saved);
        return { alarm: saved, effect: r.effect, before };
      }
      throw new AlarmEngineError(409, 'CONFLICT', 'The alarm changed while it was being updated. Please retry.');
    });
  }

  /** The controller was deleted: close its open alarms (history is kept) and forget its state. */
  async closeForDeletedDevice(deviceId: string): Promise<void> {
    await this.enqueue(deviceId, async () => {
      const at = new Date(this.now());
      await Alarm.updateMany(
        { sourceType: 'controller', sourceId: deviceId, open: true },
        { $set: { open: false, active: false, status: 'CLOSED', closedAt: at, resolutionNote: 'Controller deleted' } },
      );
      this.conditions.delete(deviceId);
    }).catch((e) => console.error('[Alarms] close-on-delete error:', e));
  }

  // ─── E-mail (deduplicated, never blocking) ───────────────────────────────────

  private queueEmail(alarm: any, ctx: AlarmSourceContext): void {
    if (!(EMAIL_SEVERITIES as readonly string[]).includes(alarm.severity)) return;
    const notify = this.deps?.notify;
    if (!notify) {
      if (!this.warnedNoNotifier) {
        this.warnedNoNotifier = true;
        console.warn('[Alarms] Alarm e-mail not sent: SMTP is not configured (SMTP_HOST / SMTP_USER / SMTP_PASS).');
      }
      return;
    }
    const p = this.sendEmail(alarm, ctx, notify).catch((e) => console.error('[Alarms] e-mail error:', e instanceof Error ? e.message : 'unknown'));
    this.background.add(p);
    void p.finally(() => this.background.delete(p));
  }

  private async sendEmail(alarm: any, ctx: AlarmSourceContext, notify: AlarmNotifier): Promise<void> {
    const now = this.now();
    const cooldown = this.deps?.emailCooldownMs ?? alarmEmailCooldownMs();
    const fp: string = alarm.fingerprint;
    // In-process reservation first (no double send while a lookup is in flight)…
    const reserved = this.emailReserved.get(fp);
    if (reserved !== undefined && now - reserved < cooldown) return;
    this.emailReserved.set(fp, now);
    // …then the persistent record, so the cooldown survives restarts and spans episodes.
    const recent = await Alarm.findOne({ fingerprint: fp, emailNotifiedAt: { $gte: new Date(now - cooldown) } });
    if (recent) return;
    const win = this.ownerEmails.get(ctx.owner);
    if (win && now - win.start < 3_600_000) {
      if (win.count >= OWNER_EMAILS_PER_HOUR) return;
      win.count += 1;
    } else {
      this.ownerEmails.set(ctx.owner, { start: now, count: 1 });
    }
    const owner: any = await User.findById(ctx.owner).select('email name isActive');
    if (!owner?.email || owner.isActive === false) return;
    await notify(publicAlarm(alarm), { email: owner.email, name: owner.name });
    await Alarm.updateOne({ _id: alarm._id }, { $set: { emailNotifiedAt: new Date(now) } });
  }
}

export const controllerAlarmEngine = new ControllerAlarmEngine();

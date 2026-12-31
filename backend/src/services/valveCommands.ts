/**
 * Manifold valve command lifecycle (audit SCADA-01 / SCADA-02 / SCADA-03 / SCADA-05 / MQTT-02).
 *
 *   POST /api/valves/:id/command
 *     → duration validated (integer 1..MAX_VALVE_DURATION_S, SCADA-05)
 *     → ValveCommand PENDING → MQTT publish (callback awaited) → SENT, or FAILED on a broker /
 *       publish error (SCADA-02)
 *     → the valve records requestedStatus. currentStatus / reportedStatus change ONLY when the device
 *       reports: a successful ACK or a manifolds/<code>/status message (SCADA-02)
 *     → a timed ON stores operationalData.autoOffAt in MongoDB and sends `duration` to the firmware,
 *       which turns the valve OFF by itself; the DB sweep below also sends OFF for every valve whose
 *       autoOffAt has passed, at startup and every few seconds, so a restart never leaves a valve ON
 *       (SCADA-01). No in-memory timer is involved.
 *   manifolds/<code>/ack { commandId, success, message }
 *     → looked up by { commandId, manifoldId } (MQTT-02); success:false → FAILED with the firmware's
 *       message, otherwise ACKNOWLEDGED + reported state (SCADA-03).
 *   expiry sweep → PENDING/SENT past expiresAt → EXPIRED, announced with `commandStatus`.
 *   MAX_ON (N-01): every ON carries a time limit; without a `duration` it is MAX_VALVE_DURATION_S.
 *     Repeated ONs continue the same ON period (`onSince`), so they cannot extend it past MAX_ON.
 *   Unconfirmed OFF: an OFF stays "pending" until the device confirms it. It is sent again with
 *     growing gaps for OFF_GIVE_UP_MS, then retries stop and an "OFF not confirmed" alarm is raised.
 *     A new ON cancels the retries. Sends to one valve never overlap (withValveLock).
 *
 * Every function takes its collaborators (publisher, emitter) as arguments, so the lifecycle is
 * testable without a broker or Socket.IO.
 */
import type { Types } from 'mongoose';
import { randomUUID as uuidv4 } from 'crypto';   // built-in (L-11: no uuid package)
import { Valve } from '../models/Valve';
import { Manifold } from '../models/Manifold';
import { ValveCommand } from '../models/ValveCommand';
import {
  MAX_VALVE_DURATION_S, MAX_VALVE_ON_MS, OFF_STATUS_SETTLE_MS, ValveOpState, continuingOnSince, knownOnSince, mayBeOn, needsOffTime, offIsConfirmed,
  reportedOnAfterOff,
} from '../utils/valveOnTime';

/** MAX_ON: longest ON accepted by the API and sent to the firmware (4 hours). */
export { MAX_VALVE_DURATION_S };
/** How long the device has to ACK before the command EXPIRES. */
export const VALVE_COMMAND_TIMEOUT_MS = 30_000;
/** A publish whose callback never fires (wedged client) counts as failed after this long. */
export const PUBLISH_TIMEOUT_MS = 5_000;
/** An auto-OFF that could not be published is retried after this long. */
export const AUTO_OFF_RETRY_MS = 15_000;
/** Interval of the DB-backed auto-off sweep (server.ts). */
export const AUTO_OFF_SWEEP_INTERVAL_MS = 5_000;
/** Gaps between sends of an OFF the device has not confirmed; the last one repeats. */
export const OFF_RETRY_GAPS_MS = [30_000, 60_000, 120_000, 300_000];
/** An OFF still unconfirmed after this long: retries stop and an alarm is raised. */
export const OFF_GIVE_UP_MS = 30 * 60_000;
/** How long a delete waits for the valves to confirm OFF (a status message arrives every 5 s). */
export const OFF_CONFIRM_WAIT_MS = 10_000;

export type ValveAction = 'ON' | 'OFF';
export type Emit = (room: string, event: string, data: unknown) => void;
const noEmit: Emit = () => undefined;

/** Shape of every MQTT publisher stored in app 'mqttClient' (mqtt.js client or the AWS wrapper). */
export interface MqttPublisher {
  publish: (topic: string, message: string, options?: any, callback?: (err?: Error) => void) => unknown;
  connected?: boolean | (() => boolean);
}

// ─── Validation ───────────────────────────────────────────────────────────────

export type DurationResult = { ok: true; value: number | undefined } | { ok: false; message: string };

/**
 * `duration` of a valve command: absent / null = no timed OFF; otherwise an integer number of
 * seconds in 1..MAX_VALVE_DURATION_S. Strings, NaN, fractions, 0, negatives and larger values are
 * refused (400) instead of being passed to a timer.
 */
export function parseValveDuration(raw: unknown): DurationResult {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_VALVE_DURATION_S) {
    return { ok: false, message: `duration must be a whole number of seconds from 1 to ${MAX_VALVE_DURATION_S}` };
  }
  return { ok: true, value: raw };
}

// ─── Publishing ───────────────────────────────────────────────────────────────

export function publisherConnected(client: MqttPublisher | null | undefined): boolean {
  if (!client) return false;
  const c = client.connected;
  if (typeof c === 'function') { try { return !!c(); } catch { return false; } }
  return c === undefined ? true : !!c;   // unknown → let the publish callback decide
}

/**
 * Publish at QoS 0 / no retain (as before: a stale command is never replayed after a reconnect) and
 * wait for the client's callback (or PUBLISH_TIMEOUT_MS). Never throws.
 */
export function publishAndConfirm(client: MqttPublisher | null | undefined, topic: string, message: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!client || !publisherConnected(client)) return Promise.resolve({ ok: false, reason: 'broker_disconnected' });
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: { ok: true } | { ok: false; reason: string }) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => finish({ ok: false, reason: 'publish_timeout' }), PUBLISH_TIMEOUT_MS);
    try {
      client.publish(topic, message, { qos: 0, retain: false }, (err?: Error) => finish(err ? { ok: false, reason: 'publish_failed' } : { ok: true }));
    } catch {
      finish({ ok: false, reason: 'publish_failed' });
    }
  });
}

export interface IssueParams {
  manifold: { _id: any; manifoldId: string };
  valve: { _id: any; valveNumber: number };
  action: ValveAction;
  durationSec?: number;
  issuedBy: any;
  source?: 'USER' | 'AUTO_OFF' | 'OFF_RETRY';
  publisher: MqttPublisher | null | undefined;
  emit?: Emit;
  now?: number;
}

/**
 * Create the ValveCommand, publish it and record the outcome: SENT once the broker accepted it,
 * FAILED (errorMessage = reason) otherwise. Returns the saved command document.
 */
export async function issueValveCommand(p: IssueParams) {
  const now = p.now ?? Date.now();
  const commandId = uuidv4();
  // Every ON is timed (N-01): one without a duration gets MAX_ON.
  const timed = p.action === 'ON';
  const durationSec = timed ? (p.durationSec ?? MAX_VALVE_DURATION_S) : 0;
  const command: any = await ValveCommand.create({
    commandId,
    manifoldId: p.manifold._id,
    valveId: p.valve._id,
    valveNumber: p.valve.valveNumber,
    action: p.action,
    issuedBy: p.issuedBy,
    status: 'PENDING',
    source: p.source ?? 'USER',
    ...(timed ? { durationSec, autoOffAt: new Date(now + durationSec * 1000) } : {}),
    expiresAt: new Date(now + VALVE_COMMAND_TIMEOUT_MS),
  });

  const payload = JSON.stringify({
    commandId,
    valveNumber: p.valve.valveNumber,
    action: p.action,
    duration: durationSec,   // the firmware turns the valve OFF itself after `duration` s
    timestamp: now,
  });
  const emit = p.emit ?? noEmit;
  const result = await publishAndConfirm(p.publisher, `manifolds/${p.manifold.manifoldId}/command`, payload);

  if (result.ok) {
    await ValveCommand.updateOne({ _id: command._id, status: 'PENDING' }, { $set: { status: 'SENT', sentAt: new Date() } });
    command.status = 'SENT';
    emit(`manifold-${p.manifold.manifoldId}`, 'valveCommand', {
      manifoldId: p.manifold.manifoldId,
      valveId: p.valve._id,
      valveNumber: p.valve.valveNumber,
      action: p.action,
      duration: durationSec,
      commandId,
    });
  } else {
    await ValveCommand.updateOne({ _id: command._id, status: 'PENDING' }, { $set: { status: 'FAILED', errorMessage: result.reason } });
    command.status = 'FAILED';
    command.errorMessage = result.reason;
    emit(`manifold-${p.manifold.manifoldId}`, 'commandStatus', commandStatusEvent(p.manifold.manifoldId, command, result.reason));
  }
  return command;
}

/** Payload of the `commandStatus` event (FAILED / EXPIRED; ACKs keep `commandAcknowledged`). */
export function commandStatusEvent(manifoldCode: string, command: any, message?: string) {
  return {
    commandId: command.commandId,
    manifoldId: manifoldCode,
    valveId: command.valveId ? String(command.valveId) : undefined,
    valveNumber: command.valveNumber,
    action: command.action,
    status: command.status,
    ...(message ? { message } : {}),
    timestamp: new Date().toISOString(),
  };
}

// ─── Valve state around a command (N-01) ──────────────────────────────────────

const OP = 'operationalData.';
/** What this file needs of a stored Valve / Manifold / ValveCommand document. */
interface ValveRecord { _id: Types.ObjectId; valveId?: string; valveNumber: number; position?: { zone?: string }; manifoldId?: Types.ObjectId; operationalData?: ValveOpState }
interface ManifoldRecord { _id: Types.ObjectId; manifoldId: string; owner?: unknown }
interface CommandRecord { commandId: string; status: string; errorMessage?: string; createdAt?: Date; autoOffAt?: Date; valveId?: unknown; valveNumber?: number; action?: string }
type UpdateResult = { matchedCount?: number; n?: number } | null | undefined;
const matched = (r: unknown): boolean => !!((r as UpdateResult)?.matchedCount ?? (r as UpdateResult)?.n);
const findValves = async (filter: Record<string, unknown>) => (await Valve.find(filter)) as unknown as ValveRecord[];
const manifoldOf = async (v: ValveRecord) => (await Manifold.findById(v.manifoldId)) as unknown as ManifoldRecord | null;
const latestCommand = async (filter: Record<string, unknown>) =>
  ((await ValveCommand.find(filter).sort({ createdAt: -1 }).limit(1)) as unknown as CommandRecord[])[0] as CommandRecord | undefined;
/** Fields a command changes on the valve; restored when the command was not sent. */
const COMMAND_FIELDS: Array<keyof ValveOpState> = [
  'requestedStatus', 'requestedAt', 'lastCommand', 'autoOffAt', 'onSince',
  'offPendingSince', 'offAttempts', 'offRetryAt', 'offAlarmAt',
];

/** Update document for operationalData: undefined values are removed. */
function opUpdate(fields: Record<string, unknown>) {
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) $unset[OP + k] = 1; else $set[OP + k] = v;
  }
  return { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) };
}
/** Filter "these fields still have the values read earlier" (null also matches a missing field). */
const opUnchanged = (op: ValveOpState, keys: Array<keyof ValveOpState>) => Object.fromEntries(keys.map((k) => [OP + k, op[k] ?? null]));
const sameTime = (a: unknown, b: unknown) => !!a && !!b && new Date(a as Date).getTime() === new Date(b as Date).getTime();

const OFF_CONFIRMED = {
  autoOffAt: undefined, onSince: undefined, offPendingSince: undefined,
  offAttempts: undefined, offRetryAt: undefined, offAlarmAt: undefined,
};

const valveLocks = new Map<string, Promise<unknown>>();
/**
 * Run `fn` after every earlier command of this valve has finished. Without it an automatic OFF that
 * was already being sent could reach the broker after a newer ON and close the valve again. Bounded:
 * a publish takes at most PUBLISH_TIMEOUT_MS.
 */
async function withValveLock<T>(valveId: string, fn: () => Promise<T>): Promise<T> {
  const previous = valveLocks.get(valveId) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.catch(() => undefined);
  valveLocks.set(valveId, tail);
  try {
    return await run;
  } finally {
    if (valveLocks.get(valveId) === tail) valveLocks.delete(valveId);
  }
}

export interface CommandValveParams extends IssueParams {
  /** Automatic commands: checked against the current state just before sending; false = skip. */
  onlyIf?: (op: ValveOpState) => boolean;
  /** false: send OFF once, without retries or an alarm (a valve that is not ON, during a delete). */
  trackOff?: boolean;
}
export type CommandValveResult =
  | { outcome: 'issued'; command: CommandRecord; valve: InstanceType<typeof Valve>; durationSec?: number }
  | { outcome: 'max_on_reached' }
  | { outcome: 'skipped' };

/**
 * Send ON / OFF to a valve and keep its stored state in step. The state is written BEFORE the publish,
 * so a server that stops in between still switches the valve OFF after the restart.
 */
export function commandValve(p: CommandValveParams): Promise<CommandValveResult> {
  return withValveLock(String(p.valve._id), async (): Promise<CommandValveResult> => {
    const now = p.now ?? Date.now();
    const valve = await Valve.findById(p.valve._id);
    if (!valve) return { outcome: 'skipped' };
    const plain = (typeof valve.toObject === 'function' ? valve.toObject() : valve) as unknown as ValveRecord;
    const op: ValveOpState = plain.operationalData ?? {};
    if (p.onlyIf && !p.onlyIf(op)) return { outcome: 'skipped' };
    const before: ValveOpState = Object.fromEntries(COMMAND_FIELDS.map((k) => [k, op[k]]));
    const at = new Date(now);
    const automatic = (p.source ?? 'USER') !== 'USER';

    let durationSec: number | undefined;
    let next: Record<string, unknown>;
    if (p.action === 'ON') {
      const since = continuingOnSince(op) ?? now;
      const leftSec = Math.floor((since + MAX_VALVE_ON_MS - now) / 1000);
      if (leftSec < 1) return { outcome: 'max_on_reached' };   // its OFF is due now
      durationSec = Math.min(p.durationSec ?? MAX_VALVE_DURATION_S, leftSec);
      next = { ...OFF_CONFIRMED, onSince: new Date(since), autoOffAt: new Date(now + durationSec * 1000) };
    } else if (p.trackOff === false) {
      next = {};
    } else {
      const running = !!op.offPendingSince && !!(op.offRetryAt || op.autoOffAt);   // not one that was given up
      const attempts = running ? (op.offAttempts ?? 0) : 0;
      const pendingSince = running ? new Date(op.offPendingSince as Date) : at;
      next = {
        autoOffAt: undefined,
        onSince: mayBeOn(op) ? new Date(knownOnSince(op) ?? now) : undefined,
        offPendingSince: pendingSince,
        offAttempts: attempts + 1,
        offRetryAt: nextOffRetry(now, attempts + 1, pendingSince.getTime()),
        offAlarmAt: running ? op.offAlarmAt : undefined,
      };
    }
    next = { ...next, requestedStatus: p.action, requestedAt: at, lastCommand: { action: p.action, timestamp: at, issuedBy: p.issuedBy } };

    const written = await Valve.updateOne(
      // An automatic OFF also gives way to another backend instance that changed the valve meanwhile.
      { _id: valve._id, ...(automatic ? opUnchanged(before, ['requestedAt', 'autoOffAt', 'offRetryAt']) : {}) },
      opUpdate(next),
    );
    if (!matched(written)) return { outcome: 'skipped' };

    const command = await issueValveCommand({ ...p, durationSec, now });
    if (command.status !== 'SENT') {
      const restore: Record<string, unknown> = { ...before };
      if (p.action === 'ON' && command.errorMessage !== 'broker_disconnected') {
        // The ON may still have reached the device: keep its OFF time.
        restore.onSince = next.onSince;
        restore.autoOffAt = next.autoOffAt;
      }
      if (automatic) {
        // Not sent: try again soon. offPendingSince stays, so the alarm still comes in time.
        restore.offPendingSince = next.offPendingSince;
        restore[p.source === 'OFF_RETRY' ? 'offRetryAt' : 'autoOffAt'] = new Date(now + AUTO_OFF_RETRY_MS);
      }
      await Valve.updateOne({ _id: valve._id }, opUpdate(restore));
    }
    return { outcome: 'issued', command, valve: (await Valve.findById(valve._id)) ?? valve, durationSec };
  });
}

const nextOffRetry = (now: number, attempts: number, pendingSince: number) =>
  new Date(Math.min(now + OFF_RETRY_GAPS_MS[Math.min(attempts, OFF_RETRY_GAPS_MS.length) - 1], Math.max(now, pendingSince + OFF_GIVE_UP_MS)));

// ─── Auto-off, OFF retries and the "OFF not confirmed" alarm ──────────────────

interface SweepDeps { publisher: MqttPublisher | null | undefined; emit?: Emit; now?: number }

/**
 * Runs at startup (reconciliation after a restart) and every AUTO_OFF_SWEEP_INTERVAL_MS:
 *  1. a valve that is (or may be) ON without an OFF time gets one: last ON + MAX_ON;
 *  2. OFF for every valve whose autoOffAt has passed;
 *  3. OFF again for unconfirmed OFFs whose retry is due, until OFF_GIVE_UP_MS;
 *  4. an alarm for every OFF unconfirmed for OFF_GIVE_UP_MS.
 * Returns the OFFs of steps 2 and 3.
 */
export async function runValveAutoOffSweep(deps: SweepDeps) {
  const now = deps.now ?? Date.now();
  const results: Array<{ valveId: string; status: string }> = [];
  await setMissingOffTimes(now);

  const due = await findValves({ [OP + 'autoOffAt']: { $lte: new Date(now) } });
  for (const valve of due) {
    const dueAt = valve.operationalData?.autoOffAt;
    await automaticOff(valve, 'AUTO_OFF', (op) => sameTime(op.autoOffAt, dueAt), deps, now, results);
  }

  const retries = await findValves({ [OP + 'offRetryAt']: { $lte: new Date(now) } });
  for (const valve of retries) {
    const op = valve.operationalData ?? {};
    const retryAt = op.offRetryAt;
    const over = now - new Date(op.offPendingSince ?? now).getTime() >= OFF_GIVE_UP_MS;
    if (over && (op.offAttempts ?? 0) > 0) {
      await Valve.updateOne({ _id: valve._id, [OP + 'offRetryAt']: retryAt }, opUpdate({ offRetryAt: undefined }));
      continue;
    }
    await automaticOff(valve, 'OFF_RETRY', (cur) => sameTime(cur.offRetryAt, retryAt) && cur.requestedStatus !== 'ON', deps, now, results);
  }

  await raiseOffAlarms(deps, now);
  return results;
}

async function automaticOff(
  valve: ValveRecord, source: 'AUTO_OFF' | 'OFF_RETRY', onlyIf: (op: ValveOpState) => boolean,
  deps: SweepDeps, now: number, results: Array<{ valveId: string; status: string }>,
) {
  const manifold = await manifoldOf(valve);
  if (!manifold) {   // orphaned record: nothing to send to
    await Valve.updateOne({ _id: valve._id }, opUpdate({ autoOffAt: undefined, offRetryAt: undefined }));
    return;
  }
  const issuedBy = valve.operationalData?.lastCommand?.issuedBy ?? manifold.owner;
  const r = await commandValve({ manifold, valve, action: 'OFF', issuedBy, source, onlyIf, publisher: deps.publisher, emit: deps.emit, now });
  if (r.outcome === 'issued') results.push({ valveId: String(valve._id), status: r.command.status });
}

/**
 * Valves switched ON before MAX_ON existed, or reported ON without a command: OFF time = last ON + MAX_ON.
 * A valve reported ON / FAULT although the last command was OFF is due at once.
 */
async function setMissingOffTimes(now: number) {
  const candidates = await findValves({
    [OP + 'autoOffAt']: null,
    [OP + 'offPendingSince']: null,
    $or: [{ [OP + 'currentStatus']: { $in: ['ON', 'FAULT'] } }, { [OP + 'requestedStatus']: 'ON' }, { [OP + 'requestedStatus']: null, [OP + 'lastCommand.action']: 'ON' }],
  });
  for (const valve of candidates) {
    const op = valve.operationalData ?? {};
    if (!needsOffTime(op)) continue;
    let since = knownOnSince(op);
    if (since === undefined) {
      const lastOn = await latestCommand({ valveId: valve._id, action: 'ON', status: { $ne: 'FAILED' } });
      since = knownOnSince(op, lastOn?.createdAt) ?? now;
    }
    const offNow = reportedOnAfterOff(op);
    await Valve.updateOne(
      { _id: valve._id, ...opUnchanged(op, ['autoOffAt', 'offPendingSince', 'requestedAt']) },
      opUpdate({ onSince: new Date(since), autoOffAt: new Date(offNow ? now : since + MAX_VALVE_ON_MS) }),
    );
  }
}

async function raiseOffAlarms(deps: SweepDeps, now: number) {
  const overdue = await findValves({ [OP + 'offPendingSince']: { $lte: new Date(now - OFF_GIVE_UP_MS) }, [OP + 'offAlarmAt']: null });
  for (const valve of overdue) {
    const name = valve.position?.zone ? `valve ${valve.valveNumber} (${valve.position.zone})` : `valve ${valve.valveNumber}`;
    const message = `OFF not confirmed: ${name} did not confirm OFF. It may still be ON. Check it on site.`;
    const r = await Valve.updateOne(
      { _id: valve._id, [OP + 'offPendingSince']: valve.operationalData?.offPendingSince, [OP + 'offAlarmAt']: null },
      {
        $set: { [OP + 'offAlarmAt']: new Date(now) },
        $push: {
          alarms: {
            alarmId: `AL-OFF-${now}-${valve.valveNumber}`, severity: 'CRITICAL', message, timestamp: new Date(now),
            acknowledged: false, resolved: false, alarmType: 'VALVE_FAULT',
          },
        },
      },
    );
    if (!matched(r)) continue;
    const manifold = await manifoldOf(valve);
    const last = await latestCommand({ valveId: valve._id, action: 'OFF' });
    console.warn(`[ValveAutoOff] ${manifold?.manifoldId ?? 'unknown manifold'}: ${message}`);
    if (manifold && last) {
      (deps.emit ?? noEmit)(`manifold-${manifold.manifoldId}`, 'commandStatus',
        commandStatusEvent(manifold.manifoldId, { ...pickCommand(last), status: 'EXPIRED' }, message));
    }
  }
}
const pickCommand = (c: CommandRecord) => ({ commandId: c.commandId, valveId: c.valveId, valveNumber: c.valveNumber, action: c.action });

/** The board came back online: start a new round for OFFs that were given up, since it can answer now. */
export async function resumeUnconfirmedOffs(manifoldId: Types.ObjectId, now = Date.now()) {
  await Valve.updateMany(
    { manifoldId, [OP + 'requestedStatus']: 'OFF', [OP + 'offPendingSince']: { $lte: new Date(now) }, [OP + 'offRetryAt']: null, [OP + 'autoOffAt']: null },
    opUpdate({ offPendingSince: new Date(now), offAttempts: 0, offRetryAt: new Date(now), offAlarmAt: undefined }),
  );
}

/**
 * Called with the valve as stored after a status message. A reported OFF ends the ON period and any
 * pending OFF, unless a command was sent so recently that the message may be older than it.
 * Returns false when the reported OFF does not count as a confirmation.
 */
export async function settleReportedStatus(valve: ValveRecord, status: 'ON' | 'OFF' | 'FAULT', now = Date.now()) {
  if (status !== 'OFF') return true;
  const op = valve.operationalData ?? {};
  if (!(Object.keys(OFF_CONFIRMED) as Array<keyof ValveOpState>).some((k) => op[k] !== undefined && op[k] !== null)) return true;
  const wait = op.requestedStatus === 'ON' ? VALVE_COMMAND_TIMEOUT_MS : OFF_STATUS_SETTLE_MS;
  if (op.requestedAt && now - new Date(op.requestedAt).getTime() < wait) return false;
  return matched(await Valve.updateOne({ _id: valve._id, ...opUnchanged(op, ['requestedAt']) }, opUpdate(OFF_CONFIRMED)));
}

/**
 * "Checked on site, valve is closed": a person confirms what the board never did. Ends the pending
 * OFF and the earlier ON period, so the valve can be deleted or switched ON again. It sends nothing
 * and leaves the device-reported state and the alarms alone; if the board reports ON afterwards, the
 * sweep acts on it again. Returns null when no OFF is waiting for confirmation.
 */
export function confirmClosedOnSite(valveId: Types.ObjectId, userId: unknown, now = Date.now()) {
  return withValveLock(String(valveId), async () => {
    const [valve] = await findValves({ _id: valveId });
    const op = valve?.operationalData;
    if (!op?.offPendingSince || op.requestedStatus === 'ON') return null;
    const done = matched(await Valve.updateOne(
      { _id: valve._id, ...opUnchanged(op, ['requestedAt', 'offPendingSince']) },
      opUpdate({ ...OFF_CONFIRMED, siteCheckedAt: new Date(now), siteCheckedBy: userId }),
    ));
    return done ? { offPendingSince: op.offPendingSince as Date, siteCheckedAt: new Date(now) } : null;
  });
}

/** `unconfirmed` marks an OFF that must not be shown as OFF (manifoldStatus event). */
export const statusEntry = (valve: { valveNumber: number; operationalData?: ValveOpState | null }) => ({
  valveNumber: valve.valveNumber,
  status: valve.operationalData?.currentStatus,
  ...(valve.operationalData?.currentStatus === 'OFF' && !offIsConfirmed(valve.operationalData) ? { unconfirmed: true } : {}),
});

/**
 * Before a delete: send OFF to every valve, then wait until each one that is or may be ON confirms.
 * Returns the valves that did not. Valves that are not ON get the OFF too but are not waited for.
 */
export async function switchOffAndConfirm(p: {
  manifold: ManifoldRecord; valves: ValveRecord[]; issuedBy: unknown; publisher: MqttPublisher | null | undefined; emit?: Emit; waitMs?: number; pollMs?: number;
}): Promise<ValveRecord[]> {
  const mustConfirm = p.valves.filter((v) => mayBeOn(v.operationalData));
  const sends = await Promise.all(p.valves.map((valve) => commandValve({
    manifold: p.manifold, valve, action: 'OFF', issuedBy: p.issuedBy, publisher: p.publisher, emit: p.emit,
    trackOff: mustConfirm.includes(valve),
  })));
  // Nothing reached the broker: no confirmation can arrive.
  const sent = sends.some((r) => r.outcome === 'issued' && r.command.status === 'SENT');
  const deadline = Date.now() + (sent ? p.waitMs ?? OFF_CONFIRM_WAIT_MS : 0);
  let open = mustConfirm;
  for (;;) {
    const checked = await Promise.all(open.map(async (v) => {
      const [cur] = await findValves({ _id: v._id });
      return cur && (mayBeOn(cur.operationalData) || cur.operationalData?.offPendingSince) ? v : null;
    }));
    open = checked.filter((v) => v !== null);
    if (open.length === 0 || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, p.pollMs ?? 250));
  }
  if (open.length > 0) return open;
  // Someone may have switched a valve ON while we waited.
  const latest = await findValves({ _id: { $in: p.valves.map((v) => v._id) } });
  return latest.filter((v) => mayBeOn(v.operationalData));
}

/** 409 body of a refused delete: names every valve that did not confirm OFF. */
export function offNotConfirmedBody(what: 'Manifold' | 'Valve' | 'Device', valves: ValveRecord[]) {
  const names = valves.map((v) => `Valve ${v.valveNumber}`).sort();
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return {
    error: 'VALVE_OFF_NOT_CONFIRMED',
    code: 'VALVE_OFF_NOT_CONFIRMED',
    message: `${what} not deleted: ${list} did not confirm OFF and may still be ON. Check that the board is online and try again. If the valve is closed on site, choose "Checked on site, valve is closed" for it first.`,
    unconfirmedValves: valves.map((v) => ({ _id: String(v._id), valveId: v.valveId, valveNumber: v.valveNumber })),
  };
}

// ─── Expiry ───────────────────────────────────────────────────────────────────

/** PENDING / SENT commands past expiresAt → EXPIRED, each announced with `commandStatus`. */
export async function expireValveCommands(deps: { emit?: Emit; now?: number } = {}) {
  const now = new Date(deps.now ?? Date.now());
  const emit = deps.emit ?? noEmit;
  const stale: any[] = await ValveCommand.find({ status: { $in: ['PENDING', 'SENT'] }, expiresAt: { $lt: now } });
  let expired = 0;
  const codes = new Map<string, string | null>();
  for (const cmd of stale) {
    const r: any = await ValveCommand.updateOne(
      { _id: cmd._id, status: { $in: ['PENDING', 'SENT'] } },
      { $set: { status: 'EXPIRED', errorMessage: 'Command expired - no acknowledgment received within timeout' } },
    );
    if (!(r?.matchedCount ?? r?.n)) continue;
    expired += 1;
    cmd.status = 'EXPIRED';
    const key = String(cmd.manifoldId);
    if (!codes.has(key)) {
      const m: any = await Manifold.findById(cmd.manifoldId);
      codes.set(key, m?.manifoldId ?? null);
    }
    const code = codes.get(key);
    if (code) emit(`manifold-${code}`, 'commandStatus', commandStatusEvent(code, cmd, 'No acknowledgment from the device'));
  }
  return expired;
}

// ─── Device messages ──────────────────────────────────────────────────────────

const VALVE_STATES = new Set(['ON', 'OFF', 'FAULT']);
/** Why a board says a valve is OFF (esp32/spaceiot_valve_guard.h). Boards with older firmware send none. */
export const OFF_REASONS = ['RESTART', 'COMMAND', 'TIMER', 'MAX_ON', 'LINK_LOSS', 'ALARM'] as const;
export type OffReason = (typeof OFF_REASONS)[number];
export interface StatusEntry { valveNumber: number; status: 'ON' | 'OFF' | 'FAULT'; mode?: 'AUTO' | 'MANUAL'; offReason?: OffReason; offAgoSec?: number }

/** manifolds/<code>/ack. Returns what happened (for logs and tests). */
export async function handleManifoldAck(manifoldCode: string, raw: Buffer | string, deps: { emit?: Emit; now?: number } = {}) {
  let body: any;
  try { body = JSON.parse(raw.toString()); } catch { return { result: 'invalid_json' as const }; }
  const commandId = body?.commandId;
  if (typeof commandId !== 'string' || commandId.length === 0 || commandId.length > 64) return { result: 'invalid_command_id' as const };

  const manifold: any = await Manifold.findOne({ manifoldId: manifoldCode });
  if (!manifold) return { result: 'unknown_manifold' as const };
  // MQTT-02: the command must belong to the manifold that publishes the ACK.
  const command: any = await ValveCommand.findOne({ commandId, manifoldId: manifold._id });
  if (!command) return { result: 'unknown_command' as const };

  const now = new Date(deps.now ?? Date.now());
  const room = `manifold-${manifoldCode}`;
  const emit = deps.emit ?? noEmit;
  if (body.success === false) {
    // SCADA-03: the firmware refused or could not drive the relay.
    const message = typeof body.message === 'string' && body.message ? body.message.slice(0, 500) : 'Device reported failure';
    const r: any = await ValveCommand.updateOne(
      { _id: command._id, status: { $in: ['PENDING', 'SENT', 'EXPIRED'] } },
      { $set: { status: 'FAILED', errorMessage: message, acknowledgedAt: now } },
    );
    if (!(r?.matchedCount ?? r?.n)) return { result: 'ignored' as const };
    command.status = 'FAILED';
    if (command.action === 'ON') {
      // A timed ON that never happened must not trigger an auto-OFF later. A valve that was already
      // ON keeps its OFF time, and so does a pending OFF. The OFF time must also still be the one of
      // THIS command: a newer command writes its own requestedAt / autoOffAt before it is published.
      const sentAt = new Date(new Date(command.expiresAt).getTime() - VALVE_COMMAND_TIMEOUT_MS);
      await Valve.updateOne(
        {
          _id: command.valveId, [OP + 'currentStatus']: 'OFF', [OP + 'requestedStatus']: { $ne: 'OFF' },
          [OP + 'requestedAt']: sentAt, [OP + 'autoOffAt']: command.autoOffAt ?? null,
        },
        opUpdate({ autoOffAt: undefined, onSince: undefined }),
      );
    }
    emit(room, 'commandStatus', commandStatusEvent(manifoldCode, command, message));
    return { result: 'failed' as const, message };
  }

  // Success (firmware without a `success` field counts as success, as before). A late ACK after
  // EXPIRED still records the physical outcome.
  const r: any = await ValveCommand.updateOne(
    { _id: command._id, status: { $in: ['PENDING', 'SENT', 'EXPIRED'] } },
    { $set: { status: 'ACKNOWLEDGED', acknowledgedAt: now } },
  );
  if (!(r?.matchedCount ?? r?.n)) return { result: 'ignored' as const };
  // A late ACK of an OFF says nothing about a valve that was sent ON again since.
  const recorded = await Valve.updateOne(
    { _id: command.valveId, ...(command.action === 'OFF' ? { [OP + 'requestedStatus']: { $ne: 'ON' } } : {}) },
    opUpdate({
      currentStatus: command.action, reportedStatus: command.action, reportedAt: now,
      ...(command.action === 'OFF' ? OFF_CONFIRMED : {}),
    }),
  );
  emit(room, 'commandAcknowledged', { commandId, manifoldId: manifoldCode, timestamp: now });
  if (!matched(recorded)) return { result: 'acknowledged' as const };
  emit(room, 'manifoldStatus', {
    manifoldId: manifoldCode,
    valves: [{ valveNumber: command.valveNumber, status: command.action }],
    timestamp: now.getTime(),
  });
  return { result: 'acknowledged' as const };
}

/**
 * The reported states of a manifolds/<code>/status message: entries with a valid valveNumber and
 * an ON / OFF / FAULT status only (anything else is dropped instead of written to the valve).
 */
export function validStatusEntries(valves: unknown): StatusEntry[] {
  if (!Array.isArray(valves)) return [];
  return valves.flatMap((v: any) => {
    if (!v || !Number.isInteger(v.valveNumber) || v.valveNumber < 1 || v.valveNumber > 64) return [];
    if (typeof v.status !== 'string' || !VALVE_STATES.has(v.status)) return [];
    const mode = v.mode === 'AUTO' || v.mode === 'MANUAL' ? v.mode : undefined;
    const offReason = v.status === 'OFF' && OFF_REASONS.includes(v.offReason) ? (v.offReason as OffReason) : undefined;
    const offAgoSec = offReason && Number.isInteger(v.offAgoSec) && v.offAgoSec >= 0 ? (v.offAgoSec as number) : undefined;
    return [{
      valveNumber: v.valveNumber, status: v.status, ...(mode ? { mode } : {}),
      ...(offReason ? { offReason } : {}), ...(offAgoSec !== undefined ? { offAgoSec } : {}),
    }];
  });
}

/** What a status entry changes on its valve: the reported state (SCADA-02) and, for an OFF, why and when. */
export function reportedStatusUpdate(entry: StatusEntry, reportedAt: Date) {
  return {
    $set: {
      [OP + 'currentStatus']: entry.status,   // mirrors reportedStatus
      [OP + 'reportedStatus']: entry.status,
      [OP + 'reportedAt']: reportedAt,
      ...(entry.mode ? { [OP + 'mode']: entry.mode } : {}),
      ...(entry.offReason ? { [OP + 'offReason']: entry.offReason } : {}),
      ...(entry.offAgoSec !== undefined ? { [OP + 'offAt']: new Date(reportedAt.getTime() - entry.offAgoSec * 1000) } : {}),
      updatedAt: reportedAt,
    },
    ...(entry.status === 'OFF' ? {} : { $unset: { [OP + 'offReason']: 1 as const, [OP + 'offAt']: 1 as const } }),
  };
}

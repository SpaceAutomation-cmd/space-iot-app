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
 *
 * Every function takes its collaborators (publisher, emitter) as arguments, so the lifecycle is
 * testable without a broker or Socket.IO.
 */
import { randomUUID as uuidv4 } from 'crypto';   // built-in (L-11: no uuid package)
import { Valve } from '../models/Valve';
import { Manifold } from '../models/Manifold';
import { ValveCommand } from '../models/ValveCommand';

/** Longest timed ON accepted by the API and sent to the firmware: 4 hours. */
export const MAX_VALVE_DURATION_S = 14_400;
/** How long the device has to ACK before the command EXPIRES. */
export const VALVE_COMMAND_TIMEOUT_MS = 30_000;
/** A publish whose callback never fires (wedged client) counts as failed after this long. */
export const PUBLISH_TIMEOUT_MS = 5_000;
/** An auto-OFF that could not be published is retried after this long. */
export const AUTO_OFF_RETRY_MS = 15_000;
/** Interval of the DB-backed auto-off sweep (server.ts). */
export const AUTO_OFF_SWEEP_INTERVAL_MS = 5_000;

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
  source?: 'USER' | 'AUTO_OFF';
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
  const timed = p.action === 'ON' && p.durationSec !== undefined;
  const command: any = await ValveCommand.create({
    commandId,
    manifoldId: p.manifold._id,
    valveId: p.valve._id,
    valveNumber: p.valve.valveNumber,
    action: p.action,
    issuedBy: p.issuedBy,
    status: 'PENDING',
    source: p.source ?? 'USER',
    ...(timed ? { durationSec: p.durationSec, autoOffAt: new Date(now + p.durationSec! * 1000) } : {}),
    expiresAt: new Date(now + VALVE_COMMAND_TIMEOUT_MS),
  });

  const payload = JSON.stringify({
    commandId,
    valveNumber: p.valve.valveNumber,
    action: p.action,
    duration: timed ? p.durationSec : 0,   // the firmware turns the valve OFF itself after `duration` s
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
      duration: timed ? p.durationSec : 0,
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

// ─── Auto-off (SCADA-01) ──────────────────────────────────────────────────────

/**
 * Send OFF for every valve whose stored autoOffAt has passed. Runs at startup (reconciliation after
 * a restart) and every AUTO_OFF_SWEEP_INTERVAL_MS. Each valve is claimed with a conditional update
 * on its autoOffAt value, so two sweeps (or two instances) never send the same OFF twice. A failed
 * publish puts autoOffAt back AUTO_OFF_RETRY_MS later.
 */
export async function runValveAutoOffSweep(deps: { publisher: MqttPublisher | null | undefined; emit?: Emit; now?: number }) {
  const now = deps.now ?? Date.now();
  const due: any[] = await Valve.find({ 'operationalData.autoOffAt': { $lte: new Date(now) } });
  const results: Array<{ valveId: string; status: string }> = [];
  for (const valve of due) {
    const dueAt = valve.operationalData?.autoOffAt;
    const claimed: any = await Valve.updateOne(
      { _id: valve._id, 'operationalData.autoOffAt': dueAt },
      { $unset: { 'operationalData.autoOffAt': 1 } },
    );
    if (!(claimed?.matchedCount ?? claimed?.n)) continue;   // another sweep took it
    const manifold: any = await Manifold.findById(valve.manifoldId);
    if (!manifold) continue;
    const issuedBy = valve.operationalData?.lastCommand?.issuedBy ?? manifold.owner;
    const command = await issueValveCommand({
      manifold, valve, action: 'OFF', issuedBy, source: 'AUTO_OFF', publisher: deps.publisher, emit: deps.emit, now,
    });
    if (command.status === 'SENT') {
      await Valve.updateOne({ _id: valve._id }, {
        $set: {
          'operationalData.requestedStatus': 'OFF',
          'operationalData.requestedAt': new Date(now),
          'operationalData.lastCommand': { action: 'OFF', timestamp: new Date(now), issuedBy },
        },
      });
    } else {
      await Valve.updateOne(
        { _id: valve._id, 'operationalData.autoOffAt': { $exists: false } },
        { $set: { 'operationalData.autoOffAt': new Date(now + AUTO_OFF_RETRY_MS) } },
      );
    }
    results.push({ valveId: String(valve._id), status: command.status });
  }
  return results;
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
      // A timed ON that never happened must not trigger an auto-OFF later.
      await Valve.updateOne({ _id: command.valveId }, { $unset: { 'operationalData.autoOffAt': 1 } });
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
  await Valve.updateOne({ _id: command.valveId }, {
    $set: {
      'operationalData.currentStatus': command.action,
      'operationalData.reportedStatus': command.action,
      'operationalData.reportedAt': now,
    },
  });
  emit(room, 'commandAcknowledged', { commandId, manifoldId: manifoldCode, timestamp: now });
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
export function validStatusEntries(valves: unknown): Array<{ valveNumber: number; status: 'ON' | 'OFF' | 'FAULT'; mode?: 'AUTO' | 'MANUAL' }> {
  if (!Array.isArray(valves)) return [];
  return valves.flatMap((v: any) => {
    if (!v || !Number.isInteger(v.valveNumber) || v.valveNumber < 1 || v.valveNumber > 64) return [];
    if (typeof v.status !== 'string' || !VALVE_STATES.has(v.status)) return [];
    const mode = v.mode === 'AUTO' || v.mode === 'MANUAL' ? v.mode : undefined;
    return [{ valveNumber: v.valveNumber, status: v.status, ...(mode ? { mode } : {}) }];
  });
}

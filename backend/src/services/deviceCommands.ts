/**
 * Wi-Fi (ESP32) device control lifecycle (audit H-02). Same shape as services/valveCommands.ts:
 *
 *   POST /api/devices/:id/control
 *     → body validated (parseDeviceControl) → DeviceCommand PENDING
 *     → publish { ...payload, commandId } on devices/{_id}/control at QoS 0, no retain (a stale
 *       relay command is never replayed after a reconnect), callback awaited
 *     → SENT, or FAILED on a broker / publish error. Nothing about the device (lastSeen, status,
 *       lastData) changes on send: only the device's own messages say it is alive.
 *   devices/{_id}/ack { commandId, success?, message? }
 *     → looked up by { commandId, device } (an ACK for another device's command is ignored);
 *       success:false → FAILED, otherwise ACKNOWLEDGED (+ a `value` command updates lastData /
 *       settings). Emits `controlAck` with status to device_{_id}.
 *   expiry sweep (server.ts) → PENDING / SENT past expiresAt → EXPIRED, emitted as `controlAck`.
 *
 * The topic is always devices/{_id}/control — the only device command topic the broker ACL
 * forwards (services/mqttAcl.ts deviceCommandTopic). The device's legacy free-form mqttTopic is
 * never used for commands.
 */
import { randomUUID as uuidv4 } from 'crypto';   // built-in (L-11: no uuid package)
import { Device } from '../models/Device';
import { DeviceCommand } from '../models/DeviceCommand';
import { controlAckEvent } from '../utils/realtimeEvents';
import { publishAndConfirm, type Emit, type MqttPublisher } from './valveCommands';

/** How long a device has to ACK before the command EXPIRES. */
export const DEVICE_COMMAND_TIMEOUT_MS = 30_000;
const noEmit: Emit = () => undefined;

export const deviceControlTopic = (deviceId: string) => `devices/${deviceId}/control`;

/** Commands the SCADA firmware (esp32/scada_device.ino) understands that the API may send. */
const ALLOWED_CMDS = new Set(['reset_wifi', 'reboot']);
const MAX_RELAY_INDEX = 15;

export type ControlParse = { ok: true; payload: Record<string, unknown> } | { ok: false; message: string };

/**
 * One command per request, strictly typed:
 *   { relay: 0..15 | 'all', state: boolean } | { setpoint: number } | { value: number } | { cmd }
 */
export function parseDeviceControl(body: any): ControlParse {
  const b = body && typeof body === 'object' ? body : {};
  if (b.relay !== undefined || b.state !== undefined) {
    const relayOk = b.relay === 'all' || (Number.isInteger(b.relay) && b.relay >= 0 && b.relay <= MAX_RELAY_INDEX);
    if (!relayOk) return { ok: false, message: `relay must be an integer 0-${MAX_RELAY_INDEX} or "all"` };
    if (typeof b.state !== 'boolean') return { ok: false, message: 'state must be true or false' };
    return { ok: true, payload: { relay: b.relay, state: b.state } };
  }
  if (b.setpoint !== undefined) {
    if (typeof b.setpoint !== 'number' || !Number.isFinite(b.setpoint)) return { ok: false, message: 'setpoint must be a number' };
    return { ok: true, payload: { setpoint: b.setpoint } };
  }
  if (b.cmd !== undefined) {
    if (typeof b.cmd !== 'string' || !ALLOWED_CMDS.has(b.cmd)) return { ok: false, message: `cmd must be one of: ${[...ALLOWED_CMDS].join(', ')}` };
    return { ok: true, payload: { cmd: b.cmd } };
  }
  if (b.value !== undefined) {
    const v = typeof b.value === 'string' && b.value.trim() !== '' ? Number(b.value) : b.value;
    if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, message: 'value must be a number' };
    return { ok: true, payload: { value: v } };
  }
  return { ok: false, message: 'Provide relay+state, setpoint, value or cmd' };
}

export interface IssueDeviceCommandParams {
  device: { _id: any };
  payload: Record<string, unknown>;
  issuedBy: any;
  publisher: MqttPublisher | null | undefined;
  emit?: Emit;
  now?: number;
}

/** Create, publish and record a device command. Returns the command document (status SENT / FAILED). */
export async function issueDeviceCommand(p: IssueDeviceCommandParams) {
  const now = p.now ?? Date.now();
  const commandId = uuidv4();
  const deviceId = String(p.device._id);
  const topic = deviceControlTopic(deviceId);
  const command: any = await DeviceCommand.create({
    commandId,
    device: p.device._id,
    issuedBy: p.issuedBy,
    topic,
    payload: p.payload,
    status: 'PENDING',
    expiresAt: new Date(now + DEVICE_COMMAND_TIMEOUT_MS),
  });

  const result = await publishAndConfirm(p.publisher, topic, JSON.stringify({ ...p.payload, commandId }));
  if (result.ok) {
    await DeviceCommand.updateOne({ _id: command._id, status: 'PENDING' }, { $set: { status: 'SENT', sentAt: new Date() } });
    command.status = 'SENT';
  } else {
    await DeviceCommand.updateOne({ _id: command._id, status: 'PENDING' }, { $set: { status: 'FAILED', errorMessage: result.reason } });
    command.status = 'FAILED';
    command.errorMessage = result.reason;
    (p.emit ?? noEmit)(`device_${deviceId}`, 'controlAck', controlAckEvent(deviceId, p.payload, new Date(), { commandId, status: 'FAILED', message: result.reason }));
  }
  return command;
}

/** devices/{_id}/ack. Returns what happened (for logs and tests). */
export async function handleDeviceAck(deviceId: string, raw: Buffer | string, deps: { emit?: Emit; now?: number } = {}) {
  let body: any;
  try { body = JSON.parse(raw.toString()); } catch { return { result: 'invalid_json' as const }; }
  const commandId = body?.commandId;
  if (typeof commandId !== 'string' || commandId.length === 0 || commandId.length > 64) return { result: 'invalid_command_id' as const };
  if (!/^[0-9a-f]{24}$/i.test(deviceId)) return { result: 'unknown_device' as const };

  const failed = body.success === false || body.status === 'error';
  const message = typeof body.message === 'string' ? body.message.slice(0, 200) : undefined;
  const now = new Date(deps.now ?? Date.now());
  const status = failed ? 'FAILED' as const : 'ACKNOWLEDGED' as const;

  // Atomic transition: only an open command of THIS device can be closed, and only once.
  const command: any = await DeviceCommand.findOneAndUpdate(
    { commandId, device: deviceId, status: { $in: ['PENDING', 'SENT'] } },
    { $set: { status, acknowledgedAt: now, ...(failed ? { errorMessage: message ?? 'Device reported failure' } : {}) } },
    { returnDocument: 'after' },
  );
  if (!command) {
    const existing: any = await DeviceCommand.findOne({ commandId, device: deviceId });
    return { result: existing ? 'already_closed' as const : 'unknown_command' as const };
  }

  const payload = (command.payload ?? {}) as Record<string, unknown>;
  if (!failed && typeof payload.value === 'number') {
    // Device confirmed a value command: record it (previously written on send).
    await Device.updateOne({ _id: deviceId }, {
      $set: { lastData: { timestamp: now, value: payload.value }, 'settings.value': payload.value },
    });
  }
  (deps.emit ?? noEmit)(`device_${deviceId}`, 'controlAck', controlAckEvent(deviceId, payload, now, { commandId, status, ...(message ? { message } : {}) }));
  return { result: failed ? 'failed' as const : 'acknowledged' as const, command };
}

/** PENDING / SENT commands past expiresAt → EXPIRED, each announced with `controlAck`. */
export async function expireDeviceCommands(deps: { emit?: Emit; now?: number } = {}) {
  const now = new Date(deps.now ?? Date.now());
  const emit = deps.emit ?? noEmit;
  const stale: any[] = await DeviceCommand.find({ status: { $in: ['PENDING', 'SENT'] }, expiresAt: { $lt: now } });
  let expired = 0;
  for (const cmd of stale) {
    const r: any = await DeviceCommand.updateOne(
      { _id: cmd._id, status: { $in: ['PENDING', 'SENT'] } },
      { $set: { status: 'EXPIRED', errorMessage: 'No acknowledgment from the device' } },
    );
    if (!(r?.matchedCount ?? r?.n)) continue;
    expired += 1;
    const deviceId = String(cmd.device);
    emit(`device_${deviceId}`, 'controlAck', controlAckEvent(deviceId, cmd.payload ?? {}, now, {
      commandId: cmd.commandId, status: 'EXPIRED', message: 'No acknowledgment from the device',
    }));
  }
  return expired;
}

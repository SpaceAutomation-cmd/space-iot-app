/**
 * Socket.IO payloads for the legacy device and manifold rooms (audit P2-4). One shape per event name,
 * so every frontend listener reads the same fields:
 *
 *   deviceData       device_{id}                    flat SCADA fields (pressure, relays, inputs,
 *                                                   setpoint, rssi, …) AND `data` { temperature,
 *                                                   humidity, value, timestamp } — one event per
 *                                                   message (it used to be two events in two shapes)
 *   deviceTelemetry  device_{id} + manifold-{code}   sensor readings for the SCADA / manifold / console
 *                                                   screens (frontend DeviceSensorData)
 *   manifoldOnline   manifold-{code}                 { manifoldId, isOnline, status, timestamp }
 *   controlAck       device_{id}                     { deviceId, payload, timestamp, commandId, status,
 *                                                   message? } — on the device ACK or expiry only
 *
 * Manifold rooms are named after the manifold CODE (manifold.manifoldId, the MQTT topic segment),
 * so clients must join with that code, not the document _id.
 */

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export interface DeviceDataFields {
  pressure: unknown;
  relays: unknown;
  inputs: unknown;
  setpoint: unknown;
  rssi: unknown;
  temperature: unknown;
  humidity: unknown;
  value: unknown;
}

/** The single `deviceData` event for one device message. */
export function deviceDataEvent(deviceId: string, f: DeviceDataFields, at: Date = new Date()) {
  return {
    deviceId,
    pressure: f.pressure,
    relays: f.relays,
    inputs: f.inputs,
    setpoint: f.setpoint,
    rssi: f.rssi,
    temperature: f.temperature,
    humidity: f.humidity,
    value: f.value,
    timestamp: at,
    data: { temperature: f.temperature, humidity: f.humidity, value: f.value, timestamp: at },
  };
}

export interface DeviceTelemetryEvent {
  deviceId: string;
  /** Manifold code, when the device drives a manifold. */
  manifoldId?: string;
  receivedAt: string;
  /** Pressure transducer 1, as the device reports it (the SCADA ESP32 sends `pressure` in bar). */
  pt1: number | null;
  pt2: number | null;
  battery: number | null;
  solar: number | null;
  tamper: boolean;
  rssi: number | null;
  snr: number | null;
}

/** `deviceTelemetry` from a device's raw JSON message: numbers only, missing readings null. */
export function deviceTelemetryEvent(deviceId: string, raw: Record<string, unknown>, at: Date = new Date(), manifoldId?: string): DeviceTelemetryEvent {
  return {
    deviceId,
    ...(manifoldId ? { manifoldId } : {}),
    receivedAt: at.toISOString(),
    pt1: num(raw.pt1) ?? num(raw.pressure),
    pt2: num(raw.pt2),
    battery: num(raw.battery),
    solar: num(raw.solar),
    tamper: raw.tamper === true,
    rssi: num(raw.rssi),
    snr: num(raw.snr),
  };
}

/** `manifoldOnline`: the manifold's new status as stored ('Active' / 'Offline') alongside the flag. */
export const manifoldOnlineEvent = (manifoldId: string, isOnline: boolean, at: Date = new Date()) => ({
  manifoldId,
  isOnline,
  status: isOnline ? 'Active' as const : 'Offline' as const,
  timestamp: at,
});

/**
 * `controlAck`: the outcome of a control command for a device (services/deviceCommands.ts).
 * Emitted when the DEVICE acknowledges (status ACKNOWLEDGED, or FAILED when it reports an error)
 * or when the command EXPIRES without an ACK — never merely because it was published. Listeners
 * apply `payload` only when status is ACKNOWLEDGED. `commandId` / `status` / `message` are
 * additive: callers that pass no `outcome` get the original { deviceId, payload, timestamp }.
 */
export interface ControlAckOutcome {
  commandId: string;
  status: 'ACKNOWLEDGED' | 'FAILED' | 'EXPIRED';
  message?: string;
}
export const controlAckEvent = (deviceId: string, payload: Record<string, unknown>, at: Date = new Date(), outcome?: ControlAckOutcome) => ({
  deviceId,
  payload,
  timestamp: at,
  ...(outcome ? { commandId: outcome.commandId, status: outcome.status, ...(outcome.message ? { message: outcome.message } : {}) } : {}),
});
